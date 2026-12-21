// Клієнт S3 шаблону: єдине місце, де імпортується `@aws-sdk/*` (грант лінту
// `ALLOW.s3`), щоб SDK не розповзався по маршрутах і не обходив порт
// `FileStore`. Листовий модуль — лише SDK і `simetra/server`, без відносних
// імпортів: його вантажать і сервер (`files.ts`), і скрипти оператора
// (`scripts/files-runtime.mjs`) голим `node` зі зняттям типів.
import { S3 } from "@aws-sdk/client-s3"
import { fromS3Client, type FileStore } from "simetra/server"

/**
 * The `FileStore` over one bucket of an S3-compatible service (path-style
 * addressing). `config` is the parsed `fileStorageConfig` of `config.ts`.
 */
export function s3FileStore(config: {
  endpoint: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}): FileStore {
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
  return fromS3Client(client, config.bucket)
}
