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
 * Друк Postgres у формі, якої він набуде, коли базу відтворять з цього ж
 * тексту; далі друк сталий. Без цього та сама умова на цілі й на копії має два
 * тексти, і доказ копії відмовляє. Тут — два правила парсера, решта тексту
 * дослівна, тож рівний результат означає рівний вираз після відтворення:
 * - приведення над масивом переходить на елементи (`distributed`);
 * - `OR` чи `AND`, що стоїть першим операндом того самого оператора,
 *   зливається з ним (`flattened`).
 *
 * Обидві форми дає `IN`: перелік `varchar` — першу, кілька колонок у переліку —
 * другу. Кожен розбір знімає один шар, тож правила повторюються, доки є що
 * міняти.
 *
 * Текст ведуть лексеми, а не дерево: двигун порівнює й виконує саме текст, а
 * зворотного друку з дерева немає. Що не доведено з тексту, лишається
 * дослівним, бо хибна відмова краща за зіпсований SQL: дужки не сходяться чи є
 * коментар (у друку каталогу його немає, а кінця вкладеного коментаря `LEXEME`
 * не знає).
 */
export function reparsedPrint(text: string): string {
  if (!text.includes("ARRAY[") && !text.includes("((")) return text
  for (let before = text; ;) {
    const after = flattened(distributed(before))
    if (after === before) return after
    before = after
  }
}

interface Scan {
  tokens: readonly Token[]
  /** Позиція закритої дужки для кожної відкритої. */
  closing: ReadonlyMap<number, number>
}

function scan(text: string): Scan | undefined {
  const tokens: Token[] = [...text.matchAll(TOKEN)].map((m) => ({
    text: m[0],
    start: m.index,
    end: m.index + m[0].length,
  }))
  if (tokens.some((t) => /^(?:--|\/\*)/.test(t.text))) return undefined
  const closing = pairs(tokens)
  return closing === undefined ? undefined : { tokens, closing }
}

/**
 * `((a OR b) OR c)` → `(a OR b OR c)`, так само `AND`: парсер зливає лише
 * перший операнд (`makeOrExpr`, `makeAndExpr`), тож `(a OR (b OR c))` лишається
 * іншим виразом.
 */
function flattened(text: string): string {
  const read = scan(text)
  if (read === undefined) return text
  const { tokens, closing } = read
  const dropped = new Set<number>()
  for (const [outer] of closing) {
    const open = outer + 1
    const close = tokens[open]?.text === "(" ? closing.get(open)! : undefined
    const operator = close === undefined ? undefined : tokens[close + 1]?.text
    if (close === undefined || (operator !== "OR" && operator !== "AND"))
      continue
    // Підзапит у дужках — не операнд-перелік
    if (/^(?:SELECT|WITH|VALUES)$/.test(tokens[open + 1]!.text)) continue
    for (let i = open + 1; i < close; i++) {
      if (closing.has(i)) i = closing.get(i)!
      else if (tokens[i]!.text === operator) {
        dropped.add(open).add(close)
        break
      }
    }
  }
  let out = ""
  let from = 0
  for (const i of [...dropped].sort((a, b) => a - b)) {
    out += text.slice(from, tokens[i]!.start)
    from = tokens[i]!.end
  }
  return out + text.slice(from)
}

/**
 * `(ARRAY[a, b])::T[]` → `ARRAY[(a)::T, (b)::T]`, як `transformArrayExpr`,
 * зокрема вкладені масиви й довжина типу.
 *
 * У переліку можуть стояти самі колонки чи виклики: елемент-масив парсер
 * приводить до `T[]`, а значення — до `T`, і з `ARRAY[a, b]` не видно, що це.
 * Такий друк лишається дослівним. Досить одного елемента, чию форму видно: у
 * масиві вони одного типу.
 */
function distributed(text: string): string {
  if (!text.includes("ARRAY[")) return text
  const read = scan(text)
  if (read === undefined) return text
  const { tokens, closing } = read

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
  const spread = (array: number, type: string, depth: number): string =>
    `ARRAY[${elementsOf(array)
      .map(([from, to]) => {
        if (depth === 1) return `(${rewrite(from, to)})::${type}`
        // Вкладений `ARRAY[…]` парсер приводить поелементно, а інший
        // елемент-масив — цілим
        return isArray(from, to)
          ? spread(from, type, depth - 1)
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
      out += spread(i + 1, cast.type, cast.depth)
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
