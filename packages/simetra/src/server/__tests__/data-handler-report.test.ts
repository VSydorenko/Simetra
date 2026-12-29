import { beforeAll, describe, expect, it, vi } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  CommandFailure,
  KIND_REGISTRY,
  LIMIT_REASONS,
  RESPONSE_BUDGET_BYTES,
  catalogIndex,
  errorFromWire,
  jsonBytes,
  reportRef,
  type CommandError,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { takenBy } from "../../compiler/__tests__/fixtures/report-path"
import { uuid } from "../../compiler/__tests__/helpers"
import { createDataHandler } from "../data-handler"
import type { RequestOrigin } from "../origin"
import type { CommandRuntime } from "../runtime"
import { commandFailureToWire } from "../wire-failure"
import { handlerRecorder, viewKeeping } from "./handler-recorder"
import { session, setup } from "./harness"

/**
 * Запит `report` через обробник: що доходить до рантайму, що відмовляє до
 * нього і як відмова рантайму виглядає на дроті. Числа — у DB-тесті.
 */

let catalog: RuntimeCatalog
let runtime: CommandRuntime
beforeAll(async () => {
  catalog = buildRuntimeCatalog((await compile(kitchenSink())).model!)
  runtime = (await setup(undefined, { catalog })).runtime
})

const HTTP: RequestOrigin = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}
const VALUE = { parts: [{ columns: [], rows: [] }] }

const declared = () => catalog.reports![0]!
const itemId = () =>
  takenBy(declared().fields.find(({ name }) => name === "item")!)[0]!.dimension
const settings = (change: Partial<ReportSettings> = {}): ReportSettings => ({
  variant: declared().variants[0]!.id,
  period: { from: null, to: null },
  parts: [{ rows: [{ field: declared().fields[0]!.id }] }],
  measures: [declared().measures[0]!.id],
  ...change,
})
/** Форма з блоками груп. */
const OLD_FORM = {
  variant: uuid(97),
  period: { named: "today" },
  parts: [{ rows: [{ groups: [] }] }],
  measures: [uuid(96)],
}
const request = (change: object = {}) => ({
  type: "report",
  report: declared().id,
  readHash: declared().readHash,
  settings: settings(),
  ...change,
})

/** Обробник над підставленим `report`; без нього — над справжнім рантаймом. */
function handlerOf(report?: CommandRuntime["report"]) {
  const spy = vi.fn(report ?? ((...args) => runtime.report(...args)))
  const handle = createDataHandler(viewKeeping(runtime, { report: spy }), {
    diagnostics: handlerRecorder().diagnostics,
  })
  const send = (
    input: unknown,
    origin: RequestOrigin = HTTP,
    subject = session.sub
  ) => handle(session, { subject, request: input }, origin)
  return { spy, send }
}

const refusing = (error: CommandError) =>
  handlerOf(() => Promise.reject(new CommandFailure(error)))

it("hands the settings to the runtime and answers with its value", async () => {
  const { spy, send } = handlerOf(() => Promise.resolve(VALUE as never))
  expect(await send(request())).toMatchObject({ ok: true, value: VALUE })
  expect(spy).toHaveBeenCalledExactlyOnceWith(session, {
    report: declared().id,
    settings: settings(),
  })
})

describe("refusals before the runtime", () => {
  it.each<[string, () => object, object]>([
    [
      "another readHash",
      () => request({ readHash: "f".repeat(64) }),
      { code: "command.stale-client" },
    ],
    [
      "settings of a wrong shape are invalid and not a stale client",
      () => request({ settings: { ...settings(), period: { from: "2026" } } }),
      { code: "command.invalid" },
    ],
    [
      "settings of an old form with another hash",
      () => request({ readHash: "f".repeat(64), settings: OLD_FORM }),
      { code: "command.stale-client" },
    ],
    [
      "settings of an old form with the same hash",
      () => request({ settings: OLD_FORM }),
      { code: "command.invalid", path: "settings.parts.0.rows.0.field" },
    ],
    [
      "an old form with a hash that is not a string",
      () => request({ readHash: 1, settings: OLD_FORM }),
      { code: "command.invalid" },
    ],
    [
      "a request without the hash",
      () => request({ readHash: undefined }),
      { code: "command.invalid", path: "readHash" },
    ],
  ])("%s", async (_, input, expected) => {
    const { spy, send } = handlerOf()
    const response = await send(input())
    expect(response).toMatchObject({
      ok: false,
      error: { ...expected, object: declared().id },
    })
    expect(spy).not.toHaveBeenCalled()
  })

  // Умова Е7: хеш форми вільного шляху не несе. Мутація: звірки шляху немає —
  // вкладка дістала б `invalid` і не оновилась.
  it.each<[string, (path: string) => Partial<ReportSettings>]>([
    ["a group", (field) => ({ parts: [{ rows: [{ field }] }] })],
    [
      "a column of the second part",
      (field) => ({ parts: [{ rows: [] }, { rows: [], cols: [{ field }] }] }),
    ],
    ["an order", (by) => ({ order: [{ by, direction: "asc" as const }] })],
    [
      "a filter under not",
      (attribute) => ({
        filters: [
          { where: { not: { attribute, op: "isNull" } } },
        ] as ReportSettings["filters"],
      }),
    ],
  ])(
    "%s by a path with a step the catalog does not know is a stale client of the report",
    async (_, change) => {
      const { spy, send } = handlerOf()
      const dimension = itemId()
      const response = await send(
        request({ settings: settings(change(`${dimension}/${uuid(98)}`)) })
      )
      expect(response).toMatchObject({
        ok: false,
        error: { code: "command.stale-client", object: declared().id },
      })
      expect(spy).not.toHaveBeenCalled()
    }
  )

  it("a path that every catalog refuses is invalid and not a stale client", async () => {
    const dimension = itemId()
    const item = catalog.objects.find(({ name }) => name === "Item")!
    const sku = item.attributes.find(({ name }) => name === "itemSku")!.id!
    const { send } = handlerOf()
    const field = `${dimension}/${sku}/${sku}`
    expect(
      await send(
        request({ settings: settings({ parts: [{ rows: [{ field }] }] }) })
      )
    ).toMatchObject({
      error: {
        code: "command.invalid",
        reason: LIMIT_REASONS.reportPath,
        path: "settings.parts.0.rows.0.field",
      },
    })
  })

  it("an unknown report is a stale client that names the UUID of the request", async () => {
    const { spy, send } = handlerOf()
    const report = uuid(99)
    expect(await send(request({ report }))).toMatchObject({
      error: { code: "command.stale-client", object: report },
    })
    expect(spy).not.toHaveBeenCalled()
  })

  it("an in-process call, another site and another subject", async () => {
    const { spy, send } = handlerOf()
    const origin = { code: "command.forbidden", reason: LIMIT_REASONS.origin }
    expect(await send(request(), { inProcess: true })).toMatchObject({
      error: origin,
    })
    expect(
      await send(request(), { ...HTTP, secFetchSite: "cross-site" })
    ).toMatchObject({ error: origin })
    // Походження старше за звірку старої форми.
    expect(
      await send(request({ readHash: "old", settings: OLD_FORM }), {
        ...HTTP,
        secFetchSite: "cross-site",
      })
    ).toMatchObject({ error: origin })
    expect(await send(request(), HTTP, "user-2")).toMatchObject({
      error: {
        code: "command.unauthenticated",
        reason: LIMIT_REASONS.sessionChanged,
      },
    })
    expect(spy).not.toHaveBeenCalled()
  })
})

it("too many branches come back with the reason the screen has words for", async () => {
  const { spy, send } = handlerOf()
  const leaves = Array.from({ length: 4 }, () => ({
    field: declared().fields[0]!.id,
  }))
  const parts = [{ rows: leaves, cols: leaves }, { rows: [] }]
  expect(await send(request({ settings: settings({ parts }) }))).toMatchObject({
    ok: false,
    error: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportCrossings,
      path: "settings.parts.1",
      object: declared().id,
    },
  })
  expect(spy).not.toHaveBeenCalled()
})

describe("settings of a person are judged like a declared variant", () => {
  const OUTSIDE = uuid(98)
  it.each<[string, () => Partial<ReportSettings>, string]>([
    [
      "a group",
      () => ({ parts: [{ rows: [{ field: OUTSIDE }] }] }),
      "settings.parts.0.rows.0.field",
    ],
    ["a measure", () => ({ measures: [OUTSIDE] }), "settings.measures.0"],
    [
      "an order",
      () => ({ order: [{ by: OUTSIDE, direction: "asc" as const }] }),
      "settings.order.0.by",
    ],
    [
      "a filter",
      () => ({
        filters: [
          { where: { attribute: OUTSIDE, op: "eq", value: uuid(1) } },
        ] as never,
      }),
      "settings.filters.0.where.attribute",
    ],
  ])("%s outside the declaration is refused", async (_, change, path) => {
    const { send } = handlerOf()
    expect(await send(request({ settings: settings(change()) }))).toMatchObject(
      {
        ok: false,
        error: {
          code: "command.invalid",
          path,
          pathKind: "structural",
          object: declared().id,
        },
      }
    )
  })
})

describe("a refusal of the runtime on the wire", () => {
  it.each<[string, () => CommandError]>([
    [
      "no right to the report",
      () => ({ code: "command.forbidden", object: reportRef(declared()) }),
    ],
    [
      "too many rows",
      () => ({
        code: "command.invalid",
        reason: LIMIT_REASONS.tooManyGroups,
        path: "settings.parts.0.rows",
        pathKind: "structural",
        object: reportRef(declared()),
      }),
    ],
  ])("%s names the report, and the client reads it back", async (_, error) => {
    const response = await refusing(error()).send(request())
    if (response.ok) throw new Error("expected a refusal")
    expect(response.error).toStrictEqual({
      ...error(),
      object: declared().id,
    })
    const client = catalogIndex(
      catalog.objects,
      catalog.registers,
      undefined,
      catalog.reports
    )
    expect(errorFromWire(client, response.error)).toStrictEqual(error())
  })

  it("a host route names the report by the same id", () => {
    const refusal = new CommandFailure({
      code: "command.forbidden",
      object: reportRef(declared()),
    })
    expect(commandFailureToWire(catalog, refusal)).toStrictEqual({
      code: "command.forbidden",
      object: declared().id,
    })
  })

  it("a closed source names the register", async () => {
    const { id, kind, name } = catalog.registers![0]!
    const { send } = refusing({
      code: "command.forbidden",
      object: { kind, name },
    })
    expect(await send(request())).toMatchObject({
      error: { code: "command.forbidden", object: id },
    })
  })
})

it("a report over the response budget is refused whole", async () => {
  const sized = (bytes: number) =>
    handlerOf(() => Promise.resolve("x".repeat(bytes) as never)).send(request())
  const small = await sized(0)
  // `requestId` у мірі — найбільшої довжини, 64.
  const frame = jsonBytes({ ...small, requestId: "x".repeat(64) })
  expect((await sized(RESPONSE_BUDGET_BYTES - frame)).ok).toBe(true)
  expect(await sized(RESPONSE_BUDGET_BYTES - frame + 1)).toMatchObject({
    ok: false,
    error: {
      code: "command.invalid",
      reason: LIMIT_REASONS.responseTooLarge,
      object: declared().id,
    },
  })
})

it("the kind of a report reference is the one of the registry", () => {
  expect(KIND_REGISTRY[reportRef({ name: "X" }).kind].report).toBe(true)
})
