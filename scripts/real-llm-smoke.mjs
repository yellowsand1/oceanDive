#!/usr/bin/env node
/**
 * Opt-in smoke test against a real model provider API (not run by CI).
 *
 * It starts the vendored Freefall runtime on a still frame and a recording
 * input backend, so no real screen is read and no OS input is posted. It then:
 *   1. asks the real model a structured predicate question through Freefall's
 *      JSON `structured:<provider>` decider (per-call `decider` override), and
 *   2. runs a dry-run planner task through the configured provider and waits
 *      for it to finish.
 *
 * Usage:
 *   OCEANDIVE_PYTHON=/path/to/venv/bin/python DEEPSEEK_API_KEY=... \
 *     node scripts/real-llm-smoke.mjs
 *
 * Optional:
 *   OCEANDIVE_REAL_PROVIDER=deepseek:deepseek-flash   provider spec (default)
 *   OCEANDIVE_REAL_LLM_REQUIRE=1                      exit 2 instead of skipping without a key
 *
 * Never prints the API key.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const PYTHON = process.env.OCEANDIVE_PYTHON || 'python3'
const SCRIPT = join(REPO, 'python', 'oceandive_runtime.py')
const FRAME = join(REPO, 'tests', 'fixtures', 'frame-1280x800.jpg')
const IS_WINDOWS = process.platform === 'win32'
const PROVIDER = (process.env.OCEANDIVE_REAL_PROVIDER || 'deepseek:deepseek-flash').trim()
const KEY_ENVS = {
  deepseek: ['DEEPSEEK_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
}
const vendor = PROVIDER.split(':')[0]
const keyEnv = (KEY_ENVS[vendor] ?? []).find((name) => (process.env[name] ?? '').trim() !== '')

if (keyEnv === undefined) {
  const expected = (KEY_ENVS[vendor] ?? []).join(' or ') || 'a provider API key'
  if (process.env.OCEANDIVE_REAL_LLM_REQUIRE === '1') {
    console.error(`real-llm smoke requires ${expected} for provider ${PROVIDER}`)
    process.exit(2)
  }
  console.log(`SKIPPED real-llm smoke: set ${expected} (provider ${PROVIDER}) to run it.`)
  process.exit(0)
}

const work = mkdtempSync(join(tmpdir(), 'od-real-llm-'))
const dir = join(work, 'runtime')
mkdirSync(dir, { recursive: true })
const socketPath = join(dir, IS_WINDOWS ? 'control.json' : 'sock')
const eventsPath = join(dir, 'events.ndjson')
let child
let output = ''

function readEndpoint() {
  try {
    const endpoint = JSON.parse(readFileSync(socketPath, 'utf8'))
    return typeof endpoint.port === 'number' && typeof endpoint.token === 'string' ? endpoint : null
  } catch {
    return null
  }
}

function call(request, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const socket = IS_WINDOWS
      ? createConnection({ host: '127.0.0.1', port: readEndpoint()?.port ?? 0 })
      : createConnection(socketPath)
    let buffer = ''
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`control call timed out after ${timeoutMs} ms`)) }, timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      if (IS_WINDOWS) {
        const endpoint = readEndpoint()
        if (endpoint === null) { clearTimeout(timer); socket.destroy(); reject(new Error('endpoint not ready')); return }
        socket.write(JSON.stringify({ ...request, token: endpoint.token }) + '\n')
      } else {
        socket.write(JSON.stringify(request) + '\n')
      }
    })
    socket.on('data', (chunk) => { buffer += chunk })
    socket.on('end', () => {
      clearTimeout(timer)
      try { resolve(JSON.parse(buffer)) } catch (error) { reject(error) }
    })
    socket.on('error', (error) => { clearTimeout(timer); reject(error) })
  })
}

async function waitForSocket() {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`runtime exited early (code ${child.exitCode}): ${output.slice(-2000)}`)
    const present = IS_WINDOWS ? readEndpoint() !== null : existsSync(socketPath)
    if (present) {
      try { await call({ op: 'tasks' }, 5000); return } catch { /* not listening yet */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`runtime did not listen on ${socketPath}: ${output.slice(-2000)}`)
}

async function stopRuntime() {
  if (child === undefined || child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} resolve() }, 3000)
    child.once('exit', () => { clearTimeout(timer); resolve() })
  })
}

const failures = []
function check(ok, message, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}${detail ? `: ${detail}` : ''}`)
  if (!ok) failures.push(message)
}

try {
  child = spawn(PYTHON, [
    SCRIPT, '--socket', socketPath,
    '--confirmations', 'off', '--provider', PROVIDER, '--decider', 'local',
    '--max-turns', '2', '--max-seconds', '45', '--max-tokens', '200',
  ], {
    cwd: dir,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUNBUFFERED: '1',
      OCEANDIVE_RUNTIME_FAKE_FRAME: FRAME,
      OCEANDIVE_RUNTIME_RECORD_INPUT: eventsPath,
      OCEANDIVE_RUNTIME_DISABLE_INPUT_MONITOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  await waitForSocket()

  await call({ op: 'observe' })

  // 1. Real model as a structured decider (JSON answers over the provider API).
  const structuredSpec = `structured:${PROVIDER}`
  const decided = await call({
    op: 'decide',
    decider: structuredSpec,
    questions: [{ name: 'screen_visible', kind: 'predicate', instructions: 'Is a screen image attached to this request?' }],
  }, 120_000)
  const answer = Array.isArray(decided.value) ? decided.value[0] : undefined
  check(decided.error === undefined && answer?.backend === structuredSpec
    && typeof answer?.probability === 'number' && answer.probability >= 0 && answer.probability <= 1,
  `real model answered a structured predicate through ${PROVIDER}`,
  decided.error ? String(decided.error).slice(0, 300) : `probability=${answer?.probability}`)

  // 2. Real model as the planner (dry-run: plans a done line, posts no input).
  const started = await call({
    op: 'run_task',
    text: 'Do not click or type anything. Reply with only a done line that says the screen looks fine.',
  }, 120_000)
  if (started.error !== undefined || typeof started.value?.task_id !== 'number') {
    check(false, 'real model planner task started', String(started.error ?? 'no task id').slice(0, 300))
  } else {
    const taskId = started.value.task_id
    let latest = started.value
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      const status = await call({ op: 'task_status', id: taskId }, 30_000)
      if (status.value) latest = status.value
      if (latest.state !== 'active' && latest.state !== 'queued') break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const notes = Array.isArray(latest.notes) ? latest.notes.join(' | ') : ''
    check(latest.state === 'done',
      `real model planner task completed through ${PROVIDER}`,
      `${latest.state ?? 'unknown'}${notes ? ` (${notes.slice(0, 300)})` : ''}`)
    const recorded = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8').trim() : ''
    check(recorded === '', 'dry-run planning posted no recorded input events')
  }
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error))
  console.error(error)
} finally {
  await stopRuntime()
  try { rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* best effort */ }
}

if (failures.length > 0) {
  console.error(`\nReal-LLM smoke test failed (${failures.length} failure${failures.length === 1 ? '' : 's'}):`)
  for (const failure of failures) console.error(` - ${failure}`)
  process.exit(1)
}
console.log(`\nReal-LLM smoke test passed (provider ${PROVIDER}).`)
