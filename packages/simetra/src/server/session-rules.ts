import {
  COMMAND_SETTING,
  DOCUMENT_DAY_SETTING,
  NUMBER_PREFIX_SETTING,
  RIGHTS_MAINTENANCE_SETTING,
  SESSION_CLAIMS_SETTING,
  SIGNAL_MODE_SETTING,
  TOUCHED_KEYS_SETTING,
} from "simetra/model"

/**
 * Одна таблиця правил для керування транзакцією й сесійним станом у SQL
 * (server-transaction.md «Одна таблиця правил»). Її читають відправник
 * оболонки (`shellDefect`) і обидва статичні стражі (`server-sources.test.ts`,
 * `db/role-switch.test.ts`): власного
 * переліку голів, дієслів чи налаштувань у них немає, тож вони не розходяться.
 * Перелік стражі закріплюють літералом у тесті — розширення змінює файл тесту.
 *
 * Текст оператора — рядок SQL. Статичний страж джерел віддає текст шаблону з
 * підстановкою як `\uE000вираз\uE001` і вмикає `marked`: усередині маркерів
 * лапки й дужки не рахуються. Відправник у рантаймі `marked` не вмикає, тож
 * символ U+E000 у тексті оператора для нього — звичайний.
 */

/** Файл оболонки транзакції й файл порту бази в `src/server`. */
export const SHELL_FILE = "db-transaction.ts"
export const PORT_FILE = "port.ts"
/** Файл самої таблиці: називає налаштування й дієслова, щоб стражі їх судили. */
export const RULES_FILE = "session-rules.ts"

/** Початок і кінець підстановки шаблону в тексті оператора. */
export const SUBSTITUTION_OPEN = "\uE000"
export const SUBSTITUTION_CLOSE = "\uE001"

/** Керування транзакцією. */
export const TX_HEAD =
  /^(?:begin|start\s+transaction|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/i

/** Сесійний стан: усе, що переживає транзакцію (`SET LOCAL` — ні). */
export const SESSION_HEAD =
  /^(?:set(?!\s+local\b)|reset|discard|listen|prepare|declare|create\s+temp(?:orary)?)\b/i

/** Налаштування, яке ставить лише оболонка: claims сесії. */
export const SHELL_ONLY_SETTINGS: readonly string[] = [SESSION_CLAIMS_SETTING]

/**
 * Перемикання ролі сесії: `SET [LOCAL|SESSION] ROLE`, `RESET ROLE`. Без прапора
 * `g`: страж вихідного коду будує з нього `new RegExp(source, "gi")`.
 */
export const ROLE_FORM = /\b(?:re)?set\s+(?:local\s+|session\s+)?role\b/i

/** Виклик `set_config(` (пробіли перед дужкою дозволені); без прапора `g`. */
export const SET_CONFIG = /set_config\s*\(/i

/** Перші аргументи `set_config`, дозволені літералом у будь-якому файлі. */
export const ALLOWED_SETTINGS: readonly string[] = [
  "statement_timeout",
  "lock_timeout",
  "idle_in_transaction_session_timeout",
  "transaction_timeout",
  "search_path",
  "TimeZone",
  "bytea_output",
  "row_security",
  "jit",
  SESSION_CLAIMS_SETTING,
  COMMAND_SETTING,
  // Префікс номера ставить T3 разом із контекстом команди
  // (`docs/architecture/numbering.md` «Префікс»).
  NUMBER_PREFIX_SETTING,
  // День документа без часу — теж T3 і тим самим оператором: читає його тригер
  // моменту.
  DOCUMENT_DAY_SETTING,
  RIGHTS_MAINTENANCE_SETTING,
  // Режим злиття сигналів ставить і скидає T3 (`docs/architecture/realtime.md`
  // «Злиття»).
  SIGNAL_MODE_SETTING,
  // Множину зачеплених ключів пише тригер підсумків
  // (`docs/architecture/registers.md` «Тригер підсумків»).
  TOUCHED_KEYS_SETTING,
]

/**
 * Сталі налаштувань, дозволені підстановкою першим аргументом `set_config` у
 * вихідному коді (страж `role-switch.test.ts`).
 */
export const SETTING_CONSTANTS: readonly string[] = [
  "SESSION_CLAIMS_SETTING",
  "COMMAND_SETTING",
  "NUMBER_PREFIX_SETTING",
  "DOCUMENT_DAY_SETTING",
  "RIGHTS_MAINTENANCE_SETTING",
  // Тригер підсумків пише множину, а DB-тест підсумків її скидає (регістри
  // «Тригер підсумків»).
  "TOUCHED_KEYS_SETTING",
]

/**
 * Чи дозволений перший аргумент `set_config` у вихідному коді: `rest` — текст
 * після `set_config(` і пробілів. Літерал із `ALLOWED_SETTINGS` чи підстановка
 * сталої з `SETTING_CONSTANTS` (прямо, в лапках, через `literal(…)`).
 */
export function allowedSettingArg(rest: string): boolean {
  const named = /^'([^']*)'/.exec(rest)
  if (named !== null && ALLOWED_SETTINGS.includes(named[1]!)) return true
  const constants = SETTING_CONSTANTS.join("|")
  return new RegExp(
    `^('?\\$\\{(${constants})\\}'?|\\$\\{(literal|sqlLiteral)\\((${constants})\\)\\})\\s*,`
  ).test(rest)
}

/** Імена, які оболонка експортує лише для тестів: продовий код їх не бере. */
export const TEST_ONLY_NAMES: readonly string[] = ["readSetupStatement"]

/** Чи є голова оператора керуванням транзакцією чи сесійним станом. */
export function isShellHead(head: string): boolean {
  return TX_HEAD.test(head) || SESSION_HEAD.test(head)
}

/** Куди йти після відкриваючої лапки чи підстановки: яким знаком вона закривається. */
function closerOf(ch: string | undefined, marked: boolean): string | undefined {
  if (ch === "'" || ch === '"') return ch
  if (marked && ch === SUBSTITUTION_OPEN) return SUBSTITUTION_CLOSE
  return undefined
}

/**
 * Голова тексту й голова після кожного `;` поза лапками, без пробілів і
 * коментарів на початку.
 */
export function headsOf(text: string, marked = false): string[] {
  const heads: string[] = []
  let closer: string | undefined
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i]
    if (closer !== undefined) {
      if (ch === closer) closer = undefined
    } else if (closerOf(ch, marked) !== undefined) closer = closerOf(ch, marked)
    else if (ch === ";" || i === text.length) {
      heads.push(
        text.slice(start, i).replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "")
      )
      start = i + 1
    }
  }
  return heads
}

/**
 * Аргументи кожного виклику `set_config(` у тексті (пробіли перед дужкою
 * дозволені): `undefined` — дужки не закрито в цьому тексті.
 */
export function setConfigCalls(
  text: string,
  marked = false
): (string[] | undefined)[] {
  const calls: (string[] | undefined)[] = []
  const re = new RegExp(SET_CONFIG.source, "gi")
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const args: string[] = []
    let depth = 0
    let closer: string | undefined
    let cur = ""
    let closed = false
    for (let i = m.index + m[0].length; i < text.length; i++) {
      const ch = text[i]!
      if (closer !== undefined) {
        if (ch === closer) closer = undefined
      } else if (closerOf(ch, marked) !== undefined)
        closer = closerOf(ch, marked)
      else if (ch === "(") depth++
      else if (ch === ")" && depth === 0) {
        args.push(cur.trim())
        closed = true
        break
      } else if (ch === ")") depth--
      else if (ch === "," && depth === 0) {
        args.push(cur.trim())
        cur = ""
        continue
      }
      cur += ch
    }
    calls.push(closed ? args : undefined)
  }
  return calls
}

const LITERAL_OR_SUBSTITUTION = new RegExp(
  `^(?:'[^']*'|${SUBSTITUTION_OPEN}[^${SUBSTITUTION_CLOSE}]*${SUBSTITUTION_CLOSE})$`
)

/**
 * Виклики `set_config`, що порушують правило: першим аргументом має бути
 * літерал імені чи підстановка (не `$n`), третім — `true` (дія до кінця
 * транзакції). Рядок — початок тексту для повідомлення.
 */
export function badSetConfig(text: string, marked = false): string[] {
  return setConfigCalls(text, marked).flatMap((args) =>
    args !== undefined &&
    args.length === 3 &&
    LITERAL_OR_SUBSTITUTION.test(args[0]!) &&
    args[2] === "true"
      ? []
      : [text.slice(0, 80)]
  )
}

/**
 * Імена викликаних функцій класу «переживає транзакцію» (`outlivesTransaction`
 * компілятора): сесійні замки, зерно `random()`, останнє значення
 * послідовності. Лапки й підстановки в пошук не входять. Клас судить
 * `outlivesTransaction` компілятора (T1): T3 його не імпортує (чистота зони
 * `src/server`), тож предикат приходить від виклику — страж тесту.
 */
export function outlivesCalls(
  text: string,
  outlives: (name: string) => boolean,
  marked = false
): string[] {
  let bare = ""
  let closer: string | undefined
  for (const ch of text) {
    if (closer !== undefined) {
      if (ch === closer) closer = undefined
      bare += " "
    } else if (ch === "'" || (marked && ch === SUBSTITUTION_OPEN)) {
      closer = closerOf(ch, marked)
      bare += " "
    } else bare += ch
  }
  // Подвійні лапки — ідентифікатор, а не рядок: `"pg_advisory_lock"(1)` і
  // `pg_catalog."pg_advisory_lock"(1)` — той самий виклик.
  return [...bare.matchAll(/"?\b([a-z_][a-z0-9_$]*)"?\s*\(/gi)]
    .map((m) => m[1]!.toLowerCase())
    .filter(outlives)
}

/**
 * Порушення правил сесійного стану в тексті оператора: сесійна голова,
 * функція класу «переживає транзакцію», недозволений виклик налаштування.
 * Керування транзакцією — окремо (`TX_HEAD`).
 */
export function sessionDefects(
  text: string,
  outlives: (name: string) => boolean,
  marked = false
): string[] {
  return [
    ...headsOf(text, marked)
      .filter((h) => SESSION_HEAD.test(h))
      .map((h) => `session state: ${h.slice(0, 40)}`),
    ...outlivesCalls(text, outlives, marked).map(
      (n) => `outlives the transaction: ${n}`
    ),
    ...badSetConfig(text, marked).map((t) => `bad setting call: ${t}`),
  ]
}
