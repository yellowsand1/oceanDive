#!/usr/bin/env node
/**
 * Opt-in end-to-end smoke test: real dsh profile -> dsh ctx.llm -> real model.
 *
 * Not run by CI (it needs a global `dsh` and model credentials). It creates an
 * isolated DSH_HOME under the OS temp directory, so it never reads or touches
 * ~/.dsh or ~/.dsh/.credentials.yaml. The model key is taken from the launch
 * environment (DEEPSEEK_API_KEY by default) and is never printed by this
 * script.
 *
 * Usage:
 *   OCEANDIVE_PYTHON=/path/to/venv/bin/python DEEPSEEK_API_KEY=... \
 *     node scripts/dsh-real-llm-smoke.mjs
 *
 * Optional:
 *   OCEANDIVE_REAL_PROVIDER=deepseek-flash   model suffix after `dsh:`
 *   OCEANDIVE_REAL_DSH_PROVIDER=deepseek-official  registered dsh ctx.llm route
 *   OCEANDIVE_REAL_KEY_ENV=DEEPSEEK_API_KEY  env var that must be set
 *   OCEANDIVE_REAL_LLM_REQUIRE=1             exit 2 instead of skipping
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const MODEL = (process.env.OCEANDIVE_REAL_PROVIDER || 'deepseek-flash').trim()
const DSH_PROVIDER = (process.env.OCEANDIVE_REAL_DSH_PROVIDER || 'deepseek-official').trim()
const KEY_ENV = (process.env.OCEANDIVE_REAL_KEY_ENV || 'DEEPSEEK_API_KEY').trim()
const PYTHON = process.env.OCEANDIVE_PYTHON || 'python3'
const isWindows = process.platform === 'win32'
const dsh = isWindows ? 'dsh.cmd' : 'dsh'

function skip(message) {
  if (process.env.OCEANDIVE_REAL_LLM_REQUIRE === '1') {
    console.error(message)
    process.exit(2)
  }
  console.log(`SKIPPED dsh real-LLM smoke: ${message}`)
  process.exit(0)
}

if ((process.env[KEY_ENV] ?? '').trim() === '') skip(`set ${KEY_ENV} to run a real model call`)
const version = spawnSync(dsh, ['--version'], { encoding: 'utf8', shell: isWindows })
if (version.status !== 0) skip(`\`${dsh}\` is not installed or not runnable${version.error ? `: ${version.error.message}` : ''}`)

const work = mkdtempSync(join(tmpdir(), 'od-dsh-real-llm-'))
const dshHome = join(work, 'dsh-home')
const runtimeDir = join(work, 'runtime')
const patchPath = join(work, 'patch.yml')
const reportPath = join(work, 'report.json')
const eventsPath = join(work, 'events.ndjson')
const probePath = join(REPO, 'tests', 'dsh', 'probe-real-llm.mjs')
const env = {
  ...process.env,
  DSH_HOME: dshHome,
  DSH_TELEMETRY_DISABLED: '1',
  FORCE_COLOR: '0',
  OCEANDIVE_PROBE_REPORT: reportPath,
  OCEANDIVE_PROBE_EVENTS: eventsPath,
  OCEANDIVE_RUNTIME_FAKE_FRAME: join(REPO, 'tests', 'fixtures', 'frame-1280x800.jpg'),
  OCEANDIVE_RUNTIME_RECORD_INPUT: eventsPath,
  OCEANDIVE_RUNTIME_DISABLE_INPUT_MONITOR: '1',
}

function run(args, options = {}) {
  const result = spawnSync(isWindows ? 'dsh.cmd' : 'dsh', isWindows ? args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)) : args, {
    cwd: REPO,
    env,
    encoding: 'utf8',
    shell: isWindows,
    windowsHide: true,
    timeout: 120_000,
    ...options,
  })
  if (result.status !== 0) {
    throw new Error(`dsh ${args.join(' ')} failed (${result.status}): ${`${result.stdout ?? ''}${result.stderr ?? ''}`.slice(-2000)}`)
  }
  return result
}

writeFileSync(patchPath, [
  '- id: oceandive',
  '  config:',
  '    timeoutMs: 120000',
  '    runtime:',
  '      backend: bundled',
  `      python: ${JSON.stringify(PYTHON)}`,
  `      dir: ${JSON.stringify(runtimeDir)}`,
  '      allowDrive: false',
  '      confirmations: false',
  `      provider: ${JSON.stringify(`dsh:${MODEL}`)}`,
  `      dshLlmProvider: ${JSON.stringify(DSH_PROVIDER)}`,
  '      decider: local',
  '      maxTurns: 2',
  '      maxSeconds: 60',
  '      maxTokens: 200',
  '      logSessions: true',
  '      bootstrap: false',
  '- insert:',
  '    - id: oceandive-real-llm-probe',
  `      name: ${JSON.stringify(probePath)}`,
  '',
].join('\n'))

let child
let output = ''
let report = null
let exitInfo = null
try {
  run(['--profile', 'real-llm', '--from-default-profile', 'web', '--dump-config'])
  run(['plugin', '--profile', 'real-llm', 'add', REPO])

  const dshArgs = ['--profile', 'real-llm', '--patch', patchPath, '--no-open', '--port', '0', '--host', '127.0.0.1']
  child = spawn(dsh, isWindows ? dshArgs.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)) : dshArgs, {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    ...(isWindows ? { shell: true } : {}),
  })
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  child.on('exit', (code, signal) => { exitInfo = { code, signal } })

  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (existsSync(reportPath)) {
      try {
        const parsed = JSON.parse(readFileSync(reportPath, 'utf8'))
        if (parsed.done || parsed.error) { report = parsed; break }
      } catch { /* partial write */ }
    }
    if (exitInfo) break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  report = null
} finally {
  if (child && !exitInfo) {
    child.kill('SIGTERM')
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
    })
    if (!exitInfo) child.kill('SIGKILL')
  }
}

try {
  if (!report) {
    console.error('No probe report was written. dsh output (tail):')
    console.error(output.slice(-4000))
    process.exitCode = 1
  } else if (report.error || !report.done) {
    console.error('Probe failed:', report.error ?? 'did not finish')
    console.error('dsh output (tail):')
    console.error(output.slice(-4000))
    process.exitCode = 1
  } else {
    const failures = []
    const check = (ok, message, detail = '') => {
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}${detail ? `: ${detail}` : ''}`)
      if (!ok) failures.push(message)
    }
    const callAt = (index) => report.calls[index] ?? {}
    const textOf = (call) => (call.blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    const observe = callAt(0)
    let observeJson = null
    try { observeJson = JSON.parse(textOf(observe)) } catch { /* ignore */ }
    check(!observe.isError && observeJson?.width === 1280 && observeJson?.height === 800,
      'oceandive_observe returns the bundled runtime frame inside dsh')
    const decided = callAt(1)
    const decideText = textOf(decided)
    const answer = (() => { try { return JSON.parse(decideText)[0] } catch { return null } })()
    check(!decided.isError && answer?.backend === `structured:dsh:${MODEL}`
      && typeof answer?.probability === 'number' && answer.probability >= 0 && answer.probability <= 1,
    `real structured decider answered through dsh ctx.llm route ${DSH_PROVIDER}`,
    decided.isError ? String(decided.error ?? '').slice(0, 300) : `probability=${answer?.probability}`)
    const started = callAt(2)
    check(!started.isError && textOf(started).includes('"task_id": 1'),
      'oceandive_run_task started a real planner task through dsh ctx.llm')
    const statusCalls = report.calls.filter((call) => call.name === 'oceandive_task_status')
    const lastStatus = statusCalls.at(-1)
    let task = null
    try { task = JSON.parse(textOf(lastStatus)) } catch { /* ignore */ }
    check(!lastStatus?.isError && task?.state === 'done',
      'real planner task completed through dsh ctx.llm',
      task ? `${task.state}: ${(task.notes ?? []).join(' | ').slice(0, 300)}` : String(lastStatus?.error ?? '').slice(0, 300))
    const historyCall = report.calls.find((call) => call.name === 'oceandive_history')
    let history = null
    try { history = JSON.parse(textOf(historyCall)) } catch { /* ignore */ }
    check(!historyCall?.isError && history?.enabled === true
      && Array.isArray(history?.events) && history.events.every?.((event) => event.type === 'task_start'),
    'oceandive_history filters telemetry by event type')
    check(Array.isArray(report.events) && report.events.length === 0,
      'dry-run real planner task posted no input events')
    if (failures.length > 0) {
      console.error(`\ndsh real-LLM smoke failed (${failures.length} failure${failures.length === 1 ? '' : 's'}). dsh output (tail):`)
      console.error(output.slice(-4000))
      process.exitCode = 1
    } else {
      console.log(`\ndsh real-LLM smoke passed: dsh ctx.llm route ${DSH_PROVIDER}/${MODEL} planned and decided with a real model.`)
    }
  }
} finally {
  try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* best effort */ }
}
