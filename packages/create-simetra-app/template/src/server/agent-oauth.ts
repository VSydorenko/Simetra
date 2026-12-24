// Зв'язування сервера авторизації агентів із host-ом (спека П4-F §5.4): ядро —
// в пакеті `simetra`, тут лише його параметри. Модуль тягне `auth` і пул, тож
// entry бере його тільки через `import()`.
import {
  createAgentOauth,
  type AgentInteraction,
  type AgentOauth,
} from "simetra/shell/agent-oauth"
import { verifySession } from "./auth"
import { getAuthPool } from "./auth-db"
import { agentKeys, appOrigin } from "./config"
import { journal } from "./journal"

let instance: Promise<AgentOauth> | undefined

async function start(): Promise<AgentOauth> {
  return createAgentOauth({
    origin: appOrigin(),
    pool: getAuthPool(),
    keys: agentKeys(),
    verifySession,
    diagnostics: journal().sink,
  })
}

/** The agent authorization server of the process: created lazily, once. */
export function agentOauth(): Promise<AgentOauth> {
  instance ??= start().catch((error: unknown) => {
    // Невдалий старт не кешується: наступний запит пробує ще раз
    instance = undefined
    throw error
  })
  return instance
}

/**
 * The consent API of the agent authorization server. The tenants are the
 * scopes the signed-in user is a member of; `null` — the application has no
 * scope kinds.
 */
export async function agentInteraction(): Promise<AgentInteraction> {
  // Рантайм — лінивим імпортом, як в `agent-entry.ts`: сервер авторизації
  // його не потребує
  const [{ getRuntime }, { tenantsOfUser }] = await Promise.all([
    import("./runtime"),
    import("./agent-tenants"),
  ])
  const [authorization, runtime] = await Promise.all([
    agentOauth(),
    getRuntime(),
  ])
  return authorization.interaction({
    tenants: runtime.catalog.scopeKinds ? tenantsOfUser : null,
  })
}
