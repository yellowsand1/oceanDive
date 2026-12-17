/** Runtime Skill that teaches the model Freefall's workflow and command grammar. @module oceanDive/skill */

import type { SkillRegistration } from '@deepseek-ai/dsh-skill'

/** Skill name shown in the model's skill catalog. */
export const OCEANDIVE_SKILL_NAME = 'oceandive'

/** Model-facing instructions for working with the oceanDive tools. */
export const OCEANDIVE_SKILL_CONTENT = `# oceanDive

oceanDive connects DeepSeek Harness to Freefall, a voice-and-screen agent running on
the user's computer. By default the plugin starts its own bundled Freefall Python
runtime (the vendored brain with local screen capture and input backend) and talks to
it over Freefall's local control channel. An existing Freefall brain/app can be used
instead with runtime.backend "external" or a socketPath.

Use oceanDive when the user asks you to look at or operate what is on screen and a
narrower tool (a shell command, an API, a file edit) cannot do it.

## Tools

| Tool | Purpose |
|---|---|
| \`oceandive_observe\` | Newest screen frame as an image, its pixel size, seq, label, mode and tasks. Read-only. |
| \`oceandive_act\` | Run Freefall command lines in order through the brain's safety gate and current mode. |
| \`oceandive_instant\` | Match a short phrase ("scroll down", "zoom in", "type hello") to command lines offline. Plans only. |
| \`oceandive_check\` | Offline preview of the safety gate's verdicts for command lines (local heuristic checker). No brain needed. |
| \`oceandive_decide\` | Ask the brain's decision backend typed predicate/choice/score questions about the screen. |
| \`oceandive_run_task\` | Start a natural-language task for Freefall's planner; returns a task_id immediately. |
| \`oceandive_task_status\`, \`oceandive_tasks\` | Follow one task (optional \`wait_ms\` until done/stopped) or list them. |
| \`oceandive_history\` | Read recent bundled-runtime session telemetry JSONL when \`runtime.logSessions\` is enabled. |
| \`oceandive_point\` | Hand one short mouse step ("Click the \\"Apply\\" button") to the optional pointer lane. |
| \`oceandive_stop\` | Cancel the current task and pending commands. |
| \`oceandive_set_mode\` | Switch dry-run, background, drive or guide while idle. |

## Loop

1. **Observe first.** Call \`oceandive_observe\` to get the current frame image and its
   width and height. Re-observe after acting: the screen changes.
2. **Choose the smallest mechanism.**
   - A short phrase that may be an instant command: \`oceandive_instant\` with the
     observed width and height (and pointer_x/pointer_y when the pointer is known).
     If it matches, you can run the returned lines with \`oceandive_act\`.
   - A bounded judgment about the screen ("is this the send button?", "is this
     risky?"): \`oceandive_decide\`.
   - A multi-step goal that needs planning on fresh frames: \`oceandive_run_task\`,
     then poll \`oceandive_task_status\` and \`oceandive_observe\`. A non-instant
     task needs a planner model (configured in the runtime as a Freefall
     provider or through dsh's model bridge); if the task reports a missing
     model or key, report that instead of pretending it ran.
   - A specific input step: write command lines and run them with \`oceandive_act\`.
3. **Check before risky lines.** Run \`oceandive_check\` on lines that send, delete,
   pay, enter credentials or type a password. It reports allow / confirm / deny /
   skipped per line with the reason and risk score. It is an offline approximation:
   \`oceandive_act\` always goes through the brain's real gate with the live decider.
4. **Verify.** After acting, observe again and confirm the intended change before
   claiming success. Result strings from \`oceandive_act\` say what was confirmed,
   refused, skipped or denied.
5. **Stop when asked**, or when something goes wrong: \`oceandive_stop\`.

## Command grammar

One command per line; coordinates are pixels of the newest observed frame.

\`\`\`text
move X Y
click X Y [left|right|middle] [xN]        double X Y
drag X1 Y1 X2 Y2                          scroll X Y DX DY
type "text"                               press KEY[+KEY]
hold KEY | release KEY                    wait MS
hold mouse [left|right|middle] | release mouse
inspect X Y W H                           say "short spoken reply"
done "summary"
task add "..." | task activate ID | task done ID | note "..."
point "Click the \\"Apply\\" button"        (pointer lane, when configured)
press #N    type #N "text"    focus #N    (accessibility element N)
open "Safari"    open "Downloads"    open "https://example.com"
point X Y ["label"] | point #N ["label"]  (Guide mode: show, never act)
circle X Y R | arrow X1 Y1 X2 Y2 | highlight X Y W H | clear   (overlay ink)
\`\`\`

Notes:
- Keys: \`cmd\`, \`control\`, \`option\`, \`shift\`, \`return\`, \`tab\`, \`space\`, \`escape\`,
  letters and digits, \`delete\`, \`forwarddelete\`, arrows, \`f1\`-\`f12\`, etc.
- \`press cmd+l\` and \`press cmd + l\` are the same; letters are case-insensitive.
- \`open\` accepts apps, folders, bare domains (\`example.com\`), http/https links and
  \`mailto:\` drafts with only \`subject\` and \`body\`. Other schemes are refused.
- \`#N\` element references exist only when the connected app gave the planner an
  accessibility element table for the turn. Prefer them when the task output lists
  elements; otherwise use pixel coordinates from the observed frame.
- Keep lines short and concrete. Ink lines (circle, arrow, highlight, box, label,
  card, text, answer, pen, marker, stroke) and \`say\`/\`done\` never act on the screen.
- Lines that ask the user for a password or code in overlay text are rejected.

## Modes

- \`dry-run\`: plans and reports what would happen; injects nothing.
- \`background\`: acts in the user's apps without moving the pointer; needs a connected
  Freefall app client (external brain).
- \`drive\`: real mouse and keyboard. Requires explicit consent: \`runtime.allowDrive: true\`
  for the bundled runtime, or Drive permission in the Freefall app for an external brain.
- \`guide\`: explains, points and draws; never acts.

Change mode only while idle with \`oceandive_set_mode\`. The bundled runtime offers
dry-run, drive (with runtime.allowDrive) and guide; background needs the Freefall app
client. Never try to work around a mode refusal.

## Safety

- The brain's safety gate may allow, ask the user to confirm, or deny each line.
  Sending messages or email, deleting, purchases and payments, and credentials
  ask first (unless the user turned confirmations off); destructive shell commands,
  quitting or closing apps and similar rules can be denied outright.
- For an interactive tool call, confirm-required lines are sent to dsh's user
  approval flow (with \`runtime.confirmations\` true, the default). Only an explicit
  allow-once lets the line run; without an approval channel, an active agent turn or
  a grant, the line is denied with "(not confirmed)". With confirmations off,
  Freefall's confirmations-off rules apply (quit/close shortcuts still ask, and can
  be approved or denied). A background \`run_task\` keeps its own approval context
  after the tool returns: while dsh still has an open turn for that agent its later
  confirmations can be approved; once the turn closes, the task ends, or dsh has no
  answerer, they fail closed.
- If a line is denied or not confirmed, do not rephrase it to get around the gate.
  Report what happened and ask the user.
- Never ask the user for a password, verification code or payment details in an
  overlay, a \`say\` line or a \`oceandive_decide\` question; Freefall never collects
  credentials on screen. Password and secure fields are never read.
- Esc twice is Freefall's kill switch in the bundled runtime (when the OS input
  monitor is available); it stops the current run before the next input. The user's
  own mouse or keyboard input interrupts the current run in drive mode. A real drive
  runtime refuses to start without the input monitor.
- \`oceandive_history\` reads the bundled runtime's local runs/*.jsonl telemetry
  (task starts, timings, run results) when the user enabled runtime.logSessions; pass
  optional \`type\` (e.g. "run_done") or \`session\` to narrow results. It is
  unavailable with an external brain.
- The bundled runtime has no Freefall app client: \`background\` mode, \`#N\`
  accessibility elements, the pointer lane (\`oceandive_point\`), live \`open\`/\`copy\`
  lines and visible guide/overlay drawing are not available. Those calls return
  clear errors (for example "no pointer lane" or "open needs the Freefall app
  client"); report that honestly and use coordinates, dry-run, drive (with
  \`runtime.allowDrive\`) or an external Freefall app instead.
- \`oceandive_act\` and \`oceandive_point\` can stop mid-batch: if a result mentions a
  denial or interruption, observe again before continuing.

## Instant commands

These phrases skip the planner in Freefall: scroll up/down (with counts, "a bit",
"a lot", pages), "page down", "next tab", "previous tab", "zoom in", "zoom out",
"press KEY[+KEY]", "click", "double click", "right click", "type TEXT", "open NAME",
and "again" / "a little more" right after a scroll. Browser-only phrases ("find",
"go back", "reload", "new tab") need \`app\` set to a known browser. \`oceandive_instant\`
returns \`matched: false\` when the phrase is not instant. With the brain running,
\`oceandive_run_task\` also runs instant commands without a model call.

## Decisions

\`oceandive_decide\` takes questions shaped like
\`{"name":"risk","kind":"score","instructions":"Does this click send a message?","levels":5}\`,
\`{"name":"target","kind":"choice","instructions":"Which control matches?","options":["Save","Cancel"]}\`
or \`{"name":"is_done","kind":"predicate","instructions":"Is the form submitted?"}\`.
Ask about the current screen; it never acts. With the bundled runtime, an optional
\`decider\` argument overrides the decision backend for that call (for example
\`local\` or \`structured:dsh:<model>\` when the dsh LLM bridge is configured).

## Offline behaviour

\`oceandive_check\` and \`oceandive_instant\` (with explicit width/height) work without
any runtime. The other tools use the Freefall runtime, which the plugin starts by
default from its vendored copy (the first start creates a private Python virtual
environment from the bundled pinned requirements). If a tool reports OCEANDIVE_RUNTIME,
tell the user the bundled runtime could not start and include the message (usually
Python 3.11+ missing or dependency installation failed). With runtime.backend
"external", the tools need an external Freefall brain and a connected app session; an
OCEANDIVE_OFFLINE error means starting \`freefall serve\` or the Freefall app and
checking the plugin's \`port\`.
`

/** Runtime Skill registration for `ctx.skills.register`. */
export const OCEANDIVE_SKILL: SkillRegistration = {
  name: OCEANDIVE_SKILL_NAME,
  description:
    'Observe the user\'s screen and operate it through Freefall (bundled runtime by default): command lines, instant commands, safety pre-checks, typed decisions and planner tasks.',
  whenToUse: 'When the user asks to look at or control what is on screen through Freefall with oceanDive.',
  source: 'runtime',
  content: OCEANDIVE_SKILL_CONTENT,
}
