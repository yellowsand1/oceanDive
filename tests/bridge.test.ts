import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { OceanDiveClient } from '../src/bridge.ts'
import {
  OceanDiveOfflineError, OceanDiveProtocolError, OceanDiveRemoteError, OceanDiveTimeoutError,
} from '../src/errors.ts'
import { fakeJpeg, startTcpBrain, startUnixBrain, type FakeBrain } from './helpers.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function unixBrain(handler: Parameters<typeof startUnixBrain>[0]): Promise<FakeBrain & { socketPath: string }> {
  const brain = await startUnixBrain(handler)
  cleanup.push(brain.close)
  return brain
}

describe('OceanDiveClient over a unix control socket', () => {
  it('sends one NDJSON request per connection and parses the value', async () => {
    const jpeg = fakeJpeg(1280, 800).toString('base64')
    const brain = await unixBrain((request) => {
      if (request.op === 'observe') {
        return { value: { jpeg, seq: 4, label: 'Listening', mode: 'background', tasks: [] } }
      }
      return { error: 'unknown operation' }
    })
    const client = new OceanDiveClient({ socketPath: brain.socketPath })
    const observation = await client.observe()
    expect(observation).toEqual({ jpeg, seq: 4, label: 'Listening', mode: 'background', tasks: [] })
    expect(brain.requests).toHaveLength(1)
    expect(brain.requests[0]).toEqual({ op: 'observe' })
  })

  it('speaks the same operations as freefall mcp', async () => {
    const brain = await unixBrain((request) => {
      switch (request.op) {
        case 'act':
          return { value: (request.lines as string[]).map((line) => `${line} (ok)`) }
        case 'decide':
          return {
            value: (request.questions as { name: string; kind: string; options?: string[]; levels?: number }[]).map((q) => ({
              name: q.name,
              kind: q.kind,
              probability: q.kind === 'predicate' ? 0.75 : null,
              choice: q.kind === 'choice' ? (q.options ?? [])[0] ?? null : null,
              probabilities: q.kind === 'choice' ? { [String((q.options ?? [])[0])]: 1 } : null,
              score: q.kind === 'score' ? (q.levels ?? 5) - 1 : null,
              latency_ms: 0.5,
              backend: 'local',
              confidence: null,
            })),
          }
        case 'run_task':
          return { value: { task_id: 9, title: request.text, state: 'active', notes: [], origin: 'model' } }
        case 'task_status':
          if (request.id === 9) return { value: { task_id: 9, title: 'Find Jev', state: 'queued', notes: ['started'], origin: 'user' } }
          return { error: 'unknown task' }
        case 'tasks':
          return { value: [{ task_id: 1, title: 'Old', state: 'done', notes: [], origin: 'user' }] }
        case 'stop':
          return { value: { stopped: true } }
        case 'set_mode':
          if (request.mode === 'drive') return { error: 'drive requires explicit app consent' }
          return { value: { mode: request.mode } }
        default:
          return { error: 'unknown operation' }
      }
    })
    const client = new OceanDiveClient({ socketPath: brain.socketPath })

    expect(await client.act(['click 10 20', 'press return'])).toEqual(['click 10 20 (ok)', 'press return (ok)'])
    expect(brain.requests.at(-1)).toEqual({ op: 'act', lines: ['click 10 20', 'press return'] })

    const answers = await client.decide([
      { name: 'risk', kind: 'score', instructions: 'risky?', levels: 5 },
      { name: 'target', kind: 'choice', instructions: 'which?', options: ['Save', 'Cancel'] },
      { name: 'done', kind: 'predicate', instructions: 'done?', options: ['ignored'] },
    ])
    expect(answers.map((a) => [a.name, a.kind, a.score, a.choice, a.backend])).toEqual([
      ['risk', 'score', 4, null, 'local'],
      ['target', 'choice', null, 'Save', 'local'],
      ['done', 'predicate', null, null, 'local'],
    ])
    // Only choice questions carry options; only score questions carry levels.
    expect(brain.requests.at(-1)).toEqual({
      op: 'decide',
      questions: [
        { name: 'risk', kind: 'score', instructions: 'risky?', levels: 5 },
        { name: 'target', kind: 'choice', instructions: 'which?', options: ['Save', 'Cancel'] },
        { name: 'done', kind: 'predicate', instructions: 'done?' },
      ],
    })
    await client.decide([{ name: 'done', kind: 'predicate', instructions: 'done?' }], { decider: 'structured:dsh:model' })
    expect(brain.requests.at(-1)).toEqual({
      op: 'decide',
      questions: [{ name: 'done', kind: 'predicate', instructions: 'done?' }],
      decider: 'structured:dsh:model',
    })

    expect(await client.runTask({ text: 'Find Jev' })).toEqual({ task_id: 9, title: 'Find Jev', state: 'active', notes: [], origin: 'model' })
    expect(brain.requests.at(-1)).toEqual({ op: 'run_task', text: 'Find Jev', mode: null, provider: null, decider: null })
    await client.runTask({ text: 'x', mode: 'dry-run', provider: 'fake:demo', decider: 'local' })
    expect(brain.requests.at(-1)).toEqual({ op: 'run_task', text: 'x', mode: 'dry-run', provider: 'fake:demo', decider: 'local' })

    expect(await client.taskStatus(9)).toEqual({ task_id: 9, title: 'Find Jev', state: 'queued', notes: ['started'], origin: 'user' })
    expect(brain.requests.at(-1)).toEqual({ op: 'task_status', id: 9 })
    await expect(client.taskStatus(99)).rejects.toThrowError(/unknown task: call oceandive_tasks/)
    await expect(client.taskStatus(99)).rejects.toMatchObject({ code: 'OCEANDIVE_REMOTE', remote: 'unknown task' })

    expect(await client.tasks()).toEqual([{ task_id: 1, title: 'Old', state: 'done', notes: [], origin: 'user' }])
    expect(await client.stop()).toEqual({ stopped: true })
    expect(await client.setMode('guide')).toEqual({ mode: 'guide' })
    await expect(client.setMode('drive')).rejects.toThrowError(/runtime\.allowDrive/)
    // The request is sent even when the brain rejects it.
    expect(brain.requests.at(-1)).toEqual({ op: 'set_mode', mode: 'drive' })
  })

  it('maps {offline:true} to an actionable offline error', async () => {
    const brain = await unixBrain(() => ({ offline: true }))
    const client = new OceanDiveClient({ socketPath: brain.socketPath })
    const error = await client.observe().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveOfflineError)
    expect((error as Error).message).toMatch(/no app session is connected/)
    expect((error as Error).message).toMatch(/Freefall app/)
    expect((error as { code: string }).code).toBe('OCEANDIVE_OFFLINE')
  })

  it('reports a missing socket as offline with the path and startup hint', async () => {
    const client = new OceanDiveClient({ socketPath: '/tmp/ffb-does-not-exist/control.sock' })
    const error = await client.tasks().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveOfflineError)
    expect((error as Error).message).toContain('/tmp/ffb-does-not-exist/control.sock')
    expect((error as Error).message).toMatch(/freefall serve/)
  })

  it('maps generic brain errors to OceanDiveRemoteError unchanged', async () => {
    const brain = await unixBrain(() => ({ error: 'mode unavailable on this client' }))
    const client = new OceanDiveClient({ socketPath: brain.socketPath })
    const error = await client.setMode('guide').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveRemoteError)
    expect((error as OceanDiveRemoteError).remote).toBe('mode unavailable on this client')
    expect((error as Error).message).toMatch(/connected Freefall client does not offer that mode/)
  })

  it('adds actionable hints for provider and task errors', async () => {
    const cases: [string, RegExp][] = [
      ['HTTP 401 from api.deepseek.com: Unauthorized', /rejected the credentials/],
      ['HTTP 429 from api.deepseek.com: rate limit exceeded', /rate-limited or quota-limited/],
      ['HTTP 404 from api.example.com: model not found', /model provider or route was not found/],
      ['deepseek error: invalid api key', /rejected the credentials/],
      ['Task exceeded its time limit', /runtime\.maxSeconds/],
      ['connection timed out while reading the response', /model provider timed out/],
    ]
    for (const [remote, pattern] of cases) {
      const brain = await unixBrain(() => ({ error: remote }))
      const client = new OceanDiveClient({ socketPath: brain.socketPath })
      const error = await client.tasks().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(OceanDiveRemoteError)
      expect((error as OceanDiveRemoteError).remote).toBe(remote)
      expect((error as Error).message).toMatch(pattern)
    }
  })

  it('rejects malformed responses and mismatched shapes as protocol errors', async () => {
    const replies: unknown[] = [
      { value: { jpeg: 'AAAA' } }, // missing seq/label/mode
      { value: 42 },
      { nothing: true },
    ]
    const brain = await unixBrain(() => replies.shift())
    const client = new OceanDiveClient({ socketPath: brain.socketPath })
    await expect(client.observe()).rejects.toBeInstanceOf(OceanDiveProtocolError)
    await expect(client.tasks()).rejects.toBeInstanceOf(OceanDiveProtocolError)
    await expect(client.stop()).rejects.toBeInstanceOf(OceanDiveProtocolError)
  })

  it('rejects non-JSON replies as protocol errors', async () => {
    const { createServer } = await import('node:net')
    const dir = await mkdtemp(join('/tmp', 'ffb-'))
    const socketPath = join(dir, 'garbage.sock')
    const sockets = new Set<import('node:net').Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => { sockets.delete(socket) })
      socket.on('error', () => {})
      socket.end('not json\n')
    })
    await new Promise<void>((resolve) => { server.listen(socketPath, () => { resolve() }) })
    cleanup.push(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
        for (const socket of sockets) socket.destroy()
      })
      await rm(dir, { recursive: true, force: true })
    })
    const client = new OceanDiveClient({ socketPath })
    await expect(client.tasks()).rejects.toBeInstanceOf(OceanDiveProtocolError)
  })

  it('times out slow brains and still lets the next call succeed', async () => {
    let n = 0
    const brain = await unixBrain(async (request) => {
      n += 1
      if (request.op === 'tasks' && n === 1) await new Promise((resolve) => setTimeout(resolve, 250))
      return { value: [] }
    })
    const client = new OceanDiveClient({ socketPath: brain.socketPath, timeoutMs: 80 })
    await expect(client.tasks()).rejects.toBeInstanceOf(OceanDiveTimeoutError)
    const quick = new OceanDiveClient({ socketPath: brain.socketPath, timeoutMs: 1000 })
    expect(await quick.tasks()).toEqual([])
  })

  it('honours a pre-aborted and an in-flight abort signal', async () => {
    let release: (() => void) | undefined
    const brain = await unixBrain(async (request) => {
      if (request.op === 'tasks') await new Promise<void>((resolve) => { release = resolve })
      return { value: [] }
    })
    const client = new OceanDiveClient({ socketPath: brain.socketPath, timeoutMs: 5000 })

    const pre = new AbortController()
    pre.abort(new Error('cancelled before start'))
    await expect(client.tasks({ signal: pre.signal })).rejects.toThrow('cancelled before start')
    expect(brain.requests).toHaveLength(0)

    const controller = new AbortController()
    const pending = client.tasks({ signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort(new Error('cancelled in flight'))
    await expect(pending).rejects.toThrow('cancelled in flight')
    release?.()
  })

  it('treats a closed connection with no reply as offline', async () => {
    const { createServer } = await import('node:net')
    const dir = await mkdtemp(join('/tmp', 'ffb-'))
    const socketPath = join(dir, 'close.sock')
    const sockets = new Set<import('node:net').Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => { sockets.delete(socket) })
      socket.on('error', () => {})
      socket.end()
    })
    await new Promise<void>((resolve) => { server.listen(socketPath, () => { resolve() }) })
    cleanup.push(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => { resolve() })
        for (const socket of sockets) socket.destroy()
      })
      await rm(dir, { recursive: true, force: true })
    })
    const client = new OceanDiveClient({ socketPath })
    await expect(client.tasks()).rejects.toBeInstanceOf(OceanDiveOfflineError)
  })

  it('refuses control arguments that would overwrite op', async () => {
    const client = new OceanDiveClient({ socketPath: '/tmp/never-used.sock' })
    await expect(client.call('tasks', { op: 'stop' })).rejects.toThrow(TypeError)
  })
})

describe('OceanDiveClient over the Windows-style endpoint file', () => {
  it('reads {port, token}, sends the token and accepts the reply', async () => {
    const token = 'a'.repeat(64)
    const brain = await startTcpBrain((request) => {
      if (request.op === 'tasks') return { value: [{ task_id: 3, title: 'Win', state: 'active', notes: [], origin: 'model' }] }
      return { error: 'unknown operation' }
    }, token)
    cleanup.push(brain.close)
    const dir = await mkdtemp(join('/tmp', 'ffb-'))
    cleanup.push(async () => { await rm(dir, { recursive: true, force: true }) })
    const endpointFile = join(dir, 'control-8765.json')
    await writeFile(endpointFile, JSON.stringify({ port: brain.port, token }), 'utf8')

    const client = new OceanDiveClient({ platform: 'win32', socketPath: endpointFile })
    expect(await client.tasks()).toEqual([{ task_id: 3, title: 'Win', state: 'active', notes: [], origin: 'model' }])
    expect(brain.requests.at(-1)).toEqual({ op: 'tasks', token })
  })

  it('treats an unauthorized reply as a stale endpoint (offline)', async () => {
    const brain = await startTcpBrain(() => ({ value: [] }), 'b'.repeat(64))
    cleanup.push(brain.close)
    const dir = await mkdtemp(join('/tmp', 'ffb-'))
    cleanup.push(async () => { await rm(dir, { recursive: true, force: true }) })
    const endpointFile = join(dir, 'control-8765.json')
    await writeFile(endpointFile, JSON.stringify({ port: brain.port, token: 'wrong' }), 'utf8')

    const client = new OceanDiveClient({ platform: 'win32', socketPath: endpointFile })
    const error = await client.tasks().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OceanDiveOfflineError)
    expect((error as Error).message).toMatch(/unauthorized/)
    expect((error as Error).message).toMatch(/restart the brain/)
  })

  it('reports missing or malformed endpoint files as offline', async () => {
    const dir = await mkdtemp(join('/tmp', 'ffb-'))
    const missing = join(dir, 'missing.json')
    const malformed = join(dir, 'malformed.json')
    await writeFile(malformed, '{not json', 'utf8')
    cleanup.push(async () => { await rm(dir, { recursive: true, force: true }) })
    for (const [socketPath, pattern] of [[missing, /no control endpoint file/], [malformed, /not valid JSON/]] as const) {
      const client = new OceanDiveClient({ platform: 'win32', socketPath })
      const error = await client.tasks().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(OceanDiveOfflineError)
      expect((error as Error).message).toMatch(pattern)
    }
  })
})
