import { createFileRoute } from "@tanstack/react-router"
import { registerRoute } from "simetra/shell"
import { app } from "../../app"

export const Route = createFileRoute("/registers/product-prices")(
  registerRoute(
    app.register({ kind: "InformationRegister", name: "ProductPrices" })
  )
)
