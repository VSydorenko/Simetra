// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { renderToString } from "react-dom/server"
import {
  reportVariantSettings,
  type CatalogEntryReport,
  type DataRequest,
  type DataResponse,
  type RequestOptions,
} from "simetra/model"
import { afterEach, beforeEach, expect, it } from "vitest"
import {
  RECORDER_ID,
  catalogEntry,
  withPeriods,
} from "../../../model/runtime/__tests__/entries"
import { SUBJECT, clientCatalog, failed, ok } from "../../__tests__/support"
import { createRuntimeHolder, type RuntimeHolder } from "../../runtime/holder"
import { createDataRuntime } from "../../runtime/runtime"
import { OBJECTS, settle } from "../../store/__tests__/core-support"
import { named } from "../../store/__tests__/result-support"
import { DataRuntimeProvider, useReport, type UseReportResult } from "../index"

// Публічний шлях звіту: хук → рантайм → транспорт. Стани сховища —
// `store/__tests__/report-store.test.ts`.

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const REPORT: CatalogEntryReport = {
  ...{ id: id(1), name: "Flow", kindLabel: "flow" },
  ...{ readHash: "a".repeat(64), quickSettings: "panel" },
  sources: [{ id: id(2), name: "stock", register: named.id }],
  fields: [],
  measures: [
    {
      ...{ id: id(5), name: "one" },
      formula: { type: "number", value: "1" },
    },
  ],
  variants: [
    {
      ...{ id: id(4), name: "main", period: { named: "thisMonth" } },
      ...{ parts: [{ rows: [{ groups: [] }] }], measures: [id(5)] },
      ...{ screen: [], format: [] },
      view: { palette: "blue", layout: "steps", total: "bottom" },
    },
  ],
}
const SETTINGS = reportVariantSettings(REPORT.variants[0]!)
const RESULT = {
  applied: {
    ...{ report: REPORT.id, readHash: REPORT.readHash, settings: SETTINGS },
    ...{ period: { from: null, to: null }, scopes: [] },
    formedAt: "2026-12-27T10:00:00Z",
  },
  parts: [{ columns: [], rows: [] }],
}

let holder: RuntimeHolder
let sent: {
  request: DataRequest["request"]
  signal: AbortSignal | undefined
  answer(response: DataResponse): Promise<void>
}[]
const flush = () => act(async () => void (await settle()))

beforeEach(() => {
  sent = []
  const objects = [
    ...OBJECTS,
    catalogEntry({
      ...{ id: RECORDER_ID, kind: "Document", name: "Doc", kindLabel: "doc" },
    }),
  ]
  holder = createRuntimeHolder()
  holder.replace(
    createDataRuntime({
      catalog: {
        ...clientCatalog(),
        ...{ objects, registers: [withPeriods(named)], reports: [REPORT] },
      },
      transport: ({ request }, options?: RequestOptions) =>
        new Promise((resolve) => {
          if (request.type !== "report") return resolve(ok(null))
          sent.push({
            ...{ request, signal: options?.signal },
            answer: (response) => (resolve(response), flush()),
          })
        }),
      ...{ subject: SUBJECT, log: () => {} },
    })
  )
})
afterEach(() => {
  cleanup()
  holder.current()?.dispose()
})

let seen: UseReportResult
function Probe() {
  seen = useReport(REPORT, "main")
  return null
}
const probe = () =>
  createElement(DataRuntimeProvider, { holder }, createElement(Probe))

it("sends one request with the hash and the settings, and keeps the answer for the next screen", async () => {
  const screen = render(probe())
  await flush()
  expect(sent).toEqual([])
  act(() => seen.form())
  await flush()
  expect(sent.map(({ request }) => request)).toEqual([
    {
      ...{ type: "report", report: REPORT.id, readHash: REPORT.readHash },
      settings: SETTINGS,
    },
  ])
  await sent[0]!.answer(ok(RESULT))
  expect(seen).toMatchObject({ status: "ready", result: RESULT })
  screen.unmount()
  render(probe())
  expect(seen).toMatchObject({ status: "ready", result: RESULT })
  expect(sent).toHaveLength(1)
})

it("a closed screen aborts the request", async () => {
  const screen = render(probe())
  act(() => seen.form())
  await flush()
  expect(sent[0]!.signal!.aborted).toBe(false)
  screen.unmount()
  expect(sent[0]!.signal!.aborted).toBe(true)
})

it("a refusal and an answer of another form end as `failed`", async () => {
  render(probe())
  act(() => seen.form())
  await flush()
  const refusal = {
    code: "command.invalid",
    reason: "too-many-groups",
  } as const
  await sent[0]!.answer(failed(refusal))
  expect(seen).toMatchObject({ status: "failed", error: refusal })
  act(() => seen.form())
  await flush()
  await sent[1]!.answer(ok({ columns: [], rows: [] }))
  expect(seen).toMatchObject({
    ...{ status: "failed", result: undefined },
    error: { code: "command.unavailable" },
  })
})

it("the server render and a page without a session show the declared settings and no numbers", () => {
  renderToString(probe())
  expect(seen).toMatchObject({ status: "idle", settings: SETTINGS })
  render(probe())
  act(() => holder.current()!.dispose())
  act(() => holder.replace(undefined))
  expect(seen).toMatchObject({ settings: SETTINGS, result: undefined })
})
