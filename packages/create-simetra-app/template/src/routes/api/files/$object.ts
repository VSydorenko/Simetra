import { createFileRoute } from "@tanstack/react-router"
import { handleFileUpload } from "../../../server/file-routes"

// Маршрут лише передає запит: обробник розбирає сирий шлях сам, тож `%2F` у
// сегменті не стає іншим об'єктом
export const Route = createFileRoute("/api/files/$object")({
  server: { handlers: { POST: ({ request }) => handleFileUpload(request) } },
})
