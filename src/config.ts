/** Configuration schema for the oceanDive plugin. @module oceanDive/config */

import z from '@deepseek-ai/schemastery'
import type Schema from '@deepseek-ai/schemastery'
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

/** Fully defaulted plugin configuration. */
export interface ResolvedOceanDiveConfig {
  port: number
  socketPath?: string
  timeoutMs: number
  skill: boolean
  check: ResolvedOceanDiveCheckConfig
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
  return {
    port,
    ...(socketPath === undefined ? {} : { socketPath }),
    timeoutMs,
    skill,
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
