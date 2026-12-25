import { defineObjectModule } from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { refuseShortage } from "../../../src/server/stock-shortage.ts"

export const goodsIssue = defineObjectModule<Documents.GoodsIssue>({
  posting: ({ ctx }) => refuseShortage(ctx),
})
