import { defineObjectModule } from "simetra/model"
import type { Documents } from "../../../generated/entities"
import { refuseShortage } from "../../../src/server/stock-shortage.ts"

// Прибуткова теж судить залишок: перепроведення з меншою кількістю чи
// скасування забирає товар, який уже видано
export const goodsReceipt = defineObjectModule<Documents.GoodsReceipt>({
  posting: ({ ctx }) => refuseShortage(ctx),
  undoPosting: ({ ctx }) => refuseShortage(ctx),
})
