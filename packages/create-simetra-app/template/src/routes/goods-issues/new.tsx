import { createFileRoute } from "@tanstack/react-router"
import { entityNewRoute } from "simetra/shell"
import { app } from "../../app"

const issue = app.object({ kind: "Document", name: "GoodsIssue" })

export const Route = createFileRoute("/goods-issues/new")(entityNewRoute(issue))
