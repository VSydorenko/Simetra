// Конфіг сервера з оточення (`docs/architecture/host-template.md`
// «Будова»). Усе читається під час виклику,
// а не при імпорті: збірка й клієнтський бандл не мають падати без оточення.
import { createPrivateKey, createPublicKey } from "node:crypto"
import type { SigningKey } from "simetra/server/signals"

/** Канонічне походження застосунку: схема, хост, порт без шляху. */
export function appOrigin(): string {
  const value = process.env.SIMETRA_APP_ORIGIN
  if (value === undefined || value === "") {
    throw new Error("SIMETRA_APP_ORIGIN is not set")
  }
  // `new URL(v).origin === v` відсікає шлях, слеш наприкінці й "null"
  let canonical: boolean
  try {
    canonical = new URL(value).origin === value
  } catch {
    canonical = false
  }
  if (!canonical) {
    throw new Error(
      "SIMETRA_APP_ORIGIN must be a canonical origin (scheme, host, optional port, no path)"
    )
  }
  return value
}

/** Секрет Better Auth; у production без нього сервер не стартує. */
export function authSecret(): string | undefined {
  const value = process.env.BETTER_AUTH_SECRET
  if (value !== undefined && value !== "") return value
  if (process.env.NODE_ENV === "production") {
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

/** Ключі сервера авторизації агентів (спека П4-F §5.4, §6). */
export interface AgentOauthKeys {
  /** Перший підписує cookie, решта лише перевіряють (ротація). */
  cookieKeys: string[]
  signingKey: { kty: "OKP"; crv: "Ed25519"; x: string; d: string }
}

const COOKIE_KEYS_VARIABLE = "SIMETRA_AGENT_OAUTH_COOKIE_KEYS"
const SIGNING_KEY_VARIABLE = "SIMETRA_AGENT_OAUTH_SIGNING_KEY"
// Ключ cookie коротший за 32 символи легко перебрати
const COOKIE_KEY_MIN_LENGTH = 32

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
 * Ключі сервера авторизації агентів (Р-F4-1): обидві змінні або жодної. Одна
 * без іншої чи хибне значення зупиняють старт будь-де; без обох production не
 * стартує, а розробка дістає `undefined` — ефемерні ключі процесу бере вже
 * модуль сервера авторизації, щоб легкий конфіг їх не генерував на імпорті.
 */
export function agentOauthKeys(): AgentOauthKeys | undefined {
  const cookie = process.env[COOKIE_KEYS_VARIABLE]
  const signing = process.env[SIGNING_KEY_VARIABLE]
  const hasCookie = cookie !== undefined && cookie !== ""
  const hasSigning = signing !== undefined && signing !== ""
  if (!hasCookie && !hasSigning) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        `${COOKIE_KEYS_VARIABLE} and ${SIGNING_KEY_VARIABLE} are required in production`
      )
    }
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

/** Налаштоване сховище файлів: S3-сумісна адреса, бакет і ключ доступу. */
export interface FileStorageConfig {
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  region: string
}

const FILE_STORAGE_VARIABLES = [
  "SIMETRA_S3_ENDPOINT",
  "SIMETRA_S3_BUCKET",
  "SIMETRA_S3_ACCESS_KEY_ID",
  "SIMETRA_S3_SECRET_ACCESS_KEY",
  "SIMETRA_S3_REGION",
] as const

/** A refused file storage config; `code` repeats the code the message ends with. */
export class FileStorageConfigError extends Error {
  readonly code: "files-config-incomplete" | "files-config-invalid"

  constructor(code: FileStorageConfigError["code"], message: string) {
    super(message)
    this.name = "FileStorageConfigError"
    this.code = code
  }
}

/**
 * Сховище файлів — опційна частина конфігу, як сигнали: усі п'ять змінних або
 * жодної (Р-ПГ5Б-13). Часткова множина зупиняє старт, а не мовчки вимикає
 * файли. Повідомлення називають змінні, але не їхні значення: там ключ доступу.
 * `env` — для скриптів оператора (`scripts/files-config.mjs`): той самий розбір,
 * що на старті сервера, без копії.
 */
export function fileStorageConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): FileStorageConfig | undefined {
  const values = FILE_STORAGE_VARIABLES.map((name) => env[name] ?? "")
  const present = values.filter((value) => value !== "").length
  if (present === 0) return undefined
  if (present !== values.length) {
    const missing = FILE_STORAGE_VARIABLES.filter(
      (_, index) => values[index] === ""
    )
    throw new FileStorageConfigError(
      "files-config-incomplete",
      `File storage is half-configured: ${missing.join(", ")} not set. The five SIMETRA_S3_* variables are set together or not at all. Set the missing variables, or unset all five to run without file storage. (files-config-incomplete)`
    )
  }
  const [endpoint, bucket, accessKeyId, secretAccessKey, region] = values as [
    string,
    string,
    string,
    string,
    string,
  ]
  let protocol: string
  try {
    protocol = new URL(endpoint).protocol
  } catch {
    protocol = ""
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new FileStorageConfigError(
      "files-config-invalid",
      "SIMETRA_S3_ENDPOINT is not an http: or https: URL: the S3 client needs an absolute address. Set it to the address of the S3-compatible service, for example http://127.0.0.1:3900. (files-config-invalid)"
    )
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey, region }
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
