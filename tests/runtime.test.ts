import { Context } from '@deepseek-ai/cordis'
import type { SkillRegistration, SkillRegistry } from '@deepseek-ai/dsh-skill'
import type { ToolDefinition, ToolsService } from '@deepseek-ai/dsh-tools'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import OceanDiveService, {
  BundledRuntime, OceanDiveClient, OceanDiveRuntimeError, type OceanDiveConfig,
} from '../src/index.ts'

const FRAME = fileURLToPath(new URL('./fixtures/frame-1280x800.jpg', import.meta.url))

const FAKE_PYTHON = `#!/usr/bin/env node
const net = require('node:net')
const fs = require('node:fs')
const path = require('node:path')
const logPath = process.env.OCEANDIVE_FAKE_PY_LOG
const log = (line) => { if (logPath) fs.appendFileSync(logPath, line + '\\n') }
const args = process.argv.slice(2)
if (args[0] === '-c') {
  if (process.env.OCEANDIVE_FAKE_PY_OLD) { console.error('Python 3.9 is too old'); process.exit(3) }
  process.exit(0)
}
if (args[0] === '-m' && args[1] === 'venv') {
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
try { fs.unlinkSync(socketPath) } catch {}
const task = { task_id: 1, title: 'T', state: 'active', notes: [], origin: 'user' }
const server = net.createServer((socket) => {
  let buf = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buf += chunk
    const nl = buf.indexOf('\\n')
    if (nl < 0) return
    const req = JSON.parse(buf.slice(0, nl))
    let reply
    if (req.op === 'observe') reply = { value: { jpeg, seq: 4, label: 'Listening', mode: 'dry-run', tasks: [] } }
    else if (req.op === 'act') reply = { value: req.lines.map((line) => line + ' (ok)') }
    else if (req.op === 'set_mode') reply = { value: { mode: req.mode } }
    else if (req.op === 'tasks') reply = { value: [task] }
    else if (req.op === 'stop') reply = { value: { stopped: true } }
    else reply = { error: 'unknown operation' }
    log('op ' + req.op)
    socket.end(JSON.stringify(reply) + '\\n')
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
      env: runtimeEnv(work),
    })
    await runtime.ensureStarted()
    const startup = readFileSync(runtime.logFile, 'utf8')
    expect(startup).toContain('--allow-drive')
    expect(startup).toContain('--confirmations off')
    expect(startup).toContain('--provider openrouter:google/gemini-3.1-flash-lite')
    expect(startup).toContain('--decider local')
    await runtime.stop()
  })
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
    expect(tools.size).toBe(11)
    expect(service.config.runtime.backend).toBe('bundled')

    const frame = await service.observe()
    expect(frame).toMatchObject({ seq: 4, label: 'Listening', mode: 'dry-run', width: 1280, height: 800 })
    expect(frame.image).toBeNull()
    expect(frame.imageNote).toMatch(/attachments service is unavailable/)
    expect(await service.act(['click 10 20'])).toEqual(['click 10 20 (ok)'])
    expect(await service.setMode('dry-run')).toEqual({ mode: 'dry-run' })
    await new Promise((r) => setTimeout(r, 200))
  })
})
