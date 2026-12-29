import { createFileRoute } from "@tanstack/react-router"
import { entityListRoute } from "simetra/shell"
import { app } from "../../app"

const file = app.object({ kind: "Catalog", name: "ClientFile" })

export const Route = createFileRoute("/client-files/")(entityListRoute(file))
