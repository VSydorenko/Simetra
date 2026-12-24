import { generateKeyPairSync, randomBytes } from "node:crypto"
import { recordsOf } from "../../../server/__tests__/diagnostics-support"
import type { AgentOauthKeys } from "../contract"

export { fullSink } from "../../../server/__tests__/diagnostics-support"

/**
 * Ключі сервера авторизації на запуск: приватного ключа в git немає навіть як
 * фікстури.
 */
export function testKeys(): AgentOauthKeys {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk",
  })
  return {
    cookieKeys: [randomBytes(32).toString("base64url")],
    signingKey: { kty: "OKP", crv: "Ed25519", x: jwk.x!, d: jwk.d! },
  }
}

/** Ті самі ключі так, як їх несуть змінні оточення. */
export function testKeyEnv(): { cookieKeys: string; signingKey: string } {
  const { cookieKeys, signingKey } = testKeys()
  return {
    cookieKeys: JSON.stringify(cookieKeys),
    signingKey: JSON.stringify(signingKey),
  }
}

/** Записи приймача з цим ім'ям; кожна подія проходить схему T0. */
export const eventsNamed = (
  sink: Parameters<typeof recordsOf>[0],
  name: string
) => recordsOf(sink).filter(({ event }) => event.name === name)
