// Клієнт S3 шаблону: єдине місце, де імпортується `@aws-sdk/*` (грант лінту
// `ALLOW.s3`), щоб SDK не розповзався по маршрутах і не обходив порт
// `FileStore`. Збирається ліниво й лише коли сховище налаштоване (Р-ПГ5Б-13):
// без змінних S3 застосунок працює без файлів, а імпорт модуля нічого не читає.
import { S3 } from "@aws-sdk/client-s3"
import { fromS3Client, type FileStore } from "simetra/server"
import { fileStorageConfig } from "./config"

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
  const client = new S3({
    endpoint: config.endpoint,
    region: config.region,
    // Garage і MinIO не розв'язують піддомени бакета
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  })
  const store = fromS3Client(client, config.bucket)
  cached = { key, store }
  return store
}
