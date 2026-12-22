import pg from "pg"
import { randomUUID } from "node:crypto"
import { expect } from "vitest"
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
  type HandlerFixture,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  NOTE_TABLE,
  REPORT_CONTROLLER_ID,
  REPORT_LINES_TABLE,
  REPORT_WRITER_ID,
  TURNOVER_TABLE,
  postedEditHandler,
  postingK3Layer,
  reportNoteBlock,
} from "../../src/compiler/__tests__/fixtures/posting-k3"
import { acceptDebt, expectClean } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import { type Refusal, setLocalSetting } from "./connection"
import {
  type Seed,
  assignmentRow,
  deploy,
  insert,
  profileLayer,
} from "./rights-seed"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Спільне для DB-наборів проведення (`posting-schema`, `posting-kernels`,
 * `posting-concurrency`): розгортання фікстури проведення у тегованій базі, сід
 * користувачів і помічники сценаріїв. Сесія тримає одну транзакцію власника
 * (`tx`), у якій кожен сценарій іде в точці збереження, що відкочується, і
 * другу сесію (`other`) для кейсів двох з'єднань. Проведений документ
 * власник засіває як чернетку з рядками й рухами і перемикає `posted` під
 * контекстом `post` (вставка проведеного ТЧ не пускає).
 */

const E = COMMAND_CORE_ERRORS
export const POSTED: Refusal = {
  code: E.posted.errcode,
  message: E.posted.message,
}
export const EFFECT = (column: string): Refusal => ({
  code: E.forbidden.errcode,
  message: E.forbidden.message,
  detail: "effect",
  column,
})

export const NOW = "2031-02-03T04:05:06+00:00"
export const OTHER = "2032-02-03T04:05:06+00:00"

// Регістри з колонками руху (окрім ключа реєстратора): прихід, оборот і
// підпорядкований регістр відомостей
export const REGISTERS = [
  { table: "task_hours", row: { movement_type: "Receipt", hours: 1 } },
  { table: TURNOVER_TABLE, row: { hours: 1 } },
  { table: NOTE_TABLE, row: { note: "x" } },
] as const
export const PERIODIC = new Set(["task_hours", TURNOVER_TABLE])

export function refusalOf(error: unknown): Refusal {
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

export interface Draft {
  id: string
  lines: string[]
}

export type Seeder = (
  client: pg.Client,
  row: (name: string, table: string, values?: object) => Promise<void>
) => Promise<void>

/**
 * Тегована база проведення з розгорнутою фікстурою. `setup` компілює й розгортає
 * модель, сіє тенанти `A` і `A2` та користувачів: `w` (проводить і править,
 * без `unpost`), `w2` (без ролі), `c` (роль `ReportController` з `unpost`) і
 * `r` (проводить звіти, задач не читає; лише в `A`). Усе закомічено; далі
 * відкриває `tx` (транзакція власника для сценаріїв) та `other`. `seed` додає
 * закомічені рядки набору. Запит рухів `ReportNote` у всіх сесіях — блок SQL
 * (`reportNoteBlock`), а не конструктор: блок читає `task`, якого користувач-
 * реєстратор не бачить (К3-4), і лишає порожнім запит звіту без `text`; шлях
 * конструктора для цього регістра фікстура лишає юніт-тестам. `extra` — шари й SQL-файли поверх фікстури (запити
 * рухів, що потрібні лише одному кейсу); `debt` — прийняти борг дослівного SQL
 * з `extra`: решта наборів боргу не має, і компіляція це звіряє.
 */
export function postingSession(
  label: string,
  extra: readonly HandlerFixture[] = [],
  { debt = false }: { debt?: boolean } = {}
) {
  const db = taggedModelDatabase(label)
  const ids: Seed = {}
  let tx!: pg.Client
  let other!: pg.Client
  const key = (name: string) => {
    const id = ids[name]
    if (id === undefined) throw new Error(`unknown seed key ${name}`)
    return id
  }

  async function setup(seed?: Seeder): Promise<{
    tx: pg.Client
    other: pg.Client
  }> {
    const handler: HandlerFixture = postedEditHandler()
    const block: HandlerFixture = reportNoteBlock()
    const files = withSql(
      policyDomain(
        writeRoles(),
        commandCoreLayer(),
        postingK3Layer(),
        handler.layer,
        block.layer,
        ...extra.map((e) => e.layer),
        profileLayer()
      ),
      handler,
      block,
      ...extra
    )
    const result = await compileRights(debt ? await acceptDebt(files) : files)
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
      const join = async (name: string, org: string, archetypes: string[]) => {
        await row(`${name}@${org}`, "org_member", {
          org_id: ids[org],
          user_id: ids[name],
        })
        for (const archetype of archetypes)
          await insert(client, "org_role_assignments", {
            org_id: ids[org],
            ...assignmentRow(ids[`${name}@${org}`]!, { archetype }),
          })
      }
      const member = async (name: string, archetypes: string[]) => {
        ids[name] = await signUp(client)
        await join(name, "A", archetypes)
      }
      // `w` проводить і править звіти й задачі, але не скасовує проведення
      await member("w", [REPORT_WRITER_ID, TASK_WRITER_ID])
      await member("w2", [])
      await member("c", [REPORT_CONTROLLER_ID, TASK_WRITER_ID])
      // `r` проводить звіти, але задач не бачить (К3-4)
      await member("r", [REPORT_WRITER_ID])
      // Другий тенант для кейсів, яким потрібен ключ без жодного руху в історії
      await row("A2", "organization")
      await join("w", "A2", [REPORT_WRITER_ID, TASK_WRITER_ID])
      await join("c", "A2", [REPORT_CONTROLLER_ID, TASK_WRITER_ID])
      await seed?.(client, row)
      await client.query("COMMIT")
    } finally {
      await client.end()
    }
    tx = await db.connect()
    await tx.query("BEGIN")
    other = await db.connect()
    return { tx, other }
  }

  async function teardown(): Promise<void> {
    await tx?.query("ROLLBACK").catch(() => undefined)
    await tx?.end()
    await other?.query("ROLLBACK").catch(() => undefined)
    await other?.end()
    await db.drop()
  }

  /** `fn` у точці збереження, яку відкочує: сценарії не бачать змін один одного. */
  async function scenario(fn: () => Promise<void>): Promise<void> {
    await tx.query("SAVEPOINT scenario")
    try {
      await fn()
    } finally {
      await tx.query("ROLLBACK TO SAVEPOINT scenario")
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
  async function post(
    object: string,
    table: string,
    id: string
  ): Promise<void> {
    const context: CommandContext = { action: "post", object, root: id }
    await setLocalSetting(tx, COMMAND_SETTING, JSON.stringify(context))
    await tx.query(`UPDATE public.${table} SET posted = true WHERE id = $1`, [
      id,
    ])
    await setLocalSetting(tx, COMMAND_SETTING, "")
    // Далі кейси «без контексту» справді без нього
    const { rows } = await tx.query<{ action: string | null }>(
      "SELECT action FROM simetra.command_current()"
    )
    expect(rows[0]!.action).toBeNull()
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

  return {
    db,
    ids,
    key,
    setup,
    teardown,
    scenario,
    owner,
    deferred,
    insertRow,
    post,
    draftTask,
    draftReport,
    movement,
    count,
  }
}
