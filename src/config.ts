/** Configuration schema for the oceanDive plugin. @module oceanDive/config */

import z from '@deepseek-ai/schemastery'
import type Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_PORT } from './protocol.ts'

/** Platform choices for `oceandive_check` and `oceandive_instant`: `auto` follows the host OS, as the brain does. */
export const CHECK_PLATFORMS = ['auto', 'macos', 'windows', 'linux'] as const
export type CheckPlatform = (typeof CHECK_PLATFORMS)[number]

/** Defaults for the offline `oceandive_check` safety pre-check (mirrors Freefall's `SafetyGate` defaults). */
export interface OceanDiveCheckConfig {
  /** Ask before sending, deleting, paying or entering credentials. Defaults to true. */
  confirmations?: boolean
  /** Risk score (0..1) at or above which an action asks. Defaults to 0.6. */
  threshold?: number
  /** Number of risk levels the checker answers on (2..10). Defaults to 5. */
  levels?: number
  /** The client OS whose keyboard and shell rules apply. Defaults to `auto`. */
  platform?: CheckPlatform
  /** Let ordinary named text-field actions skip the risk check. Defaults to true. */
  fastPath?: boolean
  /** Decider budget in milliseconds; the offline checker answers immediately. Defaults to 2500. */
  timeoutMs?: number
}

/** Capture backends selectable for the bundled runtime (Freefall's `make_backend` preferences). */
export const CAPTURE_BACKENDS = ['auto', 'sck', 'mss'] as const
export type CaptureBackendChoice = (typeof CAPTURE_BACKENDS)[number]

/** Safety-gate risk-check modes exposed from Freefall (`mutating` checks risky actions; `off` skips the decider). */
export const RISK_CHECK_MODES = ['mutating', 'off'] as const
export type RiskCheckMode = (typeof RISK_CHECK_MODES)[number]

/** Where the online tools get their Freefall runtime: vendored and started with the plugin, or an external brain. */
export const RUNTIME_BACKENDS = ['bundled', 'external'] as const
export type RuntimeBackend = (typeof RUNTIME_BACKENDS)[number]

/** Configuration of the vendored Freefall runtime and its local supervisor. */
export interface OceanDiveRuntimeConfig {
  /** `bundled` starts the vendored Freefall runtime; `external` talks to an existing Freefall brain. Defaults to `bundled` (or `external` when `socketPath` is set). */
  backend?: RuntimeBackend
  /** Python 3.11+ interpreter used to create the managed virtual environment (or the prepared interpreter when `bootstrap` is false). Defaults to `python3`. */
  python?: string
  /** Directory for the managed venv, runtime log and control endpoint. Defaults to `$DSH_HOME/oceandive/runtime` or `~/.cache/oceanDive/runtime`. */
  dir?: string
  /** Create/update the managed venv from the vendored pinned requirements on first start. Defaults to true. */
  bootstrap?: boolean
  /** Allow Freefall's `drive` mode (real pointer and keyboard input). Defaults to false. */
  allowDrive?: boolean
  /** Ask-before-acting policy: true routes confirm-required lines through dsh approval (fail-closed without an approval channel); false applies Freefall's confirmations-off rules. Defaults to true. */
  confirmations?: boolean
  /** Optional planner provider override for `run_task`, e.g. `openrouter:google/gemini-3.1-flash-lite` or `dsh:<model>`. */
  provider?: string
  /** Optional decision backend override for `decide` and the safety gate, e.g. `local` or `openai:gpt-6-luna`. */
  decider?: string
  /** Registered dsh `ctx.llm` provider route for Freefall's `dsh:<model>` provider (planner or `structured:` decider). Bundled runtime only. */
  dshLlmProvider?: string
  /** Bundle capture: 0 = display under the cursor, or a 1-based CGDirectDisplayID; defaults to 0. Bundled runtime only. */
  display?: number
  /** Bundle identifiers excluded from screen capture. Bundled runtime only. */
  excludeBundleIds?: string[]
  /** Capture frame rate (0.1..30 frames per second); defaults to Freefall's 4. Bundled runtime only. */
  fps?: number
  /** Longest edge in pixels of a captured frame (320..4096); defaults to Freefall's 1280. Bundled runtime only. */
  maxEdge?: number
  /** JPEG quality of captured frames (1..100); defaults to Freefall's 70. Bundled runtime only. */
  jpegQuality?: number
  /** Capture backend preference (auto, sck, mss); defaults to auto. Bundled runtime only. */
  captureBackend?: CaptureBackendChoice
  /** Maximum planner turns per task (0 = Freefall's mode default, up to 100). Bundled runtime only. */
  maxTurns?: number
  /** Maximum seconds one planner task or batch may run (1..3600). Bundled runtime only. */
  maxSeconds?: number
  /** Maximum output tokens per planner turn (64..8192). Bundled runtime only. */
  maxTokens?: number
  /** Frames sent to the planner per turn (1..8). Bundled runtime only. */
  framesPerTurn?: number
  /** Risk score at or above which the safety gate asks (0..1). Bundled runtime only. */
  riskThreshold?: number
  /** Decider timeout for one safety-gate check in milliseconds (100..60000). Bundled runtime only. */
  riskTimeoutMs?: number
  /** Safety-gate risk-check mode: `mutating` (default) or `off` (skips the risk decider; deny rules still apply). Bundled runtime only. */
  riskCheck?: RiskCheckMode
  /** Safety-gate fast path for ordinary named text fields (default true). Bundled runtime only. */
  riskFastPath?: boolean
  /** Number of frames kept in Freefall's frame ring (1..64; default 8). Bundled runtime only. */
  ringSize?: number
  /** Capture change threshold: mean absolute pixel difference (0..255) that keeps a new frame (default 1.5). Bundled runtime only. */
  changeThreshold?: number
  /** Capture heartbeat in seconds: keep a frame at least this often even when unchanged (0.1..60; default 2). Bundled runtime only. */
  heartbeatS?: number
  /** Write Freefall session telemetry JSONL (timings/events, includes typed text) under runtime.dir/runs. Bundled runtime only. */
  logSessions?: boolean
}

/** User-facing configuration of the oceanDive plugin. */
export interface OceanDiveConfig {
  /** Port of the Freefall brain's WebSocket and control channel. Defaults to 8765. */
  port?: number
  /** Override the control socket path (POSIX) or endpoint JSON file (Windows). */
  socketPath?: string
  /** Time to wait for one brain control response, in milliseconds. Defaults to 120000. */
  timeoutMs?: number
  /** Register the model-facing `oceandive` runtime Skill. Defaults to true. */
  skill?: boolean
  /** Defaults for `oceandive_check`, overridable per call. */
  check?: OceanDiveCheckConfig
  /** Vendored Freefall runtime configuration (online tools). */
  runtime?: OceanDiveRuntimeConfig
}

/** Fully defaulted check configuration. */
export interface ResolvedOceanDiveCheckConfig {
  confirmations: boolean
  threshold: number
  levels: number
  platform: CheckPlatform
  fastPath: boolean
  timeoutMs: number
}

/** Fully defaulted runtime configuration. */
export interface ResolvedOceanDiveRuntimeConfig {
  backend: RuntimeBackend
  python: string
  dir: string
  bootstrap: boolean
  allowDrive: boolean
  confirmations: boolean
  provider?: string
  decider?: string
  dshLlmProvider?: string
  display?: number
  excludeBundleIds: string[]
  fps?: number
  maxEdge?: number
  jpegQuality?: number
  captureBackend?: CaptureBackendChoice
  maxTurns?: number
  maxSeconds?: number
  maxTokens?: number
  framesPerTurn?: number
  riskThreshold?: number
  riskTimeoutMs?: number
  riskCheck?: RiskCheckMode
  riskFastPath?: boolean
  ringSize?: number
  changeThreshold?: number
  heartbeatS?: number
  logSessions?: boolean
}

/** Fully defaulted plugin configuration. */
export interface ResolvedOceanDiveConfig {
  port: number
  socketPath?: string
  timeoutMs: number
  skill: boolean
  check: ResolvedOceanDiveCheckConfig
  runtime: ResolvedOceanDiveRuntimeConfig
}

export const DEFAULT_CHECK_CONFIG: ResolvedOceanDiveCheckConfig = {
  confirmations: true,
  threshold: 0.6,
  levels: 5,
  platform: 'auto',
  fastPath: true,
  timeoutMs: 2500,
}

export const DEFAULT_TIMEOUT_MS = 120_000

/** Default managed directory for the vendored runtime (venv, log, control endpoint). */
export function defaultRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  const dshHome = env.DSH_HOME?.trim()
  return dshHome ? join(dshHome, 'oceandive', 'runtime') : join(homedir(), '.cache', 'oceanDive', 'runtime')
}

/** Schemastery config used by Cordis for validation and defaults. */
export const Config: Schema<OceanDiveConfig> = z.object({
  port: z.number().step(1).min(1).max(65535).default(DEFAULT_PORT)
    .description('Port of the Freefall brain (WebSocket ws://127.0.0.1:<port>/v1/session and its control channel).'),
  socketPath: z.string()
    .description('Override the control endpoint: a unix socket path on POSIX, or the brain endpoint JSON file on Windows.'),
  timeoutMs: z.number().step(1).min(100).max(600_000).default(DEFAULT_TIMEOUT_MS)
    .description('Milliseconds to wait for one control response from the Freefall brain.'),
  skill: z.boolean().default(true)
    .description('Register the model-facing oceandive runtime Skill.'),
  runtime: z.object({
    backend: z.union([...RUNTIME_BACKENDS]).default('bundled')
      .description('bundled starts the vendored Freefall runtime; external uses an existing Freefall brain (socketPath forces external).'),
    python: z.string().default('python3')
      .description('Python 3.11+ interpreter used for the managed runtime virtual environment.'),
    dir: z.string().default(defaultRuntimeDir())
      .description('Directory for the managed runtime venv, log and control endpoint.'),
    bootstrap: z.boolean().default(true)
      .description('Create/update the managed venv from the vendored pinned requirements on first start.'),
    allowDrive: z.boolean().default(false)
      .description('Allow drive mode (real pointer and keyboard input).'),
    confirmations: z.boolean().default(true)
      .description('true asks dsh approval for confirm-required lines (denying when no approval channel is active); false applies Freefall confirmations-off rules.'),
    provider: z.string().description('Optional planner provider override for run_task; dsh:<model> routes through dsh ctx.llm.'),
    decider: z.string().description('Optional decision backend override for decide and the safety gate.'),
    dshLlmProvider: z.string()
      .description('Registered dsh ctx.llm provider route for Freefall dsh:<model> specs (planner or structured: decider; bundled runtime only).'),
    display: z.number().step(1).min(0).max(64)
      .description('Capture display: 0 = under the cursor, or a 1-based display index. Bundled runtime only.'),
    excludeBundleIds: z.array(z.string())
      .description('Bundle identifiers excluded from screen capture. Bundled runtime only.'),
    fps: z.number().min(0.1).max(30)
      .description('Capture frame rate. Bundled runtime only.'),
    maxEdge: z.number().step(1).min(320).max(4096)
      .description('Longest edge of a captured frame in pixels. Bundled runtime only.'),
    jpegQuality: z.number().step(1).min(1).max(100)
      .description('JPEG quality of captured frames. Bundled runtime only.'),
    captureBackend: z.union([...CAPTURE_BACKENDS])
      .description('Capture backend preference: auto, sck (macOS ScreenCaptureKit) or mss. Bundled runtime only.'),
    maxTurns: z.number().step(1).min(0).max(100)
      .description('Maximum planner turns per task (0 uses Freefall mode defaults). Bundled runtime only.'),
    maxSeconds: z.number().min(1).max(3600)
      .description('Maximum seconds one planner task or batch may run. Bundled runtime only.'),
    maxTokens: z.number().step(1).min(64).max(8192)
      .description('Maximum output tokens per planner turn. Bundled runtime only.'),
    framesPerTurn: z.number().step(1).min(1).max(8)
      .description('Frames sent to the planner per turn. Bundled runtime only.'),
    riskThreshold: z.number().min(0).max(1)
      .description('Risk score at or above which the safety gate asks for confirmation. Bundled runtime only.'),
    riskTimeoutMs: z.number().step(1).min(100).max(60000)
      .description('Decider timeout for one safety-gate check in milliseconds. Bundled runtime only.'),
    riskCheck: z.union([...RISK_CHECK_MODES])
      .description('Safety-gate risk-check mode: mutating (default) or off (skips the risk decider; deny rules still apply). Bundled runtime only.'),
    riskFastPath: z.boolean()
      .description('Let ordinary named text-field actions skip the risk decider call (default true). Bundled runtime only.'),
    ringSize: z.number().step(1).min(1).max(64)
      .description('Number of frames kept in Freefall frame ring (default 8). Bundled runtime only.'),
    changeThreshold: z.number().min(0).max(255)
      .description('Mean absolute pixel difference (0..255) that keeps a new frame (default 1.5). Bundled runtime only.'),
    heartbeatS: z.number().min(0.1).max(60)
      .description('Keep a frame at least this often even when unchanged, in seconds (default 2). Bundled runtime only.'),
    logSessions: z.boolean()
      .description('Write Freefall session telemetry JSONL under runtime.dir/runs (includes typed text). Bundled runtime only.'),
  }).description('Vendored Freefall runtime (online tools).'),
  check: z.object({
    confirmations: z.boolean().default(DEFAULT_CHECK_CONFIG.confirmations)
      .description('Ask before sending, deleting, paying or entering credentials.'),
    threshold: z.number().min(0).max(1).default(DEFAULT_CHECK_CONFIG.threshold)
      .description('Risk score at or above which an action asks for confirmation.'),
    levels: z.number().step(1).min(2).max(10).default(DEFAULT_CHECK_CONFIG.levels)
      .description('Number of risk levels (2-10).'),
    platform: z.union([...CHECK_PLATFORMS]).default(DEFAULT_CHECK_CONFIG.platform)
      .description('Client OS whose keyboard and shell rules apply; auto follows the host.'),
    fastPath: z.boolean().default(DEFAULT_CHECK_CONFIG.fastPath)
      .description('Allow ordinary named text-field actions to skip the risk check.'),
    timeoutMs: z.number().step(1).min(50).max(60_000).default(DEFAULT_CHECK_CONFIG.timeoutMs)
      .description('Decider budget for one check, in milliseconds.'),
  }).description('Defaults for the offline oceandive_check safety pre-check.'),
})

function integerInRange(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`oceanDive config "${name}" must be an integer in ${min}..${max}, got ${String(value)}`)
  }
  return value
}

function finiteInRange(value: number, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`oceanDive config "${name}" must be a number in ${min}..${max}, got ${String(value)}`)
  }
  return value
}

/**
 * Fill defaults and validate a raw config. Cordis already validates through
 * {@link Config}; this also protects direct construction and tests.
 * @param config - raw user configuration.
 * @returns the fully defaulted configuration.
 */
export function resolveConfig(config: OceanDiveConfig = {}): ResolvedOceanDiveConfig {
  const port = integerInRange(config.port ?? DEFAULT_PORT, 1, 65535, 'port')
  const timeoutMs = integerInRange(config.timeoutMs ?? DEFAULT_TIMEOUT_MS, 100, 600_000, 'timeoutMs')
  const socketPath = config.socketPath
  if (socketPath !== undefined && (typeof socketPath !== 'string' || socketPath.trim() === '')) {
    throw new RangeError('oceanDive config "socketPath" must be a non-empty string when set')
  }
  const skill = config.skill ?? true
  if (typeof skill !== 'boolean') throw new RangeError('oceanDive config "skill" must be a boolean')
  const rawCheck = config.check ?? {}
  const platform = rawCheck.platform ?? DEFAULT_CHECK_CONFIG.platform
  if (!(CHECK_PLATFORMS as readonly string[]).includes(platform)) {
    throw new RangeError(`oceanDive config "check.platform" must be one of ${CHECK_PLATFORMS.join(', ')}, got ${JSON.stringify(platform)}`)
  }
  const confirmations = rawCheck.confirmations ?? DEFAULT_CHECK_CONFIG.confirmations
  if (typeof confirmations !== 'boolean') throw new RangeError('oceanDive config "check.confirmations" must be a boolean')
  const fastPath = rawCheck.fastPath ?? DEFAULT_CHECK_CONFIG.fastPath
  if (typeof fastPath !== 'boolean') throw new RangeError('oceanDive config "check.fastPath" must be a boolean')
  const rawRuntime = config.runtime ?? {}
  if (typeof rawRuntime !== 'object' || rawRuntime === null) {
    throw new RangeError('oceanDive config "runtime" must be an object')
  }
  const requestedBackend = rawRuntime.backend ?? 'bundled'
  if (!(RUNTIME_BACKENDS as readonly string[]).includes(requestedBackend)) {
    throw new RangeError(`oceanDive config "runtime.backend" must be one of ${RUNTIME_BACKENDS.join(', ')}, got ${JSON.stringify(requestedBackend)}`)
  }
  const runtimeBackend: RuntimeBackend = socketPath !== undefined ? 'external' : requestedBackend
  const runtimePython = rawRuntime.python ?? 'python3'
  if (typeof runtimePython !== 'string' || runtimePython.trim() === '') {
    throw new RangeError('oceanDive config "runtime.python" must be a non-empty string')
  }
  const runtimeDir = rawRuntime.dir ?? defaultRuntimeDir()
  if (typeof runtimeDir !== 'string' || runtimeDir.trim() === '') {
    throw new RangeError('oceanDive config "runtime.dir" must be a non-empty string')
  }
  const runtimeBootstrap = rawRuntime.bootstrap ?? true
  if (typeof runtimeBootstrap !== 'boolean') throw new RangeError('oceanDive config "runtime.bootstrap" must be a boolean')
  const runtimeAllowDrive = rawRuntime.allowDrive ?? false
  if (typeof runtimeAllowDrive !== 'boolean') throw new RangeError('oceanDive config "runtime.allowDrive" must be a boolean')
  const runtimeConfirmations = rawRuntime.confirmations ?? true
  if (typeof runtimeConfirmations !== 'boolean') throw new RangeError('oceanDive config "runtime.confirmations" must be a boolean')
  for (const key of ['provider', 'decider'] as const) {
    const value = rawRuntime[key]
    if (value !== undefined && (typeof value !== 'string' || value.trim() === '')) {
      throw new RangeError(`oceanDive config "runtime.${key}" must be a non-empty string when set`)
    }
  }
  const runtimeDshLlmProvider = rawRuntime.dshLlmProvider
  if (runtimeDshLlmProvider !== undefined && (typeof runtimeDshLlmProvider !== 'string' || runtimeDshLlmProvider.trim() === '')) {
    throw new RangeError('oceanDive config "runtime.dshLlmProvider" must be a non-empty string when set')
  }
  if (typeof rawRuntime.provider === 'string') {
    const provider = rawRuntime.provider.trim()
    const usesDsh = provider.startsWith('dsh:')
    if (usesDsh && provider === 'dsh:') {
      throw new RangeError('oceanDive config "runtime.provider" must name a model after "dsh:", e.g. "dsh:deepseek-flash"')
    }
    if (usesDsh && runtimeDshLlmProvider === undefined) {
      throw new RangeError('oceanDive config "runtime.provider" with the dsh: vendor requires "runtime.dshLlmProvider"')
    }
  }
  if (typeof rawRuntime.decider === 'string') {
    const decider = rawRuntime.decider.trim()
    if (decider.startsWith('structured:dsh:')) {
      if (decider === 'structured:dsh:') {
        throw new RangeError('oceanDive config "runtime.decider" must name a model after "structured:dsh:", e.g. "structured:dsh:deepseek-flash"')
      }
      if (runtimeDshLlmProvider === undefined) {
        throw new RangeError('oceanDive config "runtime.decider" with structured:dsh requires "runtime.dshLlmProvider"')
      }
    }
  }
  const runtimeCaptureBackend = rawRuntime.captureBackend
  if (runtimeCaptureBackend !== undefined && !(CAPTURE_BACKENDS as readonly string[]).includes(runtimeCaptureBackend)) {
    throw new RangeError(`oceanDive config "runtime.captureBackend" must be one of ${CAPTURE_BACKENDS.join(', ')}`)
  }
  const runtimeMaxTurns = rawRuntime.maxTurns === undefined
    ? undefined
    : integerInRange(rawRuntime.maxTurns, 0, 100, 'runtime.maxTurns')
  const runtimeMaxSeconds = rawRuntime.maxSeconds === undefined
    ? undefined
    : finiteInRange(rawRuntime.maxSeconds, 1, 3600, 'runtime.maxSeconds')
  const runtimeMaxTokens = rawRuntime.maxTokens === undefined
    ? undefined
    : integerInRange(rawRuntime.maxTokens, 64, 8192, 'runtime.maxTokens')
  const runtimeFramesPerTurn = rawRuntime.framesPerTurn === undefined
    ? undefined
    : integerInRange(rawRuntime.framesPerTurn, 1, 8, 'runtime.framesPerTurn')
  const runtimeRiskThreshold = rawRuntime.riskThreshold === undefined
    ? undefined
    : finiteInRange(rawRuntime.riskThreshold, 0, 1, 'runtime.riskThreshold')
  const runtimeRiskTimeoutMs = rawRuntime.riskTimeoutMs === undefined
    ? undefined
    : integerInRange(rawRuntime.riskTimeoutMs, 100, 60_000, 'runtime.riskTimeoutMs')
  const runtimeRiskCheck = rawRuntime.riskCheck
  if (runtimeRiskCheck !== undefined && !(RISK_CHECK_MODES as readonly string[]).includes(runtimeRiskCheck)) {
    throw new RangeError(`oceanDive config "runtime.riskCheck" must be one of ${RISK_CHECK_MODES.join(', ')}`)
  }
  const runtimeRiskFastPath = rawRuntime.riskFastPath
  if (runtimeRiskFastPath !== undefined && typeof runtimeRiskFastPath !== 'boolean') {
    throw new RangeError('oceanDive config "runtime.riskFastPath" must be a boolean')
  }
  const runtimeRingSize = rawRuntime.ringSize === undefined
    ? undefined
    : integerInRange(rawRuntime.ringSize, 1, 64, 'runtime.ringSize')
  const runtimeChangeThreshold = rawRuntime.changeThreshold === undefined
    ? undefined
    : finiteInRange(rawRuntime.changeThreshold, 0, 255, 'runtime.changeThreshold')
  const runtimeHeartbeatS = rawRuntime.heartbeatS === undefined
    ? undefined
    : finiteInRange(rawRuntime.heartbeatS, 0.1, 60, 'runtime.heartbeatS')
  const runtimeLogSessions = rawRuntime.logSessions
  if (runtimeLogSessions !== undefined && typeof runtimeLogSessions !== 'boolean') {
    throw new RangeError('oceanDive config "runtime.logSessions" must be a boolean')
  }
  const runtimeDisplay = rawRuntime.display === undefined
    ? undefined
    : integerInRange(rawRuntime.display, 0, 64, 'runtime.display')
  const runtimeFps = rawRuntime.fps === undefined ? undefined : finiteInRange(rawRuntime.fps, 0.1, 30, 'runtime.fps')
  const runtimeMaxEdge = rawRuntime.maxEdge === undefined
    ? undefined
    : integerInRange(rawRuntime.maxEdge, 320, 4096, 'runtime.maxEdge')
  const runtimeJpegQuality = rawRuntime.jpegQuality === undefined
    ? undefined
    : integerInRange(rawRuntime.jpegQuality, 1, 100, 'runtime.jpegQuality')
  const runtimeExcludeBundleIds = rawRuntime.excludeBundleIds ?? []
  if (!Array.isArray(runtimeExcludeBundleIds)
    || !runtimeExcludeBundleIds.every((item) => typeof item === 'string' && item.trim() !== '')) {
    throw new RangeError('oceanDive config "runtime.excludeBundleIds" must be an array of non-empty strings')
  }
  return {
    port,
    ...(socketPath === undefined ? {} : { socketPath }),
    timeoutMs,
    skill,
    runtime: {
      backend: runtimeBackend,
      python: runtimePython,
      dir: runtimeDir,
      bootstrap: runtimeBootstrap,
      allowDrive: runtimeAllowDrive,
      confirmations: runtimeConfirmations,
      ...(rawRuntime.provider === undefined ? {} : { provider: rawRuntime.provider.trim() }),
      ...(rawRuntime.decider === undefined ? {} : { decider: rawRuntime.decider.trim() }),
      ...(runtimeDshLlmProvider === undefined ? {} : { dshLlmProvider: runtimeDshLlmProvider }),
      ...(runtimeDisplay === undefined ? {} : { display: runtimeDisplay }),
      excludeBundleIds: [...runtimeExcludeBundleIds],
      ...(runtimeFps === undefined ? {} : { fps: runtimeFps }),
      ...(runtimeMaxEdge === undefined ? {} : { maxEdge: runtimeMaxEdge }),
      ...(runtimeJpegQuality === undefined ? {} : { jpegQuality: runtimeJpegQuality }),
      ...(runtimeCaptureBackend === undefined ? {} : { captureBackend: runtimeCaptureBackend }),
      ...(runtimeMaxTurns === undefined ? {} : { maxTurns: runtimeMaxTurns }),
      ...(runtimeMaxSeconds === undefined ? {} : { maxSeconds: runtimeMaxSeconds }),
      ...(runtimeMaxTokens === undefined ? {} : { maxTokens: runtimeMaxTokens }),
      ...(runtimeFramesPerTurn === undefined ? {} : { framesPerTurn: runtimeFramesPerTurn }),
      ...(runtimeRiskThreshold === undefined ? {} : { riskThreshold: runtimeRiskThreshold }),
      ...(runtimeRiskTimeoutMs === undefined ? {} : { riskTimeoutMs: runtimeRiskTimeoutMs }),
      ...(runtimeRiskCheck === undefined ? {} : { riskCheck: runtimeRiskCheck }),
      ...(runtimeRiskFastPath === undefined ? {} : { riskFastPath: runtimeRiskFastPath }),
      ...(runtimeRingSize === undefined ? {} : { ringSize: runtimeRingSize }),
      ...(runtimeChangeThreshold === undefined ? {} : { changeThreshold: runtimeChangeThreshold }),
      ...(runtimeHeartbeatS === undefined ? {} : { heartbeatS: runtimeHeartbeatS }),
      ...(runtimeLogSessions === undefined ? {} : { logSessions: runtimeLogSessions }),
    },
    check: {
      confirmations,
      threshold: finiteInRange(rawCheck.threshold ?? DEFAULT_CHECK_CONFIG.threshold, 0, 1, 'check.threshold'),
      levels: integerInRange(rawCheck.levels ?? DEFAULT_CHECK_CONFIG.levels, 2, 10, 'check.levels'),
      platform,
      fastPath,
      timeoutMs: integerInRange(rawCheck.timeoutMs ?? DEFAULT_CHECK_CONFIG.timeoutMs, 50, 60_000, 'check.timeoutMs'),
    },
  }
}
