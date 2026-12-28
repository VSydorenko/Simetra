import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_SETTING,
  type BalanceRow,
  type CommandContext,
  type CommandResult,
  type HookOperation,
  type MetadataRef,
  type ObjectModule,
  type Operation,
  type PostingContext,
} from "simetra/model"
import { fromPgPool, type CommandDatabase } from "simetra/server"
import {
  commandRefusal,
  recordingDatabase,
  sessionOf,
  type RecordedStatement,
} from "./support/db"
import { withObserver } from "./command-sessions.support"
import { waitForLock } from "../../../simetra/test/support"
import {
  heldLogin,
  objectOf,
  runtime,
  type Env,
} from "./tenant-creation.support"
import {
  BIG,
  ENTRY,
  LEDGER,
  heldPostingTarget,
} from "./posting-runtime.support"

/**
 * Рантайм проведення наскрізь через справжній T3 (`docs/architecture/posting.md`
 * «Операції й пакет», «Події й читання для контролю»; спека документа
 * §5.11): пакети з версією від попередньої операції,
 * події `posting`/`undoPosting` із читанням для контролю й відмовою
 * `shortage`, рання відмова повторного відкриття й `23503` на `COMMIT`. DB,
 * бо вердикт виносять замки, права, відкладений FK і база. Модель
 * фікстури проведення розгорнуто й закомічено один раз; кожен кейс бере власний
 * `Region`, тож залишки різних кейсів не змішуються. «Продаж» — звіт з
 * від'ємною сумою: рух регістра `TaskHours` завжди прихід.
 */

const REPORT: MetadataRef = { kind: "Document", name: "TaskReport" }
const HOURS = { kind: "AccumulationRegister", name: "TaskHours" } as const

const target = heldPostingTarget()
let url = ""
const login = heldLogin(() => url, "posting_runtime")
let env: Env

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

type Modules = Record<string, ObjectModule<object>>
const rt = (modules: Modules = {}, database?: CommandDatabase) =>
  runtime(env, database ?? fromPgPool(env.direct), { objectModules: modules })
const report = () => objectOf(env, REPORT)
const as = (name: "w" | "c" | "m" | "u" | "p") => sessionOf(env.users[name]!)
const versionOf = (row: Record<string, unknown>) =>
  row[report().versionName] as number
const lineKey = () =>
  report().tabularSections.find((s) => s.name === "lines")!.keyName

interface Line {
  id: string
  spent: string
  region: string | null
}
interface Doc {
  id: string
  version: number
  lines: Line[]
}

async function region(): Promise<string> {
  const id = randomUUID()
  await env.owner.query(
    "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
    [id, env.users.org]
  )
  return id
}
const line = (spent: string, region: string | null): Line => ({
  id: randomUUID(),
  spent,
  region,
})
const wire = (lines: readonly Line[]) =>
  lines.map((l) => ({ [lineKey()]: l.id, spent: l.spent, region: l.region }))
const createOp = (id: string, lines: readonly Line[]): Operation =>
  ({
    action: "create",
    object: REPORT,
    id,
    values: { org: env.users.org, date: new Date().toISOString() },
    tabularSections: { lines: wire(lines) },
  }) as Operation
const updateOp = (
  d: Pick<Doc, "id">,
  lines: readonly Line[],
  expectedVersion?: number
): Operation =>
  ({
    action: "update",
    object: REPORT,
    id: d.id,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
    tabularSections: { lines: wire(lines) },
  }) as Operation
const op = (
  action: "post" | "unpost",
  d: Pick<Doc, "id">,
  expectedVersion?: number
): Operation =>
  ({
    action,
    object: REPORT,
    id: d.id,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  }) as Operation

const markOp = (
  d: Pick<Doc, "id">,
  expectedVersion?: number,
  mark = true
): Operation =>
  ({
    action: "markDeletion",
    object: REPORT,
    id: d.id,
    mark,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  }) as Operation

/** Лічильники й залишки, які бачать події (за замовчуванням — з відмовою на мінус). */
function spy() {
  const calls = { posting: 0, undoPosting: 0 }
  const seen: BalanceRow[][] = []
  const guard = async (ctx: PostingContext) => {
    const rows = await ctx.balances("TaskHours", { at: "current" })
    seen.push(rows)
    const bad = rows.find((r) => Number(r.hours) < 0)
    // Ключ нестачі — рівно колонки ключа `balance`
    // (`docs/architecture/posting.md` «Події й читання для контролю»): скоуп,
    // регіон і `grade`.
    if (bad !== undefined)
      ctx.reject("shortage", {
        shortage: {
          register: HOURS,
          resource: "hours",
          key: { org: bad.org, region: bad.region, grade: bad.grade },
        },
      })
  }
  const modules: Modules = {
    "Document.TaskReport": {
      posting: async ({ ctx }) => {
        calls.posting++
        await guard(ctx)
      },
      undoPosting: async ({ ctx }) => {
        calls.undoPosting++
        await guard(ctx)
      },
    },
  }
  return { calls, seen, modules }
}

/** Чернетка звіту від імені `w` без подій. */
async function draft(lines: readonly Line[]): Promise<Doc> {
  const id = randomUUID()
  const done = await (await rt()).run(as("w"), createOp(id, lines))
  return { id, version: versionOf(done.operations[0]!.row!), lines: [...lines] }
}

/** Проведений звіт: чернетка й `post` від імені `w`, події з відмовою на мінус. */
async function posted(lines: readonly Line[]): Promise<Doc> {
  const d = await draft(lines)
  const done = await (
    await rt(spy().modules)
  ).run(as("w"), op("post", d, d.version))
  return { ...d, version: versionOf(done.operations[0]!.row!) }
}

const stateOf = async (id: string) => ({
  header: (
    await env.owner.query(
      "SELECT posted, deletion_mark FROM public.task_report WHERE id = $1",
      [id]
    )
  ).rows[0],
  lines: (
    await env.owner.query(
      "SELECT id, spent::text AS spent, region_id FROM public.task_report_lines WHERE parent_id = $1 ORDER BY line_number",
      [id]
    )
  ).rows,
  movements: (
    await env.owner.query(
      "SELECT region_id, hours::text AS hours FROM public.task_hours WHERE recorder_id = $1 ORDER BY line_number",
      [id]
    )
  ).rows,
})
/** Версія шапки звіту в базі — читанням власника, повз рантайм. */
const storedVersion = async (id: string): Promise<number> =>
  Number(
    (
      await env.owner.query<{ v: string }>(
        "SELECT version::text AS v FROM public.task_report WHERE id = $1",
        [id]
      )
    ).rows[0]!.v
  )
const sumOf = async (table: string, region: string) =>
  (
    await env.owner.query<{ s: string }>(
      `SELECT coalesce(sum(hours), 0)::text AS s FROM public.${table} WHERE region_id = $1`,
      [region]
    )
  ).rows[0]!.s

/**
 * Команда від імені `c`, що чекає на рядок `d`, поки інша сесія його проводить:
 * проведення комітиться лише тоді, коли команда вже стоїть на замку. `command`
 * дістає версію, яку залишить проведення.
 */
async function whilePosting(
  d: Doc,
  modules: Modules,
  command: (version: number) => Operation
): Promise<CommandResult> {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let reached: (version: number) => void
  const uncommitted = new Promise<number>((resolve) => {
    reached = resolve
  })
  const posting = (
    await rt({
      "Document.TaskReport": {
        posting: async ({ row }) => {
          reached(versionOf(row as Record<string, unknown>))
          await gate
        },
      },
    })
  ).run(as("c"), op("post", d, d.version))
  let waiting: Promise<CommandResult> | undefined
  try {
    const version = await Promise.race([
      uncommitted,
      posting.then(() => Promise.reject(new Error("posting never ran"))),
    ])
    expect((await stateOf(d.id)).header).toMatchObject({ posted: false })
    let pid = 0
    const inner = fromPgPool(env.direct)
    const commands = await rt(modules, {
      async connect() {
        const client = await inner.connect()
        const { rows } = await client.query(
          "SELECT pg_backend_pid() AS pid",
          []
        )
        pid = Number(rows[0]!.pid)
        return client
      },
    })
    waiting = commands.run(as("c"), command(version))
    waiting.catch(() => {})
    await withObserver(async (observer) => {
      while (pid === 0) await new Promise((next) => setImmediate(next))
      await waitForLock(observer, pid)
    })
  } finally {
    release()
    await Promise.allSettled([posting, waiting])
  }
  await posting
  return (await waiting)!
}

/** Прихід 10 і продаж 8 на одному ключі `x`: залишок 2. */
async function receiptAndSale() {
  const x = await region()
  const receipt = await posted([line("10", x)])
  const sale = await posted([line("-8", x)])
  return { x, receipt, sale }
}

describe("a batch of the document carries the version (К3-20, К3-21, К3-22, К3-34)", () => {
  it("К3-34 and К3-42: [create, post] without a version; posting reads its own uncommitted movements", async () => {
    const x = await region()
    const l = line("10", x)
    const id = randomUUID()
    const { seen, modules } = spy()
    const outside: number[] = []
    const commands = await rt({
      "Document.TaskReport": {
        posting: async (args) => {
          await modules["Document.TaskReport"]!.posting!(args)
          // Інше з'єднання власника рухів ще не бачить: вони незакомічені
          outside.push(
            (
              await env.owner.query<{ n: number }>(
                "SELECT count(*)::int AS n FROM public.task_hours WHERE recorder_id = $1",
                [id]
              )
            ).rows[0]!.n
          )
        },
      },
    })
    await commands.run(as("w"), [createOp(id, [l]), op("post", { id })])
    expect(outside).toEqual([0])
    expect(seen[0]).toEqual([
      expect.objectContaining({ region: x, hours: "10.00" }),
    ])
    expect((await stateOf(id)).movements).toEqual([
      { region_id: x, hours: "10.00" },
    ])
  })

  it("К3-20: [update, post] of a posted document passes the version on, a foreign change in between is a conflict, a price change of a spent receipt is not a refusal", async () => {
    const { x, receipt } = await receiptAndSale()
    const { calls, modules } = spy()
    const commands = await rt(modules)
    const spent = receipt.lines[0]!
    // Версію `post` бере з результату `update`: власної в нього немає
    const done = await commands.run(as("c"), [
      updateOp(receipt, [{ ...spent, spent: "12" }], receipt.version),
      op("post", receipt),
    ])
    // Прихід 12, продаж 8: ціна змінилась, хоч з приходу вже витрачено,
    // і `undoPosting` при повторному відкритті не викликається
    expect(calls).toEqual({ posting: 1, undoPosting: 0 })
    expect((await stateOf(receipt.id)).header).toMatchObject({ posted: true })
    expect(await sumOf("task_hours", x)).toBe("4.00")
    expect(versionOf(done.operations.at(-1)!.row!)).toBeGreaterThan(
      receipt.version
    )

    // Читач бачив `receipt.version`, чужа правка його вже змінила
    expect(
      await commandRefusal(
        commands.run(as("c"), [
          updateOp(receipt, [spent], receipt.version),
          op("post", receipt),
        ])
      )
    ).toMatchObject({ code: "command.conflict" })
    expect(await sumOf("task_hours", x)).toBe("4.00")
  })

  it("ctx.read in posting sees the lines the same [update, post] saved, in the command's transaction under the lock of the document", async () => {
    const x = await region()
    const d = await draft([line("1", x)])
    const [kept, added] = [{ ...d.lines[0]!, spent: "2" }, line("3", x)]
    const inside: unknown[] = []
    const outside: unknown[] = []
    let lock = ""
    const commands = await rt({
      "Document.TaskReport": {
        posting: async ({ ctx }) => {
          // Не `FOR KEY SHARE`: він іде ланцюгом версій рядка й чекає
          // `post`, не зважаючи на `NOWAIT`
          lock = await env.owner
            .query(
              "SELECT 1 FROM public.task_report WHERE id = $1 FOR NO KEY UPDATE NOWAIT",
              [ctx.id]
            )
            .then(
              () => "free",
              (error: { code?: string }) => error.code ?? "?"
            )
          const { rows } = await ctx.read({
            object: REPORT,
            id: ctx.id,
            tabularSections: ["lines"],
          })
          inside.push(
            rows[0]!.posted,
            ...(
              rows[0]!.tabularSections as Record<"lines", { spent: string }[]>
            ).lines.map((l) => l.spent)
          )
          // Інше з'єднання бачить закомічене: рядки до пакета
          outside.push(...(await stateOf(ctx.id)).lines.map((l) => l.spent))
        },
      },
    })
    await commands.run(as("w"), [
      updateOp(d, [kept, added], d.version),
      op("post", d),
    ])
    expect(lock).toBe("55P03")
    expect(inside).toEqual([true, "2.0000", "3.0000"])
    expect(outside).toEqual(["1.0000"])
  })

  it("К3-21: [update, post] with an array that skips a row read on the client's version is tabular-rows-missing, the row stays", async () => {
    const x = await region()
    const d = await posted([line("1", x), line("2", x)])
    const refusal = await commandRefusal(
      (await rt()).run(as("c"), [
        updateOp(d, [d.lines[0]!], d.version),
        op("post", d),
      ])
    )
    expect(refusal).toMatchObject({
      code: "command.invalid",
      reason: "tabular-rows-missing",
    })
    const state = await stateOf(d.id)
    expect(state.lines.map((r) => r.id)).toEqual(d.lines.map((l) => l.id))
    expect(state.header).toMatchObject({ posted: true })
  })

  it("К3-22: a second update without a version is judged on the effective version: tabular-rows-missing", async () => {
    const d = await draft([line("1", null)])
    const added = line("2", null)
    const refusal = await commandRefusal(
      (await rt()).run(as("w"), [
        updateOp(d, [d.lines[0]!, added], d.version),
        updateOp(d, [d.lines[0]!]),
      ])
    )
    expect(refusal).toMatchObject({
      code: "command.invalid",
      reason: "tabular-rows-missing",
    })
    expect((await stateOf(d.id)).lines.map((r) => r.id)).toEqual([
      d.lines[0]!.id,
    ])
  })
})

// «До» — версія під замком першої фази операції (`docs/architecture/posting.md`
// «Версія «до»»): замок, повторне відкриття й `save` змінюють рядок у базі,
// тож версії фаз розрізняє лише Postgres.
describe("previousVersion and writtenVersion of a document", () => {
  it("an update by fields of a draft after a foreign change of another field gives the foreign version", async () => {
    const d = await draft([line("1", null)])
    const commands = await rt()
    const stale = await storedVersion(d.id)
    const update = (rest: Record<string, unknown>) =>
      ({
        action: "update",
        object: REPORT,
        id: d.id,
        expectedVersion: stale,
        ...rest,
      }) as Operation
    await commands.run(
      as("c"),
      update({ values: { date: "2026-01-15T00:00:00.000Z" } })
    )
    const foreign = await storedVersion(d.id)
    expect(foreign).not.toBe(stale)
    expect((await stateOf(d.id)).header).toMatchObject({ posted: false })

    // Застаріла версія проходить: ядро звіряє поля, а не її
    const done = await commands.run(
      as("w"),
      update({ values: { text: "new" }, expectedValues: { text: null } })
    )
    expect(done.operations[0]!.row).toMatchObject({ text: "new" })
    expect(done.operations.map((o) => o.previousVersion)).toEqual([foreign])
    expect(done.operations.map((o) => o.writtenVersion)).toEqual([
      await storedVersion(d.id),
    ])
  })

  it("[update, post] of a posted document: the version before the reopen, then the version the update left", async () => {
    const d = await posted([line("1", await region())])
    // Непроведений документ повторного відкриття не має й фаз не розрізняє
    expect((await stateOf(d.id)).header).toMatchObject({ posted: true })
    const before = await storedVersion(d.id)
    const done = await (
      await rt()
    ).run(as("c"), [
      updateOp(d, [{ ...d.lines[0]!, spent: "2" }], before),
      op("post", d),
    ])
    expect(done.changes.map((c) => c.operation)).toEqual(["update", "post"])
    const [updated, reposted] = done.changes.map((c) => c.version)
    expect(updated).not.toBe(before)
    expect(updated).not.toBe(reposted)
    expect(done.operations.map((o) => o.previousVersion)).toEqual([
      before,
      updated,
    ])
    expect(done.operations.map((o) => o.writtenVersion)).toEqual([
      updated,
      await storedVersion(d.id),
    ])
  })
})

/**
 * Порт, що на тому самому з'єднанні одразу після виклику ядра повторного
 * відкриття, до `post`, вмикає відкладені обмеження в точці збереження й
 * записує код відмови (`ok` — без відмови). Рухи лишилися за непроведеною
 * шапкою — відкладений FK реєстратора відмовляє `23503`; рухи за таблицею
 * читає RLS, тож лічити їх на з'єднанні рантайму не можна.
 */
function probingAfterReopen(
  inner: CommandDatabase,
  probes: string[]
): CommandDatabase {
  const reopen = report().operations!.unpost!.reopen!.function.name
  return {
    async connect() {
      const client = await inner.connect()
      return {
        async query(text, params) {
          const result = await client.query(text, params)
          if (text.includes(reopen)) {
            await client.query("SAVEPOINT reopen_probe", [])
            try {
              await client.query("SET CONSTRAINTS ALL IMMEDIATE", [])
              probes.push("ok")
            } catch (error) {
              probes.push((error as { code?: string }).code ?? "?")
            }
            await client.query("ROLLBACK TO SAVEPOINT reopen_probe", [])
          }
          return result
        },
        release: (destroy) => client.release(destroy),
      }
    },
  }
}

describe("the check of balances in posting and undoPosting (К3-15, К3-16, К3-23)", () => {
  // Повна відмова: причина й змаплена нестача з повним ключем `balance`
  // (рядки звітів кейсів `grade` не задають).
  const shortage = (x: string, operation: "post" | "unpost") => ({
    code: "command.rejected",
    reason: "shortage",
    operation,
    object: REPORT,
    problems: [{ code: "shortage" }],
    shortage: {
      register: HOURS,
      resource: "hours",
      key: { org: env.users.org, region: x, grade: null },
    },
  })

  it("К3-15: a repost that dropped the receipt of a key is refused on that key, the transaction rolled back", async () => {
    const { x, receipt } = await receiptAndSale()
    const y = await region()
    const { modules } = spy()
    const refusal = await commandRefusal(
      (await rt(modules)).run(as("c"), [
        updateOp(
          receipt,
          [{ ...receipt.lines[0]!, region: y }],
          receipt.version
        ),
        op("post", receipt),
      ])
    )
    expect(refusal).toEqual({ ...shortage(x, "post"), fate: "not_applied" })
    expect(await stateOf(receipt.id)).toMatchObject({
      header: { posted: true },
      movements: [{ region_id: x, hours: "10.00" }],
    })
    expect(await sumOf("task_hours", x)).toBe("2.00")
    expect(await sumOf("task_hours", y)).toBe("0")
  })

  it("К3-16: an unpost of a spent receipt is refused by undoPosting, the document stays posted", async () => {
    const { x, receipt, sale } = await receiptAndSale()
    const { calls, modules } = spy()
    const commands = await rt(modules)
    expect(
      await commandRefusal(
        commands.run(as("c"), op("unpost", receipt, receipt.version))
      )
    ).toEqual({ ...shortage(x, "unpost"), fate: "not_applied" })
    expect(calls.undoPosting).toBe(1)
    expect((await stateOf(receipt.id)).header).toMatchObject({ posted: true })
    expect(await sumOf("task_hours", x)).toBe("2.00")
    // Контроль: після скасування продажу прихід скасовується
    await commands.run(as("c"), op("unpost", sale, sale.version))
    await commands.run(as("c"), op("unpost", receipt, receipt.version))
    expect(await sumOf("task_hours", x)).toBe("0")
  })

  it("К3-23: the reopen keeps the movements, posting sees the keys of the old and the new movements", async () => {
    const x = await region()
    const y = await region()
    const d = await posted([line("10", x)])
    // Другий прихід на ключі `x`: після повторного проведення `d` на `y` його
    // залишок не нульовий, тож рядок ключа `x` у читанні є лише тоді, коли
    // ключ старих рухів `d` записано
    await posted([line("3", x)])
    const { seen, modules } = spy()
    const afterReopen: string[] = []
    await (
      await rt(modules, probingAfterReopen(fromPgPool(env.direct), afterReopen))
    ).run(as("c"), [
      updateOp(d, [{ ...d.lines[0]!, region: y }], d.version),
      op("post", d),
    ])
    // Повторне відкриття лишає рухи: до `post` вони ще за непроведеною
    // шапкою, і відкладений FK реєстратора це бачить
    expect(afterReopen).toEqual(["23503"])
    expect(
      Object.fromEntries(seen[0]!.map((r) => [r.region, r.hours]))
    ).toEqual({ [x]: "3.00", [y]: "10.00" })
    expect((await stateOf(d.id)).movements).toEqual([
      { region_id: y, hours: "10.00" },
    ])
  })

  // Клієнт складає `[update, post]` за рядком, який показує: проведеним. Поки
  // людина правила, проведення скасував інший: збереження не сміє провести
  // документ знову.
  it("a save over a posted row whose posting another user cancelled is refused and posts nothing", async () => {
    const x = await region()
    const d = await posted([line("10", x)])
    await (await rt()).run(as("c"), op("unpost", d, d.version))
    const before = await stateOf(d.id)
    const version = await storedVersion(d.id)
    expect(before).toMatchObject({ header: { posted: false }, movements: [] })

    const { calls, modules } = spy()
    await expect(
      (await rt(modules)).run(as("c"), [
        updateOp(d, [{ ...d.lines[0]!, spent: "7" }], d.version),
        op("post", d),
      ])
    ).rejects.toMatchObject({
      error: { code: "command.conflict", reason: "version" },
    })
    expect(await stateOf(d.id)).toEqual(before)
    expect(await storedVersion(d.id)).toBe(version)
    expect(await sumOf("task_hours", x)).toBe("0")
    expect(calls).toEqual({ posting: 0, undoPosting: 0 })
  })
})

/** Відмова `update` документа, чия подія `posting` ще триває. */
const IN_PROGRESS = {
  fate: "not_applied",
  code: "command.invalid",
  reason: "posting-in-progress",
  object: REPORT,
}
/** Скільки разів рантайм звертався до ядра замка `update` документа `id`. */
const locksOf = (statements: readonly RecordedStatement[], id: string) => {
  const lock = report().lock!.name
  return statements.filter(
    (s) =>
      s.text.includes(`"${lock}"(`) &&
      s.params[0] === "update" &&
      s.params[1] === id
  ).length
}

describe("unpost with markDeletion and the guard of a posted document (К3-12, К3-18, К3-35)", () => {
  it("К3-18: [unpost, markDeletion] deletes the movements, lowers the totals, runs undoPosting once", async () => {
    const x = await region()
    const d = await posted([line("5", x)])
    expect(await sumOf("task_hours_totals", x)).toBe("5.00")
    const { calls, modules } = spy()
    const done = await (
      await rt(modules)
    ).run(as("c"), [op("unpost", d, d.version), markOp(d)])
    expect(done.changes.map((c) => c.operation)).toEqual([
      "unpost",
      "markDeletion",
    ])
    expect(calls.undoPosting).toBe(1)
    expect(await stateOf(d.id)).toMatchObject({
      header: { posted: false, deletion_mark: true },
      movements: [],
    })
    expect(await sumOf("task_hours_totals", x)).toBe("0")
  })

  // `m` лише позначає: зміна документа й пакет із проведенням відмовляють у
  // замку, раніше за перший хук.
  it("without the right to update no hook runs: update, [update, post]", async () => {
    const lines = [line("1", await region())]
    const id = randomUUID()
    const created = await (await rt()).run(as("w"), createOp(id, lines))
    const version = versionOf(created.operations[0]!.row!)
    const seen: string[] = []
    const hooked = await rt({
      "Document.TaskReport": {
        beforeWrite({ ctx, draft }) {
          seen.push(ctx.action)
          return draft
        },
        posting() {
          seen.push("posting")
        },
      },
    })
    const update = updateOp({ id }, lines, version)
    for (const input of [update, [update, op("post", { id })]])
      expect(await commandRefusal(hooked.run(as("m"), input))).toMatchObject({
        code: "command.forbidden",
        reason: "no-right",
        operation: "update",
      })
    expect(seen).toEqual([])
    await hooked.run(as("w"), [update, op("post", { id })])
    expect(seen).toEqual(["update", "posting"])
  })

  it("К3-12: a ctx.run in posting that changes its own document is refused, the movements roll back with it", async () => {
    const x = await region()
    const d = await draft([line("3", x)])
    const rec = recordingDatabase(fromPgPool(env.direct))
    const refusal = await commandRefusal(
      (
        await rt(
          {
            "Document.TaskReport": {
              posting: async ({ ctx, row }) => {
                await ctx.run({
                  action: "update",
                  object: REPORT,
                  id: ctx.id,
                  expectedVersion: versionOf(row as Record<string, unknown>),
                  values: { text: "edited" },
                })
              },
            },
          },
          rec.database
        )
      ).run(as("w"), op("post", d, d.version))
    )
    expect(refusal).toEqual(IN_PROGRESS)
    // Подія біжить усередині операції `post`, тож замка `update` немає зовсім
    expect(locksOf(rec.statements, d.id)).toBe(0)
    expect(await stateOf(d.id)).toMatchObject({
      header: { posted: false },
      movements: [],
    })
  })

  it("К3-35: a user with update but without unpost is forbidden on a posted document and succeeds on a draft", async () => {
    const x = await region()
    const d = await posted([line("1", x)])
    const commands = await rt()
    expect(
      await commandRefusal(
        commands.run(as("w"), [
          updateOp(d, [{ ...d.lines[0]!, spent: "2" }], d.version),
          op("post", d),
        ])
      )
    ).toMatchObject({ code: "command.forbidden", reason: "no-right" })
    expect((await stateOf(d.id)).lines).toMatchObject([{ spent: "1.0000" }])
    const e = await draft([line("1", x)])
    await commands.run(
      as("w"),
      updateOp(e, [{ ...e.lines[0]!, spent: "2" }], e.version)
    )
    expect((await stateOf(e.id)).lines).toMatchObject([{ spent: "2.0000" }])
  })
})

// Зміна проведеного документа перепроводить його сама
// (`docs/architecture/posting.md` «Операції й пакет»). DB, бо рухи, підсумки,
// версії, права й проведеність під замком судить база.
describe("update of a posted document posts it again itself (#1449)", () => {
  /** Тексти звіту в регістрі `ReportNote` — без лічильника, який додає запит. */
  const notesOf = async (id: string) =>
    (
      await env.owner.query<{ note: string }>(
        "SELECT split_part(note, ':', 1) AS note FROM public.report_note WHERE recorder_id = $1",
        [id]
      )
    ).rows.map((r) => r.note)
  // `ReportNote` тримає один запис на тенант: звіт з текстом, лишений
  // проведеним, відмовив би проведенню наступного кейсу
  afterEach(async () => {
    const { rows } = await env.owner.query<{ id: string }>(
      "SELECT recorder_id AS id FROM public.report_note"
    )
    for (const { id } of rows)
      await (
        await rt()
      ).run(as("c"), op("unpost", { id }, await storedVersion(id)))
  })
  /** Проведений звіт на 5 годин над власним `Region`; зміна робить їх 7. */
  async function given() {
    const x = await region()
    const d = await posted([line("5", x)])
    const snapshot = async () => ({
      ...(await stateOf(d.id)),
      totals: await sumOf("task_hours_totals", x),
      notes: await notesOf(d.id),
      version: await storedVersion(d.id),
    })
    const before = await snapshot()
    expect(before).toMatchObject({
      header: { posted: true },
      movements: [{ region_id: x, hours: "5.00" }],
      totals: "5.00",
      notes: [],
    })
    const lines = (spent: string) => [{ ...d.lines[0]!, spent }]
    return { x, d, before, snapshot, lines }
  }
  const textOp = (
    d: Pick<Doc, "id">,
    text: string,
    rest: Record<string, unknown> = {}
  ) =>
    ({
      action: "update",
      object: REPORT,
      id: d.id,
      values: { text },
      ...rest,
    }) as Operation
  const seven = (x: string) => ({
    header: { posted: true, deletion_mark: false },
    lines: [{ spent: "7.0000" }],
    movements: [{ region_id: x, hours: "7.00" }],
    totals: "7.00",
  })

  /** ТЧ відповіді з одним рядком: повна форма рядка, без зайвих полів. */
  const answered = (d: Doc, region: string, spent: string) => ({
    lines: [
      {
        [lineKey()]: d.lines[0]!.id,
        parent: d.id,
        org: env.users.org,
        lineNumber: 1,
        spent,
        region,
        grade: null,
        task_id_assignee_id: null,
      },
    ],
  })

  it("by version: new movements and totals, posting once, one result and one change; the next save takes the version of the answer", async () => {
    const { x, d, snapshot, lines } = await given()
    const { calls, modules } = spy()
    const commands = await rt(modules)
    const done = await commands.run(as("c"), updateOp(d, lines("7"), d.version))
    const after = await snapshot()
    expect(after).toMatchObject(seven(x))
    expect(calls).toEqual({ posting: 1, undoPosting: 0 })
    expect(done.operations).toHaveLength(1)
    const { row, previousVersion, writtenVersion } = done.operations[0]!
    expect(previousVersion).toBe(d.version)
    expect(writtenVersion).toBe(after.version)
    expect(row).toMatchObject({
      posted: true,
      [report().versionName]: after.version,
    })
    // Рядки — ті, що записала операція, тієї ж форми, що й у чернетки
    expect(row!.tabularSections).toEqual(answered(d, x, "7.0000"))
    const e = await draft([line("5", x)])
    const saved = (
      await commands.run(
        as("c"),
        updateOp(e, [{ ...e.lines[0]!, spent: "7" }], e.version)
      )
    ).operations[0]!.row!
    expect(saved.tabularSections).toEqual(answered(e, x, "7.0000"))
    expect(Object.keys(row!).sort()).toEqual(Object.keys(saved).sort())
    expect(done.changes).toMatchObject([
      { id: d.id, version: after.version, operation: "update" },
    ])
    expect(done.changes).toHaveLength(1)

    const next = await commands.run(
      as("c"),
      updateOp(d, lines("9"), writtenVersion!)
    )
    expect(next.operations[0]!.previousVersion).toBe(writtenVersion)
    expect(await snapshot()).toMatchObject({
      header: { posted: true },
      movements: [{ hours: "9.00" }],
      totals: "9.00",
      version: next.operations[0]!.writtenVersion,
    })
    expect(calls).toEqual({ posting: 2, undoPosting: 0 })
  })

  it("by fields: the posting takes the version of the save, not the client's stale one", async () => {
    const { d, snapshot } = await given()
    const commands = await rt()
    await commands.run(
      as("c"),
      textOp(d, "theirs", { expectedVersion: d.version })
    )
    const foreign = await storedVersion(d.id)
    expect(foreign).not.toBe(d.version)
    const { calls, modules } = spy()
    const done = await (
      await rt(modules)
    ).run(
      as("c"),
      textOp(d, "mine", {
        expectedVersion: d.version,
        expectedValues: { text: "theirs" },
      })
    )
    const after = await snapshot()
    expect(after).toMatchObject({
      header: { posted: true },
      notes: ["mine"],
      totals: "5.00",
    })
    expect(calls).toEqual({ posting: 1, undoPosting: 0 })
    expect(done.operations).toMatchObject([
      { previousVersion: foreign, writtenVersion: after.version },
    ])
    expect(done.changes).toMatchObject([
      { operation: "update", version: after.version },
    ])
  })

  it("[update, update]: posted once, after the last one, from both changes", async () => {
    const { x, d, snapshot, lines } = await given()
    const { calls, modules } = spy()
    const done = await (
      await rt(modules)
    ).run(as("c"), [updateOp(d, lines("7"), d.version), textOp(d, "second")])
    expect(await snapshot()).toMatchObject({ ...seven(x), notes: ["second"] })
    expect(calls).toEqual({ posting: 1, undoPosting: 0 })
    expect(done.operations.map((o) => o.row!.posted)).toEqual([false, true])
    expect(done.changes.map((c) => [c.operation, c.version])).toEqual(
      done.operations.map((o) => ["update", o.writtenVersion])
    )
  })

  // Клієнт читав чернетку: за полями застаріла версія проходить, тож
  // проведеність видно лише з рядка під замком.
  it("posted is judged under the lock: a document posted while the update waits for the row is posted again", async () => {
    const x = await region()
    const d = await draft([line("5", x)])
    const { calls, modules } = spy()
    const done = await whilePosting(d, modules, () =>
      textOp(d, "waited", {
        expectedVersion: d.version,
        expectedValues: { text: null },
      })
    )
    expect(calls).toEqual({ posting: 1, undoPosting: 0 })
    expect(await stateOf(d.id)).toMatchObject({
      header: { posted: true },
      movements: [{ region_id: x, hours: "5.00" }],
    })
    expect(await notesOf(d.id)).toEqual(["waited"])
    expect(done.operations[0]!.writtenVersion).toBe(await storedVersion(d.id))
  })

  /** Користувач прочитав чернетку (`read`), а інша сесія її вже провела. */
  async function postedSince() {
    const x = await region()
    const read = await draft([line("5", x)])
    await (await rt()).run(as("w"), op("post", read, read.version))
    const snapshot = async () => ({
      ...(await stateOf(read.id)),
      totals: await sumOf("task_hours_totals", x),
      notes: await notesOf(read.id),
      version: await storedVersion(read.id),
    })
    const before = await snapshot()
    expect(before).toMatchObject({
      header: { posted: true },
      movements: [{ region_id: x, hours: "5.00" }],
    })
    expect(before.version).not.toBe(read.version)
    return { read, before, snapshot }
  }

  it("posted since the client read the draft, by version: a conflict, nothing changes", async () => {
    const { read, before, snapshot } = await postedSince()
    const { calls, modules } = spy()
    expect(
      await commandRefusal(
        (await rt(modules)).run(
          as("c"),
          updateOp(read, [{ ...read.lines[0]!, spent: "7" }], read.version)
        )
      )
    ).toMatchObject({
      code: "command.conflict",
      reason: "version",
      currentVersion: before.version,
      fate: "not_applied",
    })
    expect(calls).toEqual({ posting: 0, undoPosting: 0 })
    expect(await snapshot()).toEqual(before)
  })

  it("posted since the client read the draft, by fields: an untouched field is saved and posted again; a changed one is a conflict before the reopening", async () => {
    const { read, before, snapshot } = await postedSince()
    const { calls, modules } = spy()
    const commands = await rt(modules)
    const byFields = (text: string) =>
      textOp(read, text, {
        expectedVersion: read.version,
        expectedValues: { text: null },
      })
    const done = await commands.run(as("c"), byFields("first"))
    const saved = await snapshot()
    expect(saved).toMatchObject({
      header: { posted: true },
      movements: before.movements,
      totals: "5.00",
      notes: ["first"],
    })
    expect(done.operations).toMatchObject([
      { previousVersion: before.version, writtenVersion: saved.version },
    ])
    expect(calls).toEqual({ posting: 1, undoPosting: 0 })

    const rec = recordingDatabase(fromPgPool(env.direct))
    expect(
      await commandRefusal(
        (await rt(modules, rec.database)).run(as("c"), byFields("second"))
      )
    ).toMatchObject({
      code: "command.conflict",
      reason: "fields",
      fate: "not_applied",
    })
    // Відмовляє замок, ще до відкриття: відкочувати нічого
    const reopen = report().operations!.unpost!.reopen!.function.name
    expect(locksOf(rec.statements, read.id)).toBe(1)
    expect(rec.statements.some((s) => s.text.includes(`"${reopen}"(`))).toBe(
      false
    )
    expect(calls).toEqual({ posting: 1, undoPosting: 0 })
    expect(await snapshot()).toEqual(saved)
  })

  it.each<[string, (d: Doc) => Operation[], (d: Doc) => Operation[], object]>([
    [
      "unpost",
      (d) => [op("unpost", d)],
      () => [],
      { posted: false, deletion_mark: false },
    ],
    [
      "markDeletion",
      (d) => [markOp(d)],
      (d) => [markOp(d)],
      { posted: false, deletion_mark: true },
    ],
  ])(
    "[update, %s] is refused with nothing changed; the advised batch passes",
    async (_, later, advised, header) => {
      const { d, before, snapshot, lines } = await given()
      const { calls, modules } = spy()
      const commands = await rt(modules)
      expect(
        await commandRefusal(
          commands.run(as("c"), [
            updateOp(d, lines("7"), d.version),
            ...later(d),
          ])
        )
      ).toEqual({
        fate: "not_applied",
        code: "command.invalid",
        reason: "reopen-without-post",
        object: REPORT,
      })
      expect(await snapshot()).toEqual(before)
      expect(calls).toEqual({ posting: 0, undoPosting: 0 })

      await commands.run(as("c"), [
        op("unpost", d, d.version),
        updateOp(d, lines("7")),
        ...advised(d),
      ])
      expect(await snapshot()).toMatchObject({
        header,
        lines: [{ spent: "7.0000" }],
        movements: [],
        totals: "0",
      })
      expect(calls).toEqual({ posting: 0, undoPosting: 1 })
    }
  )

  it("a draft: [update, unpost] is not-posted, [update, markDeletion] marks, nothing is posted", async () => {
    const { calls, modules } = spy()
    const commands = await rt(modules)
    const d = await draft([line("1", null)])
    const changed = [{ ...d.lines[0]!, spent: "2" }]
    expect(
      await commandRefusal(
        commands.run(as("c"), [
          updateOp(d, changed, d.version),
          op("unpost", d),
        ])
      )
    ).toMatchObject({ code: "command.invalid", reason: "not-posted" })
    await commands.run(as("c"), [updateOp(d, changed, d.version), markOp(d)])
    expect(await stateOf(d.id)).toMatchObject({
      header: { posted: false, deletion_mark: true },
      lines: [{ spent: "2.0000" }],
      movements: [],
    })
    expect(calls).toEqual({ posting: 0, undoPosting: 0 })
  })

  it.each([
    ["update", "m"],
    ["unpost", "w"],
  ] as const)(
    "a user without the right %s is forbidden, nothing changes",
    async (operation, user) => {
      const { d, before, snapshot, lines } = await given()
      const { calls, modules } = spy()
      const commands = await rt(modules)
      expect(
        await commandRefusal(
          commands.run(as(user), updateOp(d, lines("7"), d.version))
        )
      ).toEqual({
        code: "command.forbidden",
        reason: "no-right",
        operation,
        fate: "not_applied",
      })
      expect(calls).toEqual({ posting: 0, undoPosting: 0 })
      expect(await snapshot()).toEqual(before)
    }
  )

  // `unpost` без `post` роль не дає, тож права розходяться на рядку: зміна
  // віддає звіт чужій задачі, і проводити його `p` вже не сміє.
  it("a user without the right post on the changed row is forbidden, nothing changes", async () => {
    const task = async (assignee: string | null) => {
      const id = randomUUID()
      await env.owner.query(
        "INSERT INTO public.task (id, org_id, date, assignee_id) VALUES ($1, $2, now(), $3)",
        [id, env.users.org, assignee]
      )
      return id
    }
    const { d, snapshot, lines } = await given()
    const commands = await rt()
    const own = await commands.run(as("c"), {
      ...textOp(d, "own", { expectedVersion: d.version }),
      values: { task: await task(env.users.pMember!) },
    } as Operation)
    // Контроль: свій звіт `p` змінює й перепроводить
    const { writtenVersion } = (
      await commands.run(
        as("p"),
        updateOp(d, lines("6"), own.operations[0]!.writtenVersion!)
      )
    ).operations[0]!
    const before = await snapshot()
    expect(before).toMatchObject({ header: { posted: true }, totals: "6.00" })
    const { calls, modules } = spy()
    expect(
      await commandRefusal(
        (await rt(modules)).run(as("p"), {
          ...textOp(d, "", { expectedVersion: writtenVersion }),
          values: { task: null },
        } as Operation)
      )
    ).toEqual({
      code: "command.forbidden",
      reason: "no-right",
      operation: "post",
      fate: "not_applied",
    })
    expect(calls).toEqual({ posting: 0, undoPosting: 0 })
    expect(await snapshot()).toEqual(before)
  })

  it("a rejection in posting saves nothing, keeps its reason and names post", async () => {
    const { d, before, snapshot, lines } = await given()
    const commands = await rt({
      "Document.TaskReport": {
        posting: ({ ctx }) => ctx.reject("period-closed"),
      },
    })
    expect(
      await commandRefusal(
        commands.run(as("c"), updateOp(d, lines("7"), d.version))
      )
    ).toEqual({
      code: "command.rejected",
      reason: "period-closed",
      operation: "post",
      object: REPORT,
      problems: [{ code: "period-closed" }],
      fate: "not_applied",
    })
    expect(await snapshot()).toEqual(before)
  })

  it("ctx.run: an update of another posted document posts it again", async () => {
    const { x, d, snapshot, lines } = await given()
    const outer = await draft([line("1", null)])
    const events: string[] = []
    let nested: Record<string, unknown> | null = null
    const done = await (
      await rt({
        "Document.TaskReport": {
          onWrite: async ({ ctx }) => {
            if (ctx.id === outer.id)
              nested = await ctx.run(
                updateOp(d, lines("7"), d.version) as HookOperation
              )
          },
          posting: ({ ctx }) => {
            events.push(ctx.id)
          },
        },
      })
    ).run(as("c"), textOp(outer, "outer", { expectedVersion: outer.version }))
    expect(events).toEqual([d.id])
    const after = await snapshot()
    expect(after).toMatchObject(seven(x))
    // Хук дістає рядок після проведення разом із записаними рядками ТЧ
    expect(nested).toMatchObject({
      posted: true,
      [report().versionName]: after.version,
    })
    expect(nested!.tabularSections).toEqual(answered(d, x, "7.0000"))
    expect(done.changes.map((c) => [c.id, c.operation, c.version])).toEqual([
      [outer.id, "update", await storedVersion(outer.id)],
      [d.id, "update", after.version],
    ])
  })

  // Рядок від замка тримає ця транзакція, тож зміна хука — власна зміна
  // команди, а не чужа: проведення йде від її версії, як збереження чернетки.
  describe("onWrite changes a row by ctx.run", () => {
    /** `onWrite`, що раз виконує операцію `change`. */
    const once = (
      change: (id: string, version: number) => Record<string, unknown>
    ): Modules => {
      let done = false
      const { "Document.TaskReport": events } = spy().modules
      return {
        "Document.TaskReport": {
          ...events,
          onWrite: async ({ ctx, row }) => {
            if (done) return
            done = true
            await ctx.run(
              change(
                ctx.id,
                versionOf(row as Record<string, unknown>)
              ) as HookOperation
            )
          },
        },
      }
    }

    it("a field: posted once by the final values, the next save takes the version of the answer", async () => {
      const { x, d, snapshot, lines } = await given()
      const { calls, modules } = spy()
      const commands = await rt({
        "Document.TaskReport": {
          ...once((id, expectedVersion) =>
            textOp({ id }, "hook", { expectedVersion })
          )["Document.TaskReport"],
          posting: modules["Document.TaskReport"]!.posting!,
        },
      })
      const done = await commands.run(
        as("c"),
        updateOp(d, lines("7"), d.version)
      )
      const after = await snapshot()
      expect(after).toMatchObject({ ...seven(x), notes: ["hook"] })
      expect(calls.posting).toBe(1)
      const { row, writtenVersion } = done.operations[0]!
      expect(writtenVersion).toBe(after.version)
      expect(row).toMatchObject({
        posted: true,
        text: "hook",
        [report().versionName]: after.version,
      })
      const next = await commands.run(
        as("c"),
        updateOp(d, lines("9"), writtenVersion!)
      )
      expect(await snapshot()).toMatchObject({
        movements: [{ hours: "9.00" }],
        notes: ["hook"],
        version: next.operations[0]!.writtenVersion,
      })
      expect(calls.posting).toBe(2)
    })

    it("the lines: posted by the lines of the hook, the answer has no lines", async () => {
      const { x, d, snapshot, lines } = await given()
      const done = await (
        await rt(
          once((_, version) => ({ ...updateOp(d, lines("8"), version) }))
        )
      ).run(as("c"), updateOp(d, lines("7"), d.version))
      const after = await snapshot()
      expect(after).toMatchObject({
        header: { posted: true },
        lines: [{ spent: "8.0000" }],
        movements: [{ region_id: x, hours: "8.00" }],
        totals: "8.00",
      })
      const { row, writtenVersion } = done.operations[0]!
      expect(writtenVersion).toBe(after.version)
      expect(row).toMatchObject({ posted: true })
      // Рядки збереження (7) застаріли: зі свіжою версією їх повернути не можна
      expect(row).not.toHaveProperty("tabularSections")
    })

    it("another document: not an own change, posted as usual, the lines stay", async () => {
      const { x, d, snapshot, lines } = await given()
      const other = await draft([line("1", null)])
      const done = await (
        await rt(
          once(() => textOp(other, "hook", { expectedVersion: other.version }))
        )
      ).run(as("c"), updateOp(d, lines("7"), d.version))
      expect(await snapshot()).toMatchObject(seven(x))
      expect(done.changes.map((c) => c.id)).toEqual([d.id, other.id])
      expect(done.operations[0]!.row!.tabularSections).toEqual(
        answered(d, x, "7.0000")
      )
    })

    it("the deletion mark: the posting is refused, nothing changes", async () => {
      const { d, before, snapshot, lines } = await given()
      expect(
        await commandRefusal(
          (
            await rt(once((id, version) => ({ ...markOp({ id }, version) })))
          ).run(as("c"), updateOp(d, lines("7"), d.version))
        )
      ).toEqual({
        code: "command.invalid",
        reason: "deletion-marked",
        fate: "not_applied",
      })
      expect(await snapshot()).toEqual(before)
    })

    it("without an exit condition: the depth limit, as for a draft", async () => {
      const { d, before, snapshot, lines } = await given()
      const commands = await rt({
        "Document.TaskReport": {
          onWrite: async ({ ctx, row }) => {
            await ctx.run(
              textOp({ id: ctx.id }, "again", {
                expectedVersion: versionOf(row as Record<string, unknown>),
              }) as HookOperation
            )
          },
        },
      })
      const e = await draft([line("5", null)])
      const depth = { code: "command.depth", fate: "not_applied" }
      expect(
        await commandRefusal(
          commands.run(as("c"), textOp(e, "", { expectedVersion: e.version }))
        )
      ).toEqual(depth)
      expect(
        await commandRefusal(
          commands.run(as("c"), updateOp(d, lines("7"), d.version))
        )
      ).toEqual(depth)
      expect(await snapshot()).toEqual(before)
    })
  })

  // Заборона своєї зміни — лише в `posting`: після скасування документ уже
  // чернетка, тож зміна з `undoPosting` нічого не проводить.
  it("ctx.run: undoPosting may update its own document, it stays unposted", async () => {
    const { d, snapshot } = await given()
    const commands = await rt({
      "Document.TaskReport": {
        undoPosting: async ({ ctx, row }) => {
          await ctx.run(
            textOp({ id: ctx.id }, "undone", {
              expectedVersion: versionOf(row as Record<string, unknown>),
            }) as HookOperation
          )
        },
      },
    })
    await commands.run(as("c"), op("unpost", d, d.version))
    expect(await snapshot()).toMatchObject({
      header: { posted: false },
      movements: [],
      totals: "0",
    })
    const { rows } = await env.owner.query(
      "SELECT text FROM public.task_report WHERE id = $1",
      [d.id]
    )
    expect(rows).toEqual([{ text: "undone" }])
  })

  it("ctx.run: an update of the document being posted is refused through a second document too", async () => {
    const { d: second, before, snapshot } = await given()
    const first = await draft([line("1", null)])
    const events: string[] = []
    let firstVersion = 0
    const rec = recordingDatabase(fromPgPool(env.direct))
    const commands = await rt(
      {
        "Document.TaskReport": {
          posting: async ({ ctx, row }) => {
            events.push(ctx.id)
            // Версія, яку залишило ядро `post`: без заборони замок її
            // прийняв би, а не відмовив конфліктом
            if (ctx.id === first.id)
              firstVersion = versionOf(row as Record<string, unknown>)
            const [next, expectedVersion] =
              ctx.id === first.id
                ? [second, second.version]
                : [first, firstVersion]
            await ctx.run(textOp(next, "nested", { expectedVersion }) as never)
          },
        },
      },
      rec.database
    )
    expect(
      await commandRefusal(
        commands.run(as("c"), op("post", first, first.version))
      )
    ).toEqual(IN_PROGRESS)
    expect(events).toEqual([first.id, second.id])
    expect(locksOf(rec.statements, second.id)).toBe(1)
    expect(locksOf(rec.statements, first.id)).toBe(0)
    expect(await snapshot()).toEqual(before)
    expect(await storedVersion(first.id)).toBe(first.version)
  })
})

// Правило 1С: позначка проведеного сама скасовує проведення
// (`docs/architecture/posting.md` «Операції й пакет»). DB, бо рухи, підсумки,
// права й проведеність під замком судить база.
describe("markDeletion of a posted document unposts it itself (#1409)", () => {
  /** Проведений звіт на 5 годин над власним `Region`. */
  async function given() {
    const x = await region()
    const d = await posted([line("5", x)])
    expect(await sumOf("task_hours_totals", x)).toBe("5.00")
    const snapshot = async () => ({
      ...(await stateOf(d.id)),
      totals: await sumOf("task_hours_totals", x),
      version: await storedVersion(d.id),
    })
    const before = await snapshot()
    expect(before).toMatchObject({
      header: { posted: true, deletion_mark: false },
      movements: [{ region_id: x, hours: "5.00" }],
    })
    return { x, d, before, snapshot }
  }
  const GONE = {
    header: { posted: false, deletion_mark: true },
    movements: [],
    totals: "0",
  }

  it("one operation: the movements are gone, the totals lowered, undoPosting ran once; unmarking does not post again", async () => {
    const { d, snapshot } = await given()
    const { calls, modules } = spy()
    const commands = await rt(modules)
    const done = await commands.run(as("c"), markOp(d, d.version))
    const after = await snapshot()
    expect(after).toMatchObject(GONE)
    expect(calls).toEqual({ posting: 0, undoPosting: 1 })
    expect(done.operations).toHaveLength(1)
    const { row, previousVersion, writtenVersion } = done.operations[0]!
    expect(previousVersion).toBe(d.version)
    expect(writtenVersion).toBe(after.version)
    // Обидва стани — в одному рядку відповіді, однієї версії
    expect(row).toMatchObject({
      posted: false,
      deletionMark: true,
      [report().versionName]: writtenVersion,
    })
    expect(done.changes).toMatchObject([
      { id: d.id, version: writtenVersion, operation: "markDeletion" },
    ])
    expect(done.changes).toHaveLength(1)

    await commands.run(as("c"), markOp(d, writtenVersion!, false))
    expect(await snapshot()).toMatchObject({
      ...GONE,
      header: { posted: false, deletion_mark: false },
    })
    expect(calls).toEqual({ posting: 0, undoPosting: 1 })
  })

  it("mark false of a posted document is refused by the kernel and leaves the posting alone", async () => {
    const { d, before, snapshot } = await given()
    const { calls, modules } = spy()
    expect(
      await commandRefusal(
        (await rt(modules)).run(as("c"), markOp(d, d.version, false))
      )
    ).toMatchObject({ code: "command.invalid", reason: "posted" })
    expect(calls.undoPosting).toBe(0)
    expect(await snapshot()).toEqual(before)
  })

  it.each([
    ["markDeletion without unpost", "m", "unpost"],
    ["unpost without markDeletion", "u", "markDeletion"],
  ] as const)(
    "a user with %s is forbidden, nothing changes",
    async (_, user, operation) => {
      const { d, before, snapshot } = await given()
      const { calls, modules } = spy()
      const commands = await rt(modules)
      expect(
        await commandRefusal(commands.run(as(user), markOp(d, d.version)))
      ).toEqual({
        code: "command.forbidden",
        reason: "no-right",
        operation,
        fate: "not_applied",
      })
      expect(calls.undoPosting).toBe(0)
      expect(await snapshot()).toEqual(before)
      // Контроль: наявне право діє — бракує саме другого
      if (user === "m") {
        const e = await draft([line("1", null)])
        await commands.run(as("m"), markOp(e, e.version))
        expect((await stateOf(e.id)).header).toMatchObject({
          deletion_mark: true,
        })
      } else {
        await commands.run(as("u"), op("unpost", d, d.version))
        expect((await stateOf(d.id)).header).toMatchObject({ posted: false })
      }
    }
  )

  it("a rejection in undoPosting leaves the document posted and unmarked", async () => {
    const { d, before, snapshot } = await given()
    const commands = await rt({
      "Document.TaskReport": {
        undoPosting: ({ ctx }) => ctx.reject("period-closed"),
      },
    })
    expect(
      await commandRefusal(commands.run(as("c"), markOp(d, d.version)))
    ).toEqual({
      code: "command.rejected",
      reason: "period-closed",
      operation: "unpost",
      object: REPORT,
      problems: [{ code: "period-closed" }],
      fate: "not_applied",
    })
    expect(await snapshot()).toEqual(before)
  })

  it("an unposted document is marked without undoPosting", async () => {
    const d = await draft([line("1", null)])
    const { calls, modules } = spy()
    const done = await (await rt(modules)).run(as("c"), markOp(d, d.version))
    expect(calls.undoPosting).toBe(0)
    expect(done.operations).toMatchObject([
      { previousVersion: d.version, writtenVersion: await storedVersion(d.id) },
    ])
    expect((await stateOf(d.id)).header).toEqual({
      posted: false,
      deletion_mark: true,
    })
  })

  it("a stale version is a conflict, nothing changes", async () => {
    const { d, before, snapshot } = await given()
    const { calls, modules } = spy()
    expect(
      await commandRefusal(
        (await rt(modules)).run(as("c"), markOp(d, d.version - 1))
      )
    ).toMatchObject({
      code: "command.conflict",
      reason: "version",
      currentVersion: d.version,
    })
    expect(calls.undoPosting).toBe(0)
    expect(await snapshot()).toEqual(before)
  })

  it("ctx.run in an event of another document follows the same rule and the same rights", async () => {
    const { d, before, snapshot } = await given()
    let undone = 0
    const nested = async (outer: Doc) =>
      rt({
        "Document.TaskReport": {
          onWrite: async ({ ctx }) => {
            if (ctx.id === outer.id)
              await ctx.run(markOp(d, d.version) as never)
          },
          undoPosting: () => {
            undone++
          },
        },
      })
    const first = await draft([line("1", null)])
    expect(
      await commandRefusal(
        (await nested(first)).run(as("m"), markOp(first, first.version))
      )
    ).toMatchObject({
      code: "command.forbidden",
      reason: "no-right",
      operation: "unpost",
    })
    expect(await snapshot()).toEqual(before)
    expect(await storedVersion(first.id)).toBe(first.version)

    const done = await (
      await nested(first)
    ).run(as("c"), markOp(first, first.version))
    expect(undone).toBe(1)
    expect(await snapshot()).toMatchObject(GONE)
    expect(done.changes.map((c) => [c.id, c.operation])).toEqual([
      [first.id, "markDeletion"],
      [d.id, "markDeletion"],
    ])
  })

  // Версію майбутнього проведення тут знає лише тест: зі старою версією замок
  // дав би `conflict` і не показав би, звідки береться проведеність.
  it("posted is judged under the lock: a document posted while the mark waits for the row is unposted", async () => {
    const x = await region()
    const d = await draft([line("5", x)])
    const { calls, modules } = spy()
    await whilePosting(d, modules, (version) => markOp(d, version))
    expect(calls.undoPosting).toBe(1)
    expect({
      ...(await stateOf(d.id)),
      totals: await sumOf("task_hours_totals", x),
    }).toMatchObject(GONE)
  })
})

describe("the reopen without post (К3-24)", () => {
  /**
   * Порт, що перед `COMMIT` пакета шле на тому самому з'єднанні контекст і
   * ядро повторного відкриття: так обходиться рання відмова T3, як прямий
   * виклик ядер під `simetra_command`.
   */
  function reopeningBeforeCommit(
    inner: CommandDatabase,
    id: string
  ): CommandDatabase {
    const reopen = report().operations!.unpost!.reopen!
    const context: CommandContext = {
      action: reopen.context,
      object: report().kindLabel,
      root: id,
    }
    return {
      async connect() {
        const client = await inner.connect()
        // Проба рантайму при старті теж кінчається `COMMIT`: чіпаємо лише
        // транзакцію команди
        let command = false
        return {
          async query(text, params) {
            if (text === "BEGIN ISOLATION LEVEL READ COMMITTED") command = true
            if (text === "COMMIT" && command) {
              await client.query(
                `SELECT pg_catalog.set_config('${COMMAND_SETTING}', $1, true)`,
                [JSON.stringify(context)]
              )
              const current = await client.query(
                `SELECT ${report().versionColumn}::text AS v FROM ${report().table.schema}.${report().table.name} WHERE ${report().key} = $1::uuid`,
                [id]
              )
              await client.query(
                `SELECT "${reopen.function.schema}"."${reopen.function.name}"($1::uuid, $2::bigint)`,
                [id, String(current.rows[0]!.v)]
              )
            }
            return client.query(text, params)
          },
          release: (destroy) => client.release(destroy),
        }
      },
    }
  }
  const failed = (statements: RecordedStatement[]) =>
    statements.find((s) => s.failed !== undefined)

  it("an early refusal: [update, unpost] of a posted document never reaches the reopen call", async () => {
    const x = await region()
    const d = await posted([line("1", x)])
    const rec = recordingDatabase(fromPgPool(env.direct))
    const refusal = await commandRefusal(
      (await rt({}, rec.database)).run(as("c"), [
        updateOp(d, [d.lines[0]!], d.version),
        op("unpost", d),
      ])
    )
    expect(refusal).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      reason: "reopen-without-post",
      object: REPORT,
    })
    const reopen = report().operations!.unpost!.reopen!.function.name
    expect(rec.statements.some((s) => s.text.includes(reopen))).toBe(false)
    // Відмова — відкат після замка, без ядра повторного відкриття
    expect(rec.statements.at(-1)!.text).toBe("ROLLBACK")
  })

  it("the deferred FK at COMMIT: a reopen with no post after it is mapped by T3 to reopen-without-post, the transaction rolled back", async () => {
    const x = await region()
    const d = await posted([line("1", x)])
    const rec = recordingDatabase(fromPgPool(env.direct))
    const commands = await rt({}, reopeningBeforeCommit(rec.database, d.id))
    const refusal = await commandRefusal(
      commands.run(as("c"), [
        updateOp(d, [d.lines[0]!], d.version),
        op("post", d),
      ])
    )
    expect(refusal).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      reason: "reopen-without-post",
      object: REPORT,
    })
    // Відмовляє саме `COMMIT`: негайний FK відмовив би на ядрі повторного відкриття
    expect(failed(rec.statements)).toMatchObject({
      text: "COMMIT",
      failed: { code: "23503" },
    })
    expect(await stateOf(d.id)).toMatchObject({
      header: { posted: true },
      movements: [{ region_id: x, hours: "1.00" }],
    })
    // Контроль: без втручання той самий пакет проходить
    await (
      await rt()
    ).run(as("c"), [updateOp(d, [d.lines[0]!], d.version), op("post", d)])
  })
})

describe("ctx.balances decodes with the card projection (Also of 3.3)", () => {
  it("a wrong kind of the register is command.invalid", async () => {
    const x = await region()
    const d = await draft([line("1", x)])
    const refusal = await commandRefusal(
      (
        await rt({
          "Document.TaskReport": {
            posting: async ({ ctx }) => {
              await ctx.balances({
                kind: "InformationRegister",
                name: "TaskHours",
              })
            },
          },
        })
      ).run(as("w"), op("post", d, d.version))
    )
    expect(refusal).toEqual({ fate: "not_applied", code: "command.invalid" })
  })

  it("every column type comes back without loss: boolean, UTC DateTime, pair, big integer, numeric with scale, integer measure", async () => {
    const x = await region()
    const id = randomUUID()
    const at = "2031-02-03T04:05:06.123456Z"
    const seen: BalanceRow[][] = []
    const commands = await rt({
      "Document.Entry": {
        posting: async ({ ctx }) => {
          seen.push(await ctx.balances(LEDGER))
        },
      },
    })
    await commands.run(as("w"), [
      {
        action: "create",
        object: ENTRY,
        id,
        values: { org: env.users.org, date: at, place: x },
      } as Operation,
      { action: "post", object: ENTRY, id } as Operation,
    ])
    expect(seen).toEqual([
      [
        {
          org: env.users.org,
          flag: true,
          at,
          place: { type: "Catalog.Region", id: x },
          big: BIG,
          rate: "1.5000",
          // Міра — сума: `balance` віддає її як `bigint`
          count: 7n,
          money: "1.2300",
        },
      ],
    ])
  })
})
