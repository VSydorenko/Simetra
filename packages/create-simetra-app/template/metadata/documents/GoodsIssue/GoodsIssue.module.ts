import {
  defineObjectModule,
  type BeforeWriteContext,
  type Candidate,
  type PostingContext,
} from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { refuseShortage } from "../../../src/server/stock-shortage.ts"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

type Line = Awaited<ReturnType<Candidate<Documents.GoodsIssue>["rows"]>>[number]

/** Рядки `asked` — з ціною товару на дату документа й сумою за нею. */
async function withPrices(
  ctx: Pick<BeforeWriteContext, "read" | "at">,
  date: string | null | undefined,
  lines: readonly Line[],
  asked: ReadonlySet<Line>
): Promise<Line[]> {
  const products = [...asked].flatMap(({ product }) => product ?? [])
  const { rows } =
    products.length === 0
      ? { rows: [] }
      : await ctx.read({
          register: { kind: "InformationRegister", name: "ProductPrices" },
          source: { virtualTable: "sliceLast", at: ctx.at(date) },
          where: { attribute: "product", op: "in", value: products },
          limit: products.length,
        })
  const prices = new Map(
    rows.map(({ product, price }) => [product, price as string])
  )
  return lines.map((line) => {
    if (!asked.has(line)) return line
    // `null`, а не пропуск: інакше лишилась би ціна попереднього товару
    const price = prices.get(line.product) ?? null
    return { ...line, price, amount: lineAmount(line.quantity, price) }
  })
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
  const sections = rows[0]?.tabularSections as
    { lines: { price: unknown }[] } | undefined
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
        attribute === "product" ? rowId : []
      )
    )
    const shown: readonly Line[] = draft.tabularSections?.lines ?? []
    const asked = new Set(shown.filter(({ ref }) => chosen.has(ref!)))
    const lines = await withPrices(ctx, draft.values?.date, shown, asked)
    return {
      values: { amount: documentAmount(lines.map((l) => l.amount ?? null)) },
      tabularSections: { lines },
    }
  },
  // Суми рахує сервер: надіслані клієнтом, агентом чи імпортом не важать.
  // Запис, що ціни не назвав, дістає ту саму, що й форма
  async beforeWrite({ ctx, draft, candidate, stored }) {
    const sent = draft.tabularSections?.lines
    if (sent === undefined) {
      // Рядків в операції немає, тож рахувати нема з чого: діє збережена сума
      if (draft.values === undefined) return draft
      const { amount: _sent, ...values } = draft.values
      return { ...draft, values }
    }
    const before = new Map(
      (await stored?.rows("lines"))?.map(({ ref, product }) => [ref, product])
    )
    const full = await candidate.rows("lines")
    // Збережена ціна належить збереженому товару
    const asked = new Set(
      full.filter(
        ({ ref, product }, i) =>
          !Object.hasOwn(sent[i]!, "price") && product !== before.get(ref)
      )
    )
    const priced = await withPrices(ctx, candidate.values.date, full, asked)
    const lines = priced.map((line) => ({
      ...line,
      amount: lineAmount(line.quantity, line.price),
    }))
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
