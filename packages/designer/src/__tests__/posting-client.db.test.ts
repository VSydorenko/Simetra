import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { DataRequest, MetadataRef, Operation } from "simetra/model"
import { buildClientCatalog } from "simetra/compiler"
import { cardReader, createDataRuntime, writerOf } from "simetra/data"
import {
  createDataHandler,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import { sessionOf } from "./support/db"
import {
  heldLogin,
  objectOf,
  runtime,
  type Env,
} from "./tenant-creation.support"
import {
  ENTRY,
  ENTRY_TABLE,
  LEDGER_TABLE,
  heldPostingTarget,
} from "./posting-runtime.support"

/**
 * Клієнтські команди проведення проти справжнього T3, коли відповідь губиться
 * після коміту (спека пакета команди §6): клієнт сам `run` не повторює, а
 * повтор людини не дає другого проведення. DB, бо рухи й підсумки пишуть ядра
 * проведення, а фейк сервера їх не має.
 */

const REPORT: MetadataRef = { kind: "Document", name: "TaskReport" }

/** Запис пускають лише з браузера того самого джерела, не з процесу сервера. */
const BROWSER = {
  origin: "https://app.test",
  expectedOrigin: "https://app.test",
  secFetchSite: "same-origin",
}

const target = heldPostingTarget()
let url = ""
const login = heldLogin(() => url, "posting_client")
let env: Env
let commands: CommandRuntime

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  commands = await runtime(env, fromPgPool(env.direct), { objectModules: {} })
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

/** Клієнт над справжнім обробником; `lose` губить відповідь наступного `run`. */
function client(user: "w" | "c") {
  const session = sessionOf(env.users[user]!)
  const handler = createDataHandler(commands)
  const runs: Extract<DataRequest["request"], { type: "run" }>[] = []
  const port = { lose: false }
  const data = createDataRuntime({
    catalog: buildClientCatalog(env.catalog, env.model),
    subject: session.sub,
    log: () => {},
    transport: async (body) => {
      const response = await handler(session, body, BROWSER)
      if (body.request.type !== "run") return response
      runs.push(body.request)
      if (!port.lose) return response
      port.lose = false
      // Сервер уже закомітив: губиться саме відповідь, а не команда.
      expect(response).toMatchObject({ ok: true })
      throw new Error("the answer is lost")
    },
  })
  return { data, writer: writerOf(data), runs, port }
}

const text = async (sql: string, ...values: unknown[]) =>
  (await env.owner.query<{ v: string }>(sql, values)).rows[0]!.v

const versionOf = async (table: string, id: string) =>
  Number(
    await text(
      `SELECT version::text AS v FROM public.${table} WHERE id = $1`,
      id
    )
  )

const region = async () => {
  const id = randomUUID()
  await env.owner.query(
    "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
    [id, env.users.org]
  )
  return id
}

/** Чернетка звіту з одним рядком на 10 годин над власним `Region`. */
async function draft() {
  const id = randomUUID()
  const place = await region()
  const lines = objectOf(env, REPORT).tabularSections.find(
    (s) => s.name === "lines"
  )!
  await commands.run(sessionOf(env.users.w!), {
    action: "create",
    object: REPORT,
    id,
    values: { org: env.users.org, date: "2031-01-01T00:00:00.000Z" },
    tabularSections: {
      lines: [{ [lines.keyName]: randomUUID(), spent: "10", region: place }],
    },
  } as Operation)
  return {
    id,
    /** Рухи звіту (кількість і години) та підсумок його `Region`. */
    hours: async () => [
      await text(
        "SELECT count(*) || ':' || coalesce(sum(hours), 0) AS v FROM public.task_hours WHERE recorder_id = $1",
        id
      ),
      await text(
        "SELECT coalesce(sum(hours), 0)::text AS v FROM public.task_hours_totals WHERE region_id = $1",
        place
      ),
    ],
  }
}

describe("a lost answer of a posting command of the client", () => {
  it("[post]: unknown, no second run; the repeat is refused posted and writes no second movement", async () => {
    const { data, writer, runs, port } = client("c")
    const { id, hours } = await draft()
    const at = async () => ({
      key: id,
      expectedVersion: await versionOf("task_report", id),
    })
    port.lose = true
    const lost = writer.perform("Document.TaskReport", "post", await at())
    expect(await lost.settled).toMatchObject({
      ok: false,
      error: { fate: "unknown" },
    })
    const once = ["1:10.00", "10.00"]
    expect(await hours()).toEqual(once)
    expect(runs).toHaveLength(1)
    const again = writer.perform("Document.TaskReport", "post", await at())
    expect(await again.settled).toMatchObject({
      ok: false,
      error: { code: "command.invalid", reason: "posted", fate: "not_applied" },
    })
    expect(runs).toHaveLength(2)
    expect(await hours()).toEqual(once)
    data.dispose()
  })

  it("[update, post]: the repeat posts the row again and replaces the movements", async () => {
    const { data, writer, runs, port } = client("c")
    const { id, hours } = await draft()
    const save = async (date: string) =>
      writer.perform(
        "Document.TaskReport",
        "post",
        { key: id, expectedVersion: await versionOf("task_report", id) },
        { values: { date } }
      ).settled
    port.lose = true
    expect(await save("2031-02-02T00:00:00.000Z")).toMatchObject({
      ok: false,
      error: { fate: "unknown" },
    })
    expect(runs.map((run) => run.batch?.map((op) => op.action))).toEqual([
      ["update", "post"],
    ])
    const once = ["1:10.00", "10.00"]
    expect(await hours()).toEqual(once)
    expect(await save("2031-03-03T00:00:00.000Z")).toMatchObject({ ok: true })
    expect(await hours()).toEqual(once)
    data.dispose()
  })

  // Рядка сховище не має, епохи версій ще ніхто не дав: склад вирішує
  // перечитування, а факти об'єкта й колонка переходу — зі справжнього каталогу.
  it("a save of a posted row the client has not read posts it again", async () => {
    const { data, writer, runs } = client("c")
    const { id, hours } = await draft()
    await commands.run(sessionOf(env.users.c!), {
      action: "post",
      object: REPORT,
      id,
      expectedVersion: await versionOf("task_report", id),
    })
    const saved = writer.perform(
      "Document.TaskReport",
      "update",
      { key: id, expectedVersion: await versionOf("task_report", id) },
      { values: { date: "2031-02-02T00:00:00.000Z" } }
    )
    expect(await saved.settled).toMatchObject({ ok: true })
    expect(runs.map((run) => run.batch?.map((op) => op.action))).toEqual([
      ["update", "post"],
    ])
    expect(await hours()).toEqual(["1:10.00", "10.00"])
    data.dispose()
  })

  it("[create, post]: the repeat with the same key is refused exists; there is one document", async () => {
    const { data, writer, runs, port } = client("w")
    const place = await region()
    const key = randomUUID()
    const make = () =>
      writer.perform(
        `${ENTRY.kind}.${ENTRY.name}`,
        "post",
        { new: true, key },
        {
          values: {
            org: env.users.org,
            date: "2031-01-01T00:00:00.000Z",
            place,
          },
        }
      ).settled
    const stored = () =>
      Promise.all([
        text(
          `SELECT count(*) || ':' || bool_and(posted) AS v FROM public.${ENTRY_TABLE} WHERE place_id = $1`,
          place
        ),
        text(
          `SELECT count(*) || ':' || sum(count) AS v FROM public.${LEDGER_TABLE} WHERE place_id = $1`,
          place
        ),
        text(
          `SELECT sum(count)::text AS v FROM public.${LEDGER_TABLE}_totals WHERE place_id = $1`,
          place
        ),
      ])
    port.lose = true
    expect(await make()).toMatchObject({
      ok: false,
      error: { fate: "unknown" },
    })
    const once = ["1:true", "1:7", "7"]
    expect(await stored()).toEqual(once)
    expect(runs).toHaveLength(1)
    expect(await make()).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "exists" },
    })
    expect(await stored()).toEqual(once)
    data.dispose()
  })

  it("[create, post] with lines: the repeat with the same keys is refused exists; each line and movement is there once", async () => {
    const { data, writer, runs, port } = client("w")
    const place = await region()
    const key = randomUUID()
    const { keyName } = objectOf(env, REPORT).tabularSections.find(
      (s) => s.name === "lines"
    )!
    const lines = ["10", "5"].map((spent) => ({
      [keyName]: randomUUID(),
      spent,
      region: place,
    }))
    const make = () =>
      writer.perform(
        "Document.TaskReport",
        "post",
        { new: true, key },
        {
          values: { org: env.users.org, date: "2031-01-01T00:00:00.000Z" },
          tabularSections: { lines },
        }
      ).settled
    // Усе — за власним `Region`: другий документ чи рядок теж потрапив би сюди.
    const stored = () =>
      Promise.all([
        text(
          "SELECT count(*) || ':' || bool_and(posted) AS v FROM public.task_report WHERE id IN (SELECT parent_id FROM public.task_report_lines WHERE region_id = $1)",
          place
        ),
        text(
          "SELECT string_agg(id || '=' || spent, ' ' ORDER BY line_number) AS v FROM public.task_report_lines WHERE region_id = $1",
          place
        ),
        text(
          "SELECT count(*) || ':' || sum(hours) AS v FROM public.task_hours WHERE region_id = $1",
          place
        ),
        text(
          "SELECT sum(hours)::text AS v FROM public.task_hours_totals WHERE region_id = $1",
          place
        ),
      ])
    port.lose = true
    expect(await make()).toMatchObject({
      ok: false,
      error: { fate: "unknown" },
    })
    expect(runs.map((run) => run.batch?.map((op) => op.action))).toEqual([
      ["create", "post"],
    ])
    const once = [
      "1:true",
      `${lines[0]![keyName]}=10.0000 ${lines[1]![keyName]}=5.0000`,
      "2:15.00",
      "15.00",
    ]
    expect(await stored()).toEqual(once)
    expect(await make()).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "exists" },
    })
    expect(runs).toHaveLength(2)
    expect(await stored()).toEqual(once)
    data.dispose()
  })
})

// Картка шле лише `update` (`writer.update`): перепроводить сервер.
describe("a card save of a posted document (#1449)", () => {
  it("open, change, save: one update on the wire, new movements; the next save takes the version of the answer", async () => {
    const { data, writer, runs } = client("c")
    const { id, hours } = await draft()
    await commands.run(sessionOf(env.users.c!), {
      action: "post",
      object: REPORT,
      id,
      expectedVersion: await versionOf("task_report", id),
    })
    const note = () =>
      text(
        "SELECT coalesce(string_agg(split_part(note, ':', 1), ','), '-') AS v FROM public.report_note WHERE recorder_id = $1",
        id
      )
    expect(await note()).toBe("-")

    const card = cardReader(data, { object: "Document.TaskReport", id })
    const release = card.subscribe(() => {})
    const opened = await vi.waitFor(() => {
      const { row } = card.getSnapshot()
      expect(row).toMatchObject({ values: { posted: true, text: null } })
      if (row === undefined || !("version" in row))
        throw new Error("the card shows no row")
      return row
    })
    const first = await writer.update(
      "Document.TaskReport",
      id,
      { text: "one" },
      { expectedVersion: opened.version, baseValues: { text: null } }
    ).settled
    expect(first).toMatchObject({ ok: true })
    expect(await note()).toBe("one")
    if (!first.ok) return
    expect(first.writtenVersions).toEqual([await versionOf("task_report", id)])

    const second = await writer.update(
      "Document.TaskReport",
      id,
      { text: "two" },
      {
        expectedVersion: first.writtenVersions[0]!,
        versionEpoch: first.versionEpoch,
      }
    ).settled
    expect(second).toMatchObject({ ok: true })
    expect(await note()).toBe("two")
    expect(await hours()).toEqual(["1:10.00", "10.00"])
    // Склад дроту: `post` клієнт не додавав
    expect(runs.map((run) => run.batch ?? [run.operation])).toMatchObject([
      [{ action: "update" }],
      [{ action: "update" }],
    ])
    await vi.waitFor(() =>
      expect(card.getSnapshot().row).toMatchObject({
        values: { posted: true, text: "two" },
      })
    )
    release()
    data.dispose()
  })
})
