import { createFileRoute } from "@tanstack/react-router"
import { registerRoute } from "simetra/shell"
import { app } from "../../app"

export const Route = createFileRoute("/registers/settlements")(
  registerRoute(
    app.register({ kind: "AccumulationRegister", name: "Settlements" })
  )
)
