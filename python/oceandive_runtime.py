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

Tests and CI can supply environment hooks:
  OCEANDIVE_RUNTIME_FAKE_FRAME=/path/frame.jpg   use a still image as the screen
  OCEANDIVE_RUNTIME_RECORD_INPUT=/path/events    record input events as NDJSON
                                                  instead of posting them
  OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS=[...]      feed synthetic user-input
                                                  events to the input monitor (tests)
  OCEANDIVE_RUNTIME_CONFIRM_ENDPOINT=path        plugin confirmation bridge
                                                  (unix socket, or Windows endpoint
                                                  JSON file) for confirm-required lines

The OS input monitor (Esc twice kills, real user input interrupts/pauses) is
Freefall's own listen-only tap. When a real drive session cannot start it, the
shim refuses drive rather than running without the kill switch.
"""
from __future__ import annotations

import argparse
import asyncio
import contextvars
import hmac
import json
import math
import os
import secrets
import signal
import sys
import tempfile
import time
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
    p.add_argument("--display", type=int, help="capture display: 0 = under the cursor, or a 1-based display index")
    p.add_argument("--exclude-bundle-id", action="append", dest="exclude_bundle_ids",
                   help="bundle identifier excluded from screen capture (repeatable)")
    p.add_argument("--fps", type=float, help="capture frame rate")
    p.add_argument("--max-edge", type=int, help="longest edge of a captured frame in pixels")
    p.add_argument("--jpeg-quality", type=int, help="JPEG quality of captured frames (1-100)")
    p.add_argument("--capture-backend", choices=("auto", "sck", "mss"), help="capture backend preference")
    p.add_argument("--max-turns", type=int, help="maximum planner turns per task (0 = mode default)")
    p.add_argument("--max-seconds", type=float, help="maximum seconds one planner task or batch may run")
    p.add_argument("--max-tokens", type=int, help="maximum output tokens per planner turn")
    p.add_argument("--frames-per-turn", type=int, help="frames sent to the planner per turn")
    p.add_argument("--risk-threshold", type=float, help="risk score at or above which the safety gate asks")
    p.add_argument("--risk-timeout-ms", type=int, help="safety-gate decider timeout in milliseconds")
    p.add_argument("--risk-check", choices=("mutating", "off"), help="safety-gate risk-check mode")
    p.add_argument("--risk-fast-path", choices=("on", "off"), help="let ordinary named text fields skip the risk decider")
    p.add_argument("--ring-size", type=int, help="number of frames kept in the frame ring")
    p.add_argument("--change-threshold", type=float, help="mean abs pixel diff that keeps a new frame")
    p.add_argument("--heartbeat-s", type=float, help="keep a frame at least this often even if unchanged")
    p.add_argument("--log-sessions", choices=("on", "off"), help="write Freefall session telemetry JSONL under runs/")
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


class SessionKillSwitch:
    """One kill-switch state for the session, reset when the next run starts.

    Freefall's CLI process exits when Esc is pressed twice. The runtime is
    long-lived, so a kill stops the current run and is cleared before the next
    act/decide/run_task call.
    """

    def __init__(self, window_s: float = 1.0):
        from freefall.safety.killswitch import KillSwitch

        self.window_s = window_s
        self._inner = KillSwitch(window_s)

    def reset(self) -> None:
        from freefall.safety.killswitch import KillSwitch

        self._inner = KillSwitch(self.window_s)

    def on_escape(self, t: float) -> bool:
        return self._inner.on_escape(t)

    def trigger(self, reason: str) -> None:
        self._inner.trigger(reason)

    @property
    def stopped(self) -> bool:
        return self._inner.stopped

    @property
    def reason(self) -> str | None:
        return self._inner.reason


def install_dsh_provider() -> None:
    """Register `dsh:<model>`: Freefall planner calls forwarded to dsh's ctx.llm bridge."""
    import types

    import freefall.providers as providers_pkg
    from freefall.commands import NORM1000
    from freefall.providers.base import ProviderError
    from freefall.providers.openai_compatible import OpenAICompatibleProvider

    class DshProvider(OpenAICompatibleProvider):
        vendor = "dsh"

        def __init__(self, model: str):
            base_url = os.environ.get("OCEANDIVE_LLM_PROXY_URL", "").strip().rstrip("/")
            token = os.environ.get("OCEANDIVE_LLM_PROXY_TOKEN", "").strip()
            if not base_url or not token:
                raise ProviderError(
                    "dsh:<model> needs the oceanDive dsh LLM bridge; configure runtime.provider "
                    "'dsh:<model>' together with runtime.dshLlmProvider"
                )
            super().__init__(model, token, base_url)
            # DeepSeek-style 0-1000 grid for screen coordinates, like the DeepSeek provider.
            self.coordinate_space = NORM1000

    module = types.ModuleType("freefall.providers.dsh")

    def create(model: str, config) -> DshProvider:
        return DshProvider(model)

    module.create = create
    sys.modules["freefall.providers.dsh"] = module
    providers_pkg.VENDORS["dsh"] = "dsh"


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    load_config, vendor_has_key, dispatch, session_mod, DisplayGeometry, Image = load_freefall()
    install_dsh_provider()

    overrides = {
        "provider": args.provider,
        "decider": args.decider,
        "display": args.display,
        "exclude_bundle_ids": args.exclude_bundle_ids,
        "fps": args.fps,
        "max_edge": args.max_edge,
        "jpeg_quality": args.jpeg_quality,
        "max_turns": args.max_turns,
        "max_seconds": args.max_seconds,
        "max_tokens": args.max_tokens,
        "frames_per_turn": args.frames_per_turn,
        "risk_threshold": args.risk_threshold,
        "risk_timeout_s": None if args.risk_timeout_ms is None else args.risk_timeout_ms / 1000.0,
        "risk_check": args.risk_check,
        "risk_fast_path": None if args.risk_fast_path is None else args.risk_fast_path == "on",
        "ring_size": args.ring_size,
        "change_threshold": args.change_threshold,
        "heartbeat_s": args.heartbeat_s,
        "log_sessions": None if args.log_sessions is None else args.log_sessions == "on",
        # Keep bundled telemetry inside the plugin's private runtime directory,
        # regardless of a user's Freefall runs_dir config or FREEFALL_RUNS_DIR.
        "runs_dir": str(Path(args.socket).resolve().parent / "runs"),
    }
    try:
        cfg = load_config(None, overrides)
        # The dsh:<model> planner's key is the per-start token of the plugin's
        # local ctx.llm bridge; Freefall's require_key checks this env name.
        cfg.key_envs["dsh"] = ["OCEANDIVE_LLM_PROXY_TOKEN"]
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
        from freefall.capture.gate import downscale

        class FakeCaptureBackend:
            name = "fake"

            def grab(self, display, max_edge):
                return downscale(still.copy(), max_edge)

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

    from freefall.act.interrupt import UserInputMonitor

    # Optional capture backend preference: Session calls make_backend("auto", ...).
    if args.capture_backend and not fake_frame_path:
        import freefall.capture.backends as capture_backends

        original_make_backend = capture_backends.make_backend

        def make_preferred_backend(prefer="auto", exclude_bundle_ids=None):
            return original_make_backend(args.capture_backend, exclude_bundle_ids)

        capture_backends.make_backend = make_preferred_backend

    killswitch = SessionKillSwitch()
    monitor_state: dict = {"monitor": None, "brain": None, "loop": None}

    # Local live input: Freefall's local Session builds a WireSink with
    # Executor(DryRunBackend, live=False). Use Freefall's real input backend
    # (Quartz/Win32) whenever the session is in a live mode, and share the
    # session kill switch with every executor.
    original_sink_init = dispatch.WireSink.__init__

    def sink_init(self, session, scripted=False):
        original_sink_init(self, session, scripted=scripted)
        self.killswitch = killswitch
        if session.local and session.mode != "dry-run":
            if recorder is not None:
                self.backend = recorder
            else:
                from freefall.act.backend import make_input_backend

                self.backend = make_input_backend(True)
            self.live = True

    dispatch.WireSink.__init__ = sink_init

    # Let the shared kill switch stop the current brain and let real user
    # input interrupt it (Freefall's Brain.interrupt), as the CLI wires it.
    original_brain_init = dispatch.SessionBrain.__init__

    def brain_init(self, *b_args, **b_kwargs):
        original_brain_init(self, *b_args, **b_kwargs)
        monitor_state["brain"] = self
        if isinstance(self.executor, dispatch.WireSink):
            self.executor.user_event_count = lambda: self.takeovers
        monitor = monitor_state["monitor"]
        if monitor is not None:
            self.user_idle = monitor.idle_for

    dispatch.SessionBrain.__init__ = brain_init

    # Per-call decider override for `decide` (the control protocol keeps
    # `questions` compatible; only our local runtime understands `decider`).
    decide_override = contextvars.ContextVar("oceandive_decide_override", default=None)
    direct_act = contextvars.ContextVar("oceandive_direct_act", default=False)
    original_get_decider = session_mod.get_decider

    def scoped_get_decider(spec, config=None):
        override = decide_override.get()
        return original_get_decider(override or spec, config)

    session_mod.get_decider = scoped_get_decider

    # A killed run is over; Freefall's CLI exits, but this runtime stays up so
    # the next act/decide/run_task starts with a fresh kill switch.
    original_call = session_mod.Session.call

    async def call_with_reset(self, op, **kwargs):
        if op in ("act", "decide", "run_task") and not self.turn_busy() and killswitch.stopped:
            killswitch.reset()
        override = None
        if op == "decide":
            candidate = kwargs.pop("decider", None)
            if isinstance(candidate, str) and candidate.strip():
                override = candidate.strip()
        token = decide_override.set(override) if override is not None else None
        act_token = direct_act.set(True) if op == "act" else None
        try:
            return await original_call(self, op, **kwargs)
        finally:
            if act_token is not None:
                direct_act.reset(act_token)
            if token is not None:
                decide_override.reset(token)

    session_mod.Session.call = call_with_reset

    # Gate confirmations go to the plugin's confirmation bridge when one is
    # configured (the plugin asks the dsh user through its approval service);
    # otherwise they fail closed at once.
    confirm_endpoint = os.environ.get("OCEANDIVE_RUNTIME_CONFIRM_ENDPOINT", "").strip()

    async def ask_confirmation(self, cmd, verdict):
        if not confirm_endpoint:
            return False
        session = getattr(self, "s", None)
        is_direct = bool(direct_act.get())
        task_id = getattr(session, "current", None)
        payload = {
            "line": getattr(cmd, "raw", str(cmd)),
            "reason": str(getattr(verdict, "reason", "") or ""),
            "risk": (
                float(verdict.risk)
                if isinstance(getattr(verdict, "risk", None), (int, float))
                and math.isfinite(verdict.risk)
                else None
            ),
            "source": "act" if is_direct else "task",
        }
        if not is_direct and isinstance(task_id, int):
            payload["task_id"] = task_id
        writer = None
        try:
            async with asyncio.timeout(60):
                if sys.platform == "win32":
                    with open(confirm_endpoint, encoding="utf-8") as fh:
                        endpoint = json.load(fh)
                    payload["token"] = endpoint["token"]
                    reader, writer = await asyncio.open_connection("127.0.0.1", int(endpoint["port"]))
                else:
                    reader, writer = await asyncio.open_unix_connection(confirm_endpoint)
                writer.write((json.dumps(payload, allow_nan=False) + "\n").encode())
                await writer.drain()
                line = await reader.readline()
            reply = json.loads(line) if line else None
            return isinstance(reply, dict) and reply.get("approved") is True
        except Exception as exc:
            print(f"oceandive runtime: confirmation bridge failed: {exc}", flush=True)
            return False
        finally:
            if writer is not None:
                try:
                    writer.close()
                    await writer.wait_closed()
                except Exception:
                    pass

    dispatch.WireGate.ask = ask_confirmation

    session = session_mod.Session(cfg)
    session.modes = {"dry-run", "guide", "drive"}
    session.consent = bool(args.allow_drive)
    session.confirmations = args.confirmations == "on"

    def start_input_monitor(loop):
        def on_user_input(kind, keycode=None, at=None):
            brain = monitor_state["brain"]
            if brain is None:
                return
            loop.call_soon_threadsafe(
                brain.interrupt, f"user {kind}", keycode, time.monotonic() if at is None else at,
            )

        def on_kill():
            print("oceandive runtime: kill switch: Esc pressed twice", flush=True)

        monitor = UserInputMonitor(killswitch, on_user_input=on_user_input, on_kill=on_kill).start()
        monitor_state["monitor"] = monitor
        monitor_state["loop"] = loop
        if monitor.error:
            print(f"oceandive runtime: input monitor unavailable: {monitor.error}", flush=True)
        # Tests: feed synthetic user-input events to the monitor on this loop.
        spec = os.environ.get("OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS", "").strip()
        if spec:
            for item in json.loads(spec):
                loop.call_later(
                    max(0.0, float(item.get("delay_ms", 0)) / 1000.0),
                    monitor.handle,
                    str(item.get("kind", "key_down")),
                    item.get("keycode"),
                    bool(item.get("tagged", False)),
                )
        return monitor

    # Real drive input must never run without Freefall's kill switch; test
    # runs with the recording backend post nothing and may run without a tap.
    def input_monitor_disabled() -> bool:
        return os.environ.get("OCEANDIVE_RUNTIME_DISABLE_INPUT_MONITOR", "").strip() == "1"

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
            mon = monitor_state["monitor"]
            tap = "on" if mon is not None and not mon.error else "unavailable"
            print(
                f"oceandive runtime listening on {socket_path} "
                f"(windows loopback, provider={cfg.provider} decider={cfg.decider} "
                f"drive={'allowed' if session.consent else 'locked'} confirmations={args.confirmations} "
                f"input_monitor={tap})",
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
            mon = None if input_monitor_disabled() else start_input_monitor(loop)
            try:
                if args.allow_drive and recorder is None and (mon is None or mon.error):
                    die(
                        "cannot allow drive without Freefall's input monitor"
                        + (f": {mon.error}" if mon is not None and mon.error else " (disabled by environment)")
                        + "; grant Input Monitoring/Accessibility or use dry-run",
                        EX_CONFIG,
                    )
                await serve_windows(stop)
            finally:
                if mon is not None:
                    mon.stop()
                await session.close()

    else:
        async def serve_unix(stop: asyncio.Event):
            socket_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            try:
                socket_path.unlink()
            except FileNotFoundError:
                pass
            server = await asyncio.start_unix_server(control, path=str(socket_path))
            mon = monitor_state["monitor"]
            tap = "on" if mon is not None and not mon.error else "unavailable"
            print(
                f"oceandive runtime listening on {socket_path} "
                f"(provider={cfg.provider} decider={cfg.decider} drive={'allowed' if session.consent else 'locked'} "
                f"confirmations={args.confirmations} input_monitor={tap})",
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
            mon = None if input_monitor_disabled() else start_input_monitor(loop)
            try:
                if args.allow_drive and recorder is None and (mon is None or mon.error):
                    die(
                        "cannot allow drive without Freefall's input monitor"
                        + (f": {mon.error}" if mon is not None and mon.error else " (disabled by environment)")
                        + "; grant Input Monitoring/Accessibility or use dry-run",
                        EX_CONFIG,
                    )
                await serve_unix(stop)
            finally:
                if mon is not None:
                    mon.stop()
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
