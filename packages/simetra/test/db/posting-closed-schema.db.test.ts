import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PROVIDER_API_ROLES } from "simetra/model"
import {
  POLICY_SHELL,
  POLICY_SQL,
} from "../../src/compiler/__tests__/fixtures/policy-function"
import {
  reportNoteBlock,
  NOTE_TABLE,
} from "../../src/compiler/__tests__/fixtures/posting-k3"
import type { HandlerFixture } from "../../src/compiler/__tests__/fixtures/rights"
import { customTable, uuid } from "../../src/compiler/__tests__/helpers"
import { asRole, claimsFor, commandSteps, type Refusal } from "./connection"
import { postingSession, refusalOf } from "./posting.support"

/**
 * Запит рухів кличе допоміжну функцію закритої схеми (спека декларацій
 * функцій §5.8). Суддя його не відмовляє: проведення кличе обгортку від імені
 * власника. `EXECUTE` на обгортку має й роль запиту (типовий `PUBLIC`), тож
 * прямий виклик зупиняє лише схема, а це вердикт Postgres. Окрема база:
 * закриту схему дає дослівна політика, якої спільна фікстура не має.
 */

const USER = PROVIDER_API_ROLES.user
const WRAPPER = "public.task_report_report_note_movements(uuid)"

const helperBlock = (): HandlerFixture => ({
  layer: {
    ...reportNoteBlock().layer,
    "custom-tables/Badges/Badges.meta.json": customTable("Badges", {
      physicalName: "badges",
      scope: "none",
      rowLevelSecurity: "enabled",
      columns: [
        {
          id: uuid(9891),
          name: "id",
          physicalName: "id",
          type: "UUID",
          notNull: true,
        },
      ],
      primaryKey: { name: "badges_pkey", columns: ["id"] },
    }),
  },
  sql: {
    [POLICY_SQL]:
      `CREATE FUNCTION sets.f() RETURNS SETOF uuid LANGUAGE sql ${POLICY_SHELL} AS $$ SELECT b.id FROM public.badges b $$;\n` +
      `CREATE POLICY badges_read ON public.badges FOR SELECT TO ${USER} USING (id IN (SELECT sets.f()));\n` +
      "CREATE FUNCTION sets.h() RETURNS text LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT 'helped'::text $$;\n",
    "documents/TaskReport/TaskReport.sql": `-- @movements ReportNote
SELECT sets.h()
FROM public.task_report d
WHERE d.id = p_document_id
ORDER BY 1
-- @end
`,
  },
})

const session = postingSession("closed_schema", [helperBlock()], {
  debt: true,
})
const { key } = session

let tx: pg.Client

beforeAll(async () => {
  ;({ tx } = await session.setup())
}, 120_000)

afterAll(() => session.teardown(), 60_000)

/** Відповідь ролі запиту на оператор: рядки чи відмова. */
async function asUser(
  sql: string,
  params: unknown[]
): Promise<unknown[] | Refusal> {
  await tx.query("SAVEPOINT as_user")
  try {
    await asRole(tx, "user", claimsFor("user", key("w")))
    return (await tx.query(sql, params)).rows
  } catch (error) {
    return refusalOf(error)
  } finally {
    await tx.query("ROLLBACK TO SAVEPOINT as_user")
  }
}

describe("a movement query that calls a helper of a closed schema", () => {
  it("posts, while the schema refuses the wrapper called by the request role", async () => {
    await session.scenario(async () => {
      const draft = await session.draftReport(1)
      await tx.query(
        "UPDATE public.task_report_lines SET spent = 1 WHERE parent_id = $1",
        [draft.id]
      )
      // Обгортку роль виконати може й документ бачить: відмовляє саме схема.
      const { rows } = await tx.query(
        "SELECT has_function_privilege($1, $2, 'EXECUTE') AS wrapper, has_function_privilege($1, 'sets.h()', 'EXECUTE') AS helper, has_schema_privilege($1, 'sets', 'USAGE') AS usage",
        [USER, WRAPPER]
      )
      expect(rows).toEqual([{ wrapper: true, helper: true, usage: false }])
      expect(
        await asUser("SELECT id FROM public.task_report WHERE id = $1", [
          draft.id,
        ])
      ).toEqual([{ id: draft.id }])
      const direct = () =>
        asUser(`SELECT * FROM ${WRAPPER.replace("(uuid)", "($1::uuid)")}`, [
          draft.id,
        ])
      expect(await direct()).toMatchObject({
        code: "42501",
        message: "permission denied for schema sets",
      })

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
                  `SELECT note FROM public.${NOTE_TABLE} WHERE recorder_id = $1`,
                  [draft.id]
                )
              ).rows,
          },
        ]
      )
      expect(refusal).toBeUndefined()
      expect(completed[1]).toEqual([{ note: "helped" }])

      // Близнюк відмови: з `USAGE` той самий виклик віддає рядок.
      await tx.query(`GRANT USAGE ON SCHEMA sets TO ${USER}`)
      expect(await direct()).toEqual([{ note: "helped" }])
    })
  })
})
