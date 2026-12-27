import { defineObjectModule } from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { refuseShortage } from "../../../src/server/stock-shortage.ts"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

export const goodsIssue = defineObjectModule<Documents.GoodsIssue>({
  // Суми рахує сервер: надіслані клієнтом, агентом чи імпортом не важать
  beforeWrite({ draft }) {
    const sent = draft.tabularSections?.lines
    if (sent === undefined) {
      // Рядків в операції немає, тож рахувати нема з чого: діє збережена сума
      if (draft.values === undefined) return draft
      const { amount: _sent, ...values } = draft.values
      return { ...draft, values }
    }
    // Без ціни сума рядка порожня, і проведення називає саме ціну
    const lines = sent.map((line) => ({
      ...line,
      amount: lineAmount(line.quantity, line.price),
    }))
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
