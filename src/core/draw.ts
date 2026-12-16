/** Draw lines: shapes, ink and the answer card on the client's overlay.
 *
 * Port of freefall `draw.py`: one line per drawing, in the same stream as
 * click and type.
 *
 *     box X Y W H ["label"]        box #N ["label"]          (highlight = box)
 *     circle X Y R ["label"]       circle #N ["label"]
 *     ellipse X Y W H ["label"]    ellipse #N ["label"]
 *     line X1 Y1 X2 Y2             arrow X1 Y1 X2 Y2 ["label"]   arrow #N ["label"]
 *     stroke X1 Y1 X2 Y2 ...       (a smoothed freehand path, 2-48 points)
 *     step K X Y ["label"]         step K #N ["label"]       (numbered badge 1-99)
 *     label X Y "text"             label #N "text"           (a short tag)
 *     card X Y "text"              card #N "text"            (a glass card, \\n for lines)
 *     text X Y "text"              (plain text with a halo)
 *     pen X Y DX DY [DX DY ...]    marker X Y DX DY [...]    (ink drawn at a pace)
 *     erase @id | erase X Y W H    clear
 *     answer "markdown"            answer #N "..." | answer X Y "..."
 *
 * Coordinates are screenshot pixels (or the 0-1000 grid, converted by
 * `drawToFrame`). Every point must be inside the screenshot.
 */

import {
  charLength,
  gridLenToPx,
  gridToPx,
  isCommand,
  isRejected,
  makeCommand,
  quote,
  unquoteText,
  GRID,
  type Command,
  type Parsed,
  type Rejected,
} from './types.ts'
import { isPrintable, pyRepr, pyRound } from './util.ts'

export const SHAPES = [
  'box', 'highlight', 'circle', 'ellipse', 'line', 'arrow', 'stroke', 'step', 'label', 'card', 'text',
  'pen', 'marker', 'erase', 'answer',
] as const

export const DRAW_VERBS: ReadonlySet<string> = new Set([...SHAPES, 'clear'])

export const DRAW_ALIASES: Record<string, string> = {
  rect: 'box', rectangle: 'box', oval: 'ellipse', polyline: 'stroke', highlighter: 'marker',
  badge: 'step', eraser: 'erase', callout: 'card',
}

/** Shapes that also take `#N` (an element of the turn's table) instead of a place. */
export const ELEMENT_SHAPES: ReadonlySet<string> = new Set([
  'box', 'highlight', 'circle', 'ellipse', 'arrow', 'step', 'label', 'card', 'answer',
])

export const ELEMENT_DRAW_VERBS: ReadonlySet<string> = new Set([...ELEMENT_SHAPES].map((s) => `el_${s}`))
export const ALL_DRAW_VERBS: ReadonlySet<string> = new Set([...DRAW_VERBS, ...ELEMENT_DRAW_VERBS])

/** Shapes every v1 client draws with no option, label or element. */
export const LEGACY_KEYS: Record<string, ReadonlySet<string>> = {
  circle: new Set(['x', 'y', 'r']),
  arrow: new Set(['x1', 'y1', 'x2', 'y2']),
  highlight: new Set(['x', 'y', 'w', 'h']),
  clear: new Set(),
}

export const MAX_LABEL = 120
export const MAX_TEXT = 120
export const MAX_CARD = 600
export const MAX_ANSWER = 4000
export const MAX_STROKE_POINTS = 48
export const MAX_INK_MOVES = 64
export const MAX_STEP = 99
export const MAX_WIDTH = 24
export const SPEED_PRESETS: Record<string, number> = { slow: 300, normal: 700, fast: 1600 }
export const MIN_SPEED = 50
export const MAX_SPEED = 4000
export const COLORS = [
  'red', 'orange', 'yellow', 'green', 'mint', 'teal', 'cyan', 'blue', 'indigo', 'purple', 'pink', 'brown',
  'gray', 'white', 'black',
] as const
const COLOR_SET: ReadonlySet<string> = new Set(COLORS)

const ID_RE = /^[A-Za-z0-9_-]{1,24}$/
const HEX_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const ICON_RE = /^[a-z0-9.]{1,48}$/
/** Icons a drawing may not wear: they would pass a mark off as the system's. */
export const REFUSED_ICONS = ['apple.logo', 'applelogo']
/** A colour's alpha (#RRGGBBAA) is at least this: no near-invisible marks. */
export const MIN_ALPHA = 0x40

/** Text that asks the user for a credential: Freefall never asks on screen. */
const ASKS_SECRET = /\b(?:enter|type|give|send|share|tell|provide|paste|input|write|re-?enter|confirm|submit|say|read out|what(?:'s| is))\b[^.\n]{0,30}?\b(?:password|passcode|passphrase|pin|(?:verification|security|one[- ]time|2fa|login|sms|authentication) code)s?\b/i

// Markdown links in card and answer text become their plain text.
const MD_LINK = /\[([^\]\n]*)\]\(([^)\n]*)\)/g
const AUTOLINK = /<([a-zA-Z][a-zA-Z0-9+.-]*:[^>\s]*)>/g

export function asksForSecret(text: string): boolean {
  return ASKS_SECRET.test(text)
}

export function stripLinks(text: string): string {
  return text.replace(AUTOLINK, '$1').replace(MD_LINK, '$1')
}

const NUM_RE = /^-?\d+(?:\.\d+)?$/
const ELEM_RE = /^#(\d{1,6})$/
const TOKEN_RE = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,"']+/y
const SEP_RE = /[\s,]*/y

const NUM_COUNT: Record<string, number> = {
  box: 4, highlight: 4, ellipse: 4, circle: 3, line: 4, arrow: 4, label: 2, card: 2, text: 2,
}
const NEEDS: Record<string, string> = {
  box: 'box needs X Y W H or #N',
  highlight: 'highlight needs X Y W H',
  ellipse: 'ellipse needs X Y W H or #N',
  circle: 'circle needs X Y R',
  line: 'line needs X1 Y1 X2 Y2',
  arrow: 'arrow needs X1 Y1 X2 Y2',
  label: 'label needs X Y "text" or #N "text"',
  card: 'card needs X Y "text" or #N "text"',
  text: 'text needs X Y "text"',
  stroke: 'stroke needs 2-48 points: X1 Y1 X2 Y2 ...',
  pen: 'pen needs X Y then moves DX DY',
  marker: 'marker needs X Y then moves DX DY',
  step: 'step needs K X Y or K #N',
  erase: 'erase needs @id or X Y W H',
  answer: 'answer needs "text" (answer "...", answer #N "...", answer X Y "...")',
}
const LABELED: ReadonlySet<string> = new Set(['box', 'highlight', 'circle', 'ellipse', 'arrow', 'step'])
const NEEDS_TEXT: ReadonlySet<string> = new Set(['label', 'card', 'text', 'answer'])
const WIDTHS: ReadonlySet<string> = new Set(['line', 'arrow', 'stroke', 'pen', 'marker', 'box', 'highlight', 'circle', 'ellipse'])
const ICONS: ReadonlySet<string> = new Set(['label', 'card', 'step', 'answer'])
const PACED: ReadonlySet<string> = new Set(['stroke', 'pen', 'marker'])

/** Marker for a text-rule failure (`draw.py: Bad`). */
export class Bad {
  constructor(readonly reason: string) {}
}

/** Element table entry as the client reports it (untrusted app text). */
export type ElementInfo = Record<string, unknown>

export interface DrawElements {
  table?: string | null
  get(n: number): ElementInfo | undefined
}

export type InBounds = (x: number, y: number) => boolean

function sticky(re: RegExp, text: string, pos: number): RegExpExecArray | null {
  re.lastIndex = pos
  return re.exec(text)
}

/** Split on spaces and commas outside quotes. A quote that never closes is an error. */
export function tokenize(rest: string): string[] | Bad {
  const out: string[] = []
  let i = 0
  for (;;) {
    const sep = sticky(SEP_RE, rest, i)
    i = sep ? sep.index + sep[0].length : i
    if (i >= rest.length) return out
    const m = sticky(TOKEN_RE, rest, i)
    if (!m) return new Bad('unterminated quoted string')
    out.push(m[0])
    i = m.index + m[0].length
  }
}

function isQuotedToken(t: string): boolean {
  return t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]
}

function numberToken(t: string): number | null {
  if (!NUM_RE.test(t)) return null
  const v = Number(t)
  if (!(v >= -(2 ** 31) && v <= 2 ** 31 - 1)) return null
  return pyRound(v)
}

function textRule(raw: string, verb: string): string | Bad {
  let text = unquoteText(raw)
  if (verb === 'card' || verb === 'answer') {
    const limit = verb === 'card' ? MAX_CARD : MAX_ANSWER
    text = text.trim()
    if (!text) return new Bad(`${verb} needs text`)
    if (charLength(text) > limit) return new Bad(`${verb} text longer than ${limit} chars`)
    if ([...text].some((c) => !(isPrintable(c) || c === '\n' || c === '\t'))) {
      return new Bad(`${verb} text has control characters`)
    }
    text = stripLinks(text)
  } else {
    text = text.split(/\s+/).filter((s) => s.length > 0).join(' ')
    const limit = verb === 'text' ? MAX_TEXT : MAX_LABEL
    if (NEEDS_TEXT.has(verb) && !text) return new Bad(`${verb} needs text`)
    if (charLength(text) > limit || !isPrintable(text)) {
      return new Bad(`${verb} text must be 1-${limit} printable chars on one line`)
    }
  }
  if (asksForSecret(text)) return new Bad(`${verb} text asks for a password or code: Freefall never asks for one on screen`)
  return text
}

function optionRule(verb: string, opts: string[]): Record<string, unknown> | Bad {
  const out: Record<string, unknown> = {}
  for (const o of opts) {
    const eqi = o.indexOf('=')
    const key = (eqi < 0 ? o : o.slice(0, eqi)).toLowerCase()
    const eq = eqi >= 0
    const value = eq ? o.slice(eqi + 1) : ''
    if (o.startsWith('@') || (key === 'id' && eq)) {
      const name = o.startsWith('@') ? o.slice(1) : value
      if (!ID_RE.test(name)) return new Bad(`bad id ${pyRepr(o)}: 1-24 letters, digits, - or _`)
      out.id = name
    } else if (key === 'keep' && !eq) {
      out.keep = true
    } else if (key === 'straight' && !eq && verb === 'arrow') {
      out.straight = true
    } else if (((key === 'color' || key === 'colour') && eq) || (!eq && COLOR_SET.has(key))) {
      const c = eq ? value : key
      const lower = c.toLowerCase()
      if (COLOR_SET.has(lower)) {
        out.color = lower
      } else if (HEX_RE.test(c)) {
        if (c.length === 9 && parseInt(c.slice(7), 16) < MIN_ALPHA) {
          return new Bad(`color ${pyRepr(c)} is nearly invisible: alpha at least ${MIN_ALPHA.toString(16).padStart(2, '0')}`)
        }
        out.color = lower
      } else {
        return new Bad(`unknown color ${pyRepr(c)}: use a name (${COLORS.slice(0, 6).join(', ')}...) or #RRGGBB`)
      }
    } else if (key === 'icon' && eq && ICONS.has(verb)) {
      if (!ICON_RE.test(value)) return new Bad(`bad icon ${pyRepr(value)}: an SF Symbol name like star.fill`)
      if (REFUSED_ICONS.includes(value)) {
        return new Bad(`icon ${pyRepr(value)} is not allowed: a drawing never wears the system's marks`)
      }
      out.icon = value
    } else if (key === 'width' && eq && WIDTHS.has(verb)) {
      const w = numberToken(value)
      if (w === null || w < 1 || w > MAX_WIDTH) return new Bad(`width must be 1-${MAX_WIDTH}`)
      out.width = w
    } else if (key === 'speed' && eq && PACED.has(verb)) {
      const s = SPEED_PRESETS[value.toLowerCase()] ?? numberToken(value)
      if (s === null || s === undefined || s < MIN_SPEED || s > MAX_SPEED) {
        return new Bad(`speed must be slow, normal, fast or ${MIN_SPEED}-${MAX_SPEED}`)
      }
      out.speed = s
    } else {
      return new Bad(`unknown ${verb} option ${pyRepr(o)}`)
    }
  }
  return out
}

/**
 * Parse one draw line. Returns a Command, a Rejected, or null for prose
 * ("Label the field", "Step 1: open it").
 */
export function parseDraw(
  verb: string,
  verbWord: string,
  rest: string,
  raw: string,
  index: number,
  inBounds: InBounds,
  size: readonly [number | null, number | null],
  elements: DrawElements | null | undefined,
): Parsed | null {
  const proseOk = /^[A-Z]/.test(verbWord)

  const bad = (reason: string): Rejected | null => (proseOk ? null : { raw, reason, index })

  if (verb === 'clear') {
    if (rest !== '') return null
    return makeCommand('clear', {}, 'clear', index, raw !== 'clear' ? raw : null)
  }
  let toks = tokenize(rest)
  if (toks instanceof Bad) return bad(toks.reason)
  if (verb === 'answer' && toks.length > 0 && toks[0]!.startsWith(':')) {
    toks[0] = toks[0]!.slice(1)
    if (!toks[0]) toks.shift()
  }
  const first = toks[0] ?? ''
  let starts = Boolean(first) && (
    numberToken(first) !== null
    || ELEM_RE.test(first)
    || isQuotedToken(first)
    || (verb === 'erase' && first.startsWith('@'))
  )
  if (verb === 'answer' && toks.length > 0 && !starts && !proseOk) {
    // `answer The menu is at the top` (lowercase verb): the rest is the text.
    const body = rest.replace(/^:+/, '').trim().replaceAll('"', '\\"')
    toks = ['"' + body + '"']
    starts = true
  }
  if (!starts) return null
  const args: Record<string, unknown> = {}
  let i = 0
  let element: number | null = null
  const nums: number[] = []
  if (verb === 'step') {
    const k = numberToken(first)
    if (k === null) return bad(NEEDS.step!)
    if (k < 1 || k > MAX_STEP) return bad(`step number must be 1-${MAX_STEP}`)
    args.n = k
    i = 1
  }
  const elemMatch = i < toks.length ? ELEM_RE.exec(toks[i]!) : null
  if (elemMatch) {
    if (!ELEMENT_SHAPES.has(verb)) return bad(`${verb} takes coordinates, not #N`)
    element = Number(elemMatch[1])
    i += 1
  } else {
    while (i < toks.length) {
      const v = numberToken(toks[i]!)
      if (v === null) break
      nums.push(v)
      i += 1
    }
  }
  let text: string | null = null
  if (i < toks.length && isQuotedToken(toks[i]!)) {
    const parsed = textRule(toks[i]!, verb)
    if (parsed instanceof Bad) return bad(parsed.reason)
    text = parsed
    if (!LABELED.has(verb) && !NEEDS_TEXT.has(verb)) return bad(`${verb} takes no text`)
    i += 1
  }
  const opts = optionRule(verb, toks.slice(i))
  if (opts instanceof Bad) return bad(opts.reason)
  if (NEEDS_TEXT.has(verb) && text === null) return bad(NEEDS[verb]!)
  const [w, h] = size
  const inside = (x: number, y: number): boolean => inBounds(x, y)

  if (element !== null) {
    if (elements === null || elements === undefined) return bad('no element table this turn; use coordinates')
    const el = elements.get(element)
    if (typeof el !== 'object' || el === null || Array.isArray(el)) return bad(`no element #${element} in the table`)
    args.el = element
    args.element = el
    args.table = elements.table ?? null
  } else {
    const n = nums.length
    if (Object.hasOwn(NUM_COUNT, verb)) {
      if (n !== NUM_COUNT[verb]) return bad(NEEDS[verb]!)
    } else if (verb === 'step') {
      if (n !== 2) return bad(NEEDS.step!)
    } else if (verb === 'stroke') {
      if (n % 2 !== 0 || !(n >= 4 && n <= 2 * MAX_STROKE_POINTS)) return bad(NEEDS.stroke!)
    } else if (verb === 'pen' || verb === 'marker') {
      if (n % 2 !== 0 || !(n >= 4 && n <= 2 + 2 * MAX_INK_MOVES)) {
        return bad(`${verb} needs X Y then 1-${MAX_INK_MOVES} moves DX DY`)
      }
    } else if (verb === 'erase') {
      if (n === 0 && Object.hasOwn(opts, 'id') && Object.keys(opts).length === 1) {
        // erase @id: nothing more to read
      } else if (n !== 4 || Object.keys(opts).length !== 0) {
        return bad(NEEDS.erase!)
      }
    } else if (verb === 'answer') {
      if (n !== 0 && n !== 2) return bad(NEEDS.answer!)
    }
    if (verb === 'box' || verb === 'highlight' || verb === 'ellipse' || (verb === 'erase' && n === 4)) {
      const [x, y, bw, bh] = nums as [number, number, number, number]
      if (!inside(x, y)) return bad(`${verb} corner ${x},${y} outside screenshot`)
      if (bw <= 0 || bh <= 0) return bad(`${verb} needs positive W H`)
      if (w !== null && h !== null && (x + bw > w || y + bh > h)) {
        return bad(`${verb} ${x},${y} ${bw}x${bh} runs outside screenshot`)
      }
      args.x = x
      args.y = y
      args.w = bw
      args.h = bh
    } else if (verb === 'circle') {
      const [x, y, r] = nums as [number, number, number]
      if (!inside(x, y)) return bad(`circle centre ${x},${y} outside screenshot`)
      if (r <= 0) return bad('circle needs a positive R')
      if (w !== null && h !== null && r > Math.max(w, h)) return bad('circle R larger than the screenshot')
      args.x = x
      args.y = y
      args.r = r
    } else if (verb === 'line' || verb === 'arrow') {
      const [x1, y1, x2, y2] = nums as [number, number, number, number]
      if (!(inside(x1, y1) && inside(x2, y2))) return bad(`${verb} point outside screenshot`)
      if (x1 === x2 && y1 === y2) return bad(`${verb} needs two different points`)
      args.x1 = x1
      args.y1 = y1
      args.x2 = x2
      args.y2 = y2
    } else if (verb === 'stroke') {
      const pts: number[][] = []
      for (let j = 0; j < n; j += 2) pts.push([nums[j]!, nums[j + 1]!])
      if (!pts.every(([x, y]) => inside(x!, y!))) return bad('stroke point outside screenshot')
      args.pts = pts
    } else if (verb === 'pen' || verb === 'marker') {
      const x = nums[0]!
      const y = nums[1]!
      const moves: number[][] = []
      for (let j = 2; j < n; j += 2) moves.push([nums[j]!, nums[j + 1]!])
      let cx = x
      let cy = y
      if (!inside(cx, cy)) return bad(`${verb} start ${x},${y} outside screenshot`)
      for (const [dx, dy] of moves) {
        cx += dx!
        cy += dy!
        if (!inside(cx, cy)) return bad(`${verb} runs outside screenshot at ${cx},${cy}`)
      }
      args.x = x
      args.y = y
      args.moves = moves
    } else if (n === 2) {
      const [x, y] = nums as [number, number]
      if (!inside(x, y)) return bad(`${verb} ${x},${y} outside screenshot`)
      args.x = x
      args.y = y
    }
  }
  if (text !== null) args[NEEDS_TEXT.has(verb) ? 'text' : 'label'] = text
  Object.assign(args, opts)
  const kind = element !== null ? `el_${verb}` : verb
  const cmd = makeCommand(kind, args, raw, index)
  cmd.raw = formatDrawLine(cmd)
  if (cmd.raw !== raw) cmd.source = raw
  return cmd
}

export function baseVerb(verb: string): string {
  return ELEMENT_DRAW_VERBS.has(verb) ? verb.slice(3) : verb
}

/** Canonical text of a draw line (what the client parses). */
export function formatDrawLine(cmd: Command): string {
  const a = cmd.args
  const verb = baseVerb(cmd.verb)
  const parts: string[] = [verb]
  if (verb === 'step') parts.push(String(a.n))
  if ('el' in a) {
    parts.push(`#${String(a.el)}`)
  } else if ((verb === 'box' || verb === 'highlight' || verb === 'ellipse' || verb === 'erase') && 'w' in a) {
    parts.push(String(a.x), String(a.y), String(a.w), String(a.h))
  } else if (verb === 'circle') {
    parts.push(String(a.x), String(a.y), String(a.r))
  } else if (verb === 'line' || verb === 'arrow') {
    parts.push(String(a.x1), String(a.y1), String(a.x2), String(a.y2))
  } else if (verb === 'stroke') {
    for (const p of a.pts as number[][]) parts.push(String(p[0]), String(p[1]))
  } else if (verb === 'pen' || verb === 'marker') {
    parts.push(String(a.x), String(a.y))
    for (const m of a.moves as number[][]) parts.push(String(m[0]), String(m[1]))
  } else if ('x' in a) {
    parts.push(String(a.x), String(a.y))
  }
  for (const key of ['label', 'text'] as const) {
    const v = a[key]
    if (typeof v === 'string' && v) parts.push(quote(v))
  }
  if ('id' in a) parts.push('@' + String(a.id))
  if ('color' in a) parts.push(`color=${String(a.color)}`)
  if ('icon' in a) parts.push(`icon=${String(a.icon)}`)
  if ('width' in a) parts.push(`width=${String(a.width)}`)
  if ('speed' in a) parts.push(`speed=${String(a.speed)}`)
  if (a.straight) parts.push('straight')
  if (a.keep) parts.push('keep')
  return parts.join(' ')
}

/**
 * A draw line written on the 0-1000 grid, in frame pixels. Places are scaled
 * like clicks, sizes like inspect and a radius by the mean side. Reject lines
 * whose endpoints, or ink whose whole path, collapse to a single pixel.
 */
export function drawToFrame(cmd: Command, width: number, height: number): Parsed {
  if (!DRAW_VERBS.has(cmd.verb)) return cmd // element shapes carry no coordinates
  const a: Record<string, unknown> = { ...cmd.args }
  for (const [kx, ky] of [['x', 'y'], ['x1', 'y1'], ['x2', 'y2']] as const) {
    if (kx in a) {
      const gx = gridToPx(Number(a[kx]), width)
      const gy = gridToPx(Number(a[ky]), height)
      a[kx] = gx
      a[ky] = gy
    }
  }
  if ((cmd.verb === 'line' || cmd.verb === 'arrow') && a.x1 === a.x2 && a.y1 === a.y2) {
    return { raw: cmd.source ?? cmd.raw, reason: `${cmd.verb} needs two different points in pixels`, index: cmd.index }
  }
  if ('w' in a) {
    // The grid includes 1000. A rounded extent can reach past the last pixel.
    a.w = Math.min(gridLenToPx(Number(a.w), width), width - Number(a.x))
    a.h = Math.min(gridLenToPx(Number(a.h), height), height - Number(a.y))
  }
  if ('r' in a) a.r = gridLenToPx(Number(a.r), pyRound((width + height) / 2))
  if ('pts' in a) {
    a.pts = (a.pts as number[][]).map(([x, y]) => [gridToPx(x!, width), gridToPx(y!, height)])
  }
  if ('moves' in a) {
    // Scale each endpoint before taking differences. Rounding individual
    // steps loses small moves and lets the path drift outside the frame.
    let gx = Number(cmd.args.x)
    let gy = Number(cmd.args.y)
    let x = Number(a.x)
    let y = Number(a.y)
    const moves: number[][] = []
    for (const [dx, dy] of a.moves as number[][]) {
      gx += dx!
      gy += dy!
      const nx = gridToPx(gx, width)
      const ny = gridToPx(gy, height)
      moves.push([nx - x, ny - y])
      x = nx
      y = ny
    }
    if (!moves.some(([dx, dy]) => dx !== 0 || dy !== 0)) {
      return {
        raw: cmd.source ?? cmd.raw,
        reason: `${cmd.verb} needs a path longer than one pixel`,
        index: cmd.index,
      }
    }
    a.moves = moves
  }
  const out = makeCommand(cmd.verb, a, cmd.raw, cmd.index, cmd.source ?? cmd.raw)
  out.raw = formatDrawLine(out)
  return out
}

/** True for the four v1 ink lines with nothing new on them. */
export function isLegacy(cmd: Command): boolean {
  const keys = LEGACY_KEYS[cmd.verb]
  return keys !== undefined && Object.keys(cmd.args).every((k) => keys.has(k))
}

/** The words a draw line shows (labels, cards, answers), for history and logs. */
export function textOf(cmd: Command): string {
  const text = cmd.args.text
  if (typeof text === 'string' && text) return text
  const label = cmd.args.label
  if (typeof label === 'string' && label) return label
  return ''
}

// Keep imported names referenced for consumers of this module's type surface.
export { isCommand, isRejected, GRID }
