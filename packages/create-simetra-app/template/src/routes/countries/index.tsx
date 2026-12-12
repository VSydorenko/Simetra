import { createFileRoute } from "@tanstack/react-router"
import { entityListRoute } from "simetra/shell"
import { app } from "../../app"

const country = app.object({ kind: "Catalog", name: "Country" })

export const Route = createFileRoute("/countries/")(entityListRoute(country))
