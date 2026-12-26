import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

const receipt = app.object({ kind: "Document", name: "GoodsReceipt" })

export const Route = createFileRoute("/goods-receipts/$id")(
  entityCardRoute(receipt)
)
