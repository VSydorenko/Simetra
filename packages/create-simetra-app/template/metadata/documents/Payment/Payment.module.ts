import { defineObjectModule } from "simetra/model"
import type { Documents } from "../../../generated/entities"

export const payment = defineObjectModule<Documents.Payment>({
  // Оплата накладної: клієнт, договір і вся її сума. Дати не бере: оплата має
  // свою. Без джерела заповнювати нема чого
  async filling({ ctx, cause, source }) {
    if (cause.type !== "new" || source === undefined) return {}
    const { rows } = await ctx.read({ object: source.object, id: source.id })
    const { client, contract, amount } = rows[0] as Pick<
      Partial<Documents.GoodsIssue>,
      "client" | "contract" | "amount"
    >
    return {
      values: {
        client: client ?? null,
        contract: contract ?? null,
        amount: amount ?? null,
      },
    }
  },
})
