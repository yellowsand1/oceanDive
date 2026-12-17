import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfirmationBridge, bundledConfirmEndpointPath, type ConfirmationRequest } from '../src/index.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'od-confirm-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sendRaw(socketPath: string, raw: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(raw))
    socket.on('data', (chunk) => { buffer += chunk })
    socket.on('end', () => resolve(buffer))
    socket.on('error', reject)
  })
}

function sendUnix(socketPath: string, payload: unknown): Promise<{ approved?: unknown }> {
  return sendRaw(socketPath, `${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n`).then((line) => JSON.parse(line))
}

function sendTcp(endpointPath: string, payload: Record<string, unknown>): Promise<{ approved?: unknown }> {
  const endpoint = JSON.parse(readFileSync(endpointPath, 'utf8')) as { port: number; token: string }
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: endpoint.port })
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify({ ...payload, token: endpoint.token })}\n`))
    socket.on('data', (chunk) => { buffer += chunk })
    socket.on('end', () => resolve(JSON.parse(buffer)))
    socket.on('error', reject)
  })
}

describe('ConfirmationBridge', () => {
  it('uses platform-specific endpoint names', () => {
    expect(bundledConfirmEndpointPath('/tmp/rt', 'linux')).toBe('/tmp/rt/confirm.sock')
    expect(bundledConfirmEndpointPath('/tmp/rt', 'darwin')).toBe('/tmp/rt/confirm.sock')
    expect(bundledConfirmEndpointPath('C:\\rt', 'win32')).toMatch(/confirm\.json$/)
  })

  it('asks the handler, replaces a stale endpoint and fails closed on bad requests', async () => {
    const dir = tempDir()
    const endpoint = bundledConfirmEndpointPath(dir, 'linux')
    writeFileSync(endpoint, 'stale')
    const seen: ConfirmationRequest[] = []
    const bridge = new ConfirmationBridge({
      endpointPath: endpoint,
      platform: 'linux',
      handler: (request) => {
        seen.push(request)
        return request.line !== 'deny me'
      },
    })
    cleanups.push(() => bridge.stop())
    await bridge.start()
    await bridge.start()
    expect(existsSync(endpoint)).toBe(true)

    await expect(sendUnix(endpoint, { line: 'type "send Bob"', reason: 'risk 0.90', risk: 0.9 }))
      .resolves.toEqual({ approved: true })
    expect(seen[0]).toEqual({ line: 'type "send Bob"', reason: 'risk 0.90', risk: 0.9 })
    await expect(sendUnix(endpoint, { line: 'click 1 2', reason: 'task', source: 'task', task_id: 4 }))
      .resolves.toEqual({ approved: true })
    expect(seen[1]).toEqual({ line: 'click 1 2', reason: 'task', risk: null, source: 'task', taskId: 4 })
    await expect(sendUnix(endpoint, { line: 'click 1 2', reason: 'bad source', source: 'other' }))
      .resolves.toEqual({ approved: false })
    await expect(sendUnix(endpoint, { line: 'click 1 2', reason: 'bad task id', source: 'task', task_id: 0 }))
      .resolves.toEqual({ approved: false })

    await expect(sendUnix(endpoint, { line: 'deny me', reason: 'risky' })).resolves.toEqual({ approved: false })
    await expect(sendUnix(endpoint, { reason: 'missing line' })).resolves.toEqual({ approved: false })
    await expect(sendUnix(endpoint, { line: 'x', reason: 5 })).resolves.toEqual({ approved: false })
    await expect(sendUnix(endpoint, 'not json')).resolves.toEqual({ approved: false })
    await expect(sendUnix(endpoint, [])).resolves.toEqual({ approved: false })

    await bridge.stop()
    expect(existsSync(endpoint)).toBe(false)
  })

  it('fails closed when the handler throws', async () => {
    const dir = tempDir()
    const endpoint = bundledConfirmEndpointPath(dir, 'linux')
    const bridge = new ConfirmationBridge({
      endpointPath: endpoint,
      platform: 'linux',
      handler: () => { throw new Error('approval unavailable') },
    })
    cleanups.push(() => bridge.stop())
    await bridge.start()
    await expect(sendUnix(endpoint, { line: 'click 1 2', reason: 'risk' })).resolves.toEqual({ approved: false })
  })

  it('requires the loopback token on win32', async () => {
    const dir = tempDir()
    const endpoint = bundledConfirmEndpointPath(dir, 'win32')
    const bridge = new ConfirmationBridge({
      endpointPath: endpoint,
      platform: 'win32',
      handler: (request) => request.line === 'click 1 2',
    })
    cleanups.push(() => bridge.stop())
    await bridge.start()
    const raw = JSON.parse(readFileSync(endpoint, 'utf8')) as { port: number; token: string }
    expect(Number.isInteger(raw.port) && raw.token.length >= 32).toBe(true)

    await expect(sendTcp(endpoint, { line: 'click 1 2', reason: 'ok', risk: 0.1 })).resolves.toEqual({ approved: true })
    await expect(sendTcp(endpoint, { line: 'click 1 2', reason: 'ok' })).resolves.toEqual({ approved: true })

    const unauthorized = await new Promise<{ approved?: unknown }>((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port: raw.port })
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('connect', () => socket.write(`${JSON.stringify({ token: 'wrong', line: 'click 1 2' })}\n`))
      socket.on('data', (chunk) => { buffer += chunk })
      socket.on('end', () => resolve(JSON.parse(buffer)))
      socket.on('error', reject)
    })
    expect(unauthorized).toEqual({ approved: false })

    await bridge.stop()
    expect(existsSync(endpoint)).toBe(false)
  })
})
