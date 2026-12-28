import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { SIGNAL_OUTBOX, channelTopic, type CommandContext } from "simetra/model"
import {
  CREW_KEEPER_ID,
  CREW_KIND_ID,
  CREW_STOCK_ID,
  CREW_STOCK_TABLE,
  CREW_TABLE,
  REPORT_LINES_TABLE,
  crewStockLayer,
} from "../../src/compiler/__tests__/fixtures/posting-k3"
import {
  ORG_KIND_ID,
  ORG_MEMBER_ROLE_ID,
  ROLE_FILE,
  TASK_ID,
  grant,
  objects,
  role,
} from "../../src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import {
  type CommandStep,
  type Refusal,
  claimsFor,
  commandAs,
  commandSteps,
  queryAs,
} from "./connection"
import { NOW, postingSession } from "./posting.support"
import { assignmentRow, insert } from "./rights-seed"

/**
 * Сигнал регістра (`docs/architecture/registers.md` «Сигнал»): `invalidate` з
 * функцій рухів, канал регістра в оракулі й відмова ролі команд у канал
 * регістра. DB, бо вердикт виносить Postgres: що пише привілейована функція в
 * outbox у транзакції ядра, що повертає оракул під claims і що пропускає
 * політика outbox ролі команд. Помічники — `posting.support.ts`; кожен кейс — у
 * точці збереження власника.
 */

const HOURS_ID = uuid(6530)
const TURNOVER_ID = uuid(9820)
/** `ReportNote`: регістр відомостей, підлеглий реєстратору. */
const NOTE_ID = uuid(9830)
const HOURS_REGION_READER_ID = uuid(9897)
const OUTBOX = `${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name}`

/**
 * Читач `TaskHours` лише з обсягом виміру `region`
 * (`docs/architecture/realtime.md` «Авторизація каналу»).
 */
const HOURS_REGION_READER = {
  layer: {
    [ROLE_FILE("HoursRegionReader")]: role(
      HOURS_REGION_READER_ID,
      "HoursRegionReader",
      { scopeKind: "org" },
      {
        grants: [
          grant(objects(["AccumulationRegister", "TaskHours"]), ["read"], {
            dimension: "region",
          }),
        ],
      }
    ),
  },
  sql: {},
}

const session = postingSession("register_signal", [
  { layer: crewStockLayer(), sql: {} },
  HOURS_REGION_READER,
])
const { key, scenario, insertRow, draftReport } = session

let tx: pg.Client

beforeAll(async () => {
  ;({ tx } = await session.setup(async (client, row) => {
    const ids = session.ids
    const member = async (user: string, org: string, archetype: string) => {
      await row(`${user}@${org}`, "org_member", {
        org_id: ids[org],
        user_id: ids[user],
      })
      await insert(client, "org_role_assignments", {
        org_id: ids[org],
        ...assignmentRow(ids[`${user}@${org}`]!, { archetype }),
      })
    }
    // `m` читає `TaskHours` у `A` (обсяг `any` через `OrgMember`), `d` — лише
    // з обсягом виміру; `w` з набору сесії регістра не читає
    ids.m = await signUp(client)
    await member("m", "A", ORG_MEMBER_ROLE_ID)
    ids.d = await signUp(client)
    await member("d", "A", HOURS_REGION_READER_ID)
    // `k` проводить документ-корінь `K` свого виду `crew`
    ids.k = await signUp(client)
    await row("K", CREW_TABLE, { date: NOW })
    await row("k@K", "crew_member", { crew_id: ids.K, user_id: ids.k })
    await insert(client, "crew_role_assignments", {
      crew_id: ids.K,
      ...assignmentRow(ids["k@K"]!, { archetype: CREW_KEEPER_ID }),
    })
  }))
}, 120_000)

afterAll(() => session.teardown(), 60_000)

interface OutboxRow {
  channel: string
  data: Record<string, unknown>
}

/** Рядки outbox у порядку вставки без `id` штампа — читає власник. */
const outbox = async (client: pg.Client): Promise<OutboxRow[]> =>
  (
    await client.query<OutboxRow>(
      `SELECT payload ->> 'channel' AS channel, (payload -> 'data') - 'id' AS data FROM ${OUTBOX} ORDER BY id`
    )
  ).rows
const readOutbox: CommandStep = { check: outbox }

const changes = (kind: string, scope: string, object: string) =>
  channelTopic({ kind: "changes", scopeKindId: kind, scope, object })

/** Рядок `invalidate` регістра: `data` рівно `{ object, op }`. */
const invalidated = (kind: string, scope: string, register: string) => ({
  channel: changes(kind, scope, register),
  data: { object: register, op: "invalidate" },
})

const context = (
  object: string,
  action: string,
  id: string
): CommandContext => ({ action, object, root: id })
const kernel = (object: string, fn: string, action: string, id: string) => ({
  context: context(object, action, id),
  sql: `SELECT public.${object}_${fn}($1::uuid, (SELECT version FROM public.${object} WHERE id = $1))`,
  params: [id],
})
const postReport = (id: string) => kernel("task_report", "post", "post", id)
const unpostReport = (id: string) =>
  kernel("task_report", "unpost", "unpost", id)

async function run(user: string, steps: readonly CommandStep[]) {
  const outcome = await commandSteps(tx, claimsFor("user", key(user)), steps)
  expect(outcome.refusal).toBeUndefined()
  return outcome.completed
}

/** Звіт у `A` з `lines` рядками ТЧ: кожен рядок — рух `TaskHours` і `TaskTurnover`. */
async function report(lines: number): Promise<string> {
  const draft = await draftReport(0)
  for (let n = 1; n <= lines; n++)
    await insertRow(REPORT_LINES_TABLE, {
      id: randomUUID(),
      org_id: key("A"),
      parent_id: draft.id,
      line_number: n,
      spent: "1",
    })
  return draft.id
}

/** Рядки outbox, які дописано між двома кроками `readOutbox` (засів теж пише outbox). */
const added = (before: unknown, after: unknown) =>
  (after as OutboxRow[]).slice((before as OutboxRow[]).length)

/** Рядки регістрів (не документа) серед доданих. */
const registerRows = (rows: OutboxRow[]) =>
  rows.filter((r) => r.data.op === "invalidate")

describe("invalidate of the movement functions", () => {
  it("after post the register row carries no key values: data is exactly { object, op } on (kind, document scope, register)", async () => {
    await scenario(async () => {
      const id = await report(1)
      const [before, , after] = await run("w", [
        readOutbox,
        postReport(id),
        readOutbox,
      ])
      // Ядро шле сигнал шапки після функції рухів, тож рядок документа — останній
      expect(added(before, after)).toEqual([
        invalidated(ORG_KIND_ID, key("A"), HOURS_ID),
        invalidated(ORG_KIND_ID, key("A"), TURNOVER_ID),
        {
          channel: changes(ORG_KIND_ID, key("A"), uuid(6540)),
          data: {
            object: uuid(6540),
            op: "update",
            keys: { id },
            row_ver: expect.any(Number) as unknown as number,
          },
        },
      ])
    })
  })

  it("post signals each register whose movements changed and none whose query is empty with no old movements", async () => {
    await scenario(async () => {
      const empty = await report(0)
      const moved = await report(2)
      const [start, , none, , some] = await run("w", [
        readOutbox,
        postReport(empty),
        readOutbox,
        postReport(moved),
        readOutbox,
      ])
      expect(registerRows(added(start, none))).toEqual([])
      expect(registerRows(added(none, some))).toEqual([
        invalidated(ORG_KIND_ID, key("A"), HOURS_ID),
        invalidated(ORG_KIND_ID, key("A"), TURNOVER_ID),
      ])
    })
  })

  it("unpost signals each register whose movements it deleted", async () => {
    await scenario(async () => {
      const id = await report(1)
      // `c` має `unpost`; рядки проведення лишаються до кроку `before`
      const [, before, , after] = await run("c", [
        postReport(id),
        readOutbox,
        unpostReport(id),
        readOutbox,
      ])
      expect(registerRows(added(before, after))).toEqual([
        invalidated(ORG_KIND_ID, key("A"), HOURS_ID),
        invalidated(ORG_KIND_ID, key("A"), TURNOVER_ID),
      ])
    })
  })

  it("a rolled-back post leaves no row: the signal is written in the transaction of the write", async () => {
    await scenario(async () => {
      const id = await report(1)
      const start = await outbox(tx)
      const [, inside] = await run("w", [postReport(id), readOutbox])
      expect(registerRows(added(start, inside))).toEqual([
        invalidated(ORG_KIND_ID, key("A"), HOURS_ID),
        invalidated(ORG_KIND_ID, key("A"), TURNOVER_ID),
      ])
      // `commandSteps` відкочує свою точку збереження — як ROLLBACK команди
      expect(await outbox(tx)).toEqual(start)
    })
  })
})

describe("the register channel in signal_topic_allowed", () => {
  const TOPIC_SQL = "SELECT simetra.signal_topic_allowed($1, $2) AS v"
  /** Відповідь оракула: відправка — під роллю команд, підписка — під роллю запиту. */
  async function allowed(
    user: string,
    topic: [kind: string, scope: string, object: string],
    send: boolean
  ): Promise<boolean> {
    const [kind, scope, object] = topic
    const params = [changes(kind, key(scope), object), send]
    const claims = claimsFor("user", key(user))
    const result = send
      ? await commandAs<{ v: boolean }>(tx, claims, undefined, TOPIC_SQL, {
          params,
        })
      : await queryAs<{ v: boolean }>(tx, "user", claims, TOPIC_SQL, params)
    if (!("rows" in result)) throw new Error(JSON.stringify(result))
    return result.rows[0]!.v
  }

  it.each([
    [
      "send to own tenant by a writer without the read right",
      "w",
      "A",
      true,
      true,
    ],
    ["send to a foreign tenant", "m", "A2", true, false],
    ["subscribe in own tenant with read any", "m", "A", false, true],
    [
      "subscribe in own tenant with read on a dimension only",
      "d",
      "A",
      false,
      true,
    ],
    ["subscribe in a foreign tenant", "m", "A2", false, false],
    [
      "subscribe without the read right of the register",
      "w",
      "A",
      false,
      false,
    ],
  ] as const)("%s", async (_name, user, scope, send, expected) => {
    expect(await allowed(user, [ORG_KIND_ID, scope, HOURS_ID], send)).toBe(
      expected
    )
  })

  it("an unknown register UUID is refused in both modes", async () => {
    const unknown = randomUUID()
    expect(await allowed("m", [ORG_KIND_ID, "A", unknown], true)).toBe(false)
    expect(await allowed("m", [ORG_KIND_ID, "A", unknown], false)).toBe(false)
  })
})

describe("only the privileged path writes a register channel", () => {
  const INSERT_SQL = `INSERT INTO ${OUTBOX} (method, payload) VALUES ('publish', $1::jsonb)`
  const BY_POLICY: Refusal = {
    code: "42501",
    message: `new row violates row-level security policy for table "${SIGNAL_OUTBOX.name}"`,
  }
  const insertAs = (user: string, object: string) =>
    commandAs(tx, claimsFor("user", key(user)), undefined, INSERT_SQL, {
      params: [
        JSON.stringify({
          channel: changes(ORG_KIND_ID, key("A"), object),
          data: { object, op: "invalidate" },
        }),
      ],
    })

  it.each([
    ["an accumulation register", HOURS_ID],
    ["an information register that documents write", NOTE_ID],
  ])(
    "%s: the command role cannot insert invalidate into its allowed channel; the post writes it",
    async (_, register) => {
      await scenario(async () => {
        // Канал відкритий оракулом для відправки — відмова саме правила форми
        const topic = await commandAs<{ v: boolean }>(
          tx,
          claimsFor("user", key("w")),
          undefined,
          "SELECT simetra.signal_topic_allowed($1, true) AS v",
          { params: [changes(ORG_KIND_ID, key("A"), register)] }
        )
        expect(topic).toEqual({ rows: [{ v: true }] })
        expect(await insertAs("w", register)).toEqual(BY_POLICY)
        // Контроль: той самий рядок у канал об'єкта політика пропускає
        expect(await insertAs("w", TASK_ID)).toEqual({ rows: [] })
        const id = await report(1)
        // Рух у `ReportNote` дає лише текст шапки
        await tx.query(
          "UPDATE public.task_report SET text = $1 WHERE id = $2",
          ["note", id]
        )
        const [before, , after] = await run("w", [
          readOutbox,
          postReport(id),
          readOutbox,
        ])
        expect(registerRows(added(before, after))).toContainEqual(
          invalidated(ORG_KIND_ID, key("A"), register)
        )
      })
    }
  )
})

describe("a document root of its scope kind as the recorder", () => {
  it("the movement carrier and the invalidate scope are the id of the document", async () => {
    await scenario(async () => {
      const crew = key("K")
      const [before, , after, movements] = await run("k", [
        readOutbox,
        kernel(CREW_TABLE, "post", "post", crew),
        readOutbox,
        {
          check: async (c) =>
            (
              await c.query(
                `SELECT crew_id FROM public.${CREW_STOCK_TABLE} WHERE recorder_id = $1`,
                [crew]
              )
            ).rows,
        },
      ])
      expect(movements).toEqual([{ crew_id: crew }])
      expect(registerRows(added(before, after))).toEqual([
        invalidated(CREW_KIND_ID, key("K"), CREW_STOCK_ID),
      ])
    })
  })
})
