import {
  CommandFailure,
  catalogIndex,
  type CatalogEntry,
  type CommandError,
  type WireFillRequest,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  OBJECT_ID,
  SECTION_ID,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import type { FillOptions, FillRequest } from "../../fill"
import { createFillCall } from "../fill-call"
import { S, TASK, key, org, seed, settle, task } from "./core-support"
import { harness, loseRows, rightsOf, stockRow } from "./result-support"
import { T, grant, readRow, snapshotOf } from "./rights-support"

/*
 * Виклик `fill`: що йде на дріт, у чому відповідь різниться від відмови, і коли
 * її вміст показувати вже не можна. Ядро справжнє, відповідає тест.
 */

const DATE = catalogEntryAttribute({
  ...{ name: "date", column: "date", type: "DateTime", autotime: true },
  ...{ required: false, maxLength: undefined },
})
const SUM = catalogEntryAttribute({
  ...{ name: "total", column: "total_sum", type: "Numeric", required: false },
  maxLength: undefined,
})
const ONCE = catalogEntryAttribute({
  ...{ name: "once", column: "once", required: false, update: false },
})
const LATER = catalogEntryAttribute({
  ...{ name: "later", column: "later", required: false, insert: false },
})
const STAMP = catalogEntryAttribute({
  ...{ name: "stamp", column: "stamp", required: false, insert: false },
})
const TITLE = task.attributes.find(({ name }) => name === "title")!
/** `notes` малої межі: попереднє значення її не судить. */
const DOC: CatalogEntry = {
  ...task,
  tabularSections: task.tabularSections.map((one) => ({
    ...one,
    attributes: [...one.attributes, STAMP],
  })),
  attributes: [
    ...task.attributes.map((one) =>
      one.name === "notes" ? { ...one, maxBytes: 100 } : one
    ),
    ...[DATE, SUM, ONCE, LATER],
  ],
}
const SUBJECT = task.attributes.find(({ name }) => name === "subject")!
const LINE = key(501)

const row = (more: Partial<FillRequest> = {}): FillRequest => ({
  ...{ object: TASK, target: { id: key(1) } },
  cause: { type: "change", changed: [{ attribute: "title" }] },
  content: { values: { title: "new" } },
  ...more,
})
const fresh = (scope?: string): FillRequest =>
  row({
    target: { new: true, ...(scope === undefined ? {} : { scope }) },
    cause: { type: "new" },
  })

interface Sent {
  readonly wire: WireFillRequest
  readonly signal: AbortSignal
  answer(value: unknown): Promise<void>
  fail(error: unknown): Promise<void>
}

async function opened(timeoutMs = 10_000, withRights = true) {
  const h = harness({ objects: [{ ...DOC, rights: catalogRights() }, org] })
  if (withRights) {
    h.core.onRightsChange(() => {})
    await settle()
  }
  const sent: Sent[] = []
  const call = createFillCall({
    core: h.core,
    index: catalogIndex([DOC, org]),
    timeoutMs,
    send: (wire, { signal } = {}) =>
      new Promise((resolve, reject) => {
        sent.push({
          ...{ wire, signal: signal! },
          answer(value) {
            resolve(value)
            return settle()
          },
          fail(error) {
            reject(error as Error)
            return settle()
          },
        })
      }),
  })
  /** Запит, що вже пішов; наслідок видно, щойно він є. */
  const ask = async (request = row(), options?: FillOptions) => {
    const seen: { outcome?: unknown; thrown?: unknown } = {}
    void call(request, options).then(
      (outcome) => (seen.outcome = outcome),
      (error: unknown) => (seen.thrown = error)
    )
    await settle()
    return { seen, sent: sent.at(-1) }
  }
  return { ...h, sent, call, ask }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the request", () => {
  it("goes in the wire form of a write: ids, columns, a day, an erased value", async () => {
    const h = await opened()
    await h.ask(
      row({
        cause: {
          type: "change",
          changed: [
            { attribute: "total" },
            { section: "lines", rowId: LINE, attribute: "qty" },
          ],
        },
        source: { object: { kind: "Catalog", name: "Organization" }, id: S },
        content: {
          values: { title: null, date: "2026-12-28", total: "5.50" },
          tabularSections: { lines: [{ ref: LINE, qty: 2 }] },
        },
      })
    )
    expect(h.sent[0]!.wire).toEqual({
      ...{ type: "fill", object: OBJECT_ID, target: { id: key(1) } },
      cause: {
        type: "change",
        changed: [
          { attribute: "total_sum" },
          { section: SECTION_ID, rowId: LINE, attribute: "qty" },
        ],
      },
      source: { object: org.id, id: S },
      values: {
        ...{ [TITLE.column]: null, date: "2026-12-28", total_sum: "5.50" },
      },
      tabularSections: { [SECTION_ID]: [{ id: LINE, qty: 2 }] },
      kernels: { [OBJECT_ID]: DOC.kernelHash },
    })
  })

  it.each<[string, string, unknown, Record<string, unknown> | undefined]>([
    ["a day", "date", "2026-12-28", { date: "2026-12-28" }],
    [
      "a moment",
      "date",
      "2026-12-28T10:00:00.000000Z",
      { date: "2026-12-28T10:00:00.000000Z" },
    ],
    ["an enumeration value by its label", "status", "Open", { status: "open" }],
    [
      "both columns of a pair",
      "subject",
      { type: "Catalog.Project", id: key(7) },
      { [SUBJECT.pair!.typeColumn]: "project", [SUBJECT.column]: key(7) },
    ],
    ["an empty one as null", "total", null, { total_sum: null }],
    ["an unknown one not at all", "total", undefined, undefined],
    // Підказка не сміє відмовити запитові.
    ["one the codec refuses not at all", "total", "abc", undefined],
  ])("previous: %s", async (_case, attribute, previous, wire) => {
    const h = await opened()
    await h.ask(
      row({ cause: { type: "change", changed: [{ attribute, previous }] } })
    )
    const { cause } = h.sent[0]!.wire
    const [change] = cause.type === "change" ? cause.changed : []
    expect(change!.previous).toEqual(wire)
    expect(Object.hasOwn(change!, "previous")).toBe(wire !== undefined)
  })

  it("previous of a cell goes too, whatever its size", async () => {
    const h = await opened()
    const long = "x".repeat(200)
    await h.ask(
      row({
        cause: {
          type: "change",
          changed: [
            { attribute: "notes", previous: long },
            { section: "lines", rowId: LINE, attribute: "qty", previous: 1 },
          ],
        },
      })
    )
    expect(h.sent[0]!.wire.cause).toMatchObject({
      changed: [{ previous: { notes: long } }, { previous: { qty: 1 } }],
    })
  })

  it("a new record names its scope", async () => {
    const h = await opened()
    await h.ask(fresh(S))
    expect(h.sent[0]!.wire).toMatchObject({
      target: { new: true, scope: S },
      cause: { type: "new" },
    })
  })

  it.each<[string, Partial<FillRequest>, string]>([
    ["an object", { object: "Catalog.Nope" }, "data.unknown-object"],
    [
      "a source",
      { source: { object: { kind: "Catalog", name: "Nope" }, id: S } },
      "data.unknown-object",
    ],
    ["a field", { content: { values: { nope: 1 } } }, "data.unknown-attribute"],
    [
      "a changed field",
      { cause: { type: "change", changed: [{ attribute: "nope" }] } },
      "data.unknown-attribute",
    ],
    [
      "a changed section",
      {
        cause: {
          type: "change",
          changed: [{ section: "nope", rowId: LINE, attribute: "qty" }],
        },
      },
      "data.unknown-section",
    ],
    [
      "a changed cell without its line",
      {
        cause: {
          type: "change",
          changed: [{ section: "lines", attribute: "qty" }],
        },
      },
      "data.line-key-invalid",
    ],
    ["a target", { target: { id: "not a key" } }, "data.fill-request-invalid"],
    [
      "a line without a key",
      { content: { values: {}, tabularSections: { lines: [{ qty: 1 }] } } },
      "data.line-key-invalid",
    ],
  ])(
    "%s the catalog does not take is an error of the caller, before the transport",
    async (_case, more, code) => {
      const h = await opened()
      const { seen } = await h.ask(row(more))
      expect(seen.thrown).toMatchObject({ code })
      expect(h.sent).toEqual([])
    }
  )

  it("a value the codec refuses is a refusal, before the transport", async () => {
    const h = await opened()
    const { seen } = await h.ask(row({ content: { values: { total: "abc" } } }))
    expect(seen.outcome).toMatchObject({
      status: "refused",
      error: { code: "command.invalid", path: "total" },
    })
    expect(h.sent).toEqual([])
  })

  it.each([
    ["a new record", fresh().target, "later"],
    ["a stored row", row().target, "once"],
  ])(
    "an attribute the operation does not write is refused for %s",
    async (_, target, name) => {
      const h = await opened()
      const { seen } = await h.ask(
        row({ target, content: { values: { [name]: "x" } } })
      )
      expect(seen.thrown).toMatchObject({ code: "data.field-not-writable" })
      expect(h.sent).toEqual([])
    }
  )

  it.each([
    ["a new record", fresh().target, "once"],
    ["a stored row", row().target, "later"],
  ])("what the operation writes goes for %s", async (_, target, name) => {
    const h = await opened()
    await h.ask(row({ target, content: { values: { [name]: "x" } } }))
    expect(h.sent.at(0)?.wire.values).toEqual({ [name]: "x" })
  })

  it("an attribute only the cause names is not refused", async () => {
    const h = await opened()
    await h.ask(
      row({
        cause: { type: "change", changed: [{ attribute: "once" }] },
        content: { values: {} },
      })
    )
    expect(h.sent.at(0)?.wire.cause).toEqual({
      type: "change",
      changed: [{ attribute: "once" }],
    })
  })

  it("a field a line does not take is refused, as in perform", async () => {
    const h = await opened()
    const { seen } = await h.ask(
      row({
        content: {
          values: {},
          tabularSections: { lines: [{ ref: LINE, stamp: "x" }] },
        },
      })
    )
    expect(seen.thrown).toMatchObject({ code: "data.unknown-attribute" })
    expect(h.sent).toEqual([])
  })
})

describe("the answer", () => {
  it("comes in logical names: values, a day, whole sections", async () => {
    const h = await opened()
    const { seen, sent } = await h.ask()
    await sent!.answer({
      values: { [TITLE.column]: null, total_sum: "7.00", date: "2026-12-28" },
      tabularSections: { [SECTION_ID]: [{ id: LINE, qty: 3 }] },
    })
    expect(seen.outcome).toEqual({
      status: "filled",
      values: { title: null, total: "7.00", date: "2026-12-28" },
      tabularSections: { lines: [{ ref: LINE, qty: 3 }] },
    })
  })

  it("with nothing in it changes nothing", async () => {
    const h = await opened()
    const { seen, sent } = await h.ask()
    await sent!.answer({})
    expect(seen.outcome).toEqual({ status: "filled" })
  })

  it.each<[string, unknown]>([
    ["of another form", { rows: [] }],
    ["with a value of another type", { values: { total_sum: {} } }],
    ["with a label the client does not know", { values: { status: "nope" } }],
    [
      "with a line without its key",
      { tabularSections: { [SECTION_ID]: [{ qty: 1 }] } },
    ],
  ])("%s is a refusal, not «no changes»", async (_case, value) => {
    const h = await opened()
    const { seen, sent } = await h.ask()
    await sent!.answer(value)
    expect(seen.outcome).toEqual({
      status: "refused",
      error: { code: "command.unavailable" },
    })
  })

  it("drops what this catalog does not know, as a read does", async () => {
    const h = await opened()
    const { seen, sent } = await h.ask()
    await sent!.answer({
      values: { brand_new: 5 },
      tabularSections: { [key(777)]: [{ id: LINE }] },
    })
    expect(seen.outcome).toEqual({ status: "filled" })
  })

  it("a refusal goes out as it is and is not repeated, a busy one too", async () => {
    const h = await opened()
    const { seen, sent } = await h.ask()
    const error: CommandError = { code: "command.busy" }
    await sent!.fail(new CommandFailure(error))
    expect(seen.outcome).toEqual({ status: "refused", error })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.sent).toHaveLength(1)
  })
})

describe("the content nobody may see any more", () => {
  const ANSWER = { values: { total_sum: "7.00" } }
  type Harness = Awaited<ReturnType<typeof opened>>
  const purgeScope = (h: Harness, object: string, scope: string) =>
    void h.core.commit((w) => w.purge(object, { scope }), h.core.token())

  it.each<[string, FillRequest, (h: Harness) => void | Promise<void>, string]>([
    [
      "the rights snapshot was replaced",
      row(),
      (h) => loseRows(h.core, h.fake),
      "stale",
    ],
    [
      "the row was purged",
      row(),
      (h) =>
        void h.core.commit(
          (w) => w.purge(TASK, { keys: [key(1)] }),
          h.core.token()
        ),
      "stale",
    ],
    [
      "the row was hidden",
      row(),
      (h) => void h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token()),
      "stale",
    ],
    [
      "another row was purged",
      row(),
      (h) =>
        void h.core.commit(
          (w) => w.purge(TASK, { keys: [key(2)] }),
          h.core.token()
        ),
      "filled",
    ],
    [
      "the scope of the new record was purged",
      fresh(S),
      (h) => purgeScope(h, TASK, S),
      "stale",
    ],
    [
      "another scope was purged",
      fresh(S),
      (h) => purgeScope(h, TASK, T),
      "filled",
    ],
    [
      "the source was purged",
      row({
        source: { object: { kind: "Catalog", name: "Organization" }, id: S },
      }),
      (h) =>
        void h.core.commit(
          (w) => w.purge("Catalog.Organization", { keys: [S] }),
          h.core.token()
        ),
      "stale",
    ],
    [
      "the session was closed",
      row(),
      (h) => h.core.close("signed-out"),
      "stale",
    ],
  ])("%s on the way", async (_case, request, event, status) => {
    const h = await opened()
    const { seen, sent } = await h.ask(request)
    await event(h)
    await sent!.answer(ANSWER)
    expect(seen.outcome).toEqual(
      status === "stale" ? { status } : { status, values: { total: "7.00" } }
    )
  })

  // Рядок на екрані: сховище позначає його самого, а не лише його ключ.
  describe.each<[string, FillRequest]>([
    ["the shown row", row()],
    ["the shown source", fresh(S)],
  ])("%s", (_whose, asked) => {
    const request: FillRequest =
      "new" in asked.target
        ? {
            ...asked,
            source: { object: { kind: "Catalog", name: "Task" }, id: key(1) },
          }
        : asked
    const shown = async () => {
      const h = await opened()
      // Скоуп `T` заборонено ще до запиту: втрати прав у дорозі немає.
      grant(h.fake, snapshotOf([readRow(S), stockRow()]))
      h.core.requestRights()
      seed(h.fake, 1, 2)
      const view = h.core.view({ kind: "card", object: TASK, key: key(1) })
      view.subscribe(() => {})
      await settle()
      expect(view.getSnapshot().rows[0]?.state).toBe("synced")
      return { ...h, view }
    }

    it.each<
      [
        string,
        (h: Awaited<ReturnType<typeof shown>>) => void | Promise<void>,
        string,
      ]
    >([
      [
        "is gone from the server",
        async (h) => {
          h.fake.remove(TASK, key(1))
          h.view.refresh()
          await settle()
          expect(h.view.getSnapshot().rows[0]?.state).toBe("removed")
        },
        "stale",
      ],
      [
        "is hidden",
        (h) =>
          void h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token()),
        "stale",
      ],
      ["lost its scope", (h) => purgeScope(h, TASK, S), "stale"],
      [
        "moved into a scope the person may not read",
        async (h) => {
          h.fake.edit(TASK, key(1), { org: T })
          h.view.refresh()
          await settle()
          expect(h.view.getSnapshot().rows[0]?.state).toBe("hidden")
        },
        "stale",
      ],
      [
        "is read again",
        async (h) => {
          h.view.refresh()
          await settle()
        },
        "filled",
      ],
    ])("%s on the way", async (_case, event, status) => {
      const h = await shown()
      const { seen, sent } = await h.ask(request)
      await event(h)
      await sent!.answer(ANSWER)
      expect(seen.outcome).toMatchObject({ status })
      if (status === "stale") expect(seen.outcome).toEqual({ status })
    })

    it("gone before the request does not count", async () => {
      const h = await shown()
      h.fake.remove(TASK, key(1))
      h.view.refresh()
      await settle()
      const { seen, sent } = await h.ask(request)
      await sent!.answer(ANSWER)
      expect(seen.outcome).toMatchObject({ status: "filled" })
    })
  })

  it("a row the store does not hold: any purged scope may be its own", async () => {
    const h = await opened()
    const { seen, sent } = await h.ask()
    purgeScope(h, TASK, T)
    await sent!.answer(ANSWER)
    expect(seen.outcome).toEqual({ status: "stale" })
  })

  it("what happened before the request does not count", async () => {
    const h = await opened()
    purgeScope(h, TASK, S)
    await loseRows(h.core, h.fake)
    const { seen, sent } = await h.ask(fresh(S))
    await sent!.answer(ANSWER)
    expect(seen.outcome).toMatchObject({ status: "filled" })
  })

  // Без очікування сам прихід першого знімка скидав би відповідь.
  it("the first snapshot is awaited, so it does not drop the answer", async () => {
    const h = await opened(10_000, false)
    h.fake.holdRights = true
    const { seen, sent } = await h.ask()
    expect(sent).toBeUndefined()
    h.fake.holdRights = false
    h.fake.releaseRights()
    await settle()
    await h.sent[0]!.answer(ANSWER)
    expect(seen.outcome).toMatchObject({ status: "filled" })
  })

  it("the same rights read again leave the answer", async () => {
    const h = await opened()
    const { seen, sent } = await h.ask()
    h.core.requestRights()
    await settle()
    await sent!.answer(ANSWER)
    expect(seen.outcome).toMatchObject({ status: "filled" })
  })

  // Право створювати без права читати: пару заборонено весь час, і «застаріло»
  // просило б знову без кінця.
  it("a scope the person may not read still takes a new record", async () => {
    const h = await opened()
    grant(h.fake, { ...rightsOf(stockRow()), rights: [readRow(T)] })
    h.core.requestRights()
    await settle()
    const { seen, sent } = await h.ask(fresh(S))
    await sent!.answer(ANSWER)
    expect(seen.outcome).toMatchObject({ status: "filled" })
  })
})

describe("the end of the wait", () => {
  it("no answer in time is a timeout, a late one changes nothing", async () => {
    const h = await opened(5_000)
    const { seen, sent } = await h.ask()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(seen).toEqual({})
    await vi.advanceTimersByTimeAsync(1)
    const timeout = { status: "refused", error: { code: "command.timeout" } }
    expect(seen.outcome).toEqual(timeout)
    expect(sent!.signal.aborted).toBe(true)
    await sent!.answer({ values: {} })
    expect(seen.outcome).toEqual(timeout)
  })

  it("an abort rejects with its reason, even over a transport that does not listen", async () => {
    const h = await opened()
    const abort = new AbortController()
    const { seen, sent } = await h.ask(row(), { signal: abort.signal })
    const reason = new Error("left")
    abort.abort(reason)
    await settle()
    expect(seen).toEqual({ thrown: reason })
    expect(sent!.signal.aborted).toBe(true)
  })

  it("an abort together with the answer still rejects", async () => {
    const h = await opened()
    const abort = new AbortController()
    const { seen, sent } = await h.ask(row(), { signal: abort.signal })
    const answered = sent!.answer({})
    abort.abort(new Error("left"))
    await answered
    expect(seen).toEqual({ thrown: new Error("left") })
  })

  it("an answer leaves neither a timer nor a listener behind", async () => {
    const h = await opened()
    const timers = vi.getTimerCount()
    const abort = new AbortController()
    const removed = vi.spyOn(abort.signal, "removeEventListener")
    const { sent } = await h.ask(row(), { signal: abort.signal })
    expect(vi.getTimerCount()).toBe(timers + 1)
    await sent!.answer({})
    expect(vi.getTimerCount()).toBe(timers)
    expect(removed).toHaveBeenCalledTimes(1)
    expect(sent!.signal.aborted).toBe(false)
  })

  it("aborted beforehand it sends nothing", async () => {
    const h = await opened()
    const reason = new Error("left")
    const { seen } = await h.ask(row(), { signal: AbortSignal.abort(reason) })
    expect(seen).toEqual({ thrown: reason })
    expect(h.sent).toEqual([])
  })
})
