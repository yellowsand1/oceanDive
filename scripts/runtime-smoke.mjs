#!/usr/bin/env node
/**
 * Smoke test for the vendored Freefall Python runtime (python/oceandive_runtime.py).
 *
 * Uses a still caption image and a recording input backend, so it never touches
 * the real screen or posts OS input events. Requires the runtime dependencies
 * from vendor/freefall/requirements-runtime.txt.
 *
 * Usage:
 *   OCEANDIVE_PYTHON=/path/to/venv/bin/python node scripts/runtime-smoke.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const PYTHON = process.env.OCEANDIVE_PYTHON || process.argv[2] || 'python3'
const SCRIPT = join(REPO, 'python', 'oceandive_runtime.py')
const FRAME = join(REPO, 'tests', 'fixtures', 'frame-1280x800.jpg')
const IS_WINDOWS = process.platform === 'win32'
const work = mkdtempSync(join(tmpdir(), 'odrt-'))

const failures = []
function check(ok, message) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}`)
  if (!ok) failures.push(message)
}

function readEndpoint(socketPath) {
  try {
    const endpoint = JSON.parse(readFileSync(socketPath, 'utf8'))
    if (typeof endpoint.port !== 'number' || typeof endpoint.token !== 'string') return null
    return endpoint
  } catch {
    return null
  }
}

function call(socketPath, request) {
  return new Promise((resolve, reject) => {
    let socket
    if (IS_WINDOWS) {
      const endpoint = readEndpoint(socketPath)
      if (endpoint === null) { reject(new Error('control endpoint is not ready')); return }
      socket = createConnection({ host: '127.0.0.1', port: endpoint.port })
      socket.on('connect', () => socket.write(JSON.stringify({ ...request, token: endpoint.token }) + '\n'))
    } else {
      socket = createConnection(socketPath)
      socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'))
    }
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => { buffer += chunk })
    socket.on('end', () => {
      try { resolve(JSON.parse(buffer)) } catch (error) { reject(error) }
    })
    socket.on('error', reject)
  })
}

function sendRaw(socketPath, text) {
  return new Promise((resolve, reject) => {
    if (IS_WINDOWS) { reject(new Error('raw requests are only used on POSIX')); return }
    const socket = createConnection(socketPath)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(text))
    socket.on('data', (chunk) => { buffer += chunk })
    socket.on('end', () => {
      try { resolve(JSON.parse(buffer)) } catch (error) { reject(error) }
    })
    socket.on('error', reject)
  })
}

function runToExit(args, env = {}) {
  return new Promise((resolve) => {
    let output = ''
    const child = spawn(PYTHON, args, {
      cwd: work,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.once('error', (error) => { resolve({ code: null, output: `${output}spawn error: ${error.message}` }) })
    child.once('close', (code) => { resolve({ code, output }) })
  })
}

async function waitForSocket(socketPath, isDead, logs) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (isDead()) throw new Error(`runtime exited early: ${logs()}`)
    const present = IS_WINDOWS ? readEndpoint(socketPath) !== null : existsSync(socketPath)
    if (present) {
      try {
        await call(socketPath, { op: 'tasks' })
        return
      } catch { /* not listening yet */ }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`runtime did not listen on ${socketPath}: ${logs()}`)
}

async function startRuntime(name, flags, env = {}, options = {}) {
  const dir = join(work, name)
  mkdirSync(dir, { recursive: true })
  const socketPath = join(dir, IS_WINDOWS ? 'control.json' : 'sock')
  const eventsPath = join(dir, 'events.ndjson')
  if (options.stale) writeFileSync(socketPath, IS_WINDOWS ? '{}' : 'stale socket')
  let output = ''
  let dead = null
  const child = spawn(PYTHON, [SCRIPT, '--socket', socketPath, ...flags], {
    cwd: dir,
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUNBUFFERED: '1',
      OCEANDIVE_RUNTIME_FAKE_FRAME: FRAME,
      OCEANDIVE_RUNTIME_RECORD_INPUT: eventsPath,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => { output += d })
  child.stderr.on('data', (d) => { output += d })
  child.once('error', (error) => { dead = `spawn error: ${error.message}`; output += `${dead}\n` })
  child.once('close', (code) => { if (dead === null) dead = `exit ${code}` })
  await waitForSocket(socketPath, () => dead !== null, () => `${output}\n${dead ?? ''}`)
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise((resolve) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 3000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
    }
  }
  return { socketPath, eventsPath, output: () => output, stop }
}

function events(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

try {
  // 1. Drive mode with confirmations off: real Freefall planning + gate + recorded input.
  const off = await startRuntime('off', ['--allow-drive', '--confirmations', 'off'], {}, { stale: true })
  try {
    const observed = await call(off.socketPath, { op: 'observe' })
    const jpeg = observed.value ? Buffer.from(observed.value.jpeg, 'base64') : Buffer.alloc(0)
    check(observed.value?.seq === 1 && observed.value?.label === 'Listening' && observed.value?.mode === 'dry-run',
      'observe returns the frame metadata')
    check(jpeg.length > 1000 && jpeg.subarray(0, 3).toString('hex') === 'ffd8ff', 'observe returns a JPEG frame')
    check((await call(off.socketPath, { op: 'set_mode', mode: 'drive' })).value?.mode === 'drive', 'set_mode switches to drive with consent')

    const click = await call(off.socketPath, { op: 'act', lines: ['click 10 20'] })
    check(click.value?.[0] === 'click 10 20 (ok)', 'act runs a click line in drive mode')
    let recorded = events(off.eventsPath)
    check(recorded.map((e) => e.kind).join(',') === 'mouse_move,mouse_down,mouse_up'
      && recorded[0].x === 10.5 && recorded[0].y === 20.5, 'drive mode posts pointer events through the input backend')

    const typed = await call(off.socketPath, { op: 'act', lines: ['type "send Bob the report"'] })
    check(typed.value?.[0]?.includes('(ok)') === true, 'confirmations off lets a confirmed-risk line run (Freefall rules)')
    recorded = events(off.eventsPath)
    check(recorded.some((e) => e.kind === 'unicode' && e.text === 'send Bob the report'), 'typing reaches the input backend')
    check(off.output().includes('drive=allowed') && off.output().includes('confirmations=off'), 'startup line reports drive and confirmations')

    const decided = await call(off.socketPath, { op: 'decide', questions: [{ name: 'q', kind: 'choice', instructions: 'pick', options: ['A', 'B'] }] })
    check(decided.value?.[0]?.choice === 'A' && decided.value?.[0]?.backend === 'local', 'decide answers through the local decider')

    const task = await call(off.socketPath, { op: 'run_task', text: 'scroll down' })
    check(task.value?.task_id === 1 && task.value?.title === 'scroll down' && task.value?.origin === 'model', 'run_task starts an instant task')
    await new Promise((r) => setTimeout(r, 400))
    const listed = await call(off.socketPath, { op: 'tasks' })
    check(listed.value?.[0]?.state === 'done' && listed.value?.[0]?.notes?.[0]?.includes('scroll 640 400 0 360'),
      'tasks lists the finished instant task with its planned line')
    const status = await call(off.socketPath, { op: 'task_status', id: 1 })
    check(status.value?.task_id === 1, 'task_status returns the task')
    check((await call(off.socketPath, { op: 'stop' })).value?.stopped === true, 'stop returns stopped')

    check((await call(off.socketPath, { op: 'set_mode', mode: 'turbo' })).error === 'mode unavailable on this client', 'unknown modes are rejected')
    check((await call(off.socketPath, { op: 'set_mode', mode: 'background' })).error === 'mode unavailable on this client',
      'background mode is not offered without the Freefall app client')
    check((await call(off.socketPath, { op: 'set_mode', mode: 'guide' })).value?.mode === 'guide', 'guide mode can be selected')
    const guideAct = await call(off.socketPath, { op: 'act', lines: ['click 10 20'] })
    check(guideAct.value?.[0]?.includes('guide mode never acts') === true, 'guide mode refuses acting lines')

    check((await call(off.socketPath, { op: 'set_mode', mode: 'dry-run' })).value?.mode === 'dry-run', 'set_mode switches back to dry-run')
    const beforeDry = events(off.eventsPath).length
    const simulated = await call(off.socketPath, { op: 'act', lines: ['click 10 20'] })
    check(simulated.value?.[0] === 'click 10 20 (ok, simulated)', 'dry-run plans without injecting')
    check(events(off.eventsPath).length === beforeDry, 'dry-run posts no input events')

    const missingOp = await call(off.socketPath, {})
    check(typeof missingOp.error === 'string', 'a request without op is rejected with an error reply')
    const unknownOp = await call(off.socketPath, { op: 'no_such_op' })
    check(typeof unknownOp.error === 'string', 'an unknown op returns an error reply')
    if (!IS_WINDOWS) {
      const malformed = await sendRaw(off.socketPath, 'not json\n')
      check(typeof malformed.error === 'string', 'malformed JSON returns an error reply')
    }
  } finally {
    await off.stop()
  }
  if (IS_WINDOWS) {
    console.log('skip stopping the runtime removes its control socket on Windows (the supervisor unlinks it)')
  } else {
    check(!existsSync(off.socketPath), 'stopping the runtime removes its control socket')
  }

  // 2. Confirmations on: confirm-required lines are denied immediately (no interactive prompt).
  const on = await startRuntime('on', ['--allow-drive', '--confirmations', 'on'])
  try {
    await call(on.socketPath, { op: 'observe' })
    await call(on.socketPath, { op: 'set_mode', mode: 'drive' })
    const before = events(on.eventsPath).length
    const sent = await call(on.socketPath, { op: 'act', lines: ['type "send Bob the report"'] })
    check(sent.value?.[0]?.includes('(denied:') === true && sent.value?.[0]?.includes('not confirmed') === true,
      'confirmations on denies a confirm-required line')
    const quit = await call(on.socketPath, { op: 'act', lines: ['press cmd+q'] })
    check(quit.value?.[0]?.includes('(denied:') === true && quit.value?.[0]?.includes('not confirmed') === true,
      'confirmations on denies a close shortcut')
    check(events(on.eventsPath).length === before, 'denied lines post no input events')
    const click = await call(on.socketPath, { op: 'act', lines: ['click 10 20'] })
    check(click.value?.[0] === 'click 10 20 (ok)', 'confirmations on still allows an ordinary click')
  } finally {
    await on.stop()
  }

  // 3. Without --allow-drive, drive mode asks for explicit consent.
  const locked = await startRuntime('lock', ['--confirmations', 'off'])
  try {
    await call(locked.socketPath, { op: 'observe' })
    const drive = await call(locked.socketPath, { op: 'set_mode', mode: 'drive' })
    check(drive.error === 'drive requires explicit app consent', 'drive mode is locked without consent')
    check(locked.output().includes('drive=locked'), 'startup line reports drive locked')
  } finally {
    await locked.stop()
  }

  // 4. Startup error paths exit with a clear status instead of hanging.
  const badFrame = await runToExit([SCRIPT, '--socket', join(work, 'bad-frame.sock')], {
    OCEANDIVE_RUNTIME_FAKE_FRAME: join(work, 'missing-frame.jpg'),
  })
  check(badFrame.code === 78 && badFrame.output.includes('cannot read OCEANDIVE_RUNTIME_FAKE_FRAME'),
    'an unreadable fake frame exits with config error code 78')
  const noDeps = await runToExit(['-S', SCRIPT, '--socket', join(work, 'no-deps.sock')])
  check(noDeps.code === 78 && noDeps.output.includes('missing Python module')
    && noDeps.output.includes('requirements-runtime.txt'),
  'missing runtime dependencies exit with config error code 78')
  const noSocket = await runToExit([SCRIPT])
  check(noSocket.code === 2 && noSocket.output.includes('--socket'), 'a missing --socket argument is rejected')
} catch (error) {
  failures.push(error instanceof Error ? error.stack ?? error.message : String(error))
  console.error(error)
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

if (failures.length > 0) {
  console.error(`\nRuntime smoke test failed (${failures.length} failure${failures.length === 1 ? '' : 's'})`)
  process.exit(1)
}
console.log('\nRuntime smoke test passed.')
