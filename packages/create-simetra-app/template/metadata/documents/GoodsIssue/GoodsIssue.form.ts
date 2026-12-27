import { defineObjectForm } from "simetra/ui/model"
import type { Documents } from "../../../generated/entities"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

type Shown = string | null | undefined

/** Чи писати: `6` і `6.00` — та сама сума, зайвий запис зробив би правку. */
const differs = (shown: Shown, amount: string | null) =>
  shown == null || amount === null
    ? shown !== amount
    : documentAmount([shown]) !== amount

export default defineObjectForm<Documents.GoodsIssue>({
  change({ change, draft }) {
    // Реквізит, від якого суми не залежать
    if (change.type === "field" && change.field !== "amount") return
    if (change.type === "cell" && change.attribute === "product") return

    const lines = draft.lines("lines")
    const amounts: Shown[] = []
    let known = true
    for (const line of lines) {
      let amount: Shown = line.get("amount")
      // Сума, введена руками, вертається до кількість × ціна. Ціну із суми не
      // рахуємо: 100 / 3 після запису ціни з двома знаками дало б 99,99
      if (
        change.type === "rebase" ||
        ((change.type === "cell" || change.type === "add") &&
          change.rowId === line.id)
      ) {
        const quantity = line.get("quantity")
        const price = line.get("price")
        // Недописаний множник: суми лишаються, доки його не дописано
        if (quantity === undefined || price === undefined) known = false
        else {
          const counted = lineAmount(quantity, price)
          if (differs(amount, counted)) line.set("amount", counted)
          amount = counted
        }
      }
      amounts.push(amount)
    }

    if (!known || amounts.includes(undefined)) return
    const total = documentAmount(amounts)
    if (differs(draft.get("amount"), total)) draft.set("amount", total)
  },
})
