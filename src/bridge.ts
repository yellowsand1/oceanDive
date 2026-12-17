/** Client for the Freefall brain's owner-only local control channel.
 *
 * This is the same channel `freefall mcp` uses (`Bridge` in freefall's
 * `mcp/__init__.py`): one NDJSON request/response per connection. POSIX
 * connects to the unix socket `~/.freefall/control-<port>.sock`; Windows reads
 * `~/.freefall/control-<port>.json` for `{port, token}` and connects to the
 * brain's loopback control port with that token.
 *
 * @module oceanDive/bridge
 */

import { readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import {
  OceanDiveError, OceanDiveOfflineError, OceanDiveProtocolError, OceanDiveRemoteError, OceanDiveTimeoutError,
} from './errors.ts'
import {
  DEFAULT_PORT, controlEndpointFile, controlSocketPath, parseActResult, parseAnswers, parseObservation, parseTask,
  parseTasks, type DecisionAnswer, type DecisionQuestion, type OceanDiveMode, type OceanDiveTask, type RawObservation,
} from './protocol.ts'

/** Upper bound on one control response line held in memory (a frame is a few MB of base64). */
const MAX_RESPONSE_BYTES = 64 << 20

/** Timeout for establishing the local connection, matching freefall's Windows bridge. */
const CONNECT_TIMEOUT_MS = 5_000

type Endpoint =
  | { kind: 'unix'; path: string; where: string }
  | { kind: 'tcp'; path: string; port: number; token: string; where: string }

/** Options for constructing a {@link OceanDiveClient}. */
export interface OceanDiveClientOptions {
  /** Brain WebSocket/control port; defaults to 8765. */
  port?: number
  /** Override the control socket path (POSIX) or endpoint JSON file (Windows). */
  socketPath?: string
  /** Total time to wait for one control response, in milliseconds. */
  timeoutMs?: number
  /** Home directory override for tests; defaults to `os.homedir()`. */
  home?: string
  /** Platform override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform
}

/** Per-call options for {@link OceanDiveClient.call} and its typed wrappers. */
export interface CallOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

/** Per-call options for {@link OceanDiveClient.decide}. */
export interface DecideOptions extends CallOptions {
  /** Decision backend override (Freefall spec, e.g. `local` or `structured:dsh:<model>`; bundled runtime only). */
  decider?: string
}

/** Arguments accepted by the brain's `run_task` operation. */
export interface RunTaskArgs {
  text: string
  mode?: OceanDiveMode | null
  provider?: string | null
  decider?: string | null
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined && signal.reason !== null) return signal.reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** Actionable hints for model/provider and task errors reported by Freefall. */
function providerHint(remote: string): string | undefined {
  if (/HTTP 401|HTTP 403|unauthorized|invalid api key|authentication/i.test(remote)) {
    return 'the model provider rejected the credentials; check the API key or dsh provider configuration (for example DEEPSEEK_API_KEY, or dshLlmProvider for dsh:<model>)'
  }
  if (/HTTP 429|rate.?limit|quota|too many requests/i.test(remote)) {
    return 'the model provider rate-limited or quota-limited this request; wait and retry, or choose another provider/model with runtime.provider or runtime.decider'
  }
  if (/HTTP 404/.test(remote)) {
    return 'the model provider or route was not found; check the model name and runtime.provider/runtime.decider (or dshLlmProvider for dsh:<model>)'
  }
  if (/exceeded its time limit/i.test(remote)) {
    return 'the task hit Freefall\'s time limit; raise runtime.maxSeconds or give the planner a smaller task'
  }
  if (/\btimed out\b|\btimeout\b/i.test(remote)) {
    return 'the model provider timed out; check network/provider availability and retry, or raise the provider timeout'
  }
  return undefined
}

function remoteError(remote: string): OceanDiveRemoteError {
  switch (remote) {
    case 'unknown task':
      return new OceanDiveRemoteError(remote, `${remote}: call oceandive_tasks to list the task ids the brain knows`)
    case 'drive requires explicit app consent':
      return new OceanDiveRemoteError(remote, `${remote}: grant Drive with runtime.allowDrive: true in the oceanDive config (bundled runtime) or choose Drive in the Freefall app (external brain); otherwise use dry-run or guide`)
    case 'mode unavailable on this client':
      return new OceanDiveRemoteError(remote, `${remote}: the connected Freefall client does not offer that mode (the bundled runtime offers dry-run, drive and guide; background needs the Freefall app client or an external brain)`)
    default: {
      if (remote.startsWith('No key for ')) {
        return new OceanDiveRemoteError(
          remote,
          `${remote}: configure a planner/decider model for Freefall (for example runtime.provider: "deepseek:deepseek-flash" with DEEPSEEK_API_KEY, or runtime.provider: "dsh:<model>" with runtime.dshLlmProvider) or use a local/fake backend`,
        )
      }
      const hint = providerHint(remote)
      return hint === undefined ? new OceanDiveRemoteError(remote) : new OceanDiveRemoteError(remote, `${remote}: ${hint}`)
    }
  }
}

/**
 * Read one newline-terminated response line from a fresh connection and send
 * one request line. The brain closes the connection after writing the reply.
 */
function exchange(endpoint: Endpoint, payload: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    let settled = false
    let socket: Socket | undefined
    let timer: NodeJS.Timeout | undefined
    let connectTimer: NodeJS.Timeout | undefined
    let buffer = ''

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      if (connectTimer !== undefined) clearTimeout(connectTimer)
      signal?.removeEventListener('abort', onAbort)
      socket?.removeAllListeners()
      socket?.destroy()
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const succeed = (line: string): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(line)
    }
    function onAbort(): void {
      fail(abortReason(signal!))
    }

    timer = setTimeout(() => {
      fail(new OceanDiveTimeoutError(`Freefall brain did not answer at ${endpoint.where} within ${timeoutMs} ms`))
    }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      socket = endpoint.kind === 'unix'
        ? createConnection({ path: endpoint.path })
        : createConnection({ host: '127.0.0.1', port: endpoint.port })
    } catch (error) {
      fail(error)
      return
    }

    connectTimer = setTimeout(() => {
      fail(new OceanDiveOfflineError(`Timed out connecting to the Freefall brain at ${endpoint.where}`, { cause: new Error('connect timeout') }))
    }, Math.min(CONNECT_TIMEOUT_MS, timeoutMs))
    connectTimer.unref?.()

    socket.setEncoding('utf8')
    socket.on('connect', () => {
      if (connectTimer !== undefined) clearTimeout(connectTimer)
      socket?.write(payload, 'utf8')
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline >= 0) {
        succeed(buffer.slice(0, newline))
        return
      }
      if (buffer.length > MAX_RESPONSE_BYTES) {
        fail(new OceanDiveProtocolError(`Freefall brain response from ${endpoint.where} exceeds ${MAX_RESPONSE_BYTES} bytes`))
      }
    })
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      const code = error.code
      if ((code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK' || code === 'EPIPE') && buffer === '') {
        fail(new OceanDiveOfflineError(offlineMessage(endpoint, code), { cause: error }))
        return
      }
      fail(new OceanDiveError('OCEANDIVE_OFFLINE', `Freefall control connection to ${endpoint.where} failed: ${error.message}`, { cause: error }))
    })
    socket.on('close', () => {
      if (settled) return
      if (buffer.length > 0) {
        // A final line without a trailing newline is still one complete JSON reply.
        succeed(buffer)
        return
      }
      fail(new OceanDiveOfflineError(`Freefall brain at ${endpoint.where} closed the control connection without answering`))
    })
  })
}

function offlineMessage(endpoint: Endpoint, code: string | undefined): string {
  if (endpoint.kind === 'unix') {
    return `Freefall brain is not reachable at ${endpoint.path} (${code ?? 'connection failed'}). `
      + 'Start it with `freefall serve` (or launch the Freefall app, which starts its own brain) and make sure config.port matches the brain\'s port.'
  }
  return `Freefall brain is not reachable at 127.0.0.1:${endpoint.port} (${code ?? 'connection failed'}). `
    + 'Start it with `freefall serve` (or launch the Freefall app, which starts its own brain) and make sure config.port matches the brain\'s port.'
}

/**
 * Typed client for one Freefall brain. Stateless per call: each operation opens
 * a fresh control connection, like freefall's own MCP bridge.
 */
export class OceanDiveClient {
  readonly port: number
  readonly socketPath: string | undefined
  readonly timeoutMs: number
  readonly home: string
  readonly platform: NodeJS.Platform

  constructor(options: OceanDiveClientOptions = {}) {
    this.port = options.port ?? DEFAULT_PORT
    this.socketPath = options.socketPath
    this.timeoutMs = options.timeoutMs ?? 120_000
    this.home = options.home ?? homedir()
    this.platform = options.platform ?? process.platform
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new RangeError(`Freefall port must be an integer in 1..65535, got ${String(this.port)}`)
    }
  }

  /** Resolve the control endpoint for this brain, reading the Windows endpoint file when needed. */
  private async resolveEndpoint(): Promise<Endpoint> {
    if (this.platform !== 'win32') {
      const path = this.socketPath ?? controlSocketPath(this.port, this.home)
      return { kind: 'unix', path, where: path }
    }
    const path = this.socketPath ?? controlEndpointFile(this.port, this.home)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw new OceanDiveOfflineError(
        `Freefall brain is not reachable: no control endpoint file at ${path} (${code ?? 'read failed'}). `
        + 'Start it with `freefall serve` (or launch the Freefall app, which starts its own brain).',
        { cause: error },
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new OceanDiveOfflineError(`Freefall control endpoint file ${path} is not valid JSON; restart the brain.`, { cause: error })
    }
    const record = parsed as Record<string, unknown> | null
    const port = record !== null && typeof record === 'object' ? Number(record.port) : NaN
    const token = record !== null && typeof record === 'object' ? record.token : undefined
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string') {
      throw new OceanDiveOfflineError(`Freefall control endpoint file ${path} is stale or malformed; restart the brain.`)
    }
    const where = `127.0.0.1:${port} (endpoint ${path})`
    return { kind: 'tcp', path, port, token, where }
  }

  /**
   * Send one control operation and return its `value`.
   * @param op - operation name (`observe`, `act`, `decide`, `run_task`, `task_status`, `tasks`, `stop`, `set_mode`).
   * @param args - operation arguments.
   * @param options - optional cancellation and per-call timeout.
   */
  async call(op: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<unknown> {
    if (options.signal?.aborted) throw abortReason(options.signal)
    if (Object.hasOwn(args, 'op')) throw new TypeError('Freefall control arguments must not include "op"')
    const endpoint = await this.resolveEndpoint()
    const request: Record<string, unknown> = { ...args, op }
    if (endpoint.kind === 'tcp') request.token = endpoint.token
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const line = await exchange(endpoint, JSON.stringify(request) + '\n', timeoutMs, options.signal)
    let response: unknown
    try {
      response = JSON.parse(line)
    } catch (error) {
      throw new OceanDiveProtocolError(`Freefall brain at ${endpoint.where} sent a control response that is not JSON`, { cause: error })
    }
    if (typeof response !== 'object' || response === null || Array.isArray(response)) {
      throw new OceanDiveProtocolError(`Freefall brain at ${endpoint.where} sent a control response that is not an object`)
    }
    const reply = response as Record<string, unknown>
    if (reply.offline === true) {
      throw new OceanDiveOfflineError(
        `Freefall brain is running at ${endpoint.where}, but no app session is connected to it. `
        + 'Open the Freefall app and connect it to the brain (the app starts its own brain unless "Start the brain automatically" is off).',
      )
    }
    if (typeof reply.error === 'string') {
      if (endpoint.kind === 'tcp' && reply.error === 'unauthorized') {
        throw new OceanDiveOfflineError(
          `Freefall control endpoint file ${endpoint.path} was rejected by the brain (unauthorized). `
          + 'It belongs to an older run; restart the brain so it writes a fresh endpoint file.',
        )
      }
      throw remoteError(reply.error)
    }
    if (!('value' in reply)) {
      throw new OceanDiveProtocolError(`Freefall brain at ${endpoint.where} sent a control response with no value, error or offline flag`)
    }
    return reply.value
  }

  /** Latest screen frame (base64 JPEG) with label, mode and tasks. */
  async observe(options: CallOptions = {}): Promise<RawObservation> {
    return parseObservation(await this.call('observe', {}, options))
  }

  /** Run validated command lines in order through the brain's safety gate and current mode. */
  async act(lines: readonly string[], options: CallOptions = {}): Promise<string[]> {
    return parseActResult(await this.call('act', { lines: [...lines] }, options))
  }

  /** Ask the brain's decision backend typed questions about the current frame. */
  async decide(questions: readonly DecisionQuestion[], options: DecideOptions = {}): Promise<DecisionAnswer[]> {
    return parseAnswers(await this.call('decide', {
      questions: questions.map(normalizeQuestion),
      ...(options.decider === undefined ? {} : { decider: options.decider }),
    }, options))
  }

  /** Start a task in the given (or current) mode; resolves to the new task description. */
  async runTask(args: RunTaskArgs, options: CallOptions = {}): Promise<OceanDiveTask> {
    return parseTask(await this.call('run_task', {
      text: args.text,
      mode: args.mode ?? null,
      provider: args.provider ?? null,
      decider: args.decider ?? null,
    }, options))
  }

  /** Look up one task by numeric id. */
  async taskStatus(id: number, options: CallOptions = {}): Promise<OceanDiveTask> {
    return parseTask(await this.call('task_status', { id }, options))
  }

  /** List the brain's tasks (active, queued, done and stopped). */
  async tasks(options: CallOptions = {}): Promise<OceanDiveTask[]> {
    return parseTasks(await this.call('tasks', {}, options))
  }

  /** Stop the current task and cancel pending commands. */
  async stop(options: CallOptions = {}): Promise<{ stopped: true }> {
    const value = await this.call('stop', {}, options)
    if (typeof value !== 'object' || value === null || typeof (value as { stopped?: unknown }).stopped !== 'boolean') {
      throw new OceanDiveProtocolError('Freefall brain returned an invalid stop result')
    }
    return { stopped: true }
  }

  /** Switch the brain's input mode while idle. */
  async setMode(mode: OceanDiveMode, options: CallOptions = {}): Promise<{ mode: string }> {
    const value = await this.call('set_mode', { mode }, options)
    if (typeof value !== 'object' || value === null || typeof (value as { mode?: unknown }).mode !== 'string') {
      throw new OceanDiveProtocolError('Freefall brain returned an invalid set_mode result')
    }
    return { mode: (value as { mode: string }).mode }
  }
}

/** Keep only the documented Question fields (options for choice, levels for score) so the brain never sees extras. */
function normalizeQuestion(q: DecisionQuestion): Record<string, unknown> {
  const out: Record<string, unknown> = { name: q.name, kind: q.kind, instructions: q.instructions }
  if (q.kind === 'choice' && q.options !== undefined && q.options !== null) out.options = [...q.options]
  if (q.kind === 'score' && q.levels !== undefined && q.levels !== null) out.levels = q.levels
  return out
}
