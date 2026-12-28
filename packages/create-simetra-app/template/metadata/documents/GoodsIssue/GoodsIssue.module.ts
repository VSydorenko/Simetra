import {
  defineObjectModule,
  type BeforeWriteContext,
  type FillResult,
  type PostingContext,
} from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { refuseShortage } from "../../../src/server/stock-shortage.ts"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"
import {
  changedPrices,
  keyOf,
  openingPrices,
  writtenPrices,
  type Line,
} from "./goods-issue-prices.ts"

const has = (line: Line, factor: "quantity" | "price") =>
  Object.hasOwn(line, factor)

/**
 * Збережені дата й рядки за id. Ключ, якого в рядку операції немає, ядро лишає
 * збереженим, тож множник для суми — теж збережений; `null` — очищений.
 */
async function storedIssue(
  ctx: BeforeWriteContext,
  sent: readonly Line[]
): Promise<{ date?: string; lines: ReadonlyMap<string, Line> }> {
  const complete = sent.every(
    (line) => has(line, "quantity") && has(line, "price")
  )
  if (ctx.isNew || complete) return { lines: new Map() }
  const { rows } = await ctx.read({
    object: ctx.object,
    id: ctx.id,
    tabularSections: ["lines"],
  })
  const sections = rows[0]?.tabularSections as { lines: Line[] } | undefined
  return {
    date: rows[0]?.date as string,
    lines: new Map(sections?.lines.map((line) => [keyOf(line), line])),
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

export const goodsIssue = defineObjectModule<Documents.GoodsIssue>({
  // Ціна на дату й суми за нею разом: код форми після відповіді не кличуть
  async filling({ ctx, cause, draft }) {
    const lines: readonly Line[] = draft.tabularSections?.lines ?? []
    if (lines.length === 0) return {}
    const date = draft.values?.date
    const priced =
      cause.type === "new"
        ? await openingPrices(ctx, date, lines)
        : await changedPrices(ctx, date, lines, cause.changed)
    // Рядок, якого у відповіді немає, форма прибрала б. А клітинки без ключа
    // лишає: рядок щойно додано або ціну ще набирають
    const filled = priced.map(({ ref, quantity, price }) => ({
      ref,
      ...(price === undefined ? {} : { price }),
      amount: lineAmount(quantity, price),
    }))
    return {
      values: { amount: documentAmount(filled.map(({ amount }) => amount)) },
      tabularSections: { lines: filled },
    } as FillResult<Documents.GoodsIssue>
  },
  // Суми рахує сервер: надіслані клієнтом, агентом чи імпортом не важать.
  // Ціну, якої запис не назвав, дає регістр на дату документа
  async beforeWrite({ ctx, draft }) {
    const sent = draft.tabularSections?.lines
    if (sent === undefined) {
      // Рядків в операції немає, тож рахувати нема з чого: діє збережена сума
      if (draft.values === undefined) return draft
      const { amount: _sent, ...values } = draft.values
      return { ...draft, values }
    }
    // Без ціни сума рядка порожня, і проведення називає саме ціну
    const stored = await storedIssue(ctx, sent)
    // Дату, якої операція не назвала чи прибрала, документ лишає збереженою
    const date = draft.values?.date ?? stored.date
    const priced = await writtenPrices(ctx, date, sent, stored.lines)
    const lines = priced.map((line) => {
      const { quantity, price } = { ...stored.lines.get(keyOf(line)), ...line }
      return { ...line, amount: lineAmount(quantity, price) }
    })
    return {
      ...draft,
      values: {
        ...draft.values,
        amount: documentAmount(lines.map((line) => line.amount)),
      },
      tabularSections: { ...draft.tabularSections, lines },
    }
  },
  async posting({ ctx, row }) {
    await refuseIncomplete(ctx, row)
    await refuseShortage(ctx)
  },
})
