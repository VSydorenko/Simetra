// Тенанти людини для згоди агента. Окремий модуль: `inProcess` дозволено лише
// йому й `ssr-transport.ts`, а імпортує його лише `agent-oauth.ts`
// (`docs/architecture/host-template.md` «Лінт споживача»).
import type { Workspace } from "simetra/server"
import type { AgentTenant } from "simetra/shell/agent-oauth"
import type { AppClaims } from "./auth"
import { getRuntime } from "./runtime"

/** The name of the scope root; a root without one, or not readable by the user, gives the id. */
function labelOf({ root, scope }: Workspace): string {
  const name = root?.description
  return typeof name === "string" && name.trim() !== "" ? name : scope
}

/** The scopes the user of a verified session is a member of. */
export async function tenantsOfUser(user: AppClaims): Promise<AgentTenant[]> {
  const runtime = await getRuntime()
  // Запиту тут немає: ядро кличе функцію в процесі сервера з уже перевіреною
  // сесією, а виклик лише читає членство цієї людини
  const scopes = await runtime.workspaces(user, { inProcess: true })
  return scopes.map((w) => ({ id: w.scope, label: labelOf(w) }))
}
