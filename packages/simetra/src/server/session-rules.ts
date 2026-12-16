import { SESSION_CLAIMS_SETTING } from "simetra/model"

/**
 * Одна таблиця правил для керування транзакцією й сесійним станом у SQL
 * (Р-368-13). Її читають відправник оболонки (`shellDefect`) і обидва статичні
 * стражі (`server-sources.test.ts`, `db/role-switch.test.ts`): власного
 * переліку голів, дієслів чи налаштувань у них немає, тож вони не розходяться.
 * Перелік стражі закріплюють літералом у тесті — розширення змінює файл тесту.
 *
 * Текст оператора — рядок SQL; підстановка шаблону входить у нього як
 * `\uE000вираз\uE001` і розбору не підлягає (лапки й дужки всередині не
 * рахуються).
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

/** Перемикання ролі: `SET LOCAL ROLE` чи `set_config('role', …)`. */
export const ROLE_SWITCH_FORM = /set\s+local\s+role\b|set_config\s*\(\s*'role'/i

/**
 * Сталі налаштувань, дозволені підстановкою першим аргументом `set_config` у
 * вихідному коді (страж `role-switch.test.ts`).
 */
export const SETTING_CONSTANTS: readonly string[] = [
  "SESSION_CLAIMS_SETTING",
  "COMMAND_SETTING",
  "NUMBER_PREFIX_SETTING",
  "RIGHTS_MAINTENANCE_SETTING",
  // Тригер підсумків пише множину, а DB-тест підсумків її скидає (регістри
  // «Тригер підсумків»).
  "TOUCHED_KEYS_SETTING",
]

/** Імена, які оболонка експортує лише для тестів: продовий код їх не бере. */
export const TEST_ONLY_NAMES: readonly string[] = ["readSetupStatement"]

/** Чи є голова оператора керуванням транзакцією чи сесійним станом. */
export function isShellHead(head: string): boolean {
  return TX_HEAD.test(head) || SESSION_HEAD.test(head)
}

/** Куди йти після відкриваючої лапки чи підстановки: яким знаком вона закривається. */
function closerOf(ch: string | undefined): string | undefined {
  if (ch === "'" || ch === '"') return ch
  if (ch === SUBSTITUTION_OPEN) return SUBSTITUTION_CLOSE
  return undefined
}

/**
 * Голова тексту й голова після кожного `;` поза лапками, без пробілів і
 * коментарів на початку.
 */
export function headsOf(text: string): string[] {
  const heads: string[] = []
  let closer: string | undefined
  let start = 0
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i]
    if (closer !== undefined) {
      if (ch === closer) closer = undefined
    } else if (closerOf(ch) !== undefined) closer = closerOf(ch)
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
export function setConfigCalls(text: string): (string[] | undefined)[] {
  const calls: (string[] | undefined)[] = []
  const re = /set_config\s*\(/gi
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
      } else if (closerOf(ch) !== undefined) closer = closerOf(ch)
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
export function badSetConfig(text: string): string[] {
  return setConfigCalls(text).flatMap((args) =>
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
  outlives: (name: string) => boolean
): string[] {
  let bare = ""
  let closer: string | undefined
  for (const ch of text) {
    if (closer !== undefined) {
      if (ch === closer) closer = undefined
      bare += " "
    } else if (closerOf(ch) !== undefined) {
      closer = closerOf(ch)
      bare += " "
    } else bare += ch
  }
  return [...bare.matchAll(/\b([a-z_][a-z0-9_$]*)\s*\(/gi)]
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
  outlives: (name: string) => boolean
): string[] {
  return [
    ...headsOf(text)
      .filter((h) => SESSION_HEAD.test(h))
      .map((h) => `session state: ${h.slice(0, 40)}`),
    ...outlivesCalls(text, outlives).map(
      (n) => `outlives the transaction: ${n}`
    ),
    ...badSetConfig(text).map((t) => `bad setting call: ${t}`),
  ]
}
