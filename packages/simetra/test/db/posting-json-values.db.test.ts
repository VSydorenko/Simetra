import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { jsonValuesBlock } from "../../src/compiler/__tests__/fixtures/posting-k3"
import { claimsFor, commandSteps } from "./connection"
import { postingSession } from "./posting.support"

/**
 * Рядок рухів `post_movements` збирається поле за полем, а не через JSON
 * (`docs/architecture/posting.md` «Привілейований шлях»): значення `Json`
 * доходять до таблиці рухів без змін. Окрема база: запит `TaskHours` тут блок
 * SQL, а регістр має два вимірі `Json`.
 */

const session = postingSession("json_values", [jsonValuesBlock()])
const { key } = session

let tx: pg.Client

beforeAll(async () => {
  ;({ tx } = await session.setup())
}, 120_000)

afterAll(() => session.teardown(), 60_000)

describe("Json values of a movement", () => {
  it("an array of arrays of different lengths and a JSON null in a required attribute arrive unchanged", async () => {
    await session.scenario(async () => {
      const draft = await session.draftReport(1, key("A"), {})
      await tx.query(
        "UPDATE public.task_report_lines SET spent = 1 WHERE parent_id = $1",
        [draft.id]
      )
      const { completed, refusal } = await commandSteps(
        tx,
        claimsFor("user", key("w")),
        [
          {
            context: { action: "post", object: "task_report", root: draft.id },
            sql: "SELECT public.task_report_post($1::uuid, (SELECT version FROM public.task_report WHERE id = $1))",
            params: [draft.id],
          },
          {
            check: async (c) =>
              (
                await c.query(
                  "SELECT payload::text AS payload, meta::text AS meta, array_ndims(payload) AS ndims, jsonb_typeof(meta) AS meta_type FROM public.task_hours WHERE recorder_id = $1",
                  [draft.id]
                )
              ).rows,
          },
        ]
      )
      expect(refusal).toBeUndefined()
      // Елементи-масиви лишаються елементами одновимірного масиву; JSON
      // `null` — значенням `jsonb` (у тексті масиву в лапках), не SQL `NULL`
      expect(completed[1]).toEqual([
        {
          payload: '{"[1, 2]",[3],"null"}',
          meta: "null",
          ndims: 1,
          meta_type: "null",
        },
      ])
    })
  })
})
