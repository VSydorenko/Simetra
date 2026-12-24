// Розбір ключів з оточення. Модуль легкий (без `oidc-provider`): host кличе
// його на старті, до першого запиту агента
import { createPrivateKey, createPublicKey } from "node:crypto"
import type { AgentOauthKeys } from "./contract"

const COOKIE_KEYS_VARIABLE = "SIMETRA_AGENT_OAUTH_COOKIE_KEYS"
const SIGNING_KEY_VARIABLE = "SIMETRA_AGENT_OAUTH_SIGNING_KEY"
// Ключ cookie коротший за 32 символи легко перебрати
const COOKIE_KEY_MIN_LENGTH = 32

/** Спільний текст двох відмов production без ключів: розбору оточення й самого ядра. */
export const KEYS_REQUIRED = `${COOKIE_KEYS_VARIABLE} and ${SIGNING_KEY_VARIABLE} are required in production`

// Невідповідний `x` опублікував би ключ, яким жоден токен не перевіряється.
// Перевірка синхронна: асинхронна відмова плагіна старту процес host-а не
// зупиняє
function keyPairMatches(x: string, d: string): boolean {
  try {
    const privateKey = createPrivateKey({
      key: { kty: "OKP", crv: "Ed25519", x, d },
      format: "jwk",
    })
    const derived = createPublicKey(privateKey).export({ format: "jwk" })
    // Порівняння — сама перевірка: Node 24.15 (`.node-version`, CI) імпортує
    // приватний JWK, ігноруючи `x`; новіші версії відмовляють ще на імпорті
    return derived.x === x
  } catch {
    return false
  }
}

// Повідомлення помилок не несуть значень зі змінної: там приватні ключі, а
// текст помилки потрапляє в журнал процесу
function parseCookieKeys(raw: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${COOKIE_KEYS_VARIABLE} is not valid JSON`)
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every(
      (k): k is string =>
        typeof k === "string" && k.length >= COOKIE_KEY_MIN_LENGTH
    )
  ) {
    throw new Error(
      `${COOKIE_KEYS_VARIABLE} must be a non-empty JSON array of strings of at least ${COOKIE_KEY_MIN_LENGTH} characters`
    )
  }
  return parsed
}

function parseSigningKey(raw: string): AgentOauthKeys["signingKey"] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${SIGNING_KEY_VARIABLE} is not valid JSON`)
  }
  const jwk = (
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed
      : {}
  ) as Record<string, unknown>
  if (
    jwk.kty !== "OKP" ||
    jwk.crv !== "Ed25519" ||
    typeof jwk.x !== "string" ||
    typeof jwk.d !== "string"
  ) {
    throw new Error(
      `${SIGNING_KEY_VARIABLE} must be a private Ed25519 JWK (kty OKP, crv Ed25519, x and d)`
    )
  }
  if (!keyPairMatches(jwk.x, jwk.d)) {
    throw new Error(
      `${SIGNING_KEY_VARIABLE} is not an Ed25519 key pair (x must match d)`
    )
  }
  return { kty: "OKP", crv: "Ed25519", x: jwk.x, d: jwk.d }
}

/**
 * The keys of the authorization server from `SIMETRA_AGENT_OAUTH_COOKIE_KEYS`
 * and `SIMETRA_AGENT_OAUTH_SIGNING_KEY`: both variables or neither. Throws on a
 * bad value, on one variable without the other, and in production
 * (`NODE_ENV` of `env`) without both; otherwise `undefined` without both.
 */
export function agentOauthKeys(
  env: Readonly<Record<string, string | undefined>>
): AgentOauthKeys | undefined {
  const cookie = env[COOKIE_KEYS_VARIABLE]
  const signing = env[SIGNING_KEY_VARIABLE]
  const hasCookie = cookie !== undefined && cookie !== ""
  const hasSigning = signing !== undefined && signing !== ""
  if (!hasCookie && !hasSigning) {
    if (env.NODE_ENV === "production") throw new Error(KEYS_REQUIRED)
    return undefined
  }
  if (!hasCookie || !hasSigning) {
    throw new Error(
      `${COOKIE_KEYS_VARIABLE} and ${SIGNING_KEY_VARIABLE} must be set together or not at all`
    )
  }
  return {
    cookieKeys: parseCookieKeys(cookie),
    signingKey: parseSigningKey(signing),
  }
}
