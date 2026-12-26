import { createFileRoute } from "@tanstack/react-router"
import { entityNewRoute } from "simetra/shell"
import { app } from "../../app"

const product = app.object({ kind: "Catalog", name: "Product" })

export const Route = createFileRoute("/products/new")(entityNewRoute(product))
