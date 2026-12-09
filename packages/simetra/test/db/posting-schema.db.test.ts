import pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_CORE_ERRORS,
  COMMAND_SETTING,
  type CommandContext,
} from "simetra/model"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  TASK_WRITER_ID,
  withSql,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  CREW_LINES_TABLE,
  CREW_TABLE,
  EDIT_SENTINEL,
  MEMO_ROWS_TABLE,
  NOTE_TABLE,
  REPORT_LINES_TABLE,
  REPORT_WRITER_ID,
  TURNOVER_TABLE,
  postedEditHandler,
  postingK3Layer,
} from "../../src/compiler/__tests__/fixtures/posting-k3"
import { expectClean } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import {
  type Refusal,
  claimsFor,
  commandAs,
  commandSteps,
  setLocalSetting,
} from "./connection"
import {
  type Seed,
  assignmentRow,
  deploy,
  inMaintenance,
  insert,
  profileLayer,
} from "./rights-seed"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Схема й незмінність проведеного (К3, частина А; Документ §5.7, §5.11):
 * правило стану шапки й ТЧ, `BEFORE TRUNCATE`, FK реєстратора на
 * `(id, posted)` з `CHECK` пари. DB, бо вердикт виносять тригери й
 * відкладені обмеження Postgres, а не текст SQL. Тегована база: кейс
 * К3-29 потребує закоміченої моделі й двох сесій; решта кейсів — у
 * транзакції, кожен у точці збереження, яку відкочує. Проведений документ
 * власник засіває як чернетку з рядками й рухами і перемикає `posted` під
 * контекстом `post` (вставка проведеного ТЧ не пускає); контекст далі
 * знімається. Відмову дає лише названий тригер чи обмеження — кейси
 * порівнюють відмову цілком (код, повідомлення, деталь, колонку), а не
 * «була відмова».
 */

const E = COMMAND_CORE_ERRORS
const POSTED: Refusal = { code: E.posted.errcode, message: E.posted.message }
const EFFECT = (column: string): Refusal => ({
  code: E.forbidden.errcode,
  message: E.forbidden.message,
  detail: "effect",
  column,
})

const db = taggedModelDatabase("posting")
const ids: Seed = {}
const key = (name: string) => {
  const id = ids[name]
  if (id === undefined) throw new Error(`unknown seed key ${name}`)
  return id
}
const NOW = "2031-02-03T04:05:06+00:00"
const OTHER = "2032-02-03T04:05:06+00:00"

// Регістри з колонками руху (окрім ключа реєстратора): прихід, оборот і
// підпорядкований регістр відомостей
const REGISTERS = [
  { table: "task_hours", row: { movement_type: "Receipt", hours: 1 } },
  { table: TURNOVER_TABLE, row: { hours: 1 } },
  { table: NOTE_TABLE, row: { note: "x" } },
] as const
const PERIODIC = new Set(["task_hours", TURNOVER_TABLE])

let tx: pg.Client
let other: pg.Client

beforeAll(async () => {
  const handler = postedEditHandler()
  const result = await compileRights(
    withSql(
      policyDomain(
        writeRoles(),
        commandCoreLayer(),
        postingK3Layer(),
        handler.layer,
        profileLayer()
      ),
      handler
    )
  )
  // Вид `crew` — корінь-документ без ролі, що читає його рядки
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  await db.create()
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    await deploy(client, result.model!)
    const row = async (name: string, table: string, values = {}) => {
      ids[name] = randomUUID()
      await insert(client, table, { id: ids[name], ...values })
    }
    await row("A", "organization")
    // `w` проводить і править звіти й задачі, але не скасовує проведення
    ids.w = await signUp(client)
    await row("w@A", "org_member", { org_id: ids.A, user_id: ids.w })
    for (const archetype of [REPORT_WRITER_ID, TASK_WRITER_ID])
      await insert(client, "org_role_assignments", {
        org_id: ids.A,
        ...assignmentRow(ids["w@A"]!, { archetype }),
      })
    ids.w2 = await signUp(client)
    await row("w2@A", "org_member", { org_id: ids.A, user_id: ids.w2 })
    // Чернетка К3-29 закомічена: її тримає сесія A, а сесія B пише поруч
    await row("R0", "task_report", { org_id: ids.A, date: new Date() })
    await row("M0", "memo", { org_id: ids.A, date: new Date() })
    await client.query("COMMIT")
  } finally {
    await client.end()
  }
  tx = await db.connect()
  await tx.query("BEGIN")
  other = await db.connect()
}, 120_000)

afterAll(async () => {
  await tx?.query("ROLLBACK").catch(() => undefined)
  await tx?.end()
  await other?.query("ROLLBACK").catch(() => undefined)
  await other?.end()
  await db.drop()
}, 60_000)

/** `fn` у точці збереження, яку відкочує: сценарії не бачать змін один одного. */
async function scenario(fn: () => Promise<void>): Promise<void> {
  await tx.query("SAVEPOINT scenario")
  try {
    await fn()
  } finally {
    await tx.query("ROLLBACK TO SAVEPOINT scenario")
  }
}

function refusalOf(error: unknown): Refusal {
  if (!(error instanceof pg.DatabaseError)) throw error
  const { code, message, detail, column, hint } = error
  return {
    code: code ?? "",
    message,
    ...(detail === undefined ? {} : { detail }),
    ...(column === undefined ? {} : { column }),
    ...(hint === undefined ? {} : { hint }),
  }
}

/** Оператор власника в точці збереження: `ok` (кількість рядків) чи відмова. */
async function owner(
  sql: string,
  params: unknown[] = []
): Promise<{ rowCount: number | null } | Refusal> {
  await tx.query("SAVEPOINT owner")
  try {
    const { rowCount } = await tx.query(sql, params)
    return { rowCount }
  } catch (error) {
    return refusalOf(error)
  } finally {
    await tx.query("ROLLBACK TO SAVEPOINT owner")
  }
}

/**
 * Оператор власника й відкладені обмеження одразу після нього, як на
 * `COMMIT`: `dml` — відмова самого оператора, `check` — відмова перевірки.
 * Режим обмежень відкочується разом із точкою збереження.
 */
async function deferred(
  sql: string,
  params: unknown[] = []
): Promise<{ dml: Refusal | null; check: Refusal | null }> {
  await tx.query("SAVEPOINT deferred")
  try {
    try {
      await tx.query(sql, params)
    } catch (error) {
      return { dml: refusalOf(error), check: null }
    }
    try {
      await tx.query("SET CONSTRAINTS ALL IMMEDIATE")
    } catch (error) {
      return { dml: null, check: refusalOf(error) }
    }
    return { dml: null, check: null }
  } finally {
    await tx.query("ROLLBACK TO SAVEPOINT deferred")
  }
}

async function insertRow(
  table: string,
  values: Record<string, unknown>
): Promise<void> {
  const columns = Object.keys(values)
  await tx.query(
    `INSERT INTO public.${table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(values)
  )
}

/** Проведення власником: перехід `posted` лише під контекстом `post`. */
async function post(object: string, table: string, id: string): Promise<void> {
  await setLocalSetting(
    tx,
    COMMAND_SETTING,
    JSON.stringify({ action: "post", object, root: id })
  )
  await tx.query(`UPDATE public.${table} SET posted = true WHERE id = $1`, [id])
  await setLocalSetting(tx, COMMAND_SETTING, "")
  // Далі кейси «без контексту» справді без нього
  const { rows } = await tx.query<{ action: string | null }>(
    "SELECT action FROM simetra.command_current()"
  )
  expect(rows[0]!.action).toBeNull()
}

interface Draft {
  id: string
  lines: string[]
}

/** Чернетка `Task` з рядками ТЧ `checklist`. */
async function draftTask(
  lines = 1,
  values: Record<string, unknown> = {}
): Promise<Draft> {
  const id = randomUUID()
  await insertRow("task", { id, org_id: key("A"), date: NOW, ...values })
  const ownLines: string[] = []
  for (let n = 1; n <= lines; n++) {
    const line = randomUUID()
    ownLines.push(line)
    await insertRow("task_checklist", {
      id: line,
      org_id: key("A"),
      parent_id: id,
      line_number: n,
    })
  }
  return { id, lines: ownLines }
}

/** Чернетка `TaskReport` у тенанті `org` з рядками ТЧ. */
async function draftReport(
  lines = 1,
  org = key("A"),
  values: Record<string, unknown> = {}
): Promise<Draft> {
  const id = randomUUID()
  await insertRow("task_report", { id, org_id: org, date: NOW, ...values })
  const ownLines: string[] = []
  for (let n = 1; n <= lines; n++) {
    const line = randomUUID()
    ownLines.push(line)
    await insertRow(REPORT_LINES_TABLE, {
      id: line,
      org_id: org,
      parent_id: id,
      line_number: n,
    })
  }
  return { id, lines: ownLines }
}

/** Рух регістра `table` документа `recorder`; ключ реєстратора — мітка. */
function movement(
  register: (typeof REGISTERS)[number],
  org: string,
  recorder: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    org_id: org,
    ...(PERIODIC.has(register.table) ? { period: NOW } : {}),
    recorder_type: "task_report",
    recorder_id: recorder,
    line_number: 1,
    ...register.row,
    ...overrides,
  }
}

const count = async (table: string, where = "true", params: unknown[] = []) =>
  Number(
    (
      await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.${table} WHERE ${where}`,
        params
      )
    ).rows[0]!.n
  )

describe("immutability of a posted document (К3-5, К3-7)", () => {
  // Гілки правила стану шапки й ТЧ; без правила кожен оператор проходить
  it.each([
    [
      "content UPDATE of the header",
      (d: Draft) => [
        "UPDATE public.task SET date = date + interval '1 day' WHERE id = $1",
        [d.id],
      ],
    ],
    [
      "DELETE of the header",
      (d: Draft) => ["DELETE FROM public.task WHERE id = $1", [d.id]],
    ],
    [
      "INSERT of a section row",
      (d: Draft) => [
        "INSERT INTO public.task_checklist (id, org_id, parent_id, line_number) VALUES (gen_random_uuid(), $2, $1, 9)",
        [d.id, key("A")],
      ],
    ],
    [
      "UPDATE of a section row",
      (d: Draft) => [
        "UPDATE public.task_checklist SET note = 'x' WHERE id = $1",
        [d.lines[0]],
      ],
    ],
    [
      "DELETE of a section row",
      (d: Draft) => [
        "DELETE FROM public.task_checklist WHERE id = $1",
        [d.lines[0]],
      ],
    ],
  ] as const)("owner without a context: %s is posted", async (_, statement) => {
    await scenario(async () => {
      const draft = await draftTask()
      await post("task", "task", draft.id)
      const [sql, params] = statement(draft) as [string, unknown[]]
      expect(await owner(sql, params)).toEqual(POSTED)
    })
  })

  it("owner without a context cannot flip posted either way or change content around it (К3-7)", async () => {
    await scenario(async () => {
      const draft = await draftTask()
      // false → true без контексту
      expect(
        await owner("UPDATE public.task SET posted = true WHERE id = $1", [
          draft.id,
        ])
      ).toEqual(POSTED)
      await post("task", "task", draft.id)
      // true → false без контексту
      expect(
        await owner("UPDATE public.task SET posted = false WHERE id = $1", [
          draft.id,
        ])
      ).toEqual(POSTED)
      // туди й назад в одному операторі змісту не міняє: зміст — відмова
      expect(
        await owner(
          "UPDATE public.task SET posted = true, date = date + interval '1 day' WHERE id = $1",
          [draft.id]
        )
      ).toEqual(POSTED)
    })
  })

  it("updated_by_id of a posted header changes only under a command context", async () => {
    await scenario(async () => {
      const draft = await draftTask()
      await post("task", "task", draft.id)
      const write = "UPDATE public.task SET updated_by_id = $2 WHERE id = $1"
      expect(await owner(write, [draft.id, key("w")])).toEqual(POSTED)
      await setLocalSetting(
        tx,
        COMMAND_SETTING,
        JSON.stringify({ action: "update", object: "task", root: draft.id })
      )
      expect(await owner(write, [draft.id, key("w")])).toEqual({ rowCount: 1 })
    })
  })

  it("mechanics columns change on a posted header without a context", async () => {
    await scenario(async () => {
      const draft = await draftTask()
      await post("task", "task", draft.id)
      expect(
        await owner(
          "UPDATE public.task SET updated_at = now(), version = version + 1 WHERE id = $1",
          [draft.id]
        )
      ).toEqual({ rowCount: 1 })
    })
  })
})

describe("rights carriers on a posted document (К3-6)", () => {
  it("a change of the carrier source reaches the header and the section rows", async () => {
    await scenario(async () => {
      const members = [key("w@A"), key("w2@A")]
      const task = await draftTask(0, { assignee_id: members[0] })
      const report = await draftReport(2, key("A"), { task_id: task.id })
      await post("task_report", "task_report", report.id)
      const carried = async () => ({
        header: (
          await tx.query(
            "SELECT task_id_assignee_id AS v FROM public.task_report WHERE id = $1",
            [report.id]
          )
        ).rows[0]!.v,
        lines: (
          await tx.query(
            `SELECT task_id_assignee_id AS v FROM public.${REPORT_LINES_TABLE} WHERE parent_id = $1`,
            [report.id]
          )
        ).rows.map((r) => r.v),
      })
      expect(await carried()).toEqual({
        header: members[0],
        lines: [members[0], members[0]],
      })
      // Зміна носія — не зміна змісту проведеного: ні шапка, ні ТЧ не відмовляють
      await tx.query("UPDATE public.task SET assignee_id = $2 WHERE id = $1", [
        task.id,
        members[1],
      ])
      expect(await carried()).toEqual({
        header: members[1],
        lines: [members[1], members[1]],
      })
    })
  })
})

describe("root deletion and a document that is a scope root (К3-8, К3-9)", () => {
  it("deleting the scope root removes posted documents with movements and totals; a posted header alone stays", async () => {
    await scenario(async () => {
      const org = randomUUID()
      await insertRow("organization", { id: org })
      const report = await draftReport(2, org)
      for (const register of REGISTERS)
        await insertRow(register.table, movement(register, org, report.id))
      await post("task_report", "task_report", report.id)
      const stored = async () => ({
        header: await count("task_report", "org_id = $1", [org]),
        lines: await count(REPORT_LINES_TABLE, "org_id = $1", [org]),
        movements: await count("task_hours", "org_id = $1", [org]),
        turnover: await count(TURNOVER_TABLE, "org_id = $1", [org]),
        notes: await count(NOTE_TABLE, "org_id = $1", [org]),
        totals: await count("task_hours_totals", "org_id = $1", [org]),
        months: await count("task_hours_turnovers_month", "org_id = $1", [org]),
        turnoverMonths: await count(
          "task_turnover_turnovers_month",
          "org_id = $1",
          [org]
        ),
      })
      expect(await stored()).toEqual({
        header: 1,
        lines: 2,
        movements: 1,
        turnover: 1,
        notes: 1,
        totals: 1,
        months: 1,
        turnoverMonths: 1,
      })
      expect(
        await owner("DELETE FROM public.task_report WHERE id = $1", [report.id])
      ).toEqual(POSTED)
      // Права тенанта знімає режим обслуговування: порожній тенант без
      // учасників — ціль каскаду, а не ціль запобіжників прав
      await inMaintenance(tx, () =>
        tx.query("DELETE FROM public.organization WHERE id = $1", [org])
      )
      await tx.query("SET CONSTRAINTS ALL IMMEDIATE")
      expect(await stored()).toEqual({
        header: 0,
        lines: 0,
        movements: 0,
        turnover: 0,
        notes: 0,
        totals: 0,
        months: 0,
        turnoverMonths: 0,
      })
    })
  })

  it("a posted document that is the root of its own scope kind is not deleted, and its rows stay", async () => {
    await scenario(async () => {
      const crew = randomUUID()
      await insertRow(CREW_TABLE, { id: crew, date: NOW })
      await insertRow(CREW_LINES_TABLE, {
        id: randomUUID(),
        parent_id: crew,
        line_number: 1,
      })
      await post("crew", CREW_TABLE, crew)
      expect(
        await owner(`DELETE FROM public.${CREW_TABLE} WHERE id = $1`, [crew])
      ).toEqual(POSTED)
      expect(
        await owner(
          `DELETE FROM public.${CREW_LINES_TABLE} WHERE parent_id = $1`,
          [crew]
        )
      ).toEqual(POSTED)
      expect(await count(CREW_LINES_TABLE, "parent_id = $1", [crew])).toBe(1)
    })
  })
})

describe("TRUNCATE of the posting tables (К3-11)", () => {
  // `TRUNCATE` не запускає рядкових тригерів, тож без операторного тригера
  // обійшов би правило. Шапка — документ, на який ніхто не посилається:
  // Postgres не пускає `TRUNCATE` таблиці, на яку є FK, ще до тригерів
  it.each([
    ["a header", "announcement"],
    ["a section table", REPORT_LINES_TABLE],
    ["a balance movements table", "task_hours"],
    ["a turnover movements table", TURNOVER_TABLE],
    ["a subordinate information register", NOTE_TABLE],
  ] as const)("%s is refused", async (_, table) => {
    expect(await owner(`TRUNCATE public.${table}`)).toEqual(POSTED)
  })
})

describe("an application BEFORE trigger cannot edit a posted header (К3-12)", () => {
  it("the state rule judges the row the application trigger leaves", async () => {
    await scenario(async () => {
      const draft = await draftTask(0, { date: EDIT_SENTINEL })
      await post("task", "task", draft.id)
      // Сам оператор змісту не міняє: дату зсуває обробник застосунку
      expect(
        await owner("UPDATE public.task SET updated_at = now() WHERE id = $1", [
          draft.id,
        ])
      ).toEqual(POSTED)
    })
  })
})

describe("movements need a posted recorder at COMMIT (К3-25)", () => {
  // Відкладений FK: оператор проходить, відмова — на перевірці. Для
  // підпорядкованого регістра відомостей так само, як для накопичення
  const fk = (table: string, recorder: string): Refusal => ({
    code: "23503",
    message: `insert or update on table "${table}" violates foreign key constraint "${table}_rec_task_report_recorder_posted_fkey"`,
    detail: `Key (rec_task_report, recorder_posted)=(${recorder}, t) is not present in table "task_report".`,
  })

  describe.each(REGISTERS)("$table", (register) => {
    it("INSERT for a draft recorder is refused at the check", async () => {
      await scenario(async () => {
        const draft = await draftReport(0)
        const { sql, params } = insertOf(register, draft.id)
        expect(await deferred(sql, params)).toEqual({
          dml: null,
          check: fk(register.table, draft.id),
        })
      })
    })

    it("INSERT for an absent recorder is refused at the check", async () => {
      await scenario(async () => {
        const absent = randomUUID()
        const { sql, params } = insertOf(register, absent)
        expect(await deferred(sql, params)).toEqual({
          dml: null,
          check: fk(register.table, absent),
        })
      })
    })

    it("INSERT for a posted recorder passes", async () => {
      await scenario(async () => {
        const draft = await draftReport(0)
        await post("task_report", "task_report", draft.id)
        const { sql, params } = insertOf(register, draft.id)
        expect(await deferred(sql, params)).toEqual({
          dml: null,
          check: null,
        })
      })
    })

    it.each([
      ["a draft", true],
      ["an absent document", false],
    ] as const)(
      "UPDATE moving a movement to %s is refused at the check",
      async (_, isDraft) => {
        await scenario(async () => {
          const posted = await draftReport(0)
          await insertRow(
            register.table,
            movement(register, key("A"), posted.id)
          )
          await post("task_report", "task_report", posted.id)
          const target = isDraft ? (await draftReport(0)).id : randomUUID()
          expect(
            await deferred(
              `UPDATE public.${register.table} SET recorder_id = $2 WHERE recorder_id = $1`,
              [posted.id, target]
            )
          ).toEqual({ dml: null, check: fk(register.table, target) })
        })
      }
    )
  })

  function insertOf(register: (typeof REGISTERS)[number], recorder: string) {
    const row = movement(register, key("A"), recorder)
    const columns = Object.keys(row)
    return {
      sql: `INSERT INTO public.${register.table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
      params: Object.values(row),
    }
  }
})

describe("the recorder pair of a movement (К3-26, К3-27)", () => {
  const check = (table: string, name: string): Refusal => ({
    code: "23514",
    message: `new row for relation "${table}" violates check constraint "${table}_${name}_check"`,
  })
  // Відмова оператора — без `detail` рядка: сторонній `detail` містить id
  const refused = (result: unknown) => {
    const { code, message } = result as Refusal
    return { code, message }
  }

  describe.each(REGISTERS)("$table", (register) => {
    it.each([
      ["a label of a document outside recorderTypes", "task"],
      ["an unknown label", "no_such_document"],
    ] as const)("%s is refused", async (_, label) => {
      await scenario(async () => {
        const draft = await draftReport(0)
        await post("task_report", "task_report", draft.id)
        const row = movement(register, key("A"), draft.id, {
          recorder_type: label,
        })
        const columns = Object.keys(row)
        const result = await owner(
          `INSERT INTO public.${register.table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
          Object.values(row)
        )
        expect(refused(result)).toEqual(check(register.table, "recorder_type"))
      })
    })

    it("INSERT and UPDATE with recorder_posted = false are refused", async () => {
      await scenario(async () => {
        // Чернетка: без CHECK пара (id, false) знайшла б шапку, і FK мовчав би
        const draft = await draftReport(0)
        const row = movement(register, key("A"), draft.id, {
          recorder_posted: false,
        })
        const columns = Object.keys(row)
        const inserted = await deferred(
          `INSERT INTO public.${register.table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
          Object.values(row)
        )
        expect({
          dml: inserted.dml === null ? null : refused(inserted.dml),
          check: inserted.check,
        }).toEqual({
          dml: check(register.table, "recorder_posted"),
          check: null,
        })

        const posted = await draftReport(0)
        await insertRow(register.table, movement(register, key("A"), posted.id))
        await post("task_report", "task_report", posted.id)
        const updated = await deferred(
          `UPDATE public.${register.table} SET recorder_posted = false WHERE recorder_id = $1`,
          [posted.id]
        )
        expect({
          dml: updated.dml === null ? null : refused(updated.dml),
          check: updated.check,
        }).toEqual({
          dml: check(register.table, "recorder_posted"),
          check: null,
        })
      })
    })
  })
})

describe("the command role cannot move a document through posted (К3-30…К3-32)", () => {
  const as = (context: CommandContext, sql: string, params: unknown[] = []) =>
    commandAs(tx, claimsFor("user", key("w")), context, sql, { params })

  it("save of a posted document without the reopening phase is refused by the state rule", async () => {
    await scenario(async () => {
      const draft = await draftReport(1)
      await post("task_report", "task_report", draft.id)
      const { rows } = await tx.query<{ v: string }>(
        "SELECT version::text AS v FROM public.task_report WHERE id = $1",
        [draft.id]
      )
      expect(
        await as(
          { action: "update", object: "task_report", root: draft.id },
          "SELECT public.task_report_save($1::jsonb, $2::bigint, NULL) AS r",
          [JSON.stringify({ id: draft.id, date: OTHER }), rows[0]!.v]
        )
      ).toEqual(POSTED)
    })
  })

  it("update setting posted = true on a draft is refused by the effects trigger", async () => {
    await scenario(async () => {
      const draft = await draftReport(0)
      expect(
        await as(
          { action: "update", object: "task_report", root: draft.id },
          "UPDATE public.task_report SET posted = true WHERE id = $1",
          [draft.id]
        )
      ).toEqual(EFFECT("posted"))
    })
  })

  it.each(["posted_by_id", "posted_at"] as const)(
    "update writing %s is refused by the effects trigger",
    async (column) => {
      await scenario(async () => {
        const draft = await draftReport(0)
        const value = column === "posted_at" ? "now()" : "$2"
        expect(
          await as(
            { action: "update", object: "task_report", root: draft.id },
            `UPDATE public.task_report SET ${column} = ${value} WHERE id = $1`,
            column === "posted_at" ? [draft.id] : [draft.id, key("w")]
          )
        ).toEqual(EFFECT(column))
      })
    }
  )

  // Тригер ефектів на `INSERT` до цього не доходить: колонки переходів
  // командній ролі на вставку не видано, відмовляє грант
  it("create inserting a header with posted_by_id is refused by the grant", async () => {
    await scenario(async () => {
      const id = randomUUID()
      const result = await as(
        { action: "create", object: "task_report", root: id },
        "INSERT INTO public.task_report (id, org_id, date, posted_by_id) VALUES ($1, $2, now(), $3)",
        [id, key("A"), key("w")]
      )
      expect(result).toEqual({
        code: "42501",
        message: "permission denied for table task_report",
      })
    })
  })
})

describe("saving a draft does not lock what is written beside it (К3-29)", () => {
  // Сесія A тримає збереження чернетки до кінця кроку, сесія B пише рядок ТЧ
  // чи рух із `lock_timeout`; очікування не вимірюється часом — кейс стверджує
  // лише відсутність очікування (`55P03` означало б чергу за A). Графа
  // очікувань тут немає: нічого не чекає
  const save = (
    object: "memo" | "task_report",
    id: string
  ): Parameters<typeof commandSteps>[2] => [
    {
      context: { action: "update", object, root: id },
      sql: `SELECT public.${object}_save($1::jsonb, (SELECT version FROM public.${object} WHERE id = $2), NULL)`,
      params: [JSON.stringify({ id, date: OTHER }), id],
    },
  ]

  async function beside(
    saved: Parameters<typeof commandSteps>[2],
    write: (b: pg.Client) => Promise<unknown>
  ): Promise<unknown> {
    let result: unknown
    const { completed, refusal } = await commandSteps(
      tx,
      claimsFor("user", key("w")),
      [
        ...saved,
        {
          check: async () => {
            await other.query("BEGIN")
            await other.query("SET LOCAL lock_timeout = '1500ms'")
            try {
              result = await write(other)
            } catch (error) {
              result = refusalOf(error)
            } finally {
              await other.query("ROLLBACK")
            }
          },
        },
      ]
    )
    expect(refusal).toBeUndefined()
    expect(completed).toHaveLength(2)
    return result
  }

  it("a section row is inserted while the save is open", async () => {
    expect(
      await beside(save("memo", key("M0")), (b) =>
        b.query(
          `INSERT INTO public.${MEMO_ROWS_TABLE} (id, org_id, parent_id, line_number) VALUES (gen_random_uuid(), $1, $2, 99)`,
          [key("A"), key("M0")]
        )
      )
    ).toMatchObject({ rowCount: 1 })
  })

  it("a movement is inserted while the save is open; its check reaches the verdict without waiting", async () => {
    // Рух чернетки відхиляє FK на перевірці (23503), а не черга за замком
    // Рух чернетки відхиляє FK-перевірка: рядок `(id, true)` шапки немає,
    // замка на ньому не береться
    const row = movement(REGISTERS[0], key("A"), key("R0"))
    const columns = Object.keys(row)
    expect(
      await beside(save("task_report", key("R0")), async (b) => {
        await b.query(
          `INSERT INTO public.task_hours (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
          Object.values(row)
        )
        await b.query("SET CONSTRAINTS ALL IMMEDIATE")
      })
    ).toMatchObject({ code: "23503" })
  })
})
