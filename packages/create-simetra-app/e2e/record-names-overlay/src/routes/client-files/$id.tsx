import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

const file = app.object({ kind: "Catalog", name: "ClientFile" })

export const Route = createFileRoute("/client-files/$id")(entityCardRoute(file))
