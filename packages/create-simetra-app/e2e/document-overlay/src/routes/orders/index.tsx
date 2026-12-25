import { createFileRoute } from "@tanstack/react-router"
import { entityListRoute } from "simetra/shell"
import { app } from "../../app"

const order = app.object({ kind: "Document", name: "Order" })

export const Route = createFileRoute("/orders/")(entityListRoute(order))
