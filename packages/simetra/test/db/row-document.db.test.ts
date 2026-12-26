import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { uuid } from "../../src/compiler/__tests__/helpers"
import {
  ORG_ASSIGNMENTS_FILE,
  TASK_VIEWER_ID,
  TICKET_CHECKLIST_TABLE,
  TICKET_FILE,
  adminRoles,
  commandCoreLayer,
  ticketTree,
  compileRights,
  policyDomain,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { claimsFor, commandSteps } from "./connection"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  inMaintenance,
  insert,
  profileLayer,
  seedCommandCore,
  type Seed,
} from "./rights-seed"

/**
 * Документ рядка несе всі колонки, навіть коли поле застосунку назване
 * псевдонімом згенерованого запиту: Postgres спершу шукає голе ім'я серед
 * колонок. Форму тримає `row-document.test.ts`, тут — значення.
 */

const ASSIGNMENTS = "org_role_assignments"
const fields = (names: string[], from: number) =>
  names.map((physicalName, i) => ({
    id: uuid(from + i),
    name: `alias${physicalName.toUpperCase()}`,
    physicalName,
    type: "Integer",
  }))

/** Проєкт, де поля названо псевдонімами запитів над цими таблицями. */
function files(): Map<string, string> {
  const result = policyDomain(
    writeRoles(),
    adminRoles(),
    commandCoreLayer(),
    ticketTree(),
    profileLayer(),
    { [ORG_ASSIGNMENTS_FILE]: { attributes: fields(["l", "o", "n"], 98800) } }
  )
  const ticket = JSON.parse(result.get(TICKET_FILE)!) as {
    tabularSections: { attributes: object[] }[]
  }
  ticket.tabularSections[0]!.attributes.push(...fields(["n", "r"], 98810))
  return result.set(TICKET_FILE, JSON.stringify(ticket))
}

describe("row document", () => {
  const tx = describeTransaction()
  let ids: Seed = {}
  let checkBody = ""
  const assignment = randomUUID()

  /** Рядок призначення за переліком колонок каталогу — без `to_jsonb` рядка. */
  const assignmentDocument = async () => {
    const columns = await tx.client().query<{ name: string }>(
      `SELECT attname AS name FROM pg_attribute
       WHERE attrelid = 'public.${ASSIGNMENTS}'::regclass AND attnum > 0 AND NOT attisdropped`
    )
    const pairs = columns.rows.map(({ name }) => `'${name}', a."${name}"`)
    const { rows } = await tx.client().query<{
      doc: unknown
    }>(`SELECT jsonb_build_object(${pairs.join(", ")}) AS doc FROM public.${ASSIGNMENTS} a WHERE a.id = $1`, [assignment])
    return rows[0]!.doc
  }

  beforeAll(async () => {
    const result = await compileRights(files())
    expect(result.diagnostics).toEqual([])
    checkBody = result.model!.sqlUnits.find(
      (u) => u.identity === "function:simetra.rights_tx_check()"
    )!.sql
    const client = await tx.open()
    await deploy(client, result.model!)
    ids = await seedCommandCore(client)
    await insert(client, ASSIGNMENTS, {
      org_id: ids.A,
      ...assignmentRow(ids["tw@A"]!, { archetype: TASK_VIEWER_ID }),
      id: assignment,
      l: 1,
      o: 2,
      n: 3,
    })
  }, 120_000)
  afterAll(() => tx.close())

  it("the journal keeps the whole row before and after a change", async () => {
    const client = tx.client()
    const before = await assignmentDocument()
    await inMaintenance(client, () =>
      client.query(`UPDATE public.${ASSIGNMENTS} SET l = 4 WHERE id = $1`, [
        assignment,
      ])
    )
    const { rows } = await client.query(
      `SELECT before, after FROM simetra.rights_journal
       WHERE row_id = $1 AND operation = 'UPDATE'`,
      [assignment]
    )
    expect(rows).toEqual([{ before, after: await assignmentDocument() }])
  })

  // Запит узято з тіла згенерованої функції: значення дає він, а не копія.
  it("the live row of the transaction check is the whole row", async () => {
    const live = new RegExp(
      `SELECT \\S+ AS doc FROM public\\.${ASSIGNMENTS} l WHERE l\\.id = v_pending\\.key`
    ).exec(checkBody)
    expect(live).not.toBeNull()
    const { rows } = await tx
      .client()
      .query(live![0].replace("v_pending.key", "$1"), [assignment])
    expect(rows).toEqual([{ doc: await assignmentDocument() }])
  })

  it("the kernel answers with whole tabular rows", async () => {
    const id = randomUUID()
    const line = { id: randomUUID(), n: 5, r: 6, line_region_id: ids.r1 }
    const { completed, refusal } = await commandSteps(
      tx.client(),
      claimsFor("user", ids.tw!),
      [
        {
          context: { action: "create", object: "ticket", root: id },
          sql: "SELECT public.ticket_save($1::jsonb, NULL, NULL)::jsonb AS r",
          params: [
            JSON.stringify({
              id,
              org_id: ids.A,
              tabular: { [TICKET_CHECKLIST_TABLE]: [line] },
            }),
          ],
        },
      ]
    )
    expect(refusal).toBeUndefined()
    expect(completed).toMatchObject([
      { rows: [{ r: { id, tabular: { [TICKET_CHECKLIST_TABLE]: [line] } } }] },
    ])
  })
})
