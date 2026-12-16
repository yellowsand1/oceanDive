/** Instant commands: a small English grammar matched before any model call.
 * Port of freefall `instant.py`.
 *
 *     open <app or folder>       -> open "<name>"
 *     scroll up|down [N]         -> scroll X Y 0 DY   (N notches of 3 lines, default 3)
 *     scroll down a [full] page | page down | scroll up 2 pages | half a page
 *                                -> scroll X Y 0 DY   (a page is 85% of the frame height)
 *     next tab | previous tab    -> press control+tab | press control+shift+tab
 *     zoom in | zoom out         -> press cmd+= | press cmd+-   (ctrl on Windows and Linux)
 *     find | open the find bar | go back | go forward | reload | new tab | undo
 *     (and Spanish equivalents)  -> press cmd+f | cmd+[ | cmd+] | cmd+r | cmd+t | cmd+z
 *     press <key chord>          -> press <chord>
 *     click | double click | right click   -> at the pointer
 *     type <text>                -> type "<text>"
 *     again | a little more      -> within 15 s of a scroll: the same scroll
 *     another page | one more page -> the same scroll again within 15 s, else one page down
 *
 * A match becomes ordinary command lines. Anything else returns null and goes
 * to the model as before. No model, network or key is needed for a match.
 */

import { parseCombo } from './keys.ts'
import { MAX_TYPE_CHARS, quote } from './commands.ts'
import { instantLink, linkError } from './open-links.ts'
import { resolvePlatform } from './platforms.ts'
import { charLength } from './types.ts'
import { isPrintable, pyRepr, pyRound } from './util.ts'

export const REPEAT_WINDOW_S = 15.0
export const NOTCH_PX = 120 // one scroll notch: 3 lines of 40 px in screenshot space
export const DEFAULT_NOTCHES = 3
export const MAX_NOTCHES = 30
export const MAX_OPEN_CHARS = 60
export const PAGE_FRACTION = 0.85 // a page: this much of the frame height, so a little context stays
export const MAX_PAGES = 10
const MAX_LINK_CHARS = 200

/** Error raised when a matched instant command cannot run here; the message is for the user. */
export class InstantError extends Error {
  override readonly name = 'InstantError'
}

// Words that make a phrase a task for the model rather than an instant command.
const TASKY = /\b(and|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if)\b|[,;:!?]/i
const ARTICLE = /^(a|an|the|my|some|this|that|new)\b/i
const OPEN_NAME = /^[\p{L}\p{N}_ .'&+~/-]+$/u
const POLITE = /^(?:please\s+|hey\s+freefall[,\s]+|freefall[,\s]+|can you\s+|could you\s+)+/i
// For trailing words (also app, folder and key below), match only the last
// separator and strip the rest. On a miss, \s+ retries at every space in a run.
const PLEASE_SUFFIX = /\splease[.!]*$/i
const SCROLL = /^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d{1,3})(?:\s+(?:times|notches|steps|lines))?|\s+(a\s+(?:little\s+)?bit|a\s+little|a\s+lot|more))?$/i
const NUM_WORDS: Record<string, number> = { a: 1, one: 1, '1': 1, two: 2, three: 3, four: 4, five: 5 }
const PAGE_SCROLL = new RegExp(
  '^(?:scroll|go|move)\\s+(up|down)\\s+(?:by\\s+)?'
  + '(?:(half)\\s+(?:a\\s+|of\\s+a\\s+)?|(a|one|two|three|four|five|\\d{1,2})\\s+(?:full\\s+|whole\\s+|entire\\s+)?)'
  + '(?:page|screen)s?$',
  'i',
)
const PAGE_KEY = /^page\s+(up|down)$/i
const ANOTHER_PAGE = /^(?:another|one\s+more|next)\s+(?:full\s+)?(?:page|screen)$|^another(?:\s+one)?$/i
const TAB = /^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(next|previous|prev)\s+tab$/i
const ZOOM = /^zoom\s+(in|out)$/i
const CLICK = /^(?:(double|right)[\s-]+)?click(?:\s+(?:here|there|it|that))?$/i
// Common app shortcuts, English and Spanish, by exact phrasing only: anything
// longer ("find Jev on this page", "go back to the inbox") goes to the model.
// Each is one key chord, so nothing is typed and no text field is involved.
const SHORTCUT_PHRASES: ReadonlyArray<readonly [string, string]> = [
  ['find', String.raw`find|find\s+(?:on|in)\s+(?:this\s+|the\s+)?page|(?:open|show)\s+(?:the\s+)?find(?:\s+bar)?|search\s+(?:on\s+)?(?:this|the)\s+page|abr[ea]\s+(?:la\s+)?barra\s+de\s+b[uú]squeda|buscar\s+en\s+(?:la|esta)\s+p[aá]gina`],
  ['back', String.raw`(?:go\s+)?back|go\s+back\s+a\s+page|(?:ir\s+)?atr[aá]s|vuelve\s+atr[aá]s|volver(?:\s+atr[aá]s)?|regresar`],
  ['forward', String.raw`go\s+forward|(?:ir\s+)?adelante|avanzar`], // a bare "forward" could mean an email
  ['reload', String.raw`(?:reload|refresh)(?:\s+(?:the|this)\s+page)?|(?:recarga|recargar|actualiza|actualizar)(?:\s+(?:la|esta)\s+p[aá]gina)?`],
  ['new_tab', String.raw`(?:open\s+)?(?:a\s+)?new\s+tab|(?:abr[ea]\s+)?(?:una\s+)?nueva\s+pesta[nñ]a`],
  ['undo', String.raw`undo(?:\s+(?:that|it|this))?|deshac(?:er|e)(?:\s+eso)?`],
]
const SHORTCUT = new RegExp(
  '^(?:' + SHORTCUT_PHRASES.map(([name, rx]) => `(?<${name}>${rx})`).join('|') + ')$',
  'i',
)
// These keys mean something else outside a browser: cmd+r is Run in Xcode and
// Reply in Mail, cmd+[ outdents in code editors, cmd+t opens the Fonts panel
// in Mail, cmd+f finds in the source, not on a page. They run locally only
// when the app input goes to is a known browser; anywhere else the phrase goes
// to the model. Undo is global.
export const BROWSER_ONLY: ReadonlySet<string> = new Set(['find', 'back', 'forward', 'reload', 'new_tab'])
const BROWSER_NAMES: ReadonlySet<string> = new Set([
  'chrome', 'msedge', 'edge', 'arc', 'orion', 'zen', 'zen browser', 'duckduckgo', 'librewolf', 'waterfox',
  'floorp', 'vivaldi', 'sigmaos', 'dia', 'comet', 'thorium', 'yandex', 'whale', 'naver whale', 'epiphany',
  'gnome web', 'konqueror',
])
// Families with channels and editions: "Google Chrome Canary", "Firefox
// Developer Edition", "Safari Technology Preview", "Microsoft Edge Beta".
const BROWSER_FAMILY = /^(?:google\s+chrome|chromium|microsoft\s+edge|mozilla\s+firefox|firefox|safari|brave(?:\s+browser)?|opera)(?:\s.*)?$/

/** True when `app` (a reported or target app name) is a known web browser. */
export function isBrowser(app: string | null | undefined): boolean {
  if (typeof app !== 'string') return false
  const name = app.trim().toLowerCase().replace(/\.exe$/, '').trim()
  return BROWSER_NAMES.has(name) || BROWSER_FAMILY.test(name)
}

function shortcutKeys(name: string, platform: string | null | undefined): string[] {
  const mac = resolvePlatform(platform) === 'macos'
  if (name === 'back') return mac ? ['cmd', '['] : ['alt', 'left']
  if (name === 'forward') return mac ? ['cmd', ']'] : ['alt', 'right']
  const key = ({ find: 'f', reload: 'r', new_tab: 't', undo: 'z' } as Record<string, string>)[name]!
  return [mac ? 'cmd' : 'control', key]
}

const REPEAT = /^(?:(again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more)|((?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more))$/i

export type IntentKind = 'open' | 'scroll' | 'press' | 'click' | 'type' | 'repeat'

export interface Intent {
  kind: IntentKind
  text: string
  keys: string[]
  dx: number
  dy: number
  button: 'left' | 'right' | 'middle'
  count: number
  scale: number
  pages: number
}

function intent(kind: IntentKind, init: Partial<Intent> = {}): Intent {
  return {
    kind,
    text: '',
    keys: [],
    dx: 0,
    dy: 0,
    button: 'left',
    count: 1,
    scale: 1.0,
    pages: 0.0,
    ...init,
  }
}

function quoted(s: string): string | null {
  const t = s.trim()
  if (t.length >= 2 && t[0] === t[t.length - 1] && (t[0] === '"' || t[0] === "'" || t[0] === '“')) return t.slice(1, -1)
  if (t.length >= 2 && t[0] === '“' && t[t.length - 1] === '”') return t.slice(1, -1)
  return null
}

export interface InstantMatchOptions {
  /** (time, dx, dy) of the last scroll that ran in this session. */
  lastScroll?: readonly [number, number, number] | null
  now?: number | null
  platform?: string | null
  /** The app input goes to (target app, else frontmost app). */
  app?: string | null
}

function definedGroup(match: RegExpExecArray): string | null {
  const groups = match.groups ?? {}
  let found: string | null = null
  for (const [name, value] of Object.entries(groups)) {
    if (value !== undefined) found = name
  }
  return found
}

/**
 * The instant command `text` asks for, or null (send it to the model).
 *
 * `lastScroll` is (time, dx, dy) of the last scroll that ran in this session;
 * "again" and "a little more" match only within 15 s of it.
 */
export function match(text: string, options: InstantMatchOptions = {}): Intent | null {
  const { lastScroll = null, now = null, platform = null, app = null } = options
  if (typeof text !== 'string' || text.trim().includes('\n') || charLength(text) > MAX_TYPE_CHARS + 16) return null
  // Do this before stripping sentence punctuation: a final dot or ! may
  // belong to the address. Keep multi-part requests on the planner path.
  let request = text.trim().replace(POLITE, '')
  const please = PLEASE_SUFFIX.exec(request)
  if (please) request = request.slice(0, please.index).trimEnd().replace(/,+$/, '')
  const matchOpen = /^open\s+([\s\S]+)$/i.exec(request)
  if (matchOpen) {
    const rest = matchOpen[1]!
    const q = quoted(rest)
    if (q !== null || !/\s/.test(rest)) {
      const link = instantLink(q ?? rest)
      if (link) return intent('open', { text: link })
    }
  }
  let s = request.replaceAll('’', "'").replace(/[ .!]+$/, '').trim()
  if (!s) return null
  const low = s.toLowerCase()
  // Split the verb on any whitespace run, not just a literal space: pasted
  // or dictated text may carry a tab or nonbreaking space after the verb.
  const verbMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(s)
  if (verbMatch === null) return null
  const verb = verbMatch[1]!.toLowerCase()
  let rest = (verbMatch[2] ?? '').trim()

  // Quoted words are text to act on, never a shortcut ("search 'undo'").
  if (!/["'“”‘«»]/.test(s)) {
    const shortcutMatch = SHORTCUT.exec(low.replace(/^[¡¿]+/, '').trim())
    const name = shortcutMatch ? definedGroup(shortcutMatch) : null
    if (shortcutMatch && name !== null) {
      if (BROWSER_ONLY.has(name) && !isBrowser(app)) {
        // Not here, and not as anything else either: "open the find
        // bar" must not become `open "find bar"`.
        return null
      }
      return intent('press', { keys: shortcutKeys(name, platform) })
    }
  }

  if (verb === 'type' && rest) {
    const q = quoted(rest)
    let body: string
    if (q !== null) {
      body = q
    } else {
      // Unquoted: literal text only when it does not read like a task
      // ("type a reply to Anna" goes to the model; quote it to type it).
      body = rest
      if (ARTICLE.test(body) || TASKY.test(body)) return null
    }
    if (!body || charLength(body) > MAX_TYPE_CHARS || body.includes('\n') || !isPrintable(body)) return null
    return intent('type', { text: body })
  }

  if (verb === 'open' && rest) {
    let name = rest.replace(/^(the|my)\s+/i, '').trim()
    name = name.replace(/\s(app|application)$/i, '').trim()
    name = name.replace(/\sfolder$/i, '').trim()
    const words = name.split(/\s+/).filter((w) => w.length > 0)
    if (
      !name
      || charLength(name) > MAX_OPEN_CHARS
      || words.length > 4
      || !OPEN_NAME.test(name)
      || ARTICLE.test(name)
      || TASKY.test(name)
      || ['tab', 'window', 'it', 'this', 'that', 'up', 'a new tab', 'new tab'].includes(name.toLowerCase())
    ) {
      return null
    }
    return intent('open', { text: name })
  }

  let m = SCROLL.exec(low)
  if (m) {
    const sign = m[1] === 'down' ? 1 : -1
    let notches = DEFAULT_NOTCHES
    if (m[2]) {
      notches = Number(m[2])
      if (!(notches >= 1 && notches <= MAX_NOTCHES)) return null
    } else if (m[3]) {
      const word = m[3]
      notches = word.includes('lot') ? 8 : word === 'more' ? DEFAULT_NOTCHES : 1
    }
    return intent('scroll', { dy: sign * notches * NOTCH_PX })
  }

  m = PAGE_SCROLL.exec(low)
  if (m) {
    const sign = m[1] === 'down' ? 1 : -1
    if (m[2]) return intent('scroll', { pages: sign * 0.5 })
    const n = NUM_WORDS[m[3]!] ?? Number(m[3])
    if (!(n >= 1 && n <= MAX_PAGES)) return null
    return intent('scroll', { pages: sign * n })
  }

  m = PAGE_KEY.exec(low)
  if (m) return intent('scroll', { pages: m[1] === 'down' ? 1.0 : -1.0 })

  if (ANOTHER_PAGE.test(low)) {
    if (lastScroll !== null && now !== null) {
      const [t, dx, dy] = lastScroll
      if (now - t >= 0 && now - t <= REPEAT_WINDOW_S && (dx !== 0 || dy !== 0)) {
        return intent('repeat', { dx, dy })
      }
    }
    if (low.startsWith('another') && !low.includes('page') && !low.includes('screen')) {
      return null // a bare "another" means nothing without a scroll just before
    }
    return intent('scroll', { pages: 1.0 })
  }

  m = TAB.exec(low)
  if (m) {
    const keys = m[1] === 'next' ? ['control', 'tab'] : ['control', 'shift', 'tab']
    return intent('press', { keys })
  }

  m = ZOOM.exec(low)
  if (m) {
    const shortcut = resolvePlatform(platform) === 'macos' ? 'cmd' : 'control' // ctrl on Windows and Linux
    return intent('press', { keys: [shortcut, m[1] === 'in' ? '=' : '-'] })
  }

  if (verb === 'press' && rest) {
    let chord = rest.replace(/^(?:the\s+)/i, '')
    chord = chord.replace(/\s(key|keys)$/i, '').trim()
    const words = chord.replaceAll('+', ' ').split(/\s+/).filter((w) => w.length > 0)
    if (words.length === 0 || words.length > 5) return null
    const keys = parseCombo(words.join('+'))
    if (keys === null) return null
    return intent('press', { keys })
  }

  m = CLICK.exec(low)
  if (m) {
    const modifier = m[1]
    if (modifier === 'double') return intent('click', { count: 2 })
    if (modifier === 'right') return intent('click', { button: 'right' })
    return intent('click')
  }

  m = REPEAT.exec(low)
  if (m && lastScroll !== null && now !== null) {
    const [t, dx, dy] = lastScroll
    if (now - t >= 0 && now - t <= REPEAT_WINDOW_S && (dx !== 0 || dy !== 0)) {
      return intent('repeat', { dx, dy, scale: m[2] ? 0.5 : 1.0 })
    }
  }
  return null
}

/** `v` times `k`, at least one 40 px line, same direction. */
function scaled(v: number, k: number): number {
  if (!v) return 0
  return Math.sign(v) * Math.max(40, pyRound(Math.abs(v) * k))
}

/**
 * Command lines for `intent` on a frame of `width` x `height` pixels.
 *
 * `pointer` is the user's pointer in that frame's pixels, or null when it is
 * unknown or outside the frame. Scrolls land at the pointer when known (the
 * pointer then does not jump), else at the frame centre. A click needs the pointer.
 */
export function plan(
  target: Intent,
  width: number,
  height: number,
  pointer: readonly [number, number] | null = null,
): string[] {
  if (width <= 0 || height <= 0) throw new InstantError('no screen frame yet')
  let ptr = pointer
  if (ptr !== null && !(ptr[0] >= 0 && ptr[0] < width && ptr[1] >= 0 && ptr[1] < height)) ptr = null
  const [x, y] = ptr ?? [Math.floor(width / 2), Math.floor(height / 2)]
  const k = target.kind
  if (k === 'scroll') {
    let dy = target.dy
    if (target.pages) {
      dy = Math.sign(target.pages) * Math.max(NOTCH_PX, pyRound(Math.abs(target.pages) * height * PAGE_FRACTION))
    }
    return [`scroll ${x} ${y} ${target.dx} ${dy}`]
  }
  if (k === 'repeat') {
    return [`scroll ${x} ${y} ${scaled(target.dx, target.scale)} ${scaled(target.dy, target.scale)}`]
  }
  if (k === 'press') return ['press ' + target.keys.join('+')]
  if (k === 'type') return ['type ' + quote(target.text)]
  if (k === 'open') {
    const error = linkError(target.text)
    if (error) throw new InstantError(error)
    if (charLength(target.text) > MAX_LINK_CHARS) throw new InstantError(`open address exceeds ${MAX_LINK_CHARS} characters`)
    return ['open ' + quote(target.text)]
  }
  if (k === 'click') {
    if (ptr === null) {
      throw new InstantError(
        'Point at what to click, then hold the talk keys and say “click”: '
        + 'the pointer is not over the screen Freefall sees.',
      )
    }
    if (target.count === 2) return [`double ${x} ${y}`]
    return [`click ${x} ${y}` + (target.button === 'right' ? ' right' : '')]
  }
  throw new InstantError(`unknown instant command ${pyRepr(k)}`)
}

export interface FrameGeometry {
  width: number
  height: number
  meta: { region?: number[] | null; display?: number | null }
}

/**
 * Global Quartz point -> pixels of `frame`, or null when outside it.
 *
 * A cropped frame (target-app capture) carries `region` [x, y, w, h] in global
 * points; a whole-display frame maps through its display's origin and size.
 */
export function pointerInFrame(
  gx: number,
  gy: number,
  frame: FrameGeometry,
  displays: Record<string, { origin: [number, number]; width_pt: number; height_pt: number }>,
): [number, number] | null {
  if (!(Number.isFinite(gx) && Number.isFinite(gy))) return null
  const region = frame.meta.region
  let ox: number
  let oy: number
  let wPt: number
  let hPt: number
  if (Array.isArray(region) && region.length === 4 && region.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    ;[ox, oy, wPt, hPt] = region as [number, number, number, number]
  } else {
    const d = displays[String(frame.meta.display)]
    if (!d) return null
    try {
      ox = Number(d.origin[0])
      oy = Number(d.origin[1])
      wPt = Number(d.width_pt)
      hPt = Number(d.height_pt)
    } catch {
      return null
    }
  }
  if (!(wPt > 0 && hPt > 0)) return null
  const lx = gx - ox
  const ly = gy - oy
  if (!(lx >= 0 && lx < wPt && ly >= 0 && ly < hPt)) return null
  return [Math.trunc((lx * frame.width) / wPt), Math.trunc((ly * frame.height) / hPt)]
}
