import {
  defineObjectModule,
  type BeforeWriteContext,
  type FillResult,
  type HookContext,
  type PostingContext,
} from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { refuseShortage } from "../../../src/server/stock-shortage.ts"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

type Line = Record<string, unknown>

/** Стільки товарів бере одне читання: довший перелік рантайм відхиляє. */
const BATCH = 200

// Id сервер порівнює без огляду на регістр літер
const idOf = (value: unknown) => String(value).toLowerCase()

/** Рядкам, які просить `asks`, — ціни товарів із регістра на дату документа. */
async function withPrices(
  ctx: Pick<HookContext, "read" | "at">,
  date: string | null | undefined,
  lines: readonly Line[],
  asks: (line: Line) => boolean
): Promise<Line[]> {
  const asked = new Set(lines.filter(asks))
  const products = [...asked].flatMap(({ product }) =>
    product == null ? [] : [idOf(product)]
  )
  const prices = new Map<string, unknown>()
  for (let from = 0; from < products.length; from += BATCH) {
    const { rows } = await ctx.read({
      register: { kind: "InformationRegister", name: "ProductPrices" },
      source: { virtualTable: "sliceLast", at: ctx.at(date) },
      where: {
        attribute: "product",
        op: "in",
        value: products.slice(from, from + BATCH),
      },
      limit: BATCH,
    })
    for (const { product, price } of rows) prices.set(idOf(product), price)
  }
  // `null`, а не пропуск: інакше лишилась би ціна попереднього товару
  return lines.map((line) =>
    asked.has(line)
      ? { ...line, price: prices.get(idOf(line.product)) ?? null }
      : line
  )
}

/** Збережені дата й рядки: чого операція не назвала, те лишається таким. */
async function storedIssue(ctx: BeforeWriteContext) {
  if (ctx.isNew) return { lines: new Map<string, Line>() }
  const { rows } = await ctx.read({
    object: ctx.object,
    id: ctx.id,
    tabularSections: ["lines"],
  })
  const { lines } = rows[0]!.tabularSections as { lines: Line[] }
  return {
    date: rows[0]!.date as string,
    lines: new Map(lines.map((line) => [idOf(line.ref), line])),
  }
}

/**
 * Чого бракує накладній, щоб її провести. Чернетку це не спиняє: зберегти
 * неповний документ людина може. Метадані дозволяють нульову ціну, а договір
 * потрібен лише з контрагентом, тож обидва правила — код застосунку, і слова
 * відмови — теж його.
 */
async function refuseIncomplete(
  ctx: PostingContext,
  row: { client?: unknown; contract?: unknown }
): Promise<void> {
  if (row.client != null && row.contract == null)
    ctx.reject("contract-missing", {
      path: "contract",
      message: {
        uk: "Вкажіть договір: без нього накладну цьому контрагентові не провести",
        en: "Choose a contract: an issue to this client is not posted without one",
      },
    })
  const { rows } = await ctx.read({
    object: ctx.object,
    id: ctx.id,
    tabularSections: ["lines"],
  })
  const sections = rows[0]?.tabularSections as { lines: Line[] } | undefined
  const free = sections?.lines.findIndex(({ price }) => Number(price) === 0)
  if (free !== undefined && free !== -1)
    ctx.reject("price-missing", {
      path: `lines.${free}.price`,
      message: {
        uk: "Вкажіть ціну: без неї товар не продати",
        en: "Enter a price: goods are not sold without one",
      },
    })
}

export default defineObjectModule<Documents.GoodsIssue>({
  // Товар вибрано — ціна на дату документа й суми за нею разом
  async filling({ ctx, cause, draft }) {
    if (cause.type === "new") return {}
    const chosen = new Set(
      cause.changed.flatMap(({ attribute, rowId }) =>
        attribute === "product" ? [idOf(rowId)] : []
      )
    )
    const isChosen = ({ ref }: Line) => chosen.has(idOf(ref))
    const lines: readonly Line[] = draft.tabularSections?.lines ?? []
    const priced = await withPrices(ctx, draft.values?.date, lines, isChosen)
    const filled = priced.map((line) =>
      isChosen(line)
        ? { ...line, amount: lineAmount(line.quantity, line.price) }
        : line
    )
    return {
      values: { amount: documentAmount(filled.map(({ amount }) => amount)) },
      tabularSections: { lines: filled },
    } as FillResult<Documents.GoodsIssue>
  },
  // Суми рахує сервер: надіслані клієнтом, агентом чи імпортом не важать.
  // Запис, що ціни не назвав, дістає ту саму, що й форма
  async beforeWrite({ ctx, draft }) {
    const sent = draft.tabularSections?.lines
    if (sent === undefined) {
      // Рядків в операції немає, тож рахувати нема з чого: діє збережена сума
      if (draft.values === undefined) return draft
      const { amount: _sent, ...values } = draft.values
      return { ...draft, values }
    }
    const stored = await storedIssue(ctx)
    const date = draft.values?.date ?? stored.date
    const priced = await withPrices(ctx, date, sent, (line) => {
      if (Object.hasOwn(line, "price")) return false
      // Збережена ціна належить збереженому товару
      const before = stored.lines.get(idOf(line.ref))
      const { product } = { ...before, ...line }
      return before === undefined || idOf(product) !== idOf(before.product)
    })
    const lines = priced.map((line) => {
      const { quantity, price } = { ...stored.lines.get(idOf(line.ref)), ...line }
      return { ...line, amount: lineAmount(quantity, price) }
    })
    return {
      ...draft,
      values: {
        ...draft.values,
        amount: documentAmount(lines.map(({ amount }) => amount)),
      },
      tabularSections: { ...draft.tabularSections, lines },
    }
  },
  async posting({ ctx, row }) {
    await refuseIncomplete(ctx, row)
    await refuseShortage(ctx)
  },
})
