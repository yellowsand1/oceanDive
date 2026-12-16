/** Key names -> macOS virtual key codes (ANSI layout) and modifier flags.
 *
 * Port of freefall `act/keys.py`. Pure data, no platform imports, so the
 * parser and tests can use it anywhere.
 */

export const KEY_CODES: Record<string, number> = {
  // letters
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13,
  e: 14, r: 15, y: 16, t: 17, o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46,
  // digits
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '9': 25, '7': 26, '8': 28, '0': 29,
  // punctuation
  '=': 24, '+': 24, '-': 27, ']': 30, '[': 33, "'": 39, ';': 41, '\\': 42, ',': 43, '/': 44, '.': 47, '`': 50,
  // named keys
  return: 36, tab: 48, space: 49, delete: 51, escape: 53, forwarddelete: 117, home: 115, end: 119,
  pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126, help: 114, capslock: 57,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  volumeup: 72, volumedown: 73, mute: 74,
  // modifiers
  cmd: 55, shift: 56, option: 58, control: 59, fn: 63,
  rightcmd: 54, rightshift: 60, rightoption: 61, rightcontrol: 62,
}

export const ALIASES: Record<string, string> = {
  command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd', '⌘': 'cmd',
  rightwin: 'rightcmd', rightalt: 'rightoption', rightctrl: 'rightcontrol',
  alt: 'option', opt: 'option', '⌥': 'option', ctrl: 'control', ctl: 'control', '⌃': 'control',
  '⇧': 'shift', enter: 'return', ret: 'return', '↩': 'return', esc: 'escape',
  backspace: 'delete', bksp: 'delete', del: 'forwarddelete',
  pgup: 'pageup', pgdn: 'pagedown', page_up: 'pageup', page_down: 'pagedown',
  arrowleft: 'left', arrowright: 'right', arrowup: 'up', arrowdown: 'down',
  spacebar: 'space', minus: '-', equal: '=', equals: '=',
  comma: ',', period: '.', slash: '/', backslash: '\\', semicolon: ';', quote: "'",
  backtick: '`', grave: '`', plus: '+',
}

export const MODIFIER_FLAGS: Record<string, number> = {
  shift: 0x00020000,
  control: 0x00040000,
  option: 0x00080000,
  cmd: 0x00100000,
  fn: 0x00800000,
  rightshift: 0x00020000,
  rightcontrol: 0x00040000,
  rightoption: 0x00080000,
  rightcmd: 0x00100000,
}

export const MODIFIERS: ReadonlySet<string> = new Set(Object.keys(MODIFIER_FLAGS))

/**
 * Return the canonical key name, or null if unknown.
 *
 * On Windows the literal Delete key is forward delete while Backspace remains
 * `delete`, mirroring freefall's `sys.platform == "win32"` branch. Pass
 * `windows` to override the host platform for tests and session-level checks.
 */
export function normalizeKey(name: string, options: { windows?: boolean } = {}): string | null {
  const windows = options.windows ?? process.platform === 'win32'
  const k = name.trim().toLowerCase()
  if (!k) return null
  if (k.length === 1 && Object.hasOwn(KEY_CODES, k)) return k
  if (windows && k === 'delete') return 'forwarddelete'
  const aliased = ALIASES[k] ?? k
  return Object.hasOwn(KEY_CODES, aliased) ? aliased : null
}

/** "cmd+shift+t" -> ["cmd", "shift", "t"]; null if any key is unknown. */
export function parseCombo(combo: string, options: { windows?: boolean } = {}): string[] | null {
  const text = combo.trim()
  if (text === '+') return null
  let parts = text.replaceAll(' ', '').split('+')
  // "cmd++" means cmd and "+"; treat the empty trailing part as "+".
  if (parts.length > 0 && parts[parts.length - 1] === '' && text.endsWith('++')) {
    parts = [...parts.slice(0, -2), '+']
  }
  const keys: string[] = []
  for (const p of parts) {
    if (!p) return null
    const n = normalizeKey(p, options)
    if (n === null) return null
    keys.push(n)
  }
  return keys.length > 0 ? keys : null
}

/** Modifier flag bitmask for a set of keys. */
export function flagsFor(keys: Iterable<string>): number {
  let f = 0
  for (const k of keys) f |= MODIFIER_FLAGS[k] ?? 0
  return f
}
