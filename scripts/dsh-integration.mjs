#!/usr/bin/env node
/**
 * Integration check against a real dsh profile.
 *
 * Usage:
 *   DSH_HOME=<temp home> dsh --profile <name> --from-default-profile web --dump-config
 *   DSH_HOME=<temp home> dsh plugin --profile <name> add <this checkout or tarball>
 *   DSH_HOME=<temp home> node scripts/dsh-integration.mjs <name>
 *
 * The driver boots the web profile with a patch overlay that points oceanDive
 * at a fake control socket and mounts tests/dsh/probe.mjs. The probe executes
 * all eleven tools through the real ctx.tools.execute pipeline; this script
 * asserts on its JSON report and exits nonzero on any mismatch.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const profile = process.argv[2]
if (!profile) {
  console.error('usage: DSH_HOME=<temp home> node scripts/dsh-integration.mjs <dsh-profile>')
  process.exit(2)
}
if (!process.env.DSH_HOME) {
  console.error('DSH_HOME must point at an isolated dsh home containing the profile')
  process.exit(2)
}

const EXPECTED_TOOLS = [
  'oceandive_act', 'oceandive_check', 'oceandive_decide', 'oceandive_instant', 'oceandive_observe',
  'oceandive_point', 'oceandive_run_task', 'oceandive_set_mode', 'oceandive_stop', 'oceandive_task_status',
  'oceandive_tasks',
]

const work = mkdtempSync(join(tmpdir(), 'oceandive-integration-'))
const socketPath = join(work, 'brain.sock')
const reportPath = join(work, 'report.json')
const patchPath = join(work, 'patch.yml')
const probePath = join(REPO, 'tests', 'dsh', 'probe.mjs')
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

const child = spawn('dsh', ['--profile', profile, '--patch', patchPath, '--no-open', '--port', '0', '--host', '127.0.0.1'], {
  cwd: REPO,
  env: {
    ...process.env,
    DSH_TELEMETRY_DISABLED: '1',
    FORCE_COLOR: '0',
    OCEANDIVE_PROBE_SOCKET: socketPath,
    OCEANDIVE_PROBE_REPORT: reportPath,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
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
  rmSync(work, { recursive: true, force: true })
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
check(JSON.stringify(report.tools) === JSON.stringify(EXPECTED_TOOLS), `eleven oceandive_* tools registered (${report.tools.length})`)
check(
  report.skill?.name === 'oceandive' && report.skill?.source === 'runtime' && report.skill.chars > 1000,
  `runtime Skill oceandive loaded (${report.skill?.chars} chars)`,
)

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

if (failures.length > 0) {
  console.error(`\nIntegration check failed (${failures.length} failure${failures.length === 1 ? '' : 's'}). dsh output (tail):`)
  console.error(output.slice(-4000))
  finish(1)
}
console.log(`Integration check passed: ${EXPECTED_TOOLS.length} tools and the oceandive runtime Skill work inside dsh profile "${profile}".`)
finish(0)
