import { createServerFn } from "@tanstack/react-start"
import { getRequest } from "@tanstack/react-start/server"
import { handleAcceptInvitation, handleWorkspaces } from "./invitation-request"

type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** Прийняття — `POST` з секретом у тілі, ніколи в адресі. */
export const acceptInvitationFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => data)
  .handler(
    async ({ data }) =>
      (await handleAcceptInvitation(getRequest(), data)) as JsonValue
  )

/** Також `POST`: правило походження судить заголовки, а не метод. */
export const workspacesFn = createServerFn({ method: "POST" }).handler(
  async () => (await handleWorkspaces(getRequest())) as JsonValue
)
