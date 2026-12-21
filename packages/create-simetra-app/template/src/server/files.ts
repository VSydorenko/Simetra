// Сховище файлів процесу: збирається ліниво й лише коли сховище налаштоване
// (Р-ПГ5Б-13): без змінних S3 застосунок працює без файлів, а імпорт модуля
// нічого не читає. Клієнт S3 будує `s3-store.ts`.
import type { FileStore } from "simetra/server"
import { fileStorageConfig } from "./config"
import { s3FileStore } from "./s3-store"

let cached: { key: string; store: FileStore } | undefined

/**
 * The `FileStore` of the configured S3-compatible service, or `undefined` when
 * none of the `SIMETRA_S3_*` variables is set (the file routes then refuse with
 * `files-not-configured`). A partial set throws, as at start.
 */
export function fileStore(): FileStore | undefined {
  const config = fileStorageConfig()
  if (config === undefined) return undefined
  // Ключ кешу — уся конфігурація: зміна оточення в тесті не віддає старий клієнт
  const key = JSON.stringify(config)
  if (cached?.key === key) return cached.store
  const store = s3FileStore(config)
  cached = { key, store }
  return store
}
