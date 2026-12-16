/** URL rules for `open`, ported from freefall `open_links.py`.
 * No DNS, network calls or application lookup.
 */

import { isPrintable } from './util.ts'

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
// Never infer a web address from an absolute path or an application suffix.
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i

export const REFUSED = 'open_scheme_refused: use an HTTP or HTTPS link or a mailto draft'
export const INVALID = 'open_invalid_url: check the address and encode spaces as %20'

/** Recognize explicit schemes even when invalid, so the planner never retries them. */
export function instantLink(name: string): string | null {
  const host = name.split(/[/#?]/)[0] ?? ''
  const colon = host.indexOf(':')
  const domain = colon < 0 ? host : host.slice(0, colon)
  const port = colon < 0 ? '' : host.slice(colon + 1)
  const lower = domain.toLowerCase()
  // Preserve bundle identifiers and common local names such as Notes.app.
  let local = (lower.startsWith('com.') || lower.startsWith('org.') || lower.startsWith('net.') || lower.startsWith('io.'))
    && countChar(domain, '.') >= 2
  local = local || lower.endsWith('.app') || lower.endsWith('.exe') || lower.endsWith('.txt')
    || lower.endsWith('.md') || lower.endsWith('.pdf') || lower.endsWith('.docx') || lower.endsWith('.xlsx')
  if (!local && DOMAIN.test(domain) && (port === '' || /^[0-9]+$/.test(port))) return 'https://' + name
  if (SCHEME.test(name)) return name
  return null
}

function countChar(text: string, ch: string): number {
  let n = 0
  for (const c of text) if (c === ch) n += 1
  return n
}

/** Plain app and folder names are resolved by the client as before. */
export function linkError(name: string): string | null {
  const text = name.trim()
  if (!SCHEME.test(text)) return null
  const scheme = text.slice(0, text.indexOf(':')).toLowerCase()
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto') return REFUSED
  if (/[\s\\"<>]/.test(text) || /%(?![0-9a-fA-F]{2})/.test(text) || !isPrintable(unquote(text))) return INVALID
  const split = urlsplit(text)
  if (split === null) return INVALID
  if (scheme === 'mailto') {
    // Only ordinary draft fields. Never allow arbitrary mail-client options.
    if (text.slice(7).startsWith('//') || text.includes('#')) return INVALID
    if (!/^[^@/:,;?&%]+@[\p{L}\p{N}_.-]+$/u.test(split.path)) return INVALID
    if (split.query !== '' && split.query.split('&').some((field) => {
      const eq = field.indexOf('=')
      if (eq < 0) return true
      const key = field.slice(0, eq).toLowerCase()
      return key !== 'subject' && key !== 'body'
    })) return INVALID
    return null
  }
  const netloc = split.netloc
  if (netloc === '' || netloc.includes('@') || netloc.includes('%') || netloc.endsWith(':')) return INVALID
  const host = hostnameOf(netloc)
  if (host === null || host === '') return INVALID
  const port = portOf(netloc)
  if (port === 'invalid' || port === 0) return INVALID
  return null
}

interface UrlSplit {
  scheme: string
  netloc: string
  path: string
  query: string
}

/** Python's `urlsplit` for the shapes `open` accepts: returns null on malformed input. */
function urlsplit(text: string): UrlSplit | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/s.exec(text)
  if (m === null) return null
  return { scheme: (m[1] ?? '').toLowerCase(), netloc: m[2] ?? '', path: m[3] ?? '', query: m[4] ?? '' }
}

/** Hostname of a netloc; null when malformed (unbalanced brackets, empty host). */
function hostnameOf(netloc: string): string | null {
  if (netloc.startsWith('[')) {
    const close = netloc.indexOf(']')
    if (close < 0) return null
    const rest = netloc.slice(close + 1)
    if (rest !== '' && !rest.startsWith(':')) return null
    return netloc.slice(1, close).toLowerCase()
  }
  const colon = netloc.indexOf(':')
  if (colon < 0) return netloc.toLowerCase()
  const host = netloc.slice(0, colon)
  // A second colon without brackets is not a valid host:port pair.
  if (netloc.indexOf(':', colon + 1) >= 0) return null
  return host.toLowerCase()
}

/** Port as a number, `null` when absent, or `'invalid'` when Python's `url.port` would raise. */
function portOf(netloc: string): number | null | 'invalid' {
  let rest: string
  if (netloc.startsWith('[')) {
    const close = netloc.indexOf(']')
    if (close < 0) return 'invalid'
    rest = netloc.slice(close + 1)
    if (rest === '') return null
    if (!rest.startsWith(':')) return 'invalid'
  } else {
    const colon = netloc.indexOf(':')
    if (colon < 0) return null
    rest = netloc.slice(colon)
  }
  const portText = rest.slice(1)
  if (!/^[0-9]+$/.test(portText)) return 'invalid'
  const port = Number(portText)
  if (!Number.isFinite(port) || port < 0 || port > 65535) return 'invalid'
  return port
}

/** Python's `urllib.parse.unquote` (UTF-8, errors='replace'). */
function unquote(text: string): string {
  if (!text.includes('%')) return text
  const decoder = new TextDecoder('utf-8', { fatal: false })
  let out = ''
  let bytes: number[] = []
  const flush = (): void => {
    if (bytes.length > 0) {
      out += decoder.decode(new Uint8Array(bytes))
      bytes = []
    }
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '%' && i + 2 < text.length && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16))
      i += 3
      continue
    }
    flush()
    out += ch
    i += 1
  }
  flush()
  return out
}
