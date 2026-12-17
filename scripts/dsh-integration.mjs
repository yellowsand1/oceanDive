#!/usr/bin/env node
/**
 * Integration check against a real dsh profile.
 *
 * Usage:
 *   DSH_HOME=<temp home> dsh --profile <name> --from-default-profile web --dump-config
 *   DSH_HOME=<temp home> dsh plugin --profile <name> add <this checkout or tarball>
 *   DSH_HOME=<temp home> node scripts/dsh-integration.mjs <name> [--bundled [--bootstrap]]
 *
 * Without --bundled the driver points oceanDive at a fake control socket and
 * mounts tests/dsh/probe.mjs. With --bundled it lets the plugin start its own
 * vendored Freefall Python runtime (using a still frame and recording input
 * backend) and mounts tests/dsh/probe-bundled.mjs; OCEANDIVE_PYTHON must name
 * an interpreter with vendor/freefall/requirements-runtime.txt installed, or a
 * Python 3.11+ interpreter when --bootstrap is also passed (the plugin then
 * creates its managed venv and installs the pinned requirements itself). Both
 * probes execute the tools through the real ctx.tools.execute pipeline; this
 * script asserts on their JSON report and exits nonzero on any mismatch.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const profile = process.argv[2]
const bundled = process.argv.includes('--bundled')
const bootstrap = process.argv.includes('--bootstrap')
if (!profile) {
  console.error('usage: DSH_HOME=<temp home> node scripts/dsh-integration.mjs <dsh-profile> [--bundled [--bootstrap]]')
  process.exit(2)
}
if (bootstrap && !bundled) {
  console.error('--bootstrap requires --bundled')
  process.exit(2)
}
if (bundled && !process.env.OCEANDIVE_PYTHON) {
  console.error('--bundled requires OCEANDIVE_PYTHON (an interpreter with vendor/freefall/requirements-runtime.txt installed, or Python 3.11+ with --bootstrap)')
  process.exit(2)
}
if (!process.env.DSH_HOME) {
  console.error('DSH_HOME must point at an isolated dsh home containing the profile')
  process.exit(2)
}

const EXPECTED_TOOLS = [
  'oceandive_act', 'oceandive_check', 'oceandive_decide', 'oceandive_history', 'oceandive_instant',
  'oceandive_observe', 'oceandive_point', 'oceandive_run_task', 'oceandive_set_mode', 'oceandive_stop',
  'oceandive_task_status', 'oceandive_tasks',
]

const work = mkdtempSync(join(tmpdir(), 'oceandive-integration-'))
const socketPath = join(work, 'brain.sock')
const eventsPath = join(work, 'events.ndjson')
const reportPath = join(work, 'report.json')
const patchPath = join(work, 'patch.yml')
const probePath = join(REPO, 'tests', 'dsh', bundled ? 'probe-bundled.mjs' : 'probe.mjs')
if (bundled) {
  writeFileSync(patchPath, [
    '- id: oceandive',
    '  config:',
    '    timeoutMs: 15000',
    '    runtime:',
    '      backend: bundled',
    `      python: ${JSON.stringify(process.env.OCEANDIVE_PYTHON)}`,
    `      dir: ${JSON.stringify(join(work, 'runtime'))}`,
    '      allowDrive: true',
    '      confirmations: false',
    '      provider: "dsh:fake-planner"',
    '      dshLlmProvider: oceandive-fake',
    '      decider: local',
    '      logSessions: true',
    `      bootstrap: ${bootstrap ? 'true' : 'false'}`,
    '- insert:',
    '    - id: oceandive-integration-probe',
    `      name: ${JSON.stringify(probePath)}`,
    '',
  ].join('\n'))
} else {
  writeFileSync(patchPath, [
    '- id: oceandive',
    '  config:',
    `    socketPath: ${JSON.stringify(socketPath)}`,
    '    timeoutMs: 5000',
    '- insert:',
    '    - id: oceandive-integration-probe',
    `      name: ${JSON.stringify(probePath)}`,
    '',
  ].join('\n'))
}
const childEnv = {
  ...process.env,
  DSH_TELEMETRY_DISABLED: '1',
  FORCE_COLOR: '0',
  OCEANDIVE_PROBE_SOCKET: socketPath,
  OCEANDIVE_PROBE_REPORT: reportPath,
  ...(bundled ? {
    OCEANDIVE_RUNTIME_FAKE_FRAME: join(REPO, 'tests', 'fixtures', 'frame-1280x800.jpg'),
    OCEANDIVE_RUNTIME_RECORD_INPUT: eventsPath,
    OCEANDIVE_PROBE_EVENTS: eventsPath,
  } : {}),
}

const dshArgs = ['--profile', profile, '--patch', patchPath, '--no-open', '--port', '0', '--host', '127.0.0.1']
const isWindows = process.platform === 'win32'
const child = spawn(
  isWindows ? 'dsh.cmd' : 'dsh',
  isWindows ? dshArgs.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)) : dshArgs,
  {
    cwd: REPO,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...(isWindows ? { shell: true } : {}),
  },
)
let output = ''
child.stdout.on('data', (chunk) => { output += chunk })
child.stderr.on('data', (chunk) => { output += chunk })
let exitInfo = null
child.on('exit', (code, signal) => { exitInfo = { code, signal } })

const deadline = Date.now() + 90_000
let report = null
while (Date.now() < deadline) {
  if (existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(readFileSync(reportPath, 'utf8'))
      if (parsed.done || parsed.error) { report = parsed; break }
    } catch {}
  }
  if (exitInfo) break
  await new Promise((r) => setTimeout(r, 250))
}

if (!exitInfo) {
  child.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
  if (!exitInfo) child.kill('SIGKILL')
}

function finish(code) {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (error) {
    // On Windows the dsh child process can still hold the temporary directory
    // briefly after its probe report is written; cleanup is best effort and
    // must never turn a passing integration check into a failure.
    console.warn(`warning: could not remove ${work}: ${error && error.message ? error.message : error}`)
  }
  process.exit(code)
}

if (!report) {
  console.error('No probe report was written. dsh output (tail):')
  console.error(output.slice(-4000))
  finish(1)
}
if (report.error || !report.done) {
  console.error('Probe failed:', report.error ?? 'did not finish')
  console.error('dsh output (tail):')
  console.error(output.slice(-4000))
  finish(1)
}

const failures = []
function check(ok, message) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}`)
  if (!ok) failures.push(message)
}
const callAt = (index) => report.calls[index] ?? {}
const textOf = (call) => (call.blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')

for (const [index, call] of report.calls.entries()) {
  check(!call.threw, `call ${index} ${call.name} did not throw${call.threw ? `: ${call.threw}` : ''}`)
}

check(report.service?.type === 'object' && report.service?.observe === 'function', 'ctx.oceandive service is mounted')
check(JSON.stringify(report.tools) === JSON.stringify(EXPECTED_TOOLS), `twelve oceandive_* tools registered (${report.tools.length})`)
check(
  report.skill?.name === 'oceandive' && report.skill?.source === 'runtime' && report.skill.chars > 1000,
  `runtime Skill oceandive loaded (${report.skill?.chars} chars)`,
)

if (bundled) {
  // 0: oceandive_check (offline safety gate)
  const checkCall = callAt(0)
  check(!checkCall.isError && textOf(checkCall).includes('1 allow, 1 confirm, 1 deny, 0 skipped'), 'oceandive_check reports allow / confirm / deny counts')
  check(textOf(checkCall).includes('ALLOW   click 10 20') && textOf(checkCall).includes('DENY'), 'oceandive_check renders per-line verdicts')

  // 1: oceandive_observe (bundled runtime frame + real attachments service)
  const observeCall = callAt(1)
  const observeText = textOf(observeCall)
  let observeJson = null
  try { observeJson = JSON.parse(observeText) } catch {}
  const imageBlock = (observeCall.blocks ?? []).find((b) => b.type === 'image')
  check(!observeCall.isError && observeJson !== null && observeJson.imageNote === null, 'oceandive_observe attaches the bundled runtime frame (imageNote null)')
  check(observeJson?.width === 1280 && observeJson?.height === 800 && observeJson?.image?.mediaType === 'image/jpeg',
    'oceandive_observe reports frame size and JPEG metadata from the bundled runtime')
  check(
    imageBlock?.attachment?.name === 'oceandive-frame-1.jpg'
      && imageBlock?.attachment?.width === 1280 && imageBlock?.attachment?.height === 800,
    'oceandive_observe returns an image block with the oceanDive attachment',
  )

  // 2: oceandive_instant (reads the bundled runtime frame dimensions)
  check(!callAt(2).isError && textOf(callAt(2)).includes('scroll 640 400 0 360') && textOf(callAt(2)).includes('frame 1280x800 (brain)'),
    'oceandive_instant plans "scroll down" from the bundled runtime frame')

  // 3: oceandive_act in dry-run (planned, not executed)
  check(!callAt(3).isError && textOf(callAt(3)).includes('click 10 20 (ok, simulated)'),
    'oceandive_act simulates a click in dry-run')

  // 4: oceandive_point (same escaping as MCP; local runtime has no pointer lane)
  check(!callAt(4).isError && textOf(callAt(4)).includes('point "Click the \\"Apply\\" button" (error: no pointer lane)'),
    'oceandive_point escapes the instruction and reports the missing pointer lane')

  // 5-6: oceandive_decide valid and schema rejection
  check(!callAt(5).isError && textOf(callAt(5)).includes('"choice": "A"') && textOf(callAt(5)).includes('"backend": "local"'),
    'oceandive_decide returns typed answers from the local decider')
  check(callAt(6).isError === true && String(callAt(6).error).includes('questions[0].options is required for a choice question'),
    'oceandive_decide rejects a choice question without options')

  // 7: mode switch with runtime.allowDrive
  check(!callAt(7).isError && textOf(callAt(7)).includes('oceanDive mode is now drive.'), 'oceandive_set_mode switches to drive with runtime.allowDrive')

  // 8: drive mode act through Freefall's gate; input reaches the recording backend
  const driveAct = callAt(8)
  check(!driveAct.isError && textOf(driveAct).includes('click 10 20 (ok)') && textOf(driveAct).includes('type "send Bob the report" (ok)'),
    'oceandive_act executes click and type in drive mode (confirmations off)')
  const kinds = report.events.map((event) => event.kind)
  check(kinds.includes('mouse_move') && kinds.includes('mouse_down') && kinds.includes('mouse_up')
    && report.events.some((event) => event.kind === 'mouse_move' && event.x === 10.5 && event.y === 20.5),
  'drive mode records pointer events through the input backend')
  check(report.events.some((event) => event.kind === 'unicode' && event.text === 'send Bob the report'),
    'drive mode records typed text through the input backend')

  // 9-11: instant task through Freefall's local Session
  check(!callAt(9).isError && textOf(callAt(9)).includes('scroll down') && textOf(callAt(9)).includes('"origin": "model"'),
    'oceandive_run_task starts an instant task in the bundled runtime')
  check(!callAt(10).isError && textOf(callAt(10)).includes('"task_id": 1'), 'oceandive_task_status returns the task')
  check(!callAt(11).isError && textOf(callAt(11)).includes('"task_id": 1') && textOf(callAt(11)).includes('scroll 640 400 0 360'),
    'oceandive_tasks lists the finished task with its planned line')

  // 12-14: back to dry-run, schema rejection, stop
  check(!callAt(12).isError && textOf(callAt(12)).includes('oceanDive mode is now dry-run.'), 'oceandive_set_mode switches back to dry-run')
  check(callAt(13).isError === true && String(callAt(13).error).includes('must be one of'), 'oceandive_set_mode rejects unknown modes')
  check(!callAt(14).isError && textOf(callAt(14)).includes('Stopped the current oceanDive task and cancelled pending commands.'),
    'oceandive_stop stops the task')

  // 15-18: non-instant task planned through the real dsh ctx.llm service and a fake adapter
  check(!callAt(15).isError && textOf(callAt(15)).includes('oceanDive mode is now drive.'), 'oceandive_set_mode switches to drive for the planner run')
  check(!callAt(16).isError && textOf(callAt(16)).includes('look at the screen and prove the dsh model bridge works')
    && textOf(callAt(16)).includes('"origin": "model"'),
  'oceandive_run_task starts a non-instant planning task in the bundled runtime')
  const llmCalls = Array.isArray(report.llmCalls) ? report.llmCalls : []
  const plannerCall = llmCalls.find((entry) => String(entry.text ?? '').includes('dsh model bridge works'))
  check(plannerCall?.provider === 'oceandive-fake'
    && plannerCall?.model === 'fake-planner'
    && plannerCall?.system.length > 0
    && Array.isArray(plannerCall?.roles)
    && plannerCall.roles.includes('user')
    && plannerCall?.images?.some((image) => image.mediaType === 'image/jpeg' && typeof image.attachmentId === 'string'),
  'the real dsh ctx.llm adapter receives the planner prompt and screen image through the loopback bridge')
  check(!callAt(17).isError && textOf(callAt(17)).includes('"task_id": 2'), 'oceandive_task_status returns the planned task')
  check(!callAt(18).isError && textOf(callAt(18)).includes('"probability": 0.9')
    && textOf(callAt(18)).includes('structured:dsh:fake-planner'),
  'a per-call structured:dsh decider override answers through the real dsh ctx.llm adapter')
  check(!callAt(19).isError && textOf(callAt(19)).includes('Stopped the current oceanDive task and cancelled pending commands.'),
    'oceandive_stop stops the planner task')
  const historyCall = callAt(20)
  let historyJson = null
  try { historyJson = JSON.parse(textOf(historyCall)) } catch {}
  check(!historyCall.isError && historyJson?.enabled === true && historyJson?.files >= 1
    && Array.isArray(historyJson?.events) && historyJson.events.length > 0,
  'oceandive_history reads real Freefall telemetry JSONL from the bundled runtime')
} else {
  // 0: oceandive_check (offline safety gate)
  const checkCall = callAt(0)
  check(!checkCall.isError && textOf(checkCall).includes('1 allow, 1 confirm, 1 deny, 0 skipped'), 'oceandive_check reports allow / confirm / deny counts')
  check(textOf(checkCall).includes('ALLOW   click 10 20') && textOf(checkCall).includes('DENY'), 'oceandive_check renders per-line verdicts')

  // 1: oceandive_observe (real attachments service + dsh image block)
  const observeCall = callAt(1)
  const observeText = textOf(observeCall)
  let observeJson = null
  try { observeJson = JSON.parse(observeText) } catch {}
  const imageBlock = (observeCall.blocks ?? []).find((b) => b.type === 'image')
  check(!observeCall.isError && observeJson !== null && observeJson.imageNote === null, 'oceandive_observe attaches the frame image (imageNote null)')
  check(observeJson?.width === 1280 && observeJson?.height === 800 && observeJson?.image?.mediaType === 'image/jpeg', 'oceandive_observe reports frame size and JPEG metadata')
  check(
    imageBlock?.attachment?.name === 'oceandive-frame-3.jpg'
      && imageBlock?.attachment?.width === 1280 && imageBlock?.attachment?.height === 800,
    'oceandive_observe returns an image block with the oceanDive attachment',
  )

  // 2: oceandive_instant (uses the brain frame dimensions for "scroll down")
  check(!callAt(2).isError && textOf(callAt(2)).includes('scroll 640 400 0 360') && textOf(callAt(2)).includes('frame 1280x800 (brain)'),
    'oceandive_instant plans "scroll down" from the brain frame')

  // 3: oceandive_act
  check(!callAt(3).isError && textOf(callAt(3)).includes('click 10 20 (ok)'), 'oceandive_act runs command lines')

  // 4: oceandive_point (escaping matches MCP)
  check(!callAt(4).isError && textOf(callAt(4)).includes('point "Click the \\"Apply\\" button" (ok)'), 'oceandive_point escapes and sends a point line')

  // 5-6: oceandive_decide valid and schema rejection
  check(!callAt(5).isError && textOf(callAt(5)).includes('"choice": "A"'), 'oceandive_decide returns typed answers')
  check(callAt(6).isError === true && String(callAt(6).error).includes('questions[0].options is required for a choice question'),
    'oceandive_decide rejects a choice question without options')

  // 7-9: task tools
  check(!callAt(7).isError && textOf(callAt(7)).includes('Find Jev in the browser') && textOf(callAt(7)).includes('"origin": "model"'),
    'oceandive_run_task returns the started task')
  check(!callAt(8).isError && textOf(callAt(8)).includes('"task_id": 1'), 'oceandive_task_status returns the task')
  check(!callAt(9).isError && textOf(callAt(9)).includes('"task_id": 1'), 'oceandive_tasks lists tasks')

  // 10-11: mode switching and schema rejection
  check(!callAt(10).isError && textOf(callAt(10)).includes('oceanDive mode is now dry-run.'), 'oceandive_set_mode switches modes')
  check(callAt(11).isError === true && String(callAt(11).error).includes('must be one of'), 'oceandive_set_mode rejects unknown modes')

  // 12: stop
  check(!callAt(12).isError && textOf(callAt(12)).includes('Stopped the current oceanDive task and cancelled pending commands.'),
    'oceandive_stop stops the task')
  // 13: history is available only with the bundled runtime
  check(callAt(13).isError === true && String(callAt(13).error).includes('bundled runtime'),
    'oceandive_history explains that session history needs the bundled runtime')
}

if (failures.length > 0) {
  console.error(`\nIntegration check failed (${failures.length} failure${failures.length === 1 ? '' : 's'}). dsh output (tail):`)
  console.error(output.slice(-4000))
  finish(1)
}
const mode = bundled ? `bundled runtime${bootstrap ? ' (bootstrap)' : ''}` : 'fake control socket'
console.log(`Integration check passed (${mode}): ${EXPECTED_TOOLS.length} tools and the oceandive runtime Skill work inside dsh profile "${profile}".`)
finish(0)
