import { createFileRoute } from "@tanstack/react-router"
import { entityListRoute } from "simetra/shell"
import { app } from "../../app"

const payment = app.object({ kind: "Document", name: "Payment" })

export const Route = createFileRoute("/payments/")(entityListRoute(payment))
