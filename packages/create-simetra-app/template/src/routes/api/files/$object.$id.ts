import { createFileRoute } from "@tanstack/react-router"
import { handleFileRead } from "../../../server/file-routes"

// Маршрут лише передає запит: обробник розбирає сирий шлях сам, тож `%2F` у
// сегменті не стає іншим об'єктом чи рядком
export const Route = createFileRoute("/api/files/$object/$id")({
  server: { handlers: { GET: ({ request }) => handleFileRead(request) } },
})
