import { createFileRoute } from "@tanstack/react-router"
import { entityListRoute } from "simetra/shell"
import { app } from "../../app"

// Дескриптор об'єкта для маршруту (спека П4-D §6)
const client = app.object({ kind: "Catalog", name: "Client" })

export const Route = createFileRoute("/clients/")(
  entityListRoute(client, {
    orderBy: [{ attribute: "description", direction: "asc" }],
  })
)
