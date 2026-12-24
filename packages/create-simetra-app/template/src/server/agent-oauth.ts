// Зв'язування сервера авторизації агентів із host-ом (спека П4-F §5.4): ядро —
// в пакеті `simetra`, тут лише його параметри. Модуль тягне `auth` і пул, тож
// entry бере його тільки через `import()`.
import {
  agentOauthKeys,
  createAgentOauth,
  type AgentOauth,
} from "simetra/shell/agent-oauth"
import { verifySession } from "./auth"
import { getAuthPool } from "./auth-db"
import { appOrigin } from "./config"
import { journal } from "./journal"

let instance: Promise<AgentOauth> | undefined

async function start(): Promise<AgentOauth> {
  return createAgentOauth({
    origin: appOrigin(),
    pool: getAuthPool(),
    keys: agentOauthKeys(process.env),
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
