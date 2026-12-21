// Клієнт S3 шаблону: єдине місце, де імпортується `@aws-sdk/*` (грант лінту
// `ALLOW.s3`), щоб SDK не розповзався по маршрутах і не обходив порт
// `FileStore`. Опції клієнта (path-style) — `s3ClientOptions` з
// `simetra/server`, ті самі, що в командах оператора `simetra files-bind` і
// `simetra files-reconcile` (`pnpm files:bind`, `pnpm files:reconcile`).
import { S3 } from "@aws-sdk/client-s3"
import {
  fromS3Client,
  s3ClientOptions,
  type FileStorageConfig,
  type FileStore,
} from "simetra/server"

/**
 * The `FileStore` over one bucket of an S3-compatible service (path-style
 * addressing). `config` is the parsed `fileStorageConfig` of `simetra/server`.
 */
export function s3FileStore(config: FileStorageConfig): FileStore {
  return fromS3Client(new S3(s3ClientOptions(config)), config.bucket)
}
