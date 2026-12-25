import { createFileRoute } from "@tanstack/react-router"
import { entityCardRoute } from "simetra/shell"
import { app } from "../../app"

const product = app.object({ kind: "Catalog", name: "Product" })

export const Route = createFileRoute("/products/$id")(entityCardRoute(product))
