// @vitest-environment jsdom
import { act, cleanup, fireEvent } from "@testing-library/react"
import { createElement, useState, type ReactElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  reportVariantSettings,
  standardElementId,
  type ReportSettings,
} from "simetra/model"
import { SelectedScopeProvider, type OpenReportStart } from "simetra/ui"
import { ok, SUBJECT } from "../../data/__tests__/support"
import { S, key, settle } from "../../data/store/__tests__/core-support"
import { createTestRuntime } from "../../data/store/testing/test-runtime"
import { en } from "../../ui/model/messages"
import { AppFrame } from "../frame/app-frame"
import { HOURS, REPORT, framed, withUse } from "./frame.support"

// Звіти у «Відкритих» над справжнім рантаймом, роутером і сховищем браузера.

beforeEach(() => {
  localStorage.clear()
  vi.spyOn(window, "scrollTo").mockReturnValue()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

type Framed = Awaited<ReturnType<typeof framed>>
const start = (
  initial: string,
  frame?: NonNullable<Parameters<typeof framed>[0]>["frame"]
) =>
  framed({
    ...(frame === undefined ? {} : { frame }),
    ...{ initial, report: true, before: withUse },
    menu: { Root: ["Work"], Work: [{ type: "object", object: REPORT.id }] },
  })
const step = (run: () => unknown) =>
  act(async () => {
    run()
    await settle()
  })
const open = (o: Framed) =>
  o
    .all('[data-region="frame-open"] .simetra-frame-item__text')
    .map((node) => node.textContent)
const viewOf = (o: Framed) =>
  (o.router.state.location.search as { view?: string }).view
const press = (o: Framed, selector: string) =>
  step(() => fireEvent.click(o.one(selector)!))
const close = (o: Framed, view: string) =>
  press(
    o,
    `[data-region="frame-open"] li:has([data-key="${view}"]) [data-action="remove-record"]`
  )
/** Стан показаного звіту. */
const status = (o: Framed) => o.one('[data-region="report"]')!.dataset.status
/** Стан екземпляра, як його бачить людина, що прийшла за його адресою. */
const statusAt = async (o: Framed, view: string) => {
  await o.go(`/hours?view=${view}`)
  return status(o)
}
const pressed = (o: Framed) =>
  o.one('[data-region="report"] [aria-pressed="true"]')!.textContent
const answer = (settings: ReportSettings) =>
  ok({
    applied: {
      ...{ report: REPORT.id, readHash: REPORT.readHash, settings },
      ...{ period: { from: null, to: null }, scopes: [] },
      formedAt: "2026-12-27T10:00:00Z",
    },
    parts: [
      {
        columns: [],
        rows: [{ node: [], key: [], cells: [] }],
      },
    ],
  })
/** Вибір варіанта формує звіт. */
async function choose(o: Framed, name: "All" | "Mine") {
  const variant = REPORT.variants.find((one) => one.name === name)!
  o.wire.replies.push(answer(reportVariantSettings(variant)))
  await press(o, `[data-variant-id="${variant.id}"]`)
}
async function openAgain(o: Framed) {
  await press(o, '[data-region="report"] [data-action="more"]')
  const item = document.querySelector('[data-do="openAgain"]')!
  await step(() => fireEvent.click(item))
  await step(() => new Promise((done) => setTimeout(done)))
}

describe("an open report", () => {
  it("takes its own address, stands among the open pages and is found from the menu", async () => {
    const o = await start("/hours")
    const view = viewOf(o)!
    expect(open(o)).toEqual(["Hours by task"])
    // Ключ став на місце адреси без нього: «Назад» не веде на неї.
    expect(o.router.history.length).toBe(1)
    await o.go(`/tasks/${key(1)}`)
    await o.go("/hours")
    expect(viewOf(o)).toBe(view)
    expect(open(o)).toEqual(["Hours by task", "t1"])
  })

  it("the next visit of the browser brings back the settings and no numbers", async () => {
    const o = await start("/hours")
    await choose(o, "Mine")
    const view = viewOf(o)!
    expect(status(o)).toBe("ready")
    cleanup()
    const again = await start(`/hours?view=${view}`)
    expect(pressed(again)).toBe("Mine")
    expect(status(again)).toBe("idle")
    expect(again.one('[data-region="report"]')!.textContent).toContain(
      en["report.idle"]
    )
  })

  it("an address of another device opens a new one with the first variant", async () => {
    const o = await start("/hours")
    await choose(o, "Mine")
    await o.go("/hours?view=from-a-colleague")
    expect(viewOf(o)).toBe("from-a-colleague")
    expect(pressed(o)).toBe("All")
    expect(open(o)).toHaveLength(2)
  })

  it("«Open once more» copies the settings to a page of its own, and the names tell them apart", async () => {
    const o = await start("/hours")
    await choose(o, "Mine")
    const first = viewOf(o)!
    await openAgain(o)
    const second = viewOf(o)!
    expect(second).not.toBe(first)
    expect(pressed(o)).toBe("Mine")
    expect(status(o)).toBe("idle")
    // Той самий варіант: різнить період, і він стоїть першим.
    expect(open(o)).toEqual([
      expect.stringMatching(/^\d\d-\d\d – \d\d-\d\d · Hours by task$/),
      expect.stringMatching(/^\d\d-\d\d – \d\d-\d\d · Hours by task$/),
    ])
    const link = o.one('[data-region="frame-open"] a')!
    expect(link.title).toMatch(
      /^Hours by task · Mine · \d{4}-\d\d-\d\d – \d{4}-\d\d-\d\d$/
    )
    expect(link.getAttribute("aria-label")).toBe(link.title)
    await choose(o, "All")
    expect(open(o)).toEqual(["Mine · Hours by task", "All · Hours by task"])
    await step(() => o.router.history.back())
    expect(viewOf(o)).toBe(first)
    expect(status(o)).toBe("ready")
  })
})

describe("what stays as it was", () => {
  it("a card opened after a report is written again", async () => {
    const o = await start(`/tasks/${key(1)}`)
    // Адреса одразу з ключем: через саму `/hours` пам'ять відвідин скинулась би.
    await o.go("/hours?view=kept")
    await close(o, key(1))
    await o.go(`/tasks/${key(1)}`)
    await o.go("/")
    expect(open(o)).toEqual(["Hours by task", "t1"])
  })

  it("a press on the menu item of the shown report neither stops the forming nor adds a step", async () => {
    const o = await start("/hours")
    const view = viewOf(o)!
    o.wire.hold = true
    await press(o, '[data-region="report"] [data-action="form"]')
    const steps = o.router.history.length
    await press(o, `[data-region="frame-menu"] [data-object="${HOURS}"]`)
    expect(viewOf(o)).toBe(view)
    expect(status(o)).toBe("running")
    expect(o.router.history.length).toBe(steps)
  })

  it("a change of the scope under a report does not put it into the list of the other scope", async () => {
    let select: (scope: string) => void = () => {}
    const Scoped = (props: { children: ReactElement }) => {
      const [org, setOrg] = useState(S)
      select = setOrg
      return createElement(
        SelectedScopeProvider,
        { value: { org } },
        props.children
      )
    }
    const o = await start("/hours", (frame, page) =>
      createElement(
        Scoped,
        null,
        createElement(
          AppFrame,
          { frame, onSignOut: () => Promise.resolve({ ok: true }) },
          page
        ) as never
      )
    )
    await choose(o, "Mine")
    await step(() => select("00000000-0000-4000-8000-0000000000b2"))
    expect(open(o)).toEqual(["Hours by task"])
    expect(pressed(o)).toBe("Mine")
    await o.go("/")
    expect(open(o)).toEqual([])
    await step(() => select(S))
    expect(open(o)).toEqual(["Hours by task"])
  })
})

describe("a closed report", () => {
  it("loses its numbers: closed here and in another tab", async () => {
    const o = await start("/hours")
    await choose(o, "Mine")
    const view = viewOf(o)!
    await o.go("/")
    expect(await statusAt(o, view)).toBe("ready")
    await o.go("/")
    await close(o, view)
    expect(open(o)).toEqual([])
    expect(await statusAt(o, view)).toBe("idle")

    await o.go("/hours")
    await choose(o, "Mine")
    const next = viewOf(o)!
    await o.go("/")
    const name = Object.keys(localStorage).find((one) =>
      one.startsWith(`simetra:openPages:${SUBJECT}`)
    )!
    localStorage.removeItem(name)
    await step(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: name }))
    )
    expect(await statusAt(o, next)).toBe("idle")
  })

  it("on the screen cancels the request and goes to the neighbour", async () => {
    const o = await start(`/tasks/${key(1)}`)
    await o.go("/hours")
    const view = viewOf(o)!
    o.wire.hold = true
    await press(o, '[data-region="report"] [data-action="form"]')
    expect(status(o)).toBe("running")
    await close(o, view)
    o.wire.release()
    await step(() => undefined)
    expect(o.router.state.location.pathname).toBe(`/tasks/${key(1)}`)
    expect(open(o)).toEqual(["t1"])
    expect(await statusAt(o, view)).toBe("idle")
  })

  it("in another tab stays on the screen, and is gone when the person leaves", async () => {
    const o = await start("/hours")
    await choose(o, "Mine")
    const view = viewOf(o)!
    const name = Object.keys(localStorage).find((one) =>
      one.startsWith(`simetra:openPages:${SUBJECT}`)
    )!
    localStorage.removeItem(name)
    await step(() =>
      window.dispatchEvent(new StorageEvent("storage", { key: name }))
    )
    expect(status(o)).toBe("ready")
    expect(open(o)).toEqual(["Hours by task"])
    await o.go("/")
    expect(open(o)).toEqual([])
    expect(await statusAt(o, view)).toBe("idle")
  })
})

describe("a report opened from a cell", () => {
  const TASK_FIELD = REPORT.fields[0]!.id
  const drilled = (n: number, over: Partial<ReportSettings> = {}) => ({
    ...reportVariantSettings(REPORT.variants[1]!),
    period: { from: "2026-03-01", to: "2026-03-31" },
    filters: [
      { where: { attribute: TASK_FIELD, op: "eq" as const, value: key(n) } },
    ],
    ...over,
  })
  const go = (
    o: Framed,
    settings: ReportSettings,
    over: Partial<OpenReportStart> = {}
  ) =>
    step(() =>
      o.navigation.openReport(HOURS)!({
        ...{ subject: SUBJECT, choice: { settings }, form: true },
        ...{ derived: true, ...over },
      })
    )
  const stateOf = (o: Framed) => JSON.stringify(o.router.state.location.state)
  const chosen = () =>
    Object.entries(localStorage).find(([name]) =>
      name.startsWith(`simetra:openPages:${SUBJECT}`)
    )![1] as string

  it("forms itself with its settings once; the address and the history hold none", async () => {
    const o = await start("/hours")
    const parent = viewOf(o)!
    await choose(o, "Mine")
    o.wire.replies.push(answer(drilled(1)))
    await go(o, drilled(1))
    const view = viewOf(o)!
    expect(status(o)).toBe("ready")
    expect(o.router.state.location.search).toEqual({ view })
    expect(stateOf(o)).not.toContain(key(1))
    expect(chosen()).toContain(key(1))
    await step(() => o.router.history.back())
    expect(viewOf(o)).toBe(parent)
    expect(status(o)).toBe("ready")
    await step(() => o.router.history.forward())
    expect(status(o)).toBe("ready")
    cleanup()
    // Нова вкладка: налаштування є, а чисел ніхто не просив.
    const again = await start(`/hours?view=${view}`)
    expect(status(again)).toBe("idle")
    expect(chosen()).toContain(key(1))
  })

  it("the menu leads to the report itself; twins are told apart by their record", async () => {
    const o = await start("/hours")
    const parent = viewOf(o)!
    const byTask = {
      parts: [{ rows: [{ field: TASK_FIELD }] }],
    }
    await go(o, drilled(1, byTask), { form: false })
    expect(open(o)).toEqual(["All · Hours by task", "Task · Hours by task"])
    await go(o, drilled(2, byTask), { form: false })
    expect(open(o).slice(1)).toEqual(["t1 · Task", "t2 · Task"])
    await openAgain(o)
    await o.go("/")
    await o.go("/hours")
    expect(viewOf(o)).toBe(parent)
  })

  // Мутація: назву дає лише перше поле рядка — дві розшифровки звались би однаково.
  it("is named by every field of its row", async () => {
    const o = await start("/hours")
    const recorder = standardElementId(REPORT.id, { logicalName: "recorder" })
    const rows = [{ field: recorder, with: [{ field: TASK_FIELD }] }]
    await go(o, drilled(1, { parts: [{ rows }] }), { form: false })
    expect(open(o)).toEqual([
      ...["All · Hours by task", "Document, Task · Hours by task"],
    ])
  })

  it("settings of another person in the history of the tab are dropped", async () => {
    const o = await start("/hours")
    await go(o, drilled(1), { subject: "someone else" })
    expect(pressed(o)).toBe("All")
    expect(status(o)).toBe("idle")
    expect(stateOf(o)).not.toContain(key(1))
    expect(chosen()).not.toContain(key(1))
  })

  it("another person under the open page gets neither the settings nor a trace of them", async () => {
    const o = await start("/hours")
    await go(o, drilled(1), { form: false })
    const other = "00000000-0000-4000-8000-0000000000b9"
    const { runtime } = createTestRuntime({
      ...{ fake: o.fake, catalog: o.catalog },
      create: (options) => o.app.createRuntime({ ...options, subject: other }),
    })
    await step(() => o.holder.replace(runtime))
    expect(pressed(o)).toBe("All")
    const theirs = Object.entries(localStorage).filter(([name]) =>
      name.includes(other)
    )
    expect(theirs).not.toEqual([])
    expect(JSON.stringify(theirs)).not.toContain(key(1))
  })

  it("a filter the report cannot take any more is not dropped in silence", async () => {
    const o = await start("/hours")
    // Надісланий запит лишив би стан `running`.
    o.wire.hold = true
    const gone = { attribute: "00000000-0000-4000-8000-000000000999" }
    await go(o, drilled(1, { filters: [{ where: { ...gone, op: "isNull" } }] }))
    expect(status(o)).toBe("idle")
    expect(o.one('[data-region="report"]')!.textContent).toContain(
      en["report.stuck"]
    )
  })

  it("without the right it is not kept anywhere", async () => {
    const o = await framed({ initial: "/", report: true })
    await go(o, drilled(1))
    expect(stateOf(o)).not.toContain(key(1))
    await o.go("/")
    expect(open(o)).toEqual([])
    expect(JSON.stringify(localStorage)).not.toContain(key(1))
  })
})

describe("the settings window over a report", () => {
  const isOpen = () =>
    document.querySelector('[data-region="report-settings"]') !== null
  const settings = async (o: Framed) => {
    await press(o, '[data-region="report"] [data-action="settings"]')
    await step(() => new Promise((done) => setTimeout(done)))
  }
  const back = async (o: Framed) => {
    await step(() => o.router.history.back())
    await step(() => new Promise((done) => setTimeout(done)))
  }
  const inWindow = (name: string) => {
    const window = document.querySelector('[data-region="report-settings"]')!
    return [...window.querySelectorAll("button")].find(
      (one) => one.textContent === name || one.ariaLabel === name
    )!
  }
  const change = async () => {
    await step(() => fireEvent.click(inWindow(en["report.look"])))
    await step(() =>
      fireEvent.click(
        document.querySelector('.simetra-settings input[value="green"]')!
      )
    )
  }
  it("«Back» closes the window, the report and its address stay", async () => {
    const o = await start("/")
    await o.go("/hours")
    const view = viewOf(o)
    await settings(o)
    expect(isOpen()).toBe(true)
    expect(viewOf(o)).toBe(view)
    await back(o)
    expect(isOpen()).toBe(false)
    expect(viewOf(o)).toBe(view)
    await back(o)
    expect(o.router.state.location.pathname).toBe("/")
  })

  // Питання про зміни на «Назад» — у e2e `report.spec`: історія в пам'яті
  // сторожів тут не питає.
  it("after «Form» one «Back» leaves the report, and the look is kept for the next visit", async () => {
    const o = await start("/")
    await o.go("/hours")
    const view = viewOf(o)!
    await settings(o)
    await change()
    o.wire.replies.push(answer(reportVariantSettings(REPORT.variants[0]!)))
    await step(() => fireEvent.click(inWindow(en["report.form"])))
    expect(isOpen()).toBe(false)
    expect(status(o)).toBe("ready")
    await back(o)
    expect(o.router.state.location.pathname).toBe("/")
    cleanup()
    const again = await start(`/hours?view=${view}`)
    expect(pressed(again)).toBe(en["report.changedVariant"])
  })

  it("a page load opens no window, whatever the history says", async () => {
    const o = await start("/hours")
    await settings(o)
    const { state, href } = o.router.state.location
    cleanup()
    const again = await start("/")
    await step(
      () =>
        void again.router.navigate({ to: href, state: { ...state } } as never)
    )
    expect(status(again)).toBe("idle")
    expect(isOpen()).toBe(false)
  })
})

it("a report without the right leaves no trace", async () => {
  const o = await framed({ initial: "/hours", report: true })
  expect(o.one('[data-region="report"] [data-action="more"]')).toBeNull()
  await o.go("/")
  expect(open(o)).toEqual([])
})
