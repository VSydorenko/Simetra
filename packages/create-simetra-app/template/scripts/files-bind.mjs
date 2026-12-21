// `pnpm files:bind`: перша прив'язка бакета S3 до цієї бази (`bindFileStore`):
// маркер пишеться лише в цілком порожній бакет. Без неї завантаження дають
// `no-binding`. Повтор безпечний: той самий маркер — нічого не змінює.
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { openRuntime, requireFileStorage, storeOf } from "./files-runtime.mjs"

/** Прив'язує бакет; повертає код виходу. `deps` — для тестів. */
export async function runBind(
  env,
  { open = openRuntime, store = storeOf, out = console } = {}
) {
  try {
    const config = requireFileStorage(env, "files:bind")
    const { runtime, close } = await open(env)
    try {
      await runtime.bindFileStore(store(config))
    } finally {
      await close()
    }
    out.log("files:bind: the bucket is bound to this database")
    return 0
  } catch (error) {
    out.error(
      `files:bind: ${error instanceof Error ? error.message : String(error)}`
    )
    return 1
  }
}

function invokedAsCommand() {
  const invoked = process.argv[1]
  if (invoked === undefined) return false
  try {
    return (
      realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
}

if (invokedAsCommand()) process.exit(await runBind(process.env))
