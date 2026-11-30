import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

// Дескриптор об'єкта для маршруту: невідомий об'єкт падає при імпорті
// модуля, а не першим переходом (спека П4-D §6)
const client = app.object({ kind: "Catalog", name: "Client" })

export const Route = createFileRoute("/clients/$id")(entityCardRoute(client))
