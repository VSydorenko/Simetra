import { createFileRoute } from "@tanstack/react-router"
import { entityListRoute } from "simetra/shell"
import { app } from "../../app"

// Дескриптор об'єкта для маршруту (спека П4-D §6)
const contract = app.object({ kind: "Catalog", name: "Contract" })

export const Route = createFileRoute("/contracts/")(
  entityListRoute(contract, {
    orderBy: [{ attribute: "description", direction: "asc" }],
  })
)
