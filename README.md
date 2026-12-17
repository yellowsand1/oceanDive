# oceanDive

[![CI](https://github.com/yellowsand1/oceanDive/actions/workflows/ci.yml/badge.svg)](https://github.com/yellowsand1/oceanDive/actions/workflows/ci.yml)
[![Release](https://github.com/yellowsand1/oceanDive/actions/workflows/release.yml/badge.svg)](https://github.com/yellowsand1/oceanDive/actions/workflows/release.yml)

English | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) plugin that brings
[Freefall](https://github.com/walidboulanouar/freefall) — a voice-and-screen computer-use agent — into Harness as a
service, twelve model-facing tools and a runtime Skill.

By default the plugin starts its own **bundled Freefall runtime**: a vendored copy of Freefall 0.2.0's Python brain
(plus its local screen capture and input backends), launched on a private local control channel. No separate Freefall
installation or app is needed; the first start creates a private Python virtual environment from the vendored pinned
requirements. Set `runtime.backend: external` (or a `socketPath`) to use an existing Freefall brain/app through the
same owner-only channel `freefall mcp` uses instead. Freefall's pure logic (command grammar, drawing grammar, instant
commands, the offline decision heuristic, the safety gate and the stream guard) is ported to TypeScript, which lets
two tools work without any runtime at all:

- **`oceandive_check`** previews the safety gate's verdicts for command lines offline;
- **`oceandive_instant`** matches short phrases ("scroll down", "zoom in", "type hello") and plans their command lines.

逆向分析与移植说明见 [docs/reverse-engineering.md](docs/reverse-engineering.md)。

## What it provides

One bundle row (`id: oceandive`) mounts a Cordis service `ctx.oceandive`, twelve tools and one runtime Skill.

| Tool | Needs the runtime? | What it does |
|---|---|---|
| `oceandive_observe` | yes | Newest screen frame as a JPEG image attachment plus frame size in pixels, seq, label, input mode and tasks. Read-only. |
| `oceandive_act` | yes | Runs Freefall command lines in order through the brain's safety gate and current input mode; returns one result string per line. |
| `oceandive_instant` | only for the frame size | Matches a phrase against Freefall's instant-command grammar and plans command lines. Plans only, never acts. |
| `oceandive_check` | no | Runs lines through a ported copy of Freefall's safety gate with its offline heuristic risk checker; reports allow / confirm / deny / skipped per line. |
| `oceandive_decide` | yes | Asks the brain's configured decision backend typed `predicate`, `choice` or `score` questions about the current screen. |
| `oceandive_run_task` | yes | Starts a natural-language task for Freefall's planner (optional mode, planner `provider`, `decider` override); returns the task immediately. |
| `oceandive_task_status` | yes | Looks up one task by numeric id: title, state, notes, origin; optional `wait_ms` polls until done (max 30s). |
| `oceandive_tasks` | yes | Lists the brain's tasks. |
| `oceandive_history` | bundled runtime | Reads recent Freefall session telemetry events from `runtime.dir/runs/*.jsonl` when `runtime.logSessions` is on (optional `limit`, event `type`, `session` filter). |
| `oceandive_point` | yes | Hands one short mouse step (e.g. `Click the "Apply" button`) to Freefall's optional pointer lane (Dexter). |
| `oceandive_stop` | yes | Cancels the current task and pending commands. |
| `oceandive_set_mode` | yes | Switches modes while idle: `dry-run`, `drive` (bundled runtime with `runtime.allowDrive: true`, or app consent), `guide`; `background` needs the Freefall app client. |

The **runtime Skill** `oceandive` (`source: 'runtime'`, can be disabled with `skill: false`) teaches the model the loop
(observe → choose the smallest mechanism → check risky lines → act or run a task → verify), the full command grammar,
the input modes and the safety rules.

The plugin never bypasses Freefall's gate or posts OS events on its own. With the bundled runtime, Freefall's local
`Session` plans, gates and audits every line and Freefall's own capture/input backends act on this computer; `drive`
mode needs explicit `runtime.allowDrive: true`, and confirm-required lines are routed to dsh's user approval flow when
an approval channel is active (otherwise they fail closed). With an external brain, the Freefall app stays the client
that captures the screen and injects input, and all tools obey the modes, confirmations and rules of the connected app.
For an honest list of what is still missing compared with the Freefall app (Live/voice, background mode, `#N`
elements, pointer lane, `open`/`copy`, overlays, native decision backends, desktop UI and more), see [docs/gaps.md](docs/gaps.md).

## Requirements

- **DeepSeek Harness** `0.2.2-rc.1` or newer (`engines.dsh: >=0.2.2-rc.1 <0.4.0-0`; peer ranges cover the 0.3.0
  pre-releases too). See [Compatibility and testing status](#compatibility-and-testing-status).
- **Node.js** `^22.19.0 || >=24.0.0` (the range dsh itself supports).
- **Python 3.11+** for the online tools with the bundled runtime (the default). On first start the plugin creates a
  private virtual environment under `runtime.dir` and installs the vendored pinned requirements
  (`vendor/freefall/requirements-runtime.txt`, including pyobjc frameworks on macOS); this needs network access once.
- **External Freefall brain** only when `runtime.backend: external` (or `socketPath` is set): Freefall `0.2.x` started
  with `freefall serve` (or the macOS app's own brain), reachable on the configured port, with a Freefall client
  connected. Freefall 0.2.0's source is vendored under `vendor/freefall/` (MIT) and launched by the plugin.
- Python 3.11 is also used to regenerate the differential-testing fixture from Freefall's source (`pnpm run oracle`).

The offline tools (`oceandive_check`, and `oceandive_instant` when `width` and `height` are passed) work without any
runtime or Python.

## Install

Into a dsh profile (the same mechanism as any bundle):

```sh
# from a local checkout (this repository)
dsh plugin --profile <name> add ./oceanDive

# from a tarball built with `pnpm pack` (prepack builds lib/)
dsh plugin --profile <name> add ./oceanDive-0.2.0.tgz

# from the prebuilt GitHub Release tarball (no build step on install)
dsh plugin --profile <name> add https://github.com/yellowsand1/oceanDive/releases/download/v0.2.0/oceanDive-0.2.0.tgz

# from GitHub (pnpm builds it through `prepare`)
dsh plugin --profile <name> add github:yellowsand1/oceanDive
```

A git install fetches sources, so pnpm must be allowed to run this package's `prepare` script (it runs `tsc` and needs
the package's devDependency `typescript`). pnpm ≥10 refuses until you add the printed key to the profile's
`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  oceanDive: true
```

Verify the layer and boot:

```sh
dsh --profile <name> --dump-config   # shows "# == oceanDive" and the oceandive row
dsh --profile <name>
```

The bundle patch is one row and carries no config, so every default comes from the schema:

```yaml
- insert:
    - id: oceandive
      name: oceanDive
```

## Configuration

Override values in your profile's `cordis.patch.yml` (`$DSH_HOME/profiles/<name>/cordis.patch.yml`) by row id. A
patch replaces the row's whole `config`, so restate any keys you keep:

```yaml
- id: oceandive
  config:
    port: 8765
    timeoutMs: 120000
    skill: true
    runtime:
      backend: bundled
      python: python3
      bootstrap: true
      allowDrive: false
      confirmations: true
    check:
      confirmations: true
      threshold: 0.6
      levels: 5
      platform: auto
      fastPath: true
      timeoutMs: 2500
```

| Key | Default | Meaning |
|---|---|---|
| `port` | `8765` | Port of the Freefall brain (its WebSocket endpoint `ws://127.0.0.1:<port>/v1/session` and its control channel). Integer 1–65535. |
| `socketPath` | unset | Override the control endpoint with an external brain: a unix socket path on POSIX, or the brain endpoint JSON file on Windows. Forces `runtime.backend: external`. |
| `timeoutMs` | `120000` | Milliseconds to wait for one control response from the brain. |
| `skill` | `true` | Register the `oceandive` runtime Skill. The tools are always registered. |
| `runtime.backend` | `bundled` | `bundled` starts the vendored Freefall Python runtime with the plugin; `external` uses an existing Freefall brain (`socketPath` forces external). |
| `runtime.python` | `python3` | Python 3.11+ interpreter used to create the managed virtual environment (or the prepared interpreter when `bootstrap` is false). |
| `runtime.dir` | `$DSH_HOME/oceandive/runtime` or `~/.cache/oceanDive/runtime` | Managed directory for the venv, runtime log and control endpoint. |
| `runtime.bootstrap` | `true` | Create/update the managed venv from `vendor/freefall/requirements-runtime.txt` on first start. |
| `runtime.allowDrive` | `false` | Allow Freefall `drive` mode (real pointer and keyboard input) in the bundled runtime. |
| `runtime.confirmations` | `true` | Bundled runtime: `true` asks dsh approval for lines the gate would ask about, granting only on `allowed-once` and denying (`(not confirmed)`) when no approval channel/agent context is active; `false` applies Freefall's confirmations-off rules (quit/close still ask and can be approved or denied). A background `run_task` keeps its own approval context after the tool returns: later confirmations can be approved while dsh still has an open turn for that agent, and fail closed when the turn is closed, the task ends (done or stopped) or no answerer is available. |
| `runtime.provider` | unset | Optional planner provider override for `run_task`, e.g. `openrouter:google/gemini-3.1-flash-lite`, `deepseek:deepseek-flash` (with `DEEPSEEK_API_KEY` in the runtime environment), or `dsh:<model>` (with `runtime.dshLlmProvider`); Freefall's env vars and config still apply. |
| `runtime.decider` | unset | Optional decision backend override for `decide` and the gate, e.g. `local` or `openai:gpt-6-luna` (falls back to `local` without a key). |
| `runtime.dshLlmProvider` | unset | Registered dsh `ctx.llm` provider route (for example `deepseek`) for Freefall's `dsh:<model>` provider specs, used with `runtime.provider: dsh:<model>` and/or `runtime.decider: structured:dsh:<model>`. The bundled runtime then calls a loopback-only OpenAI-compatible bridge that forwards prompts and screen images (stored through dsh attachments) to `ctx.llm`. Bundled runtime only. |
| `runtime.display` | unset (`0`) | Bundled runtime capture display: `0` = display under the cursor, or a 1-based display index (0–64). |
| `runtime.excludeBundleIds` | `[]` | Bundled runtime: bundle identifiers excluded from macOS ScreenCaptureKit capture. |
| `runtime.fps` | unset (`4`) | Bundled runtime capture rate in frames per second (0.1–30). |
| `runtime.maxEdge` | unset (`1280`) | Bundled runtime longest edge of a captured frame in pixels (320–4096). |
| `runtime.jpegQuality` | unset (`70`) | Bundled runtime JPEG quality of captured frames (1–100). |
| `runtime.captureBackend` | unset (`auto`) | Capture backend preference: `auto`, `sck` (macOS ScreenCaptureKit) or `mss`. Bundled runtime only. |
| `runtime.maxTurns` | unset | Maximum planner turns per task (`0` = Freefall mode default, up to 100). Bundled runtime only. |
| `runtime.maxSeconds` | unset (`120`) | Maximum seconds one planner task or batch may run (1–3600). Bundled runtime only. |
| `runtime.maxTokens` | unset (`600`) | Maximum output tokens per planner turn (64–8192). Bundled runtime only. |
| `runtime.framesPerTurn` | unset (`1`) | Frames sent to the planner per turn (1–8). Bundled runtime only. |
| `runtime.riskThreshold` | unset (`0.6`) | Risk score at or above which the safety gate asks (0–1). Bundled runtime only. |
| `runtime.riskTimeoutMs` | unset (`2500`) | Safety-gate decider timeout in milliseconds (100–60000). Bundled runtime only. |
| `runtime.riskCheck` | `mutating` | Safety-gate risk-check mode: `mutating` (normal) or `off` (skips the risk decider; deny rules still apply). Bundled runtime only. |
| `runtime.riskFastPath` | `true` | Let ordinary named text-field actions skip the risk decider call. Bundled runtime only. |
| `runtime.ringSize` | `8` | Number of frames kept in Freefall's frame ring (1–64). Bundled runtime only. |
| `runtime.changeThreshold` | `1.5` | Capture change threshold: mean absolute pixel difference (0–255) that keeps a new frame. Bundled runtime only. |
| `runtime.heartbeatS` | `2` | Keep a frame at least this often even when unchanged, in seconds (0.1–60). Bundled runtime only. |
| `runtime.logSessions` | `false` | Write Freefall session telemetry JSONL (timings/events; typed text can appear) under `runtime.dir/runs`, readable by `oceandive_history`. Bundled runtime only. |
| `check.confirmations` | `true` | Offline check: whether risky actions would ask for confirmation. |
| `check.threshold` | `0.6` | Offline check: risk score (0–1) at or above which an action asks. |
| `check.levels` | `5` | Offline check: number of risk levels (2–10). |
| `check.platform` | `auto` | Offline check: `auto` follows the host (`win32` → Windows, otherwise macOS, as Freefall's brain does), or force `macos` / `windows` / `linux`. |
| `check.fastPath` | `true` | Offline check: let ordinary named text-field actions skip the risk check. |
| `check.timeoutMs` | `2500` | Offline check: decider budget per check (the offline checker answers immediately, so this rarely matters). |

Every tool call may override the check defaults for that call: `oceandive_check` takes `platform`, `confirmations`,
`threshold`, `levels` and `fastPath`; `oceandive_instant` takes `platform` (`auto` | `macos` | `windows` | `linux`).

## Use

With the default bundled runtime, no setup is needed: the plugin starts its runtime itself and the first start may
take a moment while it installs the pinned Python dependencies into its private venv. To use an external Freefall brain
instead (`runtime.backend: external` or `socketPath`), start it and connect the app (default port 8765):

```sh
freefall serve --provider openrouter:anthropic/claude-haiku-5.5 --decider openai:gpt-6-luna
```

Then let the model use the tools, or call the service from your own plugin (`ctx.oceandive`):

```ts
// Inside a plugin that injects 'oceandive':
const frame = await ctx.oceandive.observe()          // { seq, label, mode, width, height, tasks, image, imageNote }
const lines = await ctx.oceandive.act(['click 640 400']) // result strings from the brain
const verdicts = await ctx.oceandive.check({ lines: ['type "send Bob the report"'] })
const instant = await ctx.oceandive.instant({ text: 'scroll down', width: frame.width, height: frame.height })
const task = await ctx.oceandive.runTask({ text: 'Find Jev in the browser' })
```

A typical model flow:

1. `oceandive_observe` → get the frame image and its pixel size (`width`, `height`).
2. `oceandive_instant` with `width`/`height` (and `pointer_x`/`pointer_y` for clicks) when the request looks like an
   instant phrase; if `matched` is true, run the returned `lines` with `oceandive_act`.
3. `oceandive_check` on risky lines (send, delete, pay, credentials) to preview verdicts; remember it is an offline
   heuristic preview and `oceandive_act` always goes through the brain's real gate.
4. `oceandive_act` for explicit command lines, or `oceandive_run_task` for a goal the planner should carry out on fresh
   frames; follow it with `oceandive_task_status` and more `oceandive_observe` calls.
5. `oceandive_stop` when asked, or when something goes wrong.

### Command grammar (for `oceandive_act` and `oceandive_check`)

One command per line; coordinates are pixels of the newest observed frame.

```text
move X Y            click X Y [left|right|middle] [xN]     double X Y
drag X1 Y1 X2 Y2    scroll X Y DX DY                        type "text"
press KEY[+KEY]     hold KEY | release KEY                  wait MS
hold mouse [left|right|middle] | release mouse
inspect X Y W H     say "short reply"                       done "summary"
task add "..." | task activate ID | task done ID | note "..."
point "Click the \"Apply\" button"    (pointer lane, when configured)
press #N            type #N "text"      focus #N             (accessibility element N)
open "Safari"       open "Downloads"    open "https://example.com"
open "mailto:hello@example.com?subject=Hi%20there"
point X Y ["label"] | point #N ["label"]                     (Guide mode: show, never act)
circle X Y R | arrow X1 Y1 X2 Y2 | highlight X Y W H | box ... | label ... | card ... | text ... | answer ... | clear
```

Element references (`#N`) only work online: the brain resolves them against the accessibility element table the app
gave the planner for the current turn. Offline, `oceandive_check` reports such lines as skipped (with the parser's
reason) and `oceandive_instant` never produces them.

### Tools in detail

- **`oceandive_observe`** (`include_image?: boolean`, default true) calls the brain's `observe` operation, decodes the
  JPEG's SOF header to learn the frame's pixel size, and saves the image through dsh's attachment service
  (`ctx.get('attachments')?.saveImage`). The rendered result is a compact JSON summary followed by the image block.
  When the attachments service is missing or saving fails, the tool still returns the frame metadata with
  `image: null` and an `imageNote` explaining why. The attachment's normalized dimensions may differ from the frame
  `width`/`height`; commands always use the frame's pixel coordinates.
- **`oceandive_act`** (`lines: string[]`) rejects empty lists, empty lines and embedded newlines before contacting the
  brain, then sends the batch to the brain's `act` operation. That operation also runs the lines through the same
  safety gate, mode checks and client acknowledgements as a planner turn, and stops early if a line is denied or
  interrupted.
- **`oceandive_instant`** (`text`, optional `app`, `width`, `height`, `pointer_x`, `pointer_y`, `platform`) runs the
  ported `instant.match` grammar. Matched phrases need a frame: pass `width` and `height` from `oceandive_observe`, or
  omit both and the plugin reads the brain's newest frame (only `observe` is called; the image is discarded). Scrolls
  land at `pointer_x`/`pointer_y` when both are given, else the frame centre; click-type phrases require the pointer.
  Repeat phrases ("again", "a little more") need the brain's last-scroll state, so offline they return
  `matched: false`; with the brain running, `oceandive_run_task` runs instant commands itself.
- **`oceandive_check`** (`lines`, optional `context`, `under`, `targets`, `held`, `platform`, `confirmations`,
  `threshold`, `levels`, `fastPath`) builds a fresh ported `SafetyGate` with the offline `LocalDecider` and evaluates
  each line in order (so `hold`/`release` state carries across lines). `targets` are accessibility element details
  (`role`, `title`, `label`, `placeholder`, `help`, `id`, `subrole`, `dialog`, `ancestor`, `enabled`) the action would
  land on; `under` and `context` are the strings the real gate would ask about. Each result carries `status`,
  `reason`, `risk`, `backend` and `fast`. This is deliberately a preview: the brain may run a different decider
  model, more targets, and app-side confirmations.
- **`oceandive_decide`** (`questions: [{ name, kind, instructions, options?, levels? }]`, optional `decider`): `choice`
  questions need non-empty `options`; `score` questions take `levels` 2–10; `predicate` answers a probability. Only the
  documented fields for each kind are sent to the brain. Answers come back normalized (`probability`, `choice`,
  `probabilities`, `score`, `latency_ms`, `backend`, `confidence`). With the bundled runtime, `decider` overrides the
  decision backend for this call (for example `local` or `structured:dsh:<model>` when `runtime.dshLlmProvider` is set).
- **`oceandive_run_task`** (`text`, optional `mode`, `provider`, `decider`) calls the brain's `run_task`; the brain
  picks a routine or instant command when it can, else plans with its model. `drive` requires `runtime.allowDrive: true`
  (bundled runtime) or consent granted in the app (external brain). `provider`/`decider` are `vendor:model` strings
  such as `openrouter:anthropic/claude-haiku-5.5`, `fake:demo` or `local`. A non-instant task needs an API key for the
  planner provider configured for Freefall (for example `OPENROUTER_API_KEY`, or `runtime.provider`).
- **`oceandive_task_status`** (`task_id`, optional `wait_ms`) / **`oceandive_tasks`** return normalized tasks
  (`task_id`, `title`, `state`, `notes`, `origin`); `wait_ms` polls until the task is `done` or `stopped` (or the wait ends).
- **`oceandive_point`** (`instruction`) sends one `point "..."` line through `act`, escaping `\` and `"` exactly like
  `freefall mcp`'s `freefall_point`. It needs the brain started with `FREEFALL_POINTER` and a client capturing one
  target app.
- **`oceandive_stop`** calls the brain's `stop`; **`oceandive_set_mode`** (`mode`) calls `set_mode` while idle. The
  bundled runtime offers `dry-run`, `drive` (only with `runtime.allowDrive: true`) and `guide`; `background` needs the
  Freefall app client. Errors from the brain are surfaced with extra hints for common cases (unknown task, drive
  consent, unavailable mode).

## Safety and privacy

- The plugin only talks to Freefall over a local control channel: with the bundled runtime a unix socket under the
  private `runtime.dir` (directory mode `0700`) on POSIX, or a loopback TCP port guarded by a random per-run token in
  `runtime.dir/control.json` on Windows; with an external brain the endpoint under `~/.freefall/` as before. The plugin
  makes no network requests itself and has no telemetry. The bundled runtime's first bootstrap downloads pinned Python
  wheels from PyPI, and Freefall's planner/decider providers make requests according to your configuration.
- Screen frames leave the machine only through Freefall itself, according to Freefall's own settings and the model
  provider you configured there, or through dsh's `ctx.llm` when `runtime.dshLlmProvider` routes the planner there
  (configured in dsh, using dsh's own model provider and credentials). This plugin sends an observed frame to dsh's
  attachment store (when the attachments service is present) so the model can see it as a tool result image. The
  optional dsh LLM bridge listens only on `127.0.0.1` behind a per-start random bearer token and keeps planner
  requests on loopback inside the plugin. `runtime.logSessions` writes Freefall telemetry JSONL under the private
  runtime directory (owner-only; turn records can contain typed text), and `oceandive_history` only reads that
  directory.
- The plugin never reads, stores or asks for credentials. Freefall's gate and command parser refuse overlay text that
  asks for passwords or codes; password and secure fields are Freefall's business and are never read by this plugin.
- `oceandive_act` and `oceandive_point` go through the brain's real safety gate, current mode and confirmations
  (app-side with an external brain). With the bundled runtime and `runtime.confirmations: true`, a line the gate would
  ask about is sent through a private local confirmation channel to dsh's `ctx.approval`; only an explicit
  `allowed-once` lets it run, and without an approval service, an active agent turn or a grant it is denied
  (`(not confirmed)`). With `runtime.confirmations: false`, Freefall's confirmations-off rules apply (quit/close still
  ask and can be approved or denied). `oceandive_check` is a local heuristic preview (offline `LocalDecider`), not an
  authorization: do not treat `allow` from `oceandive_check` as permission to bypass a brain refusal or a confirmation.
- If a line is denied or not confirmed, report it and ask the user. In the bundled runtime Freefall's own OS input
  monitor provides the kill switch (press Esc twice to stop the current run before its next input) and interrupts the
  current run on real user input; the next call starts fresh. If the input monitor is unavailable, a real drive
  runtime refuses to start. A background `run_task` keeps its own approval context after the tool call returns, so
  its later confirmations can still request dsh approval while that agent's turn remains open; when the turn closes,
  the task ends (done or stopped), or no answerer is available, they fail closed.
- Tool failures keep the brain's original error text (and hints where the plugin adds them). Cancellation through
  `exec.signal` aborts the control connection; a call that timed out leaves no background work running in the plugin.

## Compatibility and testing status

- **Declared compatibility**: `engines.dsh: >=0.2.2-rc.1 <0.4.0-0`; peer dependencies on
  `@deepseek-ai/dsh-{tools,skill,llm,attachment,util-values}` cover `>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`;
  `@deepseek-ai/cordis ^4.1.0` and `@deepseek-ai/schemastery ^3.19.0`. `dsh.compatibility` lists `0.2.2-rc.1` and
  `0.3.0-rc.2` as compatible.
- **Actually exercised here (dsh 0.2.2-rc.1, Node 24.14)**: installed the bundle into a temporary profile with
  `dsh plugin add` both from the local checkout and from the packed tarball, confirmed `--dump-config` shows the layer,
  booted the web profile with the plugin and a probe plugin, and saw `ctx.oceandive`, the twelve tools and the
  `oceandive` runtime Skill registered. The probe also executed the tools through dsh's real tool executor (argument
  validation, canonical output validation, content rendering) against a fake control server, and separately with the
  plugin's bundled runtime (still frame + recording input backend, `runtime.allowDrive: true`, `confirmations` off)
  including recorded pointer/keyboard events, tasks, the real dsh `ctx.llm` service with a fake adapter (planner prompt
  and screen image crossing the loopback bridge), a per-call `structured:dsh` decider override and `oceandive_history`
  reading the runtime's telemetry JSONL. The default managed-venv bootstrap was run once with a real Python 3.11 here
  (pip install into `runtime.dir/venv`). The opt-in real-model smokes were also run once locally with a DeepSeek key
  from the launch environment (never printed): direct Freefall `structured:deepseek:deepseek-flash` + planner, and the
  full real dsh web profile → plugin loopback bridge → dsh `ctx.llm` route `deepseek-official/deepseek-flash`; CI does
  not run them because they need a key.
- **dsh 0.3.0-rc.2**: the APIs this plugin uses (`defineTool`, `ToolDefinition.output`, `validateJsonSchemaValue` is
  used only in tests, `SkillRegistration`, `AttachmentStore.saveImage`, Cordis `Service`/`Context`) were checked
  against the 0.3.0-rc.2 source tree, but that release was not booted here.
- **Bundled runtime**: Freefall 0.2.0's Python source is vendored under `vendor/freefall/` and started by
  `python/oceandive_runtime.py`. Automated tests use a still capturer and a recording input backend and cover observe,
  act (dry-run and drive planning, gate and recorded events), protocol errors, stale endpoints, startup exit codes,
  decide, instant run_task, tasks, modes, confirmations and drive consent, Esc-twice kill switch and user-input
  interruption (synthetic monitor events), the confirmation bridge granted/denied through dsh approval, refusal to
  drive without an input monitor, capture tuning flags, and the `dsh:<model>` planner route through a fake
  OpenAI-compatible bridge; supervisor unit tests cover managed-venv bootstrap and failures, requirements stamp
  invalidation, startup timeout, concurrent startup, the win32 loopback-token endpoint, confirmation bridge
  fail-closed paths, source-aware background approval retention and terminal-state cleanup, task wait polling
  (including stopped tasks), history filtering and provider error hints. `pnpm test` currently runs 7 files / 90 tests;
  `scripts/runtime-smoke.mjs` runs 54 checks. CI runs the runtime smoke on Ubuntu, macOS and Windows. Real ScreenCaptureKit capture through the
  bundled runtime was verified on macOS; real OS input injection through Quartz/Win32 was not exercised by automated
  tests (events were recorded instead).
- **External brain**: the control protocol is taken from Freefall 0.2.0's `mcp/__init__.py` (`Bridge`) and
  `server/session.py` (`Session.call`), and tests drive fake unix-socket and loopback-token servers that speak that
  protocol, including `{offline: true}`, `{error: ...}`, malformed replies, timeouts and aborts. No live Freefall app
  was available.
- **Windows**: the endpoint-file + token path and TCP transport are implemented and unit-tested with a fake loopback
  server (on macOS with `platform: 'win32'`); the vendored Python runtime smoke runs on a real Windows runner in CI.
  The dsh plugin itself has not been booted on a Windows host.

## Development

```sh
pnpm install
pnpm run build          # tsc -> lib/
pnpm test               # build + vitest
pnpm run typecheck
pnpm run oracle         # regenerate tests/fixtures/oracle.json from Freefall's Python source
pnpm run test:runtime   # vendored Freefall runtime smoke test (needs Python 3.11+ and requirements-runtime.txt)
```

The runtime smoke test uses a still frame and a recording input backend, so it never touches the real screen or posts
OS input events. To prepare an interpreter for it:

```sh
python3.11 -m venv .venv-runtime
.venv-runtime/bin/pip install -r vendor/freefall/requirements-runtime.txt
OCEANDIVE_PYTHON=.venv-runtime/bin/python pnpm run test:runtime
```

The differential oracle regenerates itself from a Freefall checkout:

```sh
git clone https://github.com/walidboulanouar/freefall refs/freefall   # 0.2.0; refs/ is git-ignored
FREEFALL_SRC=refs/freefall/src pnpm run oracle   # defaults to refs/freefall/src
```

`tests/fixtures/oracle.json` holds 1,440 cases produced by Freefall 0.2.0's own Python modules (`commands`,
`draw`, `instant`, `decide.local`, `safety.gate`, `open_links`, `brain.stream_guard`); `tests/oracle.test.ts`
asserts the TypeScript port returns identical results for every one of them. On top of that, `tests/plugin.test.ts`
mounts the real Cordis service against a fake control server and checks every tool's canonical output against its
declared output schema, and `tests/bridge.test.ts` covers the transport, protocol errors, timeouts, aborts and the
Windows endpoint flow. The fixture is generated with Python 3.11; Python 3.12 changed float `sum()` to a compensated
sum, which shifts `LocalDecider` choice probabilities by one unit in the last place, so the CI oracle job pins Python
3.11.

To run the dsh integration check locally against a throwaway web profile:

```sh
DSH_HOME=/tmp/dsh-it dsh --profile it --from-default-profile web --dump-config > /dev/null
DSH_HOME=/tmp/dsh-it dsh plugin --profile it add .
DSH_HOME=/tmp/dsh-it node scripts/dsh-integration.mjs it
```

It boots `dsh --profile it --no-open --port 0` with a patch that points oceanDive at a fake control socket and mounts
`tests/dsh/probe.mjs`, which executes every `oceandive_*` tool through `ctx.tools.execute` (including the real
attachments service) and asserts the results. With `--bundled` it instead lets the plugin start its vendored runtime
(still frame + recording input backend) and mounts `tests/dsh/probe-bundled.mjs`; add `--bootstrap` to exercise the
managed-venv bootstrap from scratch (`OCEANDIVE_PYTHON` must then point at a Python 3.11+ interpreter):

```sh
OCEANDIVE_PYTHON=python3 DSH_HOME=/tmp/dsh-it node scripts/dsh-integration.mjs it --bundled --bootstrap
```

Opt-in real-model checks (skipped without credentials, never run by CI; the key is read from the launch environment
and never printed):

```sh
# Freefall direct provider: structured decider + dry-run planner on a still frame
OCEANDIVE_PYTHON=python3 DEEPSEEK_API_KEY=... node scripts/real-llm-smoke.mjs
# Isolated dsh profile -> plugin loopback bridge -> dsh ctx.llm -> DeepSeek
OCEANDIVE_PYTHON=python3 DEEPSEEK_API_KEY=... node scripts/dsh-real-llm-smoke.mjs
```

Source layout:

| Path | Role |
|---|---|
| `src/core/` | TypeScript port of Freefall's pure logic: commands, draw, keys, open links, platforms, instant, decider contract, local decider, safety gate, stream guard. |
| `src/protocol.ts` | Control protocol constants, payload types and runtime validators; control endpoint path helpers. |
| `src/bridge.ts` | `OceanDiveClient`: NDJSON control-channel transport and typed wrappers for the eight operations. |
| `src/jpeg.ts` | JPEG SOF dimension reader used for frame sizes. |
| `src/config.ts` | Schemastery `Config` schema and `resolveConfig`. |
| `src/operations.ts` | Offline `runCheck` (safety gate preview) and `runInstant` (instant match + plan). |
| `src/tools.ts` | The twelve `defineTool` definitions, schemas and renderers. |
| `src/history.ts` | Local Freefall telemetry JSONL reader for `oceandive_history`. |
| `src/llm-proxy.ts` | Loopback OpenAI-compatible bridge from Freefall's `dsh:<model>` provider to dsh `ctx.llm`. |
| `src/skill.ts` | The `oceandive` runtime Skill content. |
| `src/service.ts` | `OceanDiveService` (`ctx.oceandive`): registration, observation image attachment, host methods. |
| `src/index.ts` | Default service export plus public named exports. |
| `src/runtime.ts` | `BundledRuntime`: managed venv bootstrap, spawns the vendored runtime, waits for its endpoint, stops it. |
| `python/oceandive_runtime.py` | Local Freefall runtime shim: Freefall `Session` + local capture/input backends behind the control protocol. |
| `vendor/freefall/` | Vendored Freefall 0.2.0 Python brain (MIT), pinned `requirements-runtime.txt` and attribution. |
| `scripts/oracle.py` | Differential oracle generator (runs the original Python modules). |
| `scripts/runtime-smoke.mjs` | Smoke test for the vendored runtime with a still frame and recorded input. |
| `scripts/dsh-integration.mjs`, `tests/dsh/probe.mjs` | Real dsh integration check: boots a web profile with a fake brain socket and exercises every tool. |
| `scripts/real-llm-smoke.mjs` | Opt-in real provider API smoke (structured decider + dry-run planner). |
| `scripts/dsh-real-llm-smoke.mjs`, `tests/dsh/probe-real-llm.mjs` | Opt-in real dsh `ctx.llm` provider smoke in an isolated `DSH_HOME`. |

## CI and releases

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests and manual dispatches:

- **test** — `pnpm install --frozen-lockfile`, `pnpm run typecheck` and `pnpm test` on Node 22.19.0 and 24.x;
- **oracle** — fetches Freefall 0.2.0 at the pinned commit, verifies `vendor/freefall/src/freefall` is identical to
  upstream, regenerates `tests/fixtures/oracle.json` and fails if the committed fixture has drifted;
- **runtime** — on Ubuntu, macOS and Windows with Python 3.11, installs `vendor/freefall/requirements-runtime.txt` and
  runs `scripts/runtime-smoke.mjs` against the vendored runtime (still-frame capture + recorded input);
- **package** — runs `pnpm pack`, checks the tarball file list (including `python/` and `vendor/freefall/` sources, no
  Python bytecode caches), installs both the tarball and the checkout into fresh dsh 0.2.2-rc.1 profiles to verify the
  composed `# == oceanDive` / `id: oceandive` row, then boots a web profile with a probe plugin and a fake brain Unix
  socket and drives all twelve tools (plus image attachment and schema rejection checks) through the real
  `ctx.tools.execute`; it then repeats the run with the plugin's bundled Freefall Python runtime (still frame +
  recording input backend, checking recorded events and the instant task flow), once with a preinstalled interpreter
  and once with the plugin-managed venv bootstrap.

`.github/workflows/release.yml` runs on `v*` tag pushes (or manually with an existing tag from
**Actions → Release → Run workflow**): it checks that the tag matches `package.json`, runs the type checks, tests and
the bundled runtime smoke, verifies the tarball contains the runtime files (and no Python bytecode caches), packs
`oceanDive-<version>.tgz` with a SHA-256 checksum, and attaches both to the GitHub Release. npm publishing is not
automated because npm rejects the mixed-case name `oceanDive` for new packages. `.github/dependabot.yml` keeps the
GitHub Actions and pnpm dependencies updated weekly.

## Limitations

- `oceandive_instant` cannot resolve "again" / "a little more" offline because it does not know the brain's last
  scroll; use `oceandive_run_task` or explicit lines for those.
- `oceandive_check` cannot resolve `#N` element references (it has no element table) and uses only the offline
  heuristic decider; treat its verdicts as a preview.
- The plugin assumes a Freefall brain that exposes the control operations of Freefall 0.2.x (`observe`, `act`,
  `decide`, `run_task`, `task_status`, `tasks`, `stop`, `set_mode`); other versions fail with a clear remote or
  protocol error.
- `oceandive_observe` depends on dsh's attachment service for the image; without it the tool returns metadata and a
  note instead of a picture.
- The bundled runtime offers `dry-run`, `drive` (with `runtime.allowDrive: true`, and only when Freefall's OS input
  monitor is available; Linux has no monitor, so real drive is refused) and `guide` as a non-acting planner (no
  visible drawing overlay). `background` mode, accessibility element commands (`#N`), the pointer lane
  (`oceandive_point`), `open`/`copy` lines and overlays need the Freefall app client (external brain).
  `runtime.confirmations: true` routes confirm-required lines to dsh approval; background `run_task` confirmations
  use the task's retained context while dsh has an open turn and fail closed otherwise.
- `run_task` with a non-instant task needs a planner model. With the bundled runtime you can either let Freefall call
  its own provider (for example `runtime.provider: deepseek:deepseek-flash` with `DEEPSEEK_API_KEY`, or
  `OPENROUTER_API_KEY`) or route the planner through dsh's `ctx.llm` with `runtime.provider: dsh:<model>` plus
  `runtime.dshLlmProvider: <registered dsh route>`; the bridge needs dsh's attachments service for screen images and
  routes the planner plus Freefall's JSON `structured:dsh:<model>` decider (configured via `runtime.decider` or a
  per-call `oceandive_decide` `decider`). Native decision backends and the offline `local` fallback are unchanged, and
  a model whose resolved `inputModalities` lack `image` is rejected with a clear 400 before the upstream call.
- `oceandive_history` only reads logs written after `runtime.logSessions: true`, and only from the bundled runtime's
  `runs/` directory; it is not a replay engine and does not read an external brain's logs.
- Freefall Live (realtime voice/video) is not exposed by the control protocol or this plugin. See [docs/gaps.md](docs/gaps.md)
  for the full list of gaps and the roadmap.

## License

MIT. See [LICENSE](LICENSE). The pure-logic port in `src/core/` and the vendored Freefall Python source in
`vendor/freefall/` are from Freefall (https://github.com/walidboulanouar/freefall), Copyright (c) 2026 Freefall
contributors, MIT License.
