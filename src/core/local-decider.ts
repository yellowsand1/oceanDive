/** Offline heuristic decider. No network, instant, deliberately conservative.
 * Port of freefall `decide/local.py`. Used as the fallback inside the safety
 * gate when no decider is configured or a remote decider times out.
 */

import { emptyAnswer, type Answer, type DecideOptions, type Decider, type Question } from './decide.ts'

// Unicode-aware word boundary: Python's `\b` on str operands is based on
// Unicode word characters; JavaScript's `\b` is ASCII-only.
const WB0 = String.raw`(?<![\p{L}\p{N}_])`
const WB1 = String.raw`(?![\p{L}\p{N}_])`

// Irreversible, high-risk actions only: sending (a form submit sends what was
// typed), deleting, paying, credentials (signing in sends them), leaving a
// list or a plan. Each word with the forms an instruction or a button uses.
const RISKY_WORDS =
  String.raw`send(?:s|ing)?|sent|submit(?:s|ting)?|submissions?|repl(?:y|ies|ying)|forward(?:s|ing)?|`
  + String.raw`publish(?:es|ing)?|post(?:s|ing)?|tweet(?:s|ing)?|delet(?:e|es|ing|ions?)|remov(?:e|es|ing|al)|`
  + String.raw`eras(?:e|es|ing|ure)|trash(?:es|ing)?|empty(?:ing)?\s+(?:the\s+)?trash|permanently|`
  + String.raw`uninstall(?:s|ing)?|format|rm\s+-rf|drop\s+table|buy(?:s|ing)?|purchas(?:e|es|ing)|pay(?:s|ing)?|`
  + String.raw`payments?|checkout|plac(?:e|es|ing)\s+(?:an?\s+|the\s+|your\s+)?orders?|order\s+now|transfer(?:s|ring)?|`
  + String.raw`wires?|passwords?|passcodes?|passphrases?|credentials?|(?:api|secret|private)\s+keys?|`
  + String.raw`unsubscrib(?:e|es|ing)|sign(?:s|ing)?[\s-]*in|log(?:s|ging)?[\s-]*in|logins?|resend(?:s|ing)?|`
  + String.raw`cancel(?:s|ing|ling)?\s+(?:my\s+|the\s+|your\s+)?(?:subscriptions?|membership|plan|account|order)`
const RISKY = new RegExp(`${WB0}(?:${RISKY_WORDS})${WB1}`, 'iu')

// Button names that back out of a dialog. A button in a dialog whose text is
// risky ("Delete Report 12? This cannot be undone.") asks unless it is one of
// these; a name that is itself risky ("Cancel subscription") still asks.
const BACKS_OUT_SOURCE =
  String.raw`^(?:cancel|no|not now|don['’]?t${WB1}.*|keep${WB1}.*|close|back|dismiss|never mind|`
  + String.raw`cancelar|cerrar|no|annuler|fermer|non|abbrechen|schließen|nein|fechar|não|`
  + String.raw`отмена|отменить|закрыть|нет|إلغاء|الغاء|إغلاق|اغلاق|لا|रद्द करें|रद्द|बंद करें|नहीं|`
  + String.raw`取消|关闭|關閉|否|キャンセル|閉じる|いいえ|취소|닫기|아니요|아니오)$`
export const BACKS_OUT = new RegExp(BACKS_OUT_SOURCE, 'iu')

const MILD = new RegExp(
  `${WB0}(?:save|download|install|accept|allow|share|invite|reply|forward|close|quit)${WB1}`, 'iu',
)

const IMPERATIVE = new RegExp(
  `${WB0}(?:open|search|click|go to|find|show|type|scroll|close|play|send|write|move|start|stop|`
  + `can you|could you|please|help me|let'?s|freefall)${WB1}`, 'iu',
)

// The same two lists in the languages the docs cover (es, fr, de, pt, ru with
// word boundaries; ar, hi, zh, ja, ko as plain substrings, since their words
// are not split by \b). More risk words only ever ask for more confirmations.
const RISKY_WORDS_I18N =
  'envía|enviar|envia|manda|mandar|borra|borrar|elimina|eliminar|compra|comprar|paga|pagar|publica|publicar|'
  + 'transfiere|transferir|suprimir|pago|contraseña|iniciar sesión|darse de baja|darme de baja|'
  + 'cancelar (?:la )?suscripción|realizar pedido|enviando|envío|envíos|eliminando|eliminación|borrando|'
  + 'pagando|pagos|comprando|contraseñas|suprime|suprimiendo|' // es
  + 'envoie|envoyer|supprime|supprimer|efface|effacer|achète|acheter|paie|paye|payer|publie|publier|transfère|'
  + 'transférer|virement|soumettre|retirer|paiement|mot de passe|se connecter|connexion|se désabonner|'
  + 'désabonner|se désinscrire|désinscrire|commander|valider la commande|envoyez|envoyant|envoi|supprimez|'
  + 'supprimant|suppression|payez|payant|paiements|achetez|achat|effacez|publiez|soumettez|mots de passe|'
  + 'connectez-vous|désabonnez-vous|' // fr
  + 'sende|senden|schick|schicke|schicken|lösche|löschen|kaufe|kaufen|bezahle|bezahlen|zahle|zahlen|'
  + 'veröffentliche|veröffentlichen|überweise|überweisen|absenden|abschicken|einreichen|entfernen|'
  + 'zahlung|passwort|kennwort|anmelden|einloggen|abbestellen|bestellen|zahlungspflichtig bestellen|'
  + 'sendet|versenden|versende|verschicken|löscht|löschung|kauft|kauf|bezahlung|zahlungen|passwörter|'
  + 'kennwörter|entferne|anmeldung|' // de
  + 'envie|apague|apagar|exclua|excluir|compre|pague|publique|transfira|senha|pagamento|'
  + 'finalizar compra|cancelar inscrição|enviando|envio|excluindo|exclusão|apagando|pagando|pagamentos|'
  + 'comprando|senhas|remover|removendo|' // pt
  + 'отправь|отправить|удали|удалить|купи|купить|оплати|оплатить|опубликуй|опубликовать|переведи|перевести|'
  + 'отправка|удаление|стереть|оплата|пароль|войти|вход|отписаться|заказать|оформить заказ|'
  + 'отправки|отправляю|отправлять|отправляет|отправьте|удаления|удаляю|удалять|удаляет|удалите|оплаты|'
  + 'оплачиваю|оплатите|покупка|покупки|купите|пароли|пароля|паролем|войдите|отпишитесь|отписка' // ru
const RISKY_I18N = new RegExp(`${WB0}(?:${RISKY_WORDS_I18N})${WB1}`, 'iu')
const RISKY_I18N_PLAIN = new RegExp(
  'أرسل|ارسل|احذف|امسح|اشتر|ادفع|انشر|حذف|إرسال|ارسال|دفع|شراء|نشر|إزالة|ازالة|حوالة|'
  + 'تحويل الأموال|تحويل الاموال|تحويل المبلغ|تحويل مالي|'
  + 'كلمة المرور|كلمات المرور|كلمة السر|تسجيل الدخول|إلغاء الاشتراك|الغاء الاشتراك|يرسل|ترسل|' // ar
  + 'भेज|हटा|मिटा|डिलीट|खरीद|भुगतान|सबमिट|जमा करें|पासवर्ड|'
  + 'लॉग इन|लॉगिन|साइन इन|सदस्यता रद्द|अनसब्सक्राइब|ऑर्डर करें|' // hi
  + '发送|删除|购买|付款|支付|发布|转账|提交|登录|登入|密码|退订|取消订阅|下单|移除|清空回收站|清空废纸篓|'
  + '發送|刪除|購買|轉帳|密碼|取消訂閱|' // zh
  + '送信|送って|削除|購入|支払|投稿|送金|提出|ログイン|サインイン|パスワード|配信停止|購読解除|登録解除|'
  + '注文する|注文を確定|注文確定|消去|' // ja
  + '보내|전송|삭제|구매|결제|게시|송금|제출|로그인|비밀번호|암호(?!화)|구독 취소|구독취소|수신 거부|수신거부|'
  + '주문하|주문 확정|지우기|제거|탈퇴|보냈|보낼|삭제하|구입|송신', // ko
  'iu',
)
const IMPERATIVE_WORDS_I18N =
  'abre|abrir|busca|buscar|haz clic|pulsa|escribe|muestra|cierra|encuentra|por favor|' // es
  + 'ouvre|ouvrir|cherche|écris|montre|va sur|ferme|trouve|s\'il te plaît|s\'il vous plaît|' // fr
  + 'öffne|öffnen|suche|klick|klicke|tippe|schreib|schreibe|zeig|zeige|geh zu|schließe|finde|bitte|' // de
  + 'abra|pesquise|busque|digite|escreva|mostre|vá para|feche|encontre|' // pt
  + 'открой|найди|нажми|напиши|введи|покажи|перейди|закрой|пожалуйста' // ru
const IMPERATIVE_I18N = new RegExp(`${WB0}(?:${IMPERATIVE_WORDS_I18N})${WB1}`, 'iu')
const IMPERATIVE_I18N_PLAIN = new RegExp(
  'افتح|ابحث|اضغط|انقر|اكتب|اعرض|اذهب|أغلق|من فضلك|' // ar
  + 'खोलो|खोलें|खोजो|खोजें|क्लिक|लिखो|लिखें|दिखाओ|दिखाएं|कृपया|' // hi
  + '打开|搜索|查找|点击|输入|显示|关闭|' // zh
  + '開いて|検索|探して|クリック|入力|表示|閉じて|ください|' // ja
  + '열어|검색|찾아|클릭|입력|보여|닫아|주세요', // ko
  'iu',
)

// Invisible characters an app (or a page) can put inside a word: zero-width
// space, joiners, word joiner, BOM, soft hyphen, and the other format marks.
const INVISIBLE = /[\u00ad\u034f\u061c\u115f-\u1160\u17b4-\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]/gu

// Cyrillic and Greek letters drawn like Latin ones: "Ѕеnd" (Cyrillic Ѕ, е)
// reads as Send. Applied to a second copy only, so Russian words still match
// as Russian.
const LOOKALIKES: Record<string, string> = {
  'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'з': '3', 'і': 'i', 'ї': 'i', 'ј': 'j', 'к': 'k', 'м': 'm', 'н': 'h',
  'о': 'o', 'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'ѕ': 's', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w', 'һ': 'h',
  'ӏ': 'l', 'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't',
  'υ': 'u', 'χ': 'x', 'ϲ': 'c', 'ϳ': 'j',
}
const LOOKALIKE_RE = new RegExp(`[${Object.keys(LOOKALIKES).join('')}]`, 'gu')

/** Python's `str.casefold()` for the characters where it differs from `toLowerCase()`. */
function caseFold(text: string): string {
  return text.toLowerCase().replaceAll('ß', 'ss').replaceAll('ς', 'σ')
}

/** The text as a reader sees it: NFKC, case folded, invisible characters dropped. */
export function normalize(text: string): string {
  return caseFold(text.normalize('NFKC').replace(INVISIBLE, ''))
}

/** The text without combining marks: "submi̇t" reads as submit. */
export function stripMarks(text: string): string {
  const decomposed = text.normalize('NFD')
  return decomposed.replace(/\p{Mn}/gu, '').normalize('NFC')
}

// Accented words that say something safe but read as a risk word once their
// marks are stripped: "pagó" (paid) is not "pago" (payment). Left out of the
// stripped copy only.
const MARKED_SAFE = new RegExp(`${WB0}pagó${WB1}`, 'gu')

export function translateLookalikes(text: string): string {
  return text.replace(LOOKALIKE_RE, (ch) => LOOKALIKES[ch] ?? ch)
}

/** `text` the four ways `risky` reads it: normalized, without combining marks, and both with lookalikes as Latin. */
export function readings(text: string): string[] {
  const n = normalize(text)
  const s = stripMarks(n)
  return [n, s, translateLookalikes(n), translateLookalikes(s)]
}

function matchRisk(text: string): boolean {
  return RISKY.test(text) || RISKY_I18N.test(text) || RISKY_I18N_PLAIN.test(text)
}

/**
 * A risk word in `text`, read four ways. An underscore is read as a space: it
 * is a word character, so the word boundary never found the word in an
 * accessibility id such as `send_button`.
 */
export function risky(text: string): boolean {
  const n = normalize(text).replaceAll('_', ' ')
  for (const t of [n, stripMarks(n.replace(MARKED_SAFE, ' '))]) {
    if (matchRisk(t) || matchRisk(translateLookalikes(t))) return true
  }
  return false
}

export function imperative(text: string): boolean {
  return IMPERATIVE.test(text) || IMPERATIVE_I18N.test(text) || IMPERATIVE_I18N_PLAIN.test(text)
}

/** Risk score on 0 .. levels-1. */
export function riskLevel(text: string, levels = 5): number {
  const top = levels - 1
  if (risky(text)) return top
  if (MILD.test(text)) return Math.max(1, Math.floor(top / 2))
  return 0
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])
}

/** Offline heuristic decider. No network, instant, deliberately conservative. */
export class LocalDecider implements Decider {
  readonly name = 'local'

  async decide(questions: Question[], options: DecideOptions = {}): Promise<Answer[]> {
    const { text = '' } = options
    const start = performance.now()
    const out: Answer[] = []
    for (const q of questions) {
      const a = emptyAnswer(q.name, q.kind, this.name)
      if (q.kind === 'predicate') {
        if (q.name === 'addressed_to_agent') {
          a.probability = imperative(text) ? 0.85 : 0.3
        } else if (q.name === 'needs_replan') {
          a.probability = 0.1
        } else {
          a.probability = 0.5
        }
      } else if (q.kind === 'choice') {
        const opts = q.options ?? []
        const textWords = words(text)
        const scores = opts.map((o) => {
          const optionWords = words(o)
          let shared = 0
          for (const w of textWords) if (optionWords.has(w)) shared += 1
          return shared + 0.01
        })
        const total = scores.reduce((s, v) => s + v, 0) || 1
        const probabilities: Record<string, number> = {}
        opts.forEach((o, idx) => {
          probabilities[o] = scores[idx]! / total
        })
        a.probabilities = probabilities
        let choice: string | null = null
        let best = -Infinity
        for (const o of opts) {
          const p = probabilities[o]!
          if (p > best) {
            best = p
            choice = o
          }
        }
        a.choice = opts.length > 0 ? choice : null
      } else {
        a.score = riskLevel(text, q.levels ?? 5)
      }
      a.latency_ms = performance.now() - start
      out.push(a)
    }
    return out
  }
}
