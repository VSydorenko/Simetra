import { LEXEME } from "./lexeme"

interface Token {
  text: string
  start: number
  end: number
}

/** Лексеми, у яких дужки нічого не означають (`LEXEME`), числа й решта знаків. */
const TOKEN = new RegExp(`${LEXEME.source}|::|\\d[\\w.]*|\\S`, "gu")

/** Слова, якими назва типу триває після першого (`format_type`). */
const TYPE_WORDS =
  /^(?:varying|precision|with|without|time|zone|year|month|day|hour|minute|second|to)$/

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
 * Такий друк лишається дослівним. Досить одного елемента, чию форму видно, але
 * в кожному вкладеному масиві — свого: `ARRAY['a'::varchar]` і `ARRAY[va]` з
 * колонкою-масивом мають той самий тип.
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
   * Тип приведення від лексеми `from`: де кінчається його назва — зі схемою,
   * модифікатором у дужках і словами на зразок `with time zone` — і чи це масив.
   */
  const typeAt = (
    from: number
  ): { end: number; array: boolean } | undefined => {
    if (!/^[\p{L}_"]/u.test(tokens[from]?.text ?? "")) return undefined
    let end = from + 1
    while (is(end, ".")) end += 2
    while (is(end, "(") || TYPE_WORDS.test(tokens[end]?.text ?? ""))
      end = (closing.get(end) ?? end) + 1
    return { end, array: is(end, "[") && is(end + 1, "]") }
  }

  /** Чи елемент `[from, to)` — масив чи значення; не видно — `undefined`. */
  const shapeOf = (from: number, to: number): "array" | "value" | undefined => {
    if (isArray(from, to)) return "array"
    if (to - from === 1)
      return /^(?:\d|true$|false$)/.test(tokens[from]!.text)
        ? "value"
        : undefined
    // `<вираз>::<тип>` до кінця елемента; вираз — лексема чи дужки
    const after = (closing.get(from) ?? from) + 1
    const type = is(after, "::") ? typeAt(after + 1) : undefined
    if (type === undefined) return undefined
    if (type.array) return type.end + 2 === to ? "array" : undefined
    return type.end === to ? "value" : undefined
  }

  /** `(ARRAY[…])::T[]` з лексеми `i`: новий текст і остання лексема. */
  const castAt = (i: number): { out: string; last: number } | undefined => {
    const close = is(i, "(") ? closing.get(i)! : undefined
    if (close === undefined || !isArray(i + 1, close)) return undefined
    const type = is(close + 1, "::") ? typeAt(close + 2) : undefined
    if (type?.array !== true) return undefined
    const out = spread(i + 1, slice(close + 2, type.end))
    return out === undefined ? undefined : { out, last: type.end + 1 }
  }

  /** `ARRAY[…]` з лексеми `array`, де приведено кожен елемент. */
  const spread = (array: number, type: string): string | undefined => {
    const elements = elementsOf(array)
    const shape = elements
      .map(([from, to]) => shapeOf(from, to))
      .find((s) => s !== undefined)
    if (shape === undefined) return undefined
    const out: string[] = []
    for (const [from, to] of elements) {
      // Вкладений `ARRAY[…]` парсер приводить поелементно, а інший
      // елемент-масив — цілим
      if (isArray(from, to)) {
        const nested = spread(from, type)
        if (nested === undefined) return undefined
        out.push(nested)
        continue
      }
      // `CASE` друкується з нового рядка, і цей пропуск лишається в дужках
      const gap = text
        .slice(tokens[from - 1]!.end, tokens[from]!.start)
        .replace(is(from - 1, ",") ? /^ / : "", "")
      out.push(
        `(${gap}${rewrite(from, to)})::${type}${shape === "array" ? "[]" : ""}`
      )
    }
    return `ARRAY[${out.join(", ")}]`
  }

  /** Текст лексем `[from, to)` з перенесеними приведеннями. */
  const rewrite = (from: number, to: number): string => {
    let out = ""
    let copied = tokens[from]!.start
    for (let i = from; i < to; i++) {
      const cast = castAt(i)
      if (cast === undefined) continue
      out += text.slice(copied, tokens[i]!.start)
      out += cast.out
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
