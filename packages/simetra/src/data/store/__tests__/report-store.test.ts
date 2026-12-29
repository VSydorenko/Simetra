import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CommandFailure,
  type CatalogEntryReport,
  type CommandError,
  type ReportResult,
  type ReportSettings,
} from "simetra/model"
import { createReportStore, type ReportStoreDeps } from "../report-store"
import { createRightsLosses } from "../rights-loss"
import { T, grant, readRow, snapshotOf } from "./rights-support"
import { S, settle } from "./core-support"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { STOCK, harness, loseRows, rightsOf, stockRow } from "./result-support"

/*
 * Останній результат звіту (спека звітів §5.6): коли числа видно, що їх
 * прибирає й чия відповідь нікому не потрібна.
 */

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`

const REPORT: CatalogEntryReport = {
  id: id(1),
  name: "StockFlow",
  kindLabel: "stock_flow",
  readHash: "a".repeat(64),
  quickSettings: "panel",
  sources: [{ id: id(2), name: "stock", register: id(3) }],
  fields: [],
  measures: [
    {
      ...{ id: id(5), name: "one" },
      formula: { type: "number", value: "1" },
    },
  ],
  variants: [
    {
      id: id(4),
      name: "main",
      period: { named: "thisMonth" },
      parts: [{ rows: [] }],
      measures: [id(5)],
      ...{ screen: [], format: [] },
      view: { palette: "blue", layout: "steps", total: "bottom" },
    },
  ],
}

const YEAR = { from: "2026-01-01", to: "2026-12-31" }

/** Відповідь із числом `value`: за ним видно, чиї числа на екрані. */
const answer = (value: string, settings: ReportSettings): ReportResult => ({
  applied: {
    report: REPORT.id,
    readHash: REPORT.readHash,
    settings,
    period: { from: null, to: null },
    scopes: [],
    formedAt: "2026-12-27T10:00:00Z",
  },
  parts: [
    {
      columns: [{ id: "c", node: [], measure: id(5), path: [] }],
      rows: [{ node: [], key: [], cells: [{ value }] }],
    },
  ],
})

/** Колонка поля `id(6)`: інших полів звіт не має. */
const CLIENT = catalogEntryAttribute({ name: "client", type: "String" })

interface Sent {
  readonly settings: ReportSettings
  readonly signal: AbortSignal
  answer(value: string): Promise<void>
  fail(error: CommandError): Promise<void>
}

function reports(core: ReportStoreDeps["core"], timeoutMs = 30_000) {
  const sent: Sent[] = []
  const store = createReportStore({
    core,
    port: (_, settings, { signal }) =>
      new Promise((resolve, reject) => {
        sent.push({
          settings,
          signal,
          answer(value) {
            resolve(answer(value, settings))
            return settle()
          },
          fail(error) {
            reject(new CommandFailure(error))
            return settle()
          },
        })
      }),
    registersOf: () => [STOCK],
    columnsOf: () => new Map([[id(6), CLIENT]]),
    timeoutMs,
  })
  const handle = store.report(REPORT, "a")
  /** Стан і число в ньому: `cleared` із числом — теж витік. */
  const seen = (of = handle) => {
    const { status, result } = of.getSnapshot()
    const cell = result?.parts[0]?.rows[0]?.cells[0]
    return [status, cell !== undefined && "value" in cell ? cell.value : null]
  }
  return { store, handle, sent, seen }
}

/** Звіт над справжнім ядром зі знімком прав. */
async function overCore() {
  const h = harness()
  // Знімок прав є: далі кожен новий — заміна.
  h.core.onRightsChange(() => {})
  await settle()
  const r = reports(h.core)
  const close = r.handle.subscribe(() => {})
  return { ...h, ...r, close }
}

async function formed() {
  const h = await overCore()
  h.handle.form()
  await settle()
  await h.sent[0]!.answer("10")
  expect(h.seen()).toEqual(["ready", "10"])
  return h
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the rights and the session", () => {
  it("a replaced snapshot clears the numbers on the screen in its own notification", async () => {
    const h = await formed()
    const states: unknown[] = []
    h.handle.subscribe(() => states.push(h.seen()))
    await loseRows(h.core, h.fake)
    expect(states).toEqual([["cleared", null]])
    expect(h.sent).toHaveLength(1)
  })

  // Людина на картці товару, екрана звіту немає: «Назад» не має вернути числа.
  it("a snapshot replaced while the screen is closed clears them too", async () => {
    const h = await formed()
    h.close()
    expect(h.seen()).toEqual(["ready", "10"])
    await loseRows(h.core, h.fake)
    expect(h.seen()).toEqual(["cleared", null])
  })

  it("a snapshot replaced while the report is formed drops the answer", async () => {
    const h = await formed()
    h.handle.form()
    await settle()
    expect(h.seen()).toEqual(["running", "10"])
    await loseRows(h.core, h.fake)
    expect(h.sent[1]!.signal.aborted).toBe(true)
    await h.sent[1]!.answer("99")
    expect(h.seen()).toEqual(["cleared", null])
  })

  it("the end of the session clears the numbers and drops the answer", async () => {
    const h = await formed()
    h.handle.form()
    await settle()
    h.core.close("signed-out")
    expect(h.seen()).toEqual(["cleared", null])
    await h.sent[1]!.answer("99")
    expect(h.seen()).toEqual(["cleared", null])
  })

  it("the same snapshot read again leaves the numbers", async () => {
    const h = await formed()
    h.core.requestRights()
    await settle()
    expect(h.seen()).toEqual(["ready", "10"])
  })

  it("the first snapshot does not cancel the report that waits for it", async () => {
    const h = harness()
    const r = reports(h.core)
    r.handle.subscribe(() => {})
    r.handle.form()
    await settle()
    expect(h.core.rights()).toBeDefined()
    await r.sent[0]!.answer("10")
    expect(r.seen()).toEqual(["ready", "10"])
  })

  // Відмова каналу називає регістри раніше за новий знімок прав.
  it.each([
    [STOCK, ["cleared", null]],
    ["AccumulationRegister.Other", ["ready", "10"]],
  ])("a lost right on %s gives %j", async (register, state) => {
    const rightsLosses = createRightsLosses(() => {})
    let epoch = 1
    const { handle, sent, seen } = reports({
      rightsLosses,
      readEpoch: () => epoch,
      preloadRights: () => Promise.resolve(),
    })
    handle.form()
    await settle()
    await sent[0]!.answer("10")
    const loss = { registers: new Set([register]), since: ++epoch }
    rightsLosses.record(loss)
    rightsLosses.notify(loss)
    expect(seen()).toEqual(state)
  })

  it("asks to keep the rights fresh only while there are numbers to guard", async () => {
    const rightsLosses = createRightsLosses(() => {})
    const { handle, sent } = reports({
      rightsLosses,
      readEpoch: () => 1,
      preloadRights: () => Promise.resolve(),
    })
    handle.choose({
      settings: { ...handle.getSnapshot().settings, period: YEAR },
    })
    expect(rightsLosses.watched()).toBe(false)
    handle.form()
    await settle()
    expect(rightsLosses.watched()).toBe(true)
    await sent[0]!.fail({ code: "command.forbidden" })
    expect(rightsLosses.watched()).toBe(false)
  })
})

describe("the instances of a report", () => {
  /** Ще один екземпляр зі сформованими числами, без екрана. */
  async function open(h: Awaited<ReturnType<typeof formed>>, name: string) {
    const other = h.store.report(REPORT, name)
    other.form()
    await settle()
    await h.sent.at(-1)!.answer(name)
    return other
  }

  it("a closed one cancels its request and loses the numbers; opened again it is a new one", async () => {
    const h = await formed()
    h.handle.form()
    await settle()
    h.store.close(REPORT.id, "a")
    expect(h.sent[1]!.signal.aborted).toBe(true)
    expect(h.seen()).toEqual(["idle", null])
    await h.sent[1]!.answer("99")
    expect(h.seen()).toEqual(["idle", null])
    // Сторінка ще стоїть, доки з неї йдуть: сформувати закрите вже не можна.
    h.handle.form()
    await settle()
    expect(h.sent).toHaveLength(2)
    expect(h.store.report(REPORT, "a")).not.toBe(h.handle)
  })

  it("the numbers of the five used last stay; the one on the screen always", async () => {
    const h = await formed()
    const others: ReturnType<typeof h.store.report>[] = []
    for (const name of ["1", "2", "3", "4"]) others.push(await open(h, name))
    const states = () => others.map((one) => one.getSnapshot().status)
    expect(states()).toEqual(["ready", "ready", "ready", "ready"])
    // До першого вернулись: найдовше не бачили другого.
    others[0]!.subscribe(() => {})()
    others[1]!.keep("place")
    others.push(await open(h, "5"))
    expect(states()).toEqual(["ready", "released", "ready", "ready", "ready"])
    expect(others[1]!.getSnapshot().result).toBeUndefined()
    expect(others[1]!.kept).toBeUndefined()
    expect(h.seen()).toEqual(["ready", "10"])
  })

  it("what the screen keeps goes with the numbers", async () => {
    const h = await formed()
    h.handle.keep("place")
    expect(h.handle.kept).toBe("place")
    await loseRows(h.core, h.fake)
    expect(h.handle.kept).toBeUndefined()
    h.handle.keep("place")
    expect(h.handle.kept).toBeUndefined()
  })

  it("starts with the settings it is given; what is gone falls away and is named", async () => {
    const { store } = await overCore()
    const { settings } = store.report(REPORT, "a").getSnapshot()
    const mine = { ...settings, period: YEAR }
    const started = (name: string, settings: ReportSettings) =>
      store.report(REPORT, name, { initial: { settings } }).getSnapshot()
    expect(started("mine", mine)).toMatchObject({ settings: mine, gone: [] })
    const gone = id(99)
    for (const [i, [part, left]] of [
      [{ measures: [gone, id(5)] }, {}],
      [{ parts: [{ rows: [{ field: gone }] }] }, {}],
      [{ order: [{ by: gone, direction: "asc" as const }] }, { order: [] }],
    ].entries())
      expect(started(`bad ${i}`, { ...mine, ...part })).toMatchObject({
        ...{ settings: { ...mine, ...left }, gone: [gone] },
      })
  })

  // Типи пропущеного `reportRequestSettings` не бачать, а сервер відмовить.
  it("asks without the title, the look and the switched off filters of a part and a field; what was formed keeps them", async () => {
    const { store, sent } = await overCore()
    const { settings } = store.report(REPORT, "a").getSnapshot()
    const where = { attribute: id(6), op: "isNull" as const }
    const field = {
      ...{ field: id(6), order: [{ by: id(6), direction: "asc" as const }] },
      filters: [{ where }],
    }
    const bare = { rows: [field], filters: [{ where }] }
    const kept = {
      off: [{ where }],
      format: [{ when: where, style: "red" as const }],
    }
    const parts = [
      { ...bare, rows: [{ ...field, ...kept }], title: "Mine", ...kept },
    ]
    const fixed = [
      { where: { attribute: id(6), op: "ne" as const, value: "x" } },
    ]
    const mine = { ...settings, parts }
    const handle = store.report(REPORT, "mine", {
      ...{ initial: { settings: mine }, fixed },
    })
    handle.subscribe(() => {})
    handle.form()
    await settle()
    const asked = { ...settings, filters: fixed, parts: [bare] }
    expect(sent.at(-1)!.settings).toStrictEqual(asked)
    await sent.at(-1)!.answer("1")
    const seen = handle.getSnapshot()
    expect(seen.status).toBe("ready")
    expect(seen.result!.applied.settings).toStrictEqual(asked)
    expect(seen.resultSettings).toStrictEqual({ ...asked, parts })
    // Назва й вимкнене чисел не міняють: формувати наново нема чого, а показано
    // їх одразу, як і вигляд.
    const named = [{ ...bare, title: "Another" }]
    handle.choose({ settings: { ...mine, parts: named } })
    expect(handle.getSnapshot().status).toBe("ready")
    expect(handle.getSnapshot().resultSettings).toStrictEqual({
      ...{ ...asked, parts: named },
    })
    handle.choose({ settings: mine })
    // Інше вибране їх не міняє: вони про ці числа.
    handle.choose({ settings: { ...mine, parts: [{ rows: [] }] } })
    expect(handle.getSnapshot().resultSettings!.parts).toStrictEqual(parts)
    store.close(REPORT.id, "a")
  })

  // Мутація: під час формування назву не оновлено.
  it("a title given while the report is formed stands by its numbers", async () => {
    const { store, sent } = await overCore()
    const handle = store.report(REPORT, "titled")
    handle.subscribe(() => {})
    const { settings } = handle.getSnapshot()
    handle.form()
    await settle()
    const parts = [{ ...settings.parts[0]!, title: "Mine" }]
    handle.choose({ settings: { ...settings, parts } })
    await sent.at(-1)!.answer("1")
    expect(handle.getSnapshot()).toMatchObject({
      ...{ status: "ready", resultSettings: { parts } },
    })
  })

  it("is not formed while a filter it cannot take, or an empty list of measures, waits", async () => {
    const { store, sent } = await overCore()
    const { settings } = store.report(REPORT, "a").getSnapshot()
    const own = {
      ...{ id: "v", name: "Mine" },
      base: { version: 1, bodySeen: true as const },
    }
    const filters = [
      { where: { attribute: id(99), op: "isNull" as const } },
      { where: { attribute: id(6), op: "isNull" as const } },
    ]
    for (const [name, part, waits] of [
      ["filter", { filters }, { stuck: [filters[0]], isEmpty: false }],
      ["measures", { measures: [id(99)] }, { stuck: [], isEmpty: true }],
    ] as const) {
      const kept = { ...settings, ...part } as ReportSettings
      const handle = store.report(REPORT, name, {
        initial: { settings: kept, own },
      })
      handle.subscribe(() => {})
      // Вибране лишається цілим: інакше після F5 числа мовчки ширші.
      expect(handle.getSnapshot()).toMatchObject({
        ...{ settings: kept, own, ...waits },
      })
      handle.form()
      await settle()
      expect(sent).toHaveLength(0)
      handle.choose({ settings, own })
      handle.form()
      await settle()
      expect(sent.splice(0)).toHaveLength(1)
    }
  })
})

// Мутація: знявши відбір, зникле поле лишають у дереві — сервер йому відмовив би.
it("a gone field stands while its filter stops the report, and goes with it", async () => {
  const { store, sent } = await overCore()
  const { settings } = store.report(REPORT, "a").getSnapshot()
  const filters = [{ where: { attribute: id(6), op: "isNull" as const } }]
  const inside = {
    field: id(6),
    order: [{ by: id(5), direction: "asc" as const }],
  }
  const gone = { field: id(99), rows: [inside] }
  const of = (node: object) =>
    ({
      ...settings,
      parts: [{ rows: [node] }],
    }) as ReportSettings
  const handle = store.report(REPORT, "gone", {
    initial: { settings: of({ ...gone, filters }) },
  })
  handle.subscribe(() => {})
  expect(handle.getSnapshot()).toMatchObject({
    ...{ settings: of({ ...gone, filters }), gone: [id(99)] },
    ...{ stuck: filters, stuckAt: [["parts", 0, "rows", 0, "filters", 0]] },
  })
  // Інша зміна його не зачіпає.
  handle.choose({ settings: { ...of({ ...gone, filters }), period: YEAR } })
  handle.form()
  await settle()
  expect([sent.length, handle.getSnapshot().stuck]).toEqual([0, filters])
  handle.choose({ settings: of(gone) })
  expect(handle.getSnapshot()).toMatchObject({
    ...{ settings: of(inside), stuck: [] },
  })
  handle.form()
  await settle()
  expect(sent.at(-1)!.settings).toStrictEqual(of(inside))
})

// Поле з тими самими кроками — одне поле: рядком воно має бути одним усюди.
it("a path of a declared field is its id wherever the settings come in", async () => {
  const [dimension, own] = [id(70), id(6)]
  const entry = {
    ...REPORT,
    fields: [
      {
        ...{ id: own, name: "client" },
        from: [
          {
            ...{ source: REPORT.sources[0]!.id, attribute: "client" },
            dimension,
          },
        ],
      },
    ],
  }
  const by = (attribute: string, value: string) => [
    { where: { attribute, op: "eq" as const, value } },
  ]
  const { store, sent } = await overCore()
  const { settings } = store.report(entry, "plain").getSnapshot()
  const named = (ref: string) => ({
    settings: { ...settings, parts: [{ rows: [{ field: ref }] }] },
    off: by(ref, "off"),
    look: { screen: [ref] },
  })
  const handle = store.report(entry, "paths", {
    ...{ initial: named(dimension), fixed: by(dimension, "place") },
  })
  handle.subscribe(() => {})
  expect(handle.getSnapshot()).toMatchObject(named(own))
  handle.choose(named(dimension))
  expect(handle.getSnapshot()).toMatchObject(named(own))
  handle.form()
  await settle()
  expect(sent.at(-1)!.settings).toMatchObject({
    ...{ parts: named(own).settings.parts, filters: by(own, "place") },
  })
})

describe("the filters switched off", () => {
  const client = { id: id(6), name: "client", from: [] }
  const empty = (attribute: string) => ({
    where: { attribute, op: "isNull" as const },
  })
  const off = [empty(client.id)]

  it("stay with the report and are never sent", async () => {
    const h = await formed()
    const { settings } = h.handle.getSnapshot()
    h.handle.choose({ settings, off })
    expect(h.handle.getSnapshot()).toMatchObject({ off, status: "ready" })
    h.handle.form()
    await settle()
    expect(JSON.stringify(h.sent[1]!.settings)).not.toContain("isNull")
  })

  it("of a field that is gone are dropped alone", async () => {
    const { store } = await overCore()
    const { settings } = store.report(REPORT, "a").getSnapshot()
    const mine = { ...settings, period: YEAR }
    expect(
      store
        .report({ ...REPORT, fields: [client] }, "b", {
          initial: { settings: mine, off: [empty(id(99)), ...off] },
        })
        .getSnapshot()
    ).toMatchObject({ settings: mine, off })
  })
})

describe("the fixed filters of a place", () => {
  const fixed = [
    { where: { attribute: id(6), op: "in" as const, value: ["mine"] } },
  ]

  it("go with every request and are in what the numbers were formed with, never in the choice", async () => {
    const { store, sent } = await overCore()
    const handle = store.report(REPORT, "card", { fixed })
    handle.subscribe(() => {})
    const { settings } = handle.getSnapshot()
    const other = [{ where: { attribute: id(6), op: "isNull" as const } }]
    for (const [n, filters] of [undefined, other].entries()) {
      handle.choose({
        settings: { ...settings, ...(filters && { filters }) },
      })
      handle.form()
      await settle()
      expect(sent[n]!.settings.filters).toEqual([...fixed, ...(filters ?? [])])
      await sent[n]!.answer("1")
      const now = handle.getSnapshot()
      expect(now.status).toBe("ready")
      expect(now.settings.filters).toEqual(filters)
      expect(now.result!.applied.settings.filters).toContainEqual(fixed[0])
    }
  })

  // Назву екземпляра сторінка бере з адреси, а адресу можна скласти навмисно.
  it("another place with the same name is another report", async () => {
    const { store, sent } = await overCore()
    const page = store.report(REPORT, "card")
    const card = store.report(REPORT, "card", { fixed })
    expect(card).not.toBe(page)
    expect(store.report(REPORT, "card", { fixed: [...fixed] })).toBe(card)
    store.close(REPORT.id, "card")
    card.subscribe(() => {})
    card.form()
    await settle()
    expect(sent.at(-1)!.settings.filters).toEqual(fixed)
  })
})

describe("a report that may form itself", () => {
  it("is new until the first forming ends, with numbers or without; a cancelled one does not count", async () => {
    const { handle, sent, close } = await overCore()
    const isNew = () => handle.getSnapshot().isNew
    expect(isNew()).toBe(true)
    handle.form()
    await settle()
    close()
    expect(handle.getSnapshot().status).toBe("idle")
    expect(isNew()).toBe(true)
    handle.subscribe(() => {})
    handle.form()
    await settle()
    await sent.at(-1)!.fail({ code: "command.timeout" })
    // Зміна знімає відмову, але сам себе звіт після неї не формує.
    handle.choose({
      settings: { ...handle.getSnapshot().settings, period: YEAR },
    })
    expect(handle.getSnapshot().status).toBe("idle")
    expect(isNew()).toBe(false)
  })
})

describe("one report opened twice", () => {
  async function twice() {
    const h = await formed()
    const other = h.store.report(REPORT, "b")
    other.choose({
      settings: { ...other.getSnapshot().settings, period: YEAR },
    })
    other.form()
    await settle()
    return { ...h, other }
  }

  it("each has its own settings, request and numbers", async () => {
    const h = await twice()
    expect(h.sent[1]!.settings.period).toEqual(YEAR)
    expect(h.seen()).toEqual(["ready", "10"])
    // Нове формування першого не скасовує запиту другого.
    h.handle.form()
    await settle()
    await h.sent[1]!.answer("20")
    await h.sent[2]!.answer("11")
    expect([h.seen(), h.seen(h.other)]).toEqual([
      ["ready", "11"],
      ["ready", "20"],
    ])
    expect(h.store.report(REPORT, "b")).toBe(h.other)
  })

  it("a lost right clears both", async () => {
    const h = await twice()
    await h.sent[1]!.answer("20")
    await loseRows(h.core, h.fake)
    expect([h.seen(), h.seen(h.other)]).toEqual([
      ["cleared", null],
      ["cleared", null],
    ])
  })
})

describe("a refusal", () => {
  it.each([
    ["command.forbidden", null],
    ["command.unauthenticated", null],
    ["command.stale-client", null],
    ["command.invalid", "10"],
    ["command.unavailable", "10"],
  ] as const)("%s leaves %j of the numbers", async (code, left) => {
    const h = await formed()
    h.handle.form()
    await settle()
    await h.sent[1]!.fail({ code })
    expect(h.seen()).toEqual(["failed", left])
    expect(h.handle.getSnapshot().error).toEqual({ code })
  })

  it("belongs to the settings it refused: after a change the numbers are only old", async () => {
    const h = await formed()
    h.handle.form()
    await settle()
    await h.sent[1]!.fail({ code: "command.timeout" })
    const { settings } = h.handle.getSnapshot()
    h.handle.choose({ settings: { ...settings, period: YEAR } })
    expect(h.seen()).toEqual(["settings-changed", "10"])
    expect(h.handle.getSnapshot().error).toBeUndefined()
  })

  it("no answer in time is a timeout, and a late answer changes nothing", async () => {
    const h = await formed()
    h.handle.form()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.seen()).toEqual(["failed", "10"])
    expect(h.handle.getSnapshot().error).toEqual({ code: "command.timeout" })
    expect(h.sent[1]!.signal.aborted).toBe(true)
    await h.sent[1]!.answer("99")
    expect(h.seen()).toEqual(["failed", "10"])
  })
})

describe("forming", () => {
  it("starts empty with the first declared variant and sends nothing", async () => {
    const h = await overCore()
    expect(h.seen()).toEqual(["idle", null])
    expect(h.handle.getSnapshot().settings).toEqual({
      variant: id(4),
      period: { named: "thisMonth" },
      parts: [{ rows: [] }],
      measures: [id(5)],
    })
    expect(h.sent).toEqual([])
  })

  it("changed settings mark the numbers and wait for the person", async () => {
    const h = await formed()
    const before = h.handle.getSnapshot().settings
    h.handle.choose({ settings: { ...before, period: YEAR } })
    // Зміна даних регістра теж не привід формувати.
    h.fake.setRegisterRows(STOCK, "movements", [])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.seen()).toEqual(["settings-changed", "10"])
    expect(h.sent).toHaveLength(1)
    h.handle.choose({ settings: { ...before } })
    expect(h.seen()).toEqual(["ready", "10"])
  })

  it("settings changed during the forming do not pass for the formed ones", async () => {
    const h = await overCore()
    h.handle.form()
    h.handle.choose({
      settings: { ...h.handle.getSnapshot().settings, period: YEAR },
    })
    await settle()
    expect(h.sent[0]!.settings.period).toEqual({ named: "thisMonth" })
    await h.sent[0]!.answer("10")
    expect(h.seen()).toEqual(["settings-changed", "10"])
  })

  it("a new forming cancels the previous one, whose answer comes last", async () => {
    const h = await overCore()
    h.handle.form()
    await settle()
    h.handle.form()
    await settle()
    expect(h.sent.map(({ signal }) => signal.aborted)).toEqual([true, false])
    await h.sent[1]!.answer("new")
    await h.sent[0]!.answer("old")
    expect(h.seen()).toEqual(["ready", "new"])
  })

  it("the closed screen cancels the forming and keeps the numbers before it", async () => {
    const h = await formed()
    h.handle.form()
    await settle()
    h.close()
    expect(h.sent[1]!.signal.aborted).toBe(true)
    await h.sent[1]!.answer("99")
    expect(h.seen()).toEqual(["ready", "10"])
  })
})

describe("the right to use a report", () => {
  const USE = { object: "stock_flow", action: "use" }
  const ask = async (...rows: Parameters<typeof rightsOf>) => {
    const h = harness({
      reportLabels: new Map([["Report.Flow", "stock_flow"]]),
    })
    grant(h.fake, snapshotOf([readRow(S), stockRow(), ...rows]))
    const before = h.core.can("use", "Report.Flow")
    h.core.requestRights()
    await settle()
    return [before, h.core.can("use", "Report.Flow", { scope: T })]
  }

  it("is refused only without a single row of the right, whatever the scope", async () => {
    const [before, without] = await ask()
    expect(before).toMatchObject({ answer: "unknown", cause: "snapshot" })
    expect(without).toEqual({ answer: false })
    const server = { answer: "unknown", cause: "server" }
    expect((await ask(readRow(S, USE)))[1]).toEqual(server)
  })
})

describe("the right to read a register", () => {
  const server = { answer: "unknown", cause: "server" }
  const loaded = async (...rows: Parameters<typeof rightsOf>) => {
    const h = harness()
    grant(h.fake, rightsOf(...rows))
    const before = h.core.can("read", STOCK, { scope: S })
    h.core.requestRights()
    await settle()
    return { core: h.core, before }
  }

  it("waits for the snapshot, then follows its rows in the asked scope", async () => {
    const { core, before } = await loaded(stockRow())
    expect(before).toMatchObject({ answer: "unknown", cause: "snapshot" })
    expect(core.can("read", STOCK, { scope: S })).toEqual(server)
    expect(core.can("read", STOCK, { scope: T })).toEqual({ answer: false })
    expect(core.can("read", STOCK)).toEqual(server)
  })

  // `write` судять рядки знімка (`register-write.test.ts`), решту — база.
  it("another action is the server's decision, without a row too", async () => {
    const { core } = await loaded()
    expect(core.can("read", STOCK, { scope: S })).toEqual({ answer: false })
    expect(core.can("append", STOCK, { scope: S })).toEqual(server)
  })
})

describe("the look of the person", () => {
  const GREEN = {
    view: { palette: "green", layout: "steps", total: "top" },
  } as const
  const looks = ({ handle }: ReturnType<typeof reports>) => {
    const { status, look, resultLook } = handle.getSnapshot()
    return [status, look, resultLook]
  }

  it("alone is seen at once and asks for nothing; it never goes to the server", async () => {
    const h = await formed()
    const { settings } = h.handle.getSnapshot()
    h.handle.choose({ settings, look: GREEN })
    expect(looks(h)).toEqual(["ready", GREEN, GREEN])
    expect(h.sent).toHaveLength(1)
    h.handle.form()
    await settle()
    expect(h.sent[1]!.settings).toEqual(settings)
    expect(h.sent[1]!.settings).not.toHaveProperty("look")
    await h.sent[1]!.answer("11")
    expect(looks(h)).toEqual(["ready", GREEN, GREEN])
  })

  it("chosen with other settings waits for the forming", async () => {
    const h = await formed()
    const { settings } = h.handle.getSnapshot()
    const next = { ...settings, period: YEAR }
    h.handle.choose({ settings: next, look: GREEN })
    expect(looks(h)).toEqual(["settings-changed", GREEN, undefined])
    h.handle.form()
    await settle()
    expect(looks(h)).toEqual(["running", GREEN, undefined])
    await h.sent[1]!.answer("11")
    expect(looks(h)).toEqual(["ready", GREEN, GREEN])
  })

  it("for other settings leaves the old numbers alone; «restyle» changes only them", async () => {
    const h = await formed()
    const { settings } = h.handle.getSnapshot()
    const next = { ...settings, period: YEAR }
    h.handle.choose({ settings: next })
    h.handle.choose({ settings: next, look: GREEN })
    expect(looks(h)).toEqual(["settings-changed", GREEN, undefined])
    h.handle.restyle({ format: [] })
    expect(looks(h)).toEqual(["settings-changed", GREEN, { format: [] }])
    // Правила таблиці живуть у налаштуваннях чисел: вибраного вони не чіпають.
    const shown = h.handle.getSnapshot().resultSettings!
    const styled = { ...shown, parts: shown.parts.map((one) => ({ ...one })) }
    h.handle.restyle({ format: [] }, styled)
    expect(h.handle.getSnapshot().resultSettings).toBe(styled)
    expect(h.handle.getSnapshot().settings).toEqual(next)
    h.handle.form()
    await settle()
    // Числа в дорозі сформовано вже для вибраного: вигляд, змінений тим часом, їхній.
    h.handle.choose({ settings: next })
    await h.sent[1]!.answer("11")
    expect(looks(h)).toEqual(["ready", undefined, undefined])
  })

  it("alone leaves a refusal: it is still about these settings", async () => {
    const h = await formed()
    h.handle.form()
    await settle()
    await h.sent[1]!.fail({ code: "command.timeout" })
    const { settings } = h.handle.getSnapshot()
    h.handle.choose({ settings, look: GREEN })
    expect(looks(h)).toEqual(["failed", GREEN, GREEN])
  })
})
