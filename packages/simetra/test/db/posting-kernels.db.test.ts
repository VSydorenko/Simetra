import pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  BALANCE_CHECK_ISOLATION_ERROR,
  COMMAND_CORE_ERRORS,
  PLATFORM_ROLES,
  PROVIDER_OWNER_ROLES,
  type CommandContext,
} from "simetra/model"
import {
  foreignRegionBlock,
  namedFields,
  NOTE_TABLE,
  postingK3Layer,
  REPORT_LINES_TABLE,
  TURNOVER_TABLE,
} from "../../src/compiler/__tests__/fixtures/posting-k3"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  type CommandStep,
  type Refusal,
  claimsFor,
  commandAs,
  commandSteps,
} from "./connection"
import {
  OUTSIDE_COLUMN,
  OUTSIDE_MARK,
  addOutsideColumn,
  wholeRowSql,
} from "./outside-column.support"
import { OTHER, POSTED, REGISTERS, postingSession } from "./posting.support"
import { verify } from "./register-totals.support"

/**
 * Ядра проведення й привілейований шлях (`docs/architecture/posting.md`
 * «Ядра проведення», «Привілейований шлях», «Події й читання для контролю»;
 * спека документа §5.11) на рівні функцій під `simetra_command` з контекстом
 * команди, без T3. DB, бо вердикт виносить Postgres: замки, права, RLS,
 * відкладені FK й ізоляція. Помічники — у `posting.support.ts`; сценарій іде в
 * точці збереження власника, а кроки однієї команди — у `commandSteps` (одна
 * точка, відкочується), тож кроки бачать зміни одне одного, а кейси — ні.
 * Кожну відмову кейс порівнює цілком, а контрольний прохід відрізняється від
 * неї лише названим входом. Паралельні кейси — у `posting-concurrency`.
 */

const E = COMMAND_CORE_ERRORS
const CONTEXT: Refusal = {
  code: E.context.errcode,
  message: E.context.message,
  detail: E.context.detail,
}
// Без контексту відмовляє вже читання контексту, а не порівняння фази
const NO_CONTEXT: Refusal = { ...CONTEXT, detail: E.context.missing }
const NO_RIGHT: Refusal = {
  code: E.forbidden.errcode,
  message: E.forbidden.message,
  detail: E.forbidden.noRight,
}
const NOT_POSTED: Refusal = {
  code: E.notPosted.errcode,
  message: E.notPosted.message,
}

const session = postingSession("kernels")
const { key, scenario, insertRow, draftReport, draftTask, movement, post } =
  session

let tx: pg.Client
let other: pg.Client

beforeAll(async () => {
  ;({ tx, other } = await session.setup(async (_client, row) => {
    // Чернетка, яку бачать усі сесії: ізоляційний кейс К3-41 читає її з
    // окремого з'єднання
    await row("R0", "task_report", { org_id: session.ids.A, date: new Date() })
  }))
}, 120_000)

afterAll(() => session.teardown(), 60_000)

const context = (action: string, id: string): CommandContext => ({
  action,
  object: "task_report",
  root: id,
})
const VERSION = "(SELECT version FROM public.task_report WHERE id = $1)"

const kernel = (fn: string, action: string, id: string): CommandStep => ({
  context: context(action, id),
  sql: `SELECT public.task_report_${fn}($1::uuid, ${VERSION})`,
  params: [id],
})
const postStep = (id: string) => kernel("post", "post", id)
const unpostStep = (id: string) => kernel("unpost", "unpost", id)
const reopenStep = (id: string) => kernel("reopen", "unpost", id)
const saveStep = (id: string, values: object): CommandStep => ({
  context: context("update", id),
  sql: `SELECT public.task_report_save($2::jsonb, ${VERSION}, NULL)`,
  params: [id, JSON.stringify({ id, ...values })],
})
/** Виклик привілейованої функції без ядра. */
const direct = (
  fn: string,
  ctx: CommandContext | undefined,
  id: string,
  extra = ""
): CommandStep => ({
  ...(ctx === undefined ? {} : { context: ctx }),
  sql: `SELECT * FROM public.${fn}($1::uuid${extra})`,
  params: [id],
})
const check = (fn: (c: pg.Client) => Promise<unknown>): CommandStep => ({
  check: fn,
})

/** Рядок ТЧ звіту: сума й ключ `TaskHours`. */
async function addLine(
  report: string,
  org: string,
  line: number,
  values: {
    spent?: string | null
    region?: string | null
    grade?: string | null
  } = {}
): Promise<void> {
  await insertRow(REPORT_LINES_TABLE, {
    id: randomUUID(),
    org_id: org,
    parent_id: report,
    line_number: line,
    spent: values.spent === undefined ? "1" : values.spent,
    region_id: values.region ?? null,
    grade: values.grade ?? null,
  })
}

async function region(org: string): Promise<string> {
  const id = randomUUID()
  await insertRow("region", { id, org_id: org })
  return id
}

/** Звіт із рядками `lines` (сума, ключ) у тенанті `org`. */
async function report(
  lines: {
    spent?: string | null
    region?: string | null
    grade?: string | null
  }[],
  values: Record<string, unknown> = {},
  org = key("A")
): Promise<string> {
  const draft = await draftReport(0, org, values)
  for (const [i, line] of lines.entries())
    await addLine(draft.id, org, i + 1, line)
  return draft.id
}

/** Стан рухів реєстратора `id`: рядки трьох регістрів за номером рядка. */
async function movementsOf(client: pg.Client, id: string) {
  const read = async (table: string, columns: string) =>
    (
      await client.query(
        `SELECT ${columns} FROM public.${table} WHERE recorder_id = $1 ORDER BY line_number`,
        [id]
      )
    ).rows
  return {
    hours: await read(
      "task_hours",
      "line_number, org_id, region_id, hours::text AS hours, active, recorder_posted, rec_task_report"
    ),
    turnover: await read(
      TURNOVER_TABLE,
      "line_number, org_id, hours::text AS hours"
    ),
    note: await read(NOTE_TABLE, "line_number, org_id, note"),
  }
}

async function run(
  user: string,
  steps: readonly CommandStep[],
  options: { immediate?: boolean } = {}
) {
  return commandSteps(tx, claimsFor("user", key(user)), steps, options)
}

/** Результат кроку SQL: рядки. */
const rowsOf = (completed: unknown[], step: number) =>
  (completed[step] as { rows: Record<string, unknown>[] }).rows

describe("the document boundary of the movement functions (К3-1, К3-2)", () => {
  it("post and unpost write and delete only the recorder's movements (К3-1)", async () => {
    await scenario(async () => {
      const org = key("A")
      const orgB = randomUUID()
      await insertRow("organization", { id: orgB })
      const [r1, rB] = [await region(org), await region(orgB)]
      // Чужі рухи на тих самих регістрах: документ X у тому самому тенанті й на
      // тому самому ключі, документ Y в іншому тенанті
      const x = await draftReport(0, org)
      await insertRow(
        "task_hours",
        movement(REGISTERS[0], org, x.id, { region_id: r1 })
      )
      await post("task_report", "task_report", x.id)
      const y = await draftReport(0, orgB)
      await insertRow(
        "task_hours",
        movement(REGISTERS[0], orgB, y.id, { region_id: rB })
      )
      await post("task_report", "task_report", y.id)
      const foreign = async () => ({
        x: await movementsOf(tx, x.id),
        y: await movementsOf(tx, y.id),
      })
      const before = await foreign()
      expect(before.x.hours).toHaveLength(1)
      expect(before.y.hours).toHaveLength(1)

      const d = await report([{ region: r1 }], { text: "t" })
      const own = check((c) => movementsOf(c, d))
      const aside = check(() => foreign())
      // Друге проведення після повторного відкриття видаляє власні рухи
      // документа, а скасування — решту: чужі лишаються цілими щоразу
      const { completed, refusal } = await run("c", [
        postStep(d),
        own,
        aside,
        reopenStep(d),
        postStep(d),
        own,
        aside,
        unpostStep(d),
        own,
        aside,
      ])
      expect(refusal).toBeUndefined()
      expect((completed[1] as { hours: unknown[] }).hours).toHaveLength(1)
      expect(completed[2]).toEqual(before)
      expect((completed[5] as { hours: unknown[] }).hours).toHaveLength(1)
      expect(completed[6]).toEqual(before)
      // Видалення проведеного документа привілейованою функцією проходить
      // повз правило стану: воно пильнує шапку й ТЧ, а не рухи
      expect(completed[8]).toEqual({ hours: [], turnover: [], note: [] })
      expect(completed[9]).toEqual(before)
    })
  })

  it("every movement carries the tenant of the document, whatever tenant the other documents have (К3-2)", async () => {
    await scenario(async () => {
      // Скоуп руху бере документ, а не рядок запиту; ключ чужого тенанта
      // тут недосяжний: складений FK рядка ТЧ тримає виміри в тенанті документа
      const orgB = randomUUID()
      await insertRow("organization", { id: orgB })
      await region(orgB)
      const id = await report([{ region: await region(key("A")) }], {
        text: "t",
      })
      const { completed, refusal } = await run("w", [
        postStep(id),
        check((c) => movementsOf(c, id)),
      ])
      expect(refusal).toBeUndefined()
      const moved = completed[1] as Awaited<ReturnType<typeof movementsOf>>
      expect(
        [...moved.hours, ...moved.turnover, ...moved.note].map((r) => r.org_id)
      ).toEqual([key("A"), key("A"), key("A")])
    })
  })
})

describe("a query that returns a dimension of another tenant (К3-2)", () => {
  // Запит рухів — фікстура: він бере довідник чужого тенанта. Скоуп руху бере
  // шапка, тож складений FK виміру на `task_hours` не пускає чужий ключ;
  // окрема база, бо запит `TaskHours` тут блок, а не конструктор
  const scope = postingSession("kernels_scope", [foreignRegionBlock()])
  let scopeTx: pg.Client

  beforeAll(async () => {
    ;({ tx: scopeTx } = await scope.setup())
  }, 120_000)

  afterAll(() => scope.teardown(), 60_000)

  const post = (id: string) =>
    commandSteps(scopeTx, claimsFor("user", scope.key("w")), [postStep(id)], {
      immediate: true,
    })

  it("the composite FK refuses the foreign key; without a foreign dimension the document posts", async () => {
    await scope.scenario(async () => {
      const draft = await scope.draftReport(1, scope.key("A"), {})
      await scopeTx.query(
        "UPDATE public.task_report_lines SET spent = 1 WHERE parent_id = $1",
        [draft.id]
      )
      // Контроль: чужого довідника немає — вимір порожній, документ проводиться
      expect((await post(draft.id)).refusal).toBeUndefined()
      await scope.insertRow("region", {
        id: randomUUID(),
        org_id: scope.key("A2"),
      })
      const { refusal } = await post(draft.id)
      // Першим відмовляє слот: складений FK виміру є й на оборотах місяця
      expect(refusal).toEqual({
        code: "23503",
        message:
          'insert or update on table "task_hours_turnovers_month" violates foreign key constraint "task_hours_turnovers_month_org_id_region_id_fkey"',
        detail: expect.stringMatching(
          /^Key \(org_id, region_id\)=\(.*\) is not present in table "region"\.$/
        ),
      })
      // Рухів немає ні в тенанті документа, ні в чужому
      expect(
        await scope.count("task_hours", "recorder_id = $1", [draft.id])
      ).toBe(0)
    })
  })
})

describe("guards of the privileged movement functions (К3-3, К3-33, К3-43)", () => {
  const wrong = [
    ["another action", (id: string) => context("update", id), CONTEXT],
    ["another root", () => context("post", randomUUID()), CONTEXT],
    ["no context", () => undefined, NO_CONTEXT],
  ] as const

  it.each(wrong)(
    "post_movements with %s is refused (К3-3)",
    async (_, ctx, expected) => {
      await scenario(async () => {
        const id = await report([{}], { text: "t" })
        const { refusal } = await run("w", [
          direct("task_report_post_movements", ctx(id), id),
        ])
        expect(refusal).toEqual(expected)
      })
    }
  )

  it("post_movements without the right of post is refused; a holder of the right writes the movements (К3-3)", async () => {
    await scenario(async () => {
      const id = await report([{}], { text: "t" })
      const step = direct("task_report_post_movements", context("post", id), id)
      expect((await run("w2", [step])).refusal).toEqual(NO_RIGHT)
      // Контроль: той самий виклик від користувача з правом `post`
      const allowed = await run("w", [step, check((c) => movementsOf(c, id))])
      expect(allowed.refusal).toBeUndefined()
      expect((allowed.completed[1] as { hours: unknown[] }).hours).toHaveLength(
        1
      )
    })
  })

  it("post_movements over a posted document is refused with the state (К3-33)", async () => {
    await scenario(async () => {
      const id = await report([{}], { text: "t" })
      await post("task_report", "task_report", id)
      const { refusal } = await run("w", [
        direct("task_report_post_movements", context("post", id), id),
      ])
      expect(refusal).toEqual(POSTED)
    })
  })

  describe("unpost_movements (К3-43)", () => {
    /** Проведений власником звіт із рухом у `task_hours`. */
    async function postedReport(): Promise<string> {
      const id = await report([{}], { text: "t" })
      await insertRow("task_hours", movement(REGISTERS[0], key("A"), id))
      await post("task_report", "task_report", id)
      return id
    }
    const call = (ctx: CommandContext, id: string) =>
      direct("task_report_unpost_movements", ctx, id)

    it.each([
      ["another action", (id: string) => context("post", id)],
      ["another root", () => context("unpost", randomUUID())],
    ] as const)("%s is refused", async (_, ctx) => {
      await scenario(async () => {
        const id = await postedReport()
        expect((await run("c", [call(ctx(id), id)])).refusal).toEqual(CONTEXT)
      })
    })

    it("without the right of unpost is refused", async () => {
      await scenario(async () => {
        const id = await postedReport()
        // `w` проводить, але не скасовує проведення
        expect(
          (await run("w", [call(context("unpost", id), id)])).refusal
        ).toEqual(NO_RIGHT)
      })
    })

    it("over a draft is refused; over a posted document with the right it deletes the movements", async () => {
      await scenario(async () => {
        const draft = await report([{}], { text: "t" })
        expect(
          (await run("c", [call(context("unpost", draft), draft)])).refusal
        ).toEqual(NOT_POSTED)
        const id = await postedReport()
        const done = await run("c", [
          call(context("unpost", id), id),
          check((c) => movementsOf(c, id)),
        ])
        expect(done.refusal).toBeUndefined()
        expect(done.completed[1]).toEqual({ hours: [], turnover: [], note: [] })
      })
    })
  })
})

describe("the movement query runs without the rights of the user (К3-4)", () => {
  it("a poster who cannot read tasks gets the full count of them in the movement", async () => {
    await scenario(async () => {
      await draftTask(0)
      await draftTask(0)
      const id = await report([{}], { text: "t" })
      const { completed, refusal } = await run("r", [
        // Контроль: сам користувач задач не бачить
        {
          sql: "SELECT count(*)::int AS n FROM public.task",
        },
        postStep(id),
        check((c) => movementsOf(c, id)),
      ])
      expect(refusal).toBeUndefined()
      expect(rowsOf(completed, 0)).toEqual([{ n: 0 }])
      expect(
        (completed[2] as Awaited<ReturnType<typeof movementsOf>>).note
      ).toEqual([{ line_number: 1, org_id: key("A"), note: "t:2" }])
    })
  })
})

describe("required on post for a tabular row (К3-19)", () => {
  it("an empty required attribute of a visible row refuses with the column and the row number", async () => {
    await scenario(async () => {
      const id = await report([{ spent: "1" }, { spent: null }], { text: "t" })
      const { refusal } = await run("w", [postStep(id)])
      expect(refusal).toEqual({
        code: E.requiredOnPost.errcode,
        message: E.requiredOnPost.message,
        detail: "2",
        column: "spent",
      })
      // Контроль: заповнений реквізит проводиться
      const full = await report([{ spent: "1" }, { spent: "2" }], { text: "t" })
      expect((await run("w", [postStep(full)])).refusal).toBeUndefined()
    })
  })
})

describe("what the movement function writes (runtime of the shell)", () => {
  it("values take the column types: numeric rounds, standard columns come from the shell", async () => {
    await scenario(async () => {
      const r1 = await region(key("A"))
      const id = await report(
        [
          { spent: "3", region: r1 },
          { spent: "1.005", region: r1 },
          { spent: "2", region: null },
        ],
        { text: "t" }
      )
      const { completed, refusal } = await run("w", [
        postStep(id),
        check((c) => movementsOf(c, id)),
      ])
      expect(refusal).toBeUndefined()
      const moved = completed[1] as Awaited<ReturnType<typeof movementsOf>>
      // `1.005` округлюється до `numeric(10,2)` як у `INSERT`; номер рядка —
      // порядковий номер у запиті
      expect(
        moved.hours.map((r) => [r.line_number, r.hours, r.region_id])
      ).toEqual([
        [1, "3.00", r1],
        [2, "1.01", r1],
        [3, "2.00", null],
      ])
      expect(moved.turnover.map((r) => [r.line_number, r.hours])).toEqual([
        [1, "3.00"],
        [2, "1.01"],
        [3, "2.00"],
      ])
      // Активність, інваріант реєстратора й генерована колонка не з запиту
      expect(
        moved.hours.map((r) => [r.active, r.recorder_posted, r.rec_task_report])
      ).toEqual([
        [true, true, id],
        [true, true, id],
        [true, true, id],
      ])
    })
  })

  it("values that differ only beyond the scale of a dimension are one key (coercion before the arbiter)", async () => {
    await scenario(async () => {
      const r1 = await region(key("A"))
      // `numeric(12,2)` виміру округлює обидва значення до `1.00`: без
      // приведення рядків до типів колонок слот бачив би два ключі арбітра
      // і відмовляв `21000`
      const id = await report(
        [
          { spent: "1", region: r1, grade: "1.001" },
          { spent: "2", region: r1, grade: "1.002" },
        ],
        { text: "t" }
      )
      const { completed, refusal } = await run("w", [
        postStep(id),
        check(async (c) => ({
          grades: (
            await c.query(
              "SELECT grade::text AS grade FROM public.task_hours WHERE recorder_id = $1 ORDER BY line_number",
              [id]
            )
          ).rows,
          totals: (
            await c.query(
              "SELECT grade::text AS grade, hours::text AS hours FROM public.task_hours_totals WHERE region_id = $1",
              [r1]
            )
          ).rows,
          divergences: await verify(c, "task_hours"),
        })),
      ])
      expect(refusal).toBeUndefined()
      expect(completed[1]).toEqual({
        grades: [{ grade: "1.00" }, { grade: "1.00" }],
        totals: [{ grade: "1.00", hours: "3.00" }],
        divergences: [],
      })
    })
  })

  it("a value longer than its column is refused, not cut", async () => {
    await scenario(async () => {
      const long = await report([{}], { text: "x".repeat(250) })
      expect((await run("w", [postStep(long)])).refusal).toEqual({
        code: "22001",
        message: "value too long for type character varying(200)",
      })
      const fits = await report([{}], { text: "x".repeat(100) })
      expect((await run("w", [postStep(fits)])).refusal).toBeUndefined()
    })
  })

  it("an empty movement query posts: no movements of that register, the others stay", async () => {
    await scenario(async () => {
      const bare = await report([], { text: "t" })
      const empty = await report([])
      const { completed, refusal } = await run("w", [
        postStep(bare),
        check((c) => movementsOf(c, bare)),
        postStep(empty),
        check((c) => movementsOf(c, empty)),
      ])
      expect(refusal).toBeUndefined()
      expect(completed[1]).toMatchObject({
        hours: [],
        turnover: [],
        note: [{ note: "t:0" }],
      })
      expect(completed[3]).toEqual({ hours: [], turnover: [], note: [] })
    })
  })

  it("a key with NULL members keeps one totals row, however many documents write it", async () => {
    await scenario(async () => {
      const [first, second] = [
        await report([{ spent: "0" }]),
        await report([{ spent: "2" }]),
      ]
      const { completed, refusal } = await run("w", [
        postStep(first),
        postStep(second),
        check(async (c) => ({
          totals: (
            await c.query(
              "SELECT region_id, hours::text AS hours FROM public.task_hours_totals"
            )
          ).rows,
          divergences: await verify(c, "task_hours"),
        })),
      ])
      expect(refusal).toBeUndefined()
      expect(completed[2]).toEqual({
        totals: [{ region_id: null, hours: "2.00" }],
        divergences: [],
      })
    })
  })
})

describe("the kernels set and clear posted_at and posted_by (К3-37)", () => {
  it("post writes them, unpost clears them, and a posted document cannot be given others", async () => {
    await scenario(async () => {
      const id = await report([{}], { text: "t" })
      const stamp = check(async (c) => ({
        posted: (
          await c.query(
            "SELECT posted, posted_at IS NOT NULL AS at, posted_by_id AS by FROM public.task_report WHERE id = $1",
            [id]
          )
        ).rows[0],
      }))
      const { completed, refusal } = await run("c", [
        postStep(id),
        stamp,
        unpostStep(id),
        stamp,
      ])
      expect(refusal).toBeUndefined()
      expect(completed[1]).toEqual({
        posted: { posted: true, at: true, by: key("c") },
      })
      expect(completed[3]).toEqual({
        posted: { posted: false, at: false, by: null },
      })

      // Проведеному документу `update` не дає інших значень
      await post("task_report", "task_report", id)
      for (const column of ["posted_by_id", "posted_at"] as const) {
        const forged = await commandAs(
          tx,
          claimsFor("user", key("w")),
          context("update", id),
          `UPDATE public.task_report SET ${column} = ${column === "posted_at" ? "now()" : "$2"} WHERE id = $1`,
          { params: column === "posted_at" ? [id] : [id, key("w")] }
        )
        expect(forged).toEqual({
          code: E.forbidden.errcode,
          message: E.forbidden.message,
          detail: E.forbidden.effect,
          column,
        })
      }
    })
  })
})

describe("who may execute the movement functions (К3-38)", () => {
  it("only the owner and the command role hold EXECUTE", async () => {
    const { rows } = await tx.query<{ name: string; grantees: string[] }>(
      `SELECT p.proname AS name,
              (SELECT array_agg(g ORDER BY g)
                 FROM (SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS g
                         FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                        WHERE a.privilege_type = 'EXECUTE') x) AS grantees
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('task_report_post_movements', 'task_report_unpost_movements', 'task_report_task_hours_balance_check')
        ORDER BY p.proname`
    )
    expect(rows.map((r) => r.name)).toEqual([
      "task_report_post_movements",
      "task_report_task_hours_balance_check",
      "task_report_unpost_movements",
    ])
    const expected = [PROVIDER_OWNER_ROLES, PLATFORM_ROLES.command].sort()
    for (const row of rows) expect(row.grantees).toEqual(expected)
  })
})

describe("the balance read for the check (К3-13, К3-14, К3-17, К3-40, К3-41)", () => {
  const FN = "task_report_task_hours_balance_check"
  const readFor = (
    ctx: CommandContext,
    id: string,
    moment = "current"
  ): CommandStep => ({
    context: ctx,
    sql: `SELECT region_id, hours::text AS hours FROM public.${FN}($1::uuid, '${moment}', NULL) ORDER BY region_id`,
    params: [id],
  })

  it("sees the movements of its own document, the boundary included (К3-13)", async () => {
    await scenario(async () => {
      const r1 = await region(key("A"))
      const id = await report([{ spent: "4", region: r1 }], { text: "t" })
      const { completed, refusal } = await run("w", [
        postStep(id),
        readFor(context("post", id), id, "document"),
        readFor(context("post", id), id, "current"),
      ])
      expect(refusal).toBeUndefined()
      expect(rowsOf(completed, 1)).toEqual([{ region_id: r1, hours: "4.00" }])
      expect(rowsOf(completed, 2)).toEqual([{ region_id: r1, hours: "4.00" }])
    })
  })

  it("returns the keys of its own document only, not those of another in the same transaction (К3-14)", async () => {
    await scenario(async () => {
      const [r1, r2] = [await region(key("A")), await region(key("A"))]
      const first = await report([{ spent: "1", region: r1 }])
      const second = await report([{ spent: "2", region: r2 }])
      const { completed, refusal } = await run("w", [
        postStep(first),
        postStep(second),
        readFor(context("post", first), first),
        readFor(context("post", second), second),
      ])
      expect(refusal).toBeUndefined()
      expect(rowsOf(completed, 2)).toEqual([{ region_id: r1, hours: "1.00" }])
      expect(rowsOf(completed, 3)).toEqual([{ region_id: r2, hours: "2.00" }])
    })
  })

  it("does not read the key of a foreign carrier under the same recorder (К3-40)", async () => {
    await scenario(async () => {
      const orgB = randomUUID()
      await insertRow("organization", { id: orgB })
      const [r1, rB] = [await region(key("A")), await region(orgB)]
      const id = await report([{ spent: "1", region: r1 }])
      const { completed, refusal } = await run("w", [
        postStep(id),
        // Прямий рух власника: ключ іншого тенанта під реєстратором цього документа
        {
          asOwner: true,
          sql: `INSERT INTO public.task_hours (org_id, period, recorder_type, recorder_id, line_number, movement_type, region_id, hours) VALUES ($2, $3, 'task_report', $1, 9, 'Receipt', $4, 7)`,
          params: [id, orgB, "2031-02-03T04:05:06+00:00", rB],
        },
        readFor(context("post", id), id),
      ])
      expect(refusal).toBeUndefined()
      expect(rowsOf(completed, 2)).toEqual([{ region_id: r1, hours: "1.00" }])
    })
  })

  it("judges the context and the right of its own phase (К3-17)", async () => {
    await scenario(async () => {
      const id = await report([{}])
      const read = (user: string, ctx: CommandContext | undefined) =>
        run(user, [
          {
            ...(ctx === undefined ? {} : { context: ctx }),
            sql: `SELECT * FROM public.${FN}($1::uuid, 'current', NULL)`,
            params: [id],
          },
        ])
      expect((await read("w", context("update", id))).refusal).toEqual(CONTEXT)
      expect((await read("w", context("post", randomUUID()))).refusal).toEqual(
        CONTEXT
      )
      expect((await read("w2", context("post", id))).refusal).toEqual(NO_RIGHT)
      // Фаза `unpost` судить право `unpost`: `w` має лише `post`
      expect((await read("w", context("unpost", id))).refusal).toEqual(NO_RIGHT)
      // Контроль: право своєї фази
      expect((await read("w", context("post", id))).refusal).toBeUndefined()
      expect((await read("c", context("unpost", id))).refusal).toBeUndefined()
    })
  })

  it("refuses outside READ COMMITTED (К3-41)", async () => {
    const claims = claimsFor("user", key("w"))
    const call = (client: pg.Client) =>
      commandAs(
        client,
        claims,
        context("post", key("R0")),
        `SELECT * FROM public.${FN}($1::uuid, 'current', NULL)`,
        { params: [key("R0")] }
      )
    // Контроль: те саме читання в `READ COMMITTED`
    await other.query("BEGIN")
    try {
      expect(await call(other)).toEqual({ rows: [] })
    } finally {
      await other.query("ROLLBACK")
    }
    await other.query("BEGIN ISOLATION LEVEL REPEATABLE READ")
    try {
      expect(await call(other)).toEqual({
        code: BALANCE_CHECK_ISOLATION_ERROR.errcode,
        message: BALANCE_CHECK_ISOLATION_ERROR.message,
      })
    } finally {
      await other.query("ROLLBACK")
    }
  })
})

/**
 * Імена параметрів і змінних функцій регістра `TaskHours` зі згенерованого SQL:
 * нова змінна генератора потрапляє в кейси нижче сама.
 */
async function registerFunctionNames(): Promise<string[]> {
  const { model } = await compileRights(
    policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer())
  )
  const names = model!.sqlUnits
    .filter(
      (u) =>
        u.class === "function" &&
        ["posting", "totals", "virtualTables"].includes(u.generator ?? "") &&
        u.sql.includes("public.task_hours")
    )
    .flatMap(({ sql }) => {
      const parameters = /FUNCTION [^(]+\(([^)]*)\)/.exec(sql)![1]!
      const declared = /^DECLARE\n([\s\S]*?)^BEGIN$/m.exec(sql)?.[1] ?? ""
      return [
        ...parameters.split(", ").filter((p) => p.includes(" ")),
        ...declared.trim().split("\n"),
      ].map((declaration) => declaration.trim().split(" ")[0]!)
    })
  return [...new Set(names)].filter((name) => name !== "").sort()
}

// Кожне ім'я — вимір в одній половині й реквізит в іншій. Усі разом вимірами не
// стають: індекс PostgreSQL вміщує 32 колонки, а покривний індекс оборотів
// несе всі виміри. Половини ростуть удвічі повільніше за перелік.
describe.each([
  ["even", 0],
  ["odd", 1],
] as const)(
  "fields named like the internals of the register functions, %s names as dimensions",
  (half, rest) => {
    // Імена полів дає застосунок. Колонки `RETURNS TABLE` у plpgsql — теж
    // змінні: вимір з іменем параметра повторив би його в сигнатурі. Гола змінна
    // чи параметр в операторі над таблицею регістра були б неоднозначні.
    // Псевдоніми, мітка блоку й `found` — реквізити.
    const ALIASES = [
      ...["shell", "found", "p_moment", "b", "r", "n", "o", "q", "s", "t", "u"],
      ...["x", "k1", "v1"],
    ]
    let all: string[]
    let names: string[]
    let named: ReturnType<typeof postingSession>
    let namedTx: pg.Client
    let dimensions: Record<string, number>

    beforeAll(async () => {
      all = await registerFunctionNames()
      names = all.filter((_, i) => i % 2 === rest)
      dimensions = Object.fromEntries(names.map((name, i) => [name, i + 1]))
      named = postingSession(`kernels_names_${half}`, [
        namedFields(names, [
          ...all.filter((name) => !names.includes(name)),
          ...ALIASES,
        ]),
      ])
      ;({ tx: namedTx } = await named.setup())
    }, 120_000)

    afterAll(() => named.teardown(), 60_000)

    const BEFORE = "2030-02-03T04:05:06+00:00"
    const FN = "public.task_report_task_hours_balance_check"
    const columns = (alias: string) =>
      names.map((n) => `${alias}.${n}`).join(", ")

    /** Рухи, залишки й обороти місяця регістра цілком. */
    const state = check(async (c) => {
      const read = async (table: string, resources: string) =>
        (
          await c.query(
            `SELECT ${columns("z")}, ${resources} FROM public.${table} z`
          )
        ).rows
      return {
        movements: await read(
          "task_hours",
          "z.recorder_id, z.hours::text AS hours"
        ),
        totals: await read("task_hours_totals", "z.hours::text AS hours"),
        turnovers: await read(
          "task_hours_turnovers_month",
          "z.hours_receipt::text AS receipt, z.hours_expense::text AS expense"
        ),
      }
    })

    it("the names come from the generated functions", () => {
      expect(all).toEqual(
        expect.arrayContaining([
          ...["p_id", "p_at", "p_periodicity"],
          ...["v_turnovers", "v_totals"],
        ])
      )
    })

    it("post, the balance read, unpost and a repeated post keep movements and totals", async () => {
      await named.scenario(async () => {
        const { id } = await named.draftReport(1)
        await namedTx.query(
          "UPDATE public.task_report_lines SET spent = 4 WHERE parent_id = $1",
          [id]
        )
        const read = (moment: string, at: string | null): CommandStep => ({
          context: context("post", id),
          sql: `SELECT ${columns("z")}, z.hours::text AS hours FROM ${FN}($1::uuid, $2::text, $3::timestamptz) z`,
          params: [id, moment, at],
        })
        const run = (steps: readonly CommandStep[]) =>
          commandSteps(namedTx, claimsFor("user", named.key("c")), steps)
        const { completed, refusal } = await run([
          postStep(id),
          state,
          read("document", null),
          read("current", null),
          read("date", OTHER),
          // Момент до дати документа: `$3` справді дійшов до читання
          read("date", BEFORE),
          unpostStep(id),
          state,
          postStep(id),
          state,
        ])
        expect(refusal).toBeUndefined()
        const row = { ...dimensions, hours: "4.00" }
        const posted = {
          movements: [{ ...row, recorder_id: id }],
          totals: [row],
          turnovers: [{ ...dimensions, receipt: "4.00", expense: "0.00" }],
        }
        expect(completed[1]).toEqual(posted)
        expect([2, 3, 4, 5].map((step) => rowsOf(completed, step))).toEqual([
          [row],
          [row],
          [row],
          [],
        ])
        expect(completed[7]).toEqual({
          movements: [],
          totals: [],
          turnovers: [],
        })
        expect(completed[9]).toEqual(posted)
        for (const [moment, detail] of [
          ["date", "p_at"],
          ["later", "p_moment"],
        ] as const)
          expect((await run([read(moment, null)])).refusal).toEqual({
            code: E.invalid.errcode,
            message: E.invalid.message,
            detail,
          })
      })
    })

    it("the tables of a period return the values of those dimensions, in every periodicity", async () => {
      await named.scenario(async () => {
        const { id } = await named.draftReport(0)
        await named.insertRow(
          "task_hours",
          named.movement(REGISTERS[0], named.key("A"), id, {
            ...dimensions,
            hours: 3,
          })
        )
        const { rows } = await namedTx.query(
          `SELECT ${columns("z")}, z.hours_opening::text AS opening, z.hours_closing::text AS closing FROM public.task_hours_balance_and_turnovers($1, $2) z`,
          [BEFORE, OTHER]
        )
        expect(rows).toEqual([
          { ...dimensions, opening: "0.00", closing: "3.00" },
        ])
        // Іменована нотація, як у серверного читання: параметр і поле
        // `p_periodicity` звуться однаково.
        for (const periodicity of ["month", "day", "recorder"]) {
          const byPeriod = await namedTx.query(
            `SELECT ${columns("z")}, z.hours_receipt::text AS receipt FROM public.task_hours_turnovers_by_period(p_from => $1, p_to => $2, p_periodicity => $3) z`,
            [BEFORE, OTHER, periodicity]
          )
          expect([periodicity, byPeriod.rows]).toEqual([
            periodicity,
            [{ ...dimensions, receipt: "3.00" }],
          ])
        }
      })
    })
  }
)

describe("a reopened document must be posted again before COMMIT (К3-24)", () => {
  // Відкладений FK реєстратора: рухи проведеного документа тримають його
  // `posted`. Усі кроки виконуються, відмова — на перевірці перед COMMIT
  const FK =
    /^update or delete on table "task_report" violates foreign key constraint "(report_note|task_hours|task_turnover)_rec_task_report_recorder_posted_fkey" on table "\1"$/

  async function posted(): Promise<string> {
    const id = await report([{}], { text: "t" })
    for (const register of REGISTERS)
      await insertRow(register.table, movement(register, key("A"), id))
    await post("task_report", "task_report", id)
    // Відкладені перевірки засіву — до кроків кейсу, інакше їх відмова
    // сплутала б відмову самого перепроведення
    await tx.query("SET CONSTRAINTS ALL IMMEDIATE")
    await tx.query("SET CONSTRAINTS ALL DEFERRED")
    return id
  }

  // Мітка колонки поза моделлю — у сирій відповіді ядра. Форма решти — як у цілого
  // рядка, зокрема `timestamptz` дати документа.
  it.each([
    ["post", (id: string) => [postStep(id)]],
    ["unpost", (id: string) => [postStep(id), unpostStep(id)]],
    ["reopen", (id: string) => [postStep(id), reopenStep(id)]],
  ] as const)(
    "%s does not answer with a column outside the model",
    (kind, steps) =>
      scenario(async () => {
        const { id } = await draftReport(0)
        await addOutsideColumn(tx, "task_report")
        const { completed, refusal } = await commandSteps(
          tx,
          claimsFor("user", key("c")),
          [
            ...steps(id),
            check(
              async (c) =>
                (
                  await c.query(
                    `SELECT ${await wholeRowSql(c, "task_report")} AS row, r.${OUTSIDE_COLUMN} AS mark FROM public.task_report r WHERE r.id = $1`,
                    [id]
                  )
                ).rows[0]
            ),
          ]
        )
        expect(refusal).toBeUndefined()
        const stored = completed.at(-1) as { row: object; mark: string }
        expect(stored.mark).toBe(OUTSIDE_MARK)
        const answer = completed.at(-2) as { rows: Record<string, string>[] }
        const raw = answer.rows[0]![`task_report_${kind}`]!
        expect(raw).not.toContain(OUTSIDE_COLUMN)
        expect(JSON.parse(raw)).toEqual(stored.row)
      })
  )

  it.each([
    [
      "reopen, update",
      (id: string) => [reopenStep(id), saveStep(id, { date: OTHER })],
    ],
    ["reopen", (id: string) => [reopenStep(id)]],
  ] as const)(
    "phases [%s] without post: COMMIT is refused",
    async (_, steps) => {
      await scenario(async () => {
        const id = await posted()
        const phases = steps(id)
        const { completed, refusal } = await run("c", phases, {
          immediate: true,
        })
        expect(completed).toHaveLength(phases.length)
        expect(refusal).toMatchObject({ code: "23503" })
        expect(refusal?.message).toMatch(FK)
      })
    }
  )

  it("the bare movement function over a draft is refused at COMMIT; [reopen, update, post] passes", async () => {
    await scenario(async () => {
      const draft = await report([{}], { text: "t" })
      const bare = await run(
        "w",
        [direct("task_report_post_movements", context("post", draft), draft)],
        { immediate: true }
      )
      expect(bare.completed).toHaveLength(1)
      expect(bare.refusal).toMatchObject({ code: "23503" })
      expect(bare.refusal?.message).toMatch(
        /^insert or update on table "(report_note|task_hours|task_turnover)" violates foreign key constraint "\1_rec_task_report_recorder_posted_fkey"$/
      )

      const id = await posted()
      const { refusal } = await run(
        "c",
        [reopenStep(id), saveStep(id, { date: OTHER }), postStep(id)],
        { immediate: true }
      )
      expect(refusal).toBeUndefined()
    })
  })
})
