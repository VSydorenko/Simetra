import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

const issue = app.object({ kind: "Document", name: "GoodsIssue" })

export const Route = createFileRoute("/goods-issues/$id")(
  entityCardRoute(issue)
)
