/** Shapes exchanged with the Freefall brain over its local control channel.
 *
 * Freefall's `freefall mcp` bridge and this plugin speak the same NDJSON
 * request/response protocol: one JSON object per connection line,
 * `{op, ...args}` → `{value}` | `{error}` | `{offline: true}`. The types and
 * parsers here pin the parts of that protocol the plugin relies on, so a
 * version skew fails with a clear message instead of passing garbage on.
 *
 * @module oceanDive/protocol
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { OceanDiveProtocolError } from './errors.ts'

/** WebSocket/control port the Freefall brain listens on by default (`ws://127.0.0.1:8765/v1/session`). */
export const DEFAULT_PORT = 8765

/** Directory under the user's home that holds the brain's local control endpoints. */
export const CONTROL_DIR = '.freefall'

/** Input modes the Freefall app can grant. Guide never acts; Drive needs explicit app consent. */
export const OCEANDIVE_MODES = ['dry-run', 'background', 'drive', 'guide'] as const
export type OceanDiveMode = (typeof OCEANDIVE_MODES)[number]

/** Decision question kinds accepted by the brain's `decide` operation. */
export const QUESTION_KINDS = ['predicate', 'choice', 'score'] as const
export type QuestionKind = (typeof QUESTION_KINDS)[number]

/** A typed question for `oceandive_decide`; mirrors Freefall's `decide.base.Question`. */
export interface DecisionQuestion {
  name: string
  kind: QuestionKind
  instructions: string
  options?: string[] | null
  levels?: number | null
}

/** An answer returned by the brain's decision backend; mirrors `decide.base.Answer`. */
export interface DecisionAnswer {
  name: string
  kind: string
  probability: number | null
  choice: string | null
  probabilities: Record<string, number> | null
  score: number | null
  latency_ms: number
  backend: string
  confidence: number | null
}

/** One task in the brain's task list; mirrors what `Session.describe()` publishes. */
export interface OceanDiveTask {
  task_id: number
  title: string
  state: string
  notes: string[]
  origin: 'user' | 'model'
}

/** What `observe` returns from the brain, before the JPEG is decoded. */
export interface RawObservation {
  /** Base64-encoded JPEG of the newest screen frame. */
  jpeg: string
  seq: number
  label: string
  mode: string
  tasks: OceanDiveTask[]
}

/**
 * POSIX control socket path for a brain on `port`: `~/.freefall/control-<port>.sock`.
 * @param port - the brain's WebSocket port.
 * @param home - home directory override (tests).
 */
export function controlSocketPath(port: number, home: string = homedir()): string {
  return join(home, CONTROL_DIR, `control-${port}.sock`)
}

/**
 * Windows control endpoint file for a brain on `port`: `~/.freefall/control-<port>.json`,
 * holding `{port, token}` for the brain's loopback control port.
 * @param port - the brain's WebSocket port.
 * @param home - home directory override (tests).
 */
export function controlEndpointFile(port: number, home: string = homedir()): string {
  return join(home, CONTROL_DIR, `control-${port}.json`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new OceanDiveProtocolError(`Freefall brain returned ${what} that is not an object`)
  return value
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new OceanDiveProtocolError(`Freefall brain returned a ${field} that is not a string`)
  }
  return value
}

function numberField(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new OceanDiveProtocolError(`Freefall brain returned a ${field} that is not a finite number`)
  }
  return value
}

function nullableNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new OceanDiveProtocolError(`Freefall brain returned a ${field} that is not a number or null`)
  }
  return value
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') {
    throw new OceanDiveProtocolError(`Freefall brain returned a ${field} that is not a string or null`)
  }
  return value
}

/** Validate one task description returned by `tasks`, `task_status` or `run_task`. */
export function parseTask(value: unknown): OceanDiveTask {
  const raw = record(value, 'a task')
  const taskId = numberField(raw.task_id, 'task_id')
  if (!Number.isInteger(taskId)) throw new OceanDiveProtocolError('Freefall brain returned a task_id that is not an integer')
  const notes = raw.notes === undefined ? [] : raw.notes
  if (!Array.isArray(notes) || notes.some((note) => typeof note !== 'string')) {
    throw new OceanDiveProtocolError('Freefall brain returned task notes that are not a list of strings')
  }
  const origin = raw.origin === undefined ? 'model' : raw.origin
  if (origin !== 'user' && origin !== 'model') {
    throw new OceanDiveProtocolError(`Freefall brain returned an unknown task origin ${JSON.stringify(origin)}`)
  }
  return {
    task_id: taskId,
    title: stringField(raw.title, 'task title'),
    state: stringField(raw.state, 'task state'),
    notes: [...(notes as string[])],
    origin,
  }
}

/** Validate the task list returned by the `tasks` operation. */
export function parseTasks(value: unknown): OceanDiveTask[] {
  if (!Array.isArray(value)) throw new OceanDiveProtocolError('Freefall brain returned a task list that is not an array')
  return value.map(parseTask)
}

/** Validate one decision answer returned by the `decide` operation. */
export function parseAnswer(value: unknown): DecisionAnswer {
  const raw = record(value, 'a decision answer')
  const probabilities = raw.probabilities === undefined ? null : raw.probabilities
  let probs: Record<string, number> | null = null
  if (probabilities !== null) {
    const p = record(probabilities, 'decision probabilities')
    probs = {}
    for (const [key, v] of Object.entries(p)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new OceanDiveProtocolError('Freefall brain returned decision probabilities that are not numbers')
      }
      probs[key] = v
    }
  }
  const latency = raw.latency_ms === undefined ? 0 : numberField(raw.latency_ms, 'latency_ms')
  const backend = raw.backend === undefined ? '' : stringField(raw.backend, 'backend')
  return {
    name: stringField(raw.name, 'answer name'),
    kind: stringField(raw.kind, 'answer kind'),
    probability: nullableNumber(raw.probability, 'probability'),
    choice: nullableString(raw.choice, 'choice'),
    probabilities: probs,
    score: nullableNumber(raw.score, 'score'),
    latency_ms: latency,
    backend,
    confidence: nullableNumber(raw.confidence, 'confidence'),
  }
}

/** Validate the answer list returned by the `decide` operation. */
export function parseAnswers(value: unknown): DecisionAnswer[] {
  if (!Array.isArray(value)) throw new OceanDiveProtocolError('Freefall brain returned decision answers that are not an array')
  return value.map(parseAnswer)
}

/** Validate the `observe` result: a base64 JPEG plus label, mode and tasks. */
export function parseObservation(value: unknown): RawObservation {
  const raw = record(value, 'an observation')
  return {
    jpeg: stringField(raw.jpeg, 'jpeg'),
    seq: numberField(raw.seq, 'frame seq'),
    label: stringField(raw.label, 'label'),
    mode: stringField(raw.mode, 'mode'),
    tasks: parseTasks(raw.tasks ?? []),
  }
}

/** Validate the string list returned by the `act` operation. */
export function parseActResult(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((line) => typeof line !== 'string')) {
    throw new OceanDiveProtocolError('Freefall brain returned act results that are not a list of strings')
  }
  return [...(value as string[])]
}
