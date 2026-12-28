// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { createElement } from "react"
import {
  createDataRuntime,
  createRuntimeHolder,
  type RuntimeHolder,
} from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntryReport,
  DataResponse,
  ReportResultPart,
  ReportSettings,
  WireReportRequest,
} from "simetra/model"
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  SUBJECT,
  clientCatalog,
  failed,
  ok,
} from "../../../data/__tests__/support"
import { OBJECTS, settle } from "../../../data/store/__tests__/core-support"
import { named } from "../../../data/store/__tests__/result-support"
import {
  RECORDER_ID,
  catalogEntry,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { en } from "../../model/messages"
import { NavigationProvider } from "../../navigation"
import { ReportHost } from "../report-host"
import {
  CLIENT,
  PRODUCT,
  QUANTITY,
  REPORT,
  STORE,
  catalog,
  part,
  registerOf,
} from "./sheet-examples"

/*
 * Екран звіту над справжнім рантаймом: що надіслано, чиї числа й чому їх немає.
 * Стани сховища — `data/store/__tests__/report-store.test.ts`, клітинки — тести
 * аркуша.
 */

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const variant = (
  n: number,
  name: string,
  fields: string[],
  over: Partial<CatalogEntryReport["variants"][number]> = {}
): CatalogEntryReport["variants"][number] => ({
  ...{ id: id(n), name, title: { en: name } },
  period: { from: "2026-12-01", to: "2026-12-31" },
  parts: [{ rows: [{ groups: fields.map((field) => ({ field })) }] }],
  ...{ measures: [QUANTITY], screen: [], format: [] },
  view: { palette: "blue", layout: "steps", total: "bottom" },
  ...over,
})
const BY_CLIENT = variant(101, "By client", [CLIENT, PRODUCT])
const BY_PRODUCT = variant(102, "By product", [PRODUCT], {
  view: { palette: "green", layout: "steps", total: "top" },
  filters: [
    {
      where: {
        and: [
          { attribute: STORE, op: "in", value: ["North", "South"] },
          { not: { attribute: STORE, op: "startsWith", value: "W" } },
        ],
      },
    },
  ],
})
const ENTRY = { ...REPORT, variants: [BY_CLIENT, BY_PRODUCT] }

const answer = (
  settings: ReportSettings,
  result: ReportResultPart,
  scopes: { source: string; ids: string[] }[] = []
) =>
  ok({
    applied: {
      ...{ report: ENTRY.id, readHash: ENTRY.readHash, settings, scopes },
      // Грудень у Києві: дні в поясі сервера були б іншими.
      period: {
        from: "2026-11-30T22:00:00.000000Z",
        to: "2026-12-31T21:59:59.999999Z",
      },
      formedAt: "2026-12-27T10:00:00Z",
    },
    parts: [result],
  })

/** Довідник із представленням: лише такий запис форма вміє вибрати. */
const TARGET = catalogEntry({
  ...{ id: id(43), kind: "Catalog", name: "Buyer", kindLabel: "buyer" },
  presentation: { attribute: "title" },
})
const RUNTIME_OBJECTS = [
  TARGET,
  ...OBJECTS,
  catalogEntry({
    ...{ id: RECORDER_ID, kind: "Document", name: "Doc", kindLabel: "doc" },
  }),
]
let holder: RuntimeHolder
let sent: {
  settings: ReportSettings
  answer(response: DataResponse): Promise<void>
}[]
const flush = () => act(async () => void (await settle()))

beforeAll(() => {
  // Без висоти області віртуалізатор рядків не малює.
  for (const name of ["clientHeight", "offsetHeight"])
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.scroll === "sheet" ? 540 : 0
      },
    })
})
beforeEach(() => {
  sent = []
  holder = createRuntimeHolder()
})
afterEach(() => {
  cleanup()
  holder.current()?.dispose()
})

function open(
  entry: CatalogEntryReport = ENTRY,
  registers = [...catalog.registerById.values()]
) {
  const whole = {
    ...clientCatalog(),
    timezone: "Europe/Kyiv",
    objects: [...catalog.byId.values(), TARGET],
    registers,
    reports: [entry],
  }
  holder.replace(
    createDataRuntime({
      // Прикладу аркуша бракує колонок, без яких рантайм каталогу не прийме.
      catalog: { ...whole, objects: RUNTIME_OBJECTS, registers: [named] },
      transport: ({ request }) =>
        new Promise((resolve) => {
          if (request.type !== "report") return resolve(ok(null))
          sent.push({
            settings: (request as WireReportRequest).settings,
            answer: (response) => (resolve(response), flush()),
          })
        }),
      ...{ subject: SUBJECT, log: () => {} },
    })
  )
  const adapter = {
    ...{
      openCard: () => {},
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
    },
    ...{ useExitGuard: () => {}, leave: (go: () => void) => go() },
    useLeaving: () => false,
  }
  const view = render(
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        DataRuntimeProvider,
        { holder },
        createElement(
          CatalogProvider,
          { catalog: whole },
          createElement(
            NavigationProvider,
            { adapter },
            createElement(ReportHost, { report: "Report.Sales" })
          )
        )
      )
    )
  )
  const region = view.container.querySelector<HTMLElement>(
    '[data-region="report"]'
  )!
  return {
    region,
    text: () => region.textContent,
    rows: () => region.querySelectorAll("[data-row-key]").length,
    form: async () => {
      fireEvent.click(region.querySelector('[data-action="form"]')!)
      await flush()
    },
    variant: (name: string) =>
      within(region).getByRole("button", { name, hidden: true }),
    date: (label: string) =>
      within(region).getByLabelText<HTMLInputElement>(label),
  }
}
const byClient = () => part([[CLIENT, PRODUCT]], [], [QUANTITY]).result
const byProduct = () => part([[PRODUCT]], [], [QUANTITY]).result

async function formed() {
  const o = open()
  await o.form()
  await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
  expect(o.rows()).toBe(7)
  return o
}

describe("the way to the numbers", () => {
  it("sends nothing until «Form», then shows the numbers with the days of the project", async () => {
    const o = open()
    await flush()
    expect(sent).toEqual([])
    expect(o.region.querySelector("h1")!.textContent).toBe("Sales")
    expect(o.text()).toContain(en["report.idle"])
    await o.form()
    expect(o.text()).toContain(en["report.forming"])
    await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
    expect(o.region.querySelector("dl")!.textContent).toBe(
      "Period2026-12-01 – 2026-12-31Formed2026-12-27 12:00"
    )
    expect(o.rows()).toBe(7)
  })

  // Корінь виду скоупу тримає чужа таблиця: назв немає, а звуження є.
  it("says that the numbers cover only the scopes of the person", async () => {
    const o = open()
    await o.form()
    const scopes = [{ source: id(2), ids: [id(901), id(902)] }]
    await sent[0]!.answer(answer(sent[0]!.settings, byClient(), scopes))
    expect(o.region.querySelector("dl")!.textContent).toContain(
      `${en["report.scope"]}${en["report.scopePart"]} (2)`
    )
  })

  it("a changed period keeps the old numbers under the band and waits for «Form»", async () => {
    const o = await formed()
    fireEvent.change(o.date("From"), { target: { value: "2026-12-10" } })
    fireEvent.blur(o.date("From"))
    await flush()
    expect(o.text()).toContain(en["report.changed"])
    expect(o.rows()).toBe(7)
    expect(sent).toHaveLength(1)
    await o.form()
    expect(sent[1]!.settings.period).toEqual({
      ...{ from: "2026-12-10", to: "2026-12-31" },
    })
  })

  it("an unfinished date is not formed with the period before it", async () => {
    const o = open()
    fireEvent.change(o.date("From"), { target: { value: "2026-12-" } })
    await o.form()
    expect(sent).toEqual([])
  })
})

describe("the variants", () => {
  it("a choice marks the variant and forms it; the old numbers keep their own look", async () => {
    const o = await formed()
    const marked = () =>
      [
        ...o.region.querySelectorAll('[data-variant-id][aria-pressed="true"]'),
      ].map((one) => one.textContent)
    const palette = () =>
      o.region.querySelector("[data-palette]")!.getAttribute("data-palette")
    expect(marked()).toEqual(["By client"])
    fireEvent.click(o.variant("By product"))
    await flush()
    expect(marked()).toEqual(["By product"])
    expect(o.region.querySelector("h1")!.textContent).toBe("Sales")
    expect(sent[1]!.settings).toMatchObject({
      ...{ variant: BY_PRODUCT.id, parts: BY_PRODUCT.parts },
    })
    expect(palette()).toBe("blue")
    expect(o.region.querySelector("thead")!.textContent).toContain("Client")
    await sent[1]!.answer(answer(sent[1]!.settings, byProduct()))
    expect(palette()).toBe("green")
    expect(o.region.querySelector("thead")!.textContent).not.toContain("Client")
    // Числа звужено самим варіантом: про це сказано словами.
    expect(o.region.querySelector("dl")!.textContent).toContain(
      "FilterStore one of North, South and not (Store starts with W)"
    )
  })

  it("a press on the chosen variant keeps the changed period", async () => {
    const o = await formed()
    fireEvent.change(o.date("From"), { target: { value: "2026-12-10" } })
    fireEvent.blur(o.date("From"))
    fireEvent.click(o.variant("By client"))
    await flush()
    expect(sent).toHaveLength(1)
    expect(o.date("From").value).toBe("2026-12-10")
  })

  // В обох варіантів той самий період, тож сам пікер набраного не скинув би.
  it("a choice drops an unfinished date, and «Form» works again", async () => {
    const o = open()
    fireEvent.change(o.date("From"), { target: { value: "2026-12-" } })
    fireEvent.click(o.variant("By product"))
    await flush()
    expect(o.date("From").value).toBe("2026-12-01")
    await sent[0]!.answer(answer(sent[0]!.settings, byProduct()))
    await o.form()
    expect(sent).toHaveLength(2)
  })

  it("the strip has the variant in a list over the sheet", () => {
    const o = open({ ...ENTRY, quickSettings: "strip" })
    expect(o.region.dataset.quick).toBe("strip")
    expect(
      screen.getByRole("combobox", { name: en["report.variant"], hidden: true })
        .textContent
    ).toContain("By client")
  })
})

describe("the filters on the screen", () => {
  const NORTH = {
    where: { attribute: STORE, op: "eq" as const, value: "North" },
  }
  const NOT_WEST = {
    where: { attribute: STORE, op: "ne" as const, value: "West" },
  }
  const FILTERED = {
    ...ENTRY,
    variants: [
      { ...BY_CLIENT, screen: [STORE], filters: [NOT_WEST, NORTH] },
      { ...BY_PRODUCT, screen: [STORE] },
    ],
  }
  const row = (o: ReturnType<typeof open>) => ({
    mark: () =>
      o.region.querySelector<HTMLInputElement>(
        `[data-field-id="${STORE}"] input`
      )!,
    value: () =>
      o.region.querySelector<HTMLElement>(`[data-field-id="${STORE}"] button`)!,
  })
  const marked = (o: ReturnType<typeof open>) =>
    [
      ...o.region.querySelectorAll('[data-variant-id][aria-pressed="true"]'),
    ].map((one) => one.textContent)
  async function opened() {
    const o = open(FILTERED)
    await o.form()
    await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
    return { ...o, ...row(o), marked: () => marked(o) }
  }
  async function enter(o: Awaited<ReturnType<typeof opened>>, text: string) {
    fireEvent.click(o.value())
    await flush()
    const form = document.querySelector<HTMLElement>(".simetra-condition")!
    fireEvent.change(within(form).getByLabelText("Store"), {
      target: { value: text },
    })
    fireEvent.submit(form)
    await flush()
  }

  it("a changed one keeps the old numbers and the filters no row shows", async () => {
    const o = await opened()
    expect(o.value().textContent).toBe("Store: North")
    expect(o.marked()).toEqual(["By client"])
    await enter(o, "South")
    expect(o.value().textContent).toBe("Store: South")
    expect(sent).toHaveLength(1)
    expect(o.text()).toContain(en["report.changed"])
    expect(o.marked()).toEqual([en["report.changedVariant"]])
    await o.form()
    expect(sent[1]!.settings.filters).toEqual([
      NOT_WEST,
      { where: { attribute: STORE, op: "eq", value: "South" } },
    ])
  })

  it("switched off keeps its value, is not sent, and on again changes nothing", async () => {
    const o = await opened()
    fireEvent.click(o.mark())
    await flush()
    expect(o.mark().checked).toBe(false)
    expect(o.value().textContent).toBe("Store: North")
    await o.form()
    expect(sent[1]!.settings.filters).toEqual([NOT_WEST])
    await sent[1]!.answer(answer(sent[1]!.settings, byClient()))
    fireEvent.click(o.mark())
    await o.form()
    expect(sent[2]!.settings).toEqual(sent[0]!.settings)
    expect(o.marked()).toEqual(["By client"])
  })

  it("a press on the own variant brings its filters back and leaves the period", async () => {
    const o = await opened()
    await enter(o, "South")
    fireEvent.change(o.date("From"), { target: { value: "2026-12-10" } })
    fireEvent.blur(o.date("From"))
    fireEvent.click(o.variant("By client"))
    await flush()
    expect(sent[1]!.settings).toEqual({
      ...sent[0]!.settings,
      period: { from: "2026-12-10", to: "2026-12-31" },
    })
    expect(o.marked()).toEqual(["By client"])
    expect(o.value().textContent).toBe("Store: North")
  })

  it("another variant brings its own; the one the form cannot say is no row value", async () => {
    const o = await opened()
    fireEvent.click(o.variant("By product"))
    await flush()
    expect(sent[1]!.settings.filters).toEqual(BY_PRODUCT.filters)
    expect(o.value().textContent).toBe(`Store: ${en["value.notSelected"]}`)
    expect(o.mark().disabled).toBe(true)
    await enter(o, "South")
    await o.form()
    expect(sent[2]!.settings.filters).toEqual([
      ...BY_PRODUCT.filters!,
      { where: { attribute: STORE, op: "contains", value: "South" } },
    ])
  })

  // Назви немає (стани — `record-words.test.ts`): числа звужено й далі.
  it("a record that cannot be named is said in words, and its filter stays", async () => {
    const [register] = catalog.registerById.values()
    const columns = register!.movements!.columns.map((column) =>
      column.name === "client"
        ? { ...column, ref: { object: TARGET.id, constraint: "client" } }
        : column
    )
    const filters = [
      { where: { attribute: CLIENT, op: "in" as const, value: [id(77)] } },
    ]
    const o = open(
      { ...ENTRY, variants: [{ ...BY_CLIENT, screen: [CLIENT], filters }] },
      [registerOf(columns)]
    )
    await flush()
    const value = o.region.querySelector(`[data-field-id="${CLIENT}"] button`)!
    expect(value.textContent).toBe(`Client: ${en["record.unreadable"]}`)
    expect(o.region.innerHTML).not.toContain(id(77))
    await o.form()
    expect(sent[0]!.settings.filters).toEqual(filters)
  })
})

describe("no numbers", () => {
  it.each<[Parameters<typeof failed>[0], boolean, string]>([
    [
      { code: "command.invalid", reason: "too-many-groups" },
      ...([true, en["report.tooMuch"]] as const),
    ],
    [
      { code: "command.invalid", reason: "response-too-large" },
      ...([true, en["report.tooMuch"]] as const),
    ],
    [{ code: "command.timeout" }, true, en["report.timeout"]],
    [{ code: "command.unavailable" }, true, en["outcome.tryAgain"]],
    [{ code: "command.stale-client" }, false, en["outcome.staleClient"]],
  ])("a refusal says what to do: %j", async (error, keeps, words) => {
    const o = await formed()
    await o.form()
    await sent[1]!.answer(failed(error))
    expect(screen.getByRole("alert").textContent).toContain(words)
    expect(o.rows()).toBe(keeps ? 7 : 0)
    expect(o.text()!.includes(en["report.previousKept"])).toBe(keeps)
    const reload = within(o.region).queryByRole("button", {
      name: en["action.reloadPage"],
    })
    expect(reload !== null).toBe(error.code === "command.stale-client")
  })

  it("a lost right names what is denied and removes the numbers", async () => {
    const o = await formed()
    const [register] = catalog.registerById.values()
    await o.form()
    await sent[1]!.answer(
      failed({
        code: "command.forbidden",
        object: register!.id,
      })
    )
    expect(o.rows()).toBe(0)
    expect(screen.getByRole("alert").textContent).toContain(
      `${en["report.forbidden"]} «${register!.title?.en ?? register!.name}»`
    )
  })

  it("a closed session leaves no number on the screen", async () => {
    const o = await formed()
    act(() => holder.current()!.dispose())
    await flush()
    expect(o.rows()).toBe(0)
    expect(o.region.innerHTML).not.toContain("180.000")
    expect(o.text()).toContain(en["report.cleared"])
  })
})
