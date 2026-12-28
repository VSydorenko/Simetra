import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type {
  MetadataRef,
  ObjectModule,
  Operation,
  RunOperationResult,
} from "simetra/model"
import { fromPgPool } from "simetra/server"
import { PROJECT_FILE } from "../../../simetra/test/support"
import { DOCUMENT_DAY_LOCK_SPACE } from "../../../simetra/src/compiler/document-moment-units"
import {
  ENTRY,
  ENTRY_TABLE,
  LEDGER_TABLE,
  heldPostingTarget,
} from "./posting-runtime.support"
import { commandRefusal, sessionOf } from "./support/db"
import {
  heldLogin,
  objectOf,
  runtime,
  type Env,
} from "./tenant-creation.support"

/**
 * Дата документа без часу крізь справжній T3: команда дає день чи не дає дати, а
 * момент ставить тригер бази. DB, бо стик двох сторін — налаштування фази,
 * контекст, замок дня й повтор транзакції — вирішує сервер. Правила самого
 * моменту доводить `document-moment.db.test.ts`. Кожен кейс бере свій день, тож
 * документи різних кейсів не змішуються.
 */

const REPORT: MetadataRef = { kind: "Document", name: "TaskReport" }

const target = heldPostingTarget({
  [PROJECT_FILE]: { timezone: "Europe/Kyiv" },
})
let url = ""
const login = heldLogin(() => url, "document_day")
let env: Env
let region = ""

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  region = randomUUID()
  await env.owner.query(
    "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
    [region, env.users.org]
  )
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
const run = async (
  operations: Operation[],
  modules: Modules = {},
  user = "w"
): Promise<RunOperationResult[]> => {
  const rt = await runtime(env, fromPgPool(env.direct), {
    objectModules: modules,
  })
  const { operations: results } = await rt.run(
    sessionOf(env.users[user]!),
    operations
  )
  return results
}

const create = (
  id: string,
  date?: string | null,
  object: MetadataRef = ENTRY
): Extract<Operation, { action: "create" }> => ({
  action: "create",
  object,
  id,
  values: {
    org: env.users.org,
    ...(object === ENTRY ? { place: region } : {}),
    ...(date === undefined ? {} : { date }),
  },
})
const update = (
  id: string,
  expectedVersion: number,
  values: Record<string, unknown>,
  object: MetadataRef = ENTRY
): Extract<Operation, { action: "update" }> => ({
  action: "update",
  object,
  id,
  expectedVersion,
  values,
})

/** Момент відповіді й момент у базі — один; UTC до мікросекунди. */
const dateOf = async (result: RunOperationResult) => {
  const { rows } = await env.owner.query<{ at: string }>(
    `SELECT to_char(date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM public.${ENTRY_TABLE} WHERE id = $1`,
    [result.row![objectOf(env, ENTRY).keyName]]
  )
  const answered = (result.row as { date: string }).date
  expect(new Date(answered).getTime()).toBe(new Date(rows[0]!.at).getTime())
  return rows[0]!.at
}

const at = (day: string, time: string) => `${day}T${time}.000000Z`

describe("the date of a document through the command runtime", () => {
  it.each([
    ["without a date", undefined],
    ["with a day", "2025-03-05"],
  ])(
    "[create, post] %s: the movements have the moment of the document",
    async (_, date) => {
      const id = randomUUID()
      const before = Date.now()
      const [created, posted] = await run([
        create(id, date),
        { action: "post", object: ENTRY, id },
      ])
      const moment = await dateOf(posted!)
      expect(await dateOf(created!)).toBe(moment)
      if (date === undefined) {
        // Година баз і тестів — одна машина, але годинники мають допуск
        expect(new Date(moment).getTime()).toBeGreaterThan(before - 60_000)
        expect(new Date(moment).getTime()).toBeLessThan(Date.now() + 60_000)
      } else {
        // 12:00 за Києвом узимку
        expect(moment).toBe(at(date, "10:00:00"))
      }
      const { rows } = await env.owner.query(
        `SELECT l.period = d.date AS same FROM public.${LEDGER_TABLE} l JOIN public.${ENTRY_TABLE} d ON d.id = l.recorder_id WHERE d.id = $1`,
        [id]
      )
      expect(rows).toEqual([{ same: true }])
    }
  )

  it("two documents of one batch without a date get different moments, and the day of the first does not reach the next", async () => {
    const [a, b] = await run([create(randomUUID()), create(randomUUID())])
    expect((await dateOf(a!)) < (await dateOf(b!))).toBe(true)

    const [day, now] = await run([
      create(randomUUID(), "2025-03-06"),
      create(randomUUID()),
    ])
    expect(await dateOf(day!)).toBe(at("2025-03-06", "10:00:00"))
    expect(new Date(await dateOf(now!)).getTime()).toBeGreaterThan(
      Date.now() - 60_000
    )
  })

  it("an update with a day takes a new time; null is refused and the date stays; no date keeps it", async () => {
    const id = randomUUID()
    await run([create(randomUUID(), "2025-03-08T12:30:00Z")])
    const [created] = await run([create(id, "2025-03-07T08:15:00Z")])
    const [moved] = await run([
      update(id, created!.writtenVersion!, { date: "2025-03-08" }),
    ])
    expect(await dateOf(moved!)).toBe(at("2025-03-08", "12:31:00"))
    const version = moved!.writtenVersion!
    expect(
      await commandRefusal(run([update(id, version, { date: null })]))
    ).toMatchObject({
      code: "command.invalid",
      path: "date",
      pathKind: "attribute",
    })
    const [kept] = await run([update(id, version, { place: null })])
    expect(await dateOf(kept!)).toBe(at("2025-03-08", "12:31:00"))
  })

  it("an update with a day is judged by the moment it stood over: a stale one is a conflict, the stored one gives a new moment", async () => {
    const DAY = "2025-03-14"
    const id = randomUUID()
    const [stored] = await run([create(id, `${DAY}T08:15:00.123456Z`)])
    const version = stored!.writtenVersion!
    const over = (date: string): Operation => ({
      ...update(id, version, { date: DAY }),
      expectedValues: { date },
    })
    // Різниця в одну мікросекунду: базу звіряє сервер, а не її день
    expect(
      await commandRefusal(run([over(`${DAY}T08:15:00.123457Z`)]))
    ).toMatchObject({ code: "command.conflict", reason: "fields" })
    const [moved] = await run([over(await dateOf(stored!))])
    // Єдиний документ дня: 12:00 за Києвом узимку
    expect(await dateOf(moved!)).toBe(at(DAY, "10:00:00"))
  })

  it("a hook reads the date the caller gave and may set a day; `onWrite` sees the moment", async () => {
    const seen: unknown[] = []
    const modules: Modules = {
      "Document.Entry": {
        beforeWrite({ draft }) {
          const values = draft.values as { date?: string }
          seen.push(values.date)
          return {
            ...draft,
            values: { ...values, date: "2025-03-09" } as object,
          }
        },
        onWrite({ row }) {
          seen.push(new Date((row as { date: string }).date).toISOString())
        },
      },
    }
    const [first] = await run([create(randomUUID())], modules)
    const [second] = await run([create(randomUUID(), "2025-03-01")], modules)
    expect(await dateOf(first!)).toBe(at("2025-03-09", "10:00:00"))
    expect(await dateOf(second!)).toBe(at("2025-03-09", "10:01:00"))
    expect(seen).toEqual([
      undefined,
      "2025-03-09T10:00:00.000Z",
      "2025-03-01",
      "2025-03-09T10:01:00.000Z",
    ])
  })

  it("without the right to create or to update, the refusal does not wait for the lock of the day", async () => {
    const DAY = "2025-03-10"
    const id = randomUUID()
    const [stored] = await run([create(id, "2025-03-11T08:00:00Z", REPORT)])
    let locked!: () => void
    let release!: () => void
    const held = new Promise<void>((resolve) => (locked = resolve))
    const gate = new Promise<void>((resolve) => (release = resolve))
    const holder = run([create(randomUUID(), DAY, REPORT)], {
      "Document.TaskReport": {
        async onWrite() {
          locked()
          await gate
        },
      },
    })
    try {
      await Promise.race([held, holder])
      // Стан кейсу: замок дня справді тримають
      const { rows } = await env.owner.query(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = $1 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        [DOCUMENT_DAY_LOCK_SPACE]
      )
      expect(rows).toEqual([{ n: 1 }])
      // `m` читає звіт, але не створює й не змінює: чекання дало б
      // `command.busy`
      for (const refused of [
        create(randomUUID(), DAY, REPORT),
        update(id, stored!.writtenVersion!, { date: DAY }, REPORT),
      ])
        expect(await commandRefusal(run([refused], {}, "m"))).toEqual({
          code: "command.forbidden",
          reason: "no-right",
          operation: refused.action,
          fate: "not_applied",
        })
    } finally {
      release()
      await holder
    }
  })

  it("two batches with the days in swapped order: the one Postgres stops runs again and keeps its days", async () => {
    const [ONE, TWO] = ["2025-03-12", "2025-03-13"]
    const batches = [
      [ONE, TWO],
      [TWO, ONE],
    ].map((days) => days.map((day) => create(randomUUID(), day)))
    const firsts = new Set(batches.map(([op]) => op!.id))
    let arrived = 0
    let writes = 0
    let open!: () => void
    const both = new Promise<void>((resolve) => (open = resolve))
    // Кожен пакет тримає свій перший день, перш ніж попросить чужий
    const modules: Modules = {
      "Document.Entry": {
        async onWrite({ ctx }) {
          writes += 1
          if (!firsts.has(ctx.id)) return
          arrived += 1
          if (arrived === 2) open()
          await both
        },
      },
    }
    const results = (
      await Promise.all(batches.map((batch) => run(batch, modules)))
    ).flat()
    // Стан кейсу: один пакет справді йшов удруге
    expect(arrived).toBe(3)
    expect(writes).toBe(5)
    const dates = await Promise.all(results.map(dateOf))
    expect(dates.sort()).toEqual([
      at(ONE, "10:00:00"),
      at(ONE, "10:01:00"),
      at(TWO, "10:00:00"),
      at(TWO, "10:01:00"),
    ])
  })
})
