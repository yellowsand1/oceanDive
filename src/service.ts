/** Cordis service that mounts the Freefall tools and runtime Skill. @module oceanDive/service */

import { Service, type Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-tools'
import { OceanDiveClient, type CallOptions } from './bridge.ts'
import { Config as ConfigSchema, resolveConfig, type OceanDiveConfig, type ResolvedOceanDiveConfig } from './config.ts'
import {
  ConfirmationBridge, bundledConfirmEndpointPath, type ConfirmationRequest, type ToolApprovalContext,
} from './confirm.ts'
import { OceanDiveProtocolError, OceanDiveRemoteError, OceanDiveRuntimeError } from './errors.ts'
import { readRunHistory, type HistoryFilter, type HistoryResult } from './history.ts'
import { join } from 'node:path'
import { jpegSize } from './jpeg.ts'
import { LlmProxy } from './llm-proxy.ts'
import { runCheck, runInstant, type CheckParams, type CheckResult, type InstantParams, type InstantResult } from './operations.ts'
import { BundledRuntime } from './runtime.ts'
import type { DecisionAnswer, DecisionQuestion, OceanDiveMode, OceanDiveTask } from './protocol.ts'
import { OCEANDIVE_SKILL } from './skill.ts'
import { createOceanDiveTools, type OceanDiveToolsHost, type ObservationValue } from './tools.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    oceandive: OceanDiveService
  }
}

/** Options for {@link OceanDiveService.observe}. */
export interface ObserveOptions {
  /** Attach the JPEG frame image through the dsh attachment service. Defaults to true. */
  includeImage?: boolean
  signal?: AbortSignal
}

function callOptions(signal?: AbortSignal): CallOptions {
  return signal === undefined ? {} : { signal }
}

function isTerminalTaskState(state: string): boolean {
  return state !== 'active' && state !== 'queued'
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const reason = signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      reject(reason)
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      const reason = signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      reject(reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Freefall as a dsh capability: one service (\`ctx.oceandive\`) that owns the
 * brain control client, the twelve \`oceandive_*\` model tools and the \`oceandive\`
 * runtime Skill. By default the online tools use the vendored Freefall Python
 * runtime that this service starts itself; `runtime.backend: 'external'` (or a
 * `socketPath`) talks to an external Freefall brain instead.
 */
export class OceanDiveService extends Service implements OceanDiveToolsHost {
  static inject = ['tools', 'skills']
  static Config = ConfigSchema

  readonly config: ResolvedOceanDiveConfig
  readonly client: OceanDiveClient
  private readonly runtime?: BundledRuntime
  private readonly confirmBridge?: ConfirmationBridge
  private readonly llmProxy?: LlmProxy
  private readonly approvalContexts = new Set<ToolApprovalContext>()
  private backgroundApproval?: { context: ToolApprovalContext; taskId?: number }

  constructor(ctx: Context, config: OceanDiveConfig = {}) {
    super(ctx, 'oceandive')
    this.config = resolveConfig(config)
    if (this.config.runtime.backend === 'bundled') {
      const runtimeConfig = this.config.runtime
      const confirmEndpoint = bundledConfirmEndpointPath(runtimeConfig.dir)
      this.confirmBridge = new ConfirmationBridge({
        endpointPath: confirmEndpoint,
        handler: (request) => this.requestConfirmation(request),
      })
      if (runtimeConfig.dshLlmProvider !== undefined) {
        this.llmProxy = new LlmProxy({
          provider: runtimeConfig.dshLlmProvider,
          getLlm: () => this.ctx.get('llm'),
          getAttachments: () => this.ctx.get('attachments'),
        })
      }
      this.runtime = new BundledRuntime({
        dir: runtimeConfig.dir,
        python: runtimeConfig.python,
        bootstrap: runtimeConfig.bootstrap,
        allowDrive: runtimeConfig.allowDrive,
        confirmations: runtimeConfig.confirmations,
        ...(runtimeConfig.provider === undefined ? {} : { provider: runtimeConfig.provider }),
        ...(runtimeConfig.decider === undefined ? {} : { decider: runtimeConfig.decider }),
        ...(runtimeConfig.display === undefined ? {} : { display: runtimeConfig.display }),
        ...(runtimeConfig.excludeBundleIds.length === 0 ? {} : { excludeBundleIds: runtimeConfig.excludeBundleIds }),
        ...(runtimeConfig.fps === undefined ? {} : { fps: runtimeConfig.fps }),
        ...(runtimeConfig.maxEdge === undefined ? {} : { maxEdge: runtimeConfig.maxEdge }),
        ...(runtimeConfig.jpegQuality === undefined ? {} : { jpegQuality: runtimeConfig.jpegQuality }),
        ...(runtimeConfig.captureBackend === undefined ? {} : { captureBackend: runtimeConfig.captureBackend }),
        ...(runtimeConfig.maxTurns === undefined ? {} : { maxTurns: runtimeConfig.maxTurns }),
        ...(runtimeConfig.maxSeconds === undefined ? {} : { maxSeconds: runtimeConfig.maxSeconds }),
        ...(runtimeConfig.maxTokens === undefined ? {} : { maxTokens: runtimeConfig.maxTokens }),
        ...(runtimeConfig.framesPerTurn === undefined ? {} : { framesPerTurn: runtimeConfig.framesPerTurn }),
        ...(runtimeConfig.riskThreshold === undefined ? {} : { riskThreshold: runtimeConfig.riskThreshold }),
        ...(runtimeConfig.riskTimeoutMs === undefined ? {} : { riskTimeoutMs: runtimeConfig.riskTimeoutMs }),
        ...(runtimeConfig.riskCheck === undefined ? {} : { riskCheck: runtimeConfig.riskCheck }),
        ...(runtimeConfig.riskFastPath === undefined ? {} : { riskFastPath: runtimeConfig.riskFastPath }),
        ...(runtimeConfig.ringSize === undefined ? {} : { ringSize: runtimeConfig.ringSize }),
        ...(runtimeConfig.changeThreshold === undefined ? {} : { changeThreshold: runtimeConfig.changeThreshold }),
        ...(runtimeConfig.heartbeatS === undefined ? {} : { heartbeatS: runtimeConfig.heartbeatS }),
        ...(runtimeConfig.logSessions === undefined ? {} : { logSessions: runtimeConfig.logSessions }),
        env: { OCEANDIVE_RUNTIME_CONFIRM_ENDPOINT: confirmEndpoint },
      })
      this.client = new OceanDiveClient({ socketPath: this.runtime.endpointPath, timeoutMs: this.config.timeoutMs })
      ctx.effect(() => {
        // Start with the plugin; bootstrap/startup failures surface on the first online tool call.
        void this.startBundledRuntime().catch(() => {})
        return () => { void this.stopBundledRuntime() }
      }, 'oceanDive: bundled runtime')
    } else {
      this.client = new OceanDiveClient({
        port: this.config.port,
        ...(this.config.socketPath === undefined ? {} : { socketPath: this.config.socketPath }),
        timeoutMs: this.config.timeoutMs,
      })
    }
    for (const tool of createOceanDiveTools(this)) {
      ctx.effect(() => ctx.tools.register(tool), `oceanDive: tool ${tool.name}`)
    }
    if (this.config.skill) {
      ctx.effect(() => ctx.skills.register(OCEANDIVE_SKILL), 'oceanDive: skill oceandive')
    }
  }

  private async startBundledRuntime(): Promise<void> {
    if (this.confirmBridge !== undefined) await this.confirmBridge.start()
    if (this.llmProxy !== undefined) {
      await this.llmProxy.start()
      const url = this.llmProxy.baseUrl
      const token = this.llmProxy.token
      if (url === undefined || token === undefined) throw new Error('dsh LLM bridge did not start')
      this.runtime?.setEnv({ OCEANDIVE_LLM_PROXY_URL: url, OCEANDIVE_LLM_PROXY_TOKEN: token })
    }
    if (this.runtime !== undefined) await this.runtime.ensureStarted()
  }

  private async stopBundledRuntime(): Promise<void> {
    try {
      await this.runtime?.stop()
    } finally {
      try {
        await this.llmProxy?.stop()
      } finally {
        await this.confirmBridge?.stop()
      }
    }
  }

  /** Ask the dsh user (through ctx.approval) about a Freefall gate confirmation. */
  private async requestConfirmation(request: ConfirmationRequest): Promise<boolean> {
    const approval = this.ctx.get('approval') as
      | { request?: (input: Record<string, unknown>) => Promise<string> }
      | undefined
    if (approval === undefined || typeof approval.request !== 'function') return false
    // The bundled shim labels confirmations from a direct act call ("act")
    // or from a background planning task ("task", with its task id). Older
    // shims/tests omit the label; fall back to the single active call or the
    // retained background task, failing closed when ambiguous.
    let exec: ToolApprovalContext | undefined
    if (request.source === 'task') {
      const pending = this.backgroundApproval
      if (pending === undefined) return false
      if (request.taskId !== undefined && pending.taskId !== undefined && request.taskId !== pending.taskId) return false
      exec = pending.context
    } else if (request.source === 'act') {
      if (this.approvalContexts.size !== 1) return false
      exec = this.approvalContexts.values().next().value as ToolApprovalContext
    } else {
      if (this.approvalContexts.size > 1) return false
      exec = this.approvalContexts.size === 1
        ? this.approvalContexts.values().next().value as ToolApprovalContext
        : this.backgroundApproval?.context
    }
    if (exec === undefined || exec.agent === undefined) return false
    const reason = `Freefall asks confirmation: ${request.line}${request.reason ? ` (${request.reason})` : ''}`
    try {
      const outcome = await approval.request({
        agent: exec.agent,
        toolName: exec.name ?? 'oceandive',
        ...(exec.callId === undefined ? {} : { callId: exec.callId }),
        reason,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
      return outcome === 'allowed-once'
    } catch {
      return false
    }
  }

  /** Keep the active tool execution available while a gated call is running. */
  private async withApprovalContext<T>(exec: ToolApprovalContext | undefined, task: () => Promise<T>): Promise<T> {
    if (exec === undefined) return task()
    this.approvalContexts.add(exec)
    try {
      return await task()
    } finally {
      this.approvalContexts.delete(exec)
    }
  }

  private clearBackgroundApproval(): void {
    this.backgroundApproval = undefined
  }

  private clearBackgroundApprovalIfTerminal(tasks: readonly OceanDiveTask[]): void {
    const pending = this.backgroundApproval
    if (pending?.taskId === undefined) return
    const task = tasks.find((candidate) => candidate.task_id === pending.taskId)
    if (task === undefined || isTerminalTaskState(task.state)) this.clearBackgroundApproval()
  }

  private clearBackgroundApprovalForTask(task: OceanDiveTask): void {
    if (this.backgroundApproval?.taskId === task.task_id && isTerminalTaskState(task.state)) {
      this.clearBackgroundApproval()
    }
  }

  /** Make sure the bundled runtime is ready, then return the control client. */
  private async onlineClient(): Promise<OceanDiveClient> {
    if (this.runtime !== undefined) {
      try {
        await this.startBundledRuntime()
      } catch (error) {
        if (error instanceof OceanDiveRuntimeError) throw error
        throw new OceanDiveRuntimeError(error instanceof Error ? error.message : String(error), { cause: error })
      }
    }
    return this.client
  }

  /**
   * Read the newest frame from the brain. The JPEG is saved as a dsh image
   * attachment when the attachment service is available and `includeImage` is
   * not false; the returned width/height are always the frame's pixel size.
   */
  async observe(options: ObserveOptions = {}): Promise<ObservationValue> {
    const includeImage = options.includeImage ?? true
    const client = await this.onlineClient()
    const raw = await client.observe(callOptions(options.signal))
    const bytes = Buffer.from(raw.jpeg, 'base64')
    const size = jpegSize(bytes)
    if (size === null) {
      throw new OceanDiveProtocolError('Freefall brain returned a frame image with no readable JPEG dimensions')
    }
    let image: ImageAttachmentRef | null = null
    let imageNote: string | null = null
    if (!includeImage) {
      imageNote = 'image not attached because include_image was false'
    } else {
      const attachments = this.ctx.get('attachments')
      if (attachments === undefined) {
        imageNote = 'the attachments service is unavailable, so the frame image was not attached'
      } else {
        try {
          image = await attachments.saveImage({
            data: new Uint8Array(bytes),
            mediaType: 'image/jpeg',
            name: `oceandive-frame-${raw.seq}.jpg`,
          })
        } catch (error) {
          imageNote = `saving the frame image failed: ${error instanceof Error ? error.message : String(error)}`
        }
      }
    }
    this.clearBackgroundApprovalIfTerminal(raw.tasks)
    return {
      seq: raw.seq,
      label: raw.label,
      mode: raw.mode,
      width: size.width,
      height: size.height,
      tasks: raw.tasks,
      image,
      imageNote,
    }
  }

  /** Run validated command lines in order through the brain's safety gate and current mode. */
  async act(lines: string[], signal?: AbortSignal, approval?: ToolApprovalContext): Promise<string[]> {
    return this.withApprovalContext(approval, async () => (await this.onlineClient()).act(lines, callOptions(signal)))
  }

  /** Match and plan an instant command; uses explicit frame size or the brain's newest frame. */
  async instant(params: InstantParams): Promise<InstantResult> {
    return runInstant(params, async (signal) => (await (await this.onlineClient()).observe(callOptions(signal))).jpeg)
  }

  /** Offline safety pre-check with the local heuristic decider. */
  async check(params: CheckParams): Promise<CheckResult> {
    return runCheck(params, this.config.check)
  }

  /** Ask the brain's decision backend typed questions about the current frame. */
  async decide(questions: DecisionQuestion[], signal?: AbortSignal, decider?: string): Promise<DecisionAnswer[]> {
    const client = await this.onlineClient()
    if (decider !== undefined && this.runtime === undefined) {
      throw new OceanDiveRemoteError(
        'decider override requires the bundled runtime',
        'decider overrides are available with runtime.backend: bundled; the external brain uses its own configured decider',
      )
    }
    return client.decide(questions, {
      ...callOptions(signal),
      ...(decider === undefined ? {} : { decider }),
    })
  }

  /** Start a task in the given (or the app's current) mode. */
  async runTask(
    args: { text: string; mode?: OceanDiveMode | null; provider?: string | null; decider?: string | null },
    signal?: AbortSignal,
    approval?: ToolApprovalContext,
  ): Promise<OceanDiveTask> {
    const previousBackground = this.backgroundApproval
    if (approval === undefined) {
      this.backgroundApproval = undefined
    } else {
      // Keep the captured agent for confirmations the background planner asks
      // after this tool call returns, but never keep the per-call signal: the
      // new approval request must not inherit a finished tool execution.
      const { signal: _signal, ...context } = approval
      this.backgroundApproval = { context }
    }
    try {
      const task = await this.withApprovalContext(
        approval,
        async () => (await this.onlineClient()).runTask(args, callOptions(signal)),
      )
      if (approval !== undefined) this.backgroundApproval = { context: { ...approval, signal: undefined }, taskId: task.task_id }
      return task
    } catch (error) {
      this.backgroundApproval = previousBackground
      throw error
    }
  }

  /** Look up one task by numeric id, optionally waiting for it to finish. */
  async taskStatus(id: number, signal?: AbortSignal, waitMs = 0): Promise<OceanDiveTask> {
    const client = await this.onlineClient()
    const task = await client.taskStatus(id, callOptions(signal))
    this.clearBackgroundApprovalForTask(task)
    if (isTerminalTaskState(task.state) || waitMs <= 0) return task
    const deadline = Date.now() + Math.min(waitMs, 30_000)
    let latest = task
    while (!isTerminalTaskState(latest.state) && Date.now() < deadline) {
      await delay(Math.min(250, Math.max(1, deadline - Date.now())), signal)
      latest = await client.taskStatus(id, callOptions(signal))
    }
    this.clearBackgroundApprovalForTask(latest)
    return latest
  }

  /** List the brain's tasks. */
  async tasks(signal?: AbortSignal): Promise<OceanDiveTask[]> {
    const tasks = await (await this.onlineClient()).tasks(callOptions(signal))
    this.clearBackgroundApprovalIfTerminal(tasks)
    return tasks
  }

  /** Read recent Freefall session telemetry from the bundled runtime's local runs/ log. */
  async history(limit = 50, filter: HistoryFilter = {}): Promise<HistoryResult> {
    if (this.runtime === undefined) {
      throw new OceanDiveRemoteError(
        'history requires the bundled runtime',
        'session history is read from the bundled runtime directory; external brains keep their own Freefall runs/ logs',
      )
    }
    return readRunHistory(join(this.runtime.dir, 'runs'), limit, filter)
  }

  /** Hand one short mouse step to Freefall's pointer lane as a \`point "..."\` command line. */
  async point(instruction: string, signal?: AbortSignal, approval?: ToolApprovalContext): Promise<string[]> {
    const quoted = instruction.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    return this.act([`point "${quoted}"`], signal, approval)
  }

  /** Stop the current task and cancel pending commands. */
  async stop(signal?: AbortSignal): Promise<{ stopped: true }> {
    this.clearBackgroundApproval()
    return (await this.onlineClient()).stop(callOptions(signal))
  }

  /** Switch the brain's input mode while idle. */
  async setMode(mode: OceanDiveMode, signal?: AbortSignal): Promise<{ mode: string }> {
    return (await this.onlineClient()).setMode(mode, callOptions(signal))
  }
}
