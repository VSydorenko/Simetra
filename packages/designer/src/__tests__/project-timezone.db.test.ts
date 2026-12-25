import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, expect, it } from "vitest"
import { dateInZone } from "simetra/model"
import type { MomentWriterInput } from "./moment-writer"
import { LEDGER_TABLE, heldPostingTarget } from "./posting-runtime.support"
import { heldLogin, type Env } from "./tenant-creation.support"

/**
 * Введений місцевий час за Києвом дає рух того самого дня, хоч процес живе в
 * Нью-Йорку. DB, бо день руху й місяць підсумків рахує сама база: документ,
 * проведення й тригер підсумків.
 */
const PROJECT_ZONE = "Europe/Kyiv"
const PROCESS_ZONE = "America/New_York"

const target = heldPostingTarget({
  "project.meta.json": { timezone: PROJECT_ZONE },
})
let url = ""
const login = heldLogin(() => url, "project_timezone")
let env: Env

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

// Перший випадок у UTC — той самий день; другий у UTC — ще 31 грудня, тож лише
// він відрізняє пояс проєкту від UTC. `processZone` доводить, що процес справді
// жив в іншому поясі.
it.each([
  {
    local: "2026-12-31T23:30",
    moment: "2026-12-31T21:30:00Z",
    processZone: "2027-01-01T04:30:00.000Z",
    day: "2026-12-31",
    month: "2026-12-01",
  },
  {
    local: "2027-01-01T00:30",
    moment: "2026-12-31T22:30:00Z",
    processZone: "2027-01-01T05:30:00.000Z",
    day: "2027-01-01",
    month: "2027-01-01",
  },
])(
  "$local entered in another process zone posts to the day and the month of the project",
  async ({ local, moment, processZone, day, month }) => {
    const region = randomUUID()
    await env.owner.query(
      "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
      [region, env.users.org]
    )
    // Поруч із метаданими цілі: теку прибирає вона сама
    const catalog = join(dirname(env.dir), "runtime-catalog.json")
    await writeFile(catalog, JSON.stringify(env.catalog))
    const input: MomentWriterInput = {
      database: env.login,
      catalog,
      user: env.users.w!,
      org: env.users.org!,
      region,
      local,
    }
    const tsx = pathToFileURL(
      createRequire(import.meta.url).resolve("tsx")
    ).href
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", tsx, join(import.meta.dirname, "moment-writer.ts")],
      {
        env: {
          ...process.env,
          TZ: PROCESS_ZONE,
          MOMENT_WRITER: JSON.stringify(input),
        },
        timeout: 60_000,
      }
    )
    expect(JSON.parse(stdout)).toEqual({ moment, processZone })

    const { rows: movements } = await env.owner.query(
      `SELECT ${dateInZone("period", `'${PROJECT_ZONE}'`)}::text AS day
       FROM public.${LEDGER_TABLE} WHERE place_id = $1`,
      [region]
    )
    expect(movements).toEqual([{ day }])
    const { rows: months } = await env.owner.query(
      `SELECT month::text, count_receipt::text AS receipt
       FROM public.${LEDGER_TABLE}_turnovers_month WHERE place_id = $1`,
      [region]
    )
    expect(months).toEqual([{ month, receipt: "7" }])
  }
)
