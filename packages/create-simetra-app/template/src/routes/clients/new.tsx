import { createFileRoute } from "@tanstack/react-router"
import { entityNewRoute } from "simetra/shell"
import { app } from "../../app"

// Без цього маршруту список не пропонує «Створити» (спека П4-D §6)
const client = app.object({ kind: "Catalog", name: "Client" })

export const Route = createFileRoute("/clients/new")(entityNewRoute(client))
