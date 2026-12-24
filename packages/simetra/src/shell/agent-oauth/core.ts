// Ядро сервера авторизації: важкий модуль, вхід бере його лише через
// `import()`. Тести пакета збирають ядро над своїм `Provider` (інший адаптер
// чи транспорт CIMD) через `agentOauthOver`; назовні таких підмін немає
// (Р-1308-2).
/// <reference path="./oidc-provider.d.ts" />
import type Provider from "oidc-provider"
import { defaultSink } from "simetra/server"
import { toFetchHandler } from "srvx/node"
import type { AgentOauth, AgentOauthOptions } from "./contract"
import { createAgentInteraction } from "./interaction"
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

/** Ядро процесу: `Provider` над сховищем пула й таймер прибирання за строком. */
export function startAgentOauth(o: AgentOauthOptions): AgentOauth {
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
