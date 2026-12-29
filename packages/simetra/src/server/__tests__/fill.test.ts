import {
  FILLING_WITHOUT_MODULES,
  FILL_CHANGED_MAX,
  RESPONSE_BUDGET_BYTES,
  TABULAR_LINES_MAX,
  type FillingContext,
  type ObjectModule,
  type RuntimeCatalog,
} from "simetra/model"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDataHandler } from "../data-handler"
import type { FillInput } from "../fill"
import {
  RUNTIME_METHODS,
  type CommandRuntimeOptions,
  type RuntimeMethod,
} from "../runtime"
import { fullSink, recordsOf } from "./diagnostics-support"
import { failureOf, type Answer } from "./fake-database"
import {
  LINES,
  ROW,
  fillCatalog,
  goods,
  order,
  plain,
  root,
  storedAnswer,
} from "./fill-fixtures"
import { COMPANY, ID, OTHER, commandObject } from "./fixtures"
import {
  CURRENT_USER,
  HARNESS_NOW,
  READ_BEGIN,
  ROLE,
  ROLLBACK,
  USER,
  commandClaims,
  session,
  setup,
} from "./harness"

/**
 * `fill`: порядок кроків, чернетка хука й суд його відповіді. Право й відкат на
 * справжній базі — `fill.db.test.ts`.
 */

type Filling = NonNullable<ObjectModule<object>["filling"]>
type Args = Omit<Parameters<Filling>[0], "ctx" | "draft"> & {
  ctx: FillingContext
  draft: {
    values: Record<string, unknown>
    tabularSections: Record<string, Record<string, unknown>[]>
  }
}

const ORDER = { kind: "Document", name: "Order" } as const
const GOODS = { kind: "Catalog", name: "Goods" } as const
const PLAIN = { kind: "Catalog", name: "Plain" } as const
const BRANCH = { kind: "Catalog", name: "Branch" } as const
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

const HTTP = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}

const NEW = { new: true, scope: COMPANY } as const
const newOrder: FillInput = {
  object: ORDER,
  target: NEW,
  cause: { type: "new" },
}
const change = (
  ...changed: { attribute: string; previous?: unknown }[]
): FillInput["cause"] => ({ type: "change", changed })
const changedOrder: FillInput = {
  object: ORDER,
  target: { id: ID },
  cause: change({ attribute: "date" }),
}

async function start(
  filling: (args: Args) => unknown = () => ({}),
  options: Partial<CommandRuntimeOptions> = {},
  override: (text: string) => Answer | undefined = () => undefined
) {
  const hook = vi.fn(filling)
  const module = { filling: hook as unknown as Filling }
  const log = fullSink()
  const made = await setup((text) => override(text) ?? storedAnswer(text), {
    catalog: fillCatalog,
    objectModules: {
      "Document.Order": module,
      "Catalog.Goods": module,
      "Catalog.Branch": module,
    },
    diagnostics: log,
    ...options,
  })
  log.mockClear()
  return { ...made, hook, log }
}

const admit = (
  table: string,
  ...params: [string, string | null, string | null]
) => ({
  text: `SELECT "public"."${table}_admit"($1::text, $2::uuid, $3::uuid)`,
  params,
})

const noRight = {
  code: "42501",
  message: "command.forbidden",
  detail: "no-right",
}

/** Текст дефекту хука в журналі виклику. */
const hookDefect = (log: ReturnType<typeof fullSink>) =>
  recordsOf(log)
    .filter(({ event }) => event.name === "runtime.hook-error")
    .map(({ cause }) => cause?.message ?? "")

// Бюджет знижує межу оператора, щойно мине мілісекунда: зі справжнім годинником
// перелік операторів залежав би від швидкості машини.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] })
  return () => {
    vi.useRealTimers()
  }
})

describe("fill: the order of the steps", () => {
  it("a source is admitted right after the target", async () => {
    const { db, runtime, hook } = await start()
    await runtime.fill(session, {
      ...newOrder,
      source: { object: PLAIN, id: OTHER },
    })
    expect(db.calls.slice(4)).toEqual([
      admit("order", "create", null, COMPANY),
      admit("plain", "read", OTHER, null),
      CURRENT_USER,
      ROLLBACK,
      { release: false },
    ])
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it("admits the target before the user, the row and the hook, then rolls back", async () => {
    const seen: number[] = []
    const { db, runtime } = await start(() => {
      seen.push(db.calls.length)
      return {}
    })
    await runtime.fill(session, changedOrder)
    const { calls } = db
    expect(calls.slice(0, 6)).toEqual([
      { connect: true },
      READ_BEGIN,
      commandClaims("5000", "5000", "6000"),
      ROLE,
      admit("order", "update", ID, null),
      CURRENT_USER,
    ])
    expect(calls[6]).toMatchObject({
      text: expect.stringContaining('"public"."order" t') as string,
    })
    expect(calls.slice(7)).toEqual([ROLLBACK, { release: false }])
    expect(seen).toEqual([7])
  })

  it.each<[string, FillInput, string, string]>([
    ["a new row", newOrder, "order", "create"],
    ["a stored row", changedOrder, "order", "update"],
    [
      "a source",
      { ...newOrder, source: { object: PLAIN, id: OTHER } },
      "plain",
      "create",
    ],
    [
      "an object without the event",
      { object: PLAIN, target: { new: true }, cause: { type: "new" } },
      "plain",
      "create",
    ],
    [
      "a folder",
      {
        object: GOODS,
        target: { id: ID },
        cause: change({ attribute: "code" }),
      },
      "goods",
      "update",
    ],
  ])(
    "without the right for %s nothing runs after the admission",
    async (_, input, table, operation) => {
      const { db, runtime, hook } = await start(undefined, {}, (text) =>
        text.includes(`"${table}_admit"`) ? { error: noRight } : undefined
      )
      expect(await failureOf(runtime.fill(session, input))).toEqual({
        code: "command.forbidden",
        reason: "no-right",
        ...(input.source === undefined ? { operation } : {}),
      })
      expect(hook).not.toHaveBeenCalled()
      expect(db.calls.slice(-3)).toEqual([
        expect.objectContaining({
          text: expect.stringContaining(`"${table}_admit"`) as string,
        }),
        ROLLBACK,
        { release: false },
      ])
    }
  )

  it("sends the scope of the target to the admission", async () => {
    const { db, runtime } = await start()
    await runtime.fill(session, newOrder)
    expect(db.calls[4]).toEqual(admit("order", "create", null, COMPANY))
  })

  it("a user the database does not know is unauthenticated before the hook", async () => {
    const { runtime, hook } = await start(undefined, {}, (text) =>
      text.includes("current_user_id")
        ? { rows: [{ user_id: null }] }
        : undefined
    )
    expect(await failureOf(runtime.fill(session, newOrder))).toEqual({
      code: "command.unauthenticated",
    })
    expect(hook).not.toHaveBeenCalled()
  })

  it("a guest is refused before the database", async () => {
    const { db, runtime } = await start()
    expect(
      await failureOf(
        runtime.fill({ ...session, is_anonymous: true } as never, newOrder)
      )
    ).toEqual({ code: "command.forbidden" })
    expect(db.calls).toEqual([])
  })

  it("a catalog without the admission function refuses, not skips", async () => {
    const { db, runtime, hook, log } = await start(undefined, {
      catalog: {
        ...fillCatalog,
        objects: fillCatalog.objects.map((object) => ({
          ...object,
          admit: undefined,
        })),
      } as RuntimeCatalog,
    })
    expect(await failureOf(runtime.fill(session, newOrder))).toEqual({
      code: "command.internal",
    })
    expect(db.calls).toEqual([])
    expect(hook).not.toHaveBeenCalled()
    expect(recordsOf(log)[0]!.cause?.message).toContain("runtime.admit-missing")
  })

  it("a host without modules refuses with the reason", async () => {
    const { db, runtime } = await start(undefined, { objectModules: "none" })
    expect(await failureOf(runtime.fill(session, newOrder))).toEqual({
      code: "command.invalid",
      reason: FILLING_WITHOUT_MODULES,
      object: ORDER,
    })
    expect(db.calls).toEqual([])
    // Об'єкт без події модулів не потребує.
    expect(
      await runtime.fill(session, {
        object: PLAIN,
        target: { new: true },
        cause: { type: "new" },
      })
    ).toEqual({ values: { code: "new" } })
  })

  it("five calls of one user at once: the fifth is busy by default", async () => {
    let open: () => void = () => {}
    const gate = new Promise<void>((resolve) => (open = resolve))
    const { runtime } = await start(async () => {
      await gate
      return {}
    })
    const four = Array.from({ length: 4 }, () =>
      runtime.fill(session, newOrder)
    )
    expect(await failureOf(runtime.fill(session, newOrder))).toEqual({
      code: "command.busy",
    })
    open()
    await Promise.all(four)
    expect(await runtime.fill(session, newOrder)).toBeDefined()
  })
})

describe("fill: a runtime call of a hook cut at its deadline", () => {
  const methods = Object.keys(RUNTIME_METHODS) as RuntimeMethod[]
  const create = {
    action: "create",
    object: PLAIN,
    id: ID,
    values: { code: "A" },
  } as const

  it("is command.nested on every method, and nothing reaches the port", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
    const late: Record<string, unknown> = {}
    let done = false
    const files = commandObject({
      name: "File",
      table: "file",
      storage: { maxBytes: 1000, mediaTypes: ["text/plain"] },
      scopeKindId: undefined,
      scopeColumn: undefined,
      attributes: [
        {
          ...plain.attributes[0]!,
          ...{ name: "fileName", column: "file_name", defaultValue: undefined },
        },
      ],
    })
    const file = {
      ...{
        object: { kind: "Catalog" as const, name: "File" },
        id: ID,
        name: "a.txt",
      },
      ...{ size: 5, contentType: "text/plain" },
    }
    const filling = async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 8_000))
      for (const method of methods) {
        const act = runtime[method] as (...a: unknown[]) => Promise<unknown>
        const args =
          method === "run"
            ? [session, create]
            : method === "fill"
              ? [session, newOrder]
              : method === "attachFile"
                ? [session, file]
                : [session, HTTP, HTTP]
        late[method] = await act(...args).then(
          () => "worked",
          (error: { error?: { code: string } }) => error.error?.code
        )
      }
      done = true
      return {}
    }
    const { db, runtime, hook } = await start(
      filling,
      {
        catalog: {
          ...fillCatalog,
          objects: [...fillCatalog.objects, files],
        },
      },
      // Стан сховища, який рантайм звіряє на старті.
      (text) =>
        text.includes("storage_instance_id")
          ? { rows: [{ id: `${ROW}:1:2:3` }] }
          : undefined
    )
    const refused = failureOf(runtime.fill(session, newOrder))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await refused).toEqual({ code: "command.timeout" })
    const sent = db.calls.length
    await vi.advanceTimersByTimeAsync(5_000)
    // Виклик, що пройшов би, чекає на порт: дати йому дійти кінця.
    for (let i = 0; i < 500 && !done; i++)
      await new Promise((resolve) => setImmediate(resolve))
    expect(db.calls).toHaveLength(sent)
    expect(done).toBe(true)
    expect(late).toEqual(
      Object.fromEntries(methods.map((method) => [method, "command.nested"]))
    )
    // Хост поза контекстом хука кличе рантайм як завжди.
    await runtime.run(session, create)
    hook.mockImplementation(() => ({ values: { price: null } }))
    expect(await runtime.fill(session, changedOrder)).toEqual({
      values: { price: null },
    })
    // Опора: той самий вхід `attachFile` дійсний і йде до бази.
    db.calls.splice(0)
    await runtime.attachFile(session, file).catch(() => undefined)
    expect(db.calls[0]).toEqual({ connect: true })
  })
})

describe("fill: the input before the database", () => {
  const HEX = "abcdefab-cdef-4abc-8def-abcdefabcdef"
  it.each<[string, unknown, object]>([
    [
      "a scoped object without the scope",
      { ...newOrder, target: { new: true } },
      { path: "target.scope" },
    ],
    [
      "an object without a scope with one",
      { object: PLAIN, target: NEW, cause: { type: "new" } },
      { path: "target.scope", object: PLAIN },
    ],
    [
      "a scope root with a scope",
      { object: BRANCH, target: NEW, cause: { type: "new" } },
      { path: "target.scope", object: BRANCH },
    ],
    [
      "another scope in the values",
      { ...newOrder, values: { company: OTHER } },
      { path: "company", pathKind: "attribute" },
    ],
    [
      "the cause new for a stored row",
      { ...newOrder, target: { id: ID } },
      { path: "cause" },
    ],
    [
      "tabular sections of a new scope root",
      {
        object: BRANCH,
        target: { new: true },
        cause: { type: "new" },
        tabularSections: { lines: [] },
      },
      { path: "tabularSections", object: BRANCH },
    ],
    [
      "a value of another type",
      { ...newOrder, values: { price: "dear" } },
      { path: "price", pathKind: "attribute" },
    ],
    [
      "a value over maxBytes",
      { ...newOrder, values: { note: "x".repeat(30) } },
      { path: "note", pathKind: "attribute", reason: "too-large" },
    ],
    [
      "an attribute the operation does not write",
      { ...changedOrder, values: { company: COMPANY } },
      { path: "company", pathKind: "attribute" },
    ],
    [
      "a row without its key",
      { ...newOrder, tabularSections: { lines: [{ qty: 1 }] } },
      { path: "lines.0.ref", pathKind: "attribute" },
    ],
    [
      "a row key given twice, in any case of its letters",
      {
        ...newOrder,
        tabularSections: { lines: [{ ref: HEX }, { ref: HEX.toUpperCase() }] },
      },
      { path: "lines.1.ref", pathKind: "attribute" },
    ],
    [
      "an unknown changed attribute",
      { ...changedOrder, cause: change({ attribute: "ghost" }) },
      { path: "cause.changed.0.attribute" },
    ],
    [
      "an unknown changed section",
      {
        ...changedOrder,
        cause: change({
          section: "ghost",
          rowId: ROW,
          attribute: "qty",
        } as never),
      },
      { path: "cause.changed.0.section" },
    ],
    [
      "a previous of another type",
      {
        ...changedOrder,
        cause: change(
          { attribute: "price", previous: "1" },
          { attribute: "date", previous: "yesterday" }
        ),
      },
      { path: "cause.changed.1.previous" },
    ],
    [
      "too many changed places",
      {
        ...changedOrder,
        cause: change(
          ...Array.from({ length: FILL_CHANGED_MAX + 1 }, () => ({
            attribute: "date",
          }))
        ),
      },
      { path: "cause.changed", reason: "payload-too-large" },
    ],
    [
      "an unknown source",
      {
        ...newOrder,
        source: { object: { kind: "Catalog", name: "Ghost" }, id: ID },
      },
      { path: "source" },
    ],
    [
      "a source the object does not declare",
      { ...newOrder, source: { object: GOODS, id: ID } },
      { path: "source" },
    ],
    [
      "a source of a change",
      { ...changedOrder, source: { object: PLAIN, id: OTHER } },
      { path: "source" },
    ],
    ["an unknown key", { ...newOrder, numberPrefix: "A" }, {}],
  ])("refuses %s", async (_, input, error) => {
    const { db, runtime, hook } = await start()
    const refused = await failureOf(runtime.fill(session, input as FillInput))
    expect(refused).toEqual({
      code: "command.invalid",
      ...("path" in error ? { pathKind: "structural", object: ORDER } : {}),
      ...error,
    })
    expect(db.calls).toEqual([])
    expect(hook).not.toHaveBeenCalled()
  })

  it("more rows than TABULAR_LINES_MAX", async () => {
    const { db, runtime } = await start()
    expect(
      await failureOf(
        runtime.fill(session, {
          ...newOrder,
          tabularSections: {
            lines: Array.from({ length: TABULAR_LINES_MAX + 1 }, () => ({})),
          },
        })
      )
    ).toEqual({
      code: "command.invalid",
      reason: "tabular-too-large",
      path: "lines",
      pathKind: "attribute",
      object: ORDER,
    })
    expect(db.calls).toEqual([])
  })
})

describe("fill: the draft of the hook", () => {
  const draftOf = async (input: FillInput) => {
    const { runtime, hook } = await start()
    await runtime.fill(session, input)
    expect(hook).toHaveBeenCalledTimes(1)
    return hook.mock.calls[0]![0]
  }

  it("new: the defaults under the values of the caller, the scope from the target", async () => {
    const { draft, cause } = await draftOf({
      ...newOrder,
      values: { price: "7.5", total: "12" },
      tabularSections: { lines: [{ ref: ROW, qty: 1 }] },
    })
    expect(cause).toEqual({ type: "new" })
    expect(draft).toEqual({
      values: { company: COMPANY, price: "7.5", total: 12n, status: "Open" },
      tabularSections: { lines: [{ ref: ROW, qty: 1 }] },
    })
  })

  it("new: an erased value stays erased, also where the write demands one", async () => {
    const { draft } = await draftOf({
      ...newOrder,
      values: { price: null, status: null, date: null, subject: null },
    })
    expect(draft.values).toEqual({
      company: COMPANY,
      price: null,
      status: null,
      date: null,
      subject: null,
    })
    expect(draft.tabularSections).toEqual({ lines: [] })
  })

  it("change of a new row: the working values alone, no defaults", async () => {
    const { draft } = await draftOf({
      ...newOrder,
      cause: change({ attribute: "date" }),
      values: { date: "2026-05-02" },
    })
    expect(draft.values).toEqual({ company: COMPANY, date: "2026-05-02" })
  })

  it("change of a stored row: the working values over the row, in one form", async () => {
    const { draft } = await draftOf({
      ...changedOrder,
      values: { date: "2026-05-02T10:00:00+03:00", total: "5", note: null },
      tabularSections: { lines: [{ ref: ROW, qty: 3 }, { ref: COMPANY }] },
    })
    expect(draft).toEqual({
      values: {
        company: COMPANY,
        date: "2026-05-02T07:00:00.000000Z",
        price: "10.00",
        total: 5n,
        status: "Closed",
        subject: { type: "Catalog.Region", id: OTHER },
        note: null,
        posted: true,
        secret: "s",
      },
      // Клітинку, якої форма не прислала, дає рядок бази; прибраний — не повертається.
      tabularSections: {
        lines: [{ ref: ROW, qty: 3, cost: "5.00" }, { ref: COMPANY }],
      },
    })
  })

  it("a stored section the caller did not send comes with the rows a write takes", async () => {
    const { draft } = await draftOf(changedOrder)
    expect(draft.tabularSections).toEqual({
      lines: [
        { ref: ROW, qty: 2, cost: "5.00" },
        { ref: OTHER, qty: 7, cost: null },
      ],
    })
    expect(draft.values.date).toBe("2026-05-01T12:00:00.000000Z")
    expect(draft.values.total).toBe(9007199254740993n)
  })

  it.each<[string, { attribute: string; previous?: unknown }, unknown]>([
    ["a day", { attribute: "date", previous: "2026-05-01" }, "2026-05-01"],
    [
      "a moment",
      { attribute: "date", previous: "2026-05-01T03:00:00+03:00" },
      "2026-05-01T00:00:00.000000Z",
    ],
    [
      "a pair",
      { attribute: "subject", previous: { type: "Catalog.Region", id: ID } },
      { type: "Catalog.Region", id: ID },
    ],
    ["an enumeration", { attribute: "status", previous: "Closed" }, "Closed"],
    ["an integer", { attribute: "total", previous: "12" }, 12n],
    ["empty", { attribute: "price", previous: null }, null],
    [
      "a text over maxBytes, which nobody writes",
      { attribute: "note", previous: "x".repeat(30) },
      "x".repeat(30),
    ],
  ])("previous: %s", async (_, changed, previous) => {
    const { cause } = await draftOf({ ...changedOrder, cause: change(changed) })
    expect(cause).toEqual({
      type: "change",
      changed: [{ attribute: changed.attribute, previous }],
    })
  })

  it("the date and a cell changed together: the order stays, no previous is no key", async () => {
    const changed = [
      { attribute: "date", previous: "2026-05-01" },
      { section: "lines", rowId: ROW, attribute: "cost", previous: "5.00" },
      { section: "lines", rowId: OTHER, attribute: "qty" },
    ]
    const { cause } = await draftOf({
      ...changedOrder,
      cause: { type: "change", changed },
    })
    expect(cause).toStrictEqual({ type: "change", changed })
  })

  it("the context only reads: the six keys of filling, the user of the database", async () => {
    let at = ""
    const { runtime, hook } = await start(({ ctx, draft }) => {
      at = ctx.at(draft.values.date as string | undefined)
      return {}
    })
    await runtime.fill({ ...session, act: { sub: "agent" } } as never, {
      ...newOrder,
      source: { object: PLAIN, id: OTHER },
    })
    const { ctx, source } = hook.mock.calls[0]![0]
    expect(Object.keys(ctx).sort()).toEqual([
      "act",
      "at",
      "diagnose",
      "object",
      "read",
      "user",
    ])
    expect(ctx).toMatchObject({
      object: ORDER,
      user: USER,
      act: { sub: "agent" },
    })
    expect(source).toEqual({ object: PLAIN, id: OTHER })
    expect(at).toBe(HARNESS_NOW)
  })
})

describe("fill: the answer", () => {
  it("new: the defaults the caller has not, under what the hook returned", async () => {
    const { runtime } = await start(() => ({
      values: { price: "3.10", note: null, date: "2026-05-02" },
    }))
    expect(
      await runtime.fill(session, { ...newOrder, values: { status: "Closed" } })
    ).toEqual({ values: { price: "3.10", note: null, date: "2026-05-02" } })
  })

  it("new: a default the hook leaves goes out, a value of the caller does not", async () => {
    const { runtime } = await start()
    expect(
      await runtime.fill(session, { ...newOrder, values: { price: null } })
    ).toEqual({ values: { status: "Open" } })
  })

  it("a default the hook changed in its draft, not in its result, goes out as it was", async () => {
    const tags = {
      ...order.attributes.find((a) => a.name === "note")!,
      ...{ name: "tags", column: "tags_col", type: "String" as const },
      ...{ array: true as const, maxLength: 3, maxBytes: undefined },
      defaultValue: { empty: "array" as const },
    }
    const { runtime } = await start(
      ({ draft }) => {
        ;(draft.values.tags as unknown[]).push("longer than three", 42)
        return {}
      },
      {
        catalog: {
          ...fillCatalog,
          objects: fillCatalog.objects.map((object) =>
            object.id === order.id
              ? { ...object, attributes: [...object.attributes, tags] }
              : object
          ),
        },
      }
    )
    const { values } = await runtime.fill(session, newOrder)
    expect(values!.tags).toEqual([])
  })

  it("change: only what the hook returned", async () => {
    const { runtime } = await start(() => ({ values: { price: null } }))
    expect(await runtime.fill(session, changedOrder)).toEqual({
      values: { price: null },
    })
    const quiet = await start()
    expect(await quiet.runtime.fill(session, changedOrder)).toEqual({})
  })

  it("an object without the event: the defaults of a new row, nothing for a change", async () => {
    const { db, runtime } = await start()
    expect(
      await runtime.fill(session, {
        object: PLAIN,
        target: { new: true },
        cause: { type: "new" },
      })
    ).toEqual({ values: { code: "new" } })
    db.calls.splice(0)
    expect(
      await runtime.fill(session, {
        object: PLAIN,
        target: { id: ID },
        cause: change({ attribute: "code" }),
      })
    ).toEqual({})
    // Хука немає — рядка бази не читають.
    expect(db.calls.slice(4)).toEqual([
      admit("plain", "update", ID, null),
      CURRENT_USER,
      ROLLBACK,
      { release: false },
    ])
  })

  it.each<[string, FillInput]>([
    [
      "a new one",
      {
        object: GOODS,
        target: { new: true },
        cause: { type: "new" },
        values: { isFolder: true },
      },
    ],
    [
      "a stored one",
      {
        object: GOODS,
        target: { id: ID },
        cause: change({ attribute: "code" }),
      },
    ],
  ])("a folder, %s: no hook, an empty answer", async (_, input) => {
    const { runtime, hook } = await start(() => ({ values: { code: "X" } }))
    expect(await runtime.fill(session, input)).toEqual({})
    expect(hook).not.toHaveBeenCalled()
  })

  it("rows: a whole array, a new row gets its key from the server", async () => {
    const { runtime } = await start(({ draft }) => ({
      tabularSections: {
        lines: [
          ...draft.tabularSections.lines!.map((l) => ({ ...l, cost: "9.00" })),
          { qty: 1 },
          { ref: null, qty: 2 },
        ],
      },
    }))
    const { tabularSections } = await runtime.fill(session, changedOrder)
    const lines = tabularSections!.lines!
    expect(lines).toEqual([
      { ref: ROW, qty: 2, cost: "9.00" },
      { ref: OTHER, qty: 7, cost: "9.00" },
      { ref: expect.stringMatching(UUID) as string, qty: 1 },
      { ref: expect.stringMatching(UUID) as string, qty: 2 },
    ])
    expect(new Set(lines.map((l) => l.ref)).size).toBe(4)
  })

  it("undefined for a part of the result or the key of a new row is no defect", async () => {
    const { runtime } = await start(() => ({
      values: undefined,
      tabularSections: { lines: [{ ref: undefined, qty: 1 }] },
    }))
    const { values, tabularSections } = await runtime.fill(
      session,
      changedOrder
    )
    expect(values).toBeUndefined()
    expect(tabularSections!.lines).toHaveLength(1)
  })

  it("rows: an empty array removes every row", async () => {
    const { runtime } = await start(() => ({ tabularSections: { lines: [] } }))
    expect(await runtime.fill(session, changedOrder)).toEqual({
      tabularSections: { lines: [] },
    })
  })

  describe("a new scope root", () => {
    const causes: [string, FillInput["cause"]][] = [
      ["new", { type: "new" }],
      ["change", change({ attribute: "code" })],
    ]
    it.each(causes)("%s: an empty array changes nothing", async (_, cause) => {
      const { runtime } = await start(({ draft }) => ({
        tabularSections: draft.tabularSections,
      }))
      expect(
        await runtime.fill(session, {
          object: BRANCH,
          target: { new: true },
          cause,
        })
      ).toEqual({})
    })
    it.each(causes)("%s: a row is a defect of the hook", async (_, cause) => {
      const { runtime, log } = await start(() => ({
        tabularSections: { lines: [{ qty: 1 }] },
      }))
      expect(
        await failureOf(
          runtime.fill(session, {
            object: BRANCH,
            target: { new: true },
            cause,
          })
        )
      ).toEqual({ code: "command.internal" })
      expect(hookDefect(log)).toEqual([
        expect.stringContaining("rows of lines for a new scope root"),
      ])
    })
    it("a stored root takes rows", async () => {
      const { runtime } = await start(() => ({
        tabularSections: { lines: [{ qty: 1 }] },
      }))
      const { tabularSections } = await runtime.fill(session, {
        object: BRANCH,
        target: { id: ID },
        cause: causes[1]![1],
      })
      expect(tabularSections!.lines).toHaveLength(1)
    })
  })

  const cases: [string, FillInput, unknown, string][] = [
    ["nothing", newOrder, undefined, "no object"],
    [
      "the scope attribute",
      newOrder,
      { values: { company: COMPANY } },
      "the scope attribute company",
    ],
    [
      "numberPrefix",
      newOrder,
      { values: {}, numberPrefix: "A" },
      "the key numberPrefix",
    ],
    [
      "an attribute no write takes",
      newOrder,
      { values: { posted: true } },
      "at posted",
    ],
    [
      "an attribute this operation does not write",
      { ...changedOrder, object: GOODS },
      { values: { isFolder: false } },
      "at isFolder",
    ],
    ["a wrong type", newOrder, { values: { price: 5 } }, "at price"],
    [
      "undefined for an attribute",
      newOrder,
      { values: { price: undefined } },
      "undefined at price. undefined is no value: a price that was not found must not leave the old one in place. Return null to empty price,",
    ],
    [
      "undefined in a cell of the second row",
      newOrder,
      { tabularSections: { lines: [{ qty: 1 }, { qty: undefined }] } },
      "undefined at lines.1.qty. undefined is no value: a price that was not found must not leave the old one in place. Return null to empty lines.1.qty,",
    ],
    [
      "a value over maxBytes",
      newOrder,
      { values: { note: "x".repeat(30) } },
      "at note (too-large)",
    ],
    [
      "an unknown section",
      newOrder,
      { tabularSections: { ghost: [] } },
      "at ghost",
    ],
    [
      "the key of another row",
      newOrder,
      { tabularSections: { lines: [{ ref: ROW }] } },
      "the row lines.0 with a key that is not its own",
    ],
    [
      "one key twice",
      changedOrder,
      { tabularSections: { lines: [{ ref: ROW }, { ref: ROW }] } },
      "the row lines.1 with a key that is not its own",
    ],
  ]
  it.each(cases)(
    "a hook that returns %s: command.internal, the reason in the journal",
    async (_, input, returned, reason) => {
      const { db, runtime, log } = await start(
        () => returned,
        {},
        // Елемент довідника, а не група: інакше хук не кличуть.
        (text) =>
          text.includes('"public"."goods" t')
            ? {
                rows: [
                  {
                    row: JSON.stringify({
                      id: ID,
                      version: 1,
                      isFolder_col: false,
                    }),
                  },
                ],
              }
            : undefined
      )
      const asked =
        input.object === GOODS
          ? { ...input, cause: change({ attribute: "code" }) }
          : input
      expect(await failureOf(runtime.fill(session, asked))).toEqual({
        code: "command.internal",
      })
      const [text, ...rest] = hookDefect(log)
      expect(rest).toEqual([])
      expect(text).toMatch(/^filling-result: /)
      expect(text).toContain(reason)
      expect(db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])
    }
  )

  it("more rows than TABULAR_LINES_MAX is a defect of the hook", async () => {
    const { runtime, log } = await start(() => ({
      tabularSections: {
        lines: Array.from({ length: TABULAR_LINES_MAX + 1 }, () => ({})),
      },
    }))
    expect(await failureOf(runtime.fill(session, newOrder))).toEqual({
      code: "command.internal",
    })
    expect(hookDefect(log)[0]).toContain("too many rows of lines")
  })

  it("a result whose getter throws is a defect of the hook", async () => {
    const { runtime, log } = await start(() => ({
      get values() {
        throw new Error("no")
      },
    }))
    expect(await failureOf(runtime.fill(session, newOrder))).toEqual({
      code: "command.internal",
    })
    expect(hookDefect(log)).toEqual(["no"])
  })
})

describe("fill: the journal", () => {
  const callOf = (log: ReturnType<typeof fullSink>) =>
    recordsOf(log).filter(({ event }) => event.name === "runtime.call")

  it("names the call, the object, the cause and the time, no value", async () => {
    const { runtime, log } = await start(() => ({
      values: { note: "SECRET-B" },
    }))
    await runtime.fill(session, {
      ...changedOrder,
      cause: change({ attribute: "note", previous: "SECRET-C" }),
      values: { note: "SECRET-A" },
    })
    const [{ event }, ...rest] = callOf(log) as [
      ReturnType<typeof callOf>[number],
    ]
    expect(rest).toEqual([])
    expect(event).toMatchObject({
      method: "fill",
      object: order.id,
      reason: "change",
      outcome: "ok",
      transaction: "rolled_back",
      durationMs: expect.any(Number) as number,
    })
    expect(JSON.stringify(recordsOf(log))).not.toContain("SECRET")
  })

  it("an exception of the hook is runtime.hook-error; the refusal names the object, without fate", async () => {
    const { runtime, log } = await start(() => {
      throw new Error("boom")
    })
    expect(await failureOf(runtime.fill(session, newOrder))).toEqual({
      code: "command.internal",
    })
    const records = recordsOf(log)
    expect(
      records.find(({ event }) => event.name === "runtime.hook-error")
    ).toMatchObject({
      event: { object: order.id, phase: 0, attempt: 1 },
      cause: { message: "boom" },
    })
    expect(callOf(log)[0]!.event).toMatchObject({
      object: order.id,
      outcome: "failed",
      code: "command.internal",
    })
    expect(callOf(log)[0]!.event).not.toHaveProperty("reason")
  })
})

describe("fill on the wire", () => {
  const kernels = Object.fromEntries(
    [order, goods, plain, root].map((o) => [o.id, o.kernelHash])
  )
  const wire = (request: object) => ({
    subject: session.sub,
    request: {
      type: "fill",
      object: order.id,
      target: { id: ID },
      cause: { type: "change", changed: [{ attribute: "date_col" }] },
      kernels,
      ...request,
    },
  })
  const ask = async (
    request: object,
    filling?: (args: Args) => unknown,
    origin: Parameters<ReturnType<typeof createDataHandler>>[2] = HTTP,
    claims: object = session
  ) => {
    const made = await start(filling)
    const handler = createDataHandler(made.runtime, { diagnostics: fullSink() })
    const response = await handler(claims as never, wire(request), origin)
    return { ...made, response }
  }

  it("maps columns to names for the hook and the changes back to columns", async () => {
    const { response, hook } = await ask(
      {
        cause: {
          type: "change",
          changed: [
            { attribute: "date_col", previous: { date_col: "2026-05-01" } },
            {
              attribute: "subject_col",
              previous: { subject_type: "project", subject_col: ID },
            },
            { attribute: "status_col", previous: { status_col: "open" } },
            {
              ...{ section: LINES, rowId: ROW },
              ...{ attribute: "cost_col", previous: { cost_col: null } },
            },
            { attribute: "note_col" },
          ],
        },
        values: { date_col: "2026-05-02", status_col: "open" },
        tabularSections: { [LINES]: [{ id: ROW, qty_col: 3 }] },
      },
      ({ draft }) => ({
        values: {
          date: "2026-05-03",
          status: "Closed",
          total: 7n,
          subject: { type: "Catalog.Region", id: ID },
        },
        tabularSections: draft.tabularSections,
      })
    )
    const { cause, draft } = hook.mock.calls[0]![0]
    expect(cause).toStrictEqual({
      type: "change",
      changed: [
        { attribute: "date", previous: "2026-05-01" },
        { attribute: "subject", previous: { type: "Catalog.Project", id: ID } },
        { attribute: "status", previous: "Open" },
        { section: "lines", rowId: ROW, attribute: "cost", previous: null },
        { attribute: "note" },
      ],
    })
    expect(draft.values).toMatchObject({ date: "2026-05-02", status: "Open" })
    expect(response).toMatchObject({
      ok: true,
      value: {
        values: {
          date_col: "2026-05-03",
          status_col: "closed",
          total_col: "7",
          subject_type: "region",
          subject_col: ID,
        },
        tabularSections: {
          [LINES]: [{ id: ROW, qty_col: 3, cost_col: "5.00" }],
        },
      },
    })
  })

  it("the source reaches the hook by its name", async () => {
    const { response, hook } = await ask({
      target: { new: true, scope: COMPANY },
      cause: { type: "new" },
      source: { object: plain.id, id: OTHER },
    })
    expect(response).toMatchObject({ ok: true })
    expect(hook.mock.calls[0]![0].source).toEqual({ object: PLAIN, id: OTHER })
  })

  const GHOST = "00000000-0000-4000-8000-0000000000ee"
  it.each<[string, object, string]>([
    ["another kernel", { kernels: { [order.id]: "0".repeat(64) } }, order.id],
    ["no kernel", { kernels: undefined }, order.id],
    ["an unknown object", { object: GHOST }, GHOST],
    ["an unknown column", { values: { ghost_col: 1 } }, order.id],
    [
      "a column this operation does not write",
      { values: { company_id: COMPANY } },
      order.id,
    ],
    ["an unknown section", { tabularSections: { [GHOST]: [] } }, order.id],
    [
      "an unknown changed column",
      { cause: { type: "change", changed: [{ attribute: "ghost_col" }] } },
      order.id,
    ],
    [
      "a previous of another column",
      {
        cause: {
          type: "change",
          changed: [{ attribute: "date_col", previous: { note_col: "x" } }],
        },
      },
      order.id,
    ],
    ["an unknown source", { source: { object: GHOST, id: ID } }, GHOST],
  ])("stale client before the database: %s", async (_, request, object) => {
    const { db, response } = await ask(request)
    expect(response).toMatchObject({
      ok: false,
      error: { code: "command.stale-client", object },
    })
    expect(db.calls).toEqual([])
  })

  it.each<[string, object, object]>([
    [
      "a previous whose label no value has",
      {
        cause: {
          type: "change",
          changed: [
            { attribute: "status_col", previous: { status_col: "Open" } },
          ],
        },
      },
      { path: "cause.changed.0.previous", pathKind: "structural" },
    ],
    [
      "a previous without its column",
      {
        cause: {
          type: "change",
          changed: [{ attribute: "date_col", previous: {} }],
        },
      },
      { path: "cause.changed.0.previous", pathKind: "structural" },
    ],
    [
      "a wrong value",
      { values: { price_col: "dear" } },
      { path: "price_col", pathKind: "attribute" },
    ],
    [
      "a row that is no object",
      { tabularSections: { [LINES]: [1] } },
      { path: "lines.0", pathKind: "structural" },
    ],
    [
      "no cause",
      { cause: undefined },
      { path: "cause", pathKind: "structural" },
    ],
  ])("invalid before the database: %s", async (_, request, error) => {
    const { db, response } = await ask(request)
    expect(response).toMatchObject({
      ok: false,
      error: { code: "command.invalid", object: order.id, ...error },
    })
    expect(db.calls).toEqual([])
  })

  it("the refusal of the admission reaches the client as it is", async () => {
    const made = await start(undefined, {}, (text) =>
      text.includes('"order_admit"') ? { error: noRight } : undefined
    )
    const response = await createDataHandler(made.runtime, {
      diagnostics: fullSink(),
    })(session as never, wire({}), HTTP)
    expect(response).toMatchObject({ ok: false })
    expect((response as { error: object }).error).toEqual({
      code: "command.forbidden",
      reason: "no-right",
      operation: "update",
    })
  })

  it("answers over the response budget are refused whole", async () => {
    const { response } = await ask(
      {
        object: root.id,
        cause: { type: "change", changed: [{ attribute: "code" }] },
      },
      () => ({
        tabularSections: {
          lines: Array.from({ length: 10 }, () => ({
            extra: "x".repeat(RESPONSE_BUDGET_BYTES / 10),
          })),
        },
      })
    )
    expect(response).toMatchObject({
      ok: false,
      error: {
        code: "command.invalid",
        reason: "response-too-large",
        object: root.id,
      },
    })
  })

  it("a refusal carries no fate; a call inside the process is refused by its origin", async () => {
    const refused = await ask({}, () => {
      throw new Error("boom")
    })
    expect(refused.response).toMatchObject({ ok: false })
    expect((refused.response as { error: object }).error).toEqual({
      code: "command.internal",
    })
    const inProcess = await ask({}, undefined, { inProcess: true })
    expect(inProcess.response).toMatchObject({
      ok: false,
      error: { code: "command.forbidden", reason: "origin" },
    })
    expect(inProcess.db.calls).toEqual([])
  })
})
