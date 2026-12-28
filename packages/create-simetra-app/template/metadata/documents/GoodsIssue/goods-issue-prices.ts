// Ціна рядка накладної — з товару. Одне правило на форму (`filling`) і на запис
// (`beforeWrite`): агент чи імпорт, який ціни не назвав, дістає ту саму.
import type { FillChange, HookContext } from "simetra/model"

export type Line = Record<string, unknown>
type Reader = Pick<HookContext, "read">
type Prices = ReadonlyMap<string, unknown>

/** Стільки товарів бере одне читання: довший перелік рантайм відхиляє. */
const BATCH = 200

const has = (line: Line, name: string) => Object.hasOwn(line, name)
// Id сервер порівнює без огляду на регістр літер
const idOf = (value: unknown) => String(value).toLowerCase()
export const keyOf = (line: Line) => idOf(line.ref)

/** Ціни товарів, яких торкнулись рядки `lines`. */
async function productPrices(
  ctx: Reader,
  lines: readonly Line[]
): Promise<Prices> {
  const ids = [
    ...new Set(
      lines.flatMap(({ product }) => (product == null ? [] : [idOf(product)]))
    ),
  ]
  const prices = new Map<string, unknown>()
  for (let from = 0; from < ids.length; from += BATCH) {
    const { rows } = await ctx.read({
      object: { kind: "Catalog", name: "Product" },
      where: {
        attribute: "ref",
        op: "in",
        value: ids.slice(from, from + BATCH),
      },
      limit: BATCH,
    })
    for (const { ref, price } of rows) prices.set(idOf(ref), price)
  }
  return prices
}

/** Рядки з цінами товарів там, де просить `asks`; товар без ціни дає `null`. */
async function priced(
  ctx: Reader,
  lines: readonly Line[],
  asks: (line: Line) => boolean,
  productOf: (line: Line) => unknown = ({ product }) => product
): Promise<Line[]> {
  const wanted = new Set(lines.filter(asks))
  const prices = await productPrices(
    ctx,
    [...wanted].map((line) => ({ product: productOf(line) }))
  )
  return lines.map((line) =>
    wanted.has(line)
      ? { ...line, price: prices.get(idOf(productOf(line))) ?? null }
      : line
  )
}

/** Новий документ: ціни там, де їх ще немає. */
export const openingPrices = (ctx: Reader, lines: readonly Line[]) =>
  priced(ctx, lines, ({ product, price }) => product != null && price == null)

/**
 * Після зміни товару. `changed` іде в порядку останньої зміни: ціна, яку людина
 * ввела чи стерла вже після вибору товару, лишається її.
 */
export function changedPrices(
  ctx: Reader,
  lines: readonly Line[],
  changed: readonly FillChange[]
) {
  const placeOf = (line: Line, attribute: string) =>
    changed.findIndex(
      (change) =>
        change.section === "lines" &&
        change.attribute === attribute &&
        idOf(change.rowId) === keyOf(line)
    )
  return priced(ctx, lines, (line) => {
    const product = placeOf(line, "product")
    if (product === -1 || placeOf(line, "price") > product) return false
    // Той самий товар вибрано ще раз: ціна вже його або введена людиною
    const { previous } = changed[product]!
    return previous == null || idOf(previous) !== idOf(line.product)
  })
}

/**
 * Запис, у якому ціни рядка не названо. Збережена ціна належить збереженому
 * товару: інший товар у тому самому рядку бере свою. `null` — ціну стерто.
 */
export const writtenPrices = (
  ctx: Reader,
  lines: readonly Line[],
  stored: ReadonlyMap<string, Line>
) =>
  priced(
    ctx,
    lines,
    (line) => {
      if (has(line, "price")) return false
      const before = stored.get(keyOf(line))
      return (
        before === undefined ||
        (has(line, "product") && idOf(line.product) !== idOf(before.product))
      )
    }
  )
