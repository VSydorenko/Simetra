import pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { COMMAND_CORE_ERRORS, type CommandContext } from "simetra/model"
import {
  CHECKLIST_TABLE,
  TASK_MARKER_ID,
  TASK_WRITER_ID,
  TICKET_TARGETS_READER_ID,
  commandCoreLayer,
  compileRights,
  policyDomain,
  taskChecklistWithRef,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import { type Refusal, claimsFor, commandAs } from "./connection"
import {
  type Seed,
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  profileLayer,
} from "./rights-seed"

/**
 * Ядро документа `task_save` / `task_mark_deletion` на справжньому Postgres
 * (Документ §5.11, спека П4 §6.6): той самий генератор, що в довідника, але
 * ключ призначає викликач, а колонку переходу `posted` ядро не пише. Що бачить
 * RLS під замком, чи дає ключ `NOT NULL` і що лишається від чужих рядків ТЧ —
 * вирішує Postgres, компілятор бачить лише текст тіла. Кожен виклик — у точці
 * збереження `commandAs`, тож порядок кейсів нічого не змінює.
 */

const E = COMMAND_CORE_ERRORS
const INVALID = (detail: string): Refusal => ({
  code: E.invalid.errcode,
  message: E.invalid.message,
  detail,
})
const NO_RIGHT: Refusal = {
  code: E.forbidden.errcode,
  message: E.forbidden.message,
  detail: E.forbidden.noRight,
}
const POSTED: Refusal = { code: E.posted.errcode, message: E.posted.message }
const LINES = CHECKLIST_TABLE
const SECTION_REF = `tabular.${LINES}.line_region_id`

type Outcome = Record<string, unknown> | Refusal

async function outcomeOf(
  result: { rows: { r: string }[] } | Refusal
): Promise<Outcome> {
  if (!("rows" in result)) return result
  return JSON.parse(result.rows[0]!.r) as Record<string, unknown>
}

describe("document command core", () => {
  const tx = describeTransaction()
  const ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        writeRoles(),
        commandCoreLayer(),
        taskChecklistWithRef(),
        profileLayer()
      )
    )
    expect(result.diagnostics).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    const create = async (
      name: string,
      table: string,
      values: Record<string, unknown> = {}
    ) => {
      ids[name] = randomUUID()
      await insert(client, table, { id: ids[name], ...values })
    }
    await create("A", "organization")
    await create("B", "organization")
    await create("r1", "region", { org_id: ids.A })
    await create("r2", "region", { org_id: ids.A })
    // `w` не бачить ні `Region`, ні `OrgMember` (лише `TaskWriter`); `wt` має
    // ще й `TicketTargetsReader`: бачить усі цілі посилань тенанта A.
    // `m` лише позначає на видалення.
    for (const [user, org, roles] of [
      ["w", "A", [TASK_WRITER_ID]],
      ["wt", "A", [TASK_WRITER_ID, TICKET_TARGETS_READER_ID]],
      ["m", "A", [TASK_MARKER_ID]],
      ["wb", "B", [TASK_WRITER_ID]],
    ] as const) {
      ids[user] = await signUp(client)
      const member = `${user}@${org}`
      await create(member, "org_member", {
        org_id: ids[org],
        user_id: ids[user],
      })
      for (const archetype of roles)
        await insert(client, "org_role_assignments", {
          org_id: ids[org],
          ...assignmentRow(ids[member]!, { archetype }),
        })
    }
    const now = new Date()
    const task = (name: string, org: string, values = {}) =>
      create(name, "task", {
        org_id: ids[org],
        date: now,
        region_id: ids.r1,
        assignee_id: ids["wt@A"],
        ...values,
      })
    const line = (name: string, owner: string, org: string, n: number) =>
      create(name, CHECKLIST_TABLE, {
        org_id: ids[org],
        parent_id: ids[owner],
        line_number: n,
        ...(org === "A" ? { line_region_id: ids.r1 } : {}),
      })
    await task("D1", "A")
    await line("D1.l1", "D1", "A", 1)
    await line("D1.l2", "D1", "A", 2)
    await task("D2", "A")
    await line("D2.l1", "D2", "A", 1)
    await task("DB", "B", { region_id: null, assignee_id: ids["wb@B"] })
    await line("DB.l1", "DB", "B", 1)
    // Проведений: `posted` ставить власник SQL — тригера незмінності ще немає
    await task("DP", "A", { posted: true })
  }, 120_000)

  afterAll(() => tx.close())

  const key = (name: string) => {
    // Невідомий ключ дав би `NULL` замість id — і зелений кейс без причини
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }
  const claims = (user: string) => claimsFor("user", key(user))

  const versionOf = async (row: string) =>
    (
      await tx
        .client()
        .query<{ v: string }>(
          "SELECT version::text AS v FROM public.task WHERE id = $1",
          [key(row)]
        )
    ).rows[0]!.v
  /** Дата рядка в JSON-вигляді — база CAS за полем. */
  const dateOf = async (row: string) =>
    (
      await tx
        .client()
        .query<{ d: string }>(
          "SELECT to_json(date) #>> '{}' AS d FROM public.task WHERE id = $1",
          [key(row)]
        )
    ).rows[0]!.d

  const save = async (
    user: string,
    item: Record<string, unknown>,
    version: null | "current" | string,
    options: { expected?: unknown; after?: string } = {}
  ) => {
    const id = item.id as string
    const stored =
      version === "current" ? await versionOf(rowName(id)) : version
    const context: CommandContext = {
      action: version === null ? "create" : "update",
      object: "task",
      root: id,
    }
    return commandAs<{ r: string }>(
      tx.client(),
      claims(user),
      context,
      "SELECT public.task_save($1::jsonb, $2::bigint, $3::jsonb) AS r",
      {
        params: [
          JSON.stringify(item),
          stored,
          options.expected === undefined
            ? null
            : JSON.stringify(options.expected),
        ],
        ...(options.after === undefined ? {} : { after: options.after }),
      }
    )
  }
  const rowName = (id: string) =>
    Object.keys(ids).find((name) => ids[name] === id) ?? "?"
  const run = async (
    user: string,
    item: Record<string, unknown>,
    version: null | "current" | string,
    options: { expected?: unknown } = {}
  ) => outcomeOf(await save(user, item, version, options))

  const mark = async (user: string, row: string) =>
    outcomeOf(
      await commandAs<{ r: string }>(
        tx.client(),
        claims(user),
        { action: "markDeletion", object: "task", root: key(row) },
        "SELECT public.task_mark_deletion($1::uuid, $2::bigint, true) AS r",
        { params: [key(row), await versionOf(row)] }
      )
    )

  const later = "2031-02-03T04:05:06+00:00"

  // Видимість судить Postgres під RLS користувача, а не власник. `w` не
  // бачить жодної цілі, `wt` бачить усі свого тенанта
  describe("visibility under RLS", () => {
    it("update of an invisible row is no-right", async () => {
      expect(await run("w", { id: key("DB"), date: later }, "0")).toEqual(
        NO_RIGHT
      )
    })

    it.each([
      ["header, a row of the own tenant", { region_id: "r2" }, "region_id"],
      ["header, a random id", { region_id: "random" }, "region_id"],
    ] as const)("changed Ref: %s — invalid", async (_, change, column) => {
      const value = change.region_id
      const item = {
        id: key("D1"),
        region_id: value === "random" ? randomUUID() : key(value),
      }
      expect(await run("w", item, "current")).toEqual(INVALID(column))
    })

    it.each([
      ["a new row of the own tenant", () => key("r2")],
      ["a new row with a random id", () => randomUUID()],
    ] as const)("changed Ref in a section row: %s", async (_, target) => {
      const item = {
        id: key("D1"),
        tabular: {
          [LINES]: [{ id: randomUUID(), line_region_id: target() }],
        },
      }
      expect(await run("w", item, "current")).toEqual(INVALID(SECTION_REF))
    })

    it("changed section Ref to the invisible region of the own tenant is invalid", async () => {
      const item = {
        id: key("D1"),
        tabular: { [LINES]: [{ id: key("D1.l1"), line_region_id: key("r2") }] },
      }
      expect(await run("w", item, "current")).toEqual(INVALID(SECTION_REF))
    })

    // Гілка створення бере перевірки з окремого місця, ніж гілка правки
    it.each([
      ["header, a row of the own tenant", () => key("r2"), "region_id"],
      ["header, a random id", () => randomUUID(), "region_id"],
    ] as const)(
      "create with a changed Ref: %s — invalid",
      async (_, target, column) => {
        const item = {
          id: randomUUID(),
          org_id: key("A"),
          date: later,
          region_id: target(),
        }
        expect(await run("w", item, null)).toEqual(INVALID(column))
      }
    )

    it("create with a section row pointing to an invisible region is invalid", async () => {
      const item = {
        id: randomUUID(),
        org_id: key("A"),
        date: later,
        tabular: { [LINES]: [{ id: randomUUID(), line_region_id: key("r2") }] },
      }
      expect(await run("w", item, null)).toEqual(INVALID(SECTION_REF))
    })

    it("an unchanged invisible Ref passes, in the header and in a section row", async () => {
      const item = {
        id: key("D1"),
        date: later,
        region_id: key("r1"),
        tabular: {
          [LINES]: [
            { id: key("D1.l1"), line_region_id: key("r1") },
            { id: key("D1.l2") },
          ],
        },
      }
      expect(await run("w", item, "current")).toMatchObject({ id: key("D1") })
    })

    it("a visible target passes, in the header and in a section row", async () => {
      const item = {
        id: key("D1"),
        region_id: key("r2"),
        tabular: { [LINES]: [{ id: randomUUID(), line_region_id: key("r2") }] },
      }
      expect(await run("wt", item, "current")).toMatchObject({
        id: key("D1"),
        region_id: key("r2"),
      })
    })
  })

  // CAS за полями — після права над станом «до», з поточною версією в
  // `HINT`; без бази — звірка версії
  describe("field CAS", () => {
    const conflict = (detail: string, hint: string): Refusal => ({
      code: E.conflict.errcode,
      message: E.conflict.message,
      detail,
      hint,
    })

    it("a different base is conflict fields with the current version", async () => {
      const result = await run("w", { id: key("D1"), date: later }, "0", {
        expected: { date: "2001-01-01T00:00:00+00:00" },
      })
      expect(result).toEqual(conflict(E.conflict.fields, await versionOf("D1")))
    })

    // Чужа зміна іншого поля між читанням і записом: «до» — версія рядка під
    // замком, не версія клієнта
    it("an equal base passes with a stale version; previousVersion is the locked one", async () => {
      const read = await versionOf("D1")
      const client = tx.client()
      await client.query("SAVEPOINT foreign_change")
      try {
        await client.query(
          "UPDATE public.task SET region_id = $2 WHERE id = $1",
          [key("D1"), key("r2")]
        )
        const locked = await versionOf("D1")
        expect(locked).not.toBe(read)
        const result = await run("w", { id: key("D1"), date: later }, read, {
          expected: { date: await dateOf("D1") },
        })
        expect(result).toEqual({
          row: expect.objectContaining({ id: key("D1") }),
          previousVersion: locked,
        })
        expect((result as { row: { version: string } }).row.version).not.toBe(
          locked
        )
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT foreign_change")
      }
    })

    it("without a base the version is compared", async () => {
      const result = await run("w", { id: key("D1"), date: later }, "0")
      expect(result).toEqual(
        conflict(E.conflict.version, await versionOf("D1"))
      )
    })

    // Замок рядка застосовує `UPDATE USING`, тож роль без `update` не доходить
    // до звірки полів: відмова права, а не конфлікт. Порядок «право до полів»
    // понад замок цим кейсом не доводиться (мутація порядку лишається зеленою:
    // до перевірки ядра недосяжний рядок, видимий замку без права) — так само
    // в кейсах довідника.
    it("a user without update and with a wrong base gets no-right, not conflict", async () => {
      const result = await run("m", { id: key("D1"), date: later }, "0", {
        expected: { date: "2001-01-01T00:00:00+00:00" },
      })
      expect(result).toEqual(NO_RIGHT)
    })
  })

  // Повна заміна ТЧ чіпає рядки лише свого документа
  it("tabular: a row absent from the array is removed, rows of another document stay", async () => {
    const added = randomUUID()
    const result = await save(
      "w",
      {
        id: key("D1"),
        tabular: { [LINES]: [{ id: key("D1.l2") }, { id: added }] },
      },
      "current",
      {
        after: `SELECT parent_id, id, line_number FROM public.${LINES} WHERE parent_id IN ('${key("D1")}', '${key("D2")}') ORDER BY parent_id = '${key("D2")}', line_number`,
      }
    )
    expect(result).toEqual({
      rows: [expect.anything()],
      after: [
        { parent_id: key("D1"), id: key("D1.l2"), line_number: 1 },
        { parent_id: key("D1"), id: added, line_number: 2 },
        { parent_id: key("D2"), id: key("D2.l1"), line_number: 1 },
      ],
    })
  })

  // Ядро не пише `posted` — ключ відхиляється на обох шляхах
  it.each([
    ["update", () => run("w", { id: key("D1"), posted: true }, "current")],
    [
      "create",
      () =>
        run(
          "w",
          {
            id: randomUUID(),
            org_id: key("A"),
            date: later,
            posted: true,
          },
          null
        ),
    ],
  ] as const)("the posted key on %s is invalid", async (_, call) => {
    expect(await call()).toEqual(INVALID("posted"))
  })

  // Проведений документ не позначається на видалення
  describe("markDeletion of a posted document", () => {
    // `P0001` обриває оператор атомарно: відмова до DML означає, що рядок не
    // змінився (`commandAs` відкочує точку, тож окремого читання не робимо)
    it("is refused by the posted pair", async () => {
      expect(await mark("m", "DP")).toEqual(POSTED)
    })

    it("a draft is marked", async () => {
      expect(await mark("m", "D2")).toMatchObject({
        id: key("D2"),
        deletion_mark: true,
      })
    })

    it("without the right the posted state is not revealed", async () => {
      expect(await mark("wb", "DP")).toEqual(NO_RIGHT)
    })
  })

  // Половина бази: ключ призначає викликач, `DEFAULT` немає
  describe("client key", () => {
    it("save with an id creates the row with that id", async () => {
      const id = randomUUID()
      expect(
        await run("w", { id, org_id: key("A"), date: later }, null)
      ).toMatchObject({ id })
    })

    // Прямий запис власником: помилка в транзакції потребує точки збереження
    const insertWithoutId = async (sql: string, params: unknown[]) => {
      const client = tx.client()
      await client.query("SAVEPOINT insert_without_id")
      try {
        await client.query(sql, params)
        return undefined
      } catch (error) {
        if (!(error instanceof pg.DatabaseError)) throw error
        return { code: error.code, column: error.column }
      } finally {
        await client.query("ROLLBACK TO SAVEPOINT insert_without_id")
      }
    }

    it.each([
      [
        "header",
        "INSERT INTO public.task (org_id, date) VALUES ($1, now())",
        () => [key("A")],
      ],
      [
        "section row",
        `INSERT INTO public.${LINES} (org_id, parent_id, line_number) VALUES ($1, $2, 9)`,
        () => [key("A"), key("D1")],
      ],
    ] as const)("%s insert without id is NOT NULL", async (_, sql, params) => {
      expect(await insertWithoutId(sql, [...params()])).toEqual({
        code: "23502",
        column: "id",
      })
    })
  })
})
