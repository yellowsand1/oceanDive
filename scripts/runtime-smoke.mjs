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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createConnection, createServer } from 'node:net'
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

async function startConfirmServer(name, decide) {
  const dir = join(work, name)
  mkdirSync(dir, { recursive: true })
  const endpointPath = join(dir, IS_WINDOWS ? 'confirm.json' : 'confirm.sock')
  const requests = []
  let token
  if (IS_WINDOWS) token = 'confirm-token'
  if (!IS_WINDOWS) rmSync(endpointPath, { force: true })
  const server = createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      let request
      try { request = JSON.parse(buffer.slice(0, newline)) } catch { socket.end('{"approved":false}\n'); return }
      if (token !== undefined && request.token !== token) {
        socket.end('{"approved":false}\n')
        return
      }
      delete request.token
      requests.push(request)
      let approved = false
      try { approved = decide(request) === true } catch { approved = false }
      socket.end(JSON.stringify({ approved }) + '\n')
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    if (IS_WINDOWS) {
      server.listen(0, '127.0.0.1', () => {
        writeFileSync(endpointPath, JSON.stringify({ port: server.address().port, token }))
        resolve()
      })
    } else {
      server.listen(endpointPath, resolve)
    }
  })
  return {
    endpointPath,
    requests,
    stop: () => new Promise((resolve) => {
      const closeAll = server.closeAllConnections
      server.close(() => resolve())
      if (typeof closeAll === 'function') closeAll.call(server)
    }),
  }
}

function fakeLlmReply(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const last = messages.at(-1)
  let text
  if (typeof last?.content === 'string') text = last.content
  else if (Array.isArray(last?.content)) text = last.content.find((part) => part?.type === 'text')?.text
  if (typeof text === 'string' && body?.messages?.some((message) => JSON.stringify(message).includes('Return only JSON'))) {
    try {
      const payload = JSON.parse(text)
      if (Array.isArray(payload?.questions)) {
        const answers = payload.questions.map((q) => {
          if (q.type === 'predicate') return { name: q.name, type: 'predicate', probability: 0.9 }
          if (q.type === 'choice') {
            return {
              name: q.name, type: 'choice', choice: q.options[0],
              probabilities: Object.fromEntries(q.options.map((option) => [option, option === q.options[0] ? 0.9 : 0.1])),
            }
          }
          return { name: q.name, type: 'score', score: 0.5 * ((q.levels ?? 5) - 1) }
        })
        return JSON.stringify({ answers })
      }
    } catch { /* fall through to the planner reply */ }
  }
  return 'done "smoke planner done"\n'
}

async function startFakeLlmServer(name) {
  const requests = []
  const expectedToken = 'smoke-llm-token'
  const server = createHttpServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let parsed = null
      try { parsed = JSON.parse(body) } catch { parsed = null }
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: parsed })
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end('{"error":{"message":"unauthorized"}}')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta, finish = null) => {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
      }
      send({ role: 'assistant' })
      send({ content: fakeLlmReply(parsed) })
      send({}, 'stop')
      res.write('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    name,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    token: expectedToken,
    requests,
    stop: () => new Promise((resolve) => {
      server.close(() => resolve())
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    }),
  }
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
      // Real input from whoever runs the smoke test must not interrupt scenarios
      // that only exercise recorded input; synthetic-event scenarios keep it on.
      OCEANDIVE_RUNTIME_DISABLE_INPUT_MONITOR: 'OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS' in env ? '0' : '1',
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

function jpegSize(buffer) {
  let offset = 2
  while (offset + 9 < buffer.length && buffer[offset] === 0xff) {
    const marker = buffer[offset + 1]
    const length = buffer.readUInt16BE(offset + 2)
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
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
    check(off.output().includes('drive=allowed') && off.output().includes('confirmations=off') && off.output().includes('input_monitor='),
      'startup line reports drive, confirmations and input monitor state')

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

    // App-client-only lines fail clearly in the local bundled runtime (external brain needed).
    await call(off.socketPath, { op: 'set_mode', mode: 'drive' })
    const opened = await call(off.socketPath, { op: 'act', lines: ['open "https://example.com"'] })
    check(opened.value?.[0]?.includes('open needs the Freefall app client') === true,
      'open reports that it needs the Freefall app client in the bundled runtime')
    const copied = await call(off.socketPath, { op: 'act', lines: ['copy 0 0 10 10'] })
    check(copied.value?.[0]?.includes('copy needs the Freefall app client') === true,
      'copy reports that it needs the Freefall app client in the bundled runtime')
    const elementLine = await call(off.socketPath, { op: 'act', lines: ['press #1'] })
    check(elementLine.error === 'invalid command batch',
      'accessibility element lines (#N) are rejected without a client element table')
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

  // 4. Esc twice stops the current run; the next run starts fresh.
  const escKey = IS_WINDOWS ? 0x1b : 53
  const kill = await startRuntime('kill', ['--allow-drive', '--confirmations', 'off'], {
    OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS: JSON.stringify([
      { delay_ms: 600, kind: 'key_down', keycode: escKey },
      { delay_ms: 800, kind: 'key_down', keycode: escKey },
    ]),
  })
  try {
    await call(kill.socketPath, { op: 'observe' })
    await call(kill.socketPath, { op: 'set_mode', mode: 'drive' })
    const killedRun = await call(kill.socketPath, { op: 'act', lines: ['wait 1200', 'click 10 20'] })
    const killedEvents = events(kill.eventsPath)
    check(killedRun.value?.[0]?.includes('wait 1200') === true
      && !killedRun.value?.some((line) => line.includes('click 10 20 (ok)'))
      && !killedEvents.some((event) => event.kind === 'mouse_down' && event.x === 10.5),
    'Esc twice stops the active line batch before the next input event')
    check(kill.output().includes('kill switch: Esc pressed twice'), 'runtime logs the kill switch trip')
    const afterKill = await call(kill.socketPath, { op: 'act', lines: ['click 30 40'] })
    const recovered = events(kill.eventsPath)
    check(afterKill.value?.[0] === 'click 30 40 (ok)'
      && recovered.some((event) => event.kind === 'mouse_down' && event.x === 30.5 && event.y === 40.5),
    'the kill switch resets for the next act call')
  } finally {
    await kill.stop()
  }

  // 5. Real user input interrupts the active run.
  const interrupt = await startRuntime('interrupt', ['--allow-drive', '--confirmations', 'off'], {
    OCEANDIVE_RUNTIME_TEST_INPUT_EVENTS: JSON.stringify([
      { delay_ms: 600, kind: 'mouse_move', keycode: null },
    ]),
  })
  try {
    await call(interrupt.socketPath, { op: 'observe' })
    await call(interrupt.socketPath, { op: 'set_mode', mode: 'drive' })
    const interruptedRun = await call(interrupt.socketPath, { op: 'act', lines: ['wait 1200', 'click 10 20'] })
    const interruptedEvents = events(interrupt.eventsPath)
    check(interruptedRun.value?.[0]?.includes('wait 1200') === true
      && !interruptedRun.value?.some((line) => line.includes('click 10 20 (ok)'))
      && !interruptedEvents.some((event) => event.kind === 'mouse_down' && event.x === 10.5),
    'real user input interrupts the active run before the next line')
    const afterInterrupt = await call(interrupt.socketPath, { op: 'act', lines: ['click 30 40'] })
    check(afterInterrupt.value?.[0] === 'click 30 40 (ok)', 'a later act call runs after an interruption')
  } finally {
    await interrupt.stop()
  }

  // 6. Gate confirmations reach the plugin confirmation bridge and can be granted or denied.
  const confirmServer = await startConfirmServer('confirm', (request) => request.line.includes('send Bob the report'))
  const confirmed = await startRuntime('confirm-runtime', ['--allow-drive', '--confirmations', 'on'], {
    OCEANDIVE_RUNTIME_CONFIRM_ENDPOINT: confirmServer.endpointPath,
  })
  try {
    await call(confirmed.socketPath, { op: 'observe' })
    await call(confirmed.socketPath, { op: 'set_mode', mode: 'drive' })
    const granted = await call(confirmed.socketPath, { op: 'act', lines: ['type "send Bob the report"'] })
    const grantEvents = events(confirmed.eventsPath)
    check(granted.value?.[0]?.includes('(ok)') === true
      && confirmServer.requests.length === 1
      && confirmServer.requests[0]?.line === 'type "send Bob the report"'
      && confirmServer.requests[0]?.source === 'act'
      && confirmServer.requests[0]?.task_id === undefined
      && typeof confirmServer.requests[0]?.reason === 'string'
      && typeof confirmServer.requests[0]?.risk === 'number'
      && grantEvents.some((event) => event.kind === 'unicode' && event.text === 'send Bob the report'),
    'a confirmation granted by the bridge lets the line run')
    const beforeDenied = events(confirmed.eventsPath).length
    const denied = await call(confirmed.socketPath, { op: 'act', lines: ['press cmd+q'] })
    check(denied.value?.[0]?.includes('(denied:') === true
      && denied.value?.[0]?.includes('not confirmed') === true
      && confirmServer.requests.length === 2
      && confirmServer.requests[1]?.line === 'press cmd+q'
      && events(confirmed.eventsPath).length === beforeDenied,
    'a confirmation rejected by the bridge denies the line and posts nothing')
  } finally {
    await confirmed.stop()
    await confirmServer.stop()
  }

  // 7. Capture and display tuning flags reach Freefall's config loader.
  const externalRunsDir = join(work, 'external-runs')
  const tuned = await startRuntime('tuned', [
    '--confirmations', 'on', '--display', '0', '--exclude-bundle-id', 'com.example.Bank',
    '--fps', '2.5', '--max-edge', '640', '--jpeg-quality', '60',
    '--capture-backend', 'auto', '--max-turns', '2', '--max-seconds', '30', '--max-tokens', '256',
    '--frames-per-turn', '2', '--risk-threshold', '0.8', '--risk-timeout-ms', '1500', '--risk-check', 'off',
    '--risk-fast-path', 'off', '--ring-size', '4', '--change-threshold', '2.5', '--heartbeat-s', '1.5',
    '--log-sessions', 'on', '--provider', 'deepseek:deepseek-flash', '--decider', 'local',
  ], { FREEFALL_RUNS_DIR: externalRunsDir })
  try {
    const tunedObserved = await call(tuned.socketPath, { op: 'observe' })
    const tunedSize = jpegSize(Buffer.from(tunedObserved.value?.jpeg ?? '', 'base64'))
    check(tunedSize?.width === 640 && tunedSize?.height === 400,
      'capture tuning flags (max edge, display, fps, jpeg quality, excluded bundles) are applied')
    check(tuned.output().includes('provider=deepseek:deepseek-flash') && tuned.output().includes('decider=local'),
      'provider and decider overrides reach the runtime startup line (DeepSeek planner route)')
  } finally {
    await tuned.stop()
  }
  const runsDir = join(work, 'tuned', 'runs')
  const runFiles = existsSync(runsDir) ? readdirSync(runsDir).filter((name) => name.endsWith('.jsonl')) : []
  check(runFiles.length > 0, 'runtime.logSessions writes Freefall session telemetry JSONL under runs/')
  check(!existsSync(externalRunsDir),
    'bundled telemetry stays under runtime.dir/runs even when FREEFALL_RUNS_DIR points elsewhere')

  // 8. Freefall's dsh:<model> planner provider forwards model calls to a loopback
  // OpenAI-compatible bridge (the plugin runs the real dsh ctx.llm bridge).
  const fakeLlm = await startFakeLlmServer('planner')
  const planner = await startRuntime('planner', [
    '--allow-drive', '--confirmations', 'off', '--provider', 'dsh:smoke-model', '--decider', 'local',
  ], {
    OCEANDIVE_LLM_PROXY_URL: fakeLlm.url,
    OCEANDIVE_LLM_PROXY_TOKEN: fakeLlm.token,
  })
  try {
    const observed = await call(planner.socketPath, { op: 'observe' })
    check(observed.value?.mode === 'dry-run' && planner.output().includes('provider=dsh:smoke-model'),
      'the dsh:<model> planner provider is accepted at startup')
    await call(planner.socketPath, { op: 'set_mode', mode: 'drive' })
    const started = await call(planner.socketPath, { op: 'run_task', text: 'look at the screen and finish the planner smoke test' })
    check(started.value?.task_id === 1, 'run_task starts a model-planning task through the dsh provider bridge')
    let request
    for (let attempt = 0; attempt < 100 && request === undefined; attempt++) {
      request = fakeLlm.requests[0]
      if (request === undefined) await new Promise((r) => setTimeout(r, 50))
    }
    const userContent = request?.body?.messages?.at(-1)?.content
    const imagePart = Array.isArray(userContent)
      ? userContent.find((part) => part?.type === 'image_url' && String(part?.image_url?.url ?? '').startsWith('data:image/jpeg;base64,'))
      : undefined
    check(request !== undefined
      && request.auth === `Bearer ${fakeLlm.token}`
      && request.body?.model === 'smoke-model'
      && request.body?.stream === true
      && imagePart !== undefined
      && JSON.stringify(request.body?.messages ?? []).includes('planner smoke test'),
    'Freefall sends the model, task and screen image through the dsh LLM bridge protocol')
  } finally {
    await planner.stop()
    await fakeLlm.stop()
  }

  // 9. Freefall's structured decider can use the same dsh:<model> provider bridge.
  const fakeDeciderLlm = await startFakeLlmServer('decider')
  const structured = await startRuntime('structured', ['--decider', 'structured:dsh:smoke-model'], {
    OCEANDIVE_LLM_PROXY_URL: fakeDeciderLlm.url,
    OCEANDIVE_LLM_PROXY_TOKEN: fakeDeciderLlm.token,
  })
  try {
    await call(structured.socketPath, { op: 'observe' })
    const decided = await call(structured.socketPath, { op: 'decide', questions: [
      { name: 'visible', kind: 'predicate', instructions: 'Is the screen visible?' },
    ] })
    check(decided.value?.[0]?.probability === 0.9
      && decided.value?.[0]?.backend === 'structured:dsh:smoke-model'
      && fakeDeciderLlm.requests.some((request) => request.auth === `Bearer ${fakeDeciderLlm.token}`
        && request.body?.model === 'smoke-model'
        && JSON.stringify(request.body?.messages ?? []).includes('Is the screen visible?')),
    'structured:dsh:<model> decider answers through the dsh LLM bridge')
    const perCall = await call(structured.socketPath, {
      op: 'decide',
      decider: 'structured:dsh:smoke-model',
      questions: [{ name: 'again', kind: 'predicate', instructions: 'Is the screen still visible?' }],
    })
    check(perCall.value?.[0]?.probability === 0.9
      && perCall.value?.[0]?.backend === 'structured:dsh:smoke-model'
      && fakeDeciderLlm.requests.some((request) => JSON.stringify(request.body?.messages ?? []).includes('Is the screen still visible?')),
    'a per-call decide decider override reaches Freefall and the dsh LLM bridge')
  } finally {
    await structured.stop()
    await fakeDeciderLlm.stop()
  }

  // 10. Startup error paths exit with a clear status instead of hanging.
  const noMonitor = await runToExit([SCRIPT, '--socket', join(work, 'no-monitor.sock'), '--allow-drive'], {
    OCEANDIVE_RUNTIME_FAKE_FRAME: FRAME,
    OCEANDIVE_RUNTIME_DISABLE_INPUT_MONITOR: '1',
  })
  check(noMonitor.code === 78 && noMonitor.output.includes('cannot allow drive without Freefall'),
    'real drive refuses to start without the input monitor')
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
  const badConfig = await runToExit([SCRIPT, '--socket', join(work, 'bad-config.sock'), '--ring-size', '0'], {
    OCEANDIVE_RUNTIME_FAKE_FRAME: FRAME,
  })
  check(badConfig.code === 78 && badConfig.output.includes('ring_size'), 'invalid runtime tuning values exit with config error code 78')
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
