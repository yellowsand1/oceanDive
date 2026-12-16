# oceanDive

[![CI](https://github.com/yellowsand1/oceanDive/actions/workflows/ci.yml/badge.svg)](https://github.com/yellowsand1/oceanDive/actions/workflows/ci.yml)
[![Release](https://github.com/yellowsand1/oceanDive/actions/workflows/release.yml/badge.svg)](https://github.com/yellowsand1/oceanDive/actions/workflows/release.yml)

English | [中文](README.zh.md)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) plugin that brings
[Freefall](https://github.com/walidboulanouar/freefall) — a voice-and-screen computer-use agent — into Harness as a
service, eleven model-facing tools and a runtime Skill.

The plugin talks to a running **Freefall brain** over the same owner-only local control channel that Freefall's own
`freefall mcp` server uses, so the Freefall app stays the thing that captures the screen and injects mouse and keyboard
input. Freefall's pure logic (command grammar, drawing grammar, instant commands, the offline decision heuristic, the
safety gate and the stream guard) is ported to TypeScript, which lets two tools work without a brain at all:

- **`oceandive_check`** previews the safety gate's verdicts for command lines offline;
- **`oceandive_instant`** matches short phrases ("scroll down", "zoom in", "type hello") and plans their command lines.

逆向分析与移植说明见 [docs/reverse-engineering.md](docs/reverse-engineering.md)。

## What it provides

One bundle row (`id: oceandive`) mounts a Cordis service `ctx.oceandive`, eleven tools and one runtime Skill.

| Tool | Needs a brain? | What it does |
|---|---|---|
| `oceandive_observe` | yes | Newest screen frame as a JPEG image attachment plus frame size in pixels, seq, label, input mode and tasks. Read-only. |
| `oceandive_act` | yes | Runs Freefall command lines in order through the brain's safety gate and current input mode; returns one result string per line. |
| `oceandive_instant` | only for the frame size | Matches a phrase against Freefall's instant-command grammar and plans command lines. Plans only, never acts. |
| `oceandive_check` | no | Runs lines through a ported copy of Freefall's safety gate with its offline heuristic risk checker; reports allow / confirm / deny / skipped per line. |
| `oceandive_decide` | yes | Asks the brain's configured decision backend typed `predicate`, `choice` or `score` questions about the current screen. |
| `oceandive_run_task` | yes | Starts a natural-language task for Freefall's planner (optional mode, planner `provider`, `decider` override); returns the task immediately. |
| `oceandive_task_status` | yes | Looks up one task by numeric id: title, state, notes, origin. |
| `oceandive_tasks` | yes | Lists the brain's tasks. |
| `oceandive_point` | yes | Hands one short mouse step (e.g. `Click the "Apply" button`) to Freefall's optional pointer lane (Dexter). |
| `oceandive_stop` | yes | Cancels the current task and pending commands. |
| `oceandive_set_mode` | yes | Switches `dry-run`, `background`, `drive` or `guide` while idle. |

The **runtime Skill** `oceandive` (`source: 'runtime'`, can be disabled with `skill: false`) teaches the model the loop
(observe → choose the smallest mechanism → check risky lines → act or run a task → verify), the full command grammar,
the input modes and the safety rules.

Nothing here is a second implementation of the Freefall app: the plugin never injects input itself. `oceandive_act`,
`oceandive_point`, `oceandive_decide`, the task tools and mode switching all go through the brain, so they obey the
modes, confirmations and rules of the connected app.

## Requirements

- **DeepSeek Harness** `0.2.2-rc.1` or newer (`engines.dsh: >=0.2.2-rc.1 <0.4.0-0`; peer ranges cover the 0.3.0
  pre-releases too). See [Compatibility and testing status](#compatibility-and-testing-status).
- **Node.js** `^22.19.0 || >=24.0.0` (the range dsh itself supports).
- **Freefall brain** for the online tools: Freefall `0.2.x` started with `freefall serve` (the macOS app starts its
  own brain and connects to `ws://127.0.0.1:8765/v1/session` by default). The brain must be reachable on the plugin's
  configured port and a Freefall client (the app) must be connected to it.
- No Python at runtime. Python 3 is only needed to regenerate the differential-testing fixture from Freefall's source
  (`pnpm run oracle`).

The offline tools (`oceandive_check`, and `oceandive_instant` when `width` and `height` are passed) work without a brain.

## Install

Into a dsh profile (the same mechanism as any bundle):

```sh
# from a local checkout (this repository)
dsh plugin --profile <name> add ./oceanDive

# from a tarball built with `pnpm pack` (prepack builds lib/)
dsh plugin --profile <name> add ./oceanDive-0.1.0.tgz

# from the prebuilt GitHub Release tarball (no build step on install)
dsh plugin --profile <name> add https://github.com/yellowsand1/oceanDive/releases/download/v0.1.0/oceanDive-0.1.0.tgz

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
| `socketPath` | unset | Override the control endpoint: a unix socket path on POSIX, or the brain endpoint JSON file on Windows. Mostly useful for tests or non-standard layouts. |
| `timeoutMs` | `120000` | Milliseconds to wait for one control response from the brain. |
| `skill` | `true` | Register the `oceandive` runtime Skill. The tools are always registered. |
| `check.confirmations` | `true` | Offline check: whether risky actions would ask for confirmation. |
| `check.threshold` | `0.6` | Offline check: risk score (0–1) at or above which an action asks. |
| `check.levels` | `5` | Offline check: number of risk levels (2–10). |
| `check.platform` | `auto` | Offline check: `auto` follows the host (`win32` → Windows, otherwise macOS, as Freefall's brain does), or force `macos` / `windows` / `linux`. |
| `check.fastPath` | `true` | Offline check: let ordinary named text-field actions skip the risk check. |
| `check.timeoutMs` | `2500` | Offline check: decider budget per check (the offline checker answers immediately, so this rarely matters). |

Every tool call may override the check defaults for that call: `oceandive_check` takes `platform`, `confirmations`,
`threshold`, `levels` and `fastPath`; `oceandive_instant` takes `platform` (`auto` | `macos` | `windows` | `linux`).

## Use

Start the brain and connect the app, or let the app start its own brain (default port 8765):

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
- **`oceandive_decide`** (`questions: [{ name, kind, instructions, options?, levels? }]`): `choice` questions need
  non-empty `options`; `score` questions take `levels` 2–10; `predicate` answers a probability. Only the documented
  fields for each kind are sent to the brain. Answers come back normalized (`probability`, `choice`,
  `probabilities`, `score`, `latency_ms`, `backend`, `confidence`).
- **`oceandive_run_task`** (`text`, optional `mode`, `provider`, `decider`) calls the brain's `run_task`; the brain
  picks a routine or instant command when it can, else plans with its model. `drive` requires consent granted in the
  app. `provider`/`decider` are `vendor:model` strings such as `openrouter:anthropic/claude-haiku-5.5`, `fake:demo` or
  `local`.
- **`oceandive_task_status`** (`task_id`) / **`oceandive_tasks`** return normalized tasks
  (`task_id`, `title`, `state`, `notes`, `origin`).
- **`oceandive_point`** (`instruction`) sends one `point "..."` line through `act`, escaping `\` and `"` exactly like
  `freefall mcp`'s `freefall_point`. It needs the brain started with `FREEFALL_POINTER` and a client capturing one
  target app.
- **`oceandive_stop`** calls the brain's `stop`; **`oceandive_set_mode`** (`mode`) calls `set_mode` while idle. Only the
  app can grant `drive` consent. Errors from the brain are surfaced with extra hints for common cases (unknown task,
  drive consent, unavailable mode).

## Safety and privacy

- The plugin only talks to the Freefall brain over its local control channel: a unix socket under `~/.freefall/`
  (directory mode `0700`, owner-only) on POSIX, or a loopback TCP port guarded by a random per-run token read from
  `~/.freefall/control-<port>.json` on Windows. It makes no network requests and has no telemetry.
- Screen frames leave the machine only through Freefall itself, according to Freefall's own settings and the model
  provider you configured there. This plugin sends an observed frame only to dsh's attachment store (when the
  attachments service is present) so the model can see it as a tool result image.
- The plugin never reads, stores or asks for credentials. Freefall's gate and command parser refuse overlay text that
  asks for passwords or codes; password and secure fields are Freefall's business and are never read by this plugin.
- `oceandive_act` and `oceandive_point` go through the brain's real safety gate, current mode and app-side
  confirmations. `oceandive_check` is a local heuristic preview (offline `LocalDecider`), not an authorization: do not
  treat `allow` from `oceandive_check` as permission to bypass a brain refusal or a confirmation prompt.
- If a line is denied or not confirmed, report it and ask the user. Esc twice is Freefall's kill switch; the user's
  own input always wins in drive and dry-run modes.
- Tool failures keep the brain's original error text (and hints where the plugin adds them). Cancellation through
  `exec.signal` aborts the control connection; a call that timed out leaves no background work running in the plugin.

## Compatibility and testing status

- **Declared compatibility**: `engines.dsh: >=0.2.2-rc.1 <0.4.0-0`; peer dependencies on
  `@deepseek-ai/dsh-{tools,skill,llm,attachment,util-values}` cover `>=0.2.2-rc.1 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`;
  `@deepseek-ai/cordis ^4.1.0` and `@deepseek-ai/schemastery ^3.19.0`. `dsh.compatibility` lists `0.2.2-rc.1` and
  `0.3.0-rc.2` as compatible.
- **Actually exercised here (dsh 0.2.2-rc.1, Node 24.14)**: installed the bundle into a temporary profile with
  `dsh plugin add` both from the local checkout and from the packed `oceanDive-0.1.0.tgz`, confirmed `--dump-config`
  shows the layer, booted the web profile with the plugin and a probe plugin, and saw `ctx.oceandive`, the eleven tools
  and the `oceandive` runtime Skill registered. The probe also executed `oceandive_check`, `oceandive_observe`,
  `oceandive_instant`, `oceandive_act` and invalid-argument calls through dsh's real tool executor (argument validation,
  canonical output validation, content rendering) against a fake control server.
- **dsh 0.3.0-rc.2**: the APIs this plugin uses (`defineTool`, `ToolDefinition.output`, `validateJsonSchemaValue` is
  used only in tests, `SkillRegistration`, `AttachmentStore.saveImage`, Cordis `Service`/`Context`) were checked
  against the 0.3.0-rc.2 source tree, but that release was not booted here.
- **Freefall brain**: no Freefall installation was available in the build environment, so the plugin was not run
  against a live brain/app. The wire protocol was taken from Freefall 0.2.0's `mcp/__init__.py` (`Bridge`) and
  `server/session.py` (`Session.call`), and the tests drive fake unix-socket and loopback-token servers that speak
  that protocol, including `{offline: true}`, `{error: ...}`, malformed replies, timeouts and aborts.
- **Windows**: the endpoint-file + token path and TCP transport are implemented and tested with a fake loopback
  server (running on macOS with `platform: 'win32'`); not run on a real Windows host.

## Development

```sh
pnpm install
pnpm run build          # tsc -> lib/
pnpm test               # build + vitest
pnpm run typecheck
pnpm run oracle         # regenerate tests/fixtures/oracle.json from Freefall's Python source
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
attachments service) and asserts the results.

Source layout:

| Path | Role |
|---|---|
| `src/core/` | TypeScript port of Freefall's pure logic: commands, draw, keys, open links, platforms, instant, decider contract, local decider, safety gate, stream guard. |
| `src/protocol.ts` | Control protocol constants, payload types and runtime validators; control endpoint path helpers. |
| `src/bridge.ts` | `OceanDiveClient`: NDJSON control-channel transport and typed wrappers for the eight operations. |
| `src/jpeg.ts` | JPEG SOF dimension reader used for frame sizes. |
| `src/config.ts` | Schemastery `Config` schema and `resolveConfig`. |
| `src/operations.ts` | Offline `runCheck` (safety gate preview) and `runInstant` (instant match + plan). |
| `src/tools.ts` | The eleven `defineTool` definitions, schemas and renderers. |
| `src/skill.ts` | The `oceandive` runtime Skill content. |
| `src/service.ts` | `OceanDiveService` (`ctx.oceandive`): registration, observation image attachment, host methods. |
| `src/index.ts` | Default service export plus public named exports. |
| `scripts/oracle.py` | Differential oracle generator (runs the original Python modules). |
| `scripts/dsh-integration.mjs`, `tests/dsh/probe.mjs` | Real dsh integration check: boots a web profile with a fake brain socket and exercises every tool. |

## CI and releases

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests and manual dispatches:

- **test** — `pnpm install --frozen-lockfile`, `pnpm run typecheck` and `pnpm test` on Node 22.19.0 and 24.x;
- **oracle** — regenerates `tests/fixtures/oracle.json` from Freefall 0.2.0 at a pinned commit and fails if the
  committed fixture has drifted;
- **package** — runs `pnpm pack`, checks the tarball file list, installs both the tarball and the checkout into fresh
  dsh 0.2.2-rc.1 profiles to verify the composed `# == oceanDive` / `id: oceandive` row, then boots a web profile with
  a probe plugin and a fake brain Unix socket and drives all eleven tools (plus image attachment and schema rejection
  checks) through the real `ctx.tools.execute`.

`.github/workflows/release.yml` runs on `v*` tag pushes (or manually with an existing tag from
**Actions → Release → Run workflow**): it checks that the tag matches `package.json`, runs the type checks and tests,
packs `oceanDive-<version>.tgz` with a SHA-256 checksum, and attaches both to the GitHub Release. npm publishing is
not automated because npm rejects the mixed-case name `oceanDive` for new packages. `.github/dependabot.yml` keeps
the GitHub Actions and pnpm dependencies updated weekly.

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

## License

MIT. See [LICENSE](LICENSE). The pure-logic port in `src/core/` is derived from Freefall
(https://github.com/walidboulanouar/freefall), Copyright (c) 2026 Freefall contributors, MIT License.
