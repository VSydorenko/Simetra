// Спільне для `files-bind.mjs` і `files-reconcile.mjs`: сховище й рантайм
// команд. Скрипти запускає голий `node`, який не вантажить `src/server/*.ts`,
// тому клієнт S3 збирається тут так само, як у `src/server/files.ts`
// (`@aws-sdk/*` у `scripts/` лінт шаблону не обмежує).
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { S3 } from "@aws-sdk/client-s3"
import pg from "pg"
import { createCommandRuntime, fromPgPool, fromS3Client } from "simetra/server"
import { FilesScriptError, requireFileStorage } from "./files-config.mjs"

export { FilesScriptError, requireFileStorage }

/** `FileStore` над бакетом конфігурації; клієнт — як у `src/server/files.ts`. */
export function storeOf(config) {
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

const GENERATED = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "generated",
  "runtime-catalog.json"
)

/**
 * Рантайм команд роллю `simetra_runtime` (DSN із оточення) над каталогом із
 * `generated/`. Повертає рантайм і `close`, який закриває пул.
 */
export async function openRuntime(env) {
  const url = env.SIMETRA_RUNTIME_DATABASE_URL ?? ""
  if (url === "") {
    throw new FilesScriptError(
      "files-runtime-url-missing",
      "SIMETRA_RUNTIME_DATABASE_URL is not set: the file commands run under the runtime login role, like the server. Set it to the DSN of simetra_runtime (pnpm db:dev up writes it into .env.dev). (files-runtime-url-missing)"
    )
  }
  const pool = new pg.Pool({ connectionString: url, max: 2 })
  try {
    const runtime = await createCommandRuntime({
      database: fromPgPool(pool),
      catalog: JSON.parse(readFileSync(GENERATED, "utf8")),
    })
    return { runtime, close: () => pool.end() }
  } catch (error) {
    await pool.end()
    throw error
  }
}
