import { createFileRoute } from "@tanstack/react-router"
import { entityNewRoute } from "simetra/shell"
import { app } from "../../app"

const payment = app.object({ kind: "Document", name: "Payment" })

export const Route = createFileRoute("/payments/new")(entityNewRoute(payment))
