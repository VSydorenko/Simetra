// Конфігурація S3 для скриптів оператора — той самий розбір, що на старті
// сервера (`fileStorageConfig` у `src/server/config.ts`): Node 24 вантажить
// `.ts` зі зняттям типів, як `../simetra.config.ts` в інших скриптах. Тут лише
// відмова стає `FilesScriptError` з кодом. Модуль без важких імпортів:
// `db-setup.mjs` читає його, не вантажачи `simetra/server` і SDK S3.
import {
  fileStorageConfig,
  FileStorageConfigError,
} from "../src/server/config.ts"

/** Відмова оператора: `message` — чотири частини й код, `code` — той самий код окремо. */
export class FilesScriptError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "FilesScriptError"
    this.code = code
  }
}

/**
 * Конфігурація S3 зі змінних; `undefined`, коли не задано жодної. Відмова
 * розбору сервера — `FilesScriptError` з її кодом і повідомленням.
 */
export function fileStorageFromEnv(env) {
  try {
    return fileStorageConfig(env)
  } catch (error) {
    if (error instanceof FileStorageConfigError) {
      throw new FilesScriptError(error.code, error.message)
    }
    throw error
  }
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
