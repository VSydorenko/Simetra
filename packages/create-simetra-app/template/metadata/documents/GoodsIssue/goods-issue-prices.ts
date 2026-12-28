// Ціна рядка накладної — з регістра «Ціни товарів» на дату накладної. Одне
// правило на форму (`filling`) і на запис (`beforeWrite`): агент чи імпорт, який
// ціни не назвав, дістає ту саму. У документі ціна — його реквізит: пізніша
// зміна регістра її не міняє.
import {
  multiplyDecimals,
  type FillChange,
  type HookContext,
} from "simetra/model"

export type Line = Record<string, unknown>
type Reader = Pick<HookContext, "read" | "at">
/** Ціна товару за його id; товару без ціни на дату немає. */
type Prices = ReadonlyMap<string, unknown>
/** Дата документа, як вона стоїть у ньому: момент, день або нічого. */
type DocumentDate = string | null | undefined

/** Стільки товарів бере одне читання: довший перелік рантайм відхиляє. */
const BATCH = 200

/** Знаків після коми в ціні (`scale` реквізиту `price`). */
const SCALE = 2

const has = (line: Line, name: string) => Object.hasOwn(line, name)
// Id сервер порівнює без огляду на регістр літер
const idOf = (value: unknown) => String(value).toLowerCase()
export const keyOf = (line: Line) => idOf(line.ref)

/** Ціни товарів, чинні на дату; без права читати ціни — жодної. */
async function pricesOn(
  ctx: Reader,
  date: DocumentDate,
  products: readonly unknown[]
): Promise<Prices> {
  const ids = [
    ...new Set(products.flatMap((one) => (one == null ? [] : [idOf(one)]))),
  ]
  const at = ctx.at(date)
  const prices = new Map<string, unknown>()
  for (let from = 0; from < ids.length; from += BATCH) {
    const { rows } = await ctx.read({
      register: { kind: "InformationRegister", name: "ProductPrices" },
      source: { virtualTable: "sliceLast", at },
      where: {
        attribute: "product",
        op: "in",
        value: ids.slice(from, from + BATCH),
      },
      limit: BATCH,
    })
    for (const { product, price } of rows) prices.set(idOf(product), price)
  }
  return prices
}

/** Рядки з цінами товарів там, де просить `asks`; товар без ціни дає `null`. */
async function priced(
  ctx: Reader,
  date: DocumentDate,
  lines: readonly Line[],
  asks: (line: Line) => boolean
): Promise<Line[]> {
  const wanted = new Set(lines.filter(asks))
  if (wanted.size === 0) return [...lines]
  const prices = await pricesOn(
    ctx,
    date,
    [...wanted].map(({ product }) => product)
  )
  return lines.map((line) =>
    wanted.has(line)
      ? { ...line, price: prices.get(idOf(line.product)) ?? null }
      : line
  )
}

/** Новий документ: ціни там, де їх ще немає. */
export const openingPrices = (
  ctx: Reader,
  date: DocumentDate,
  lines: readonly Line[]
) =>
  priced(
    ctx,
    date,
    lines,
    ({ product, price }) => product != null && price == null
  )

/** Та сама ціна: `10.5` форми й `10.50` регістра, порожня й відсутня. */
const samePrice = (a: unknown, b: unknown): boolean => textOf(a) === textOf(b)
// Множення на 1 дає сталі знаки після коми
const textOf = (price: unknown) =>
  price == null ? null : multiplyDecimals(price as string, 1, SCALE)

/**
 * Після зміни товару чи дати. `changed` іде в порядку останньої зміни, тож ціна,
 * яку людина ввела чи стерла вже після вибору товару, лишається її. Після зміни
 * самої дати нову ціну дістає лише рядок, де стоїть ціна з регістра на попередню
 * дату: інша — введена людиною, зараз чи в попередньому відкритті документа.
 */
export async function changedPrices(
  ctx: Reader,
  date: DocumentDate,
  lines: readonly Line[],
  changed: readonly FillChange[]
): Promise<Line[]> {
  const placeOf = (line: Line, attribute: string) =>
    changed.findIndex(
      (change) =>
        change.section === "lines" &&
        change.attribute === attribute &&
        idOf(change.rowId) === keyOf(line)
    )
  const isTyped = (line: Line) =>
    placeOf(line, "price") > placeOf(line, "product")
  const isChosen = (line: Line) => {
    const product = placeOf(line, "product")
    if (product === -1) return false
    // Той самий товар вибрано ще раз: ціна вже його або введена людиною
    const { previous } = changed[product]!
    return previous == null || idOf(previous) !== idOf(line.product)
  }
  const moved = changed.find(
    ({ section, attribute }) => section === undefined && attribute === "date"
  )
  // Клітинки, яку людина ще набирає, форма не шле й відповіді в неї не бере.
  // Ціни нового рядка тоді немає зовсім, а збереженого — підставлено з бази
  const dated =
    moved?.previous === undefined
      ? []
      : lines.filter(
          (line) =>
            line.product != null &&
            has(line, "price") &&
            !isTyped(line) &&
            !isChosen(line)
        )
  const before =
    dated.length === 0
      ? new Map<string, unknown>()
      : await pricesOn(
          ctx,
          moved!.previous as DocumentDate,
          dated.map(({ product }) => product)
        )
  const stale = new Set(
    dated.filter(({ product, price }) =>
      samePrice(price, before.get(idOf(product)))
    )
  )
  return priced(
    ctx,
    date,
    lines,
    (line) => (!isTyped(line) && isChosen(line)) || stale.has(line)
  )
}

/**
 * Запис, у якому ціни рядка не названо. Збережена ціна належить збереженому
 * товару: інший товар у тому самому рядку бере свою. `null` — ціну стерто.
 */
export const writtenPrices = (
  ctx: Reader,
  date: DocumentDate,
  lines: readonly Line[],
  stored: ReadonlyMap<string, Line>
) =>
  priced(ctx, date, lines, (line) => {
    if (has(line, "price")) return false
    const before = stored.get(keyOf(line))
    return (
      before === undefined ||
      (has(line, "product") && idOf(line.product) !== idOf(before.product))
    )
  })
