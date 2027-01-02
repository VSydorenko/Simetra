// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { createElement } from "react"
import {
  createDataRuntime,
  createRuntimeHolder,
  type RuntimeHolder,
} from "simetra/data"
import { DataRuntimeProvider, type ReportChoice } from "simetra/data/react"
import type {
  CatalogEntry,
  CatalogEntryReport,
  DataResponse,
  ReportResultPart,
  ReportSettings,
  WireReportRequest,
} from "simetra/model"
import { reportStartSettings, reportVariantSettings } from "simetra/model"
import type * as DataReact from "simetra/data/react"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import {
  SUBJECT,
  clientCatalog,
  failed,
  ok,
} from "../../../data/__tests__/support"
import { settle } from "../../../data/store/__tests__/core-support"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { en } from "../../model/messages"
import {
  NavigationProvider,
  type NavigationAdapter,
  type OpenReportStart,
} from "../../navigation"
import { ReportHost, type ReportHostProps } from "../report-host"
import type { ReportCellInfo, ReportItems } from "../report-items"
import {
  CLIENT,
  PERIOD,
  PRODUCT,
  QUANTITY,
  RECORDER,
  REPORT,
  STORE,
  SUM,
  catalog,
  keyPart,
  part,
  registerOf,
  RUNTIME_OBJECTS,
  BUYER,
  BUYER_TITLE,
  TARGET,
  runtimeRegister,
} from "./sheet-examples"
import { nested } from "../../../model/__tests__/report-tree"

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
  parts: [{ rows: nested(...fields.map((field) => ({ field }))) }],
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
          {
            or: [
              { attribute: STORE, op: "isNull" },
              { not: { attribute: STORE, op: "in", value: ["East"] } },
            ],
          },
        ],
      },
    },
  ],
})
const ENTRY = { ...REPORT, variants: [BY_CLIENT, BY_PRODUCT] }

const answer = (
  settings: ReportSettings,
  result: ReportResultPart | ReportResultPart[],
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
    parts: [result].flat(),
  })

/** Об'єкт, який людині щойно закрили; без нього права питає справжній рантайм. */
const rights = vi.hoisted(() => ({ denied: "" }))
vi.mock("simetra/data/react", async (load) => {
  const real = await load<typeof DataReact>()
  return {
    ...real,
    useCanEach: (...asked: Parameters<typeof real.useCanEach>) => {
      const answers = real.useCanEach(...asked)
      return rights.denied === ""
        ? answers
        : asked[1].map(({ object }, i) =>
            object === rights.denied ? "denied" : answers[i]!
          )
    },
  }
})

/** Вільний шлях: назва покупця з картки. */
const BUYER_PATH = `${BUYER}/${BUYER_TITLE}`
const PATH_TITLE = "buyer.title"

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
  rights.denied = ""
  sent = []
  holder = createRuntimeHolder()
})
afterEach(() => {
  cleanup()
  holder.current()?.dispose()
})

function open(
  entry: CatalogEntryReport = ENTRY,
  registers = [...catalog.registerById.values()],
  app: {
    openReport?: NavigationAdapter["openReport"]
    openCard?: NavigationAdapter["openCard"]
    reportItems?: ReportItems
    log?: (entry: unknown) => void
    /** Objects beside those of the example. */
    objects?: readonly CatalogEntry[]
  } = {},
  initial?: ReportChoice
) {
  const whole = {
    ...clientCatalog(),
    timezone: "Europe/Kyiv",
    objects: [...catalog.byId.values(), TARGET, ...(app.objects ?? [])],
    registers,
    reports: [entry],
  }
  holder.replace(
    createDataRuntime({
      catalog: {
        ...whole,
        ...{
          // Вікно налаштувань питає право на кожен об'єкт каталогу екрана.
          objects: [
            ...RUNTIME_OBJECTS,
            ...(app.objects ?? []),
            ...[...catalog.byId.values()].filter((one) =>
              RUNTIME_OBJECTS.every(({ id }) => id !== one.id)
            ),
          ],
          registers: registers.map(runtimeRegister),
        },
      },
      transport: ({ request }) =>
        new Promise((resolve) => {
          if (request.type !== "report") return resolve(ok(null))
          sent.push({
            settings: (request as WireReportRequest).settings,
            answer: (response) => (resolve(response), flush()),
          })
        }),
      ...{ subject: SUBJECT, log: app.log ?? (() => {}) },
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
    ...(app.openReport && { openReport: app.openReport }),
    ...(app.openCard && { openCard: app.openCard }),
  }
  const ui = (over: Partial<ReportHostProps> = {}) =>
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        DataRuntimeProvider,
        { holder },
        createElement(
          CatalogProvider,
          { catalog: whole, reportItems: app.reportItems },
          createElement(
            NavigationProvider,
            { adapter },
            createElement(ReportHost, {
              report: "Report.Sales",
              initial,
              ...over,
            })
          )
        )
      )
    )
  const view = render(ui())
  const region = view.container.querySelector<HTMLElement>(
    '[data-region="report"]'
  )!
  return {
    region,
    text: () => region.textContent,
    show: async (over: Partial<ReportHostProps>) => {
      view.rerender(ui(over))
      await flush()
    },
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

/** Клітинка чисел із цим текстом. */
const cell = (o: ReturnType<typeof open>, text: string, at = 0) =>
  [...o.region.querySelectorAll<HTMLElement>("[data-place]")].filter(
    (one) => one.textContent === text
  )[at]!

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
      "FilterStore one of North, South and not (Store starts with W) and Store: except East"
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
    [
      { code: "command.invalid", reason: "report-blocks-balance" },
      ...([true, en["report.blocksBalance"]] as const),
    ],
    [
      { code: "command.invalid", reason: "report-crossings" },
      ...([true, en["report.tooManyBranches"]] as const),
    ],
    [
      { code: "command.invalid", reason: "report-path" },
      ...([true, en["report.pathGone"]] as const),
    ],
    [
      { code: "command.invalid", reason: "report-same-field" },
      ...([true, en["report.sameField"]] as const),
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

  it.each([
    ["0.cols", "report.tooManyColumns", "Client × Store"],
    ["1.rows", "report.tooManyRows", "Product"],
    ["1", "report.tooBigTable", "Product"],
  ] as const)(
    "a table over a limit is named with what to remove: %s",
    async (path, words, name) => {
      const error = {
        code: "command.invalid" as const,
        reason: "too-many-groups",
        path: `settings.parts.${path}`,
        pathKind: "structural" as const,
      }
      const [client, product] = [CLIENT, PRODUCT].map((field) => ({
        rows: [{ field }],
      }))
      const table = { ...client!, cols: [{ field: STORE }] }
      const measures = [QUANTITY, SUM]
      const refused = async (parts: (typeof BY_CLIENT)["parts"]) => {
        const o = open({
          ...ENTRY,
          variants: [{ ...BY_CLIENT, measures, parts }],
        })
        await o.form()
        await sent.at(-1)!.answer(failed(error))
        const text = screen.getByRole("alert").textContent
        cleanup()
        return text
      }
      const [several, only] = [`${name}: ${en[words]}`, en[words]]
      expect((await refused([table, product!]))!.startsWith(several)).toBe(true)
      // Єдину таблицю називає сам звіт.
      if (path === "0.cols")
        expect((await refused([table]))!.startsWith(only)).toBe(true)
    }
  )

  // Мутація: місце відбору не розібрано — людина не знає, що прибрати.
  it.each([
    [
      "command.invalid",
      "report-computed-objects",
      "The field “buyer.Segment” can be worked out for at most 5,000 records, and the report has more. Add a filter by “buyer” to the whole report or to the table, or remove this field. A filter by the field itself, or one of a field, does not lower this number.",
    ],
    [
      "command.invalid",
      "report-computed-fields",
      "A report takes at most 4 different fields added by the developer, and “buyer.Segment” is one more.",
    ],
    [
      "command.internal",
      "report-computed-failed",
      "The field “buyer.Segment” could not be worked out: an error in the application. Remove this field from the report or ask the developer.",
    ],
  ] as const)(
    "a field computed by code is named with what to do: %s %s",
    async (code, reason, words) => {
      const SEGMENT = id(66)
      const attribute = catalogEntryAttribute({ name: "segment" })
      const field = {
        ...{ id: SEGMENT, name: "segment", title: { en: "Segment" } },
        computed: { of: BUYER, attribute },
      }
      const filters = [
        { where: { not: { attribute: SEGMENT, op: "isNull" as const } } },
      ]
      const o = open({
        ...ENTRY,
        fields: [...ENTRY.fields, field],
        variants: [{ ...BY_CLIENT, filters }],
      })
      await o.form()
      await sent.at(-1)!.answer(answer(sent.at(-1)!.settings, byClient()))
      await o.form()
      await sent.at(-1)!.answer(
        failed({
          ...{ code, reason, pathKind: "structural" },
          path: "settings.filters.0.where.not.attribute",
        })
      )
      expect(screen.getByRole("alert").textContent).toContain(words)
      expect(o.rows()).toBe(7)
    }
  )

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

describe("the menu of a cell", () => {
  const items = () =>
    [...document.querySelectorAll<HTMLElement>("[data-do]")].map(
      (one) => one.textContent
    )
  const later = () =>
    act(async () => void (await new Promise((done) => setTimeout(done, 20))))
  const press = async (selector: string) => {
    fireEvent.click(document.querySelector(selector)!)
    await later()
  }
  /** Звіт «клієнт → товар» із числами й те, що відкрили дії меню. */
  async function withMenu(
    app: { reportItems?: ReportItems; log?: (entry: unknown) => void } = {},
    result: ReportResultPart | ReportResultPart[] = byClient(),
    entry = ENTRY,
    initial?: ReportChoice
  ) {
    const started: OpenReportStart[] = []
    const cards: string[] = []
    const o = open(
      entry,
      undefined,
      {
        ...app,
        openReport: () => (start) => void started.push(start),
        openCard: (object, id) => void cards.push(`${object} ${id}`),
      },
      initial
    )
    await o.form()
    await sent[0]!.answer(answer(sent[0]!.settings, result))
    return { ...o, started, cards, cell: (t: string, i = 0) => cell(o, t, i) }
  }
  const anchor = keyPart(PRODUCT, "Anchor")
  const master = keyPart(CLIENT, "Master")
  const masterId = (master.value as { id: string }).id
  const eq = (part: typeof anchor) => ({
    where: {
      ...{ attribute: part.field, op: "eq" },
      value: (part.value as { id: string }).id,
    },
  })

  it("a number breaks down by a field out of its chain; the total of it is the number", async () => {
    const o = await withMenu()
    fireEvent.click(o.cell("165.000"), { detail: 1 })
    await later()
    // Буфера обміну jsdom, як і сторінка поза HTTPS, не має: «Copy» немає.
    expect(items()).toEqual([
      ...["Break down…", "Open: Anchor", "Filter", "Order", "Group", "Format"],
    ])
    await press('[data-do="drill"]')
    const window = document.querySelector('[data-region="report-drill"]')!
    expect(window.textContent).toContain("Quantity: 165.000")
    expect(window.textContent).toContain("Client: Master; Product: Anchor")
    const fields = [...window.querySelectorAll("button")]
    // Документа каталог звіту має, а поля ланцюга розклали б число на один рядок.
    expect(fields.map((one) => one.textContent)).toEqual([
      ...["Store", "Year", "Quarter", "Month", "Day", "Document"],
      "Another field…",
    ])
    fireEvent.click(fields.at(-2)!)
    expect(o.started).toEqual([
      {
        ...{ subject: SUBJECT, form: true, derived: true },
        choice: {
          settings: {
            variant: BY_CLIENT.id,
            period: BY_CLIENT.period,
            parts: [{ rows: [{ field: RECORDER }] }],
            measures: [QUANTITY],
            filters: [eq(master), eq(anchor)],
          },
        },
      },
    ])
  })

  it("filters, orders and groups the same report in a page of its own", async () => {
    const o = await withMenu()
    const settings = async (branch: string, item: string) => {
      fireEvent.click(o.cell("165.000"), { detail: 1 })
      await later()
      await press(`[data-do="${branch}"]`)
      await press(`[data-do="${item}"]`)
      return o.started.at(-1)?.choice.settings
    }
    const { parts, measures } = BY_CLIENT
    const same = { variant: BY_CLIENT.id, period: BY_CLIENT.period, measures }
    expect(await settings("filter", "filter:0")).toEqual({
      ...{ ...same, parts, filters: [eq(master)] },
    })
    expect(await settings("order", "order:asc")).toEqual({
      ...{ ...same, parts },
      order: [{ by: QUANTITY, direction: "asc" }],
    })
    expect(await settings("group", "group:0")).toEqual({
      ...same,
      parts: [
        {
          rows: nested({ field: CLIENT }, { field: PRODUCT }, { field: STORE }),
        },
      ],
    })
  })

  it("on a crossing both the row and the column become filters; a total adds none", async () => {
    const table = part([[CLIENT]], [[STORE]], [QUANTITY])
    const list = part([[PRODUCT]], [], [SUM])
    const parts = [table, list].map(({ settings: { rows, cols } }, i) => ({
      ...{ rows, ...(cols && { cols }) },
      // Показники другої частини — свої.
      ...(i === 0 ? {} : { measures: [SUM] }),
    }))
    const o = await withMenu({}, [table.result, list.result], {
      ...ENTRY,
      variants: [{ ...BY_CLIENT, parts }],
    })
    const master = o.region.querySelector('[data-part="0"] [data-row-key]')!
    const drill = async (row: Element, column: number) => {
      const number = row.querySelectorAll<HTMLElement>("[data-place]")[column]!
      fireEvent.click(number, { detail: 1 })
      await later()
      const label = document
        .querySelector('[role="menu"]')!
        .getAttribute("aria-label")
      await press('[data-do="drill"]')
      const window = document.querySelector('[data-region="report-drill"]')!
      const about = window.querySelector("p")!.textContent
      const field = [...window.querySelectorAll("button")].find(
        (one) => one.textContent === "Product"
      )!
      fireEvent.click(field)
      await later()
      return [label, about, o.started.at(-1)!.choice.settings.filters]
    }
    const where = (value: string) => ({
      where: { attribute: STORE, op: "eq", value },
    })
    expect(await drill(master, 1)).toEqual([
      "Master · North · Quantity: 40.000",
      "North · Quantity: 40.000",
      [eq(keyPart(CLIENT, "Master")), where("North")],
    ])
    expect(await drill(master, 3)).toEqual([
      "Master · Total · Quantity: 180.000",
      "Total · Quantity: 180.000",
      [eq(keyPart(CLIENT, "Master"))],
    ])
    const total = o.region.querySelectorAll(
      '[data-part="0"] [data-level="0"]'
    )[0]!
    expect((await drill(total, 3))[2]).toBeUndefined()
    const measures = () => o.started.at(-1)!.choice.settings.measures
    expect(measures()).toEqual([QUANTITY])
    const lower = o.region.querySelector('[data-part="1"] [data-level="0"]')!
    fireEvent.click(lower.querySelector("[data-place]")!, { detail: 1 })
    await later()
    await press('[data-do="drill"]')
    fireEvent.click(
      document.querySelector('[data-region="report-drill"] button')!
    )
    await later()
    expect(measures()).toEqual([SUM])

    // Нова група стає в натиснутій частині, і поля її колонок серед них немає.
    const grouped = async (row: Element) => {
      fireEvent.click(row.querySelectorAll("[data-place]")[1]!, { detail: 1 })
      await later()
      await press('[data-do="group"]')
      const offered = [
        ...document.querySelectorAll('[data-do^="group:"]'),
      ].flatMap(({ textContent }) =>
        ["Client", "Product", "Store"].filter((name) => name === textContent)
      )
      await press('[data-do="group:0"]')
      return [offered, o.started.at(-1)!.choice.settings.parts]
    }
    const second = o.region.querySelector('[data-part="1"] [data-row-key]')!
    const field = (one: string) => ({ field: one })
    expect(await grouped(master)).toEqual([
      ["Product"],
      [{ ...parts[0], rows: nested(field(CLIENT), field(PRODUCT)) }, parts[1]],
    ])
    expect(await grouped(second)).toEqual([
      ["Client", "Store"],
      [parts[0], { ...parts[1], rows: nested(field(PRODUCT), field(CLIENT)) }],
    ])
  })

  // Мутації: місце рядка взято без вузла; поля інших гілок вважаються взятими.
  it("under the second field of a group the menu is about its own branch", async () => {
    const tree = {
      field: CLIENT,
      rows: [{ field: PRODUCT }, { field: STORE }],
    }
    const extra = {
      title: "Mine",
      off: [{ where: { attribute: STORE, op: "isNull" as const } }],
      filters: [
        { where: { attribute: PRODUCT, op: "ne" as const, value: id(9) } },
      ],
      order: [{ by: QUANTITY, direction: "desc" as const }],
    }
    const parts = [{ rows: [tree], ...extra }]
    const { result } = part([tree], [], [QUANTITY])
    const o = await withMenu({}, result, ENTRY, {
      settings: { ...reportVariantSettings(BY_CLIENT), parts },
    })
    const last = () => o.started.at(-1)!.choice.settings
    // Південь майстра: товар поруч, а не над ним.
    const south = () => o.cell("140.000")
    fireEvent.click(south(), { detail: 1 })
    await later()
    await press('[data-do="drill"]')
    const window = document.querySelector('[data-region="report-drill"]')!
    expect(window.textContent).toContain("Client: Master; Store: South")
    fireEvent.click(
      [...window.querySelectorAll("button")].find(
        (one) => one.textContent === "Product"
      )!
    )
    await later()
    // Відбір частини стає відбором звіту, інакше число було б ширше.
    expect(last()).toMatchObject({
      parts: [{ rows: [{ field: PRODUCT }] }],
      ...{ order: extra.order },
      filters: [
        ...extra.filters,
        eq(master),
        { where: { attribute: STORE, op: "eq", value: "South" } },
      ],
    })

    fireEvent.click(south(), { detail: 1 })
    await later()
    await press('[data-do="group"]')
    expect(document.querySelector('[data-do="group:0"]')!.textContent).toBe(
      "Product"
    )
    await press('[data-do="group:0"]')
    // Назва, вимкнене й порядок частини їдуть у новий звіт разом із деревом.
    expect(last().parts).toEqual([
      {
        ...extra,
        rows: [
          {
            field: CLIENT,
            rows: [
              { field: PRODUCT },
              { field: STORE, rows: [{ field: PRODUCT }] },
            ],
          },
        ],
      },
    ])

    // Те, що вже стоїть під групою, вдруге поруч не стає.
    fireEvent.contextMenu(o.cell("Master"))
    await later()
    await press('[data-do="group"]')
    expect(
      [...document.querySelectorAll('[data-do^="group:"]')].map(
        (one) => one.textContent
      )
    ).toEqual([
      ...["Year", "Quarter", "Month", "Day", "Document"],
      "Another field…",
    ])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await later()

    // Спільного порядку частина зі своїм не чує.
    fireEvent.click(south(), { detail: 1 })
    await later()
    await press('[data-do="order"]')
    await press('[data-do="order:asc"]')
    expect(last()).not.toHaveProperty("order")
    expect(last().parts[0]!.order).toEqual([{ by: QUANTITY, direction: "asc" }])
  })

  // Мутації: відбори полів губляться в розшифровці; порядок ставиться там, де на
  // рядок не діє; документ клітинки стає відбором поля.
  it("what the fields have of their own goes with the report of a cell", async () => {
    const rule = {
      when: { attribute: QUANTITY, op: "lt" as const, value: "0" },
      style: "red" as const,
    }
    const not = (value: string) => ({
      where: { attribute: STORE, op: "ne" as const, value },
    })
    const desc = [{ by: QUANTITY, direction: "desc" as const }]
    const inner = {
      ...{ field: PRODUCT, filters: [not("West")], order: desc },
      ...{ off: [not("East")], format: [rule] },
    }
    const outer = { field: CLIENT, filters: [not("Far")] }
    const parts = [{ rows: [{ ...outer, rows: [inner] }], format: [rule] }]
    const o = await withMenu({}, byClient(), ENTRY, {
      settings: { ...reportVariantSettings(BY_CLIENT), parts },
    })
    const last = () => o.started.at(-1)!.choice.settings
    const pick = async (at: HTMLElement, ...items: string[]) => {
      fireEvent.click(at, { detail: 1 })
      await later()
      for (const item of items) await press(`[data-do="${item}"]`)
    }
    const drill = async () => {
      const window = document.querySelector('[data-region="report-drill"]')!
      fireEvent.click(within(window as HTMLElement).getByText("Month"))
      await later()
    }
    await pick(o.cell("165.000"), "drill")
    await drill()
    expect(last()).toMatchObject({
      parts: [{ rows: [{ field: PERIOD, step: "month" }], format: [rule] }],
      filters: [not("Far"), not("West"), eq(master), eq(anchor)],
    })
    // Число вищої групи відбору вкладеного поля не має.
    await pick(o.cell("180.000"), "drill")
    await drill()
    expect(last().filters).toEqual([not("Far"), eq(master)])

    await pick(o.cell("165.000"), "filter", "filter:1")
    expect(last()).toMatchObject({ parts, filters: [eq(anchor)] })
    // Порядок рядка — у його полі, а де поле свого не має — спільний.
    await pick(o.cell("165.000"), "order", "order:asc")
    const asc = [{ by: QUANTITY, direction: "asc" as const }]
    expect(last()).not.toHaveProperty("order")
    expect(last().parts).toEqual([
      {
        ...parts[0],
        rows: [{ ...outer, rows: [{ ...inner, order: asc }] }],
      },
    ])
    await pick(o.cell("180.000"), "order", "order:asc")
    expect(last()).toMatchObject({ order: asc, parts })
    await pick(o.cell("180.000"), "group", "group:0")
    expect(last().parts).toEqual([
      { ...parts[0], rows: [{ ...outer, rows: [inner, { field: STORE }] }] },
    ])
  })

  // Мутація: закріплені поля беруть лише з відборів частини.
  it("a field held to one value by the field of the row is not offered to group by", async () => {
    const filters = [
      { where: { attribute: STORE, op: "eq" as const, value: "North" } },
    ]
    const parts = [
      { rows: [{ field: CLIENT, rows: [{ field: PRODUCT, filters }] }] },
    ]
    const o = await withMenu({}, byClient(), ENTRY, {
      settings: { ...reportVariantSettings(BY_CLIENT), parts },
    })
    const offered = async (text: string) => {
      fireEvent.click(o.cell(text), { detail: 1 })
      await later()
      await press('[data-do="group"]')
      const names = [...document.querySelectorAll('[data-do^="group:"]')].map(
        (one) => one.textContent
      )
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      await later()
      return names
    }
    expect(await offered("165.000")).not.toContain("Store")
    expect(await offered("180.000")).toContain("Store")
  })

  it("a drill of the second table is no table of the variant; the same report keeps the titles", async () => {
    const [bare] = BY_CLIENT.parts
    const parts = [
      { ...bare!, title: { en: "Income" } },
      {
        ...{ ...bare!, title: { en: "Expense" } },
        filters: [{ where: { attribute: STORE, op: "isNull" as const } }],
      },
    ]
    const o = await withMenu({}, [byClient(), byClient()], {
      ...ENTRY,
      variants: [{ ...BY_CLIENT, parts }],
    })
    const last = () => o.started.at(-1)!.choice.settings.parts
    const second = () => o.cell("165.000", 1)
    fireEvent.click(second(), { detail: 1 })
    await later()
    await press('[data-do="drill"]')
    await press('[data-region="report-drill"] button')
    await later()
    expect(last()).toHaveLength(1)
    expect(last()[0]).not.toHaveProperty("title")
    fireEvent.click(second(), { detail: 1 })
    await later()
    await press('[data-do="order"]')
    await press('[data-do="order:asc"]')
    expect(last()).toEqual(parts)
  })

  it("with months in the columns only a finer step goes under the rows", async () => {
    const month = { field: PERIOD, step: "month" as const }
    const parts = [{ rows: [{ field: CLIENT }], cols: [month] }]
    const { result } = part([[CLIENT]], [], [QUANTITY])
    const o = await withMenu({}, result, {
      ...ENTRY,
      variants: [{ ...BY_CLIENT, parts }],
    })
    fireEvent.click(o.cell("180.000"), { detail: 1 })
    await later()
    await press('[data-do="group"]')
    expect(
      [...document.querySelectorAll('[data-do^="group:"]')].map(
        (one) => one.textContent
      )
    ).toEqual(["Product", "Store", "Day", "Document", "Another field…"])
  })

  /** Кількість — залишок: його поруч із двома блоками колонок місяці рядків не дають. */
  const measures = ENTRY.measures.map((one) =>
    one.id === QUANTITY ? { ...one, value: "closing" } : one
  ) as (typeof ENTRY)["measures"]
  const blocks = [PRODUCT, STORE].map((field) => ({ field }))
  /** Пункти гілки меню над першим числом частини. */
  const offered = async (region: HTMLElement, at: number, branch: string) => {
    fireEvent.click(
      region.querySelector(`[data-part="${at}"] tbody td[data-place]`)!,
      { detail: 1 }
    )
    await later()
    expect(
      document.querySelector('[data-do="filter"], [data-do="group"]')
    ).not.toBeNull()
    if (document.querySelector(`[data-do="${branch}"]`) === null) return []
    await press(`[data-do="${branch}"]`)
    return [...document.querySelectorAll(`[data-do^="${branch}:"]`)].map(
      (one) => one.textContent
    )
  }

  it("a group the report would refuse is not offered", async () => {
    const groupsWith = async (cols: typeof blocks) => {
      const total = part([[]], cols, [QUANTITY])
      const o = await withMenu({}, total.result, {
        ...{ ...ENTRY, measures },
        variants: [{ ...BY_CLIENT, parts: [{ rows: [], cols }] }],
      })
      const found = await offered(o.region, 0, "group")
      cleanup()
      sent = []
      return found
    }
    expect(await groupsWith(blocks)).toEqual([
      ...["Client", "Document", "Another field…"],
    ])
    expect(await groupsWith(blocks.slice(0, 1))).toEqual([
      ...["Client", "Store", "Year", "Quarter", "Month", "Day", "Document"],
      "Another field…",
    ])
  })

  // Мутація: розшифровка судить лише загальною відмовою — п'яте поле з коду
  // лишилось би без слів про межу.
  it("«Another field…» and the settings window refuse a fifth field of code alike, on a row that keeps the focus", async () => {
    const coded = [1, 2, 3, 4, 5].map((n) => ({
      ...{ id: id(70 + n), name: `mark${n}`, title: { en: `Mark${n}` } },
      computed: {
        of: BUYER,
        attribute: catalogEntryAttribute({ name: `mark${n}` }),
      },
    }))
    const filters = coded.slice(0, 4).map((field) => ({
      where: { not: { attribute: field.id, op: "isNull" as const } },
    }))
    const entry = {
      ...ENTRY,
      fields: [...ENTRY.fields, ...coded],
      variants: [{ ...BY_CLIENT, filters }],
    }
    const o = await withMenu({}, byClient(), entry)
    const words = `A report takes at most 4 different fields added by the developer, and “buyer.Mark5” is one more. Remove it or one of them.`
    const refused = async () => {
      const window = document.querySelector<HTMLElement>(
        '[data-region="report-fields"]'
      )!
      fireEvent.change(window.querySelector("input")!, {
        target: { value: "mark5" },
      })
      await later()
      const row = window.querySelector<HTMLElement>('[role="treeitem"]')!
      expect(row.getAttribute("aria-label")).toBe(
        `buyer.Mark5. added by the developer. ${words}`
      )
      expect(row.getAttribute("aria-disabled")).toBe("true")
      expect(row.tabIndex).toBe(0)
    }

    // Перелік розшифровки й «Згрупувати» п'ятого поля не пропонують.
    const offered = (names: (string | null)[]) => [
      names.includes("buyer.Mark4"),
      names.includes("buyer.Mark5"),
    ]
    fireEvent.contextMenu(o.cell("Master"))
    await later()
    await press('[data-do="group"]')
    expect(offered(items())).toEqual([true, false])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await later()
    cleanup()
    // Відповідає `withMenu` на перший запит переліку.
    sent = []

    const drilled = await withMenu({}, byClient(), entry)
    fireEvent.click(drilled.cell("165.000"), { detail: 1 })
    await later()
    await press('[data-do="drill"]')
    const fields = document.querySelectorAll(
      '[data-region="report-drill"] button'
    )
    expect(offered([...fields].map((one) => one.textContent))).toEqual([
      true,
      false,
    ])
    fireEvent.click(
      within(
        document.querySelector<HTMLElement>('[data-region="report-drill"]')!
      ).getByText("Another field…")
    )
    await later()
    await refused()
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await later()
    cleanup()
    sent = []

    const again = await withMenu({}, byClient(), entry)
    fireEvent.click(again.region.querySelector('[data-action="settings"]')!)
    await later()
    await press('[data-region="report-structure"] [data-press="add"]')
    await refused()
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await later()
    // Та сама межа у виборі поля для відбору; уже взяте поле вибрати можна.
    await press('[data-action="add-filter"]')
    await refused()
    const window = document.querySelector('[data-region="report-fields"]')!
    fireEvent.change(window.querySelector("input")!, {
      target: { value: "mark4" },
    })
    await later()
    expect(
      window.querySelector('[role="treeitem"]')!.getAttribute("aria-disabled")
    ).toBeNull()
  })

  // Мутації: дерево не питає, чи поле вже має одне значення; дія бере не те місце.
  it("«Another field…» takes any field, by the rules of the list", async () => {
    const o = await withMenu()
    const fields = () =>
      document.querySelector<HTMLElement>('[data-region="report-fields"]')!
    const row = (name: string) =>
      [...fields().querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (one) => one.querySelector(".simetra-tree__name")!.textContent === name
      )!
    const last = () => o.started.at(-1)!.choice.settings
    const find = async (text: string) => {
      fireEvent.change(fields().querySelector("input")!, {
        target: { value: text },
      })
      await later()
    }
    const take = () =>
      press('[data-region="report-fields"] [data-action="take"]')

    fireEvent.click(o.cell("165.000"), { detail: 1 })
    await later()
    await press('[data-do="drill"]')
    fireEvent.click(
      within(
        document.querySelector<HTMLElement>('[data-region="report-drill"]')!
      ).getByText("Another field…")
    )
    await later()
    expect(row("Client").getAttribute("aria-label")).toBe(
      `Client. ${en["report.heldField"]}`
    )
    await find("buyer title")
    fireEvent.click(row(PATH_TITLE))
    await take()
    expect(fields()).toBeNull()
    expect(last().parts).toEqual([{ rows: [{ field: BUYER_PATH }] }])
    expect(last().filters).toEqual([eq(master), eq(anchor)])

    fireEvent.contextMenu(o.cell("Master"))
    await later()
    await press('[data-do="group"]')
    await press('[data-do="group:other"]')
    expect(row("Client").getAttribute("aria-label")).toBe(
      `Client. ${en["report.twiceAbove"]}`
    )
    expect(row("Product").getAttribute("aria-label")).toBe(
      `Product. ${en["report.twiceInside"]}`
    )
    await find("buyer title")
    fireEvent.click(row(PATH_TITLE))
    await take()
    expect(last().parts).toEqual([
      {
        rows: [
          { field: CLIENT, rows: [{ field: PRODUCT }, { field: BUYER_PATH }] },
        ],
      },
    ])
    expect(o.started).toHaveLength(2)
  })

  it("an order that another part would refuse is not offered", async () => {
    const months = part([[STORE]], [[PRODUCT], [STORE]], [SUM]).result
    const rows = months.rows.map((row, i) => ({
      ...row,
      key: row.key.map(() => ({
        ...{ type: "value" as const, value: `2026-0${i + 1}-01` },
      })),
    }))
    const list = part([[PRODUCT]], [], [QUANTITY]).result
    const o = await withMenu({}, [{ ...months, rows }, list], {
      ...{ ...ENTRY, measures },
      variants: [
        {
          ...BY_CLIENT,
          parts: [
            {
              rows: [{ field: PERIOD, step: "month" }],
              ...{ cols: blocks, measures: [SUM] },
            },
            { rows: [{ field: PRODUCT }] },
          ],
        },
      ],
    })
    expect(await offered(o.region, 1, "order")).toEqual([])
    expect(await offered(o.region, 0, "order")).toEqual([
      ...["Sum descending", "Sum ascending"],
    ])
  })

  it.each([
    ["the report", (filters: (typeof BY_CLIENT)["filters"]) => ({ filters })],
    [
      "the part",
      (filters: (typeof BY_CLIENT)["filters"]) => ({
        parts: [{ ...BY_CLIENT.parts[0]!, filters }],
      }),
    ],
  ])("a field a filter of %s holds is not offered again", async (_, over) => {
    const filters = [eq(master)] as (typeof BY_CLIENT)["filters"]
    const o = await withMenu({}, byClient(), {
      ...ENTRY,
      variants: [{ ...BY_CLIENT, ...over(filters) }],
    })
    fireEvent.click(o.cell("Total"), { detail: 1 })
    await later()
    await press('[data-do="drill"]')
    const window = document.querySelector('[data-region="report-drill"]')!
    expect(window.textContent).toContain(en["report.drillNoFilters"])
    expect(window.textContent).not.toContain("Client")
    expect(window.textContent).toContain("Product")
  })

  it("a cell without a value only opens its record; a closed record is not opened", async () => {
    const made = byClient()
    const rows = made.rows.map((row) =>
      row.node.length === 2
        ? {
            ...row,
            key: row.key.map((one, level) =>
              level === 1 && one.type === "ref"
                ? { type: "hiddenRef" as const, id: one.id, ref: one.ref }
                : one
            ),
          }
        : { ...row, cells: [{ missing: "notApplicable" as const }] }
    )
    const o = await withMenu({}, { ...made, rows })
    // Числа немає — натиск нічого не обіцяє; меню рядка дають права кнопка й Enter.
    fireEvent.click(o.cell("not applicable"), { detail: 1 })
    await later()
    expect(document.querySelector('[role="menu"]')).toBeNull()
    fireEvent.contextMenu(o.cell("not applicable"))
    await later()
    expect(document.querySelector('[data-do="drill"]')).toBeNull()
    expect(document.querySelector('[data-do="order"]')).toBeNull()
    await press('[data-do="open"]')
    expect(o.cards).toEqual([`Catalog.Client ${eq(master).where.value}`])
    fireEvent.contextMenu(o.cell("no access"))
    await later()
    expect(document.querySelector('[data-do="open"]')!.textContent).toBe(
      "Open: Master"
    )
    expect(document.querySelector('[data-do="drill"]')).not.toBeNull()
  })

  // Мутації: пункт прибрано; `noAccess` у верхній групі не враховано.
  it("says why numbers behind «no access» cannot be broken down, also under such a group", async () => {
    const made = byClient()
    const rows = made.rows.map((row) => ({
      ...row,
      key: row.key.map((one, level) =>
        level === 0 && (one as { id: string }).id === masterId
          ? { type: "noAccess" as const }
          : one
      ),
    }))
    const seen: ReportCellInfo["keys"][] = []
    const o = await withMenu(
      { reportItems: { Sales: ({ keys }) => (seen.push(keys), []) } },
      { ...made, rows }
    )
    for (const [open, record] of [
      // Назва групи, число групи й число товару під нею.
      [() => fireEvent.contextMenu(o.cell("no access")), false],
      [() => fireEvent.click(o.cell("180.000"), { detail: 1 }), false],
      [() => fireEvent.click(o.cell("165.000"), { detail: 1 }), true],
    ] as const) {
      open()
      await later()
      const item = document.querySelector<HTMLElement>('[data-do="drill"]')!
      expect(item.textContent).toBe(
        en["report.drill"] + en["report.drillNoAccess"]
      )
      expect(item.getAttribute("aria-disabled")).toBe("true")
      // Диктор читає лише те, на чому стоїть фокус.
      const menu = document.querySelector<HTMLElement>('[role="menu"]')!
      fireEvent.keyDown(menu, { key: "End" })
      fireEvent.keyDown(document.activeElement!, { key: "Home" })
      await later()
      expect(document.activeElement).toBe(item)
      fireEvent.click(item)
      await later()
      expect(document.querySelector('[data-region="report-drill"]')).toBeNull()
      expect(document.querySelector('[data-do="open"]') !== null).toBe(record)
      expect(document.querySelector('[data-do="filter:0"]')).toBeNull()
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      await later()
    }
    expect(seen[0]).toEqual({ client: { type: "noAccess" } })
    // Подвійний натиск робить першу дію, а вона не можна.
    fireEvent.click(o.cell("180.000"), { detail: 2 })
    await later()
    expect(document.querySelector('[data-region="report-drill"]')).toBeNull()
    expect(o.started).toEqual([])
  })

  describe("of a row with several fields", () => {
    const PAIR = { field: PRODUCT, with: [{ field: STORE }] }
    /** Під клієнтом — пара й вужчий сусід, у двох порядках. */
    const withPair = (
      isWideFirst: boolean,
      layout: "steps" | "columns" = "steps",
      seen: ReportCellInfo[] = []
    ) => {
      const inside = [PAIR, { field: STORE }]
      if (!isWideFirst) inside.reverse()
      const rows = [{ field: CLIENT, rows: inside }]
      const entry = {
        ...ENTRY,
        variants: [
          {
            ...BY_CLIENT,
            view: { ...BY_CLIENT.view, layout },
            parts: [{ rows }],
          },
        ],
      }
      return withMenu(
        { reportItems: { Sales: (one) => (seen.push(one), []) } },
        part([{ field: CLIENT, rows: inside }], [], [QUANTITY]).result,
        entry
      )
    }
    const branch = async (name: string) => {
      await press(`[data-do="${name}"]`)
      return [...document.querySelectorAll(`[data-do^="${name}:"]`)].map(
        (one) => one.textContent
      )
    }
    const STORE_NORTH = {
      where: { attribute: STORE, op: "eq", value: "North" },
    }

    // Мутації: дії — лише за першим полем; місце рядка — за довжиною ключа.
    it.each([true, false])(
      "each action takes every field, and the place is that of the row (wide first: %s)",
      async (isWideFirst) => {
        const seen: ReportCellInfo[] = []
        const o = await withPair(isWideFirst, "steps", seen)
        const open = async () => {
          fireEvent.contextMenu(o.cell("Anchor, North"))
          await later()
        }
        await open()
        expect(items()).toEqual([
          ...["Break down…", "Open: Anchor", "Filter", "Order", "Group"],
          "Format",
        ])
        expect(Object.keys(seen[0]!.keys)).toEqual([
          ...["client", "product", "store"],
        ])
        expect(await branch("filter")).toEqual([
          ...["Client: Master", "Product: Anchor", "Store: North"],
        ])
        await press('[data-do="filter:2"]')
        expect(o.started.at(-1)!.choice.settings.filters).toEqual([STORE_NORTH])
        await open()
        expect(await branch("order")).toEqual([
          ...["Product descending", "Product ascending"],
          ...["Store descending", "Store ascending"],
        ])
        await press('[data-do="order:asc:1"]')
        expect(o.started.at(-1)!.choice.settings.order).toEqual([
          { by: STORE, direction: "asc" },
        ])
        await open()
        const groups = await branch("group")
        expect(groups).not.toContain("Store")
        await press('[data-do="group:0"]')
        const [root] = o.started.at(-1)!.choice.settings.parts[0]!.rows
        const at = isWideFirst ? 0 : 1
        expect(root!.rows![at]).toMatchObject({ ...PAIR, rows: [{}] })
        expect(root!.rows![1 - at]).toEqual({ field: STORE })
      }
    )

    it("a number breaks down by the fields left, the filters are of all of them", async () => {
      const o = await withPair(true)
      const [name] = [o.cell("Anchor, North")]
      const number = name.closest("tr")!.querySelector("td[data-place]")!
      fireEvent.click(number, { detail: 1 })
      await later()
      await press('[data-do="drill"]')
      const window = document.querySelector('[data-region="report-drill"]')!
      expect(window.textContent).toContain(
        "Client: Master; Product: Anchor; Store: North"
      )
      fireEvent.click(window.querySelector("button")!)
      expect(o.started[0]!.choice.settings.filters).toEqual([
        ...[eq(master), eq(anchor), STORE_NORTH],
      ])
    })

    it("in a column of its own a name orders and formats by its field", async () => {
      const o = await withPair(true, "columns")
      const pressed = async (column: number) => {
        const row = o.cell("Anchor").closest("tr")!
        fireEvent.contextMenu(row.querySelectorAll("[data-place]")[column]!)
        await later()
      }
      await pressed(2)
      expect(await branch("order")).toEqual([
        ...["Store descending", "Store ascending"],
      ])
      await pressed(2)
      await press('[data-do="style"]')
      await press('[data-do="style:red"]')
      const styled = o.region.querySelectorAll('[data-style="red"]')
      expect(new Set([...styled].map((one) => one.textContent))).toEqual(
        new Set(["North"])
      )
    })

    // Мутації: зайняте — лише перші поля рядків; пара всередині забороняє своє перше.
    it("«Another field…» knows every field of the row, taken and held", async () => {
      const o = await withPair(true)
      const fields = () =>
        document.querySelector<HTMLElement>('[data-region="report-fields"]')!
      const row = (name: string) =>
        [...fields().querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
          (one) =>
            one.querySelector(".simetra-tree__name")!.textContent === name
        )!
      const why = (name: string) => row(name).getAttribute("aria-label")
      const other = async (cell: string, act: "drill" | "group") => {
        fireEvent.contextMenu(o.cell(cell))
        await later()
        await press(`[data-do="${act}"]`)
        if (act === "group") return press('[data-do="group:other"]')
        fireEvent.click(
          within(
            document.querySelector<HTMLElement>('[data-region="report-drill"]')!
          ).getByText("Another field…")
        )
        return later()
      }
      const close = async () => {
        fireEvent.keyDown(document.activeElement!, { key: "Escape" })
        await later()
      }
      await other("Anchor, North", "drill")
      expect([why("Product"), why("Store")]).toEqual([
        `Product. ${en["report.heldField"]}`,
        `Store. ${en["report.heldField"]}`,
      ])
      await close()
      await other("Anchor, North", "group")
      expect([why("Product"), why("Store")]).toEqual([
        `Product. ${en["report.twiceAbove"]}`,
        `Store. ${en["report.twiceAbove"]}`,
      ])
      await close()
      // Під клієнтом «Склад» уже є сам, а «Товар» — лише разом зі складом.
      await other("Master", "group")
      expect([why("Product"), why("Store")]).toEqual([
        "Product",
        `Store. ${en["report.twiceInside"]}`,
      ])
      fireEvent.click(row("Product"))
      await press('[data-region="report-fields"] [data-action="take"]')
      expect(o.started.at(-1)!.choice.settings.parts[0]!.rows).toEqual([
        {
          field: CLIENT,
          rows: [PAIR, { field: STORE }, { field: PRODUCT }],
        },
      ])
    })

    // Мутація: залежним лічать лише шлях; значення з коду лишилось би умовою.
    it("a value of code beside its object is said shortly, opens nothing and is no filter", async () => {
      const coded = [1, 2, 3, 4, 5].map((n) => ({
        ...{ id: id(70 + n), name: `mark${n}`, title: { en: `Mark${n}` } },
        computed: {
          of: BUYER,
          attribute: catalogEntryAttribute({ name: `mark${n}` }),
        },
      }))
      const [first, second, third, fourth] = coded.map((one) => ({
        field: one.id,
      }))
      const row = { field: BUYER, with: [first!, second!] }
      const parts = [{ rows: [row, third!, fourth!] }]
      const made = part([[STORE]], [], [QUANTITY]).result
      const seen = {
        ...{ type: "ref" as const, id: id(700), presentation: "Bolt" },
        ref: { kind: "Catalog" as const, name: "Buyer" },
      }
      const value = (text: string) => ({ type: "value" as const, value: text })
      const rows = made.rows
        .slice(0, 2)
        .map((one, i) =>
          i === 0 ? one : { ...one, key: [seen, value("A"), value("B")] }
        )
      const o = await withMenu(
        {},
        { ...made, rows },
        {
          ...{ ...ENTRY, fields: [...ENTRY.fields, ...coded] },
          variants: [{ ...BY_CLIENT, parts }],
        }
      )
      expect(
        o.region.querySelector("thead .simetra-sheet__name")!.textContent
      ).toBe("buyer, Mark1, Mark2 and buyer.Mark3 and buyer.Mark4")
      const open = async () => {
        fireEvent.contextMenu(o.cell("Bolt, A, B"))
        await later()
      }
      await open()
      // Сама назва поля в пункті — повна: сусіднього тут не видно.
      expect(await branch("filter")).toEqual([
        ...["buyer: Bolt", "buyer.Mark1: A", "buyer.Mark2: B"],
      ])
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      await later()
      await open()
      await press('[data-do="group"]')
      await press('[data-do="group:other"]')
      const fields = document.querySelector<HTMLElement>(
        '[data-region="report-fields"]'
      )!
      const why = async (name: string) => {
        fireEvent.change(fields.querySelector("input")!, {
          target: { value: name },
        })
        await later()
        return fields
          .querySelector('[role="treeitem"]')!
          .getAttribute("aria-label")
      }
      expect(await why("mark5")).toContain("at most 4 different fields")
      expect(await why("mark2")).toContain(en["report.twiceAbove"])
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      await later()
      await open()
      await press('[data-do="drill"]')
      fireEvent.click(
        document.querySelector('[data-region="report-drill"] button')!
      )
      expect(o.started.at(-1)!.choice.settings.filters).toEqual([
        { where: { attribute: BUYER, op: "eq", value: id(700) } },
      ])
    })

    // Мутація: правило йде до спільних, і своє правило рядка його перекриває.
    it("a rule by the name of such a row stands with the rules of its field", async () => {
      const green = {
        when: { attribute: STORE, op: "eq" as const, value: "North" },
        style: "green" as const,
      }
      const rows = [{ ...PAIR, format: [green] }]
      const o = await withMenu({}, part(rows, [], [QUANTITY]).result, {
        ...ENTRY,
        variants: [{ ...BY_CLIENT, parts: [{ rows }] }],
      })
      const styleOf = (name: string) => o.cell(name).getAttribute("data-style")
      const red = async () => {
        fireEvent.contextMenu(o.cell("Anchor, North"))
        await later()
        await press('[data-do="style"]')
        await press('[data-do="style:red"]')
      }
      expect(styleOf("Anchor, North")).toBe("green")
      await red()
      expect([styleOf("Anchor, North"), styleOf("Anchor, South")]).toEqual([
        ...["red", "red"],
      ])
      expect(styleOf("Bolt, North")).toBe("green")
      await red()
      expect([styleOf("Anchor, North"), styleOf("Anchor, South")]).toEqual([
        ...["green", null],
      ])
    })

    // Мутація: місце вищої назви — за довжиною ключа, і поле йде під чужий рядок.
    it("the name of such a row over another is about its own place", async () => {
      const rows = [{ ...PAIR, rows: [{ field: CLIENT }] }]
      const o = await withMenu({}, part(rows, [], [QUANTITY]).result, {
        ...ENTRY,
        variants: [
          {
            ...BY_CLIENT,
            view: { ...BY_CLIENT.view, layout: "columns" },
            parts: [{ rows }],
          },
        ],
      })
      const under = o.cell("Master").closest("tr")!
      fireEvent.contextMenu(under.querySelector("[data-place]")!)
      await later()
      await press('[data-do="group"]')
      await press('[data-do="group:0"]')
      const [root] = o.started[0]!.choice.settings.parts[0]!.rows
      expect(root!.rows).toHaveLength(2)
      expect(root!.rows![0]).toEqual({ field: CLIENT })
    })

    // Мутація: «немає доступу» судять за всіма полями рядка.
    it("a closed attribute of a seen record leaves the actions, and is no filter", async () => {
      const buyer = { field: BUYER, with: [{ field: BUYER_PATH }] }
      const made = part([[STORE]], [], [QUANTITY]).result
      const seen = {
        ...{ type: "ref" as const, id: id(700), presentation: "Bolt" },
        ref: { kind: "Catalog" as const, name: "Buyer" },
      }
      const rows = made.rows
        .slice(0, 2)
        .map((row, i) =>
          i === 0 ? row : { ...row, key: [seen, { type: "noAccess" as const }] }
        )
      const o = await withMenu(
        {},
        { ...made, rows },
        {
          ...ENTRY,
          variants: [{ ...BY_CLIENT, parts: [{ rows: [buyer] }] }],
        }
      )
      fireEvent.contextMenu(o.cell("Bolt, no access"))
      await later()
      expect(await branch("filter")).toHaveLength(1)
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      await later()
      fireEvent.contextMenu(o.cell("Bolt, no access"))
      await later()
      await press('[data-do="drill"]')
      const window = document.querySelector('[data-region="report-drill"]')!
      expect(window.textContent).toContain("Bolt")
      expect(window.textContent).not.toContain("no access")
      fireEvent.click(window.querySelector("button")!)
      expect(o.started[0]!.choice.settings.filters).toEqual([
        { where: { attribute: BUYER, op: "eq", value: id(700) } },
      ])
    })
  })

  it("the name of a group behind «no access» has nothing to format by", async () => {
    const made = byProduct()
    const rows = made.rows.map((row) => ({
      ...row,
      key: row.key.map(() => ({ type: "noAccess" as const })),
    }))
    const o = await withMenu(
      {},
      { ...made, rows: rows.slice(0, 2) },
      {
        ...ENTRY,
        variants: [{ ...BY_PRODUCT, filters: [] }],
      }
    )
    fireEvent.contextMenu(o.cell("no access"))
    await later()
    expect(document.querySelector('[data-do="drill"]')).not.toBeNull()
    expect(document.querySelector('[data-do="style"]')).toBeNull()
  })

  it("the window goes with its numbers and does not come back with new ones", async () => {
    const o = await withMenu()
    fireEvent.click(o.cell("165.000"), { detail: 1 })
    await later()
    await press('[data-do="drill"]')
    const window = () => document.querySelector('[data-region="report-drill"]')
    expect(window()).not.toBeNull()
    await o.form()
    await sent[1]!.answer(failed({ code: "command.forbidden" }))
    expect(window()).toBeNull()
    await o.form()
    await sent[2]!.answer(answer(sent[2]!.settings, byClient()))
    expect(o.rows()).toBe(7)
    expect(window()).toBeNull()
  })

  it("a new result takes the menu of the old one away, also when it has fewer columns", async () => {
    const two = { ...BY_CLIENT, measures: [QUANTITY, SUM] }
    const o = await withMenu(
      {},
      part([[CLIENT, PRODUCT]], [], [QUANTITY, SUM]).result,
      { ...ENTRY, variants: [two, BY_PRODUCT] }
    )
    fireEvent.click(o.cell("14,350.00"), { detail: 1 })
    await later()
    const label = () =>
      document.querySelector('[role="menu"]')?.getAttribute("aria-label")
    expect(label()).toBe("Total · Sum: 14,350.00")
    fireEvent.click(o.variant("By product"))
    await flush()
    await sent[1]!.answer(answer(sent[1]!.settings, byProduct()))
    expect(o.rows()).toBe(3)
    await waitFor(() => expect(label()).toBeUndefined())
  })

  it("a document among the screen fields does not break the screen", () => {
    const o = open({
      ...ENTRY,
      variants: [{ ...BY_CLIENT, screen: [RECORDER, STORE] }],
    })
    expect(o.region.querySelector(`[data-field-id="${STORE}"]`)).not.toBeNull()
  })

  /** Звіт, який уже відкрито з цими відборами поруч із відборами варіанта. */
  const opened = (
    over: Partial<typeof BY_CLIENT>,
    ...added: NonNullable<ReportSettings["filters"]>
  ) => {
    const variant = { ...BY_CLIENT, ...over }
    const { filters = [] } = variant
    const settings = reportVariantSettings(variant)
    return open(
      { ...ENTRY, variants: [variant] },
      undefined,
      {},
      {
        settings: { ...settings, filters: [...filters, ...added] },
      }
    )
  }
  const row = (o: ReturnType<typeof open>, field: string) =>
    o.region.querySelector(`[data-field-id="${field}"]`)
  const switchOff = (o: ReturnType<typeof open>, field: string) =>
    fireEvent.click(row(o, field)!.querySelector('input[type="checkbox"]')!)

  // Саме посилання: перелік за ним форма каже, тож рядок міг би взяти його собі.
  it("a filter an action added has a row; without it the variant's own stays in force", async () => {
    const own = {
      where: {
        ...{ attribute: CLIENT, op: "in" as const },
        value: [id(900), id(901)],
      },
    }
    const added = {
      where: { attribute: CLIENT, op: "eq" as const, value: id(900) },
    }
    const o = opened({ screen: [], filters: [own] }, added)
    switchOff(o, CLIENT)
    await o.form()
    expect(sent[0]!.settings.filters).toEqual([own])
  })

  it("a filter by a document has no row that would say «not selected»", () => {
    const sale = { type: "Document.Sale", id: id(5) }
    const document = {
      where: { attribute: RECORDER, op: "eq" as const, value: sale },
    }
    expect(row(opened({ screen: [] }, document), RECORDER)).toBeNull()
    cleanup()
    expect(row(opened({ screen: [RECORDER] }, document), RECORDER)).toBeNull()
  })

  it("the fixed filter of a card gets a row in the new report, also on a screen of one's own", async () => {
    const started: OpenReportStart[] = []
    const settings = reportVariantSettings(BY_CLIENT)
    const o = open(
      ENTRY,
      undefined,
      { openReport: () => (start) => void started.push(start) },
      { settings, look: { screen: [PRODUCT] } }
    )
    await o.show({ instance: "card", fixed: [eq(master)] as never })
    await o.form()
    const [asked] = sent.slice(-1)
    await asked!.answer(answer(asked!.settings, byClient()))
    fireEvent.click(cell(o, "165.000"), { detail: 1 })
    await later()
    await press('[data-do="order"]')
    await press('[data-do="order:asc"]')
    expect(started[0]!.choice.settings.filters).toEqual([eq(master)])
    expect(started[0]!.choice.look?.screen).toEqual([PRODUCT, CLIENT])
  })

  it("the condition of a cell replaces the shown filter and leaves the variant's hidden one", async () => {
    const hidden = {
      where: {
        not: { attribute: CLIENT, op: "eq" as const, value: id(900) },
      },
    }
    const chosen = {
      where: {
        ...{ attribute: CLIENT, op: "in" as const },
        value: [eq(master).where.value, id(901)],
      },
    }
    const o = await withMenu({}, byClient(), {
      ...ENTRY,
      variants: [{ ...BY_CLIENT, screen: [CLIENT], filters: [hidden, chosen] }],
    })
    fireEvent.click(o.cell("165.000"), { detail: 1 })
    await later()
    await press('[data-do="filter"]')
    await press('[data-do="filter:0"]')
    expect(o.started[0]!.choice.settings.filters).toEqual([hidden, eq(master)])
  })

  it("the days of the cell do not depend on a page of the report", async () => {
    const day = { type: "value" as const, value: "2026-12-05" }
    const parts = [{ rows: [{ field: PERIOD, step: "day" as const }] }]
    const seen: ReportCellInfo[] = []
    const entry = { ...ENTRY, variants: [{ ...BY_CLIENT, parts }] }
    const o = open(entry, undefined, {
      reportItems: { Sales: (one) => (seen.push(one), []) },
    })
    await o.form()
    const cells = [{ value: "5.000" }]
    await sent[0]!.answer(
      answer(sent[0]!.settings, {
        columns: [{ id: "c", node: [], measure: QUANTITY, path: [] }],
        rows: [{ node: [0], key: [day], cells }],
      })
    )
    fireEvent.click(cell(o, "5.000"), { detail: 1 })
    expect(seen[0]!.period).toEqual({ from: "2026-12-05", to: "2026-12-05" })
    expect(seen[0]!.keys).toEqual({})
  })

  it("two items with one id are two; one that throws is in the journal", async () => {
    const logged: unknown[] = []
    const ran: string[] = []
    const error = new TypeError("no such report")
    const o = await withMenu({
      log: (entry) => void logged.push(entry),
      reportItems: {
        Sales: () => [
          { id: "one", label: "First", onSelect: () => void ran.push("first") },
          {
            ...{ id: "one", label: "Second" },
            onSelect: () => {
              ran.push("second")
              throw error
            },
          },
        ],
      },
    })
    fireEvent.click(o.cell("165.000"), { detail: 1 })
    await later()
    await press('[data-do="app:1:one"]')
    expect(ran).toEqual(["second"])
    expect(logged).toContainEqual({
      ...{ kind: "form-handler-failed", object: "Report.Sales" },
      ...{ phase: "report-items", error },
    })
    // Третій натиск поспіль першої дії не повторює.
    ran.length = 0
    fireEvent.mouseDown(o.cell("165.000"), { detail: 1 })
    for (const detail of [1, 2, 3])
      fireEvent.click(o.cell("165.000"), { detail })
    expect(ran).toEqual(["first"])
  })

  it("two presses at once run the first action, and the menu does not stay", async () => {
    const o = await withMenu()
    // Новий натиск починає `mousedown`: без нього вікно вище вважало б `click`
    // залишком свого.
    fireEvent.mouseDown(o.cell("165.000"), { detail: 1 })
    fireEvent.click(o.cell("165.000"), { detail: 1 })
    fireEvent.click(o.cell("165.000"), { detail: 2 })
    await later()
    await waitFor(() =>
      expect(document.querySelector('[role="menu"]')).toBeNull()
    )
    expect(
      document.querySelector('[data-region="report-drill"]')
    ).not.toBeNull()
  })

  it("the items of the application stand first and get the cell by names", async () => {
    const seen: ReportCellInfo[] = []
    const picked: string[] = []
    const o = await withMenu({
      reportItems: {
        Sales: (one) => {
          seen.push(one)
          return one.keys["product"] === undefined
            ? []
            : [
                {
                  ...{ id: "own", label: "Prices of the product" },
                  onSelect: () => void picked.push("own"),
                },
              ]
        },
      },
    })
    expect(seen).toEqual([])
    fireEvent.click(o.cell("165.000"), { detail: 1 })
    await later()
    expect(items()[0]).toBe("Prices of the product")
    expect(seen[0]).toEqual({
      ...{ report: "Report.Sales", measure: "quantity", value: "165.000" },
      keys: {
        client: {
          ...{ type: "ref", object: "Catalog.Client" },
          key: eq(master).where.value,
        },
        product: {
          ...{ type: "ref", object: "Catalog.Product" },
          key: eq(anchor).where.value,
        },
      },
      ...{ period: BY_CLIENT.period, locale: "en" },
    })
    await press('[data-do="app:0:own"]')
    expect(picked).toEqual(["own"])
  })

  it("an application that throws loses its items, not the menu", async () => {
    const logged: unknown[] = []
    const error = new Error("boom")
    const o = await withMenu({
      log: (entry) => void logged.push(entry),
      reportItems: {
        Sales: () => {
          throw error
        },
      },
    })
    fireEvent.click(o.cell("165.000"), { detail: 1 })
    await later()
    expect(document.querySelector('[data-do="drill"]')).not.toBeNull()
    expect(logged).toContainEqual({
      ...{ kind: "form-handler-failed", object: "Report.Sales" },
      ...{ phase: "report-items", error },
    })
  })
})

it("each instance of a screen is judged by its own settings", async () => {
  const settings = (attribute: string): ReportChoice => ({
    settings: {
      ...reportVariantSettings(BY_CLIENT),
      filters: [{ where: { attribute, op: "isNull" } }],
    },
  })
  const good = settings(STORE)
  const gone = settings(id(999))
  const o = open(ENTRY, undefined, {}, good)
  await o.show({ instance: "gone", initial: gone, auto: true })
  expect(o.text()).toContain(en["report.stuck"])
  expect(sent).toEqual([])
  await o.show({ instance: "good", initial: good, auto: true })
  expect(o.text()).not.toContain(en["report.stuck"])
  expect(sent.map((one) => one.settings)).toEqual([good.settings])
})

// Поле через посилання на екрані зветься `id` поля, а людина бачить його назву.
it.each([
  ["declared", id(14), "Group of the buyer"],
  ["a path of the person", BUYER_PATH, PATH_TITLE],
])(
  "a field through a reference, %s, is said by its title everywhere, never by its id",
  async (what, GROUP, TITLE) => {
    const entry: CatalogEntryReport = {
      ...ENTRY,
      fields: [
        ...ENTRY.fields,
        ...(what !== "declared"
          ? []
          : [
              {
                ...{ id: GROUP, name: "group", title: { en: TITLE } },
                from: [
                  {
                    ...{ source: id(2), attribute: "buyer" },
                    through: [{ object: TARGET.id, attribute: BUYER_TITLE }],
                  },
                ],
              },
            ]),
      ],
      variants: [
        variant(103, "By group", [GROUP], {
          screen: [GROUP],
          filters: [
            { where: { attribute: GROUP, op: "startsWith", value: "No" } },
          ],
        }),
      ],
    }
    const later = () =>
      act(async () => void (await new Promise((done) => setTimeout(done, 20))))
    const o = open(entry, undefined, { openReport: () => () => {} })
    await o.form()
    // Ключ — лише значення: поле йому дає вузол варіанта.
    const { result } = part([[STORE]], [], [QUANTITY])
    await sent[0]!.answer(answer(sent[0]!.settings, result))

    // Рядок «Відбір» над числами.
    expect(o.region.querySelector("dl")!.textContent).toContain(TITLE)
    const quick = o.region.querySelector(`[data-field-id="${GROUP}"]`)!
    expect(quick.textContent).toContain(TITLE)
    fireEvent.click(cell(o, "1,295.000"), { detail: 1 })
    await later()
    fireEvent.click(document.querySelector('[data-do="filter"]')!)
    await later()
    expect(document.querySelector('[data-do="filter:0"]')!.textContent).toBe(
      `${TITLE}: North`
    )
    expect(document.body.textContent).not.toContain(GROUP)
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await later()

    fireEvent.click(o.region.querySelector('[data-action="settings"]')!)
    await later()
    const window = document.querySelector<HTMLElement>(
      '[data-region="report-settings"]'
    )!
    for (const tab of ["report.filter", "report.order"] as const) {
      fireEvent.click(within(window).getByRole("tab", { name: en[tab] }))
      await later()
      expect(window.textContent, tab).toContain(TITLE)
      expect(document.body.textContent, tab).not.toContain(GROUP)
    }
  }
)

// Шлях у ключі клітинки: відбір, порядок і розшифровка беруть його як звичайне
// поле, а група «немає доступу» відмовляє словами.
it("the menu of a number works with a path in its key", async () => {
  const entry: CatalogEntryReport = {
    ...ENTRY,
    variants: [variant(103, "By path", [STORE])],
  }
  const initial = {
    settings: {
      ...reportStartSettings(entry.variants[0]!),
      parts: [{ rows: [{ field: BUYER_PATH }] }],
      measures: [QUANTITY],
    },
  }
  const started: { choice: ReportChoice }[] = []
  const o = open(
    entry,
    undefined,
    { openReport: () => (start) => void started.push(start) },
    initial
  )
  const later = () =>
    act(async () => void (await new Promise((done) => setTimeout(done, 20))))
  const press = async (selector: string) => {
    fireEvent.click(document.querySelector(selector)!)
    await later()
  }
  await o.form()
  const { result } = part([[STORE]], [], [QUANTITY])
  const [total, first, ...rest] = result.rows
  const hidden = { ...first!, key: [{ type: "noAccess" as const }] }
  await sent[0]!.answer(
    answer(sent[0]!.settings, { ...result, rows: [total!, hidden, ...rest] })
  )
  expect(sent[0]!.settings.parts).toEqual(initial.settings.parts)

  const [seen] = rest
  const text = (seen!.key[0] as { value: string }).value
  const by = {
    where: { attribute: BUYER_PATH, op: "eq", value: text },
  }
  for (const steps of [
    ['[data-do="filter"]', '[data-do="filter:0"]'],
    ['[data-do="order"]', '[data-do="order:asc"]'],
  ]) {
    fireEvent.contextMenu(cell(o, text))
    await later()
    for (const step of steps) await press(step)
  }
  expect(started[0]!.choice.settings.filters).toEqual([by])
  expect(started[1]!.choice.settings.order).toEqual([
    { by: BUYER_PATH, direction: "asc" },
  ])
  fireEvent.contextMenu(cell(o, text))
  await later()
  await press('[data-do="drill"]')
  const drill = document.querySelector('[data-region="report-drill"]')!
  expect(drill.textContent).toContain(`${PATH_TITLE}: ${text}`)
  fireEvent.click(within(drill as HTMLElement).getByText("Product"))
  await later()
  expect(started[2]!.choice.settings).toMatchObject({
    ...{ parts: [{ rows: [{ field: PRODUCT }] }], filters: [by] },
  })

  fireEvent.contextMenu(cell(o, "no access"))
  await later()
  expect(document.querySelector('[data-do="drill"]')!.textContent).toBe(
    en["report.drill"] + en["report.drillNoAccess"]
  )
  expect(document.querySelector('[data-do="filter"]')).toBeNull()
})

describe("a filter by a measure", () => {
  const by = (attribute: string, value: string) => ({
    where: { attribute, op: "gt" as const, value },
  })
  const FIELD = {
    where: { attribute: STORE, op: "startsWith" as const, value: "N" },
  }
  const about = (o: ReturnType<typeof open>) =>
    o.region.querySelector('[data-about="filter"]')!.textContent
  const start = async (
    filters: ReportSettings["filters"],
    { parts }: Pick<ReportSettings, "parts"> = reportVariantSettings(BY_CLIENT)
  ) => {
    const settings = { ...reportVariantSettings(BY_CLIENT), filters, parts }
    const o = open(ENTRY, undefined, {}, { settings })
    await o.form()
    return o
  }

  it("is said by the name of the measure, with what the totals cover", async () => {
    const o = await start([by(QUANTITY, "100"), FIELD])
    expect(sent[0]!.settings.filters).toEqual([by(QUANTITY, "100"), FIELD])
    await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
    expect(about(o)).toMatch(/^FilterQuantity is greater than 100.* and Store/)
    expect(about(o)).toContain(`. ${en["report.totalsAll"]}`)
    expect(o.region.textContent).not.toContain(QUANTITY)
    expect(o.region.textContent).not.toContain("report.totalsAll")
  })

  it("a filter by a field alone says nothing of the totals", async () => {
    const o = await start([FIELD])
    await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
    expect(about(o)).toContain("Store")
    expect(about(o)).not.toContain(en["report.totalsAll"])
  })

  it("a filter of a part stands by the title of its table, and not over the numbers", async () => {
    const variant = reportVariantSettings(BY_CLIENT)
    const [one] = variant.parts
    const o = await start([FIELD], {
      ...variant,
      parts: [
        { ...one!, title: "<b>Mine</b>", filters: [by(QUANTITY, "100")] },
        { ...one!, filters: [FIELD] },
        one!,
      ],
    })
    const made = byClient()
    await sent[0]!.answer(answer(sent[0]!.settings, [made, made, made]))
    const [own, second, plain] = [
      ...o.region.querySelectorAll<HTMLElement>("[data-part]"),
    ].map((table) => table.querySelector("caption")?.textContent)
    expect(own).toMatch(/^<b>Mine<\/b> · Quantity is greater than 100/)
    expect(own).toContain(en["report.totalsAll"])
    expect(second).toMatch(/^Store .*N$/)
    // Ні назви, ні свого відбору: над списком нічого немає.
    expect(plain).toBeUndefined()
    expect(about(o)).toMatch(/^FilterStore/)
    expect(about(o)).not.toContain("Quantity")
  })

  it("a filter of a field stands there too, after the name of its field", async () => {
    const o = await start([], {
      parts: [
        {
          filters: [FIELD],
          rows: [
            {
              field: CLIENT,
              rows: [{ field: PRODUCT, filters: [by(QUANTITY, "100")] }],
            },
          ],
        },
      ],
    })
    await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
    const caption = o.region.querySelector("[data-part] caption")!.textContent
    expect(caption).toMatch(/^Store .*N; Product: Quantity is greater than 100/)
    expect(caption!.split(en["report.totalsAll"])).toHaveLength(2)
  })

  /** Відповідь, у якій від частини лишився підсумок. */
  const onlyTotal = (sales?: Parameters<typeof part>[3]) => {
    const { result } = part([[CLIENT, PRODUCT]], [], [QUANTITY], sales)
    const rows = result.rows.filter(({ node }) => node.length === 0)
    expect(rows).toHaveLength(1)
    return { ...result, rows }
  }
  const NONE = en["report.noRowPasses"]
  const OLD = en["report.empty"]

  it("that no row passes leaves the total and says so, in a single part too", async () => {
    const o = await start([by(QUANTITY, "1000000")])
    await sent[0]!.answer(answer(sent[0]!.settings, onlyTotal()))
    const body = o.region.querySelector("tbody")!
    expect(o.rows()).toBe(1)
    expect(body.querySelector("[data-row-key]")!.textContent).toBe(
      "Total1,435.000"
    )
    // Слова — під підсумком.
    expect(body.textContent).toContain(`Total1,435.000${NONE}`)
    expect(o.text()).not.toContain(OLD)
  })

  // Мутація: судять лише спільні відбори.
  it.each(["the report", "the part"])(
    "says it of the part alone when another one has rows, by a filter of %s",
    async (place) => {
      const variant = reportVariantSettings(BY_CLIENT)
      const [one] = variant.parts
      const filters = [by(QUANTITY, "1000000")]
      const isShared = place === "the report"
      const o = await start(isShared ? filters : [], {
        parts: [one!, isShared ? one! : { ...one!, filters }],
      })
      await sent[0]!.answer(
        answer(sent[0]!.settings, [byClient(), onlyTotal()])
      )
      const [full, empty] = [...o.region.querySelectorAll("tbody")]
      expect(full!.textContent).not.toContain(NONE)
      expect(empty!.textContent).toContain(`Total1,435.000${NONE}`)
      expect(o.text()).not.toContain(OLD)
    }
  )

  it.each<[string, () => typeof FIELD, () => ReportResultPart]>([
    ["by a field alone", () => FIELD, () => onlyTotal([])],
    // Поле не лишає самого підсумку з числами; слова однаково старі.
    ["by a field with a number in the total", () => FIELD, () => onlyTotal()],
    [
      "by a measure over no movements",
      () => by(QUANTITY, "1000000") as never,
      () => onlyTotal([]),
    ],
  ])(
    "%s without rows keeps the words of an empty report",
    async (_, filter, result) => {
      const o = await start([filter()])
      await sent[0]!.answer(answer(sent[0]!.settings, result()))
      expect(o.text()).toContain(OLD)
      expect(o.text()).not.toContain(NONE)
      expect(o.rows()).toBe(0)
    }
  )
})

describe("the settings window", () => {
  const later = () =>
    act(async () => void (await new Promise((done) => setTimeout(done, 20))))
  const inWindow = () =>
    within(
      document.querySelector<HTMLElement>('[data-region="report-settings"]')!
    )
  const isOpen = () =>
    document.querySelector('[data-region="report-settings"]') !== null
  const tab = async (name: string) => {
    fireEvent.click(inWindow().getByRole("tab", { name }))
    await later()
  }
  const press = async (name: string) => {
    fireEvent.click(inWindow().getByRole("button", { name }))
    await later()
  }
  const settle = async (o: Awaited<ReturnType<typeof formed>>) => {
    fireEvent.click(o.region.querySelector('[data-action="settings"]')!)
    await later()
  }
  const structure = () =>
    document.querySelector<HTMLElement>('[data-region="report-structure"]')!
  /** Рядки дерева з відступом рівня. */
  const tree = () =>
    [...structure().querySelectorAll('[role="treeitem"]')].map(
      (one) =>
        "  ".repeat(Number(one.getAttribute("aria-level")) - 1) +
        one.querySelector(".simetra-tree__name")!.textContent
    )
  const item = (name: string, nth = 0) =>
    [...structure().querySelectorAll<HTMLElement>('[role="treeitem"]')].filter(
      (one) => one.querySelector(".simetra-tree__name")!.textContent === name
    )[nth]!
  const choose = async (name: string, nth?: number) => {
    fireEvent.click(item(name, nth))
    await later()
  }
  /** Кнопка над деревом. */
  const act_ = async (name: string) => {
    fireEvent.click(structure().querySelector(`[data-press="${name}"]`)!)
    await later()
  }
  const removeField = async (name: string) => {
    await choose(name)
    await act_("remove")
  }
  /** Вибір поля у вікні вибору за його назвою. */
  const take = async (name: string) => {
    const window = document.querySelector<HTMLElement>(
      '[data-region="report-fields"]'
    )!
    const row = [
      ...window.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    ].find(
      (one) => one.querySelector(".simetra-tree__name")!.textContent === name
    )!
    fireEvent.click(row)
    await later()
    fireEvent.click(window.querySelector('[data-action="take"]')!)
    await later()
  }
  const reason = () =>
    document.querySelector('[data-part="refusal"]')!.textContent
  const styleNumber = async (o: Awaited<ReturnType<typeof formed>>) => {
    fireEvent.click(cell(o, "165.000"), { detail: 1 })
    await later()
    fireEvent.click(document.querySelector('[data-do="style"]')!)
    await later()
    fireEvent.click(document.querySelector('[data-do="style:green"]')!)
    await later()
  }
  const palette = (o: { region: HTMLElement }) =>
    o.region.querySelector("[data-palette]")!.getAttribute("data-palette")

  // Мутація: пункт вернувся в «…» — кнопка «…» без власних варіантів ожила б.
  it("opens from the button beside «Form», also before the first numbers; «…» does not offer it", async () => {
    const o = open()
    const bar = () =>
      [...o.region.querySelectorAll("header button")].map(
        (one) => one.getAttribute("aria-label") ?? one.textContent
      )
    expect(bar().slice(-2)).toEqual([en["report.form"], en["report.settings"]])
    await o.show({ onOpenAgain: () => {} })
    expect(bar().slice(-1)).toEqual([en["report.more"]])
    fireEvent.click(within(o.region).getByLabelText(en["report.more"]))
    await later()
    expect(
      [...document.querySelectorAll("[data-do]")].map((one) => one.textContent)
    ).toEqual([en["report.openAgain"]])
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await later()
    const button = o.region.querySelector<HTMLElement>(
      '[data-action="settings"]'
    )!
    button.focus()
    fireEvent.click(button)
    await later()
    expect(isOpen()).toBe(true)
    await press(en["action.cancel"])
    expect(isOpen()).toBe(false)
    expect(document.activeElement).toBe(button)
  })

  it("changes the groups, the measures and the look at once, with «Form»", async () => {
    const o = await formed()
    await settle(o)
    await removeField("Product")
    await choose("Whole report")
    await tab("Measures")
    fireEvent.click(inWindow().getByLabelText("Sum"))
    await later()
    await press("Move up: Sum")
    await tab("Look")
    fireEvent.click(inWindow().getByLabelText(/^Green/))
    // До «Form» звіт про копію не знає.
    expect(sent).toHaveLength(1)
    expect(palette(o)).toBe("blue")
    await press("Form")
    expect(isOpen()).toBe(false)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.settings).toMatchObject({
      parts: [{ rows: [{ field: CLIENT }] }],
      measures: [SUM, QUANTITY],
    })
    expect(sent[1]!.settings).not.toHaveProperty("look")
    expect(sent[1]!.settings).not.toHaveProperty("off")
    // Старі числа стоять зі своїм виглядом, доки не прийшли нові.
    expect(palette(o)).toBe("blue")
    const { result } = part([[CLIENT]], [], [SUM, QUANTITY])
    await sent[1]!.answer(answer(sent[1]!.settings, result))
    expect(palette(o)).toBe("green")
    expect(o.variant("Changed").getAttribute("aria-pressed")).toBe("true")
  })

  it("offers the stripes only without colour, while a table of the report has no groups", async () => {
    const o = await formed()
    await settle(o)
    const stripes = () => inWindow().queryByLabelText(en["tableLook.stripes"])
    await choose("Whole report")
    await tab("Look")
    fireEvent.click(inWindow().getByLabelText(/^Without colour/))
    await later()
    // Клієнт, а в ньому товар: смуг така таблиця не має
    expect(stripes()).toBeNull()
    await removeField("Product")
    await choose("Whole report")
    await tab("Look")
    expect(stripes()).not.toBeNull()
    fireEvent.click(inWindow().getByLabelText(/^Green/))
    await later()
    expect(stripes()).toBeNull()
  })

  it("left with a change it asks; «Leave» changes nothing, «Stay» keeps the copy", async () => {
    const o = await formed()
    await settle(o)
    await press("Cancel")
    expect(isOpen()).toBe(false)
    await settle(o)
    await removeField("Client")
    await press("Cancel")
    const ask = () =>
      document.querySelector<HTMLElement>('[data-region="exit-question"]')
    fireEvent.click(within(ask()!).getByRole("button", { name: "Stay" }))
    await later()
    expect(tree()).toEqual(["Whole report", "  List: Total"])
    await press("Cancel")
    fireEvent.click(within(ask()!).getByRole("button", { name: "Discard" }))
    await later()
    expect(isOpen()).toBe(false)
    expect(sent).toHaveLength(1)
    expect(o.variant("By client").getAttribute("aria-pressed")).toBe("true")
  })

  it("without a measure nothing is formed: the window leads to the tab and says why", async () => {
    const o = await formed()
    await settle(o)
    await tab("Measures")
    fireEvent.click(inWindow().getByLabelText("Quantity"))
    await later()
    await tab("Look")
    await press("Form")
    expect(sent).toHaveLength(1)
    expect(
      inWindow()
        .getByRole("tab", { name: /^Measures/ })
        .getAttribute("aria-selected")
    ).toBe("true")
    // Вкладка каже причину очима, а диктор чує її раз, знизу вікна.
    expect(inWindow().queryByRole("alert")).toBeNull()
    expect(reason()).toBe("Choose at least one measure.")
  })

  it("a name is formatted at once, without a request, and again is not", async () => {
    const o = await formed()
    const styled = () => o.region.querySelectorAll('[data-style="red"]').length
    const red = async () => {
      const name = [...o.region.querySelectorAll("[data-place]")].find(
        (one) => one.textContent === "Master"
      )!
      fireEvent.contextMenu(name)
      await later()
      fireEvent.click(document.querySelector('[data-do="style"]')!)
      await later()
      fireEvent.click(document.querySelector('[data-do="style:red"]')!)
      await later()
    }
    expect(styled()).toBe(0)
    await red()
    expect(styled()).toBe(1)
    await red()
    expect(styled()).toBe(0)
    expect(sent).toHaveLength(1)
  })

  it("a number opens the settings with a rule about it", async () => {
    const o = await formed()
    await styleNumber(o)
    expect(inWindow().getByLabelText<HTMLInputElement>("Value").value).toBe(
      "165.000"
    )
    // Набране, а не додане «Form» теж бере.
    await press("Form")
    await sent[1]!.answer(answer(sent[1]!.settings, byClient()))
    expect(o.region.querySelectorAll('[data-style="green"]').length).toBe(2)
  })

  describe("a field with rules of its own", () => {
    const RED = {
      when: { attribute: QUANTITY, op: "gt" as const, value: "0" },
      style: "red" as const,
    }
    const own = async () => {
      const inside = { field: PRODUCT, format: [RED] }
      const o = open({
        ...ENTRY,
        variants: [
          {
            ...BY_CLIENT,
            parts: [{ rows: [{ field: CLIENT, rows: [inside] }] }],
          },
        ],
      })
      await o.form()
      await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
      return o
    }
    const styleOf = (o: Awaited<ReturnType<typeof own>>, text: string) =>
      cell(o, text).closest("[data-style]")?.getAttribute("data-style") ??
      cell(o, text).querySelector("[data-style]")?.getAttribute("data-style")

    // Мутація: правило стає спільним, а своє поля діє після нього.
    it("takes the rule about its number, so the press is seen", async () => {
      const o = await own()
      expect(styleOf(o, "165.000")).toBe("red")
      await styleNumber(o)
      expect(item("Product").getAttribute("aria-selected")).toBe("true")
      await press("Form")
      await sent[1]!.answer(answer(sent[1]!.settings, byClient()))
      // Набране правило — «менше за натиснуте»: діє на сусідів того самого рівня.
      expect(styleOf(o, "15.000")).toBe("green")
      expect(styleOf(o, "165.000")).toBe("red")
      // Число іншого рівня правила поля не чує.
      expect(styleOf(o, "180.000")).toBeUndefined()
    })

    it("takes the rule about its name at once, and gives it back", async () => {
      const o = await own()
      const toggle = async () => {
        fireEvent.contextMenu(cell(o, "Anchor"))
        await later()
        fireEvent.click(document.querySelector('[data-do="style"]')!)
        await later()
        fireEvent.click(document.querySelector('[data-do="style:green"]')!)
        await later()
      }
      await toggle()
      expect(styleOf(o, "Anchor")).toBe("green")
      expect(sent).toHaveLength(1)
      await settle(o)
      await choose("Product")
      await tab("Formatting")
      expect(
        inWindow().getAllByRole("button", { name: /^Remove: / })
      ).toHaveLength(2)
      await press(en["action.cancel"])
      await toggle()
      expect(styleOf(o, "Anchor")).toBeUndefined()
    })

    const pressStyle = async (
      o: Awaited<ReturnType<typeof own>>,
      name: string
    ) => {
      fireEvent.contextMenu(cell(o, name))
      await later()
      fireEvent.click(document.querySelector('[data-do="style"]')!)
      await later()
      fireEvent.click(document.querySelector('[data-do="style:green"]')!)
      await later()
    }
    const list = (field: string, rule?: typeof RED) => ({
      rows: [{ field }],
      ...(rule === undefined ? {} : { format: [rule] }),
    })

    // Мутація: дія шукає правило лише в останньому місці, і спільне не зняти.
    it("a shared rule is taken off where it stands", async () => {
      const shared = {
        when: {
          attribute: CLIENT,
          op: "eq" as const,
          value: (keyPart(CLIENT, "Master").value as { id: string }).id,
        },
        style: "green" as const,
      }
      const o = open({
        ...ENTRY,
        variants: [
          { ...BY_CLIENT, format: [shared], parts: [list(CLIENT, RED)] },
        ],
      })
      await o.form()
      const { result } = part([[CLIENT]], [], [QUANTITY])
      await sent[0]!.answer(answer(sent[0]!.settings, result))
      expect(styleOf(o, "Master")).toBe("green")
      await pressStyle(o, "Master")
      expect(styleOf(o, "Master")).toBeUndefined()
      await pressStyle(o, "Master")
      expect(styleOf(o, "Master")).toBe("green")
    })

    // Мутація: не питають, чи числа вибраного варіанта: дерева в обох однакові.
    it("a press on numbers of another variant leaves the chosen one alone", async () => {
      const o = open({
        ...ENTRY,
        variants: [
          { ...BY_CLIENT, parts: [list(CLIENT, RED)] },
          { ...BY_PRODUCT, parts: [list(CLIENT, RED)] },
        ],
      })
      await o.form()
      const { result } = part([[CLIENT]], [], [QUANTITY])
      await sent[0]!.answer(answer(sent[0]!.settings, result))
      fireEvent.click(o.variant("By product"))
      await later()
      await pressStyle(o, "Master")
      expect(styleOf(o, "Master")).toBe("green")
      await settle(o)
      await choose("List: Client")
      await tab("Formatting")
      expect(
        inWindow().getAllByRole("button", { name: /^Remove: / })
      ).toHaveLength(1)
      await press(en["action.cancel"])
      // Правило про число теж не знаходить тут свого місця.
      fireEvent.click(cell(o, "180.000"), { detail: 1 })
      await later()
      fireEvent.click(document.querySelector('[data-do="style"]')!)
      await later()
      fireEvent.click(document.querySelector('[data-do="style:green"]')!)
      await later()
      expect(item("Whole report").getAttribute("aria-selected")).toBe("true")
    })

    // Мутації: місце звіряють лише за номером; питають не ті числа.
    it("a press on numbers of another structure leaves the chosen one alone", async () => {
      const o = open({
        ...ENTRY,
        variants: [{ ...BY_CLIENT, parts: [list(CLIENT, RED), list(PRODUCT)] }],
      })
      await o.form()
      const lists = [CLIENT, PRODUCT].map(
        (field) => part([[field]], [], [QUANTITY]).result
      )
      await sent[0]!.answer(answer(sent[0]!.settings, lists))
      await settle(o)
      await choose("List: Client")
      await act_("down")
      await press("Form")
      expect(sent).toHaveLength(2)
      await pressStyle(o, "Master")
      expect(styleOf(o, "Master")).toBe("green")
      await settle(o)
      for (const [name, count] of [
        ["List: Product", 0],
        ["List: Client", 1],
      ] as const) {
        await choose(name)
        await tab("Formatting")
        expect(
          inWindow().queryAllByRole("button", { name: /^Remove: / })
        ).toHaveLength(count)
      }
    })
  })

  it("the window a number opened stays when the numbers it left arrive", async () => {
    const o = await formed()
    await o.form()
    await styleNumber(o)
    await removeField("Client")
    await sent[1]!.answer(answer(sent[1]!.settings, byClient()))
    await later()
    expect(isOpen()).toBe(true)
    expect(tree()).toEqual(["Whole report", "  List: Total"])
  })

  it("a rule that cannot be read is not dropped: the window leads to it", async () => {
    const o = await formed()
    await settle(o)
    await tab("Formatting")
    const value = inWindow().getByLabelText<HTMLInputElement>("Value")
    fireEvent.change(value, { target: { value: "10,5x" } })
    fireEvent.blur(value)
    await later()
    await tab("Look")
    await press("Form")
    expect(sent).toHaveLength(1)
    expect(
      inWindow()
        .getByRole("tab", { name: /^Formatting/ })
        .getAttribute("aria-selected")
    ).toBe("true")
  })

  it("without the last rule the focus stands on the first field of a new one", async () => {
    const o = await formed()
    await styleNumber(o)
    await press("Add a rule")
    await press(
      inWindow()
        .getAllByRole("button")
        .find((one) => one.dataset.part === "remove")!.textContent!
    )
    expect(
      document.activeElement?.closest(".simetra-settings__rule")
    ).not.toBeNull()
  })

  it("«Form» without a change leaves the variant as it is", async () => {
    const o = await formed()
    await settle(o)
    await press("Form")
    await sent[1]!.answer(answer(sent[1]!.settings, byClient()))
    expect(sent[1]!.settings).toEqual(sent[0]!.settings)
    expect(o.variant("By client").getAttribute("aria-pressed")).toBe("true")
  })

  it("«on the screen» unticked takes the row of an added filter away", async () => {
    const filters = [
      { where: { attribute: CLIENT, op: "eq" as const, value: id(900) } },
    ]
    const settings = { ...reportVariantSettings(BY_CLIENT), filters }
    const o = open(ENTRY, undefined, {}, { settings })
    const row = () => o.region.querySelector(`[data-field-id="${CLIENT}"]`)
    expect(row()).not.toBeNull()
    await settle(o)
    await tab("Filter")
    const box = () =>
      inWindow().getByRole<HTMLInputElement>("checkbox", {
        name: /on the screen/i,
        checked: true,
      })
    fireEvent.click(box())
    await later()
    await press("Form")
    expect(sent[0]!.settings.filters).toHaveLength(1)
    expect(row()).toBeNull()
  })

  it("a filter by a measure is a comparison with a number, and goes away with its line", async () => {
    const filters = [
      { where: { attribute: QUANTITY, op: "gt" as const, value: "100" } },
    ]
    const settings = { ...reportVariantSettings(BY_CLIENT), filters }
    const o = open(ENTRY, undefined, {}, { settings })
    await settle(o)
    await tab("Filter")
    const line = () =>
      document.querySelector<HTMLElement>(
        `[data-region="selected"] [data-field-id="${QUANTITY}"]`
      )!
    expect(line().querySelector('[role="combobox"]')!.textContent).toBe(
      "is greater than"
    )
    expect(line().textContent).toContain("Quantity: 100")
    // Діє після згортання: підсумок лишається повним, і про це сказано.
    expect(line().textContent).toContain(en["report.totalsAll"])
    // Серед швидких відборів показник не стоїть.
    expect(line().textContent).not.toContain(en["report.onScreen"])
    expect(document.body.textContent).not.toContain(QUANTITY)
    await press("Form")
    expect(sent[0]!.settings.filters).toEqual(filters)
    await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
    await settle(o)
    await tab("Filter")
    fireEvent.click(line().querySelector('[data-part="remove"]')!)
    await later()
    await press("Form")
    expect(sent[1]!.settings).not.toHaveProperty("filters")
  })

  describe("the structure", () => {
    const opened = async (entry?: CatalogEntryReport) => {
      const o = entry === undefined ? await formed() : open(entry)
      await settle(o)
      return o
    }

    it("a new table asks for its first field, waits for its columns, and goes with the report", async () => {
      await opened()
      expect(tree()).toEqual([
        "Whole report",
        "  List: Client / Product",
        ...["    Client", "      Product"],
      ])
      await act_("newTable")
      await take("Product")
      expect(tree().slice(4)).toEqual([
        "  Table: Product",
        ...["    Rows", "      Product", "    Columns"],
      ])
      // Щойно додане — ще не помилка.
      const refused = () =>
        [...structure().querySelectorAll('[data-mark="refusal"]')].map(
          (one) => one.closest("[role=treeitem]")!.textContent
        )
      expect([reason(), refused()]).toEqual(["", []])
      await choose("Whole report")
      await press("Form")
      expect(sent).toHaveLength(1)
      expect(reason()).toBe("«Table: Product»: Add a field to the columns.")
      // «Form» веде до самого місця.
      expect(refused()).toHaveLength(1)
      expect(item("Columns").getAttribute("aria-selected")).toBe("true")
      expect(item("Columns").getAttribute("aria-label")).toBe(
        "Columns, no fields yet, Add a field to the columns."
      )

      await act_("add")
      await take("Store")
      await choose("Table: Product × Store · Quantity")
      fireEvent.click(inWindow().getByLabelText(en["report.ownMeasures"]))
      await later()
      await press("Form")
      expect(sent[1]!.settings.parts).toEqual([
        BY_CLIENT.parts[0],
        {
          rows: [{ field: PRODUCT }],
          cols: [{ field: STORE }],
          measures: [QUANTITY],
        },
      ])
    })

    it("fields of one row move together, and a period does not take the place of one", async () => {
      const rows = [
        { field: CLIENT },
        { field: PRODUCT, with: [{ field: STORE }] },
      ]
      await opened({
        ...ENTRY,
        variants: [{ ...BY_CLIENT, parts: [{ rows }] }],
      })
      expect(tree().slice(1)).toEqual([
        "  List: Client and Product, Store",
        ...["    Client", "    Product, Store"],
      ])
      await choose("Product, Store")
      await act_("in")
      expect(tree().slice(2)).toEqual(["    Client", "      Product, Store"])
      await act_("instead")
      const why = (name: string) =>
        [
          ...document.querySelectorAll<HTMLElement>(
            '[data-region="report-fields"] [role="treeitem"]'
          ),
        ]
          .find(
            (one) =>
              one.querySelector(".simetra-tree__name")!.textContent === name
          )!
          .getAttribute("aria-label")
      expect(why("Store")).toBe(`Store. ${en["report.twiceHere"]}`)
      await take("Document")
      expect(tree().slice(2)).toEqual(["    Client", "      Document, Store"])
      await press("Form")
      expect(sent[0]!.settings.parts[0]!.rows).toEqual([
        {
          field: CLIENT,
          rows: [{ field: RECORDER, with: [{ field: STORE }] }],
        },
      ])
    })

    // Мутації: порядок пропонує лише перше поле; своє в полі пише вузол без решти.
    it("the row of several fields is ordered by any of them, and keeps them all", async () => {
      const goods = { field: PRODUCT, with: [{ field: STORE }] }
      const parts = [{ rows: [{ field: CLIENT, rows: [goods] }] }]
      await opened({ ...ENTRY, variants: [{ ...BY_CLIENT, parts }] })
      await choose("Product, Store")
      expect(
        inWindow().getByRole("heading", { name: "Field: Product" })
      ).not.toBeNull()
      const order = inWindow().getByRole("combobox", {
        name: "Order “Product, Store”",
      })
      fireEvent.click(order, { detail: 0 })
      await later()
      const options = [
        ...document.querySelectorAll<HTMLElement>('[role="option"]'),
      ]
      // Товар прикладу цілі не має, тож і назви для порядку теж.
      expect(options.map((one) => one.textContent).slice(0, 5)).toEqual([
        "as the list",
        `Product: ${en["report.selfAsc"]}`,
        `Product: ${en["report.selfDesc"]}`,
        `Store: ${en["report.nameAsc"]}`,
        `Store: ${en["report.nameDesc"]}`,
      ])
      fireEvent.keyDown(options[4]!, { key: "Enter" })
      await later()
      await act_("swapUp")
      await press("Form")
      expect(JSON.stringify(sent[0]!.settings.parts)).toBe(
        JSON.stringify([
          {
            rows: [
              {
                ...goods,
                rows: [{ field: CLIENT }],
                order: [{ by: STORE, direction: "desc" }],
              },
            ],
          },
        ])
      )
    })

    it("a choice left without a field leaves no empty table behind", async () => {
      const o = await opened()
      const before = tree()
      for (const what of ["newTable", "newList", "add"]) {
        await act_(what)
        const window = document.querySelector<HTMLElement>(
          '[data-region="report-fields"]'
        )!
        fireEvent.click(within(window).getByRole("button", { name: "Cancel" }))
        await later()
      }
      expect(tree()).toEqual(before)
      await press("Cancel")
      expect(isOpen()).toBe(false)
      expect(o.variant("By client").getAttribute("aria-pressed")).toBe("true")
    })

    it("what was taken away and put back is not a change", async () => {
      const o = await opened()
      await choose("Product")
      await act_("swapUp")
      expect(tree().slice(2)).toEqual(["    Product", "      Client"])
      await act_("swapDown")
      await choose("List: Client / Product")
      const title = inWindow().getByLabelText<HTMLInputElement>("List", {
        selector: "input",
      })
      fireEvent.change(title, { target: { value: "Mine" } })
      await later()
      expect(tree()[1]).toBe("  List: Mine")
      fireEvent.change(title, { target: { value: "" } })
      await later()
      await press("Cancel")
      expect(isOpen()).toBe(false)
      expect(o.variant("By client").getAttribute("aria-pressed")).toBe("true")
    })

    // Мутація: сховане нижнє вікно розмонтовано, і недописане зникло.
    it("a rule begun for the whole report outlives a look at another item", async () => {
      await opened()
      await tab("Formatting")
      // Перше — усього звіту; у вибраного поля є свої правила.
      const value = () =>
        inWindow().getAllByLabelText<HTMLInputElement>("Value")[0]!
      fireEvent.change(value(), { target: { value: "12" } })
      fireEvent.blur(value())
      await later()
      await choose("Product")
      expect(value().closest("[hidden]")).not.toBeNull()
      await act_("out")
      await choose("Whole report")
      expect(value().value).toBe("12")
      expect(value().closest("[hidden]")).toBeNull()
    })

    it("a field that stands higher is off in the choice and says why; in a neighbour branch it is taken", async () => {
      await opened()
      await choose("Product")
      await act_("add")
      const row = () =>
        [
          ...document.querySelectorAll<HTMLElement>(
            '[data-region="report-fields"] [role="treeitem"]'
          ),
        ].find(
          (one) =>
            one.querySelector(".simetra-tree__name")!.textContent === "Client"
        )!
      expect(row().getAttribute("aria-label")).toBe(
        `Client. ${en["report.twiceAbove"]}`
      )
      await take("Client")
      expect(
        document.querySelector('[data-region="report-fields"]')
      ).not.toBeNull()
      fireEvent.keyDown(document.activeElement!, { key: "Escape" })
      await later()
      await choose("List: Client / Product")
      await act_("add")
      await take("Client")
      expect(tree().slice(2)).toEqual([
        ...["    Client", "      Product", "    Client"],
      ])
    })

    it("the reason names the place: below, in the rows, in the columns", async () => {
      await opened()
      const why = async (press_: string, field: string) => {
        await act_(press_)
        const row = [
          ...document.querySelectorAll<HTMLElement>(
            '[data-region="report-fields"] [role="treeitem"]'
          ),
        ].find(
          (one) =>
            one.querySelector(".simetra-tree__name")!.textContent === field
        )!
        const text = row.getAttribute("aria-label")
        fireEvent.keyDown(document.activeElement!, { key: "Escape" })
        await later()
        return text
      }
      await choose("Client")
      expect(await why("above", "Product")).toBe(
        `Product. ${en["report.twiceBelow"]}`
      )
      await act_("newTable")
      await take("Store")
      await choose("Columns")
      expect(await why("add", "Store")).toBe(`Store. ${en["report.twiceRows"]}`)
      await act_("add")
      await take("Client")
      await choose("Rows")
      expect(await why("add", "Client")).toBe(
        `Client. ${en["report.twiceCols"]}`
      )
    })

    describe("one more field in the row", () => {
      const pane = () =>
        [
          ...document.querySelectorAll<HTMLElement>(
            '[data-region="selected"] .simetra-settings__head'
          ),
        ].find((one) => one.closest("[hidden]") === null)!
      const more = () =>
        pane().querySelector<HTMLElement>('[data-action="beside"]')!
      const add = async () => {
        fireEvent.click(more())
        await later()
      }
      const beside = () =>
        [...pane().querySelectorAll('[data-part="remove-beside"]')].map((one) =>
          one.getAttribute("aria-label")
        )

      it("is added, formed, and taken out again; the focus stays in the row", async () => {
        const o = await opened()
        const before = JSON.stringify(sent[0]!.settings)
        await choose("Product")
        expect(pane().querySelector("h3")!.textContent).toBe("Field: Product")
        expect(more().textContent).toBe("One more field in this row…")
        await add()
        const choice = document.querySelector('[data-region="report-fields"]')!
        expect(choice.querySelector("h2")!.textContent).toBe(
          "One more field in the row “Product”"
        )
        // Те, що в рядку вже є, вимкнене з причиною; період — теж.
        const labels = [...choice.querySelectorAll('[role="treeitem"]')].map(
          (one) => one.getAttribute("aria-label")
        )
        expect(labels).toContain(`Product. ${en["report.twiceHere"]}`)
        expect(labels).toContain(`Month. ${en["report.pairPeriod"]}`)
        await take("Store")
        expect(tree().slice(1)).toEqual([
          "  List: Client / Product, Store",
          ...["    Client", "      Product, Store"],
        ])
        // «Замінити» міняє лише перше поле, і назва каже лише його.
        expect(pane().querySelector("h3")!.textContent).toBe("Field: Product")
        expect(beside()).toEqual(["Take “Store” out of the row"])
        await press("Form")
        expect(sent[1]!.settings.parts[0]!.rows[0]!.rows).toEqual([
          { field: PRODUCT, with: [{ field: STORE }] },
        ])

        await settle(o)
        await choose("Product, Store")
        expect(
          structure().querySelector('[data-press="remove"]')!.ariaLabel
        ).toBe("Take away the whole row “Product, Store”")
        const cross = pane().querySelector<HTMLElement>(
          '[data-part="remove-beside"]'
        )!
        cross.focus()
        fireEvent.click(cross)
        await later()
        expect(beside()).toEqual([])
        expect(document.activeElement).toBe(more())
        await press("Form")
        expect(JSON.stringify(sent[2]!.settings)).toBe(before)
      })

      it("a period stands alone and says why; a field of columns has words of its own", async () => {
        await opened()
        await act_("newTable")
        await take("Month")
        expect(more().getAttribute("aria-disabled")).toBe("true")
        const why = document.getElementById(
          more().getAttribute("aria-describedby")!
        )!
        expect(why.textContent).toBe(en["report.pairPeriod"])
        await add()
        expect(
          document.querySelector('[data-region="report-fields"]')
        ).toBeNull()
        await choose("Columns")
        await act_("add")
        await take("Client")
        expect(more().textContent).toBe("One more field in this column…")
        await add()
        expect(
          document.querySelector('[data-region="report-fields"] h2')!
            .textContent
        ).toBe("One more field in the column “Client”")
        await take("Store")
        expect(tree().at(-1)).toBe("      Client, Store")
        expect(beside()).toEqual(["Take “Store” out of the column"])
        expect(
          structure().querySelector('[data-press="remove"]')!.ariaLabel
        ).toBe("Take away the whole column “Client, Store”")
      })

      // Мутація: рядок документа вважають щойно доданим, і він дістає свій порядок.
      it("beside a document leaves the order of the person alone", async () => {
        const order = [{ by: QUANTITY, direction: "desc" as const }]
        await opened({
          ...ENTRY,
          variants: [
            { ...BY_CLIENT, order, parts: [{ rows: [{ field: RECORDER }] }] },
          ],
        })
        await choose("Document")
        await add()
        await take("Store")
        await press("Form")
        expect(sent[0]!.settings.order).toEqual(order)
        expect(sent[0]!.settings.parts).toEqual([
          { rows: [{ field: RECORDER, with: [{ field: STORE }] }] },
        ])
      })

      // Мутація: порядок зве поле повним шляхом, а хрестик поруч — ні.
      it("is ordered by under the name it has in the row", async () => {
        const o = open(
          ENTRY,
          undefined,
          {},
          {
            settings: {
              ...reportVariantSettings(BY_CLIENT),
              parts: [
                { rows: [{ field: BUYER, with: [{ field: BUYER_PATH }] }] },
              ],
            },
          }
        )
        await settle(o)
        await choose("buyer, title")
        fireEvent.click(
          inWindow().getByRole("combobox", { name: "Order “buyer, title”" }),
          { detail: 0 }
        )
        await later()
        expect(
          [...document.querySelectorAll('[role="option"]')].map(
            (one) => one.textContent
          )
        ).toContain("title: by name, A to Z")
      })

      // Мутація: назву додаткового беруть повз права.
      it("a closed one is not named, and can be taken out", async () => {
        const o = open(
          ENTRY,
          undefined,
          {},
          {
            settings: {
              ...reportVariantSettings(BY_CLIENT),
              parts: [
                { rows: [{ field: CLIENT, with: [{ field: BUYER_PATH }] }] },
              ],
            },
          }
        )
        rights.denied = "Catalog.Buyer"
        await settle(o)
        await choose("Client, Unavailable field")
        expect(beside()).toEqual(["Take “Unavailable field” out of the row"])
        fireEvent.click(
          pane().querySelector<HTMLElement>('[data-part="remove-beside"]')!
        )
        await later()
        expect(tree().at(-1)).toBe("    Client")
      })
    })

    it("another field in the place of one keeps what stands inside it", async () => {
      await opened()
      await choose("Client")
      await press(en["report.replaceMore"])
      await take("Store")
      expect(tree().slice(2)).toEqual(["    Store", "      Product"])
      await press("Form")
      expect(sent[1]!.settings.parts).toEqual([
        { rows: [{ field: STORE, rows: [{ field: PRODUCT }] }] },
      ])
    })

    it("what a field has of its own goes with it: an order and a rule, and none is left behind", async () => {
      const o = await opened()
      const before = JSON.stringify(sent[0]!.settings)
      await choose("Product")
      const order = () =>
        inWindow().getByRole("combobox", { name: "Order “Product”" })
      const pick = async (name: string) => {
        fireEvent.click(order(), { detail: 0 })
        await later()
        const option = [
          ...document.querySelectorAll<HTMLElement>('[role="option"]'),
        ].find((one) => one.textContent === name)!
        fireEvent.keyDown(option, { key: "Enter" })
        await later()
      }
      expect(order().textContent).toBe("as the list")
      await pick("Sum: the greatest first")
      expect(order().textContent).toBe("Sum: the greatest first")
      expect(
        item("Product").querySelector('[data-mark="order"]')
      ).not.toBeNull()
      // Набране правило не додано: «Сформувати» бере його в це саме поле.
      await tab("Formatting")
      const bound = inWindow()
        .getAllByLabelText("Value")
        .find((one) => one.closest("[hidden]") === null)!
      fireEvent.change(bound, { target: { value: "5" } })
      await later()
      await press("Form")
      const [part] = o.region.isConnected ? sent[1]!.settings.parts : []
      expect(part).toEqual({
        rows: [
          {
            field: CLIENT,
            rows: [{ field: PRODUCT, order: [{ by: SUM, direction: "desc" }] }],
          },
        ],
      })
      await settle(o)
      await choose("Product")
      expect(
        item("Product").querySelector('[data-mark="format"]')
      ).not.toBeNull()
      await pick("as the list")
      await press("Form")
      expect(JSON.stringify(sent[2]!.settings)).toBe(before)
    })

    const boundOf = () =>
      inWindow()
        .getAllByLabelText<HTMLInputElement>("Value")
        .find((one) => one.closest("[hidden]") === null)!
    const typeBound = async (value: string) => {
      fireEvent.change(boundOf(), { target: { value } })
      fireEvent.blur(boundOf())
      await later()
    }

    // Мутації: набране тримає одне місце на все вікно; поле розмонтовано.
    it("rules begun in several places wait and are all taken", async () => {
      const o = await opened()
      await tab("Formatting")
      await typeBound("12")
      await choose("Product")
      await tab("Formatting")
      await typeBound("7")
      await choose("Client")
      await choose("Product")
      expect(boundOf().value).toBe("7")
      await press("Form")
      await settle(o)
      const removals = () =>
        inWindow().queryAllByRole("button", { name: /^Remove: / })
      await tab("Formatting")
      expect(removals()).toHaveLength(1)
      await choose("Product")
      await tab("Formatting")
      expect(removals()).toHaveLength(1)
    })

    it("a period put under an order by a measure takes its own, and the window gives it", async () => {
      await opened({
        ...ENTRY,
        variants: [
          {
            ...BY_CLIENT,
            order: [{ by: QUANTITY, direction: "desc" as const }],
          },
        ],
      })
      await choose("Product")
      await act_("add")
      await take("Month")
      await press("Form")
      const { parts, order } = sent[0]!.settings
      expect(order).toEqual([{ by: QUANTITY, direction: "desc" }])
      expect(parts[0]!.rows[0]!.rows![0]!.rows).toEqual([
        {
          ...{ field: PERIOD, step: "month" },
          order: [{ by: PERIOD, direction: "asc" }],
        },
      ])
    })

    it("«Form» leads to the tab of the field that is refused", async () => {
      const order = [{ by: QUANTITY, direction: "desc" as const }]
      await opened({
        ...ENTRY,
        variants: [
          {
            ...BY_CLIENT,
            parts: [
              { rows: [{ field: CLIENT }], cols: [{ field: STORE, order }] },
            ],
          },
        ],
      })
      await choose("Client")
      await tab("Formatting")
      await press("Form")
      expect(sent).toHaveLength(0)
      expect(item("Store").getAttribute("aria-selected")).toBe("true")
      expect(
        inWindow()
          .getByRole("tab", { name: /^Order/ })
          .getAttribute("aria-selected")
      ).toBe("true")
      expect(reason()).toContain(en["report.refusedColumnsMeasure"])
    })

    it("a rule of a field that cannot be read is led to and not dropped", async () => {
      await opened()
      await choose("Product")
      await tab("Formatting")
      await typeBound("12abc")
      await choose("Client")
      await tab("Order")
      for (let i = 0; i < 2; i++) {
        await press("Form")
        expect(isOpen()).toBe(true)
        expect(item("Product").getAttribute("aria-selected")).toBe("true")
        expect(boundOf().value).toBe("12abc")
      }
      expect(sent).toHaveLength(1)
    })

    // Мутація: правило прибраного поля стає правилом усього звіту.
    it("a rule begun for a field goes away with the field", async () => {
      const o = await opened()
      await choose("Product")
      await tab("Formatting")
      const bound = inWindow()
        .getAllByLabelText("Value")
        .find((one) => one.closest("[hidden]") === null)!
      fireEvent.change(bound, { target: { value: "5" } })
      await later()
      await act_("remove")
      await press("Form")
      expect(sent[1]!.settings.parts).toEqual([{ rows: [{ field: CLIENT }] }])
      await settle(o)
      await tab("Formatting")
      expect(inWindow().queryByRole("button", { name: /^Remove: / })).toBeNull()
    })

    it("a field of columns is not ordered by a measure", async () => {
      await opened()
      await act_("newTable")
      await take("Client")
      await choose("Columns")
      await act_("add")
      await take("Store")
      fireEvent.click(
        inWindow().getByRole("combobox", { name: "Order “Store”" })
      )
      await later()
      expect(
        [...document.querySelectorAll('[role="option"]')].map(
          (one) => one.textContent
        )
      ).toEqual(["as the table", "by name, A to Z", "by name, Z to A"])
    })

    it("a field added below says its place, and the focus stands on it", async () => {
      await opened()
      await act_("newTable")
      await take("Product")
      await choose("Columns")
      const fill = inWindow()
        .getAllByRole("button", { name: en["report.addField"] })
        .find((one) => one.dataset.action === "fill")!
      fill.focus()
      fireEvent.click(fill)
      await later()
      await take("Store")
      const said = () =>
        structure().querySelector('[role="status"]')!.textContent
      expect(said()).toBe("“Store” is now in “Columns”: 1 of 1")
      expect(document.activeElement).toBe(item("Store"))
      // Наступна чужа зміна старих слів не лишає.
      await choose("Table: Product × Store · Quantity")
      expect(said()).toBe("")
    })

    describe("the filters", () => {
      /** Видимі рядки відборів: назва, умова, значення. */
      const lines = () =>
        [
          ...document.querySelectorAll<HTMLElement>(
            '[data-region="selected"] [data-field-id]'
          ),
        ].filter((one) => one.closest("[hidden]") === null)
      const boxOf = (line: HTMLElement) =>
        line.querySelector<HTMLElement>('[role="combobox"]')!
      const kindTo = async (line: HTMLElement, name: string) => {
        fireEvent.click(boxOf(line), { detail: 0 })
        await later()
        const list = document.getElementById(
          boxOf(line).getAttribute("aria-controls")!
        )!
        fireEvent.keyDown(
          [...list.querySelectorAll('[role="option"]')].find(
            (one) => one.textContent === name
          )!,
          { key: "Enter" }
        )
        await later()
      }
      const enter = async (line: HTMLElement, value: string) => {
        fireEvent.click(line.querySelector('button[aria-haspopup="dialog"]')!)
        await later()
        const form = document.querySelector<HTMLElement>(".simetra-condition")!
        const input = form.querySelector("input")!
        fireEvent.change(input, { target: { value } })
        fireEvent.blur(input)
        fireEvent.submit(form)
        await later()
      }
      const addFilter = async (name: string) => {
        const button = [
          ...document.querySelectorAll<HTMLElement>(
            '[data-action="add-filter"]'
          ),
        ].find((one) => one.closest("[hidden]") === null)!
        fireEvent.click(button)
        await later()
        await take(name)
      }

      it("of a table: a field, a condition and a value; switched off it stays and is not asked", async () => {
        const o = await opened()
        await choose("List: Client / Product")
        await tab("Filter")
        await addFilter("Store")
        // Без значення рядок ще нічого не звужує.
        expect(
          lines()[0]!.querySelector<HTMLInputElement>("input")!.disabled
        ).toBe(true)
        await kindTo(lines()[0]!, "equals")
        await enter(lines()[0]!, "North")
        expect(item("List: Client / Product").getAttribute("aria-label")).toBe(
          "List: Client / Product, filters of its own"
        )
        // Інша умова починає своє, а вернута приносить набране.
        await kindTo(lines()[0]!, "contains")
        expect(lines()[0]!.textContent).toContain(en["value.notSelected"])
        await kindTo(lines()[0]!, "equals")
        expect(lines()[0]!.textContent).toContain("North")
        await press("Form")
        const north = [
          { where: { attribute: STORE, op: "eq", value: "North" } },
        ]
        expect(sent[1]!.settings.parts[0]).toEqual({
          ...BY_CLIENT.parts[0],
          filters: north,
        })
        expect(sent[1]!.settings.filters).toEqual(sent[0]!.settings.filters)
        await settle(o)
        await choose("List: Client / Product")
        await tab("Filter")
        fireEvent.click(lines()[0]!.querySelector("input")!)
        await later()
        await press("Form")
        expect(sent[2]!.settings.parts[0]).not.toHaveProperty("filters")
        await settle(o)
        await choose("List: Client / Product")
        await tab("Filter")
        expect(lines()[0]!.textContent).toContain("North")
        expect(
          lines()[0]!.querySelector<HTMLInputElement>("input")!.checked
        ).toBe(false)
      })

      // Мутація: рядок живе лише в показаній частині вікна.
      it("a line without a value yet waits while the person looks elsewhere", async () => {
        await opened()
        await choose("List: Client / Product")
        await tab("Filter")
        await addFilter("Store")
        await kindTo(lines()[0]!, "equals")
        await enter(lines()[0]!, "North")
        await kindTo(lines()[0]!, "contains")
        await choose("Client")
        await choose("List: Client / Product")
        expect(lines()).toHaveLength(1)
        await kindTo(lines()[0]!, "equals")
        expect(lines()[0]!.textContent).toContain("North")
      })

      // Мутація: рядок без умови малюють словами відбору, якого немає, — вікно падає.
      describe("a field of the screen without a filter and without a form for it", () => {
        const formKeeps = async (screen: string[]) => {
          await tab("Filter")
          expect(lines().map((one) => one.dataset.fieldId)).toEqual([CLIENT])
          await choose("Product")
          await act_("remove")
          await press("Form")
          expect(kept!.look!.screen).toEqual(screen)
        }
        let kept: ReportChoice | undefined
        const opening = async (
          screen: string[],
          registers?: Parameters<typeof open>[1]
        ) => {
          const o = open(
            { ...ENTRY, variants: [{ ...BY_CLIENT, screen: [] }] },
            registers,
            {},
            {
              settings: reportStartSettings({ ...BY_CLIENT, screen: [] }),
              look: { screen },
            }
          )
          await o.show({ onChoice: (choice) => void (kept = choice) })
          await settle(o)
        }

        it("a document that is always there", async () => {
          const [register] = catalog.registerById.values()
          const always = {
            ...register!,
            virtualTables: register!.virtualTables.map((table) => ({
              ...table,
              columns: table.columns.map((one) =>
                one.name === "recorder"
                  ? { ...one, notNull: true as const }
                  : one
              ),
            })),
          }
          await opening([CLIENT, RECORDER], [always])
          await formKeeps([CLIENT, RECORDER])
        })

        it("a path whose object is closed while the window is open", async () => {
          await opening([CLIENT, BUYER_PATH])
          await tab("Filter")
          expect(lines()).toHaveLength(2)
          rights.denied = "Catalog.Buyer"
          await choose("Product")
          await choose("Whole report")
          await formKeeps([CLIENT, BUYER_PATH])
        })
      })

      it("a field of columns is not filtered by a measure", async () => {
        await opened()
        await act_("newTable")
        await take("Client")
        await choose("Columns")
        await act_("add")
        await take("Store")
        await tab("Filter")
        const button = [
          ...document.querySelectorAll<HTMLElement>(
            '[data-action="add-filter"]'
          ),
        ].find((one) => one.closest("[hidden]") === null)!
        fireEvent.click(button)
        await later()
        const offered = [
          ...document.querySelectorAll(
            '[data-region="report-fields"] .simetra-tree__name'
          ),
        ].map((one) => one.textContent)
        expect(offered).toContain("Client")
        expect(offered).not.toContain("Quantity")
      })

      it("of a replaced field stays and is shown", async () => {
        await opened()
        await choose("Product")
        await tab("Filter")
        await addFilter("Store")
        await kindTo(lines()[0]!, "equals")
        await enter(lines()[0]!, "North")
        await tab("Order")
        await press(en["report.replaceMore"])
        await take("Store")
        expect(lines()).toHaveLength(1)
        expect(lines()[0]!.textContent).toContain("North")
      })

      it("a kept «except» opens as one line, though it names its field twice", async () => {
        const [register] = catalog.registerById.values()
        const columns = register!.movements!.columns.map((column) =>
          column.name === "client"
            ? { ...column, ref: { object: TARGET.id, constraint: "client" } }
            : column
        )
        const none = { attribute: CLIENT, op: "isNull" as const }
        const named = { attribute: CLIENT, op: "in" as const, value: [id(77)] }
        const filters = [{ where: { or: [none, { not: named }] } }]
        const o = open(
          { ...ENTRY, variants: [{ ...BY_CLIENT, screen: [CLIENT], filters }] },
          [registerOf(columns)]
        )
        await settle(o)
        expect(lines()).toHaveLength(1)
        expect(boxOf(lines()[0]!).textContent).toBe("except")
        expect(lines()[0]!.textContent).toContain(en["record.unreadable"])
      })

      it("«except» by a field behind a reference says that closed rows are left out", async () => {
        const GROUP = id(14)
        // Товар → його група: обидва посилання, друге — за першим.
        const holder = catalogEntry({
          ...{ id: id(644), kind: "Catalog", name: "Ware", kindLabel: "ware" },
          attributes: [
            ...TARGET.attributes,
            catalogEntryAttribute({
              ...{ id: id(645), name: "group", type: "Ref" },
              ref: { object: TARGET.id, constraint: "group" },
            }),
          ],
        })
        const [register] = catalog.registerById.values()
        const to = { client: TARGET.id, product: holder.id } as const
        const columns = register!.movements!.columns.map((column) =>
          column.name === "client" || column.name === "product"
            ? {
                ...column,
                ref: { object: to[column.name], constraint: column.name },
              }
            : column
        )
        const entry: CatalogEntryReport = {
          ...ENTRY,
          fields: [
            ...ENTRY.fields,
            {
              ...{ id: GROUP, name: "group", title: { en: "Group" } },
              from: [
                {
                  ...{ source: id(2), attribute: "product" },
                  dimension: columns.find(({ name }) => name === "product")!
                    .id!,
                  through: [{ object: holder.id, attribute: id(645) }],
                },
              ],
            },
          ],
          variants: [{ ...BY_CLIENT, screen: [CLIENT, GROUP], filters: [] }],
        }
        const o = open(entry, [registerOf(columns)], { objects: [holder] })
        await settle(o)
        const note = en["report.closedLeftOut"]
        expect(lines()).toHaveLength(2)
        for (const line of lines()) expect(line.textContent).not.toContain(note)
        await kindTo(lines()[0]!, "except")
        await kindTo(lines()[1]!, "except")
        // Сам вимір видно завжди: закритими бувають рядки за посиланням.
        expect(lines()[0]!.textContent).not.toContain(note)
        expect(lines()[1]!.textContent).toContain(note)
      })

      it("by a measure too, but never by the period", async () => {
        await opened()
        await tab("Filter")
        const button = [
          ...document.querySelectorAll<HTMLElement>(
            '[data-action="add-filter"]'
          ),
        ].find((one) => one.closest("[hidden]") === null)!
        fireEvent.click(button)
        await later()
        const offered = [
          ...document.querySelectorAll(
            '[data-region="report-fields"] .simetra-tree__name'
          ),
        ].map((one) => one.textContent)
        expect(offered).toEqual(
          expect.arrayContaining(["Client", "Store", "Quantity", "Sum"])
        )
        expect(offered).not.toContain("Period")
        await take("Quantity")
        const line = () => lines().at(-1)!
        await enter(line(), "5")
        // Інше порівняння тримає число, діапазон просить друге.
        await kindTo(line(), "is at most")
        expect(line().textContent).toContain("5")
        await kindTo(line(), "range")
        expect(line().textContent).toContain(en["value.notSelected"])
        await kindTo(line(), "is at most")
        await press("Form")
        expect(sent[1]!.settings.filters?.at(-1)).toEqual({
          where: { attribute: QUANTITY, op: "lte", value: "5" },
        })
      })

      it("one the report cannot take any more is said and taken away here", async () => {
        const gone = { where: { attribute: id(999), op: "isNull" as const } }
        const parts = [
          { ...reportVariantSettings(BY_CLIENT).parts[0]!, filters: [gone] },
        ]
        const o = open(
          ENTRY,
          undefined,
          {},
          {
            settings: { ...reportVariantSettings(BY_CLIENT), parts },
          }
        )
        await settle(o)
        await choose("List: Client / Product")
        await tab("Filter")
        const pane = document.querySelector<HTMLElement>(
          '[data-region="selected"]'
        )!
        fireEvent.click(
          [...pane.querySelectorAll<HTMLElement>('[data-part="remove"]')].find(
            (one) => one.closest("[hidden]") === null
          )!
        )
        await later()
        await press("Form")
        expect(sent[0]!.settings.parts[0]).toEqual(BY_CLIENT.parts[0])
      })
    })

    it("an order of a table is its own, and the shared one stays", async () => {
      await opened()
      await choose("List: Client / Product")
      await tab("Order")
      expect(
        inWindow().getByText("Now as in the whole report: by name.")
      ).toBeDefined()
      fireEvent.click(inWindow().getByLabelText(en["report.ownOrder"]))
      await later()
      const box = [
        ...document.querySelectorAll<HTMLElement>('[role="combobox"]'),
      ].find(
        (one) =>
          one.textContent === "+ Field or measure…" &&
          one.closest("[hidden]") === null
      )!
      fireEvent.click(box, { detail: 0 })
      await later()
      const list = document.getElementById(box.getAttribute("aria-controls")!)!
      fireEvent.keyDown(
        [...list.querySelectorAll('[role="option"]')].find(
          (one) => one.textContent === "Quantity"
        )!,
        { key: "Enter" }
      )
      await later()
      await press("Form")
      expect(sent[1]!.settings.parts[0]).toMatchObject({
        order: [{ by: QUANTITY, direction: "asc" }],
      })
      expect(sent[1]!.settings).not.toHaveProperty("order")
    })

    it("own measures switched off come back as they were while the window is open", async () => {
      await opened()
      await choose("List: Client / Product")
      const own = () => inWindow().getByLabelText(en["report.ownMeasures"])
      const shown = () =>
        ["Quantity", "Sum"].map(
          (name) =>
            inWindow()
              .getAllByLabelText<HTMLInputElement>(name)
              .find((one) => one.closest("[hidden]") === null)!.checked
        )
      const tick = async (one: HTMLElement) => {
        fireEvent.click(one)
        await later()
      }
      await tick(own())
      await tick(
        inWindow()
          .getAllByLabelText("Sum")
          .find((one) => one.closest("[hidden]") === null)!
      )
      expect(shown()).toEqual([true, true])
      await tick(own())
      await choose("Client")
      await choose("List: Client / Product")
      await tick(own())
      expect(shown()).toEqual([true, true])
    })

    it("own measures: a table without any is led to; the shared ones say whose are apart", async () => {
      await opened()
      await act_("newList")
      await take("Store")
      await choose("List: Store")
      const own = () => inWindow().getByLabelText(en["report.ownMeasures"])
      fireEvent.click(own())
      await later()
      expect(item("List: Store").getAttribute("aria-label")).toBe(
        "List: Store, measures of its own"
      )
      const pane = within(
        document.querySelector<HTMLElement>('[data-region="selected"]')!
      )
      const box = pane
        .getAllByLabelText<HTMLInputElement>("Quantity")
        .find((one) => one.closest("[hidden]") === null)!
      fireEvent.click(box)
      await later()
      await choose("Whole report")
      await tab("Measures")
      expect(
        inWindow().getByText("Have measures of their own: «Store».")
      ).toBeDefined()
      await press("Form")
      expect(item("List: Store").getAttribute("aria-selected")).toBe("true")
      expect(reason()).toBe("«List: Store»: Choose at least one measure.")
      expect(sent).toHaveLength(1)
      fireEvent.click(own())
      await later()
      await press("Form")
      expect(sent[1]!.settings.parts[1]).not.toHaveProperty("measures")
    })

    it("the title a person gave stands over the numbers and never goes in the request", async () => {
      const o = await opened()
      await act_("newList")
      await take("Store")
      await choose("List: Store")
      fireEvent.change(
        inWindow().getByLabelText("List", { selector: "input" }),
        {
          target: { value: "By stores" },
        }
      )
      await later()
      await press("Form")
      expect(sent[1]!.settings.parts[1]).toEqual({ rows: [{ field: STORE }] })
      const list = part([[STORE]], [], [QUANTITY])
      await sent[1]!.answer(
        answer(sent[1]!.settings, [byClient(), list.result])
      )
      expect(o.text()).toContain("By stores")
    })

    // Мутація: введений і стертий текст лишає назву розробника самим текстом.
    it("the title of the developer goes with its table, and typed again it is the same one", async () => {
      const title = { en: "Buyers", uk: "Покупці" }
      await opened({
        ...ENTRY,
        variants: [
          {
            ...BY_CLIENT,
            parts: [
              { ...BY_CLIENT.parts[0]!, title },
              { rows: [{ field: STORE }] },
            ],
          },
        ],
      })
      const input = () =>
        inWindow().getByLabelText<HTMLInputElement>("List", {
          selector: "input",
        })
      const type = async (value: string) => {
        fireEvent.change(input(), { target: { value } })
        await later()
      }
      await choose("List: Buyers")
      expect(input().value).toBe("Buyers")
      await type("Mine")
      expect(tree()[1]).toBe("  List: Mine")
      await type("")
      expect(input().placeholder).toBe("List: Client / Product")
      await type("Buyers")
      // Те саме, що було: «Скасувати» не питає про зміни.
      await press("Cancel")
      expect(isOpen()).toBe(false)
    })

    it("a balance by periods beside two columns is refused at its table", async () => {
      const measures = ENTRY.measures.map((one) =>
        one.id === QUANTITY ? { ...one, value: "closing" } : one
      ) as (typeof ENTRY)["measures"]
      await opened({
        ...{ ...ENTRY, measures },
        variants: [
          {
            ...BY_CLIENT,
            parts: [
              ...BY_CLIENT.parts,
              {
                rows: [{ field: PERIOD, step: "month" as const }],
                cols: [{ field: STORE }],
              },
            ],
          },
        ],
      })
      const words = en["report.blocksBalance"]
      expect(reason()).toBe("")
      await choose("Columns")
      await act_("add")
      await take("Product")
      expect(reason()).toContain(words)
      expect(
        structure().querySelectorAll('[data-mark="refusal"]')
      ).toHaveLength(1)
      await act_("remove")
      expect(reason()).toBe("")
    })

    it("the order takes a field that only columns are grouped by", async () => {
      await opened()
      await act_("newTable")
      await take("Product")
      await choose("Columns")
      await act_("add")
      await take("Store")
      await choose("Whole report")
      await tab("Order")
      const box = [
        ...document.querySelectorAll<HTMLElement>('[role="combobox"]'),
      ].filter(
        (one) =>
          one.textContent === "+ Field or measure…" &&
          one.closest("[hidden]") === null
      )
      fireEvent.click(box[0]!, { detail: 0 })
      await later()
      const list = document.getElementById(
        box[0]!.getAttribute("aria-controls")!
      )!
      expect(
        [...list.querySelectorAll('[role="option"]')].map(
          (one) => one.textContent
        )
      ).toContain("Store")
    })
  })

  it("a name is formatted on the numbers seen, not by the variant chosen since", async () => {
    const rule = (value: string) => ({
      ...{ when: { attribute: QUANTITY, op: "gt" as const, value } },
      style: "green" as const,
    })
    const o = open({
      ...REPORT,
      variants: [{ ...BY_CLIENT, format: [rule("1000")] }, BY_PRODUCT],
    })
    await o.form()
    await sent[0]!.answer(answer(sent[0]!.settings, byClient()))
    const green = () => o.region.querySelectorAll('[data-style="green"]').length
    const before = green()
    expect(before).toBeGreaterThan(0)
    // Другий варіант іще формується: на екрані числа першого.
    fireEvent.click(o.variant("By product"))
    await flush()
    const name = [...o.region.querySelectorAll("[data-place]")].find(
      (one) => one.textContent === "Master"
    )!
    fireEvent.contextMenu(name)
    await later()
    fireEvent.click(document.querySelector('[data-do="style"]')!)
    await later()
    fireEvent.click(document.querySelector('[data-do="style:red"]')!)
    await later()
    expect(green()).toBe(before)
    expect(o.region.querySelectorAll('[data-style="red"]')).toHaveLength(1)
  })
})
