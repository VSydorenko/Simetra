import { createFileRoute } from "@tanstack/react-router"
import { entityNewRoute } from "simetra/shell"
import { app } from "../../app"

const order = app.object({ kind: "Document", name: "Order" })

export const Route = createFileRoute("/orders/new")(entityNewRoute(order))
