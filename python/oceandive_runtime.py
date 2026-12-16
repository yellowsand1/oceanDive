#!/usr/bin/env python3
"""Local Freefall runtime for the oceanDive dsh plugin.

Starts Freefall 0.2.0's own Python `Session` from the vendored source tree
(``vendor/freefall/src``) on this computer and exposes the same NDJSON local
control protocol the plugin already speaks to an external brain:

    {"op": "observe"}                         -> {"value": {...}}
    {"op": "act", "lines": [...]}             -> {"value": [...]}
    {"op": "set_mode", "mode": "dry-run"}     -> {"value": {"mode": ...}}

Unlike Freefall's ``freefall mcp`` local fallback (dry-run only), this shim
wires the session's command executor to Freefall's local input backend so the
``drive`` mode really injects input through Quartz (macOS) or Win32 (Windows),
once the plugin grants drive consent. ``background`` mode needs the Freefall
app client and is not offered here; ``guide`` never acts.

Confirmations cannot be shown interactively by the plugin, so when
confirmations are on any line the gate would ask about is denied immediately
("not confirmed"). With confirmations off the gate follows Freefall's
"confirmations off" rules (close/quit shortcuts still ask and are denied).

Tests and CI can supply two environment variables:
  OCEANDIVE_RUNTIME_FAKE_FRAME=/path/frame.jpg   use a still image as the screen
  OCEANDIVE_RUNTIME_RECORD_INPUT=/path/events    record input events as NDJSON
                                                  instead of posting them
"""
from __future__ import annotations

import argparse
import asyncio
import hmac
import json
import os
import secrets
import signal
import sys
import tempfile
import traceback
from dataclasses import asdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
VENDOR_SRC = REPO / "vendor" / "freefall" / "src"

EX_CONFIG = 78


def die(message: str, code: int = 2) -> "NoReturn":  # noqa: F821
    print(f"oceandive runtime: {message}", file=sys.stderr, flush=True)
    raise SystemExit(code)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="oceanDive bundled Freefall runtime")
    p.add_argument("--socket", required=True, help="Unix socket path (POSIX) or endpoint JSON file path (Windows)")
    p.add_argument("--allow-drive", action="store_true", help="allow Freefall's drive mode (real input)")
    p.add_argument("--confirmations", choices=("on", "off"), default="on",
                   help="on: confirm-required lines are denied; off: Freefall's confirmations-off rules")
    p.add_argument("--provider", help="planner provider override (e.g. openrouter:google/gemini-3.1-flash-lite)")
    p.add_argument("--decider", help="decision backend override (e.g. local, openai:gpt-6-luna)")
    return p.parse_args(argv)


def load_freefall():
    if not VENDOR_SRC.is_dir():
        die(f"vendored Freefall source is missing at {VENDOR_SRC}", EX_CONFIG)
    sys.path.insert(0, str(VENDOR_SRC))
    try:
        from freefall.cli import _vendor_has_key
        from freefall.config import load_config
        from freefall.server import dispatch, session as session_mod
        from freefall.types import DisplayGeometry
        from PIL import Image
    except ModuleNotFoundError as exc:
        die(
            f"missing Python module '{exc.name}'. Install vendor/freefall/requirements-runtime.txt "
            "into this interpreter or let the plugin bootstrap its managed virtual environment.",
            EX_CONFIG,
        )
    return load_config, _vendor_has_key, dispatch, session_mod, DisplayGeometry, Image


class RecordingBackend:
    """Input backend for tests: records planned OS events instead of posting them."""

    name = "record"

    def __init__(self, path: str):
        self.path = path
        self.file = open(path, "a", encoding="utf-8")

    def post(self, event) -> None:
        self.file.write(json.dumps(asdict(event), ensure_ascii=False) + "\n")
        self.file.flush()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    load_config, vendor_has_key, dispatch, session_mod, DisplayGeometry, Image = load_freefall()

    overrides = {"provider": args.provider, "decider": args.decider}
    try:
        cfg = load_config(None, overrides)
        if not vendor_has_key(cfg, cfg.decider):
            cfg.decider = "local"
    except Exception as exc:
        die(f"cannot load Freefall config: {exc}", EX_CONFIG)

    fake_frame_path = os.environ.get("OCEANDIVE_RUNTIME_FAKE_FRAME", "").strip()
    record_input_path = os.environ.get("OCEANDIVE_RUNTIME_RECORD_INPUT", "").strip()
    recorder: RecordingBackend | None = None

    if fake_frame_path:
        try:
            still = Image.open(fake_frame_path)
            still.load()
        except Exception as exc:
            die(f"cannot read OCEANDIVE_RUNTIME_FAKE_FRAME: {exc}", EX_CONFIG)

        import freefall.capture.backends as capture_backends
        import freefall.capture.displays as capture_displays

        class FakeCaptureBackend:
            name = "fake"

            def grab(self, display, max_edge):
                return still.copy()

        def make_backend(prefer="auto", exclude_bundle_ids=None):
            return FakeCaptureBackend()

        def pick_display(index=0):
            return DisplayGeometry(
                display_id=1, x=0.0, y=0.0, width_pt=float(still.width), height_pt=float(still.height),
                scale=1.0, is_main=True,
            )

        capture_backends.make_backend = make_backend
        capture_displays.pick_display = pick_display

    if record_input_path:
        recorder = RecordingBackend(record_input_path)

    # Local live input: Freefall's local Session builds a WireSink with
    # Executor(DryRunBackend, live=False). Use Freefall's real input backend
    # (Quartz/Win32) whenever the session is in a live mode.
    original_sink_init = dispatch.WireSink.__init__

    def sink_init(self, session, scripted=False):
        original_sink_init(self, session, scripted=scripted)
        if session.local and session.mode != "dry-run":
            if recorder is not None:
                self.backend = recorder
            else:
                from freefall.act.backend import make_input_backend

                self.backend = make_input_backend(True)
            self.live = True

    dispatch.WireSink.__init__ = sink_init

    # No interactive confirmation channel: a gate confirm is denied at once.
    async def deny_confirm(self, cmd, verdict):
        return False

    dispatch.WireGate.ask = deny_confirm

    session = session_mod.Session(cfg)
    session.modes = {"dry-run", "guide", "drive"}
    session.consent = bool(args.allow_drive)
    session.confirmations = args.confirmations == "on"

    async def control(reader, writer, token=None):
        result: dict
        try:
            async with asyncio.timeout(10):
                line = await reader.readline()
            req = json.loads(line)
            if token is not None:
                presented = req.pop("token", None) if isinstance(req, dict) else None
                if not isinstance(presented, str) or not hmac.compare_digest(presented, token):
                    raise ValueError("unauthorized")
            if not isinstance(req, dict) or "op" not in req:
                raise ValueError("missing op")
            op = req.pop("op")
            try:
                value = await session.call(op, **req)
                result = {"value": value}
            except ValueError as exc:
                result = {"error": str(exc)}
            except Exception as exc:
                traceback.print_exc()
                result = {"error": str(exc) or "control request failed"}
        except Exception as exc:
            result = {"error": str(exc) or "control request failed"}
        try:
            writer.write(json.dumps(result, allow_nan=False).encode() + b"\n")
            await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    socket_path = Path(args.socket)
    if sys.platform == "win32":
        async def serve_windows(stop: asyncio.Event):
            token = secrets.token_hex(32)
            server = await asyncio.start_server(lambda r, w: control(r, w, token=token), "127.0.0.1", 0)
            port = server.sockets[0].getsockname()[1]
            tmp = None
            try:
                socket_path.parent.mkdir(parents=True, exist_ok=True)
                fd, name = tempfile.mkstemp(dir=str(socket_path.parent), prefix=socket_path.name + ".", suffix=".tmp")
                tmp = Path(name)
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps({"port": port, "token": token}))
                os.replace(tmp, socket_path)
            except BaseException:
                if tmp is not None:
                    tmp.unlink(missing_ok=True)
                server.close()
                await server.wait_closed()
                raise
            print(
                f"oceandive runtime listening on {socket_path} "
                f"(windows loopback, provider={cfg.provider} decider={cfg.decider} "
                f"drive={'allowed' if session.consent else 'locked'} confirmations={args.confirmations})",
                flush=True,
            )
            try:
                await stop.wait()
            finally:
                socket_path.unlink(missing_ok=True)
                server.close()
                await server.wait_closed()

        async def runner():
            stop = asyncio.Event()
            loop = asyncio.get_running_loop()
            for sig in (signal.SIGINT, signal.SIGTERM):
                try:
                    signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
                except Exception:
                    pass
            try:
                await serve_windows(stop)
            finally:
                await session.close()

    else:
        async def serve_unix(stop: asyncio.Event):
            socket_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            try:
                socket_path.unlink()
            except FileNotFoundError:
                pass
            server = await asyncio.start_unix_server(control, path=str(socket_path))
            print(
                f"oceandive runtime listening on {socket_path} "
                f"(provider={cfg.provider} decider={cfg.decider} drive={'allowed' if session.consent else 'locked'} "
                f"confirmations={args.confirmations})",
                flush=True,
            )
            try:
                await stop.wait()
            finally:
                try:
                    socket_path.unlink()
                except FileNotFoundError:
                    pass
                server.close()
                await server.wait_closed()

        async def runner():
            stop = asyncio.Event()
            loop = asyncio.get_running_loop()
            for sig in (signal.SIGINT, signal.SIGTERM):
                try:
                    loop.add_signal_handler(sig, stop.set)
                except (NotImplementedError, RuntimeError):
                    pass
            try:
                await serve_unix(stop)
            finally:
                await session.close()

    try:
        asyncio.run(runner())
    except KeyboardInterrupt:
        return 0
    finally:
        if recorder is not None:
            try:
                recorder.file.close()
            except Exception:
                pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
