import { createFileRoute } from "@tanstack/react-router"
import { entityListRoute } from "simetra/shell"
import { app } from "../../app"

const product = app.object({ kind: "Catalog", name: "Product" })

export const Route = createFileRoute("/products/")(entityListRoute(product))
