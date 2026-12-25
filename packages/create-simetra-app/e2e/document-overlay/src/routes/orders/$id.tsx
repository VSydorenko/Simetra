import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

const order = app.object({ kind: "Document", name: "Order" })

export const Route = createFileRoute("/orders/$id")(entityCardRoute(order))
