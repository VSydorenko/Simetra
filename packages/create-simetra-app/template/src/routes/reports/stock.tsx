import { createFileRoute } from "@tanstack/react-router"
import { reportRoute } from "simetra/shell"
import { app } from "../../app"

export const Route = createFileRoute("/reports/stock")(
  reportRoute(app.report("Stock"))
)
