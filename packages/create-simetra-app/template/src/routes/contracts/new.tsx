import { createFileRoute } from "@tanstack/react-router"
import { entityNewRoute } from "simetra/shell"
import { app } from "../../app"

// Без цього маршруту список не пропонує «Створити» (спека П4-D §6)
const contract = app.object({ kind: "Catalog", name: "Contract" })

export const Route = createFileRoute("/contracts/new")(entityNewRoute(contract))
