// Контроль залишку прикладу «Склад»: рухи пише платформа за
// `posting.movements` метаданих, а чи можна піти в мінус — рішення застосунку.
// Функція одна на модулі обох накладних.
import type { PostingContext } from "simetra/model"

const STOCK = { kind: "AccumulationRegister", name: "Stock" } as const

/** Відмова за першим товаром документа, чий поточний залишок став від'ємним. */
export async function refuseShortage(ctx: PostingContext): Promise<void> {
  // `current`, а не момент документа: пізніша видаткова теж спирається на цей
  // прихід, і накладна заднім числом не має лишити її без товару
  for (const row of await ctx.balances(STOCK, { at: "current" }))
    if (Number(row.quantity) < 0)
      ctx.reject("stock-shortage", {
        shortage: {
          register: STOCK,
          resource: "quantity",
          key: { product: row.product },
        },
        // Та сама відмова й під час скасування приходу, тож поради «зменште
        // кількість» тут немає
        message: {
          uk: "На складі не вистачить товару. Перевірте залишок і кількість у накладних.",
          en: "There will not be enough goods in stock. Check the balance and the quantities in the documents.",
        },
      })
}
