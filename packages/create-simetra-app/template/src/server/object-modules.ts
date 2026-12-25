// Код проведення прикладу «Склад»: рухи пише платформа за `posting.movements`
// метаданих, а чи можна піти в мінус — рішення застосунку, тож воно тут.
// Файл серверний: у `demo-config.ts` він потрапив би до браузера.
// `scripts/strip-demo.mjs` замінює його порожньою мапою.
import {
  defineObjectModule,
  type ObjectModule,
  type PostingContext,
} from "simetra/model"
import type { Documents } from "../../generated/entities"

const STOCK = { kind: "AccumulationRegister", name: "Stock" } as const

/** Відмова за першим товаром документа, чий поточний залишок став від'ємним. */
async function refuseShortage(ctx: PostingContext): Promise<void> {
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
      })
}

/** Модулі об'єктів застосунку за ключем `"<Kind>.<Name>"`. */
export const objectModules: Readonly<Record<string, ObjectModule<object>>> = {
  // Прибуткова теж судить залишок: перепроведення з меншою кількістю чи
  // скасування забирає товар, який уже видано
  "Document.GoodsReceipt": defineObjectModule<Documents.GoodsReceipt>({
    posting: ({ ctx }) => refuseShortage(ctx),
    undoPosting: ({ ctx }) => refuseShortage(ctx),
  }),
  "Document.GoodsIssue": defineObjectModule<Documents.GoodsIssue>({
    posting: ({ ctx }) => refuseShortage(ctx),
  }),
}
