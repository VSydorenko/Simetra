import { defineObjectForm } from "simetra/ui/model"
import type { Documents } from "../../../generated/entities"
import { documentAmount, lineAmount } from "./goods-issue-amounts.ts"

type Shown = string | null | undefined

export default defineObjectForm<Documents.GoodsIssue>({
  change({ change, draft }) {
    // Шапка на суми не впливає
    if (change.type === "field") return
    if (change.type === "cell" && change.attribute === "product") return

    const lines = draft.lines("lines")
    const amounts: Shown[] = []
    let known = true
    for (const line of lines) {
      let amount: Shown = line.get("amount")
      // Лише змінений рядок: решта лишає показане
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
          line.set("amount", counted)
          amount = counted
        }
      }
      amounts.push(amount)
    }

    if (!known || amounts.includes(undefined)) return
    draft.set("amount", documentAmount(amounts))
  },
})
