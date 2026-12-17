/** Local bridge that turns Freefall gate confirmations into dsh approvals. @module oceanDive/confirm */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname, join } from 'node:path'

/** Largest confirmation request accepted from the runtime. */
const MAX_REQUEST_BYTES = 64 * 1024
/** Close idle bridge connections after this long. */
const CONNECTION_TIMEOUT_MS = 90_000

/** The active dsh tool execution bits needed to request user approval. */
export interface ToolApprovalContext {
  readonly agent?: unknown
  readonly callId?: unknown
  readonly name?: string
  readonly signal?: AbortSignal
}

/** One confirmation the Freefall gate wants before running a command line. */
export interface ConfirmationRequest {
  /** The exact Freefall command line. */
  line: string
  /** The gate's reason (risk, rule, target, ...). */
  reason: string
  /** Risk score when the gate produced one. */
  risk: number | null
  /** `act` for a direct command batch; `task` for a background planning task; omitted by older shims. */
  source?: 'act' | 'task'
  /** Background task id when the shim knows it. */
  taskId?: number
}

/** Options for {@link ConfirmationBridge}. */
export interface ConfirmationBridgeOptions {
  /** Unix socket path (POSIX) or endpoint JSON path (Windows) for the runtime. */
  endpointPath: string
  /** Decide one confirmation; throwing or returning anything but true denies. */
  handler: (request: ConfirmationRequest) => Promise<boolean> | boolean
  /** Platform override for tests; defaults to process.platform. */
  platform?: NodeJS.Platform
}

function sameToken(presented: string, expected: string): boolean {
  const a = Buffer.from(presented)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Endpoint path the confirmation bridge uses inside the runtime directory. */
export function bundledConfirmEndpointPath(dir: string, platform: NodeJS.Platform = process.platform): string {
  return join(dir, platform === 'win32' ? 'confirm.json' : 'confirm.sock')
}

/**
 * Local confirmation bridge for the bundled runtime. The Python runtime
 * connects here when Freefall's safety gate wants confirmation; the handler
 * asks the dsh user (through the approval service) and returns allow/deny.
 * With no handler grant, no approval channel, an error or a timeout the gate
 * receives a denial and the line is not run.
 */
export class ConfirmationBridge {
  readonly endpointPath: string
  readonly platform: NodeJS.Platform
  private readonly handler: ConfirmationBridgeOptions['handler']
  private server?: Server
  private starting?: Promise<void>
  private token?: string

  constructor(options: ConfirmationBridgeOptions) {
    this.endpointPath = options.endpointPath
    this.handler = options.handler
    this.platform = options.platform ?? process.platform
  }

  /** Start listening on the bridge endpoint (idempotent). */
  async start(): Promise<void> {
    if (this.server !== undefined) return
    if (this.starting !== undefined) return this.starting
    this.starting = this.listen().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async listen(): Promise<void> {
    mkdirSync(dirname(this.endpointPath), { recursive: true, mode: 0o700 })
    try { unlinkSync(this.endpointPath) } catch { /* no stale endpoint */ }
    const server = createServer((socket) => { this.onConnection(socket) })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { reject(error) }
      server.once('error', onError)
      if (this.platform === 'win32') {
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', onError)
          const address = server.address()
          if (address === null || typeof address === 'string') {
            reject(new Error('confirmation bridge did not get a loopback port'))
            return
          }
          this.token = randomBytes(32).toString('hex')
          try {
            writeFileSync(this.endpointPath, JSON.stringify({ port: address.port, token: this.token }), { mode: 0o600 })
          } catch (error) {
            reject(error)
            return
          }
          resolve()
        })
      } else {
        server.listen(this.endpointPath, () => {
          server.removeListener('error', onError)
          resolve()
        })
      }
    })
    this.server = server
  }

  private onConnection(socket: Socket): void {
    let buffer = ''
    let settled = false
    const finish = (approved: boolean): void => {
      if (settled) return
      settled = true
      try { socket.end(`${JSON.stringify({ approved })}\n`) } catch { socket.destroy() }
    }
    socket.setEncoding('utf8')
    socket.setTimeout(CONNECTION_TIMEOUT_MS, () => { finish(false); socket.destroy() })
    socket.on('error', () => { settled = true })
    socket.on('close', () => { settled = true })
    socket.on('data', (chunk: string) => {
      if (settled) return
      buffer += chunk
      if (buffer.length > MAX_REQUEST_BYTES) {
        finish(false)
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      let raw: unknown
      try { raw = JSON.parse(buffer.slice(0, newline)) } catch { finish(false); return }
      void this.decide(raw).then(finish, () => { finish(false) })
    })
  }

  private async decide(raw: unknown): Promise<boolean> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
    const record = raw as Record<string, unknown>
    if (this.platform === 'win32' || this.token !== undefined) {
      const presented = record.token
      if (this.token === undefined || typeof presented !== 'string' || !sameToken(presented, this.token)) return false
    }
    const line = record.line
    const reason = record.reason
    if (typeof line !== 'string' || line.trim() === '' || line.length > 4096) return false
    if (reason !== undefined && typeof reason !== 'string') return false
    const risk = typeof record.risk === 'number' && Number.isFinite(record.risk) ? record.risk : null
    const rawSource = record.source
    if (rawSource !== undefined && rawSource !== 'act' && rawSource !== 'task') return false
    const rawTaskId = record.task_id
    if (rawTaskId !== undefined && (typeof rawTaskId !== 'number' || !Number.isInteger(rawTaskId) || rawTaskId < 1)) {
      return false
    }
    try {
      return (await this.handler({
        line,
        reason: typeof reason === 'string' ? reason.slice(0, 2000) : '',
        risk,
        ...(rawSource === undefined ? {} : { source: rawSource }),
        ...(rawTaskId === undefined ? {} : { taskId: rawTaskId }),
      })) === true
    } catch {
      return false
    }
  }

  /** Stop listening and remove the endpoint (idempotent). */
  async stop(): Promise<void> {
    if (this.starting !== undefined) await this.starting.catch(() => {})
    const server = this.server
    this.server = undefined
    this.token = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        const closeAll = (server as Server & { closeAllConnections?: () => void }).closeAllConnections
        server.close(() => { resolve() })
        if (typeof closeAll === 'function') closeAll.call(server)
      })
    }
    try { if (existsSync(this.endpointPath)) unlinkSync(this.endpointPath) } catch { /* best effort */ }
  }
}
