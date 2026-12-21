// `pnpm files:reconcile`: звірка бакета з базою (`reconcileFiles`) — єдина
// звірка, що видаляє осиротілі байти. Друкує `ReconcileReport` (JSON) у stdout,
// записи журналу звірки — у stderr. Таймера в процесі сервера немає: запуск —
// cron оператора. `refused` (звірка свідомо нічого не видалила) — ненульовий код.
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { openRuntime, requireFileStorage, storeOf } from "./files-runtime.mjs"

/** Звіряє бакет; повертає код виходу. `deps` — для тестів. */
export async function runReconcile(
  env,
  { open = openRuntime, store = storeOf, out = console } = {}
) {
  try {
    const config = requireFileStorage(env, "files:reconcile")
    const { runtime, close } = await open(env)
    let report
    try {
      report = await runtime.reconcileFiles(store(config), {
        log: (entry) => out.error(JSON.stringify(entry)),
      })
    } finally {
      await close()
    }
    out.log(JSON.stringify(report, null, 2))
    if (report.refused !== null) {
      out.error(
        `files:reconcile: the run deleted nothing on purpose (${report.refused}). Reconciliation refuses when the bucket may not match this database, for example on a standby or a foreign bucket. Fix the cause named in the log above (bind the bucket with pnpm files:bind, run on the primary) and run it again. (files-reconcile-refused)`
      )
      return 1
    }
    return 0
  } catch (error) {
    out.error(
      `files:reconcile: ${error instanceof Error ? error.message : String(error)}`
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

if (invokedAsCommand()) process.exit(await runReconcile(process.env))
