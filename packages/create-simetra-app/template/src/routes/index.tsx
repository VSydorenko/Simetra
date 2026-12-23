import { createFileRoute } from "@tanstack/react-router"

export const Route = createFileRoute("/")({
  component: () => (
    <main className="app-page">
      <p>Simetra</p>
    </main>
  ),
})
