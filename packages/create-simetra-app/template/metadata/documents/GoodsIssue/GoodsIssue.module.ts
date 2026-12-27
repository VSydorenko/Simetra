import { defineObjectModule, type HookContext } from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { refuseShortage } from "../../../src/server/stock-shortage.ts"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

type Line = Record<string, unknown>

const has = (line: Line, factor: "quantity" | "price") =>
  Object.hasOwn(line, factor)

// Id рядка сервер порівнює без огляду на регістр літер
const keyOf = (line: Line) => String(line.ref).toLowerCase()

/**
 * Збережені рядки за id. Ключ, якого в рядку операції немає, ядро лишає
 * збереженим, тож множник для суми — теж збережений; `null` — очищений.
 */
async function storedLines(
  ctx: HookContext,
  sent: readonly Line[]
): Promise<ReadonlyMap<string, Line>> {
  const complete = sent.every((line) => has(line, "quantity") && has(line, "price"))
  if (ctx.isNew || complete) return new Map()
  const { rows } = await ctx.read({
    object: ctx.object,
    id: ctx.id,
    tabularSections: ["lines"],
  })
  const sections = rows[0]?.tabularSections as { lines: Line[] } | undefined
  return new Map(sections?.lines.map((line) => [keyOf(line), line]))
}

export const goodsIssue = defineObjectModule<Documents.GoodsIssue>({
  // Суми рахує сервер: надіслані клієнтом, агентом чи імпортом не важать
  async beforeWrite({ ctx, draft }) {
    const sent = draft.tabularSections?.lines
    if (sent === undefined) {
      // Рядків в операції немає, тож рахувати нема з чого: діє збережена сума
      if (draft.values === undefined) return draft
      const { amount: _sent, ...values } = draft.values
      return { ...draft, values }
    }
    // Без ціни сума рядка порожня, і проведення називає саме ціну
    const stored = await storedLines(ctx, sent)
    const lines = sent.map((line) => {
      const { quantity, price } = { ...stored.get(keyOf(line)), ...line }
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
  posting: ({ ctx }) => refuseShortage(ctx),
})
