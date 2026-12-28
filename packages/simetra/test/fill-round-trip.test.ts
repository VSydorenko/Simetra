import {
  CommandFailure,
  catalogIndex,
  errorFromWire,
  type ObjectModule,
} from "simetra/model"
import { describe, expect, it, vi } from "vitest"
import { createFillCall } from "../src/data/store/fill-call"
import { createDataHandler } from "../src/server/data-handler"
import { fullSink } from "../src/server/__tests__/diagnostics-support"
import {
  ROW,
  fillCatalog,
  storedAnswer,
} from "../src/server/__tests__/fill-fixtures"
import { COMPANY, ID, OTHER } from "../src/server/__tests__/fixtures"
import { session, setup } from "../src/server/__tests__/harness"

/**
 * `fill` від виклику клієнта до хука й назад через справжній дріт. Поза `src`,
 * бо збирає T3 і T4 разом: рукописний запит чи відповідь у тестах кожного боку не
 * скаже, що вони розійшлись.
 */

interface Args {
  cause: unknown
  source?: unknown
  draft: {
    values: Record<string, unknown>
    tabularSections: Record<string, Record<string, unknown>[]>
  }
}
const HTTP = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}

describe("fill asked by the client", () => {
  const index = catalogIndex(fillCatalog.objects)
  const client = async (
    filling: (args: Args) => unknown = () => ({}),
    // Каталог клієнта; свій — той, якого клієнт не мав би: застарілий.
    known = index
  ) => {
    const hook = vi.fn(filling)
    const { runtime } = await setup(storedAnswer, {
      catalog: fillCatalog,
      objectModules: Object.fromEntries(
        ["Document.Order", "Catalog.Goods", "Catalog.Branch"].map((name) => [
          name,
          { filling: hook } as unknown as ObjectModule<object>,
        ])
      ),
    })
    const handler = createDataHandler(runtime, {
      diagnostics: fullSink(),
    })
    const call = createFillCall({
      core: {
        rightsLosses: { lost: () => false },
        readEpoch: () => 0,
        preloadRights: async () => {},
        movedSince: () => false,
      } as never,
      index: known,
      timeoutMs: 10_000,
      send: async (request) => {
        const response = await handler(
          session as never,
          { subject: session.sub, request },
          HTTP
        )
        if (response.ok) return response.value
        throw new CommandFailure(errorFromWire(known, response.error))
      },
    })
    return { hook, call }
  }
  const pair = { type: "Catalog.Region", id: ID }

  it("a pair, a day and an integer go there and back", async () => {
    const { call, hook } = await client(({ draft }) => ({
      values: { date: "2026-05-03", total: 7n, subject: pair, price: null },
      tabularSections: {
        lines: draft.tabularSections.lines!.map((l) => ({ ...l, qty: 9 })),
      },
    }))
    const changed = [
      { attribute: "date", previous: "2026-05-01" },
      { attribute: "subject", previous: pair },
      { attribute: "total", previous: 5n },
      { section: "lines", rowId: ROW, attribute: "cost", previous: null },
    ]
    expect(
      await call({
        object: "Document.Order",
        target: { id: ID },
        cause: { type: "change", changed },
        content: {
          values: { date: "2026-05-02", subject: null, total: 6n },
          tabularSections: { lines: [{ ref: ROW, cost: "1.00" }] },
        },
      })
    ).toEqual({
      status: "filled",
      values: { date: "2026-05-03", total: 7n, subject: pair, price: null },
      tabularSections: { lines: [{ ref: ROW, qty: 9, cost: "1.00" }] },
    })
    const { cause, draft } = hook.mock.calls[0]![0]
    expect(cause).toStrictEqual({ type: "change", changed })
    expect(draft.values).toMatchObject({
      date: "2026-05-02",
      subject: null,
      total: 6n,
    })
  })

  const PLAIN = { kind: "Catalog", name: "Plain" } as const
  const GOODS = { kind: "Catalog", name: "Goods" } as const
  const opening = {
    target: { new: true, scope: COMPANY },
    cause: { type: "new" },
  } as const

  it("the source of a new record comes to the hook by its name", async () => {
    const { call, hook } = await client(() => ({ values: { total: 7n } }))
    expect(
      await call({
        ...opening,
        object: "Document.Order",
        source: { object: PLAIN, id: OTHER },
        content: { values: {} },
      })
    ).toMatchObject({ status: "filled", values: { total: 7n } })
    expect(hook.mock.calls[0]![0].source).toEqual({ object: PLAIN, id: OTHER })
  })

  // Джерелом є лише оголошене в `basedOn` і лише для нового запису
  it.each([
    ["the target does not declare", { ...opening, source: GOODS }],
    [
      "of a change",
      {
        target: { id: ID },
        cause: { type: "change", changed: [{ attribute: "date" }] },
        source: PLAIN,
      },
    ],
  ] as const)("a source %s is refused", async (_, { source, ...ask }) => {
    const { call, hook } = await client()
    expect(
      await call({
        ...ask,
        object: "Document.Order",
        source: { object: source, id: OTHER },
        content: { values: {} },
      })
    ).toMatchObject({
      status: "refused",
      error: { code: "command.invalid", path: "source" },
    })
    expect(hook).not.toHaveBeenCalled()
  })

  it("a value the update does not write marks the client stale, as in run", async () => {
    // Клієнт старшої збірки, де `posted` ще пишеться: свій каталог відмовив би
    // такому значенню до транспорту, тож судить сервер.
    const stale = catalogIndex(
      fillCatalog.objects.map((object) => ({
        ...object,
        attributes: object.attributes.map((one) =>
          one.name === "posted" ? { ...one, update: true } : one
        ),
      }))
    )
    const { call, hook } = await client(undefined, stale)
    expect(
      await call({
        object: "Document.Order",
        target: { id: ID },
        cause: { type: "change", changed: [{ attribute: "date" }] },
        content: { values: { posted: true } },
      })
    ).toEqual({
      status: "refused",
      error: {
        code: "command.stale-client",
        object: { kind: "Document", name: "Order" },
      },
    })
    expect(hook).not.toHaveBeenCalled()
  })
})
