// Конфіг сервера з оточення (`docs/architecture/host-template.md`
// «Будова»). Усе читається під час виклику,
// а не при імпорті: збірка й клієнтський бандл не мають падати без оточення.
import { createPrivateKey, createPublicKey } from "node:crypto"
import { isCanonicalOrigin } from "simetra/server"
import type { SigningKey } from "simetra/server/signals"
import { agentOauthKeys, type AgentOauthKeys } from "simetra/shell/agent-oauth"

/**
 * Чи це production; єдине місце шаблону, що про це судить. Вираз нижче мусить
 * лишатися суцільним: збірник підставляє значення лише замість нього самого.
 * Деструктуризація, змінна з `process.env` чи передача його об'єктом читали б
 * оточення процесу, і production-збірка, запущена без `NODE_ENV`, стала б
 * розробкою: ключі процесу, без секрету входу.
 */
export function isProduction(): boolean {
  return process.env.NODE_ENV === "production"
}

/** Канонічне походження застосунку: схема, хост, порт без шляху. */
export function appOrigin(): string {
  const value = process.env.SIMETRA_APP_ORIGIN
  if (value === undefined || value === "") {
    throw new Error(
      "SIMETRA_APP_ORIGIN is not set: the server needs the public address of the application. Set it to scheme and host, like https://app.example.com. (host.origin-missing)"
    )
  }
  if (!isCanonicalOrigin(value)) {
    throw new Error(
      "SIMETRA_APP_ORIGIN is not a canonical origin: it must be scheme, lower-case host and a non-default port, without a path, a trailing slash or user info, like https://app.example.com. Set it to the value of new URL(address).origin. (host.origin-invalid)"
    )
  }
  return value
}

/** Секрет Better Auth; у production без нього сервер не стартує. */
export function authSecret(): string | undefined {
  const value = process.env.BETTER_AUTH_SECRET
  if (value !== undefined && value !== "") return value
  if (isProduction()) {
    throw new Error("BETTER_AUTH_SECRET is required in production")
  }
  return undefined
}

/** Обов'язкове значення оточення (DSN пулів). */
export function requiredEnv(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`${name} is not set`)
  return value
}

/** Налаштовані сигнали: WebSocket-адреса Centrifugo для браузера й ключі підпису. */
export interface SignalsConfig {
  url: string
  keys: SigningKey[]
}

const KEYS_VARIABLE = "SIMETRA_SIGNALS_KEYS"
const URL_VARIABLE = "SIMETRA_SIGNALS_URL"

// Лише ISO 8601 з часом: `new Date("5")` чи `new Date("2020")` розбирає і не те
const ISO_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/

function parseDate(value: unknown, what: string): Date {
  const date =
    typeof value === "string" && ISO_DATE_TIME.test(value)
      ? new Date(value)
      : undefined
  if (date === undefined || Number.isNaN(date.getTime())) {
    throw new Error(`${KEYS_VARIABLE}: ${what} must be an ISO date string`)
  }
  return date
}

// Невідповідний `x` опублікував би ключ, яким жоден токен не перевіряється.
// Перевірка синхронна, щоб зупиняти старт так само, як інші відмови конфігу:
// асинхронна відмова плагіна Nitro процес не зупиняє.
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
function parseKeys(raw: string): SigningKey[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`${KEYS_VARIABLE} is not valid JSON`)
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${KEYS_VARIABLE} must be a non-empty JSON array`)
  }
  const seen = new Set<string>()
  return parsed.map((item: unknown, index): SigningKey => {
    const at = `${KEYS_VARIABLE}[${index}]`
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`${at} must be an object`)
    }
    const { kid, privateJwk, addedAt, retiredAt } = item as Record<
      string,
      unknown
    >
    if (typeof kid !== "string" || kid === "") {
      throw new Error(`${at}.kid must be a non-empty string`)
    }
    if (seen.has(kid)) {
      throw new Error(`${KEYS_VARIABLE}: kid "${kid}" is repeated`)
    }
    seen.add(kid)
    if (
      typeof privateJwk !== "object" ||
      privateJwk === null ||
      Array.isArray(privateJwk)
    ) {
      throw new Error(`${at}.privateJwk must be an object`)
    }
    const jwk = privateJwk as Record<string, unknown>
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") {
      throw new Error(`${at}.privateJwk must be an Ed25519 key (OKP)`)
    }
    if (typeof jwk.x !== "string" || typeof jwk.d !== "string") {
      throw new Error(`${at}.privateJwk needs both x and d`)
    }
    if (!keyPairMatches(jwk.x, jwk.d)) {
      throw new Error(
        `${KEYS_VARIABLE}: key "${kid}" is not an Ed25519 key pair (x must match d)`
      )
    }
    const key: SigningKey = {
      kid,
      privateJwk: { kty: "OKP", crv: "Ed25519", x: jwk.x, d: jwk.d },
      addedAt: parseDate(addedAt, `${at}.addedAt`),
    }
    if (retiredAt !== undefined) {
      key.retiredAt = parseDate(retiredAt, `${at}.retiredAt`)
    }
    return key
  })
}

/**
 * Сигнали — опційна частина конфігу: обидві змінні або жодної. Одна без іншої,
 * не `ws:`/`wss:` адреса чи хибні ключі зупиняють старт (як `appOrigin`), а не
 * мовчки вимикають сигнали.
 */
export function signalsConfig(): SignalsConfig | undefined {
  const url = process.env[URL_VARIABLE]
  const keys = process.env[KEYS_VARIABLE]
  const hasUrl = url !== undefined && url !== ""
  const hasKeys = keys !== undefined && keys !== ""
  if (!hasUrl && !hasKeys) return undefined
  if (!hasUrl || !hasKeys) {
    throw new Error(
      `${URL_VARIABLE} and ${KEYS_VARIABLE} must be set together or not at all`
    )
  }
  let protocol: string
  try {
    protocol = new URL(url).protocol
  } catch {
    protocol = ""
  }
  if (protocol !== "ws:" && protocol !== "wss:") {
    throw new Error(`${URL_VARIABLE} must be a ws: or wss: URL`)
  }
  return { url, keys: parseKeys(keys) }
}

/**
 * Ключі сервера авторизації агентів з оточення; єдине місце, що кличе
 * `agentOauthKeys` пакета. Пакет про production не судить: ключі процесу
 * дозволяє host, і лише в розробці.
 */
export function agentKeys(): AgentOauthKeys | "process" {
  return agentOauthKeys(process.env, { processKeys: !isProduction() })
}

/** Провайдери OAuth шаблону (Р-D5-1); застосунок розширює перелік. */
export const OAUTH_PROVIDERS: readonly string[] = ["google", "github"]

const SIGN_UP_VARIABLE = "SIMETRA_SIGN_UP"
const METHODS_VARIABLE = "SIMETRA_SIGN_IN_METHODS"

export interface OAuthProviderSettings {
  id: string
  clientId: string
  clientSecret: string
}

/** Способи входу й режим самореєстрації host-а (Р-D5-1). */
export interface AuthSettings {
  signUp: "closed" | "open"
  password: boolean
  emailCode: boolean
  providers: OAuthProviderSettings[]
}

/**
 * Читається під час виклику, як `signalsConfig`. Повідомлення називають змінну,
 * але не її значення: поруч у оточенні лежать секрети провайдерів.
 */
export function authSettings(): AuthSettings {
  const rawSignUp = process.env[SIGN_UP_VARIABLE]
  const signUp =
    rawSignUp === undefined || rawSignUp === "" ? "closed" : rawSignUp
  if (signUp !== "closed" && signUp !== "open") {
    throw new Error(`${SIGN_UP_VARIABLE} must be "closed" or "open"`)
  }
  const rawMethods = process.env[METHODS_VARIABLE]
  // Типовий пароль — лише без змінної: порожній перелік дає пункт "" і
  // відмову нижче (шаблон host-а «Будова»), а не мовчки ввімкнений пароль
  const methods = new Set(
    (rawMethods ?? "password").split(",").map((item) => item.trim())
  )
  const known = new Set(["password", "email-code", ...OAUTH_PROVIDERS])
  for (const method of methods) {
    if (!known.has(method)) {
      throw new Error(
        `${METHODS_VARIABLE} lists an unknown method; allowed: ${[...known].join(", ")}`
      )
    }
  }
  const providers = OAUTH_PROVIDERS.filter((id) => methods.has(id)).map(
    (id): OAuthProviderSettings => {
      const name = id.toUpperCase()
      return {
        id,
        clientId: requiredEnv(`SIMETRA_OAUTH_${name}_CLIENT_ID`),
        clientSecret: requiredEnv(`SIMETRA_OAUTH_${name}_CLIENT_SECRET`),
      }
    }
  )
  return {
    signUp,
    password: methods.has("password"),
    emailCode: methods.has("email-code"),
    providers,
  }
}

/** Ліміти завантаження файлів на процес (Р-ПГ5Б-12). */
export interface FileLimits {
  /** Одночасних завантажень одного користувача. */
  concurrentUploadsPerUser: number
  /** Сума піків буфера завантажень у польоті, у байтах. */
  bufferBudgetBytes: number
  /** Вікно від початку `put` до `attachFile`, у мілісекундах. */
  attachWindowMs: number
}

const FILE_LIMIT_DEFAULTS = {
  SIMETRA_FILES_CONCURRENT_UPLOADS: 4,
  SIMETRA_FILES_BUFFER_BUDGET_BYTES: 256 * 1024 * 1024,
  SIMETRA_FILES_ATTACH_WINDOW_SECONDS: 600,
} as const

/** Верхня межа вікна: довше за неї байти без рядка не живуть (Р-ПГ5Б-12). */
export const FILES_ATTACH_WINDOW_MAX_SECONDS = 600

function limitFromEnv(
  name: keyof typeof FILE_LIMIT_DEFAULTS,
  max?: number
): number {
  const raw = process.env[name]
  if (raw === undefined || raw === "") return FILE_LIMIT_DEFAULTS[name]
  const value = Number(raw)
  if (
    !/^[0-9]+$/.test(raw) ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    (max !== undefined && value > max)
  ) {
    throw new Error(
      `${name} is not a valid limit: it must be a positive integer${max === undefined ? "" : ` of at most ${max}`}. Set it to such a number, or unset it to use the default ${FILE_LIMIT_DEFAULTS[name]}. (files-limit-invalid)`
    )
  }
  return value
}

/** Читається під час виклику, як решта конфігу; хибне значення — відмова старту. */
export function fileLimits(): FileLimits {
  return {
    concurrentUploadsPerUser: limitFromEnv("SIMETRA_FILES_CONCURRENT_UPLOADS"),
    bufferBudgetBytes: limitFromEnv("SIMETRA_FILES_BUFFER_BUDGET_BYTES"),
    attachWindowMs:
      limitFromEnv(
        "SIMETRA_FILES_ATTACH_WINDOW_SECONDS",
        FILES_ATTACH_WINDOW_MAX_SECONDS
      ) * 1000,
  }
}
