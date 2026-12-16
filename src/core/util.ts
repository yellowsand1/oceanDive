/** Small helpers shared by the ported freefall modules. */

/** Python's `str.isprintable()`: every character is printable or ASCII space. */
export function isPrintable(text: string): boolean {
  for (const ch of text) {
    if (ch === ' ') continue
    if (/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u.test(ch)) return false
  }
  return true
}

/** Python's `round()`: ties round to even, not away from zero. */
export function pyRound(value: number): number {
  const floor = Math.floor(value)
  const diff = value - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

/** True when `chars` (code points) contains every element of `subset`. */
export function isSubset<T>(subset: Iterable<T>, superset: Iterable<T>): boolean {
  const all = superset instanceof Set ? superset : new Set(superset)
  for (const item of subset) if (!all.has(item)) return false
  return true
}

/** True when both iterables hold the same members. */
export function setEquals<T>(a: Iterable<T>, b: Iterable<T>): boolean {
  const left = a instanceof Set ? a : new Set(a)
  const right = b instanceof Set ? b : new Set(b)
  if (left.size !== right.size) return false
  for (const item of left) if (!right.has(item)) return false
  return true
}

/** Intersection of two sets as a new Set. */
export function intersection<T>(a: Iterable<T>, b: Iterable<T>): Set<T> {
  const right = b instanceof Set ? b : new Set(b)
  const out = new Set<T>()
  for (const item of a) if (right.has(item)) out.add(item)
  return out
}

/** Error raised when an operation has no valid value; carries the reason. */
export class ValueError extends Error {
  override readonly name = 'ValueError'
}

/**
 * Python's `repr()` for a string, as used in `!r` format fields: single quotes
 * unless the text contains `'` and no `"`, with backslash escapes.
 */
export function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = quote
  for (const ch of text) {
    if (ch === '\\') out += '\\\\'
    else if (ch === quote) out += '\\' + quote
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else {
      const code = ch.codePointAt(0)!
      if (code < 0x20 || code === 0x7f) out += '\\x' + code.toString(16).padStart(2, '0')
      else if (code < 0x7f) out += ch
      else if (isPrintable(ch)) out += ch
      else if (code <= 0xff) out += '\\x' + code.toString(16).padStart(2, '0')
      else if (code <= 0xffff) out += '\\u' + code.toString(16).padStart(4, '0')
      else out += '\\U' + code.toString(16).padStart(8, '0')
    }
  }
  return out + quote
}

/** Python's `repr()` for a tuple of strings (what an f-string shows for it). */
export function pyTuple(items: readonly string[]): string {
  if (items.length === 1) return `(${pyRepr(items[0]!)},)`
  return `(${items.map(pyRepr).join(', ')})`
}
