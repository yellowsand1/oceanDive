# Changelog

## Unreleased

- **Second gap-fill batch**: `oceandive_history` gained optional `type` and `session` filters. More Freefall
  tuning is exposed: `runtime.{riskCheck, riskFastPath, ringSize, changeThreshold, heartbeatS}` (with unit, runtime
  startup-arg and smoke coverage, including exit code 78 for invalid values). Brain errors now add actionable hints
  for provider authentication (401/403), rate limits/quotas (429), missing routes (404), provider timeouts and task
  time limits. Added opt-in real-model smokes: `scripts/real-llm-smoke.mjs` (Freefall direct provider structured
  decider + dry-run planner) and `scripts/dsh-real-llm-smoke.mjs` + `tests/dsh/probe-real-llm.mjs` (isolated
  `DSH_HOME`, real dsh web profile -> plugin loopback bridge -> dsh `ctx.llm` -> real model). Both were run locally
  with a DeepSeek key from the launch environment (not printed; CI still skips without keys). Tests: 7 files / 90
  tests; runtime smoke 54 checks.

- **Review fixes**: background approval retention is now source-aware (the bundled shim labels confirmations as
  `act` or background `task` + task id, so foreground and background confirmations cannot borrow each other's agent
  context) and is cleared on any terminal task state (`done` or `stopped`); `oceandive_task_status` `wait_ms` also
  stops polling on `stopped`. Bundled telemetry always writes to `runtime.dir/runs` even when `FREEFALL_RUNS_DIR`
  or Freefall config points elsewhere, so `oceandive_history` finds it. Config validation rejects
  `runtime.decider: structured:dsh:<model>` without `runtime.dshLlmProvider`. Updated the model-facing Skill, READMEs
  and gap notes (history tool row, background approval wording, bundled app-only errors). Tests: 7 files / 90 tests,
  runtime smoke 54 checks.
- **Expanded runtime tuning and telemetry**: new `runtime.{captureBackend, maxTurns, maxSeconds, maxTokens,
  framesPerTurn, riskThreshold, riskTimeoutMs, logSessions}` options pass through to the bundled runtime;
  `logSessions: true` writes Freefall session telemetry JSONL under `runtime.dir/runs`.
- **`oceandive_history` (12th tool) + history reader**: `src/history.ts` reads recent Freefall telemetry events from
  the bundled runtime's `runs/*.jsonl` (newest 20 files, malformed/truncated lines skipped, `limit` 1–200, default
  50). Returns `enabled: false` before logging is on; external brains return a clear bundled-runtime error.
- **Per-call decider override and model guard**: `oceandive_decide` accepts optional `decider` for the bundled
  runtime (for example `structured:dsh:<model>`), scoped with a Python `contextvars.ContextVar`; the dsh LLM bridge
  now rejects requests carrying images when `llm.resolveModelInfo` reports no `image` input modality with a clear 400.
  Freefall's missing-key error maps to an actionable hint for both `deepseek:*` and `dsh:<model>`.
- **Long-task/confirmation improvements**: background `run_task` retains the captured approval context (without the
  finished tool signal) until the task finishes/stops so later confirmations can still ask dsh while its turn is open
  (still fail-closed with no open turn/answerer); `oceandive_task_status` accepts `wait_ms` (0–30000) to poll until a
  task completes, cancellable via the tool signal.
- **Real dsh `ctx.llm` integration and cross-platform CI**: the real-profile probe registers a fake dsh `LlmAdapter`
  and, with the bundled runtime, exercises the planner prompt + screen image over the loopback bridge, a per-call
  `structured:dsh:<model>` decider, background `run_task`/`task_status` and `oceandive_history`. A new CI
  `integration` job runs the fake-control and bundled real-profile flows on macOS and Windows (`dsh.cmd` handling).
- **Honest app-only failures pinned by tests**: runtime smoke asserts live `open`/`copy` lines report
  `needs the Freefall app client`; background mode, `#N` elements, pointer lane, guide overlay and private capture
  remain unavailable without the Freefall app client and are documented in `docs/gaps.md`.
- New tests: `tests/llm-proxy.test.ts` (now 5), `tests/unit.test.ts` history reader tests, `tests/plugin.test.ts`
  history/decider/wait_ms validation, `tests/runtime.test.ts` background approval/wait behavior and startup flags;
  runtime smoke now runs 54 checks. `pnpm test` now runs 7 files / 90 tests.

- **Real OS input monitor and kill switch in the bundled runtime**: Freefall's `UserInputMonitor` and shared
  `KillSwitch` are wired to the local runtime. Esc twice stops the current run before its next input, real user
  input interrupts the active run, and the switch resets before the next `act`/`decide`/`run_task`. The startup line
  reports `input_monitor=on|unavailable`; a real drive runtime refuses to start when the monitor is unavailable.
  Synthetic monitor events (`OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS`) keep tests off real OS input.
- **Interactive confirmations through dsh approval**: a private local confirmation bridge (`src/confirm.ts`,
  unix socket on POSIX / loopback token on Windows) forwards Freefall gate confirmations from the bundled runtime to
  dsh's `ctx.approval` for the active tool call. Only `allowed-once` grants the line; missing approval service/context,
  rejection, cancellation, timeout or malformed requests fail closed (`(not confirmed)`). With
  `runtime.confirmations: false` Freefall's confirmations-off rules apply. Background `run_task` confirmations use
  the task's retained context while its dsh turn is open and fail closed otherwise (see the review fixes below).
- **Capture tuning config**: new `runtime.{display, excludeBundleIds, fps, maxEdge, jpegQuality}` options pass
  through to Freefall's config loader for the bundled runtime; the fake-frame capturer honors `maxEdge`.
- **dsh `ctx.llm` planner bridge**: `runtime.provider: "dsh:<model>"` with `runtime.dshLlmProvider` starts a
  loopback-only OpenAI Chat Completions compatible bridge (`src/llm-proxy.ts`, per-start bearer token). The bundled
  runtime registers a `dsh` Freefall provider that sends planner requests (messages, streamed text deltas, usage) and
  screen images (stored through dsh attachments before becoming `ImageBlock`s) to dsh's `ctx.llm`, so a DeepSeek
  provider configured only inside dsh can plan `run_task` without `DEEPSEEK_API_KEY` in Freefall's environment.
  Freefall's JSON `structured:dsh:<model>` decider can use the same bridge when explicitly configured (for example
  `runtime.decider: structured:dsh:<model>`); native decision backends and the default/offline `local` fallback are
  unchanged. Direct Freefall providers such as `deepseek:deepseek-flash` remain available unchanged.
- New tests: `tests/confirm.test.ts` (4), `tests/llm-proxy.test.ts` (now 5), `OceanDiveService` approval routing and LLM
  bridge startup in `tests/runtime.test.ts` (now 16), config validation in `tests/unit.test.ts`, and runtime smoke
  checks for kill switch, user-input interruption, confirmation bridge, monitor refusal, capture tuning and the
  `dsh:<model>` planner route and `structured:dsh:<model>` decider through a fake OpenAI-compatible bridge (included
  in the 54 checks total below). `pnpm test` runs 7 files / 90 tests. Added `docs/gaps.md` with the honest gap audit
  and roadmap, and updated READMEs, Skill and reverse-engineering notes.
- Expanded bundled-runtime coverage: unit tests for venv/bootstrap failures, requirements stamp invalidation,
  startup timeout, concurrent `ensureStarted`, the win32 loopback-token endpoint and runtime startup errors surfaced
  through the service; runtime smoke tests for protocol errors, stale endpoints, startup exit codes and Windows
  endpoint handling; the dsh integration driver can exercise the managed-venv bootstrap with `--bootstrap`.
- CI runs the bundled runtime smoke on Ubuntu, macOS and Windows, verifies the vendored Freefall source matches the
  pinned upstream commit, and drives the bundled runtime inside dsh both with a preinstalled interpreter and with the
  plugin-managed bootstrap. The Release workflow now runs the runtime smoke and verifies runtime files (and no Python
  bytecode caches) in the tarball before publishing.

## 0.2.0 (2026-12-16)

- **Bundled Freefall runtime (default)**: Freefall 0.2.0's Python brain source is vendored unmodified under
  `vendor/freefall/` (MIT, pinned `requirements-runtime.txt`) and started by the plugin through
  `python/oceandive_runtime.py`, so no separate Freefall installation or app is needed. `src/runtime.ts`
  (`BundledRuntime`) bootstraps a managed Python 3.11+ virtual environment under `runtime.dir` and supervises the
  runtime process on a private local control endpoint. `runtime.backend: external` (or a `socketPath`) keeps using an
  existing Freefall brain/app; the control protocol is unchanged.
- Runtime configuration: `runtime.{backend, python, dir, bootstrap, allowDrive, confirmations, provider, decider}` and
  new `OCEANDIVE_RUNTIME` error code for bootstrap/startup failures. The bundled runtime offers `dry-run`, `drive`
  (requires `runtime.allowDrive: true`) and `guide`; lines the gate would ask about are denied while
  `runtime.confirmations` is true.
- `tests/runtime.test.ts` covers the supervisor with a fake interpreter, and `scripts/runtime-smoke.mjs`
  (`pnpm run test:runtime`) exercises the real vendored runtime on a still frame and a recording input backend; a
  `runtime` CI job runs it on Python 3.11.
- Real dsh integration check (`scripts/dsh-integration.mjs` + `tests/dsh/probe.mjs`) wired into CI: boots a web
  profile on dsh 0.2.2-rc.1, drives all eleven `oceandive_*` tools through `ctx.tools.execute` against a fake control
  socket, and checks the image attachment and schema rejections.

## 0.1.0 (2026-12-16)

First release.

- Cordis service `ctx.oceandive` (`OceanDiveService`) provided by the `oceanDive` bundle (`cordis.patch.yml` row `id: oceandive`).
- Eleven model-facing tools: `oceandive_observe`, `oceandive_act`, `oceandive_instant`, `oceandive_check`, `oceandive_decide`,
  `oceandive_run_task`, `oceandive_task_status`, `oceandive_tasks`, `oceandive_point`, `oceandive_stop`, `oceandive_set_mode`.
- Runtime Skill `oceandive` with the workflow, command grammar, modes and safety rules (disable with `skill: false`).
- Control-channel client for a running Freefall 0.2.x brain: POSIX unix socket `~/.freefall/control-<port>.sock`, Windows
  endpoint file `~/.freefall/control-<port>.json` with loopback token, NDJSON request/response, timeouts and `AbortSignal`.
- TypeScript port of Freefall's pure logic: command lines, draw lines, key names, open links, platforms, instant commands,
  decision contract, offline local decider, safety gate, stream guard.
- Offline tools: `oceandive_check` (safety gate preview with the local heuristic decider) and `oceandive_instant` (instant
  grammar match and plan).
- `oceandive_observe` saves the frame through dsh's attachment service and renders it as an image block; frame pixel
  dimensions are read from the JPEG SOF header.
- Differential oracle (`scripts/oracle.py`, 1,440 cases) generated from Freefall 0.2.0's Python modules and replayed by
  `tests/oracle.test.ts`; bridge and plugin tests use fake unix/loopback control servers and real Cordis contexts.
- Configuration: `port`, `socketPath`, `timeoutMs`, `skill`, and `check.{confirmations,threshold,levels,platform,fastPath,timeoutMs}`.
- GitHub Actions CI (Node 22.19 / 24 tests, Freefall 0.2.0 oracle-drift check, tarball and dsh 0.2.2-rc.1 install smoke
  checks), a tag-triggered Release workflow that attaches `oceanDive-<version>.tgz` and its SHA-256 checksum to the
  GitHub Release, and weekly Dependabot updates.
