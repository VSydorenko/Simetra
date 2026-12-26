import { createFileRoute } from "@tanstack/react-router"
import { AcceptInvitationView } from "../accept-invitation-view"

// Без `loader` і `beforeLoad`: секрет живе у фрагменті, якого сервер не бачить,
// а виклик прийняття — лише з кнопки (спека запрошень §5)
export const Route = createFileRoute("/accept-invitation")({
  component: () => <AcceptInvitationView />,
  staticData: { simetraFrame: false },
})
