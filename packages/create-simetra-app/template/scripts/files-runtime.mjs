// Спільне для `files-bind.mjs` і `files-reconcile.mjs`: сховище й рантайм
// команд. Клієнт S3 — той самий листовий модуль, що в сервера
// (`src/server/s3-store.ts`): Node 24 вантажить `.ts` зі зняттям типів.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { createCommandRuntime, fromPgPool } from "simetra/server"
import { s3FileStore } from "../src/server/s3-store.ts"
import { FilesScriptError, requireFileStorage } from "./files-config.mjs"

export { FilesScriptError, requireFileStorage }

/** `FileStore` над бакетом конфігурації — той самий, що в сервера. */
export function storeOf(config) {
  return s3FileStore(config)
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
