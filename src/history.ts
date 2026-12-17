/** Local Freefall session history (runs/*.jsonl) reader. @module oceanDive/history */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { join } from 'node:path'

/** Recent Freefall session telemetry from the bundled runtime's runs directory. */
export interface HistoryResult {
  /** True when at least one session JSONL file exists. */
  enabled: boolean
  /** Number of session files read. */
  files: number
  /** Recent event objects in chronological order (at most the requested limit). */
  events: Record<string, JsonValue>[]
}

const MAX_FILES = 20

/**
 * Read the newest Freefall session telemetry events from `runsDir`.
 * Malformed lines (for example an interrupted final write) are skipped.
 * @param runsDir - directory of `<session>.jsonl` files.
 * @param limit - maximum number of recent events returned (1..200).
 */
export function readRunHistory(runsDir: string, limit = 50): HistoryResult {
  const capped = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50
  if (!existsSync(runsDir)) return { enabled: false, files: 0, events: [] }
  let names: { name: string; mtimeMs: number }[]
  try {
    names = readdirSync(runsDir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => {
        try {
          return { name, mtimeMs: statSync(join(runsDir, name)).mtimeMs }
        } catch {
          return { name, mtimeMs: 0 }
        }
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
      .slice(-MAX_FILES)
  } catch {
    return { enabled: false, files: 0, events: [] }
  }
  const events: Record<string, JsonValue>[] = []
  let files = 0
  for (const { name } of names) {
    let lines: string[]
    try {
      lines = readFileSync(join(runsDir, name), 'utf8').replace(/^﻿/, '').split('\n')
      files += 1
    } catch {
      continue
    }
    for (const line of lines) {
      if (line.trim() === '') continue
      try {
        const record = JSON.parse(line) as unknown
        if (typeof record === 'object' && record !== null && !Array.isArray(record)
          && typeof (record as { type?: unknown }).type === 'string') {
          events.push(record as Record<string, JsonValue>)
        }
      } catch {
        // Skip a truncated or malformed line; keep reading earlier/later valid events.
      }
    }
  }
  return { enabled: files > 0, files, events: events.slice(-capped) }
}
