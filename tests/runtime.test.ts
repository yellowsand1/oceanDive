import { Context } from '@deepseek-ai/cordis'
import type { SkillRegistration, SkillRegistry } from '@deepseek-ai/dsh-skill'
import type { ToolDefinition, ToolsService } from '@deepseek-ai/dsh-tools'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import OceanDiveService, {
  BundledRuntime, OceanDiveClient, OceanDiveRuntimeError, bundledEndpointPath, type OceanDiveConfig,
} from '../src/index.ts'

const FRAME = fileURLToPath(new URL('./fixtures/frame-1280x800.jpg', import.meta.url))

const FAKE_PYTHON = `#!/usr/bin/env node
const net = require('node:net')
const fs = require('node:fs')
const path = require('node:path')
const logPath = process.env.OCEANDIVE_FAKE_PY_LOG
const log = (line) => { if (logPath) fs.appendFileSync(logPath, line + '\\n') }
if (process.env.OCEANDIVE_FAKE_PY_LOG_ENV) {
  log('env ' + JSON.stringify({
    url: process.env.OCEANDIVE_LLM_PROXY_URL,
    token: process.env.OCEANDIVE_LLM_PROXY_TOKEN,
  }))
}
const args = process.argv.slice(2)
if (args[0] === '-c') {
  if (process.env.OCEANDIVE_FAKE_PY_OLD) { console.error('Python 3.9 is too old'); process.exit(3) }
  process.exit(0)
}
if (args[0] === '-m' && args[1] === 'venv') {
  if (process.env.OCEANDIVE_FAKE_VENV_FAIL) { console.error('fake venv failure'); process.exit(1) }
  const dir = args[2]
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
  const target = path.join(dir, 'bin', 'python')
  fs.writeFileSync(target, fs.readFileSync(process.argv[1]), { mode: 0o755 })
  log('venv ' + dir)
  process.exit(0)
}
if (args[0] === '-m' && args[1] === 'pip') {
  log('pip ' + args.slice(2).join(' '))
  if (process.env.OCEANDIVE_FAKE_PIP_FAIL) { console.error('fake pip failure'); process.exit(1) }
  process.exit(0)
}
if (process.env.OCEANDIVE_FAKE_PY_FAIL) { console.error('fake runtime failed to start'); process.exit(3) }
const sockIdx = args.indexOf('--socket')
const socketPath = sockIdx >= 0 ? args[sockIdx + 1] : null
const framePath = process.env.OCEANDIVE_FAKE_PY_FRAME
const jpeg = framePath ? fs.readFileSync(framePath).toString('base64') : ''
const task = { task_id: 1, title: 'T', state: 'active', notes: [], origin: 'user' }
const respond = (req) => {
  let reply
  if (req.op === 'observe') reply = { value: { jpeg, seq: 4, label: 'Listening', mode: 'dry-run', tasks: [] } }
  else if (req.op === 'act') reply = { value: req.lines.map((line) => line + ' (ok)') }
  else if (req.op === 'set_mode') reply = { value: { mode: req.mode } }
  else if (req.op === 'tasks') reply = { value: [task] }
  else if (req.op === 'stop') reply = { value: { stopped: true } }
  else if (req.op === 'run_task') reply = { value: { task_id: 2, title: req.text, state: 'active', notes: [], origin: 'model' } }
  else if (req.op === 'task_status') {
    const state = req.id === 2 && process.env.OCEANDIVE_FAKE_PY_TASK2_STATE ? process.env.OCEANDIVE_FAKE_PY_TASK2_STATE : task.state
    reply = { value: { ...task, task_id: req.id, state } }
  }
  else reply = { error: 'unknown operation' }
  log('op ' + req.op)
  return reply
}
const confirmEndpoint = process.env.OCEANDIVE_RUNTIME_CONFIRM_ENDPOINT
const handle = (req, socket) => {
  if (req.op === 'act' && process.env.OCEANDIVE_FAKE_PY_ASK_CONFIRM && confirmEndpoint) {
    const line = req.lines[0]
    const pending = net.createConnection(confirmEndpoint)
    let reply = ''
    pending.setEncoding('utf8')
    const source = process.env.OCEANDIVE_FAKE_PY_ASK_SOURCE || 'act'
    const askTaskId = Number(process.env.OCEANDIVE_FAKE_PY_ASK_TASK_ID)
    const askPayload = {
      line, reason: 'fake risk', risk: 0.9, source,
      ...(Number.isInteger(askTaskId) && askTaskId > 0 ? { task_id: askTaskId } : {}),
    }
    pending.on('connect', () => pending.write(JSON.stringify(askPayload) + '\\n'))
    pending.on('data', (chunk) => { reply += chunk })
    pending.on('end', () => {
      let approved = false
      try { approved = JSON.parse(reply).approved === true } catch {}
      log('confirm ' + line + ' ' + String(approved))
      socket.end(JSON.stringify({ value: req.lines.map((l) => l + (approved ? ' (approved)' : ' (denied)')) }) + '\\n')
    })
    pending.on('error', () => { socket.end(JSON.stringify({ error: 'confirm bridge failed' }) + '\\n') })
    return
  }
  socket.end(JSON.stringify(respond(req)) + '\\n')
}
if (process.env.OCEANDIVE_FAKE_PY_NO_LISTEN) {
  log('nolisten')
  setInterval(() => {}, 1000)
} else if (process.env.OCEANDIVE_FAKE_PY_WIN) {
  try { fs.unlinkSync(socketPath) } catch {}
  const token = 'fake-token'
  const server = net.createServer((socket) => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\\n')
      if (nl < 0) return
      const req = JSON.parse(buf.slice(0, nl))
      if (req.token !== token) { socket.end(JSON.stringify({ error: 'unauthorized' }) + '\\n'); return }
      delete req.token
      handle(req, socket)
    })
  })
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(socketPath, JSON.stringify({ port: server.address().port, token }))
    log('listening')
  })
  const shutdown = () => {
    try { fs.unlinkSync(socketPath) } catch {}
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 300).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
} else {
  try { fs.unlinkSync(socketPath) } catch {}
  const server = net.createServer((socket) => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\\n')
      if (nl < 0) return
      const req = JSON.parse(buf.slice(0, nl))
      handle(req, socket)
    })
  })
  server.listen(socketPath, () => log('listening'))
  const shutdown = () => {
    try { fs.unlinkSync(socketPath) } catch {}
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 300).unref()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
`
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'od-runtime-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakePython(): string {
  const dir = tempDir()
  const path = join(dir, 'fake-python')
  writeFileSync(path, FAKE_PYTHON)
  chmodSync(path, 0o755)
  return path
}

function runtimeEnv(dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const log = join(dir, 'fake-python.log')
  return { OCEANDIVE_FAKE_PY_LOG: log, OCEANDIVE_FAKE_PY_FRAME: FRAME, ...extra }
}

describe('BundledRuntime', () => {
  it('bootstraps a managed venv, starts the runtime and reuses the install on restart', async () => {
    const work = tempDir()
    const log = join(work, 'fake-python.log')
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: true,
      allowDrive: true,
      confirmations: false,
      env: runtimeEnv(work),
    })
    const client = new OceanDiveClient({ socketPath: runtime.endpointPath, timeoutMs: 5000 })
    await runtime.ensureStarted()
    expect(existsSync(runtime.endpointPath)).toBe(true)
    expect(existsSync(join(work, 'runtime', 'venv', 'bin', 'python'))).toBe(true)
    const logText = readFileSync(log, 'utf8')
    expect(logText).toContain('venv ')
    expect(logText).toContain('pip install --disable-pip-version-check --no-input -r ')
    expect(existsSync(join(work, 'runtime', 'venv', '.oceandive-requirements.sha256'))).toBe(true)

    const frame = await client.observe()
    expect(frame).toMatchObject({ seq: 4, label: 'Listening', mode: 'dry-run', tasks: [] })
    expect(Buffer.from(frame.jpeg, 'base64').length).toBeGreaterThan(1000)
    expect(await client.act(['click 1 2', 'press return'])).toEqual(['click 1 2 (ok)', 'press return (ok)'])
    expect(await client.setMode('dry-run')).toEqual({ mode: 'dry-run' })
    expect(await client.tasks()).toHaveLength(1)
    expect(await client.stop()).toEqual({ stopped: true })

    await runtime.stop()
    expect(existsSync(runtime.endpointPath)).toBe(false)

    await runtime.ensureStarted()
    expect(await client.setMode('dry-run')).toEqual({ mode: 'dry-run' })
    const restarts = readFileSync(log, 'utf8')
    expect(restarts.match(/pip install/g)).toHaveLength(1)
    expect(restarts.match(/listening/g)).toHaveLength(2)
    await runtime.stop()
  })

  it('reports a pip bootstrap failure with the pip output', async () => {
    const work = tempDir()
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: true,
      allowDrive: false,
      confirmations: true,
      env: runtimeEnv(work, { OCEANDIVE_FAKE_PIP_FAIL: '1' }),
    })
    const error = await runtime.ensureStarted().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveRuntimeError)
    expect(error).toMatchObject({ code: 'OCEANDIVE_RUNTIME' })
    expect((error as Error).message).toMatch(/installing the oceanDive runtime Python dependencies failed/)
    expect((error as Error).message).toMatch(/fake pip failure/)
    await runtime.stop()
  })

  it('rejects an old Python and an unrunnable interpreter with clear errors', async () => {
    const work = tempDir()
    const old = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: true,
      allowDrive: false,
      confirmations: true,
      env: runtimeEnv(work, { OCEANDIVE_FAKE_PY_OLD: '1' }),
    })
    const oldError = await old.ensureStarted().catch((e: unknown) => e)
    expect(oldError).toBeInstanceOf(OceanDiveRuntimeError)
    expect((oldError as Error).message).toMatch(/needs Python 3\.11\+/)
    expect((oldError as Error).message).toMatch(/Python 3\.9 is too old/)
    await old.stop()

    const missing = new BundledRuntime({
      dir: join(work, 'runtime2'),
      python: join(work, 'no-such-python'),
      bootstrap: false,
      allowDrive: false,
      confirmations: true,
      env: runtimeEnv(work),
    })
    const missingError = await missing.ensureStarted().catch((e: unknown) => e)
    expect(missingError).toBeInstanceOf(OceanDiveRuntimeError)
    expect((missingError as Error).message).toMatch(/bundled runtime exited during startup|spawn error/)
    await missing.stop()
  })

  it('passes drive consent, confirmations and provider overrides through a managed venv', async () => {
    const work = tempDir()
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: true,
      allowDrive: true,
      confirmations: false,
      provider: 'openrouter:google/gemini-3.1-flash-lite',
      decider: 'local',
      display: 2,
      excludeBundleIds: ['com.example.Bank', 'com.example.Vault'],
      fps: 2.5,
      maxEdge: 1600,
      jpegQuality: 80,
      captureBackend: 'mss',
      maxTurns: 4,
      maxSeconds: 90,
      maxTokens: 512,
      framesPerTurn: 2,
      riskThreshold: 0.75,
      riskTimeoutMs: 1200,
      riskCheck: 'off', riskFastPath: false, ringSize: 16, changeThreshold: 4.5, heartbeatS: 5,
      logSessions: true,
      env: runtimeEnv(work),
    })
    await runtime.ensureStarted()
    const startup = readFileSync(runtime.logFile, 'utf8')
    expect(startup).toContain('--allow-drive')
    expect(startup).toContain('--confirmations off')
    expect(startup).toContain('--provider openrouter:google/gemini-3.1-flash-lite')
    expect(startup).toContain('--decider local')
    expect(startup).toContain('--display 2')
    expect(startup).toContain('--exclude-bundle-id com.example.Bank --exclude-bundle-id com.example.Vault')
    expect(startup).toContain('--fps 2.5')
    expect(startup).toContain('--max-edge 1600')
    expect(startup).toContain('--jpeg-quality 80')
    expect(startup).toContain('--capture-backend mss')
    expect(startup).toContain('--max-turns 4')
    expect(startup).toContain('--max-seconds 90')
    expect(startup).toContain('--max-tokens 512')
    expect(startup).toContain('--frames-per-turn 2')
    expect(startup).toContain('--risk-threshold 0.75')
    expect(startup).toContain('--risk-timeout-ms 1200')
    expect(startup).toContain('--risk-check off')
    expect(startup).toContain('--risk-fast-path off')
    expect(startup).toContain('--ring-size 16')
    expect(startup).toContain('--change-threshold 4.5')
    expect(startup).toContain('--heartbeat-s 5')
    expect(startup).toContain('--log-sessions on')
    await runtime.stop()
  })
})

  it('uses platform-specific control endpoint names', () => {
    expect(bundledEndpointPath('/tmp/rt', 'linux')).toBe('/tmp/rt/control.sock')
    expect(bundledEndpointPath('/tmp/rt', 'darwin')).toBe('/tmp/rt/control.sock')
    expect(bundledEndpointPath('C:\\rt', 'win32')).toMatch(/control\.json$/)
  })

  it('fails clearly when the vendored runtime files are missing', async () => {
    const work = tempDir()
    const root = join(work, 'broken-package')
    mkdirSync(join(root, 'python'), { recursive: true })
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: false,
      allowDrive: false,
      confirmations: true,
      packageRoot: root,
      env: runtimeEnv(work),
    })
    const error = await runtime.ensureStarted().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveRuntimeError)
    expect((error as Error).message).toMatch(/bundled runtime files are missing from this installation/)
    await runtime.stop()
  })

  it('reports a failed virtual environment creation', async () => {
    const work = tempDir()
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: true,
      allowDrive: false,
      confirmations: true,
      env: runtimeEnv(work, { OCEANDIVE_FAKE_VENV_FAIL: '1' }),
    })
    const error = await runtime.ensureStarted().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveRuntimeError)
    expect((error as Error).message).toMatch(/could not create the oceanDive runtime virtual environment/)
    expect((error as Error).message).toMatch(/fake venv failure/)
    await runtime.stop()
  })

  it('reinstalls dependencies when the requirements file changes', async () => {
    const work = tempDir()
    const root = join(work, 'package')
    mkdirSync(join(root, 'python'), { recursive: true })
    mkdirSync(join(root, 'vendor', 'freefall', 'src'), { recursive: true })
    writeFileSync(join(root, 'python', 'oceandive_runtime.py'), '# placeholder\n')
    const requirements = join(root, 'vendor', 'freefall', 'requirements-runtime.txt')
    writeFileSync(requirements, 'pkg==1\n')
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: true,
      allowDrive: false,
      confirmations: true,
      packageRoot: root,
      env: runtimeEnv(work),
    })
    await runtime.ensureStarted()
    await runtime.stop()
    writeFileSync(requirements, 'pkg==2\n')
    await runtime.ensureStarted()
    await runtime.stop()
    const logText = readFileSync(join(work, 'fake-python.log'), 'utf8')
    expect(logText.match(/pip install/g)).toHaveLength(2)
  })

  it('times out when the runtime does not listen', async () => {
    const work = tempDir()
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: false,
      allowDrive: false,
      confirmations: true,
      readyTimeoutMs: 300,
      env: runtimeEnv(work, { OCEANDIVE_FAKE_PY_NO_LISTEN: '1' }),
    })
    const started = Date.now()
    const error = await runtime.ensureStarted().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveRuntimeError)
    expect((error as Error).message).toMatch(/did not start within 300 ms/)
    expect(Date.now() - started).toBeLessThan(5000)
    await runtime.stop()
  })

  it('shares one startup across concurrent ensureStarted calls', async () => {
    const work = tempDir()
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: false,
      allowDrive: false,
      confirmations: true,
      env: runtimeEnv(work),
    })
    await Promise.all([runtime.ensureStarted(), runtime.ensureStarted(), runtime.ensureStarted()])
    const logText = readFileSync(join(work, 'fake-python.log'), 'utf8')
    expect(logText.match(/listening/g)).toHaveLength(1)
    const startup = readFileSync(runtime.logFile, 'utf8')
    expect(startup).toContain('--confirmations on')
    expect(startup).not.toContain('--allow-drive')
    await runtime.stop()
  })

  it('starts and probes the loopback-token endpoint on win32', async () => {
    const work = tempDir()
    const runtime = new BundledRuntime({
      dir: join(work, 'runtime'),
      python: fakePython(),
      bootstrap: false,
      allowDrive: false,
      confirmations: true,
      platform: 'win32',
      env: runtimeEnv(work, { OCEANDIVE_FAKE_PY_WIN: '1' }),
    })
    const client = new OceanDiveClient({ socketPath: runtime.endpointPath, timeoutMs: 5000, platform: 'win32' })
    await runtime.ensureStarted()
    expect(runtime.endpointPath).toMatch(/control\.json$/)
    expect(JSON.parse(readFileSync(runtime.endpointPath, 'utf8'))).toMatchObject({ token: 'fake-token' })
    expect(await client.setMode('dry-run')).toEqual({ mode: 'dry-run' })
    expect(await client.tasks()).toHaveLength(1)
    await runtime.stop()
    expect(existsSync(runtime.endpointPath)).toBe(false)
  })

describe('OceanDiveService with the bundled runtime', () => {
  it('starts the runtime with the plugin and serves online tools through it', async () => {
    const work = tempDir()
    const ctx = new Context()
    const tools = new Map<string, ToolDefinition>()
    const skills = new Map<string, SkillRegistration>()
    ctx.provide('tools', {
      register(definition: ToolDefinition) {
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
    } as unknown as ToolsService)
    ctx.provide('skills', {
      register(skill: SkillRegistration) {
        skills.set(skill.name, skill)
        return () => { skills.delete(skill.name) }
      },
    } as unknown as SkillRegistry)
    const config: OceanDiveConfig = {
      runtime: { dir: join(work, 'runtime'), python: fakePython(), bootstrap: true, allowDrive: true, confirmations: false },
    }
    // Pass the fake runtime environment through process.env for the supervisor's child.
    const saved = { ...process.env }
    Object.assign(process.env, runtimeEnv(work))
    cleanups.push(() => { process.env = saved })
    const fiber = await ctx.plugin(OceanDiveService, config)
    cleanups.push(async () => { await fiber.dispose(); await new Promise((r) => setTimeout(r, 100)) })
    const service = ctx.get('oceandive') as OceanDiveService
    expect(tools.size).toBe(12)
    expect(service.config.runtime.backend).toBe('bundled')

    const frame = await service.observe()
    expect(frame).toMatchObject({ seq: 4, label: 'Listening', mode: 'dry-run', width: 1280, height: 800 })
    expect(frame.image).toBeNull()
    expect(frame.imageNote).toMatch(/attachments service is unavailable/)
    expect(await service.act(['click 10 20'])).toEqual(['click 10 20 (ok)'])
    expect(await service.setMode('dry-run')).toEqual({ mode: 'dry-run' })
    const startupLog = readFileSync(join(work, 'runtime', 'runtime.log'), 'utf8')
    expect(startupLog).toContain('--allow-drive')
    expect(startupLog).toContain('--confirmations off')
    await new Promise((r) => setTimeout(r, 200))
  })

  it('keeps offline tools working and surfaces runtime startup failures on online tools', async () => {
    const work = tempDir()
    const ctx = new Context()
    ctx.provide('tools', { register() { return () => {} } } as unknown as ToolsService)
    ctx.provide('skills', { register() { return () => {} } } as unknown as SkillRegistry)
    const config: OceanDiveConfig = {
      runtime: { dir: join(work, 'runtime'), python: join(work, 'missing-python'), bootstrap: false },
    }
    const fiber = await ctx.plugin(OceanDiveService, config)
    cleanups.push(() => fiber.dispose())
    const service = ctx.get('oceandive') as OceanDiveService

    const checked = await service.check({ lines: ['click 10 20'] })
    expect(checked.counts).toMatchObject({ allow: 1 })
    const error = await service.observe().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveRuntimeError)
    expect(error).toMatchObject({ code: 'OCEANDIVE_RUNTIME' })
    expect((error as Error).message).toMatch(/bundled runtime|spawn/)
  })

  it('routes gate confirmations through dsh approval and fails closed without a grant', async () => {
    const work = tempDir()
    const ctx = new Context()
    ctx.provide('tools', { register() { return () => {} } } as unknown as ToolsService)
    ctx.provide('skills', { register() { return () => {} } } as unknown as SkillRegistry)
    const approvalRequests: Record<string, unknown>[] = []
    let outcome = 'allowed-once'
    ctx.provide('approval', {
      request: async (request: Record<string, unknown>) => {
        approvalRequests.push(request)
        if (outcome === 'throw') throw new Error('no open turn')
        return outcome
      },
    } as never)
    const saved = { ...process.env }
    Object.assign(process.env, runtimeEnv(work, { OCEANDIVE_FAKE_PY_ASK_CONFIRM: '1' }))
    cleanups.push(() => { process.env = saved })
    const config: OceanDiveConfig = {
      runtime: { dir: join(work, 'runtime'), python: fakePython(), bootstrap: false, allowDrive: true, confirmations: true },
    }
    const fiber = await ctx.plugin(OceanDiveService, config)
    cleanups.push(async () => { await fiber.dispose(); await new Promise((r) => setTimeout(r, 100)) })
    const service = ctx.get('oceandive') as OceanDiveService
    const signal = new AbortController().signal
    const approval = { agent: { id: 'agent-1' }, callId: 'call-1', name: 'oceandive_act', signal }

    expect(await service.act(['type "send Bob the report"'], signal, approval))
      .toEqual(['type "send Bob the report" (approved)'])
    expect(approvalRequests).toHaveLength(1)
    expect(approvalRequests[0]).toMatchObject({ agent: { id: 'agent-1' }, callId: 'call-1', toolName: 'oceandive_act', signal })
    expect(String(approvalRequests[0]!.reason)).toContain('Freefall asks confirmation: type "send Bob the report"')
    expect(String(approvalRequests[0]!.reason)).toContain('fake risk')

    outcome = 'rejected'
    expect(await service.act(['type "send Bob the report"'], signal, approval))
      .toEqual(['type "send Bob the report" (denied)'])
    outcome = 'unavailable'
    expect(await service.act(['type "send Bob the report"'], signal, approval))
      .toEqual(['type "send Bob the report" (denied)'])
    outcome = 'throw'
    expect(await service.act(['type "send Bob the report"'], signal, approval))
      .toEqual(['type "send Bob the report" (denied)'])

    // No active tool/agent context: the bridge fails closed.
    outcome = 'allowed-once'
    expect(await service.act(['type "send Bob the report"']))
      .toEqual(['type "send Bob the report" (denied)'])

  })

  it('routes background task confirmations with their own context and clears them on terminal states', async () => {
    const work = tempDir()
    const ctx = new Context()
    ctx.provide('tools', { register() { return () => {} } } as unknown as ToolsService)
    ctx.provide('skills', { register() { return () => {} } } as unknown as SkillRegistry)
    const approvalRequests: Record<string, unknown>[] = []
    ctx.provide('approval', {
      request: async (request: Record<string, unknown>) => {
        approvalRequests.push(request)
        return 'allowed-once'
      },
    } as never)
    const saved = { ...process.env }
    Object.assign(process.env, runtimeEnv(work, {
      OCEANDIVE_FAKE_PY_ASK_CONFIRM: '1',
      OCEANDIVE_FAKE_PY_ASK_SOURCE: 'task',
      OCEANDIVE_FAKE_PY_ASK_TASK_ID: '2',
      OCEANDIVE_FAKE_PY_TASK2_STATE: 'stopped',
    }))
    cleanups.push(() => { process.env = saved })
    const config: OceanDiveConfig = {
      runtime: { dir: join(work, 'runtime'), python: fakePython(), bootstrap: false, allowDrive: true, confirmations: true },
    }
    const fiber = await ctx.plugin(OceanDiveService, config)
    cleanups.push(async () => { await fiber.dispose(); await new Promise((r) => setTimeout(r, 100)) })
    const service = ctx.get('oceandive') as OceanDiveService
    const signal = new AbortController().signal
    const approval = { agent: { id: 'agent-1' }, callId: 'call-1', name: 'oceandive_run_task', signal }

    const started = await service.runTask({ text: 'plan in the background' }, signal, approval)
    expect(started.task_id).toBe(2)
    // The shim labels this confirmation as a task request with task id 2; the
    // retained background context (without the finished tool signal) answers it.
    expect(await service.act(['type "send Bob the report"']))
      .toEqual(['type "send Bob the report" (approved)'])
    expect(approvalRequests).toHaveLength(1)
    expect(approvalRequests[0]).toMatchObject({ agent: { id: 'agent-1' }, callId: 'call-1', toolName: 'oceandive_run_task' })
    expect(approvalRequests[0]).not.toHaveProperty('signal')

    // A task whose state is terminal ("stopped", not only "done") clears the
    // retained approval context, so later task confirmations fail closed.
    expect((await service.taskStatus(2)).state).toBe('stopped')
    expect(await service.act(['type "send Bob the report"']))
      .toEqual(['type "send Bob the report" (denied)'])
    expect(approvalRequests).toHaveLength(1)
  })

  it('starts the dsh LLM bridge for runtime.provider dsh:<model> and hands its endpoint to the runtime', async () => {
    const work = tempDir()
    const ctx = new Context()
    ctx.provide('tools', { register() { return () => {} } } as unknown as ToolsService)
    ctx.provide('skills', { register() { return () => {} } } as unknown as SkillRegistry)
    const llmCalls: Record<string, unknown>[] = []
    ctx.provide('llm', {
      stream(options: Record<string, unknown>) {
        llmCalls.push(options)
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    } as never)
    const saved = { ...process.env }
    Object.assign(process.env, runtimeEnv(work, { OCEANDIVE_FAKE_PY_LOG_ENV: '1' }))
    cleanups.push(() => { process.env = saved })
    const config: OceanDiveConfig = {
      runtime: {
        dir: join(work, 'runtime'), python: fakePython(), bootstrap: false,
        provider: 'dsh:test-model', dshLlmProvider: 'fake-dsh-route', decider: 'local',
      },
    }
    const fiber = await ctx.plugin(OceanDiveService, config)
    cleanups.push(async () => { await fiber.dispose(); await new Promise((r) => setTimeout(r, 100)) })
    const service = ctx.get('oceandive') as OceanDiveService
    expect(await service.act(['click 10 20'])).toEqual(['click 10 20 (ok)'])

    const logPath = join(work, 'fake-python.log')
    let envLine: { url?: string; token?: string } | undefined
    for (let attempt = 0; attempt < 50 && envLine === undefined; attempt++) {
      if (existsSync(logPath)) {
        const line = readFileSync(logPath, 'utf8').split('\n').find((entry) => entry.startsWith('env '))
        if (line !== undefined) envLine = JSON.parse(line.slice(4)) as { url?: string; token?: string }
      }
      if (envLine === undefined) await new Promise((r) => setTimeout(r, 50))
    }
    expect(envLine?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
    expect(envLine?.token).toMatch(/^[0-9a-f]{64}$/)

    const response = await fetch(`${envLine!.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${envLine!.token}` },
      body: JSON.stringify({
        model: 'test-model',
        messages: [{ role: 'user', content: 'plan' }],
      }),
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('ok')
    expect(llmCalls).toHaveLength(1)
    expect(llmCalls[0]).toMatchObject({
      provider: 'fake-dsh-route', model: 'test-model', maxTokens: 800,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'plan' }] }],
    })
  })
})
