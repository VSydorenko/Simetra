import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

const payment = app.object({ kind: "Document", name: "Payment" })

export const Route = createFileRoute("/payments/$id")(entityCardRoute(payment))
