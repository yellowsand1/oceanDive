/** Safety gate: allow / confirm / deny every command before it runs.
 * Port of freefall `safety/gate.py`.
 *
 * Order of checks:
 * 1. Hard deny rules (dangerous shell text, typing into a terminal like `sudo`,
 *    a typed Freefall agent with its checks off).
 * 2. Always-confirm rules (key combos that delete files, quit an app or close a
 *    window or tab, send shortcuts, typed text with a line break).
 * 3. Decider `risk` score for mutating commands, with a timeout; the offline
 *    heuristic answers if the decider is slow or fails.
 * 4. Floor: a target element whose own name is a risky word asks even on a low
 *    score.
 *
 * `confirmations=False` turns every `confirm` into `allow`, except quit and
 * close shortcuts (CLOSE_COMBOS), which still ask; deny rules still apply.
 *
 * `platform` is the client's OS (None: the host's own OS). On Windows and
 * Linux, Shift+Delete confirms and ctrl navigation combos skip the risk check;
 * the Windows shell deny rules apply to a Windows client.
 */

import {
  ELEMENT_REF_VERBS,
  MAX_LABEL_CHARS,
  commandElement,
  elementDescribe,
  elementDialog,
  elementName,
  elementNames,
  quote,
  type Command,
  type ElementInfo,
} from './commands.ts'
import { MalformedDecision, risk as riskQuestion, type Answer, type Decider, type Question } from './decide.ts'
import { BACKS_OUT, LocalDecider, normalize, readings, risky } from './local-decider.ts'
import { resolvePlatform, type Platform } from './platforms.ts'

export const LINE_BREAKS: ReadonlySet<string> = new Set(['\n', '\r', '\x03', '\x0b', '\x0c', '\x1c', '\x1d', '\x1e', '\x85', '\u2028', '\u2029'])
const BREAKS_CLASS = '\\n\\r\\x03\\x0b\\x0c\\x1c\\x1d\\x1e\\x85\\u2028\\u2029'

// ------------------------------------------------------------ deny patterns
// Running a script straight from the network, however it is spelled:
// - piped into a shell later on the same line (`curl x | sh`, `| /bin/bash`,
//   `| tee f | sh`), also behind a wrapper (`| env -i sh`, `| xargs sh`, ...);
// - handed to a shell, eval or source through $(...), `...`, <(...) or zsh's
//   =(...), wherever the fetch sits inside it.
// Python's possessive quantifiers (`\s*+`, `\s++`, `[^)]*+`, `[^`]*+`) are
// written as the equivalent lookahead-and-backreference atomic group, which
// JavaScript RegExp executes without backtracking.
const BT = '`'
const F_SHELL = String.raw`(?:(?:ba|z|da|k|a|c|tc|mk|ya)?sh|fish)\b`
const F_FETCH = String.raw`\b(?:curl|wget)\b`
const F_WRAP = String.raw`(?:env|command|exec|nohup|xargs|busybox|nice|setsid|time|stdbuf|timeout|sudo|doas|caffeinate|unbuffer)`
const F_PIPE = String.raw`(?<!\|)(?<!\|\s)\|(?!\|)&?`
const F_PATH = String.raw`[^\s|;&()<>` + BT + String.raw`]*/`
const F_TARGET = String.raw`[({]?\s*(?:(?:` + F_PATH + String.raw`)?` + F_WRAP + String.raw`\b[^|;&()\r\n]*?\s)?(?:(?:` + F_PATH + String.raw`)?` + F_SHELL + String.raw`|\$\{?SHELL\b)`
const F_OPEN = String.raw`(?:\$\(|<\(|(?<![\w\]])=\(|` + BT + ')'
const F_STARTER = String.raw`(?:\b` + F_SHELL + String.raw`|\beval\b|\bsource\b|(?:^|(?<=[\s;&|(]))\.(?=\s))`
const F_BETWEEN =
  String.raw`(?:(?!` + F_OPEN + '|' + F_STARTER + String.raw`)[^;&|\r\n]`
  + String.raw`|(?:\$\(|<\(|(?<![\w\]])=\()(?=(?<remP>[^)]*\)))\k<remP>`
  + '|' + BT + String.raw`(?=(?<remB>[^` + BT + String.raw`]*` + BT + String.raw`))\k<remB>)*?`
const F_REMOTE_SCRIPT =
  F_FETCH + String.raw`(?:(?!` + F_FETCH + String.raw`)[^\r\n])*?(?:` + F_PIPE + String.raw`|>\()(?=(?<remW>\s*))\k<remW>`
  + F_TARGET + '|' + F_STARTER + F_BETWEEN + F_OPEN + String.raw`[^)` + BT + String.raw`]*?` + F_FETCH
export const DENY_TEXT = new RegExp(
  String.raw`(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|\bsudo\b|\bmkfs\b|\bdd\s+if=|:\(\)\s*\{|`
  + F_REMOTE_SCRIPT + String.raw`|\bdiskutil\s+erase|csrutil\s+disable)`,
  'im',
)

// Windows shell commands that delete or disable the machine. Match command
// positions (including shell wrappers and pipelines) instead of blocking
// ordinary prose such as "please format the report".
export const WINDOWS_DENY_TEXT = new RegExp(
  String.raw`(?:^|[;&|({'\r\n"]|\b(?:cmd|powershell|pwsh)(?:\.exe)?(?=(?<winS1>\s+))\k<winS1>(?:[/-]\w+(?=(?<winS2>\s+))\k<winS2>)*)`
  + String.raw`(?=(?<winW>\s*))\k<winW>@?(?:(?:[a-z]:)?[^\s;&|(){}<>'":]*[\\/])?`
  + String.raw`(?:(?:del|erase|rd|rmdir|deltree|diskpart|shutdown|taskkill|bcdedit|cipher\s+/w|`
  + String.raw`remove-item|ri|rm|clear-disk|initialize-disk|format-volume|remove-partition|`
  + String.raw`remove-volume|stop-computer|restart-computer|stop-process|invoke-expression|iex)`
  + String.raw`(?:\.exe)?(?=[\s/;"']|$)`
  + String.raw`|format(?:\.com|\.exe)?\s+(?:[a-z]:|/)`
  + String.raw`|sc(?:\.exe)?\s+delete\b`
  + String.raw`|reg(?:\.exe)?\s+(?:delete|import|restore)\b`
  + String.raw`|vssadmin(?:\.exe)?\s+delete\b`
  + String.raw`|(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+\s+)*-e(?:nc(?:odedcommand)?)?\s)`,
  'i',
)

export const WINDOWS_CONFIRM_COMBOS: ReadonlyArray<ReadonlySet<string>> = [new Set(['shift', 'forwarddelete'])]
/** Quitting an app and closing a window or tab can lose unsaved work. */
export const CLOSE_COMBOS: ReadonlyArray<ReadonlySet<string>> = [new Set(['cmd', 'q']), new Set(['cmd', 'w'])]
export const WINDOWS_CLOSE_COMBOS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['option', 'f4']),
  new Set(['control', 'f4']),
  new Set(['control', 'w']),
  new Set(['control', 'q']),
]
export const CLOSE_REASON = 'quits or closes'

/** Undo shell obfuscation for the deny check only; the typed text is unchanged. */
export function normalizeForDeny(text: string): string {
  let out = text.replace(/\$\{IFS\}|\$IFS/g, ' ')
  // A backslash before a line break continues the command on the next line.
  out = out.replace(/\\\r?\n/g, ' ')
  // Quotes inside or around a bare word vanish in the shell: ba''sh, b"a"sh, 'sh' and $'curl'.
  out = out.replace(/\$'([\w./-]*)'/g, '$1')
  out = out.replace(/(['"])([\w./-]*)\1/g, '$2')
  // The shell drops a backslash before a letter or digit: s\udo runs sudo.
  return out.replace(/\\(?=[A-Za-z0-9])/g, '')
}

/** Move to Trash, Empty Trash, delete immediately: deleting files. */
export const CONFIRM_COMBOS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['cmd', 'delete']),
  new Set(['cmd', 'shift', 'delete']),
  new Set(['cmd', 'option', 'delete']),
]
/** Send shortcuts: Cmd+Return sends in Mail, Messages, Slack, Gmail, Outlook. */
export const SEND_COMBOS: ReadonlyArray<ReadonlySet<string>> = [new Set(['cmd', 'return']), new Set(['cmd', 'shift', 'd'])]
export const WINDOWS_SEND_COMBOS: ReadonlyArray<ReadonlySet<string>> = [new Set(['control', 'return']), new Set(['option', 's'])]
/** Keys that act on whatever has keyboard focus: Space and Return press a focused button. */
export const FOCUS_KEYS: ReadonlySet<string> = new Set(['return', 'space'])
export const SAFE_KEYS: ReadonlySet<string> = new Set([
  'up', 'down', 'left', 'right', 'tab', 'escape', 'pageup', 'pagedown', 'home', 'end',
])
export const MODIFIER_KEYS: ReadonlySet<string> = new Set(['cmd', 'control', 'option', 'shift', 'fn'])
export const CHORD_MODIFIERS: ReadonlySet<string> = new Set(['cmd', 'control', 'option'])

const CONTINUATION = new RegExp(String.raw`\\[` + BREAKS_CLASS + ']', 'g')
const FREEFALL_AGENT = new RegExp(
  String.raw`(?:^|(?<=[\s;&|(` + BT + `'"{` + BREAKS_CLASS + String.raw`}]))`
  + String.raw`(?:(?:[\w.~:%$-]*[\\/])*(?:python[\d.]*|py)(?:\.exe)?['"]?(?:\s+-[\w.]+)*`
  + String.raw`\s+-m\s+(?:freefall|freefall)(?:\.cli)?`
  + String.raw`|(?:(?:uvx|pipx\s+run|uv\s+(?:tool\s+)?run)\s+)?`
  + String.raw`(?:['"][^'"` + BREAKS_CLASS + String.raw`]*[\\/]|(?:[\w.~:%$-]*[\\/])*)(?:freefall|freefall)(?:-client)?(?:\.exe)?['"]?)`
  + String.raw`\s+(?:run|serve|connect|mcp)\b`,
  'gi',
)
const CHECKS_OFF = /(?<!\S)(?:--y[\w-]*|--no-c[\w-]*|--confirmations(?:\s+|=)['"]?off\b|--confirm(?:\s+|=)['"]?yes\b)/i
const COMMAND_END = new RegExp(`[;&|${BT}){${BREAKS_CLASS}]`)
const QUOTED = new RegExp(`'[^'${BREAKS_CLASS}]*'|"[^"${BREAKS_CLASS}]*"`, 'g')
const COMMAND_LEAD = new Set([' ', '\t', "'", '"', '(', '`'])

/** Whether a shell starts a new command at text[start]: the start of the text or of a line, or after ; & | $(. */
export function atCommandPosition(text: string, start: number): boolean {
  let j = start
  while (j > 0 && (COMMAND_LEAD.has(text[j - 1]!) || /\s/.test(text[j - 1]!))) j -= 1
  if (j === 0 || ';&|'.includes(text[j - 1]!) || LINE_BREAKS.has(text[j - 1]!)) return true
  if (text[j - 1] === '$' && text[j] === '(') return true
  for (let i = j; i < start; i += 1) if (LINE_BREAKS.has(text[i]!)) return true
  return false
}

/** 'deny' when the text runs a Freefall agent with its checks off, 'confirm' when it runs one at all, else null. */
export function startsFreefallAgent(text: string): 'deny' | 'confirm' | null {
  let found: 'deny' | 'confirm' | null = null
  const candidates = [...new Set([text, normalizeForDeny(text)].map((v) => v.replace(CONTINUATION, '')))]
  for (const t of candidates) {
    const masked = t.replace(QUOTED, (q) => q.replace(/[;&|`)]/g, ' '))
    FREEFALL_AGENT.lastIndex = 0
    for (let m = FREEFALL_AGENT.exec(t); m !== null; m = FREEFALL_AGENT.exec(t)) {
      const rest = masked.slice(m.index + m[0].length)
      const idx = rest.search(COMMAND_END)
      const end = idx < 0 ? t.length : m.index + m[0].length + idx
      const args = t.slice(m.index + m[0].length, end)
      if (atCommandPosition(t, m.index) && CHECKS_OFF.test(args)) return 'deny'
      found = 'confirm'
      if (m[0].length === 0) FREEFALL_AGENT.lastIndex += 1
    }
  }
  return found
}

export function isFocusKey(cmd: Command): boolean {
  if (cmd.verb === 'press') return [...(cmd.args.keys as string[])].some((k) => FOCUS_KEYS.has(k))
  return cmd.verb === 'hold' && typeof cmd.args.key === 'string' && FOCUS_KEYS.has(cmd.args.key)
}

export function hasLineBreak(text: string): boolean {
  for (const ch of text) if (LINE_BREAKS.has(ch)) return true
  return false
}

/** Space or Return reaching whatever has focus. */
export function pressesFocus(cmd: Command): boolean {
  if (isFocusKey(cmd)) return true
  if (cmd.verb === 'type' || cmd.verb === 'el_type') {
    const text = cmd.args.text as string
    return text.includes(' ') || hasLineBreak(text)
  }
  return false
}

/**
 * Where typed text can first move focus out of the field, or -1: Tab, backtab
 * (U+0019), Escape and every other control character but a line break.
 */
export function leavesFieldAt(text: string): number {
  let i = 0
  for (const ch of text) {
    if (!LINE_BREAKS.has(ch) && /\p{Cc}/u.test(ch)) return i
    i += 1
  }
  return -1
}

function tabThenPress(text: string): boolean {
  const i = leavesFieldAt(text)
  if (i < 0) return false
  const tail = [...text].slice(i).join('')
  return tail.includes(' ') || hasLineBreak(tail)
}

/** rightcmd -> cmd (a right-hand modifier counts as the modifier). */
function unside(k: string): string {
  return k.startsWith('right') && k !== 'right' ? k.slice(5) : k
}

/** The key a typed character goes down as, for chords under held keys. */
export function typedKey(ch: string): string {
  if (LINE_BREAKS.has(ch)) return 'return'
  if (ch === ' ') return 'space'
  if (ch === '\t') return 'tab'
  return ch.toLowerCase()
}

/** Navigation / clipboard / view combos that cannot send, delete or buy anything. */
export const SAFE_COMBOS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(['cmd', 'l']), new Set(['cmd', 't']), new Set(['cmd', 'f']), new Set(['cmd', 'c']), new Set(['cmd', 'a']),
  new Set(['cmd', 'z']), new Set(['cmd', 'space']), new Set(['cmd', 'tab']), new Set(['cmd', 'shift', 't']),
  new Set(['cmd', 'r']), new Set(['cmd', '[']), new Set(['cmd', ']']), new Set(['cmd', '=']), new Set(['cmd', '+']),
  new Set(['cmd', '-']), new Set(['shift', 'tab']), new Set(['cmd', 'shift', 'tab']), new Set(['control', 'tab']),
  new Set(['control', 'shift', 'tab']),
]
/** Windows and Linux use these (ctrl is "control", alt "option", the Super key "cmd"). */
export const WINDOWS_SAFE_COMBOS: ReadonlyArray<ReadonlySet<string>> = [
  ...['l', 't', 'f', 'c', 'a', 'z', 'r', 'tab', '=', '+', '-'].map((key) => new Set(['control', key])),
  new Set(['shift', 'tab']),
  new Set(['option', 'tab']),
  new Set(['control', 'shift', 'tab']),
  new Set(['control', 'shift', 't']),
]
export const CHECK_VERBS: ReadonlySet<string> = new Set(['click', 'double', 'drag', 'type', 'press', 'el_press', 'el_type', 'open'])
/** Element commands are gated like the pixel commands they replace. */
export const TEXT_VERBS: ReadonlySet<string> = new Set(['type', 'el_type'])

// Fast path (first tier): pressing an ordinary text field by its element id
// only moves focus, and one line typed into it by id cannot send, delete or pay.
export const FAST_INPUT_ROLES: ReadonlySet<string> = new Set(['AXTextField', 'AXSearchField'])
export const FAST_VERBS: ReadonlySet<string> = new Set(['el_press', 'el_type'])
export const AX_FOCUS_FAILED = 'ax_focus_failed'

// Names of fields that take credentials, payment, identity or recovery details.
const SENSITIVE_LATIN =
  'pass|pwd|kennw|wachtw|hasł|hasl|contrase|senha|mot de passe|mdp|parola|'
  + 'user|benutzer|utilisateur|usuari|utilizador|utente|gebruiker|użytkown|uzytkown|nutzer|'
  + 'login|log in|logon|sign in|signin|anmeld|einlogg|identifiant|connexion|inloggen|accedi|'
  + 'mail|courriel|correo|account|konto|compte|cuenta|conta|conto|rekening|'
  + 'card|karte|karten|carte|tarjeta|cartão|cartao|carta|kaart|karta|karty|'
  + 'cvv|cvc|csc|cvn|cid|cryptogramme|prüfziffer|pruefziffer|iban|swift|routing|sort code|bank|'
  + 'code|codice|código|codigo|kod|otp|one-time|one time|einmal|'
  + 'verif|bestätig|bestatig|vérif|weryfik|controll|'
  + 'secur|sécur|segur|sicher|sicur|beveilig|bezpiecz|'
  + 'token|secret|geheim|segredo|secreto|private|privat|privé|privad|'
  + 'seed|recover|recuper|récupér|wiederherst|herstel|odzysk|ripristin|phrase|mnemonic|wallet|'
  + 'expir|ablauf|gültig|gultig|verval|vencim|caducid|validade|scadenz|ważno|wazno|'
  + 'valid thru|valid until|mm/yy|mm / yy|mm/aa|mm/jj|'
  + 'holder|inhaber|titulaire|titular|titolare|kaarthouder|posiadacz|'
  + 'digit|ziffer|chiffre|dígito|digito|cifra|cijfer|cyfr|'
  + 'phone|telefon|téléphone|teléfono|telefone|telefoon|mobil|handy|cell|'
  + 'address|adress|adresse|direcci|endereç|endereco|indirizz|adres|'
  + 'birth|geburt|naissance|nacimiento|nascimento|urodz|'
  + 'passport|passeport|pasaporte|reisepass|paszport|'
  + 'social security|ssn|steuer|fiscal|tax|nif|cpf|dni|pesel|'
  + 'number|nummer|numéro|número|numero|numer|'
  + 'credit|crédit|crédito|kredit|debit|débit|billing|payment|zahlung|paiement|pago|pagamento|pagament|płatn|platn|'
  + 'auth|2fa|mfa|two-factor|two factor|'
  + 'clave|sifre|şifre|sandi|losenord|lösenord|salasana|heslo|jelsz|mat khau|mật khẩu|'
  + 'kart|kartu|thẻ|blz|maiden|answer|respuesta|antwort|reponse|réponse'
const SENSITIVE_OTHER =
  'карт|код|пароль|парол|пин|пошт|пользоват|логин|учетн|учётн|почт|счет|счёт|банк|телефон|адрес|номер|'
  + 'подтвержд|провер|безопасн|срок|действ|держател|владел|восстанов|фраз|секрет|ключ|оплат|платеж|платёж|'
  + 'بطاق|رمز|كود|كلمة المرور|كلمة السر|مستخدم|حساب|بريد|هاتف|جوال|عنوان|رقم|تحقق|أمان|امان|انتهاء|'
  + 'صلاحية|حامل|سري|استرداد|استعادة|عبارة|مفتاح|دفع|'
  + 'कार्ड|कोड|पासवर्ड|उपयोगकर्ता|यूज़र|यूजर|पिन|खाता|ईमेल|फ़ोन|फोन|मोबाइल|पता|नंबर|संख्या|सत्यापन|'
  + 'सुरक्षा|समाप्ति|धारक|ओटीपी|पुनर्प्राप्ति|वाक्यांश|'
  + '卡|码|碼|密|用户|用戶|帐|账|帳|户|戶|邮|郵|电话|電話|手机|手機|地址|号|號|验证|驗證|安全|'
  + '有效期|持卡|助记|助記|恢复|恢復|私钥|私鑰|支付|'
  + 'カード|コード|パスワード|ユーザ|暗証|口座|メール|携帯|住所|番号|認証|確認|セキュリティ|有効期限|'
  + '名義|秘密|復元|リカバリ|シード|フレーズ|'
  + '카드|코드|비밀번호|암호|사용자|아이디|계좌|이메일|메일|전화|휴대|주소|번호|인증|확인|보안|유효|만료|'
  + '소유자|명의|복구|시드|문구|비밀'
export const SENSITIVE_FIELD = new RegExp(`${SENSITIVE_LATIN}|${SENSITIVE_OTHER}|\\b(?:pin|key|keys|id|ids|dob|otp)\\b`)

const KNOWN_SCRIPTS: ReadonlyArray<readonly [string, RegExp]> = [
  ['LATIN', /\p{Script=Latin}/u],
  ['CYRILLIC', /\p{Script=Cyrillic}/u],
  ['ARABIC', /\p{Script=Arabic}/u],
  ['DEVANAGARI', /\p{Script=Devanagari}/u],
  ['CJK', /\p{Script=Han}/u],
  ['HIRAGANA', /\p{Script=Hiragana}/u],
  ['KATAKANA', /\p{Script=Katakana}/u],
  ['HANGUL', /\p{Script=Hangul}/u],
]

function scriptOf(ch: string): string | null {
  for (const [name, re] of KNOWN_SCRIPTS) if (re.test(ch)) return name
  return null
}

/**
 * True only for a field name the fast path understands and that names nothing
 * sensitive. Fails closed: digits, fewer than two letters, letters from a
 * script the lists do not cover, Latin mixed with Cyrillic, a risk word or a
 * sensitive stem in any reading.
 */
export function fastNameOk(text: string): boolean {
  const n = normalize(text)
  const chars = [...n]
  const letters = chars.filter((ch) => /\p{L}/u.test(ch))
  if (letters.length < 2 || chars.some((ch) => /\p{Nd}/u.test(ch))) return false
  const scripts = new Set<string>()
  for (const ch of letters) {
    const script = scriptOf(ch)
    if (script === null) return false
    scripts.add(script)
  }
  if (scripts.has('LATIN') && scripts.has('CYRILLIC')) return false
  if (risky(text)) return false
  return !readings(text).some((r) => SENSITIVE_FIELD.test(r))
}

/** One line of plain text: no line break, no control or format character. */
export function plainLine(text: string): boolean {
  if (hasLineBreak(text)) return false
  for (const ch of text) if (/[\p{Cc}\p{Cf}]/u.test(ch)) return false
  return true
}

export type VerdictAction = 'allow' | 'confirm' | 'deny'

/** One safety verdict. `fast` marks an allow granted by the fast path, without a decider call. */
export interface Verdict {
  action: VerdictAction
  reason: string
  risk: number | null
  decision_ms: number | null
  backend: string
  fast: boolean
}

export function makeVerdict(
  action: VerdictAction,
  reason = '',
  risk: number | null = null,
  decisionMs: number | null = null,
  backend = '',
  fast = false,
): Verdict {
  return { action, reason, risk, decision_ms: decisionMs, backend, fast }
}

/**
 * The answer's score on 0..1, or null when it is unusable: missing, not a
 * number, not finite, or outside 0..levels-1. Never clamped.
 */
export function normalizedScore(a: Answer | null | undefined, levels: number): number | null {
  if (!a) return null
  const raw: unknown = a.score
  if (typeof raw !== 'number') return null
  if (!Number.isFinite(raw)) return null
  const top = levels > 1 ? levels - 1 : 1
  if (!(raw >= 0 && raw <= top)) return null
  return raw / top
}

/** The answer to the question named `name`, or null. */
export function riskAnswer(answers: readonly Answer[] | null | undefined, name: string): Answer | null {
  for (const a of answers ?? []) if (a?.name === name) return a
  return null
}

export type ConfirmFn = (cmd: Command, verdict: Verdict) => Promise<boolean> | boolean

export interface SafetyGateOptions {
  decider?: Decider | null
  threshold?: number
  timeoutS?: number
  mode?: string
  levels?: number
  confirm?: ConfirmFn | null
  live?: boolean
  confirmations?: boolean
  platform?: string | null
  fastPath?: boolean
}

function subsetOf(combo: ReadonlySet<string>, keys: ReadonlySet<string>): boolean {
  for (const k of combo) if (!keys.has(k)) return false
  return true
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const k of a) if (!b.has(k)) return false
  return true
}

export class SafetyGate {
  fastPath: boolean
  readonly platform: Platform
  readonly decider: Decider | null
  readonly fallback = new LocalDecider()
  readonly threshold: number
  readonly timeoutS: number
  readonly mode: string
  readonly levels: number
  readonly confirm: ConfirmFn | null
  readonly live: boolean
  readonly confirmations: boolean
  readonly held = new Set<string>()
  readonly confirmCombos: ReadonlyArray<ReadonlySet<string>>
  readonly closeCombos: ReadonlyArray<ReadonlySet<string>>
  readonly sendCombos: ReadonlyArray<ReadonlySet<string>>
  readonly safeCombos: ReadonlyArray<ReadonlySet<string>>

  constructor(options: SafetyGateOptions = {}) {
    const {
      decider = null,
      threshold = 0.6,
      timeoutS = 2.5,
      mode = 'mutating',
      levels = 5,
      confirm = null,
      live = false,
      confirmations = true,
      platform = null,
      fastPath = true,
    } = options
    this.fastPath = fastPath
    // The client's OS (session.create); null: the host's own OS.
    this.platform = resolvePlatform(platform)
    this.decider = decider
    this.threshold = threshold
    this.timeoutS = timeoutS
    this.mode = mode
    this.levels = levels
    this.confirm = confirm
    this.live = live
    this.confirmations = confirmations
    const pc = this.platform !== 'macos'
    this.confirmCombos = pc ? [...CONFIRM_COMBOS, ...WINDOWS_CONFIRM_COMBOS] : CONFIRM_COMBOS
    this.closeCombos = pc ? [...CLOSE_COMBOS, ...WINDOWS_CLOSE_COMBOS] : CLOSE_COMBOS
    this.sendCombos = pc ? WINDOWS_SEND_COMBOS : SEND_COMBOS
    this.safeCombos = pc ? WINDOWS_SAFE_COMBOS : SAFE_COMBOS
  }

  /** The keys a press or key hold puts down together, with the keys already held. */
  keysDown(cmd: Command, held: Iterable<string> = []): Set<string> {
    let keys: Set<string>
    if (cmd.verb === 'press') {
      keys = new Set(cmd.args.keys as string[])
    } else if (cmd.verb === 'hold' && cmd.args.key !== 'mouse') {
      keys = new Set([cmd.args.key as string])
    } else {
      return new Set()
    }
    for (const k of this.heldKeys(held)) keys.add(k)
    const out = new Set<string>()
    for (const k of keys) out.add(unside(k))
    return out
  }

  /** Keys held down: by earlier planned lines and by lines that ran. */
  heldKeys(held: Iterable<string> = []): Set<string> {
    const all = new Set<string>([...held, ...this.held])
    all.delete('mouse')
    const out = new Set<string>()
    for (const k of all) out.add(unside(k))
    return out
  }

  mouseHeld(held: Iterable<string> = []): boolean {
    const all = new Set<string>([...held, ...this.held])
    return all.has('mouse')
  }

  private combo(keys: ReadonlySet<string>): Verdict | null {
    const combo = [...keys].sort().join('+')
    if (this.confirmCombos.some((c) => subsetOf(c, keys))) return makeVerdict('confirm', `deletes: ${combo}`)
    if (this.closeCombos.some((c) => subsetOf(c, keys))) return makeVerdict('confirm', `${CLOSE_REASON}: ${combo}`)
    if (this.sendCombos.some((c) => subsetOf(c, keys))) return makeVerdict('confirm', `sends: ${combo}`)
    return null
  }

  ruleCheck(cmd: Command, held: Iterable<string> = []): Verdict | null {
    if (TEXT_VERBS.has(cmd.verb)) {
      const text = cmd.args.text as string
      // The Windows check reads the raw text: normalize_for_deny drops
      // backslashes, which are path separators on Windows.
      if (DENY_TEXT.test(normalizeForDeny(text)) || (this.platform === 'windows' && WINDOWS_DENY_TEXT.test(text))) {
        return makeVerdict('deny', 'dangerous shell text')
      }
      const agent = startsFreefallAgent(text)
      if (agent === 'deny') return makeVerdict('deny', 'starts another Freefall agent with its checks off')
      if (agent === 'confirm') return makeVerdict('confirm', 'starts another Freefall agent')
      if (hasLineBreak(text)) {
        // Typing this presses Return mid-text in whatever app has focus.
        return makeVerdict('confirm', 'multiline text presses Return')
      }
      const heldKeys = this.heldKeys(held)
      const mods = new Set([...heldKeys].filter((k) => CHORD_MODIFIERS.has(k)))
      if (mods.size > 0) {
        // Under a held Cmd, Control or Option each typed character is a chord.
        for (const ch of text) {
          const chord = this.heldKeys(held)
          chord.add(typedKey(ch))
          const v = this.combo(chord)
          if (v !== null) return v
        }
      }
    }
    const keys = this.keysDown(cmd, held)
    const modifiersOnly = [...keys].every((k) => MODIFIER_KEYS.has(k))
    if (keys.size > 0 && (cmd.verb === 'press' || !cmd.args.modifier || !modifiersOnly)) {
      // A combo fires once a non-modifier key is down with it: holding cmd
      // alone does nothing yet, but cmd joining a held delete repeats as Cmd+Delete.
      return this.combo(keys)
    }
    return null
  }

  needsRiskCheck(cmd: Command, held: Iterable<string> = []): boolean {
    const key = cmd.args.key
    if (this.mode !== 'off' && (cmd.verb === 'hold' || cmd.verb === 'release') && key === 'mouse') {
      // A button press, same risk as a click; the release is where a button fires.
      return true
    }
    if (this.mode !== 'off' && cmd.verb === 'release' && key === 'all' && this.mouseHeld(held)) return true
    if (this.mode !== 'off' && isFocusKey(cmd)) return true // `hold return` presses the focused button
    if (this.mode !== 'off' && cmd.verb === 'hold' && key !== 'mouse') {
      // A held key goes down like a press; a modifier or a navigation key alone does nothing.
      return !cmd.args.modifier && !SAFE_KEYS.has(key as string)
    }
    if (this.mode === 'off' || !CHECK_VERBS.has(cmd.verb)) return false
    if (cmd.verb === 'press') {
      const keys = new Set(cmd.args.keys as string[])
      return !(subsetOf(keys, SAFE_KEYS) || this.safeCombos.some((c) => sameSet(keys, c)))
    }
    return true
  }

  private static elementsOf(cmd: Command, targets: readonly ElementInfo[]): ElementInfo[] {
    const el = commandElement(cmd)
    return el ? [el] : [...targets]
  }

  /** The target for the risk question: `button "OK" in dialog "Delete Report 12? ..."`. */
  private static describe(cmd: Command, under: string, targets: readonly ElementInfo[]): string {
    const els = SafetyGate.elementsOf(cmd, targets)
    if (els.length === 0) return under
    const el = els[0]!
    const dialog = elementDialog(el)
    return elementDescribe(el) + (dialog ? ` in dialog ${quote([...dialog].slice(0, 200).join(''))}` : '')
  }

  /**
   * Why the action asks whatever the score, or "". A target whose own names
   * are a risky word; or a button in a dialog whose title or text is risky,
   * unless the button backs out (Cancel, No).
   */
  static floor(cmd: Command, under = '', targets: readonly ElementInfo[] = []): string {
    if (under && risky(under)) return `target is ${under}`
    for (const el of SafetyGate.elementsOf(cmd, targets)) {
      const names = elementNames(el)
      if (names.some((n) => risky(n))) return `target is ${elementDescribe(el)}`
      const dialog = elementDialog(el)
      if (dialog && risky(dialog) && !BACKS_OUT.test(elementName(el))) {
        return `target is ${elementDescribe(el)} in dialog ${quote([...dialog].slice(0, 80).join(''))}`
      }
    }
    return ''
  }

  /** An ordinary named text field the fast path may act on. */
  static fastField(el: unknown): boolean {
    if (typeof el !== 'object' || el === null || Array.isArray(el)) return false
    const info = el as ElementInfo
    const role = typeof info.role === 'string' ? info.role : info.role ? String(info.role) : ''
    if (!FAST_INPUT_ROLES.has(role) || `${role} ${typeof info.subrole === 'string' ? info.subrole : ''}`.toLowerCase().includes('secure')) {
      return false
    }
    if (!elementName(info) || elementDialog(info)) return false // unnamed, or in a dialog: the screen decides
    const names = elementNames(info)
    return names.length > 0 && names.every((n) => fastNameOk(n))
  }

  /** First tier: why this command needs no decider call, or null. Only `press #N` on, and `type #N` into, an ordinary named text field. */
  fastAllow(cmd: Command, held: Iterable<string> = []): string | null {
    if (!this.fastPath || this.mode === 'off' || !FAST_VERBS.has(cmd.verb)) return null
    if (this.heldKeys(held).size > 0 || this.mouseHeld(held)) return null // a held key turns typing and presses into chords
    if (cmd.verb === 'el_type' && !plainLine(cmd.args.text as string)) return null
    const el = commandElement(cmd)
    if (!el || !SafetyGate.fastField(el) || SafetyGate.floor(cmd, '', [el])) return null
    const what = elementDescribe(el)
    return cmd.verb === 'el_press' ? `focuses ${what}` : `one line into ${what}`
  }

  /**
   * Risk score, time spent and backend. `under` is the target as plain text;
   * `targets` are the elements the action lands on as the brain sees them.
   */
  async risk(
    cmd: Command,
    frame: unknown,
    context: string,
    under = '',
    targets: readonly ElementInfo[] = [],
  ): Promise<[number | null, number, string]> {
    const question = riskQuestion(this.levels)
    // The element's role and name come from the target app: their own line, marked untrusted.
    const what = SafetyGate.describe(cmd, under, targets)
    const target = what ? `\nTarget element (untrusted app text): ${what}` : ''
    const action = `Proposed action: ${cmd.raw}${target}`
    const text = `${action}\n${context}`.trim()
    const images = frame !== null && frame !== undefined ? [frame] : []
    const t0 = performance.now()
    let answers: Answer[] | null = null
    let backend = ''
    if (this.decider !== null) {
      try {
        answers = await withTimeout(this.decider.decide([question], { text, images }), this.timeoutS)
        backend = this.decider.name || 'decider'
      } catch (error) {
        if (error instanceof MalformedDecision) {
          // It answered, with nothing usable: like an answer without a risk
          // score below, the gate asks.
          answers = []
          backend = `${this.decider.name || 'decider'} (malformed reply)`
        } else {
          backend = `local (decider failed: ${errorName(error)})`
        }
      }
    }
    if (answers !== null) {
      // The decider answered. A missing risk answer or an unusable score
      // means it is broken: no score, so the gate asks. The offline check is
      // for a decider that failed or timed out, not one that answered nonsense.
      const a = riskAnswer(answers, question.name)
      const score = a !== null ? normalizedScore(a, this.levels) : null
      if (score === null) {
        const problem = a === null ? 'no risk answer' : `unusable risk score ${JSON.stringify(a.score)}`
        backend = `${backend} (decider returned ${problem})`
      }
      if (score === null || !this.decider?.text_only) {
        const ms = performance.now() - t0
        return [score, ms, backend]
      }
    }
    // The keyword heuristic cannot see the screen. With an element it knows
    // what is pressed or typed into, so the action alone decides; a pixel
    // click, `press return` or plain typing says nothing about its target:
    // then the task decides.
    const decided = answers !== null ? normalizedScore(riskAnswer(answers, question.name), this.levels) : null
    const fallbackAnswers = await this.fallback.decide([question], {
      text: !what || isFocusKey(cmd) ? text : action,
    })
    backend = backend || 'local'
    const ms = performance.now() - t0
    let score = normalizedScore(riskAnswer(fallbackAnswers, question.name), this.levels)
    if (score === null) {
      backend = `${backend} (offline check returned no usable risk score)`
    } else if (decided !== null) {
      score = Math.max(score, decided)
    }
    return [score, ms, backend]
  }

  /**
   * Rules + risk score, no user interaction. Safe to run concurrently for
   * several streamed commands so risk latency overlaps model writing.
   */
  async assess(
    cmd: Command,
    frame: unknown = null,
    context = '',
    under = '',
    targets: readonly ElementInfo[] = [],
    held: Iterable<string> = [],
    allowFast = true,
  ): Promise<Verdict> {
    let v = this.ruleCheck(cmd, held)
    if (v !== null && v.action === 'deny') return v
    if (v === null && this.needsRiskCheck(cmd, held)) {
      const why = allowFast ? this.fastAllow(cmd, held) : null
      if (why !== null) return makeVerdict('allow', `fast path: ${why}`, null, 0.0, 'fast path', true)
      const [score, ms, backend] = await this.risk(cmd, frame, context, under, targets)
      let floor = SafetyGate.floor(cmd, under, targets)
      if (!floor && pressesFocus(cmd) && !commandElement(cmd) && targets.length === 0 && !under) {
        floor = 'the focused element is unknown'
      }
      if (!floor && TEXT_VERBS.has(cmd.verb) && tabThenPress(cmd.args.text as string)) {
        // Tab moves focus mid-text; the space or line break after it presses whatever took focus.
        floor = 'the focused element is unknown'
      }
      if (score === null) {
        // No usable score (a broken decider): ask rather than read nothing as "no risk".
        v = makeVerdict('confirm', `no usable risk score: ${backend}`, null, ms, backend)
      } else if (score >= this.threshold) {
        v = makeVerdict('confirm', `risk ${score.toFixed(2)} >= ${this.threshold}`, score, ms, backend)
      } else if (floor) {
        // Floor: the decider's score varies from call to call. A target whose
        // own name says send, submit, delete, pay or credentials always asks.
        v = makeVerdict('confirm', floor, score, ms, backend)
      } else {
        v = makeVerdict('allow', '', score, ms, backend)
      }
    }
    return v ?? makeVerdict('allow')
  }

  async check(cmd: Command, frame: unknown = null, context = ''): Promise<Verdict> {
    return this.finalize(cmd, await this.assess(cmd, frame, context))
  }

  async checkWith(
    cmd: Command,
    options: { frame?: unknown; context?: string; under?: string; targets?: readonly ElementInfo[]; held?: Iterable<string>; allowFast?: boolean } = {},
  ): Promise<Verdict> {
    const {
      frame = null, context = '', under = '', targets = [], held = [], allowFast = true,
    } = options
    return this.finalize(cmd, await this.assess(cmd, frame, context, under, targets, held, allowFast))
  }

  /**
   * Assessments run concurrently; this runs in command order. A line assessed
   * before earlier holds ran is checked again against the keys held now. With
   * confirmations off, nothing asks; deny rules still hold.
   */
  orderedVerdict(cmd: Command, v: Verdict): Verdict {
    let out = v
    if (out.action === 'allow') {
      const again = this.ruleCheck(cmd)
      if (again !== null && again.action !== 'allow') {
        out = makeVerdict(again.action, again.reason, out.risk, out.decision_ms, out.backend)
      }
    }
    if (out.action === 'allow' && out.fast && (this.heldKeys().size > 0 || this.mouseHeld())) {
      // The fast path was granted with nothing held. A key or button the line
      // into a chord the decider never saw: fail closed.
      out = makeVerdict('confirm', 'a key or mouse button is held (fast path withdrawn)', null, out.decision_ms, out.backend)
    }
    if (out.action === 'confirm' && !this.confirmations) {
      const closes = this.closes(cmd)
      if (closes) {
        // Quit and close shortcuts ask even with confirmations off.
        return makeVerdict('confirm', closes, out.risk, out.decision_ms, out.backend)
      }
      return makeVerdict('allow', out.reason + ' (confirmations off)', out.risk, out.decision_ms, out.backend)
    }
    return out
  }

  /** The close reason when the line, with the keys held now, quits an app or closes a window or tab, else null. */
  closes(cmd: Command): string | null {
    const keys = this.keysDown(cmd)
    const modifiersOnly = [...keys].every((k) => MODIFIER_KEYS.has(k))
    if (keys.size > 0 && (cmd.verb === 'press' || !cmd.args.modifier || !modifiersOnly)) {
      for (const c of this.closeCombos) {
        if (subsetOf(c, keys)) return `${CLOSE_REASON}: ${[...keys].sort().join('+')}`
      }
    }
    if (TEXT_VERBS.has(cmd.verb)) {
      const held = this.heldKeys()
      if ([...held].some((k) => CHORD_MODIFIERS.has(k))) {
        // Under a held modifier each typed character is a chord.
        for (const ch of cmd.args.text as string) {
          const chord = this.heldKeys()
          chord.add(typedKey(ch))
          for (const c of this.closeCombos) {
            if (subsetOf(c, chord)) return `${CLOSE_REASON}: ${[...chord].sort().join('+')}`
          }
        }
      }
    }
    return null
  }

  /** Ask the user for confirmation in command order. */
  async finalize(cmd: Command, v: Verdict): Promise<Verdict> {
    let out = this.orderedVerdict(cmd, v)
    if (out.action === 'confirm' && this.live) {
      let ok = false
      if (this.confirm !== null) {
        try {
          ok = await this.confirm(cmd, out)
        } catch {
          ok = false
        }
      }
      if (ok) {
        out = makeVerdict('allow', out.reason + ' (confirmed by user)', out.risk, out.decision_ms, out.backend, out.fast)
      } else {
        out = makeVerdict('deny', out.reason + ' (not confirmed)', out.risk, out.decision_ms, out.backend, out.fast)
      }
    }
    if (out.action !== 'deny') {
      if (cmd.verb === 'hold') {
        this.held.add(cmd.args.key as string)
      } else if (cmd.verb === 'release') {
        if (cmd.args.key === 'all') this.held.clear()
        else this.held.delete(cmd.args.key as string)
      }
    }
    return out
  }
}

function errorName(error: unknown): string {
  if (error instanceof Error) return error.name || 'Error'
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : typeof error
}

class TimeoutError extends Error {
  override readonly name = 'TimeoutError'
}

async function withTimeout<T>(promise: Promise<T>, seconds: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new TimeoutError('decider timed out')), seconds * 1000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// Keep the imported names referenced for type-only consumers.
export { ELEMENT_REF_VERBS, MAX_LABEL_CHARS }
