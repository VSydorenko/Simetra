// Конфігурація S3 зі змінних оточення для скриптів оператора: ті самі п'ять
// `SIMETRA_S3_*`, правило «усі або жодної» і коди, що в `fileStorageConfig`
// (`src/server/config.ts`). Скрипти запускає голий `node`, який не вантажить
// `src/server/*.ts`, тому тут дубль мінімуму. Модуль без важких імпортів:
// `db-setup.mjs` читає його, не вантажачи `simetra/server` і SDK S3.

const VARIABLES = [
  "SIMETRA_S3_ENDPOINT",
  "SIMETRA_S3_BUCKET",
  "SIMETRA_S3_ACCESS_KEY_ID",
  "SIMETRA_S3_SECRET_ACCESS_KEY",
  "SIMETRA_S3_REGION",
]

/** Відмова оператора: `message` — чотири частини й код, `code` — той самий код окремо. */
export class FilesScriptError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "FilesScriptError"
    this.code = code
  }
}

/**
 * Конфігурація S3 зі змінних; `undefined`, коли не задано жодної. Часткова
 * множина — відмова `files-config-incomplete`, як на старті сервера. Значення
 * змінних у повідомленнях не цитуються: там ключ доступу.
 */
export function fileStorageFromEnv(env) {
  const values = VARIABLES.map((name) => env[name] ?? "")
  const present = values.filter((value) => value !== "").length
  if (present === 0) return undefined
  if (present !== values.length) {
    const missing = VARIABLES.filter((_, index) => values[index] === "")
    throw new FilesScriptError(
      "files-config-incomplete",
      `File storage is half-configured: ${missing.join(", ")} not set. The five SIMETRA_S3_* variables are set together or not at all. Set the missing variables, or unset all five to run without file storage. (files-config-incomplete)`
    )
  }
  const [endpoint, bucket, accessKeyId, secretAccessKey, region] = values
  let protocol
  try {
    protocol = new URL(endpoint).protocol
  } catch {
    protocol = ""
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new FilesScriptError(
      "files-config-invalid",
      "SIMETRA_S3_ENDPOINT is not an http: or https: URL: the S3 client needs an absolute address. Set it to the address of the S3-compatible service, for example http://127.0.0.1:3900. (files-config-invalid)"
    )
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey, region }
}

/** Конфігурація, а без неї — відмова `files-not-configured` (скрипт без S3 нічого не робить). */
export function requireFileStorage(env, command) {
  const config = fileStorageFromEnv(env)
  if (config === undefined) {
    throw new FilesScriptError(
      "files-not-configured",
      `No file storage is configured: no SIMETRA_S3_* variable is set, and ${command} acts on the S3 bucket. Set SIMETRA_S3_ENDPOINT, SIMETRA_S3_BUCKET, SIMETRA_S3_ACCESS_KEY_ID, SIMETRA_S3_SECRET_ACCESS_KEY and SIMETRA_S3_REGION (pnpm db:dev up --files writes them into .env.dev). (files-not-configured)`
    )
  }
  return config
}
