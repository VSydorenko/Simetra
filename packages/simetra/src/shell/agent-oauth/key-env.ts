// Розбір ключів з оточення й перевірка їхніх значень. Модуль легкий (без `oidc-provider`): host кличе
// його на старті, до першого запиту агента
import { createPrivateKey, createPublicKey } from "node:crypto"
import type { AgentOauthKeys } from "./contract"

const COOKIE_KEYS_VARIABLE = "SIMETRA_AGENT_OAUTH_COOKIE_KEYS"
const SIGNING_KEY_VARIABLE = "SIMETRA_AGENT_OAUTH_SIGNING_KEY"
// Ключ cookie коротший за 32 символи легко перебрати
const COOKIE_KEY_MIN_LENGTH = 32

/**
 * Спільний початок двох відмов production без ключів: розбору оточення й
 * самого ядра. Кінець речення й код додає кожна з них.
 */
export const KEYS_REQUIRED = `${COOKIE_KEYS_VARIABLE} and ${SIGNING_KEY_VARIABLE} are required in production: keys made by the process are lost on restart and differ between instances. Set both variables`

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

/** Як відмова називає місце ключів: змінні оточення чи поля `createAgentOauth`. */
type KeyNames = Record<keyof AgentOauthKeys, string>

const VARIABLES: KeyNames = {
  cookieKeys: COOKIE_KEYS_VARIABLE,
  signingKey: SIGNING_KEY_VARIABLE,
}

/** Поля опції `keys` фабрики для {@link checkedKeys}. */
export const KEY_OPTIONS: KeyNames = {
  cookieKeys: "keys.cookieKeys of createAgentOauth",
  signingKey: "keys.signingKey of createAgentOauth",
}

/**
 * Єдина перевірка значень ключів — для оточення й для фабрики (Р-1308-14).
 * Текст відмови не несе значень: там приватні ключі, а текст помилки
 * потрапляє в журнал процесу.
 */
export function checkedKeys(value: unknown, names: KeyNames): AgentOauthKeys {
  const { cookieKeys, signingKey } = fieldsOf(value)
  if (
    !Array.isArray(cookieKeys) ||
    cookieKeys.length === 0 ||
    // Кожна позиція списку мусить бути ключем; копія робить пропуск `undefined`
    ![...cookieKeys].every(
      (k): k is string =>
        typeof k === "string" && k.length >= COOKIE_KEY_MIN_LENGTH
    )
  ) {
    throw new Error(
      `${names.cookieKeys} must be a non-empty array of strings of at least ${COOKIE_KEY_MIN_LENGTH} characters; make a key with randomBytes(32).toString("base64url") of node:crypto. (agent-oauth.keys-invalid)`
    )
  }
  const { kty, crv, x, d } = fieldsOf(signingKey)
  if (
    kty !== "OKP" ||
    crv !== "Ed25519" ||
    typeof x !== "string" ||
    typeof d !== "string"
  ) {
    throw new Error(
      `${names.signingKey} must be a private Ed25519 JWK (kty OKP, crv Ed25519, x and d); ${MAKE_SIGNING_KEY}. (agent-oauth.keys-invalid)`
    )
  }
  if (!keyPairMatches(x, d)) {
    throw new Error(
      `${names.signingKey} is not an Ed25519 key pair: x must match d; ${MAKE_SIGNING_KEY}. (agent-oauth.keys-invalid)`
    )
  }
  return { cookieKeys, signingKey: { kty, crv, x, d } }
}

const MAKE_SIGNING_KEY =
  'export both from one key: generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }) of node:crypto'

const fieldsOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {}

// Помилка `JSON.parse` цитує вхід, тож далі вона не йде
function parseVariable(name: string, raw: string, form: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(
      `${name} is not valid JSON: the variable must hold ${form}. Set it to the output of JSON.stringify, and check that the shell or the env file keeps the quotes. (agent-oauth.keys-invalid)`
    )
  }
}

/**
 * The keys of the authorization server from `SIMETRA_AGENT_OAUTH_COOKIE_KEYS`
 * and `SIMETRA_AGENT_OAUTH_SIGNING_KEY`: both variables or neither. Throws on a
 * bad value, on one variable without the other, and in production without
 * both; otherwise `undefined` without both. Production is judged by
 * `NODE_ENV` of `env`: a host whose bundler inlines `process.env.NODE_ENV`
 * passes that literal explicitly,
 * `{ ...process.env, NODE_ENV: process.env.NODE_ENV }`.
 */
export function agentOauthKeys(
  env: Readonly<Record<string, string | undefined>>
): AgentOauthKeys | undefined {
  const cookie = env[COOKIE_KEYS_VARIABLE]
  const signing = env[SIGNING_KEY_VARIABLE]
  const hasCookie = cookie !== undefined && cookie !== ""
  const hasSigning = signing !== undefined && signing !== ""
  if (!hasCookie && !hasSigning) {
    if (env.NODE_ENV === "production")
      throw new Error(`${KEYS_REQUIRED}. (agent-oauth.keys-required)`)
    return undefined
  }
  if (!hasCookie || !hasSigning) {
    throw new Error(
      `${COOKIE_KEYS_VARIABLE} and ${SIGNING_KEY_VARIABLE} must be set together or not at all: the authorization server needs both keys. Set ${hasCookie ? SIGNING_KEY_VARIABLE : COOKIE_KEYS_VARIABLE} too; production requires both. (agent-oauth.keys-required)`
    )
  }
  return checkedKeys(
    {
      cookieKeys: parseVariable(
        COOKIE_KEYS_VARIABLE,
        cookie,
        "a JSON array of strings"
      ),
      signingKey: parseVariable(
        SIGNING_KEY_VARIABLE,
        signing,
        "a private Ed25519 JWK as a JSON object"
      ),
    },
    VARIABLES
  )
}
