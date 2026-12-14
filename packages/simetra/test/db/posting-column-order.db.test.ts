import pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CommandContext } from "simetra/model"
import { REPORT_LINES_TABLE } from "../../src/compiler/__tests__/fixtures/posting-k3"
import { claimsFor, commandSteps } from "./connection"
import { postingSession } from "./posting.support"

/**
 * `<doc>_post_movements` збирає рядок рухів за іменем колонки, не за позицією
 * (`docs/architecture/posting.md` «Привілейований шлях»): порядок колонок живої
 * таблиці — історія її `ALTER` (проведення само додає колонки реєстратора до
 * наявних таблиць рухів), а знімок порядком не керує. Окремий набір: `ALTER`
 * комітиться до першого виклику функції в сесії. Теплу сесію (функція вже
 * виконувалась, `ALTER` з іншої сесії) покриває власний випадок у
 * `posting-warm-session`.
 */

const session = postingSession("column_order")
const { key, insertRow, draftReport } = session

let tx: pg.Client

beforeAll(async () => {
  ;({ tx } = await session.setup(async (client) => {
    // `grade` і `hours` міняються місцями в живій таблиці, типи ті самі
    // (`numeric(12,2)` і `numeric(10,2)`): позиційне присвоєння мовчки поміняло
    // б їхні значення. `DROP COLUMN` знімає й індекси з цією колонкою (код
    // ключа), тож їх відтворюємо з їхніх визначень.
    const indexes = (
      await client.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'task_hours'"
      )
    ).rows.map((r) => r.indexdef as string)
    await client.query("ALTER TABLE public.task_hours DROP COLUMN grade")
    await client.query("ALTER TABLE public.task_hours DROP COLUMN hours")
    await client.query(
      "ALTER TABLE public.task_hours ADD COLUMN hours numeric(10,2), ADD COLUMN grade numeric(12,2)"
    )
    const kept = new Set(
      (
        await client.query(
          "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'task_hours'"
        )
      ).rows.map((r) => r.indexdef as string)
    )
    for (const definition of indexes)
      if (!kept.has(definition)) await client.query(definition)
  }))
}, 120_000)

afterAll(() => session.teardown(), 60_000)

describe("column order of the movements table", () => {
  it("post writes every value into its own column when the live order differs from the snapshot", async () => {
    await session.scenario(async () => {
      const region = randomUUID()
      await insertRow("region", { id: region, org_id: key("A") })
      const draft = await draftReport(0, key("A"), { text: "t" })
      await insertRow(REPORT_LINES_TABLE, {
        id: randomUUID(),
        org_id: key("A"),
        parent_id: draft.id,
        line_number: 1,
        spent: "3",
        region_id: region,
        grade: "1.5",
      })
      const context: CommandContext = {
        action: "post",
        object: "task_report",
        root: draft.id,
      }
      const { completed, refusal } = await commandSteps(
        tx,
        claimsFor("user", key("w")),
        [
          {
            context,
            sql: "SELECT public.task_report_post($1::uuid, (SELECT version FROM public.task_report WHERE id = $1))",
            params: [draft.id],
          },
          {
            check: async (c) =>
              (
                await c.query(
                  "SELECT line_number, org_id, region_id, grade::text AS grade, movement_type, hours::text AS hours, active FROM public.task_hours WHERE recorder_id = $1",
                  [draft.id]
                )
              ).rows,
          },
        ]
      )
      expect(refusal).toBeUndefined()
      expect(completed[1]).toEqual([
        {
          line_number: 1,
          org_id: key("A"),
          region_id: region,
          grade: "1.50",
          movement_type: "Receipt",
          hours: "3.00",
          active: true,
        },
      ])
    })
  })
})
