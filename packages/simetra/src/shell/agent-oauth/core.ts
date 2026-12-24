// Ядро сервера авторизації: важкий модуль, вхід бере його лише через
// `import()`. Тести пакета збирають ядро над своїм `Provider` (інший адаптер
// чи транспорт CIMD) через `agentOauthOver`; назовні таких підмін немає
// (Р-1308-2).
/// <reference path="./oidc-provider.d.ts" />
import type Provider from "oidc-provider"
import { defaultSink, isCanonicalOrigin } from "simetra/server"
import { toFetchHandler } from "srvx/node"
import type { AgentOauth, AgentOauthKeys, AgentOauthOptions } from "./contract"
import { createAgentInteraction, type TenantsOf } from "./interaction"
import { checkedKeys, KEY_OPTIONS, KEYS_REQUIRED } from "./key-env"
import { agentInputHashKey, ephemeralKeys } from "./keys"
import { createAgentOauthProvider } from "./provider"
import { guardedFetch } from "./request-guard"
import { startSweepTimer, sweepExpired } from "./store"
import { createVerifyAgentToken } from "./verify-token"

/**
 * Ядро над готовим `Provider`, без таймера прибирання. `keys` — ті самі, з
 * якими створено `Provider`: дозвіл `"process"` уже зведено до ключів.
 */
export function agentOauthOver(
  provider: Provider,
  o: Omit<AgentOauthOptions, "keys">,
  keys: AgentOauthKeys
): AgentOauth {
  const { origin, pool } = o
  return {
    fetch: guardedFetch(origin, toFetchHandler(provider.callback())),
    verifyAgentToken: ({ requiresTenant }) =>
      createVerifyAgentToken({ provider, pool, requiresTenant }),
    interaction: (options) =>
      createAgentInteraction({
        provider,
        pool,
        origin,
        cookieKeys: keys.cookieKeys,
        // Метод об'єкта host-а, а не відірвана функція: він може читати `this`
        verifySession: (headers) => o.verifySession(headers),
        tenants: tenantsOption(options),
      }),
    inputHashKey: () => agentInputHashKey(keys),
  }
}

// Лише літерал `null` — застосунок без видів скоупу: пропущена опція інакше
// тихо вимкнула б вибір тенанта й дала б грант без закріплення
function tenantsOption(
  options: Parameters<AgentOauth["interaction"]>[0]
): TenantsOf | null {
  const { tenants } = options
  if (tenants === null) return null
  if (typeof tenants !== "function")
    throw new Error(
      "tenants of AgentOauth.interaction is neither a function nor null: the consent needs the tenants of the signed-in user. Pass a function that returns them as { id, label }, or the literal null in an application without scope kinds. (agent-oauth.tenants-invalid)"
    )
  // Як `verifySession`: функція може читати `this` об'єкта опцій
  return (user) => tenants.call(options, user)
}

// Хибне значення тут означало б сервер, який стартує й далі відмовляє на
// кожному запиті: походження — видавець токенів і основа перевірки походження.
// Лише відмова, без виправлення: ядро лишає опції host-а як є (Р-1308-14).
// `keys` без типів може бути чим завгодно, а дозвіл — лише літерал `"process"`
function refuseBadOptions({ origin, keys }: AgentOauthOptions): void {
  if (!isCanonicalOrigin(origin))
    throw new Error(
      "origin of createAgentOauth is not a canonical origin: it must be scheme, lower-case host and a non-default port, without a path, a trailing slash or user info, like https://app.example.com. Pass the value of new URL(address).origin. (agent-oauth.origin-invalid)"
    )
  if (keys === undefined) throw new Error(KEYS_REQUIRED)
  if (keys !== "process") checkedKeys(keys, KEY_OPTIONS)
}

/** Ядро процесу: `Provider` над сховищем пула й таймер прибирання за строком. */
export function startAgentOauth(o: AgentOauthOptions): AgentOauth {
  refuseBadOptions(o)
  const sink = o.diagnostics ?? defaultSink
  const { origin, pool } = o
  const keys = o.keys === "process" ? ephemeralKeys(sink) : o.keys
  const provider = createAgentOauthProvider({
    origin,
    pool,
    keys,
    diagnostics: sink,
  })
  const core = agentOauthOver(provider, o, keys)
  startSweepTimer(() => sweepExpired(pool), sink)
  return core
}
