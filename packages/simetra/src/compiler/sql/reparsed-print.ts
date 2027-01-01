import { LEXEME } from "./lexeme"

interface Token {
  text: string
  start: number
  end: number
}

/** Лексеми, у яких дужки нічого не означають (`LEXEME`), і решта — по знаку. */
const TOKEN = new RegExp(`${LEXEME.source}|::|\\S`, "gu")

const PAIRS: Readonly<Record<string, string>> = { "(": ")", "[": "]" }

/**
 * Друк Postgres, де приведення над масивом `(ARRAY[a, b])::T[]` перенесено на
 * елементи: `ARRAY[(a)::T, (b)::T]`. Решта тексту — дослівно.
 *
 * Навіщо. Вираз `varchar IN (…)` Postgres зберігає з приведенням над масивом і
 * так його друкує, а парсер, читаючи цей друк, переносить приведення на
 * елементи (`transformArrayExpr`), тож база, відтворена з тексту, друкує другу
 * форму; далі друк сталий. Та сама умова на цілі й на копії мала б два тексти.
 * Тут — те саме правило парсера, зокрема вкладені масиви й довжина типу, тому
 * рівний результат означає рівний вираз після відтворення, а інша мітка,
 * порядок, оператор чи довжина лишаються різницею.
 *
 * Кожен розбір знімає одне приведення, тож подвійне `((ARRAY[…])::T[])::U[]`
 * міняє друк ще й на наступному колі: правило повторюється, доки є що міняти.
 *
 * Текст ведуть лексеми, а не дерево: двигун порівнює й виконує саме текст, а
 * зворотного друку з дерева немає. Що не доведено з тексту, лишається
 * дослівним, бо хибна відмова краща за зіпсований SQL:
 * - дужки не сходяться чи є коментар (у друку каталогу його немає, а кінця
 *   вкладеного коментаря `LEXEME` не знає);
 * - у переліку самі колонки чи виклики: елемент-масив парсер приводить до
 *   `T[]`, а значення — до `T`, і з `ARRAY[a, b]` не видно, що це. Досить
 *   одного елемента, чию форму видно: у масиві вони одного типу.
 */
export function reparsedPrint(text: string): string {
  if (!text.includes("ARRAY[")) return text
  for (let before = text; ;) {
    const after = distributeOnce(before)
    if (after === before) return after
    before = after
  }
}

function distributeOnce(text: string): string {
  const tokens: Token[] = [...text.matchAll(TOKEN)].map((m) => ({
    text: m[0],
    start: m.index,
    end: m.index + m[0].length,
  }))
  if (tokens.some((t) => /^(?:--|\/\*)/.test(t.text))) return text
  const closing = pairs(tokens)
  if (closing === undefined) return text

  const is = (i: number, value: string) => tokens[i]?.text === value
  const slice = (from: number, to: number) =>
    text.slice(tokens[from]!.start, tokens[to - 1]!.end)

  /** Чи `[from, to)` — саме `ARRAY[…]`. */
  const isArray = (from: number, to: number) =>
    is(from, "ARRAY") && is(from + 1, "[") && closing.get(from + 1) === to - 1

  /** Елементи `ARRAY[…]` з лексеми `array`: межі `[from, to)`. */
  const elementsOf = (array: number): [number, number][] => {
    const close = closing.get(array + 1)!
    const out: [number, number][] = []
    let from = array + 2
    for (let i = from; i <= close; i++) {
      if (i < close && closing.has(i)) i = closing.get(i)!
      else if (i === close || is(i, ",")) {
        if (i > from) out.push([from, i])
        from = i + 1
      }
    }
    return out
  }

  /**
   * Тип приведення від лексеми `from`: кінець назви (слова, крапки, модифікатор
   * у дужках — `character varying(10)`) і чи це масив.
   */
  const typeAt = (
    from: number
  ): { end: number; array: boolean } | undefined => {
    let end = from
    while (end < tokens.length && /^[\p{L}_"(.]/u.test(tokens[end]!.text))
      end = (is(end, "(") ? closing.get(end)! : end) + 1
    return end === from
      ? undefined
      : { end, array: is(end, "[") && is(end + 1, "]") }
  }

  /** Скільки вимірів має елемент `[from, to)`; з тексту не видно — `undefined`. */
  const dimensions = (from: number, to: number): number | undefined => {
    if (isArray(from, to)) return arrayDimensions(from)
    if (to - from === 1)
      return /^(?:\d|true$|false$)/.test(tokens[from]!.text) ? 0 : undefined
    // `<значення>::<тип>` до кінця елемента; значення — лексема чи дужки
    const value = (closing.get(from) ?? from) + 1
    const type = is(value, "::") ? typeAt(value + 1) : undefined
    if (type === undefined) return undefined
    if (!type.array) return type.end === to ? 0 : undefined
    // Тип масиву вимірів не каже: їх видно лише з масиву під приведенням
    return type.end + 2 === to && is(from, "(")
      ? arrayOnly(dimensions(from + 1, value - 1))
      : undefined
  }
  const arrayOnly = (n: number | undefined) => (n === 0 ? undefined : n)

  /** Виміри `ARRAY[…]` за першим елементом, чию форму видно. */
  const arrayDimensions = (array: number): number | undefined => {
    for (const [from, to] of elementsOf(array)) {
      const inner = dimensions(from, to)
      if (inner !== undefined) return inner + 1
    }
    return undefined
  }

  /** `(ARRAY[…])::T[]` з лексеми `i`. */
  const castAt = (
    i: number
  ): { type: string; depth: number; last: number } | undefined => {
    const close = is(i, "(") ? closing.get(i)! : undefined
    if (close === undefined || !isArray(i + 1, close)) return undefined
    if (!is(close + 1, "::")) return undefined
    const type = typeAt(close + 2)
    const depth = arrayDimensions(i + 1)
    return type?.array === true && depth !== undefined
      ? { type: slice(close + 2, type.end), depth, last: type.end + 1 }
      : undefined
  }

  /** `ARRAY[…]` з лексеми `array`, де приведено кожен елемент. */
  const distributed = (array: number, type: string, depth: number): string =>
    `ARRAY[${elementsOf(array)
      .map(([from, to]) => {
        if (depth === 1) return `(${rewrite(from, to)})::${type}`
        // Вкладений `ARRAY[…]` парсер приводить поелементно, а інший
        // елемент-масив — цілим
        return isArray(from, to)
          ? distributed(from, type, depth - 1)
          : `(${rewrite(from, to)})::${type}[]`
      })
      .join(", ")}]`

  /** Текст лексем `[from, to)` з перенесеними приведеннями. */
  const rewrite = (from: number, to: number): string => {
    let out = ""
    let copied = tokens[from]!.start
    for (let i = from; i < to; i++) {
      const cast = castAt(i)
      if (cast === undefined) continue
      out += text.slice(copied, tokens[i]!.start)
      out += distributed(i + 1, cast.type, cast.depth)
      copied = tokens[cast.last]!.end
      i = cast.last
    }
    return out + text.slice(copied, tokens[to - 1]!.end)
  }

  return (
    text.slice(0, tokens[0]!.start) +
    rewrite(0, tokens.length) +
    text.slice(tokens.at(-1)!.end)
  )
}

/** Позиція закритої дужки для кожної відкритої; не сходяться — `undefined`. */
function pairs(
  tokens: readonly Token[]
): ReadonlyMap<number, number> | undefined {
  const out = new Map<number, number>()
  const open: number[] = []
  for (const [i, { text }] of tokens.entries()) {
    if (text in PAIRS) open.push(i)
    else if (text === ")" || text === "]") {
      const start = open.pop()
      if (start === undefined || PAIRS[tokens[start]!.text] !== text)
        return undefined
      out.set(start, i)
    }
  }
  return open.length === 0 ? out : undefined
}
