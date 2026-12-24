// Ядро сервера авторизації: важкий модуль, вхід бере його лише через
// `import()`. Тести пакета збирають ядро над своїм `Provider` (інший адаптер
// чи транспорт CIMD) через `agentOauthOver`; назовні таких підмін немає
// (Р-1308-2).
/// <reference path="./oidc-provider.d.ts" />
import type Provider from "oidc-provider"
import { defaultSink, isCanonicalOrigin } from "simetra/server"
import { toFetchHandler } from "srvx/node"
import type { AgentOauth, AgentOauthOptions } from "./contract"
import { createAgentInteraction } from "./interaction"
import { checkedKeys, KEY_OPTIONS } from "./key-env"
import { agentInputHashKey, providerKeys } from "./keys"
import { createAgentOauthProvider } from "./provider"
import { guardedFetch } from "./request-guard"
import { startSweepTimer, sweepExpired } from "./store"
import { createVerifyAgentToken } from "./verify-token"

/** Ядро над готовим `Provider`, без таймера прибирання. */
export function agentOauthOver(
  provider: Provider,
  o: AgentOauthOptions
): AgentOauth {
  const { origin, pool, keys } = o
  const sink = o.diagnostics ?? defaultSink
  const { cookieKeys } = providerKeys(keys, sink)
  return {
    fetch: guardedFetch(origin, toFetchHandler(provider.callback())),
    verifyAgentToken: ({ requiresTenant }) =>
      createVerifyAgentToken({ provider, pool, requiresTenant }),
    interaction: ({ requiresTenant }) =>
      createAgentInteraction({
        provider,
        pool,
        origin,
        cookieKeys,
        // Метод об'єкта host-а, а не відірвана функція: він може читати `this`
        verifySession: (headers) => o.verifySession(headers),
        requiresTenant,
      }),
    inputHashKey: () => agentInputHashKey(keys, sink),
  }
}

// Хибне значення тут означало б сервер, який стартує й далі відмовляє на
// кожному запиті: походження — видавець токенів і основа перевірки походження.
// Лише відмова, без виправлення: ядро лишає опції host-а як є (Р-1308-14).
// `keys: undefined` судить `providerKeys`
function refuseBadOptions({ origin, keys }: AgentOauthOptions): void {
  if (!isCanonicalOrigin(origin))
    throw new Error(
      "origin of createAgentOauth is not a canonical origin: it must be scheme, lower-case host and a non-default port, without a path, a trailing slash or user info, like https://app.example.com. Pass the value of new URL(address).origin. (agent-oauth.origin-invalid)"
    )
  if (keys !== undefined) checkedKeys(keys, KEY_OPTIONS)
}

/** Ядро процесу: `Provider` над сховищем пула й таймер прибирання за строком. */
export function startAgentOauth(o: AgentOauthOptions): AgentOauth {
  refuseBadOptions(o)
  const sink = o.diagnostics ?? defaultSink
  const { origin, pool, keys } = o
  const provider = createAgentOauthProvider({
    origin,
    pool,
    keys,
    diagnostics: sink,
  })
  const core = agentOauthOver(provider, o)
  startSweepTimer(() => sweepExpired(pool), sink)
  return core
}
