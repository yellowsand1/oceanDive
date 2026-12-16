/** Tool logic that needs no Cordis context: instant planning and the offline safety pre-check.
 * @module oceanDive/operations
 */

import { isCommand, parseLine, type Command, type ElementInfo } from './core/commands.ts'
import { SafetyGate } from './core/gate.ts'
import { InstantError, match, plan, type Intent } from './core/instant.ts'
import { resolvePlatform, type Platform } from './core/platforms.ts'
import type { CheckPlatform, ResolvedOceanDiveCheckConfig } from './config.ts'
import { OceanDiveError, OceanDiveProtocolError } from './errors.ts'
import { jpegSize } from './jpeg.ts'

/** A matched instant command and the lines that run it. */
export interface InstantResult {
  matched: boolean
  intent: Intent | null
  lines: string[]
  frame: { width: number; height: number; source: 'arguments' | 'brain' } | null
  platform: Platform
}

/** Validated inputs to {@link runInstant}. */
export interface InstantParams {
  text: string
  app?: string | null
  width?: number
  height?: number
  pointer?: readonly [number, number] | null
  platform?: CheckPlatform
  signal?: AbortSignal
}

function instantError(message: string, cause?: unknown): OceanDiveError {
  return new OceanDiveError('OCEANDIVE_INSTANT', message, { cause })
}

/**
 * Match a phrase against Freefall's instant-command grammar and plan its command lines.
 *
 * The frame size comes from explicit width/height when given, else from the
 * brain's newest frame through `getJpeg` (called only when a matched phrase
 * needs a frame). `getJpeg` is null when no brain is available.
 * @param params - phrase, optional app/platform/pointer and frame size.
 * @param getJpeg - returns the base64 JPEG of the brain's newest frame, or null when unavailable.
 * @returns match state, planned lines and the frame that was used.
 */
export async function runInstant(
  params: InstantParams,
  getJpeg: ((signal?: AbortSignal) => Promise<string>) | null,
): Promise<InstantResult> {
  const platform = resolvePlatform(params.platform === undefined || params.platform === 'auto' ? null : params.platform)
  const intent = match(params.text, { app: params.app ?? null, platform })
  if (intent === null) {
    return { matched: false, intent: null, lines: [], frame: null, platform }
  }
  let frame: InstantResult['frame']
  const hasWidth = params.width !== undefined
  const hasHeight = params.height !== undefined
  if (hasWidth && hasHeight) {
    frame = { width: params.width!, height: params.height!, source: 'arguments' }
  } else {
    const noFrame = (cause?: unknown): OceanDiveError => new OceanDiveError(
      'OCEANDIVE_NO_FRAME',
      `oceandive_instant matched ${JSON.stringify(params.text)} but needs the frame size to plan it: `
      + 'pass width and height (oceandive_observe reports them), or connect the Freefall brain so its newest frame supplies them.',
      cause === undefined ? undefined : { cause },
    )
    if (getJpeg === null) throw noFrame()
    let jpeg: string
    try {
      jpeg = await getJpeg(params.signal)
    } catch (error) {
      if (error instanceof OceanDiveError && error.code === 'OCEANDIVE_OFFLINE') throw noFrame(error)
      throw error
    }
    const size = jpegSize(Buffer.from(jpeg, 'base64'))
    if (size === null) throw new OceanDiveProtocolError('Freefall brain returned a frame image with no readable JPEG dimensions')
    frame = { width: size.width, height: size.height, source: 'brain' }
  }
  let lines: string[]
  try {
    lines = plan(intent, frame.width, frame.height, params.pointer ?? null)
  } catch (error) {
    if (error instanceof InstantError) throw instantError(error.message, error)
    throw error
  }
  return { matched: true, intent, lines, frame, platform }
}

/** One line's verdict from the offline pre-check. */
export interface CheckLineResult {
  line: string
  status: 'allow' | 'confirm' | 'deny' | 'skipped'
  reason: string
  risk: number | null
  backend: string
  fast: boolean
}

/** Result of the offline pre-check. */
export interface CheckResult {
  /** Always true: this check runs locally with Freefall's offline heuristic decider. */
  offline: true
  platform: Platform
  results: CheckLineResult[]
  counts: { allow: number; confirm: number; deny: number; skipped: number }
}

/** Validated inputs to {@link runCheck}. */
export interface CheckParams {
  lines: string[]
  context?: string
  under?: string
  targets?: ElementInfo[]
  held?: string[]
  platform?: CheckPlatform
  confirmations?: boolean
  threshold?: number
  levels?: number
  fastPath?: boolean
}

const skipped = (line: string, reason: string): CheckLineResult => ({
  line, status: 'skipped', reason, risk: null, backend: '', fast: false,
})

/**
 * Run command lines through a fresh Freefall safety gate, locally, with the
 * offline heuristic decider (`LocalDecider`). This mirrors what the brain's
 * gate does for the same lines with no decision backend configured: rule
 * checks, the fast path, risk scoring and the "floor" rules for risky targets.
 * @param params - lines and optional gate context.
 * @param defaults - resolved `check` configuration.
 * @returns per-line verdicts plus counts.
 */
export async function runCheck(params: CheckParams, defaults: ResolvedOceanDiveCheckConfig): Promise<CheckResult> {
  const requestedPlatform = params.platform ?? defaults.platform
  const platform = resolvePlatform(requestedPlatform === 'auto' ? null : requestedPlatform)
  const gate = new SafetyGate({
    decider: null,
    threshold: params.threshold ?? defaults.threshold,
    timeoutS: defaults.timeoutMs / 1000,
    mode: 'mutating',
    levels: params.levels ?? defaults.levels,
    live: false,
    confirmations: params.confirmations ?? defaults.confirmations,
    platform,
    fastPath: params.fastPath ?? defaults.fastPath,
  })
  const context = params.context ?? ''
  const under = params.under ?? ''
  const targets = params.targets ?? []
  const held = params.held ?? []
  const results: CheckLineResult[] = []
  const counts = { allow: 0, confirm: 0, deny: 0, skipped: 0 }
  for (const line of params.lines) {
    if (line.includes('\n') || line.includes('\r')) {
      results.push(skipped(line, 'a command line must not contain a newline'))
      counts.skipped += 1
      continue
    }
    const parsed = parseLine(line)
    if (parsed === null) {
      results.push(skipped(line, 'not a Freefall command line'))
      counts.skipped += 1
      continue
    }
    if (!isCommand(parsed)) {
      results.push(skipped(line, parsed.reason))
      counts.skipped += 1
      continue
    }
    const cmd: Command = parsed
    const verdict = await gate.finalize(cmd, await gate.assess(cmd, null, context, under, targets, held))
    results.push({
      line,
      status: verdict.action,
      reason: verdict.reason,
      risk: verdict.risk,
      backend: verdict.backend,
      fast: verdict.fast,
    })
    counts[verdict.action] += 1
  }
  return { offline: true, platform, results, counts }
}
