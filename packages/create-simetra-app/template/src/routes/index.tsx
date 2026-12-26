import { createFileRoute } from "@tanstack/react-router"
import { PageTitle } from "simetra/ui"

export const Route = createFileRoute("/")({
  component: () => (
    <main className="app-page">
      <PageTitle />
      <p>Simetra</p>
    </main>
  ),
})
