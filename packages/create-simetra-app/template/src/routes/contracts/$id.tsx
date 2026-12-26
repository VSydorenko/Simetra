import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

// Дескриптор об'єкта для маршруту: невідомий об'єкт падає при імпорті
// модуля, а не першим переходом (спека П4-D §6)
const contract = app.object({ kind: "Catalog", name: "Contract" })

export const Route = createFileRoute("/contracts/$id")(
  entityCardRoute(contract)
)
