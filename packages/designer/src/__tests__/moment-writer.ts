// Дитячий процес `project-timezone.db.test.ts`: пояс процесу Node ставить лише
// його власне оточення (`TZ`). Вводить місцевий час проєкту так, як поле
// картки, створює й проводить `Entry` і друкує, у якому поясі жив і який момент
// записав.
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import pg from "pg"
import {
  zonedTimeToMoment,
  type Operation,
  type RuntimeCatalog,
} from "simetra/model"
import { createCommandRuntime, fromPgPool } from "simetra/server"

/** What the test passes in `MOMENT_WRITER`. */
export interface MomentWriterInput {
  database: string
  /** A file with the runtime catalog. */
  catalog: string
  user: string
  org: string
  region: string
  /** The local time as the input gives it. */
  local: string
}

const input = JSON.parse(process.env.MOMENT_WRITER!) as MomentWriterInput
const catalog = JSON.parse(
  readFileSync(input.catalog, "utf8")
) as RuntimeCatalog
const entered = zonedTimeToMoment(input.local, catalog.timezone)
if (entered.kind !== "single") throw new Error(entered.kind)
const pool = new pg.Pool({ connectionString: input.database, max: 2 })
try {
  const runtime = await createCommandRuntime({
    database: fromPgPool(pool),
    catalog,
  })
  const object = { kind: "Document", name: "Entry" }
  const id = randomUUID()
  await runtime.run({ sub: input.user, is_anonymous: false }, [
    {
      action: "create",
      object,
      id,
      values: { org: input.org, date: entered.moment, place: input.region },
    },
    { action: "post", object, id },
  ] as Operation[])
  // Година, яку той самий текст дав би в поясі процесу.
  const processZone = new Date(input.local).toISOString()
  process.stdout.write(JSON.stringify({ moment: entered.moment, processZone }))
} finally {
  await pool.end()
}
