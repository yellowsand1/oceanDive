/** Shared command vocabulary for the ported freefall line-command grammar. */

import { pyRound } from './util.ts'

/** One parsed command line (`commands.py: Command`). */
export interface Command {
  verb: string
  args: Record<string, unknown>
  raw: string
  index: number
  /** The line as the model wrote it, when `raw` was rewritten. */
  source?: string | null
}

/** One line the parser refused (`commands.py: Rejected`). */
export interface Rejected {
  raw: string
  reason: string
  index: number
}

export type Parsed = Command | Rejected

export function isCommand(value: Parsed | null | undefined): value is Command {
  return typeof value === 'object' && value !== null && 'verb' in value
}

export function isRejected(value: Parsed | null | undefined): value is Rejected {
  return typeof value === 'object' && value !== null && 'reason' in value
}

/** Build a Command object without any class plumbing. */
export function makeCommand(
  verb: string,
  args: Record<string, unknown>,
  raw: string,
  index: number,
  source: string | null = null,
): Command {
  return { verb, args, raw, index, source }
}

/** Double-quoted text with the escapes `unquoteText` (and the Swift parser) read. */
export function quote(text: string): string {
  const s = text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\t', '\\t')
  return `"${s}"`
}

/** Strip one pair of matching outer quotes and read backslash escapes (`commands._unquote`). */
export function unquoteText(text: string): string {
  let s = text.trim()
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    s = s.slice(1, -1)
    let out = ''
    let i = 0
    while (i < s.length) {
      const ch = s[i]!
      if (ch === '\\' && i + 1 < s.length) {
        const nxt = s[i + 1]!
        const escapes: Record<string, string> = { n: '\n', t: '\t', '"': '"', "'": "'", '\\': '\\' }
        out += escapes[nxt] ?? ('\\' + nxt)
        i += 2
        continue
      }
      out += ch
      i += 1
    }
    return out
  }
  return s
}

/** True when `text` opens a quote that never closes (a cut-off line). */
export function unterminatedQuote(text: string): boolean {
  const s = text.trim()
  if (!s || (s[0] !== '"' && s[0] !== "'")) return false
  let i = 1
  while (i < s.length) {
    if (s[i] === '\\') {
      i += 2
      continue
    }
    if (s[i] === s[0]) return false
    i += 1
  }
  return true
}

/** 0-1000 grid -> [0, size - 1] pixels (same rule as Gemini computer use). */
export function gridToPx(value: number, size: number): number {
  const v = Math.max(0, Math.min(999, value))
  return Math.max(0, Math.min(size - 1, Math.trunc((v / 1000) * size)))
}

/** A width or height on the grid -> pixels, at least 1. */
export function gridLenToPx(value: number, size: number): number {
  return Math.max(1, pyRound((Math.max(0, Math.min(1000, value)) / 1000) * size))
}

export const GRID = 1000

/** Length in code points, as Python's `len(str)` counts. */
export function charLength(text: string): number {
  let n = 0
  for (const _ of text) n += 1
  return n
}
