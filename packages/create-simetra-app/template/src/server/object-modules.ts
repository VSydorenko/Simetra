// Мапа модулів об'єктів для рантайму. Код модуля лежить поруч із метаданими
// об'єкта (`<Name>.module.ts`): за цим файлом інструменти designer, які модулів
// не виконують, відмовляються писати об'єкт повз його хуки.
// `scripts/strip-demo.mjs` замінює цей файл порожньою мапою.
import type { ObjectModule } from "simetra/model"
import { goodsIssue } from "../../metadata/documents/GoodsIssue/GoodsIssue.module.ts"
import { goodsReceipt } from "../../metadata/documents/GoodsReceipt/GoodsReceipt.module.ts"
import { payment } from "../../metadata/documents/Payment/Payment.module.ts"

/** Модулі об'єктів застосунку за ключем `"<Kind>.<Name>"`. */
export const objectModules: Readonly<Record<string, ObjectModule<object>>> = {
  "Document.GoodsIssue": goodsIssue,
  "Document.GoodsReceipt": goodsReceipt,
  "Document.Payment": payment,
}
