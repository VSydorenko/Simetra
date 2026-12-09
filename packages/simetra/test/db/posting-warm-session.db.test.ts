import pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import { REPORT_LINES_TABLE } from "../../src/compiler/__tests__/fixtures/posting-k3"
import { claimsFor, commandSteps, setLocalSetting } from "./connection"
import { NOW, postingSession } from "./posting.support"

/**
 * Тепла сесія: `<doc>_post_movements` уже виконувалась у цьому з'єднанні, а
 * потім таблиця рухів змінила порядок колонок (`DROP` + `ADD`, як у
 * `posting-column-order`). Кеш плану plpgsql-функції тримає форму рядка-шаблону
 * з часу першого виклику; позиційне `v_t := v_r` тоді мовчки кладе значення не
 * у свої колонки. `ALTER` іде у тій самій сесії-транзакції між двома
 * проведеннями й відкочується разом зі сценарієм: нічого не лишається.
 */

const session = postingSession("warm_session")
const { key, insertRow, draftReport } = session

let tx: pg.Client

beforeAll(async () => {
  ;({ tx } = await session.setup())
}, 120_000)

afterAll(() => session.teardown(), 60_000)

async function reportWithLine(
  region: string,
  spent: string,
  grade: string
): Promise<string> {
  const draft = await draftReport(0, key("A"), { text: "t" })
  await insertRow(REPORT_LINES_TABLE, {
    id: randomUUID(),
    org_id: key("A"),
    parent_id: draft.id,
    line_number: 1,
    spent,
    region_id: region,
    grade,
  })
  return draft.id
}

function postAndRead(id: string) {
  const context: CommandContext = {
    action: "post",
    object: "task_report",
    root: id,
  }
  return commandSteps(tx, claimsFor("user", key("w")), [
    {
      context,
      sql: "SELECT public.task_report_post($1::uuid, (SELECT version FROM public.task_report WHERE id = $1))",
      params: [id],
    },
    {
      check: async (c) =>
        (
          await c.query(
            "SELECT grade::text AS grade, hours::text AS hours FROM public.task_hours WHERE recorder_id = $1",
            [id]
          )
        ).rows,
    },
  ])
}

describe("warm session after ALTER TABLE of the movements table", () => {
  it("post writes every value into its own column when the table changed after the function ran in this session", async () => {
    await session.scenario(async () => {
      const region = randomUUID()
      await insertRow("region", { id: region, org_id: key("A") })
      const first = await reportWithLine(region, "3", "1.5")
      const second = await reportWithLine(region, "7", "2.5")

      // Перше проведення прогріває плани функції в цій сесії
      const warm = await postAndRead(first)
      expect(warm.refusal).toBeUndefined()
      expect(warm.completed[1]).toEqual([{ grade: "1.50", hours: "3.00" }])

      // `DROP COLUMN` знімає й індекси з колонкою: відтворюємо їх
      const indexes = (
        await tx.query(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'task_hours'"
        )
      ).rows.map((r) => r.indexdef as string)
      await tx.query("ALTER TABLE public.task_hours DROP COLUMN grade")
      await tx.query("ALTER TABLE public.task_hours DROP COLUMN hours")
      await tx.query(
        "ALTER TABLE public.task_hours ADD COLUMN hours numeric(10,2), ADD COLUMN grade numeric(12,2)"
      )
      const kept = new Set(
        (
          await tx.query(
            "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'task_hours'"
          )
        ).rows.map((r) => r.indexdef as string)
      )
      for (const definition of indexes)
        if (!kept.has(definition)) await tx.query(definition)

      const { completed, refusal } = await postAndRead(second)
      expect(refusal).toBeUndefined()
      expect(completed[1]).toEqual([{ grade: "2.50", hours: "7.00" }])
    })
  })
})

/**
 * Шлях реального розгортання: сесія A проводить документ 1 і комітить, окреме
 * з'єднання власника комітить `ALTER`, A у тому ж з'єднанні проводить
 * документ 2. Кеш плану A інвалідується лише повідомленнями про закомічену зміну
 * з іншої сесії. Дані закомічені в окремій тегованій базі, яку знімає `teardown`.
 */
describe("warm session after a committed ALTER from another session", () => {
  const committed = postingSession("warm_session_commit")
  let a: pg.Client
  let b: pg.Client

  beforeAll(async () => {
    await committed.setup(async (_client, row) => {
      // Різні тенанти: `ReportNote` — один рух на тенанта, тож другий документ
      // у тому ж тенанті впав би на унікальному ключі після першого
      for (const [name, org, spent, grade] of [
        ["first", "A", "3", "1.5"],
        ["second", "A2", "7", "2.5"],
      ] as const) {
        const region = randomUUID()
        await row(`${name}_region`, "region", {
          id: region,
          org_id: committed.key(org),
        })
        await row(name, "task_report", {
          org_id: committed.key(org),
          date: NOW,
          text: "t",
        })
        await row(`${name}_line`, REPORT_LINES_TABLE, {
          org_id: committed.key(org),
          parent_id: committed.key(name),
          line_number: 1,
          spent,
          region_id: region,
          grade,
        })
      }
    })
    a = await committed.db.connect()
    b = await committed.db.connect()
  }, 120_000)

  afterAll(async () => {
    await a?.query("ROLLBACK").catch(() => undefined)
    await a?.end()
    await b?.query("ROLLBACK").catch(() => undefined)
    await b?.end()
    await committed.teardown()
  }, 60_000)

  const read = async (c: pg.Client, id: string) =>
    (
      await c.query(
        "SELECT grade::text AS grade, hours::text AS hours FROM public.task_hours WHERE recorder_id = $1",
        [id]
      )
    ).rows

  it("post writes every value into its own column after another session committed the column reorder", async () => {
    const first = committed.key("first")
    const second = committed.key("second")

    // Документ 1: проведення комітиться, плани функції в A теплі
    await a.query("BEGIN")
    await setLocalSetting(
      a,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(claimsFor("user", committed.key("w")))
    )
    await setLocalSetting(
      a,
      COMMAND_SETTING,
      JSON.stringify({ action: "post", object: "task_report", root: first })
    )
    await a.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
    await a.query(
      "SELECT public.task_report_post($1::uuid, (SELECT version FROM public.task_report WHERE id = $1))",
      [first]
    )
    // `SET LOCAL ROLE` знімає `COMMIT`: читання — уже власником
    await a.query("COMMIT")
    expect(await read(a, first)).toEqual([{ grade: "1.50", hours: "3.00" }])

    // Сесія B: той самий `DROP`/`ADD`, що в posting-column-order, комітиться
    await b.query("BEGIN")
    const indexes = (
      await b.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'task_hours'"
      )
    ).rows.map((r) => r.indexdef as string)
    await b.query("ALTER TABLE public.task_hours DROP COLUMN grade")
    await b.query("ALTER TABLE public.task_hours DROP COLUMN hours")
    await b.query(
      "ALTER TABLE public.task_hours ADD COLUMN hours numeric(10,2), ADD COLUMN grade numeric(12,2)"
    )
    const kept = new Set(
      (
        await b.query(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'task_hours'"
        )
      ).rows.map((r) => r.indexdef as string)
    )
    for (const definition of indexes)
      if (!kept.has(definition)) await b.query(definition)
    await b.query("COMMIT")

    // Документ 2 у тому самому з'єднанні A
    await a.query("BEGIN")
    const { completed, refusal } = await commandSteps(
      a,
      claimsFor("user", committed.key("w")),
      [
        {
          context: { action: "post", object: "task_report", root: second },
          sql: "SELECT public.task_report_post($1::uuid, (SELECT version FROM public.task_report WHERE id = $1))",
          params: [second],
        },
        { check: (c) => read(c, second) },
      ]
    )
    await a.query("ROLLBACK")
    expect(refusal).toBeUndefined()
    expect(completed[1]).toEqual([{ grade: "2.50", hours: "7.00" }])
  })
})
