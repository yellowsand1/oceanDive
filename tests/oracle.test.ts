import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  LineParser, coordinateSpace, describeCommand, formatCommand, isCommand, modelSpace, parseLine,
  type ElementInfo, type ElementTable, type Parsed,
} from '../src/core/commands.ts'
import { drawToFrame, formatDrawLine, isLegacy, textOf } from '../src/core/draw.ts'
import { StreamGuard, type Delta } from '../src/core/stream-guard.ts'
import { match, plan, InstantError, type Intent } from '../src/core/instant.ts'
import { imperative, LocalDecider, riskLevel, risky } from '../src/core/local-decider.ts'
import type { Answer, Question } from '../src/core/decide.ts'
import { SafetyGate, type Verdict } from '../src/core/gate.ts'
import { instantLink, linkError } from '../src/core/open-links.ts'

interface Oracle {
  tables: Record<string, Record<string, ElementInfo>>
  parse: { line: string; opts: { width?: number; height?: number; index?: number; elements?: string }; expected: unknown }[]
  stream: {
    text?: string; chunks?: string[]; width: number; height: number; space: 'pixels' | 'norm1000';
    elements: string | null; expected: unknown[]; prose: string[]; buffer?: string; count: number;
  }[]
  instant: {
    text: string; app: string | null; lastScroll: [number, number, number] | null; now: number | null;
    platform: string | null; intent: Intent | null; lines?: string[]; linesPointer?: string[] | { error: string };
  }[]
  plan: {
    text: string; width: number; height: number; pointer: [number, number] | null;
    lastScroll: [number, number, number]; now: number; expected?: string[]; error?: string;
  }[]
  decider: {
    text: string; risky: boolean; imperative: boolean; riskLevel: number; riskLevel3: number; riskLevel10: number;
    answers: Answer[];
  }[]
  gate: {
    lines: string[]; options: Record<string, unknown>; context: string; under: string;
    targets: ElementInfo[]; held: string[]; table: string | null;
    expected: ({ line: string; skipped: string } | Verdict & { line: string })[]
  }[]
  links: { name: string; instantLink: string | null; linkError: string | null }[]
  format: {
    line: string; format: string; describe: string; drawFormat?: string;
    frame?: unknown; legacy?: boolean; textOf?: string;
  }[]
  space: {
    provider: { coordinate_space?: string }; override: string | null; result?: string; error?: string;
  }[]
  models: { model: string; space: string }[]
  guard: {
    name: string; ops: (string | [string, number, number])[];
    returns: string[];
    state: { text: string; attempt: number; repeats: number; reordered: number; restarts: number; diverged: string | null; missing: number };
  }[]
}

const oracle = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/oracle.json', import.meta.url)), 'utf8'),
) as Oracle

function table(name: string): ElementTable {
  const els = oracle.tables[name]!
  return { table: name, get: (n: number) => els[String(n)] }
}

function normParsed(p: Parsed | null): unknown {
  if (p === null) return null
  if (isCommand(p)) {
    return { command: { verb: p.verb, args: p.args, raw: p.raw, index: p.index, source: p.source ?? null } }
  }
  return { rejected: { raw: p.raw, reason: p.reason, index: p.index } }
}

function normIntent(i: Intent | null): unknown {
  if (i === null) return null
  return {
    kind: i.kind, text: i.text, keys: i.keys, dx: i.dx, dy: i.dy, button: i.button,
    count: i.count, scale: i.scale, pages: i.pages,
  }
}

describe('oracle: line commands', () => {
  it('parseLine matches freefall for every corpus line and option set', () => {
    let n = 0
    for (const c of oracle.parse) {
      const elements = c.opts.elements ? table(c.opts.elements) : null
      const got = parseLine(c.line, {
        width: c.opts.width ?? null, height: c.opts.height ?? null, index: c.opts.index ?? 0, elements,
      })
      expect(normParsed(got), c.line).toEqual(c.expected)
      n += 1
    }
    expect(n).toBeGreaterThan(300)
  })

  it('LineParser matches freefall for whole replies and incremental chunks', () => {
    for (const c of oracle.stream) {
      const p = new LineParser({
        width: c.width, height: c.height, space: c.space,
        elements: c.elements ? table(c.elements) : null,
      })
      let out: Parsed[]
      if (c.chunks) {
        out = c.chunks.flatMap((chunk) => p.feed(chunk))
        if (c.buffer !== undefined) expect(p.buffer).toBe(c.buffer)
      } else {
        out = [...p.feed(c.text!), ...p.flush()]
      }
      expect(out.map(normParsed)).toEqual(c.expected)
      expect(p.prose).toEqual(c.prose)
      expect(p.count).toBe(c.count)
    }
  })
})

describe('oracle: instant commands', () => {
  it('match() agrees on every phrase, app, platform and repeat window', () => {
    for (const c of oracle.instant) {
      const got = match(c.text, {
        lastScroll: c.lastScroll, now: c.now, platform: c.platform, app: c.app,
      })
      expect(normIntent(got), `${JSON.stringify(c.text)} app=${c.app} platform=${c.platform}`).toEqual(c.intent)
      if (c.lines !== undefined) {
        expect(plan(got!, 1280, 800, null)).toEqual(c.lines)
      }
      if (c.linesPointer !== undefined) {
        if (Array.isArray(c.linesPointer)) {
          expect(plan(got!, 1280, 800, [640, 400])).toEqual(c.linesPointer)
        } else {
          expect(() => plan(got!, 1280, 800, [640, 400])).toThrow(new InstantError(c.linesPointer.error))
        }
      }
    }
  })

  it('plan() agrees for explicit frames, pointers and repeat windows', () => {
    for (const c of oracle.plan) {
      const intent = match(c.text, { lastScroll: c.lastScroll, now: c.now })
      expect(intent, c.text).not.toBeNull()
      if (c.expected !== undefined) {
        expect(plan(intent!, c.width, c.height, c.pointer)).toEqual(c.expected)
      } else if (c.error !== undefined) {
        expect(() => plan(intent!, c.width, c.height, c.pointer)).toThrow(new InstantError(c.error))
      } else {
        expect(c.pointer).toBeNull()
        expect(c.width).toBe(1280)
        expect(plan(intent!, 1280, 800, [640, 400])).toEqual(c.linesPointer ?? c.expected)
      }
    }
  })
})

describe('oracle: local decider', () => {
  it('risky / imperative / riskLevel agree on all texts', () => {
    for (const c of oracle.decider) {
      expect(risky(c.text), `risky ${JSON.stringify(c.text)}`).toBe(c.risky)
      expect(imperative(c.text), `imperative ${JSON.stringify(c.text)}`).toBe(c.imperative)
      expect(riskLevel(c.text), `riskLevel ${JSON.stringify(c.text)}`).toBe(c.riskLevel)
      expect(riskLevel(c.text, 3), `riskLevel3 ${JSON.stringify(c.text)}`).toBe(c.riskLevel3)
      expect(riskLevel(c.text, 10), `riskLevel10 ${JSON.stringify(c.text)}`).toBe(c.riskLevel10)
    }
  })

  it('LocalDecider.decide answers match, apart from latency', async () => {
    const decider = new LocalDecider()
    for (const c of oracle.decider) {
      const questions: Question[] = [
        { name: 'addressed_to_agent', kind: 'predicate', instructions: '' },
        { name: 'step_done', kind: 'predicate', instructions: '' },
        { name: 'needs_replan', kind: 'predicate', instructions: '' },
        { name: 'target', kind: 'choice', instructions: '', options: ['open the browser', 'send the email', 'scroll down'] },
        { name: 'risk', kind: 'score', instructions: '', levels: 5 },
      ]
      const answers = await decider.decide(questions, { text: c.text })
      const got = answers.map((a) => ({
        name: a.name, kind: a.kind, probability: a.probability, choice: a.choice,
        probabilities: a.probabilities, score: a.score, backend: a.backend, confidence: a.confidence,
      }))
      expect(got, c.text).toEqual(c.answers)
      for (const a of answers) expect(a.latency_ms).toBeGreaterThanOrEqual(0)
    }
  })
})

describe('oracle: safety gate', () => {
  it('assess + finalize agree for every corpus batch', async () => {
    for (const c of oracle.gate) {
      const gate = new SafetyGate(c.options as ConstructorParameters<typeof SafetyGate>[0])
      const elements = c.table ? table(c.table) : null
      const got: unknown[] = []
      for (const line of c.lines) {
        const cmd = parseLine(line, { elements })
        if (cmd === null || !isCommand(cmd)) {
          got.push({ line, skipped: cmd === null ? 'prose' : cmd.reason })
          continue
        }
        const verdict = await gate.finalize(
          cmd,
          await gate.assess(cmd, null, c.context, c.under, c.targets, c.held),
        )
        got.push({ line, action: verdict.action, reason: verdict.reason, risk: verdict.risk, backend: verdict.backend, fast: verdict.fast })
      }
      expect(got, JSON.stringify({ lines: c.lines, options: c.options })).toEqual(c.expected)
    }
  })
})

describe('oracle: open links', () => {
  it('instantLink and linkError agree on all names', () => {
    for (const c of oracle.links) {
      expect(instantLink(c.name), `instantLink ${JSON.stringify(c.name)}`).toBe(c.instantLink)
      expect(linkError(c.name), `linkError ${JSON.stringify(c.name)}`).toBe(c.linkError)
    }
  })
})

describe('oracle: formatting and draw conversions', () => {
  it('formatCommand / describeCommand / draw formatting agree', () => {
    for (const c of oracle.format) {
      const cmd = parseLine(c.line, { width: 1280, height: 800, elements: table('t1') })
      expect(cmd, c.line).not.toBeNull()
      expect(isCommand(cmd!)).toBe(true)
      const command = cmd as Extract<Parsed, { verb: string }>
      expect(formatCommand(command), `format ${c.line}`).toBe(c.format)
      expect(describeCommand(command), `describe ${c.line}`).toBe(c.describe)
      if (c.drawFormat !== undefined) {
        expect(formatDrawLine(command), `drawFormat ${c.line}`).toBe(c.drawFormat)
        expect(normParsed(drawToFrame(command, 1280, 800)), `frame ${c.line}`).toEqual(c.frame)
        expect(isLegacy(command), `legacy ${c.line}`).toBe(c.legacy)
        expect(textOf(command), `textOf ${c.line}`).toBe(c.textOf)
      }
    }
  })

  it('coordinateSpace and modelSpace agree', () => {
    for (const c of oracle.space) {
      if (c.error !== undefined) {
        expect(() => coordinateSpace(c.provider, c.override)).toThrow(c.error)
      } else {
        expect(coordinateSpace(c.provider, c.override)).toBe(c.result)
      }
    }
    for (const c of oracle.models) expect(modelSpace(c.model), c.model).toBe(c.space)
  })
})

describe('oracle: stream guard', () => {
  it('feed results and final state agree on every scenario', () => {
    for (const c of oracle.guard) {
      const g = new StreamGuard()
      const returns: string[] = []
      for (const op of c.ops) {
        if (typeof op === 'string') {
          returns.push(g.feed(op))
        } else {
          const delta: Delta = { text: op[0], offset: op[1], attempt: op[2] }
          returns.push(g.feed(delta))
        }
      }
      expect(returns, c.name).toEqual(c.returns)
      expect({
        text: g.text, attempt: g.attempt, repeats: g.repeats, reordered: g.reordered,
        restarts: g.restarts, diverged: g.diverged, missing: g.missing,
      }, c.name).toEqual(c.state)
    }
  })
})
