import pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { CommandContext } from "simetra/model"
import { REPORT_LINES_TABLE } from "../../src/compiler/__tests__/fixtures/posting-k3"
import { claimsFor, commandSteps } from "./connection"
import { postingSession } from "./posting.support"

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
