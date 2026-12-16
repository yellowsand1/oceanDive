/** Line-command grammar, incremental parser and validation.
 *
 * Port of freefall `commands.py`. One command per line; a line is executed as
 * soon as its newline arrives.
 *
 *     move X Y            click X Y [left|right|middle] [xN]     double X Y
 *     drag X1 Y1 X2 Y2    scroll X Y DX DY                        type "text"
 *     press KEY[+KEY]     hold KEY | release KEY                  wait MS
 *     hold mouse [left|right|middle] | release mouse
 *     inspect X Y W H     say "short spoken reply"                done "summary"
 *     task add "..." | task activate ID | task done ID | note "..."
 *     point "Click the \"Apply\" button"   (pointer lane, when configured)
 *     open "Safari" | open "Downloads"    (open or bring forward an app, or a folder)
 *     copy X Y W H        (copy that part of the screenshot to the clipboard)
 *     press #N | click #N  type #N "text"  focus #N   (accessibility element N)
 *     point X Y ["label"] | point #N ["label"]        (Guide: show, never act)
 *     circle X Y R    arrow X1 Y1 X2 Y2    highlight X Y W H    clear
 *     box, ellipse, line, stroke, step, label, card, text, pen, marker, erase,
 *     answer                                          (drawings and the answer card)
 *
 * Coordinates are screenshot pixels. Element lines are valid only when the
 * parser has the element table the model was shown (`elements=`); the id must
 * be in it. The parser is lenient with what models actually write: bullets,
 * numbering, backticks, code fences, commas between numbers, `click(10, 20)`
 * and smart quotes are accepted. Prose lines that do not start with a verb are
 * ignored (kept in `LineParser.prose`).
 */

import { MODIFIERS, normalizeKey, parseCombo } from './keys.ts'
import { linkError } from './open-links.ts'
import {
  ALL_DRAW_VERBS,
  DRAW_ALIASES,
  DRAW_VERBS,
  ELEMENT_DRAW_VERBS,
  formatDrawLine,
  parseDraw,
  drawToFrame,
  type DrawElements,
  type ElementInfo,
  type InBounds,
} from './draw.ts'
import {
  charLength,
  gridLenToPx,
  gridToPx,
  isCommand,
  isRejected,
  makeCommand,
  quote,
  unterminatedQuote,
  unquoteText,
  GRID,
  type Command,
  type Parsed,
  type Rejected,
} from './types.ts'
import { isPrintable, pyRepr, pyRound, pyTuple, ValueError } from './util.ts'

export { quote, unquoteText, unterminatedQuote, gridToPx, gridLenToPx, isCommand, isRejected }
export type { Command, Rejected, Parsed, ElementInfo }

/** Every drawing verb (`draw.py`); the `ink ` prefix takes any of them. */
export const INK_VERBS: ReadonlySet<string> = DRAW_VERBS
export const VERBS: ReadonlySet<string> = new Set([
  'move', 'click', 'double', 'drag', 'scroll', 'type', 'press', 'hold', 'release', 'wait', 'inspect',
  'say', 'done', 'task', 'note', 'point', 'focus', 'open', 'ink', 'copy', ...INK_VERBS,
])
export const VERB_ALIASES: Record<string, string> = {
  doubleclick: 'double', double_click: 'double', dblclick: 'double',
  rightclick: 'click', right_click: 'click', mouse_move: 'move', hover: 'move',
  key: 'press', hotkey: 'press', keypress: 'press', sleep: 'wait', finish: 'done', write: 'type',
  ...DRAW_ALIASES,
}
/** Commands that change the outside world (used by safety and timing). */
export const ELEMENT_VERBS: ReadonlySet<string> = new Set(['el_press', 'el_type', 'el_focus'])
export const MUTATING: ReadonlySet<string> = new Set([
  'click', 'double', 'drag', 'type', 'press', 'hold', 'scroll', 'open', 'copy', ...ELEMENT_VERBS,
])
export const POINTER: ReadonlySet<string> = new Set(['move', 'click', 'double', 'drag', 'scroll', 'inspect'])
/** Mouse drawing in one turn, enforced by the brain where lines run. */
export const MAX_STROKES_PER_TURN = 6
export const MAX_STROKE_POINTS = 40
/** Rectangles of the screenshot: X Y W H. */
export const RECT_VERBS: ReadonlySet<string> = new Set(['inspect', 'highlight', 'copy'])
/** Guide mode shows, it never acts. */
export const SHOW_VERBS: ReadonlySet<string> = new Set(['point_at', 'el_point', ...ALL_DRAW_VERBS])
/** Element-id lines the client resolves in its table (acting or not). */
export const ELEMENT_REF_VERBS: ReadonlySet<string> = new Set([...ELEMENT_VERBS, 'el_point', ...ELEMENT_DRAW_VERBS])
/** Lines with screenshot coordinates (grid conversion, stale checks). */
export const COORD_VERBS: ReadonlySet<string> = new Set([...POINTER, 'point_at', 'circle', 'arrow', 'highlight', 'copy'])
/** Everything Guide mode lets through. */
export const GUIDE_VERBS: ReadonlySet<string> = new Set(['say', 'done', 'note', 'task', 'wait', 'inspect', ...SHOW_VERBS])
export const STRING_VERBS: ReadonlySet<string> = new Set(['type', 'say', 'done', 'note', 'point', 'open'])
export const MAX_WAIT_MS = 10_000
export const MIN_COPY_PX = 8
export const MAX_TYPE_CHARS = 2_000
export const MAX_POINT_CHARS = 200
export const MAX_OPEN_CHARS = 200
export const MAX_LABEL_CHARS = 120
export const MAX_ELEMENT_ID = 100_000
const ELEMENT_RE = /^#(\d{1,6})\b([\s\S]*)$/

export const NAME_KEYS = ['title', 'label', 'placeholder', 'help', 'id'] as const

/** An accessibility element table the model was shown this turn. */
export interface ElementTable extends DrawElements {
  get(n: number): ElementInfo | undefined
}

function codePointSlice(text: string, start: number, end: number): string {
  return [...text].slice(start, end).join('')
}

/** The element's visible name: title, label, placeholder, help (tooltip), then id. */
export function elementName(el: ElementInfo): string {
  for (const k of NAME_KEYS) {
    const v = el[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/** AXButton -> button, AXTextField -> textfield. */
export function elementRole(el: ElementInfo): string {
  const r = typeof el.role === 'string' ? el.role : el.role ? String(el.role) : ''
  return (r.startsWith('AX') ? r.slice(2) : r).toLowerCase() || 'element'
}

/** `button "Send"`; an unnamed element by its nearest named ancestor. */
export function elementDescribe(el: ElementInfo): string {
  const name = elementName(el)
  if (name) return `${elementRole(el)} ${quote(codePointSlice(name, 0, 80))}`
  const ancestor = el.ancestor
  if (typeof ancestor === 'string' && ancestor.trim()) {
    return `${elementRole(el)} in ${quote(codePointSlice(ancestor.trim(), 0, 80))}`
  }
  return elementRole(el)
}

/** Every name the element goes by, for the safety gate's name floor. */
export function elementNames(el: ElementInfo): string[] {
  const out: string[] = []
  for (const k of NAME_KEYS) {
    const v = el[k]
    if (typeof v === 'string' && v.trim()) out.push(v.trim())
  }
  if (out.length === 0 && typeof el.ancestor === 'string' && el.ancestor.trim()) out.push(el.ancestor.trim())
  return out
}

/** The title and text of the dialog, sheet or alert the element sits in, or "". */
export function elementDialog(el: ElementInfo): string {
  const d = el.dialog
  return typeof d === 'string' ? d.trim() : ''
}

export function commandElement(cmd: Command): ElementInfo | null {
  if (!ELEMENT_REF_VERBS.has(cmd.verb)) return null
  const el = cmd.args.element
  return typeof el === 'object' && el !== null ? (el as ElementInfo) : null
}

/** What an element id stands for: `button "Send"`, or "" for other commands. */
export function elementText(cmd: Command): string {
  const el = commandElement(cmd)
  return el ? elementDescribe(el) : ''
}

/** The line plus what an element id stands for, for logs: `press #12 (button "Send")`. */
export function describeCommand(cmd: Command): string {
  const what = elementText(cmd)
  return what ? `${cmd.raw} (${what})` : cmd.raw
}

const PREFIX_RE = /^\s*(?:[-*•>]+\s*|\d+[.)]\s+|`+)?/
const NUM_SOURCE = '-?\\d+(?:\\.\\d+)?'
const NUM_FULL = /^-?\d+(?:\.\d+)?$/
const SMART_MAP: Record<string, string> = { '“': '"', '”': '"', '„': '"', '‘': "'", '’': "'" }

function clean(line: string): string {
  let s = line.replace(/[“”„‘’]/g, (ch) => SMART_MAP[ch]!).trim()
  s = s.replace(PREFIX_RE, '').trim()
  s = s.replace(/`+$/, '').trim()
  // click(10, 20) / click 10,20 -> click 10 20
  s = s.replace(/^([A-Za-z_]+)\((.*)\)\s*;?$/, '$1 $2')
  return s
}

function nums(tokens: string[], n: number): number[] | null {
  if (tokens.length < n) return null
  const out: number[] = []
  for (const t of tokens.slice(0, n)) {
    if (!NUM_FULL.test(t)) return null
    const value = Number(t)
    if (!(value >= -(2 ** 31) && value <= 2 ** 31 - 1)) return null
    out.push(pyRound(value))
  }
  return out
}

/** An optional quoted label after a point: "" when absent, null when invalid. */
function labelOf(tail: string): string | null {
  let t = tail.trim()
  if (t.startsWith(':')) t = t.slice(1).trim()
  if (!t) return ''
  if (!(t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0])) return null
  const text = unquoteText(t).split(/\s+/).filter((s) => s.length > 0).join(' ')
  if (charLength(text) > MAX_LABEL_CHARS || !isPrintable(text)) return null
  return text
}

const VERB_HEAD = /^([A-Za-z_]+)\b(.*)$/

function elementLine(
  verb: string,
  verbRaw: string,
  verbWord: string,
  rest: string,
  raw: string,
  index: number,
  elements: ElementTable | null | undefined,
): Parsed | null {
  const bad = (reason: string): Rejected => ({ raw, reason, index })
  const m = ELEMENT_RE.exec(rest)
  if (!m) return /^[A-Z]/.test(verbWord) ? null : bad(`${verb} needs #N (an element id from the table)`)
  const n = Number(m[1])
  let tail = (m[2] ?? '').trim()
  if (!(n >= 1 && n <= MAX_ELEMENT_ID)) return bad(`no element #${n} in the table`)
  let text: string | null = null
  let label: string | null = null
  let kind: string
  if (verb === 'point') {
    label = labelOf(tail)
    if (label === null) return bad('point #N takes an optional quoted label: point #N "label"')
    kind = 'el_point'
  } else if (verb === 'press' || verb === 'click') {
    if (verbRaw === 'rightclick' || verbRaw === 'right_click' || tail) {
      return bad('press #N takes no options; use coordinates for right or multiple clicks')
    }
    kind = 'el_press'
  } else if (verb === 'focus') {
    if (tail) return bad('focus #N takes no options')
    kind = 'el_focus'
  } else {
    if (tail.startsWith(':')) tail = tail.slice(1).trim()
    if (!(tail.length >= 2 && (tail[0] === '"' || tail[0] === "'") && tail[tail.length - 1] === tail[0])) {
      return bad('type #N needs quoted text: type #N "text"')
    }
    text = unquoteText(tail)
    if (!text) return bad('type needs text')
    if (charLength(text) > MAX_TYPE_CHARS) return bad(`type text longer than ${MAX_TYPE_CHARS} chars`)
    kind = 'el_type'
  }
  if (elements === null || elements === undefined) return bad('no element table this turn; use coordinates')
  const el = elements.get(n)
  if (typeof el !== 'object' || el === null || Array.isArray(el)) return bad(`no element #${n} in the table`)
  if (kind !== 'el_focus' && kind !== 'el_point' && el.enabled === false) return bad(`element #${n} is disabled`)
  const args: Record<string, unknown> = { el: n, element: el, table: elements.table ?? null }
  let line: string
  if (kind === 'el_point') {
    args.label = label || codePointSlice(elementName(el), 0, MAX_LABEL_CHARS)
    line = `point #${n}` + (label ? ` ${quote(label)}` : '')
  } else if (text === null) {
    line = `${kind === 'el_focus' ? 'focus' : 'press'} #${n}`
  } else {
    args.text = text
    line = `type #${n} ${quote(text)}`
  }
  return makeCommand(kind, args, line, index, raw !== line ? raw : null)
}

export interface ParseLineOptions {
  width?: number | null
  height?: number | null
  index?: number
  elements?: ElementTable | null
}

/**
 * Parse one line. Returns null for blank lines and prose.
 *
 * `elements`: the element table the model was shown this turn. Without it,
 * element lines are rejected so the model falls back to coordinates.
 */
export function parseLine(line: string, options: ParseLineOptions = {}): Parsed | null {
  const { width = null, height = null, index = 0, elements = null } = options
  const s = clean(line)
  if (!s || s.startsWith('#') || s.startsWith('//')) return null
  const m = VERB_HEAD.exec(s)
  if (!m) return null
  let verb = m[1]!.toLowerCase()
  let rest = (m[2] ?? '').trim()
  const verbRaw = verb
  verb = VERB_ALIASES[verb] ?? verb
  if (!VERBS.has(verb)) return null
  const raw = s
  const bad = (reason: string): Rejected => ({ raw, reason, index })
  const inBounds: InBounds = (x, y) => {
    if (width === null || height === null) return x >= 0 && y >= 0
    return x >= 0 && x < width && y >= 0 && y < height
  }
  const verbWord = m[1]!

  if (verb === 'ink') {
    const sub = VERB_HEAD.exec(rest)
    const subWord = sub ? sub[1]!.toLowerCase() : ''
    const subVerb = sub ? (DRAW_ALIASES[subWord] ?? subWord) : ''
    if (!INK_VERBS.has(subVerb)) {
      return /^[A-Z]/.test(verbWord) ? null : bad('ink needs a shape: box, circle, arrow, line, pen, clear...')
    }
    verb = subVerb
    rest = (sub![2] ?? '').trim()
  }

  if (verb === 'focus' || ((verb === 'press' || verb === 'click' || verb === 'type' || verb === 'point') && rest.startsWith('#'))) {
    return elementLine(verb, verbRaw, verbWord, rest, raw, index, elements)
  }

  if (verb === 'point' && new RegExp('^' + NUM_SOURCE).test(rest)) {
    // Guide mode: show a place (the pointer overlay flies there with a label).
    const pm = new RegExp(`^(${NUM_SOURCE})[\\s,]+(${NUM_SOURCE})([\\s\\S]*)$`).exec(rest)
    const xy = pm ? nums([pm[1]!, pm[2]!], 2) : null
    if (xy === null) return bad('point needs X Y: point X Y "label"')
    if (!inBounds(xy[0]!, xy[1]!)) return bad(`point ${xy[0]},${xy[1]} outside screenshot`)
    const label = labelOf(pm![3] ?? '')
    if (label === null) return bad('point X Y takes an optional quoted label: point X Y "label"')
    return makeCommand('point_at', { x: xy[0], y: xy[1], label }, raw, index)
  }

  if (INK_VERBS.has(verb)) {
    return parseDraw(verb, verbWord, rest, raw, index, inBounds, [width, height], elements)
  }

  if (STRING_VERBS.has(verb)) {
    const quoted = rest.length >= 2 && (rest[0] === '"' || rest[0] === "'") && rest[rest.length - 1] === rest[0]
    if (!quoted && /^[A-Z]/.test(m[1]!)) return null // "Type the query into..." is prose
    if (rest.startsWith(':')) rest = rest.slice(1).trim()
    if (unterminatedQuote(rest)) return bad('unterminated quoted string')
    const text = unquoteText(rest)
    if (verb === 'type' && !text) return bad('type needs text')
    if (verb === 'type' && charLength(text) > MAX_TYPE_CHARS) return bad(`type text longer than ${MAX_TYPE_CHARS} chars`)
    if (verb === 'point' && !(text.trim() && charLength(text) <= MAX_POINT_CHARS && isPrintable(text))) {
      return bad(`point needs one short instruction (1-${MAX_POINT_CHARS} printable chars)`)
    }
    if (verb === 'open') {
      if (!(text.trim() && charLength(text) <= MAX_OPEN_CHARS && isPrintable(text))) {
        return bad(`open needs an app, folder or link (1-${MAX_OPEN_CHARS} printable chars)`)
      }
      const error = linkError(text)
      if (error) return bad(error)
    }
    return makeCommand(verb, { text }, raw, index)
  }

  const tokens = rest.split(/[\s,]+/).filter((t) => t.length > 0)

  if (verb === 'move' || verb === 'double') {
    const xy = nums(tokens, 2)
    if (xy === null) return tokens.length > 0 && new RegExp('^' + NUM_SOURCE).test(tokens[0]!) ? bad(`${verb} needs X Y`) : null
    if (!inBounds(xy[0]!, xy[1]!)) return bad(`point ${xy[0]},${xy[1]} outside screenshot`)
    return makeCommand(verb, { x: xy[0], y: xy[1] }, raw, index)
  }

  if (verb === 'click') {
    const xy = nums(tokens, 2)
    if (xy === null) return tokens.length > 0 && new RegExp('^' + NUM_SOURCE).test(tokens[0]!) ? bad('click needs X Y') : null
    if (!inBounds(xy[0]!, xy[1]!)) return bad(`point ${xy[0]},${xy[1]} outside screenshot`)
    let button = verbRaw === 'rightclick' || verbRaw === 'right_click' ? 'right' : 'left'
    let count = 1
    for (const t of tokens.slice(2)) {
      const tl = t.toLowerCase()
      if (tl === 'left' || tl === 'right' || tl === 'middle') {
        button = tl
      } else if (/^x[1-3]$/.test(tl)) {
        count = Number(tl[1])
      } else {
        return bad(`unknown click option ${pyRepr(t)}`)
      }
    }
    if (!(count >= 1 && count <= 3)) return bad('click count must be 1-3')
    return makeCommand('click', { x: xy[0], y: xy[1], button, count }, raw, index)
  }

  if (verb === 'drag') {
    const v = nums(tokens, 4)
    if (v === null) return bad('drag needs X1 Y1 X2 Y2')
    if (!(inBounds(v[0]!, v[1]!) && inBounds(v[2]!, v[3]!))) return bad('drag point outside screenshot')
    return makeCommand('drag', { x1: v[0], y1: v[1], x2: v[2], y2: v[3] }, raw, index)
  }

  if (verb === 'scroll') {
    const v = nums(tokens, 4)
    if (v === null) return bad('scroll needs X Y DX DY')
    if (!inBounds(v[0]!, v[1]!)) return bad('scroll point outside screenshot')
    return makeCommand('scroll', { x: v[0], y: v[1], dx: v[2], dy: v[3] }, raw, index)
  }

  if (verb === 'inspect') {
    const v = nums(tokens, 4)
    if (v === null) return bad('inspect needs X Y W H')
    if (v[2]! <= 0 || v[3]! <= 0) return bad('inspect needs positive W H')
    return makeCommand('inspect', { x: v[0], y: v[1], w: v[2], h: v[3] }, raw, index)
  }

  if (verb === 'copy') {
    const v = nums(tokens, 4)
    if (v === null) return bad('copy needs X Y W H')
    if (v[2]! < MIN_COPY_PX || v[3]! < MIN_COPY_PX) return bad(`copy needs W and H of at least ${MIN_COPY_PX}`)
    if (!inBounds(v[0]!, v[1]!)) return bad('copy region starts outside screenshot')
    return makeCommand('copy', { x: v[0], y: v[1], w: v[2], h: v[3] }, raw, index)
  }

  if (verb === 'press') {
    if (tokens.length === 0) return bad('press needs KEY[+KEY]')
    const combo = rest.includes('+') ? parseCombo(rest.replaceAll(' ', '')) : parseCombo(tokens[0]!)
    if (combo === null) return bad(`unknown key in ${pyRepr(rest)}`)
    return makeCommand('press', { keys: combo }, raw, index)
  }

  if (verb === 'hold' || verb === 'release') {
    if (tokens.length === 0) return bad(`${verb} needs KEY`)
    if (tokens[0]!.toLowerCase() === 'mouse') {
      // hold mouse [left|right|middle] / release mouse: press or release a
      // button at the current pointer (pair with move for drags).
      const button = tokens.length > 1 ? tokens[1]!.toLowerCase() : 'left'
      if (button !== 'left' && button !== 'right' && button !== 'middle') {
        return bad(`unknown mouse button ${pyRepr(tokens[1]!)}`)
      }
      return makeCommand(verb, { key: 'mouse', button, modifier: false }, raw, index)
    }
    const key = normalizeKey(tokens[0]!)
    if (key === null) {
      if (verb === 'release' && tokens[0]!.toLowerCase() === 'all') return makeCommand('release', { key: 'all' }, raw, index)
      return bad(`unknown key ${pyRepr(tokens[0]!)}`)
    }
    return makeCommand(verb, { key, modifier: MODIFIERS.has(key) }, raw, index)
  }

  if (verb === 'wait') {
    const v = nums(tokens, 1)
    if (v === null) return bad('wait needs MS')
    if (!(v[0]! >= 0 && v[0]! <= MAX_WAIT_MS)) return bad(`wait must be 0-${MAX_WAIT_MS} ms`)
    return makeCommand('wait', { ms: v[0] }, raw, index)
  }

  if (verb === 'task') {
    const sp = rest.indexOf(' ')
    const sub = (sp < 0 ? rest : rest.slice(0, sp)).toLowerCase()
    const tail = sp < 0 ? '' : rest.slice(sp + 1)
    if (sub === 'add') {
      if (unterminatedQuote(tail)) return bad('unterminated quoted string')
      const text = unquoteText(tail)
      if (!text) return bad('task add needs text')
      return makeCommand('task', { op: 'add', text }, raw, index)
    }
    if (sub === 'activate' || sub === 'done') {
      const tid = tail.trim().replace(/^"+/, '').replace(/"+$/, '')
      if (!/^[0-9]{1,18}$/.test(tid)) return bad(`task ${sub} needs a numeric ID`)
      return makeCommand('task', { op: sub, id: Number(tid) }, raw, index)
    }
    return bad('task needs add|activate|done')
  }

  return null
}

// --------------------------------------------------------------- coordinates
/** How a model writes X and Y: "pixels" (native) or "norm1000" (0-1000 grid). */
export const PIXELS = 'pixels'
export const NORM1000 = 'norm1000'
export const COORDINATE_SPACES = [PIXELS, NORM1000] as const
export type CoordinateSpace = (typeof COORDINATE_SPACES)[number]

/** Canonical line for a pointer command (used after a coordinate change). */
export function formatCommand(cmd: Command): string {
  if (ALL_DRAW_VERBS.has(cmd.verb)) return formatDrawLine(cmd)
  const a = cmd.args
  if (cmd.verb === 'move' || cmd.verb === 'double') return `${cmd.verb} ${String(a.x)} ${String(a.y)}`
  if (cmd.verb === 'click') {
    const tail = ` ${String(a.button)}` + (Number(a.count) > 1 ? ` x${String(a.count)}` : '')
    return `click ${String(a.x)} ${String(a.y)}${tail}`
  }
  if (cmd.verb === 'drag') return `drag ${String(a.x1)} ${String(a.y1)} ${String(a.x2)} ${String(a.y2)}`
  if (cmd.verb === 'scroll') return `scroll ${String(a.x)} ${String(a.y)} ${String(a.dx)} ${String(a.dy)}`
  if (RECT_VERBS.has(cmd.verb)) return `${cmd.verb} ${String(a.x)} ${String(a.y)} ${String(a.w)} ${String(a.h)}`
  if (cmd.verb === 'point_at') {
    const label = typeof a.label === 'string' && a.label ? ` ${quote(a.label)}` : ''
    return `point ${String(a.x)} ${String(a.y)}${label}`
  }
  if (cmd.verb === 'circle') return `circle ${String(a.x)} ${String(a.y)} ${String(a.r)}`
  if (cmd.verb === 'arrow') return `arrow ${String(a.x1)} ${String(a.y1)} ${String(a.x2)} ${String(a.y2)}`
  return cmd.raw
}

/**
 * Convert a command written on the 0-1000 grid to frame pixels.
 *
 * Points, inspect and highlight sizes are scaled; a circle's radius is scaled
 * by the mean of the frame's width and height. Scroll amounts (DX DY) stay as
 * they are, since the grammar defines them as an amount to scroll, not a place.
 */
export function gridToFrame(cmd: Command, width: number, height: number): Parsed {
  if (ALL_DRAW_VERBS.has(cmd.verb)) return drawToFrame(cmd, width, height)
  if (!COORD_VERBS.has(cmd.verb)) return cmd
  const a: Record<string, unknown> = { ...cmd.args }
  for (const [kx, ky] of [['x', 'y'], ['x1', 'y1'], ['x2', 'y2']] as const) {
    if (kx in a) {
      const nx = gridToPx(Number(a[kx]), width)
      const ny = gridToPx(Number(a[ky]), height)
      a[kx] = nx
      a[ky] = ny
    }
  }
  if (RECT_VERBS.has(cmd.verb)) {
    a.w = gridLenToPx(Number(a.w), width)
    a.h = gridLenToPx(Number(a.h), height)
  }
  if (cmd.verb === 'circle') a.r = gridLenToPx(Number(a.r), pyRound((width + height) / 2))
  const out = makeCommand(cmd.verb, a, cmd.raw, cmd.index, cmd.raw)
  out.raw = formatCommand(out)
  return out
}

export interface LineParserOptions {
  width?: number | null
  height?: number | null
  space?: CoordinateSpace
  elements?: ElementTable | null
}

/**
 * Feed streamed text; get complete, validated commands back immediately.
 *
 * `width`/`height` are the frame's pixel size. With `space="norm1000"` the
 * model's numbers are read on a 0-1000 grid and converted to that size.
 */
export class LineParser {
  width: number | null
  height: number | null
  buffer = ''
  count = 0
  inFence = false
  prose: string[] = []
  space: CoordinateSpace
  elements: ElementTable | null

  constructor(options: LineParserOptions = {}) {
    const { width = null, height = null, space = PIXELS, elements = null } = options
    if (space !== PIXELS && space !== NORM1000) {
      throw new ValueError(`unknown coordinate space ${pyRepr(space)}; use one of ${pyTuple(COORDINATE_SPACES)}`)
    }
    if (space === NORM1000 && !(width && height && width > 0 && height > 0)) {
      // Without the frame size, grid points cannot be converted and would
      // reach the client as if they were pixels.
      throw new ValueError(`${NORM1000} needs the frame width and height, got ${String(width)}x${String(height)}`)
    }
    this.width = width
    this.height = height
    this.space = space
    this.elements = elements
  }

  feed(chunk: string): Parsed[] {
    this.buffer += chunk
    const out: Parsed[] = []
    for (;;) {
      const nl = this.buffer.indexOf('\n')
      if (nl < 0) break
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      out.push(...this.line(line))
    }
    return out
  }

  flush(): Parsed[] {
    const line = this.buffer
    this.buffer = ''
    return line.trim() ? this.line(line) : []
  }

  private line(rawLine: string): Parsed[] {
    let line = rawLine
    const stripped = line.trim()
    if (stripped.startsWith('```')) {
      this.inFence = !this.inFence
      const rest = stripped.replace(/^`+/, '').trim()
      // ```text -> language tag, ignore; ```click 1 2``` -> command
      if (!rest || (/^[A-Za-z0-9_-]+$/.test(rest) && !VERBS.has(rest.toLowerCase()))) return []
      line = rest
    }
    let p: Parsed | null
    if (this.space === NORM1000) {
      // Validate on the grid (0..1000 inclusive), then convert.
      p = parseLine(line, { width: GRID + 1, height: GRID + 1, index: this.count, elements: this.elements })
      if (isCommand(p)) p = gridToFrame(p, this.width!, this.height!)
    } else {
      p = parseLine(line, { width: this.width, height: this.height, index: this.count, elements: this.elements })
    }
    if (p === null) {
      if (stripped) this.prose.push(stripped)
      return []
    }
    this.count += 1
    return [p]
  }
}

export function parseAll(
  text: string,
  options: LineParserOptions = {},
): Parsed[] {
  const parser = new LineParser(options)
  return [...parser.feed(text), ...parser.flush()]
}

/** The space a planner writes coordinates in: `override` when it names a space, else the provider's. */
export function coordinateSpace(provider: { coordinate_space?: string }, override?: string | null): CoordinateSpace {
  if (override && override !== 'auto') {
    if (override !== PIXELS && override !== NORM1000) {
      throw new ValueError(`unknown coordinate space ${pyRepr(override)}; use auto or one of ${pyTuple(COORDINATE_SPACES)}`)
    }
    return override
  }
  const space = provider.coordinate_space ?? PIXELS
  return space === NORM1000 ? NORM1000 : PIXELS
}

/** Convention by model id, for adapters that serve many vendors' models. */
export function modelSpace(model: string): CoordinateSpace {
  const lower = model.toLowerCase()
  // Qwen3-VL uses relative coordinates. Qwen2.5-VL uses pixels.
  const name = lower.split('/').pop() ?? lower
  if (/^qwen3-vl(?:$|[:-])/.test(name)) return NORM1000
  return lower.includes('gemini') ? NORM1000 : PIXELS
}
