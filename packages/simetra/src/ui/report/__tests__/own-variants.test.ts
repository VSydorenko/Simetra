// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react"
import { createElement } from "react"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import { createDataRuntime } from "simetra/data"
import { DataRuntimeProvider, type ReportChoice } from "simetra/data/react"
import {
  reportLookOf,
  reportVariantBodySchema,
  reportVariantSettings,
  CommandFailure,
  type CatalogEntry,
  type CommandErrorCode,
  type CatalogEntryReport,
  type DataResponse,
  type ReportSettings,
  type ReportVariantBody,
  type WireReportRequest,
} from "simetra/model"
import { ok } from "../../../data/__tests__/support"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { isCard, key, settle } from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  readGrant,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import {
  OBJECT,
  documentsCatalog,
  documentsEntry,
} from "../../settings/__tests__/documents.support"
import { EPOCH, at, fillColumns } from "../../settings/__tests__/port.support"
import { ReportHost, type ReportHostProps } from "../report-host"
import {
  CLIENT,
  PRODUCT,
  QUANTITY,
  REPORT,
  BUYER,
  BUYER_TITLE,
  RUNTIME_OBJECTS,
  TARGET,
  STORE,
  SUM,
  catalog as sheet,
  part,
  runtimeRegister,
} from "./sheet-examples"
import { ownVariantBody } from "../own-variants"
import { nested } from "../../../model/__tests__/report-tree"

/*
 * Збережений варіант людини у відкритому звіті, над справжнім портом документів і
 * фейковим сервером: що пишеться, що читається й коли звіт стоїть.
 */

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const VIEW = { palette: "blue", layout: "steps", total: "bottom" } as const
type Declared = CatalogEntryReport["variants"][number]
const declared = (n: number, name: string, groups: string[]): Declared => ({
  ...{ id: id(n), name, title: { en: name } },
  period: { from: "2026-12-01", to: "2026-12-31" },
  parts: [{ rows: nested(...groups.map((field) => ({ field }))) }],
  ...{ measures: [QUANTITY], screen: [], format: [], view: VIEW },
})
const ENTRY: CatalogEntryReport = {
  ...REPORT,
  variants: [
    declared(101, "By client", [CLIENT, PRODUCT]),
    declared(102, "By product", [PRODUCT]),
  ],
}
const bodyOf = (
  over: Partial<ReportSettings> = {},
  look: Partial<ReportVariantBody["look"]> = {}
): ReportVariantBody => ({
  ...{ kind: "reportVariant", format: 1 },
  settings: { ...reportVariantSettings(ENTRY.variants[1]!), ...over },
  look: { ...reportLookOf(ENTRY.variants[1]!), ...look },
  names: { [QUANTITY]: "Quantity", [STORE]: "Store", [SUM]: "Old sum" },
})

// Мутація: назва довша за межу тіла — варіант зі складеною назвою не зберігся б.
it("a title longer than a variant holds is cut, not refused", () => {
  const [variant] = ENTRY.variants
  const body = (name: string) =>
    ownVariantBody(
      ...([ENTRY, variant!] as const),
      { settings: reportVariantSettings(variant!) },
      () => name
    )
  const cut = body(`${"я".repeat(398)}🙂${"я".repeat(300)}`)
  expect(reportVariantBodySchema.safeParse(cut).success).toBe(true)
  // Межа впала всередину знака: половини не лишається.
  expect(cut.names![CLIENT]).toBe(`${"я".repeat(398)}…`)
  expect(body("я".repeat(400)).names![CLIENT]).toHaveLength(400)
})

let documents: CatalogEntry
beforeAll(async () => {
  const { rights, ...rest } = documentsEntry(await documentsCatalog())
  expect(rights).toBeDefined()
  documents = rest
})
const cleanups: (() => void)[] = []
beforeEach(() => {
  for (const name of ["clientHeight", "offsetHeight"])
    vi.spyOn(
      HTMLElement.prototype,
      name as "clientHeight",
      "get"
    ).mockReturnValue(540)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  for (const undo of cleanups.splice(0)) undo()
})
const flush = () => act(async () => void (await settle(2_000)))

/** Відкритий звіт застосунку, що тримає особисті документи. */
async function mount(
  seeds: readonly (readonly [n: number, name: string, body: object])[] = [],
  {
    entry = ENTRY,
    mayUse = true,
    ...over
  }: Partial<ReportHostProps> & {
    entry?: CatalogEntryReport
    mayUse?: boolean
    late?: true
  } = {}
) {
  const { late, ...props } = over
  const objects = [documents]
  const fake = createFakeSource({ objects, epoch: EPOCH })
  fillColumns(fake)
  const seed = (n: number, name: string, body: object) =>
    fake.insert(OBJECT, {
      ref: key(n),
      description: name,
      documentKind: (body as { kind: string }).kind,
      target: ENTRY.id,
      ...{ sharing: "personal", deletionMark: false },
      ...{ createdAt: at(n), updatedAt: at(n), body },
    })
  for (const one of seeds) seed(...one)
  const grant = readGrant(objects)
  const [row] = grant.rights
  fake.rightsSnapshot = {
    ...grant,
    rights: [
      ...grant.rights,
      { ...row!, action: "create" },
      ...(mayUse ? [{ ...row!, object: ENTRY.kindLabel, action: "use" }] : []),
    ],
  }
  fake.rightsVersion = "1".repeat(64)
  const catalog = {
    ...testCatalog([documents, ...RUNTIME_OBJECTS]),
    registers: [...sheet.registerById.values()].map(runtimeRegister),
    reports: [entry],
  }
  const sent: { settings: ReportSettings; answer(r: DataResponse): void }[] = []
  const start = ({ over = fake } = {}) => {
    if (over !== fake) {
      over.rightsSnapshot = fake.rightsSnapshot
      over.rightsVersion = fake.rightsVersion
    }
    const { runtime } = createTestRuntime({
      ...{ fake: over, catalog },
      create: (options) =>
        createDataRuntime({
          ...options,
          catalog,
          transport: (call) =>
            call.request.type === "report"
              ? new Promise((resolve) => {
                  const { settings } = call.request as WireReportRequest
                  sent.push({ settings, answer: resolve })
                })
              : options.transport(call),
        }),
    })
    cleanups.push(() => runtime.dispose())
    return runtime
  }
  const holder = createRuntimeHolder(start())
  const choices: ReportChoice[] = []
  if (late === true) fake.hold = isCard
  const adapter = {
    openCard: () => {},
    list: () => undefined,
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: () => {},
    leave: (go: () => void) => go(),
    useLeaving: () => false,
  }
  const ui = (now: Partial<ReportHostProps>) =>
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        DataRuntimeProvider,
        { holder },
        createElement(
          CatalogProvider,
          { catalog },
          createElement(
            NavigationProvider,
            { adapter },
            createElement(ReportHost, {
              report: "Report.Sales",
              onChoice: (choice) => void choices.push(choice),
              ...now,
            })
          )
        )
      )
    )
  const view = render(ui(props))
  await flush()
  const region = () =>
    view.container.querySelector<HTMLElement>('[data-region="report"]')!
  const press = async (
    name: string | RegExp,
    within_: HTMLElement = document.body
  ) => {
    fireEvent.click(within(within_).getByRole("button", { name, hidden: true }))
    await flush()
  }
  return {
    ...{ fake, sent, seed, region, press, flush },
    choices,
    window: () =>
      document.querySelector<HTMLElement>('[data-region="report-settings"]')!,
    /** Позначка на вкладці вікна налаштувань. */
    tick: async (tab: string, label: string | RegExp) => {
      const at = document.querySelector<HTMLElement>(
        '[data-region="report-settings"]'
      )!
      fireEvent.click(within(at).getByRole("tab", { name: tab }))
      await flush()
      fireEvent.click(within(at).getByLabelText(label))
      await flush()
    },
    /** «Оформити» назву першого рядка. */
    style: async (style: string) => {
      const name = [
        ...region().querySelectorAll<HTMLElement>("[data-place]"),
      ].find((one) => one.textContent === "Anchor")!
      fireEvent.contextMenu(name)
      await flush()
      fireEvent.click(document.querySelector('[data-do="style"]')!)
      await flush()
      fireEvent.click(document.querySelector(`[data-do="style:${style}"]`)!)
      await flush()
    },
    choice: () => choices.at(-1)!,
    text: () => region().textContent,
    /** Рядки переліку варіантів у панелі; чинний — із зірочкою. */
    variants: () =>
      [...region().querySelectorAll("[data-variant-id]")].map(
        (one) =>
          `${one.textContent}${one.getAttribute("aria-pressed") === "true" ? "*" : ""}`
      ),
    choose: (name: string) =>
      press(
        name,
        region().querySelector<HTMLElement>(".simetra-report__variants")!
      ),
    settle: async () => {
      fireEvent.click(region().querySelector('[data-action="settings"]')!)
      await flush()
    },
    /** Вибрати в дереві й натиснути кнопку над ним. */
    arrange: async (name: string, press: string) => {
      const window = document.querySelector<HTMLElement>(
        '[data-region="report-settings"]'
      )!
      fireEvent.click(within(window).getByRole("treeitem", { name }))
      await flush()
      fireEvent.click(window.querySelector(`[data-press="${press}"]`)!)
      await flush()
    },
    /** Пункт «…». */
    act: async (item: string) => {
      fireEvent.click(
        within(region()).getByLabelText("More actions of the report")
      )
      await flush()
      const found = document.querySelector(`[data-do="${item}"]`)
      expect(found, item).not.toBeNull()
      fireEvent.click(found!)
      await flush()
    },
    items: async () => {
      const button = within(region()).getByLabelText(
        "More actions of the report"
      )
      fireEvent.click(button)
      await flush()
      const items = [...document.querySelectorAll("[data-do]")].map((one) =>
        one.getAttribute("data-do")
      )
      fireEvent.click(button)
      await flush()
      return items
    },
    name: async (name: string) => {
      const form = document.querySelector<HTMLElement>(
        '[data-region="own-variant-name"]'
      )!
      fireEvent.change(within(form).getByLabelText("Name"), {
        target: { value: name },
      })
      fireEvent.submit(form)
      await flush()
    },
    answer: async (parts = 1) => {
      const last = sent.at(-1)!
      last.answer(
        ok({
          applied: {
            ...{ report: ENTRY.id, readHash: ENTRY.readHash, scopes: [] },
            settings: last.settings,
            period: { from: null, to: null },
            formedAt: "2026-12-27T10:00:00Z",
          },
          parts: Array.from(
            { length: parts },
            () => part([[PRODUCT]], [], [QUANTITY]).result
          ),
        })
      )
      await flush()
    },
    /** Запис на сервер стоїть, доки не відпущено. */
    slow: () => {
      const serve = fake.server.run
      let go = () => {}
      const gate = new Promise<void>((resolve) => (go = resolve))
      fake.server.run = async (request) => {
        await gate
        return serve(request)
      }
      return async () => {
        fake.server.run = serve
        await act(async () => {
          go()
          await settle(3_000)
        })
      }
    },
    /** Наступний запис дістає цю відмову. */
    refuse: (error: CommandErrorCode) => {
      const serve = fake.server.run
      fake.server.run = () => {
        fake.server.run = serve
        return Promise.reject(new CommandFailure({ code: error }))
      }
    },
    /** Під відкритим звітом інша людина чи та сама після нового входу. */
    swap: async (isOther: boolean) => {
      const kept = choices.at(-1)!
      // Сторінка дає вибране своєї людини ще до заміни рантайму.
      if (!isOther) view.rerender(ui({ initial: kept }))
      await act(async () =>
        holder.replace(
          isOther
            ? start({ over: createFakeSource({ objects, epoch: EPOCH }) })
            : start()
        )
      )
      view.rerender(ui(isOther ? {} : { initial: kept }))
      await flush()
    },
    /** F5: новий рантайм нічого не пам'ятає, решту дає пристрій. */
    reload: async () => {
      const kept = JSON.parse(JSON.stringify(choices.at(-1))) as ReportChoice
      await act(async () => holder.replace(start()))
      view.rerender(ui({ instance: "reloaded", initial: kept }))
      await flush()
    },
    /** Та сама людина відкриває сторінку ще раз, з тим, що лишилось на пристрої. */
    again: async () => {
      const kept = JSON.parse(JSON.stringify(choices.at(-1))) as ReportChoice
      view.rerender(ui({ instance: `again ${choices.length}`, initial: kept }))
      await flush()
    },
    /** Інший екземпляр і назад; місце, як картка, нічого не дає. */
    away: async () => {
      view.rerender(ui({ instance: "elsewhere" }))
      await flush()
    },
    back: () => view.rerender(ui(props)),
    /** Новий екземпляр без збереженого: що він показує. */
    reopen: async () => {
      view.rerender(ui({ instance: `fresh ${choices.length}` }))
      await flush()
      return () =>
        [...region().querySelectorAll("[data-variant-id]")].map(
          (one) =>
            `${one.textContent}${one.getAttribute("aria-pressed") === "true" ? "*" : ""}`
        )
    },
    stored: (n: number) => fake.row(OBJECT, key(n))!.values,
  }
}

const MINE = [1, "Mine", bodyOf()] as const
const FILTER = (field: string) => ({
  where: { attribute: field, op: "eq" as const, value: "North" },
})
type Opened = Awaited<ReturnType<typeof mount>>
/** Період 2027 року полем «from»: зміна, яку видно в налаштуваннях. */
const changePeriod = async (o: Opened) => {
  const from = within(o.region()).getByLabelText<HTMLInputElement>("From")
  fireEvent.change(from, { target: { value: "2026-11-01" } })
  fireEvent.blur(from)
  await o.flush()
}
const lastRequest = (o: Opened) => o.sent.at(-1)!.settings

describe("saving", () => {
  it("gives a variant of one's own that stands in the list and holds the whole look", async () => {
    const o = await mount()
    expect(o.variants()).toEqual(["By client*", "By product"])
    await o.act("saveAs")
    await o.name("  Mine ")
    expect(o.variants()).toEqual(["By client", "By product", "Mine*"])
    const { own } = o.choice()
    expect(own).toMatchObject({ name: "Mine", base: { bodySeen: true } })
    const { body } = o.fake.row(OBJECT, own!.id)!.values as unknown as {
      body: ReportVariantBody
    }
    // Повна копія: варіант розробника може змінитись чи зникнути.
    expect(body.settings).toEqual(reportVariantSettings(ENTRY.variants[0]!))
    expect(body.look).toEqual({ screen: [], view: VIEW, format: [] })
    expect(body.names).toEqual({
      ...{ [CLIENT]: "Client", [PRODUCT]: "Product", [QUANTITY]: "Quantity" },
    })
    expect(await o.items()).not.toContain("save")
  })

  it("columns, several tables and their own measures come back and are saved again", async () => {
    const parts = [
      {
        rows: [{ field: PRODUCT }],
        cols: [{ field: CLIENT }, { field: STORE }],
        measures: [SUM],
      },
      { rows: [{ field: CLIENT }] },
    ]
    const o = await mount([[1, "Mine", bodyOf({ parts })]])
    await o.choose("Mine")
    expect(lastRequest(o).parts).toEqual(parts)
    // Нічого не губиться, тож зберігати нічого.
    expect(o.variants().at(-1)).toBe("Mine*")
    expect(await o.items()).not.toContain("save")
    await changePeriod(o)
    await o.act("save")
    expect(o.stored(1).body).toMatchObject({ format: 1, settings: { parts } })
  })

  // Мутації: частину складено лише з рядків, колонок і показників; вкладку
  // «Структура» відкрито — і сусіди злились.
  it("fields side by side and what a part has of its own outlive the window and the saving", async () => {
    const own = {
      title: "Mine alone",
      order: [{ by: QUANTITY, direction: "desc" as const }],
      filters: [FILTER(STORE)],
      // Посилання значення «North» не взяло б, і відбір відпав би сам.
      off: [{ where: { attribute: CLIENT, op: "isNull" as const } }],
    }
    const rows = [
      { field: CLIENT, rows: [{ field: PRODUCT }, { field: STORE }] },
      { field: CLIENT, rows: [{ field: STORE }] },
    ]
    const parts = [{ rows, ...own }]
    const o = await mount([[1, "Mine", bodyOf({ parts })]])
    await o.choose("Mine")
    const { title, off, ...asked } = parts[0]!
    expect([title, off]).toEqual([own.title, own.off])
    expect(lastRequest(o).parts).toStrictEqual([asked])
    // Поле переставили й вернули, а змінено інше.
    await o.settle()
    const fields = () => [
      ...o.window().querySelectorAll<HTMLElement>('[role="treeitem"]'),
    ]
    expect(fields()).toHaveLength(7)
    fireEvent.click(fields()[3]!)
    await o.flush()
    for (const act of ["down", "up"]) {
      fireEvent.click(o.window().querySelector(`[data-press="${act}"]`)!)
      await o.flush()
    }
    fireEvent.click(fields()[0]!)
    await o.flush()
    await o.tick("Measures", "Sum")
    await o.press("Save", o.window())
    expect(o.choice().settings.parts).toStrictEqual(parts)
    expect(lastRequest(o).parts).toStrictEqual([asked])
    const { settings, names } = o.stored(1).body as ReportVariantBody
    expect(settings.parts).toEqual(parts)
    expect(settings.measures).toEqual([QUANTITY, SUM])
    // Зникле поле назве лише збережене: і з відборів частини, і з вимкнених.
    expect(names).toMatchObject({ [STORE]: "Store", [CLIENT]: "Client" })
  })

  // Дві таблиці з одним деревом: різнить їх лише відбір, тож назву, вгадану за
  // полями чи місцем, дістала б чужа.
  it("a copy holds the titles of the developer with their tables, also swapped, and no later ones", async () => {
    const income = { rows: [{ field: PRODUCT }], title: { en: "Income" } }
    const expense = {
      ...{ rows: [{ field: PRODUCT }], title: { en: "Expense" } },
      filters: [FILTER(STORE)],
    }
    const entryOf = (...parts: Declared["parts"]): CatalogEntryReport => ({
      ...ENTRY,
      variants: ENTRY.variants.map((one) => ({ ...one, parts })),
    })
    const captions = (o: Opened) =>
      [...o.region().querySelectorAll("[data-part]")].map(
        (one) => one.getAttribute("aria-label")!.split(" · ")[0]
      )
    const first = await mount([], { entry: entryOf(income, expense) })
    await first.settle()
    await first.arrange("List: Income", "down")
    await first.press("Form", first.window())
    await first.answer(2)
    expect(captions(first)).toEqual(["Expense", "Income"])
    const { filters } = expense
    expect(lastRequest(first).parts).toStrictEqual([
      { rows: expense.rows, filters },
      { rows: income.rows },
    ])
    await first.act("saveAs")
    await first.name("Mine")
    // Збережене — те саме, що на екрані: ані «Змінений», ані «сформуйте».
    expect(first.variants()).toEqual(["By client", "By product", "Mine*"])
    expect(await first.items()).not.toContain("save")
    expect(first.region().querySelector("[data-band]")).toBeNull()
    expect(captions(first)).toEqual(["Expense", "Income"])
    const { body } = first.fake.row(OBJECT, first.choice().own!.id)!
      .values as unknown as { body: ReportVariantBody }
    expect(body.settings.parts).toEqual([expense, income])

    // Розробник перейменував, прибрав чи дав назву, якої за збереження не було.
    const untitled = structuredClone(body)
    for (const part of untitled.settings.parts) delete part.title
    const renamed = entryOf(
      { ...income, title: { en: "Renamed" } },
      { ...expense, title: { en: "Renamed too" } }
    )
    for (const [saved, entry, shown] of [
      [body, renamed, ["Expense", "Income"]],
      [body, entryOf({ rows: income.rows }), ["Expense", "Income"]],
      [untitled, renamed, ["Product", "Product"]],
    ] as const) {
      cleanup()
      const o = await mount([[1, "Mine", saved]], { entry })
      await o.choose("Mine")
      await o.answer(2)
      expect(captions(o).map((one) => one!.replace(/ \(\d\)$/, ""))).toEqual(
        shown
      )
      expect(o.variants().at(-1)).toBe("Mine*")
      expect(await o.items()).not.toContain("save")
    }
  })

  it("the table left after the first one is removed keeps its own title", async () => {
    const part = { rows: [{ field: PRODUCT }] }
    const parts = [
      { ...part, title: { en: "Income" } },
      { ...part, title: { en: "Expense" }, measures: [SUM] },
    ]
    const variants = [{ ...ENTRY.variants[0]!, parts }]
    const o = await mount([], { entry: { ...ENTRY, variants } })
    await o.settle()
    await o.arrange("List: Income", "remove")
    await o.press("Form", o.window())
    await o.answer()
    expect(o.region().querySelector("[data-part] caption")!.textContent).toBe(
      "Expense"
    )
    expect(o.choice().settings.parts).toEqual([parts[1]])
  })

  // Мутація: поля вимкнених відборів частини в назви не йдуть.
  it("a field only a filter switched off of a part names has its title in the copy", async () => {
    const part = { rows: [{ field: PRODUCT }], off: [FILTER(STORE)] }
    const { settings } = bodyOf({ parts: [part] })
    const o = await mount([], { initial: { settings } })
    await o.act("saveAs")
    await o.name("Mine")
    const { body } = o.fake.row(OBJECT, o.choice().own!.id)!
      .values as unknown as { body: ReportVariantBody }
    expect(body.names).toMatchObject({ [STORE]: "Store" })
  })

  // Мутація: у назви йде лише своє частини.
  it("what a field has of its own is saved with the titles of all it names", async () => {
    const node = {
      ...{ field: PRODUCT, order: [{ by: SUM, direction: "asc" as const }] },
      off: [FILTER(STORE)],
      format: [
        {
          when: { attribute: CLIENT, op: "isNull" as const },
          style: "red" as const,
        },
      ],
    }
    const { settings } = bodyOf({ parts: [{ rows: [node] }] })
    const o = await mount([], { initial: { settings } })
    await o.act("saveAs")
    await o.name("Mine")
    const { body } = o.fake.row(OBJECT, o.choice().own!.id)!
      .values as unknown as { body: ReportVariantBody }
    expect(body.settings.parts).toEqual([{ rows: [node] }])
    expect(body.names).toEqual({
      ...{ [QUANTITY]: "Quantity", [SUM]: "Sum" },
      ...{ [PRODUCT]: "Product", [STORE]: "Store", [CLIENT]: "Client" },
    })
  })

  it("every field of a row is saved with its title", async () => {
    const parts = [{ rows: [{ field: PRODUCT, with: [{ field: CLIENT }] }] }]
    const { settings } = bodyOf({ parts })
    const o = await mount([], { initial: { settings } })
    await o.act("saveAs")
    await o.name("Mine")
    const { body } = o.fake.row(OBJECT, o.choice().own!.id)!
      .values as unknown as { body: ReportVariantBody }
    expect(body.settings.parts).toEqual(parts)
    expect(body.names).toMatchObject({
      ...{ [PRODUCT]: "Product", [CLIENT]: "Client" },
    })
  })

  it("a changed variant is saved over the base it was opened with", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    // Період варіанта не «змінює», але зберегти його можна.
    expect(o.variants().at(-1)).toBe("Mine*")
    await o.act("save")
    expect(o.stored(1).body).toMatchObject({
      settings: { period: { from: "2026-11-01", to: "2026-12-31" } },
    })
    expect(await o.items()).not.toContain("save")
    // Наступне збереження бере базу, яку лишило попереднє.
    await o.press("By product", o.region())
    await o.choose("Mine")
    expect(o.choice().settings.period).toMatchObject({ from: "2026-11-01" })
  })

  it("a change made elsewhere is a conflict, also when the page has read it since", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    const period = { from: "2026-10-01", to: "2026-10-31" }
    const theirs = bodyOf({ measures: [SUM], period })
    o.fake.edit(OBJECT, key(1), { updatedAt: at(500), body: theirs })
    await o.reload()
    await o.act("save")
    expect(o.stored(1).body).toEqual(theirs)
    await o.press("Open the newer one")
    expect(o.choice().settings).toMatchObject({ measures: [SUM], period })
    expect(o.variants().at(-1)).toBe("Mine*")
  })

  it("after a conflict the change can be kept as a new variant", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    const theirs = bodyOf({ measures: [SUM] })
    o.fake.edit(OBJECT, key(1), { updatedAt: at(500), body: theirs })
    await o.act("save")
    await o.press("Save as a new one")
    await o.name("Mine, November")
    expect(o.stored(1).body).toEqual(theirs)
    expect(o.choice()).toMatchObject({
      own: { name: "Mine, November" },
      settings: { period: { from: "2026-11-01" } },
    })
  })

  it("the window applies its copy first, then saves what it applied", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await o.settle()
    const inWindow = document.querySelector<HTMLElement>(
      '[data-region="report-settings"]'
    )!
    fireEvent.click(within(inWindow).getByRole("tab", { name: "Measures" }))
    await o.flush()
    fireEvent.click(within(inWindow).getByLabelText("Sum"))
    await o.flush()
    const before = o.sent.length
    await o.press("Save", inWindow)
    expect(o.sent).toHaveLength(before + 1)
    expect(lastRequest(o).measures).toEqual([QUANTITY, SUM])
    expect(o.stored(1).body).toMatchObject({
      settings: { measures: [QUANTITY, SUM] },
    })
    expect(o.variants().at(-1)).toBe("Mine*")
  })
})

describe("an opened variant", () => {
  it("is formed as it was saved and names nothing of itself in the request", async () => {
    const body = bodyOf(
      { measures: [SUM] },
      { view: { ...VIEW, palette: "green" } }
    )
    const o = await mount([[1, "Mine", body]])
    await o.choose("Mine")
    expect(lastRequest(o)).toEqual(body.settings)
    await o.answer()
    expect(
      o.region().querySelector("[data-palette]")!.getAttribute("data-palette")
    ).toBe("green")
  })

  it("stays the one the report stands on through what the person changes in it", async () => {
    const body = bodyOf({}, { screen: [STORE] })
    const o = await mount([[1, "Mine", { ...body, off: [FILTER(STORE)] }]])
    await o.choose("Mine")
    const own = () => o.choice().own?.id
    const box = o
      .region()
      .querySelector(`[data-field-id="${STORE}"] input[type="checkbox"]`)!
    fireEvent.click(box)
    await o.flush()
    expect([own(), o.choice().settings.filters]).toEqual([
      key(1),
      [FILTER(STORE)],
    ])
    expect(o.variants()[0]).toBe("Changed*")
    await changePeriod(o)
    expect(own()).toBe(key(1))
    await o.settle()
    await o.press(
      "Form",
      document.querySelector<HTMLElement>('[data-region="report-settings"]')!
    )
    expect(own()).toBe(key(1))
    await o.again()
    expect(own()).toBe(key(1))
    await o.choose("By client")
    expect(own()).toBeUndefined()
  })

  it("its name is changed, and the body stays", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await o.act("rename")
    await o.name("Ours")
    expect(o.stored(1)).toMatchObject({ description: "Ours", body: MINE[2] })
    expect(o.variants().at(-1)).toBe("Ours*")
  })

  it("deleted, it leaves its settings on the screen and is not the default one", async () => {
    const body = bodyOf({ measures: [SUM] })
    const o = await mount([[1, "Mine", body]])
    await o.choose("Mine")
    await o.act("default")
    expect(await o.items()).toContain("default")
    await o.act("remove")
    await o.press("Delete")
    expect(o.stored(1).deletionMark).toBe(true)
    expect(o.variants()).toEqual(["Changed*", "By client", "By product"])
    expect(o.choice()).toMatchObject({ settings: { measures: [SUM] } })
    expect(o.choice().own).toBeUndefined()
    const fresh = await o.reopen()
    expect(fresh()).toEqual(["By client*", "By product"])
  })

  it("deleted elsewhere, it leaves what the person changed and says so", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    o.fake.edit(OBJECT, key(1), { updatedAt: at(500), deletionMark: true })
    await o.act("save")
    await o.press("Open the newer one")
    expect(o.stored(1).body).toEqual(MINE[2])
    expect(o.choice().own).toBeUndefined()
    expect(o.choice().settings.period).toMatchObject({ from: "2026-11-01" })
    expect(o.text()).toContain("The variant was deleted elsewhere")
  })

  it("while it is read the report stands as it was; a failure is said and repeated", async () => {
    const o = await mount([MINE])
    o.fake.hold = isCard
    await o.choose("Mine")
    expect(o.variants()[0]).toBe("By client*")
    expect(o.text()).toContain("Opening «Mine»…")
    await act(async () => {
      // Перше читання вигляду й свіже читання дії — два запити.
      while (o.fake.pending.length > 0) {
        o.fake.take().fail("command.forbidden")
        await settle(2_000)
      }
      o.fake.hold = undefined
    })
    expect(o.variants()[0]).toBe("By client*")
    expect(o.sent).toHaveLength(0)
    await o.press("Retry")
    expect(o.variants().at(-1)).toBe("Mine*")
  })

  it("the last press is the one that acts", async () => {
    const o = await mount([MINE])
    o.fake.hold = isCard
    await o.choose("Mine")
    await o.choose("By product")
    o.fake.hold = undefined
    await act(async () => {
      for (const read of [...o.fake.pending]) read.answer()
      await settle(2_000)
    })
    expect(o.variants()[1]).toBe("By product*")
  })
})

describe("while the server is slow", () => {
  it("a new variant does not take the place of the one chosen since", async () => {
    const o = await mount()
    const go = o.slow()
    await o.act("saveAs")
    await o.name("New")
    await o.press("Cancel")
    await o.choose("By product")
    await go()
    expect(o.choice().own).toBeUndefined()
    expect(o.variants()).toEqual(["By client", "By product*", "New"])
  })

  it("what is changed meanwhile stays changed and unsaved", async () => {
    const o = await mount()
    await o.press("Form", o.region())
    await o.answer()
    const go = o.slow()
    await o.act("saveAs")
    await o.name("New")
    await o.press("Cancel")
    await o.style("red")
    await go()
    expect(o.choice().own).toMatchObject({ name: "New" })
    expect(o.choice().look!.format).toHaveLength(1)
    expect(await o.items()).toContain("save")
  })

  it("a conflict is about the variant that was saved, and its change is not lost", async () => {
    const other = bodyOf({ measures: [SUM] })
    const o = await mount([MINE, [2, "Second", other]])
    await o.choose("Mine")
    await changePeriod(o)
    o.fake.edit(OBJECT, key(1), { updatedAt: at(500), body: other })
    const go = o.slow()
    await o.act("save")
    await o.choose("Second")
    await go()
    expect(document.body.textContent).toContain("changed elsewhereMine")
    // Другий варіант теж змінено, і дату в ньому не дописано.
    const from = within(o.region()).getByLabelText<HTMLInputElement>("From")
    fireEvent.change(from, { target: { value: "2026-12-" } })
    await o.press("Save as a new one")
    await o.name("Rescued")
    expect(o.choice().own!.name).toBe("Second")
    expect(from.value).toBe("2026-12-")
    await o.choose("Rescued")
    expect(o.choice().settings).toMatchObject({
      ...{ period: { from: "2026-11-01" }, measures: [QUANTITY] },
    })
    expect(o.stored(2).body).toEqual(other)
  })
})

describe("one thing after another", () => {
  it("the variant opened again during its own save is read after it", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await o.settle()
    await o.tick("Look", /^Green/)
    await o.press("Form", o.window())
    const go = o.slow()
    await o.act("save")
    await o.choose("Mine")
    await go()
    expect(o.choice().look!.view!.palette).toBe("green")
    await changePeriod(o)
    await o.act("save")
    const { look } = o.stored(1).body as unknown as ReportVariantBody
    expect(look.view.palette).toBe("green")
  })

  it("a rule on older numbers belongs to the variant they were saved as", async () => {
    const o = await mount()
    await o.press("Form", o.region())
    await o.answer()
    await changePeriod(o)
    await o.act("saveAs")
    await o.name("New")
    await o.style("red")
    expect(o.choice().look!.format).toHaveLength(1)
    expect(await o.items()).toContain("save")
  })

  it("a name being typed outlives an action that ends meanwhile", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    const go = o.slow()
    await o.act("save")
    await o.act("saveAs")
    const field = () =>
      within(document.body).getByLabelText<HTMLInputElement>("Name")
    fireEvent.change(field(), { target: { value: "Half a na" } })
    await go()
    expect(field().value).toBe("Half a na")
  })

  it("a conflict waits until the open dialog is closed", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    o.fake.edit(OBJECT, key(1), { updatedAt: at(500) })
    const go = o.slow()
    await o.act("save")
    await o.act("saveAs")
    await go()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    await o.press("Cancel")
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
  })
})

describe("another person in the same tab", () => {
  it("gets neither the variants nor the settings of the one before", async () => {
    const secret = bodyOf({ filters: [FILTER(STORE)] })
    const o = await mount([
      [1, "Secret", secret],
      [9, "", { kind: "defaultVariant", format: 1, variant: key(1) }],
    ])
    expect(o.choice().settings.filters).toHaveLength(1)
    o.choices.length = 0
    await o.swap(true)
    expect(o.text()).not.toContain("Secret")
    expect(o.variants()).toEqual(["By client*", "By product"])
    expect(JSON.stringify(o.choices)).not.toContain("North")
  })

  it("does not see the name of the variant being opened", async () => {
    const o = await mount([[1, "Secret", bodyOf()]])
    o.fake.hold = isCard
    await o.choose("Secret")
    expect(o.text()).toContain("Opening «Secret»")
    await o.swap(true)
    expect(o.text()).not.toContain("Secret")
  })

  it("gets no copy of the settings left open in the window", async () => {
    const o = await mount([[1, "Secret", bodyOf({ filters: [FILTER(STORE)] })]])
    await o.choose("Secret")
    await o.settle()
    o.choices.length = 0
    await o.swap(true)
    await o.press("Form", o.window())
    expect(o.sent.at(-1)!.settings).not.toHaveProperty("filters")
    expect(JSON.stringify(o.choices)).not.toContain("North")
  })

  it("the same person after a new sign-in keeps what was chosen over the default", async () => {
    const o = await mount([
      MINE,
      [9, "", { kind: "defaultVariant", format: 1, variant: key(1) }],
    ])
    await changePeriod(o)
    await o.swap(false)
    expect(o.choice().settings.period).toMatchObject({ from: "2026-11-01" })
  })
})

describe("the screen says", () => {
  it("a rule made on the numbers belongs to the variant and can be saved", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await o.answer()
    await o.style("red")
    expect(o.choice().look!.format).toHaveLength(1)
    await o.act("save")
    const { look } = o.stored(1).body as unknown as ReportVariantBody
    expect(look.format).toHaveLength(1)
  })

  it("a refused deletion", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await o.act("remove")
    o.refuse("command.forbidden")
    await o.press("Delete")
    expect(
      document.querySelector('[data-region="own-variant-remove"]')
    ).toBeNull()
    expect(o.region().querySelector('[data-note="refused"]')).not.toBeNull()
    expect(o.variants().at(-1)).toBe("Mine*")
  })

  it("nothing of the opening once another variant is chosen", async () => {
    const gone = [
      9,
      "",
      { kind: "defaultVariant", format: 1, variant: key(5) },
    ] as const
    const o = await mount([gone])
    expect(o.text()).toContain("is gone; the first variant is shown")
    await o.choose("By product")
    expect(o.text()).not.toContain("is gone")
  })

  it("a press on the current variant stops the opening of another", async () => {
    const o = await mount([MINE])
    o.fake.hold = isCard
    await o.choose("Mine")
    await o.choose("By client")
    expect(o.text()).not.toContain("Opening")
    o.fake.hold = undefined
    await act(async () => {
      while (o.fake.pending.length > 0) {
        o.fake.take().answer()
        await settle(2_000)
      }
    })
    expect(o.variants()[0]).toBe("By client*")
  })

  it("an unfinished date is not saved over by the one before it", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    const from = () =>
      within(o.region()).getByLabelText<HTMLInputElement>("From")
    fireEvent.change(from(), { target: { value: "2026-12-" } })
    await o.flush()
    await o.act("save")
    await o.act("saveAs")
    expect(o.stored(1).body).toEqual(MINE[2])
    expect(from().value).toBe("2026-12-")
    expect(
      document.querySelector('[data-region="own-variant-name"]')
    ).toBeNull()
  })

  it("«Esc» on a conflict only leaves the change on the screen", async () => {
    const o = await mount([MINE])
    await o.choose("Mine")
    await changePeriod(o)
    o.fake.edit(OBJECT, key(1), { updatedAt: at(500) })
    await o.act("save")
    const question = document.querySelector(
      '[data-region="own-variant-conflict"]'
    )!
    fireEvent.keyDown(question, { key: "Escape" })
    await o.flush()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(o.choice().settings.period).toMatchObject({ from: "2026-11-01" })
  })
})

describe("the variant the report stands on", () => {
  it("pressed again it comes back whole, and the period stays the choice of the person", async () => {
    const o = await mount([[1, "Mine", bodyOf()]])
    await o.choose("Mine")
    await changePeriod(o)
    const { period } = o.choice().settings
    await o.settle()
    await o.tick("Measures", /sum/i)
    await o.press("Form", o.window())
    expect(o.variants()[0]).toBe("Changed*")
    await o.choose("Mine")
    expect(o.variants().at(-1)).toBe("Mine*")
    expect(o.choice().settings).toEqual({ ...bodyOf().settings, period })
    expect(lastRequest(o).period).toEqual(period)
    // Від іншого варіанта період свій.
    await o.press("By product", o.region())
    await o.choose("Mine")
    expect(o.choice().settings).toEqual(bodyOf().settings)
  })

  // Переведення старої форми немає: чужого читання вона не дістає, і запис цілий.
  it("a body with blocks of groups is damaged: the first variant stands, the record is not written over", async () => {
    const old = {
      ...bodyOf(),
      settings: {
        ...bodyOf().settings,
        parts: [{ rows: [{ groups: [{ field: PRODUCT }] }] }],
      },
    }
    const o = await mount([[1, "Mine", old]])
    await o.choose("Mine")
    expect(
      o.region().querySelector('[data-note="failed"]')?.textContent
    ).toContain("«Mine»: The document is damaged")
    expect(o.choice().own).toBeUndefined()
    expect(o.variants()[0]).toBe("By client*")
    await changePeriod(o)
    expect(await o.items()).not.toContain("save")
    expect(o.stored(1).body).toEqual(old)
  })

  it("that can no longer be read says why there is nothing to save over", async () => {
    const o = await mount([[1, "Mine", bodyOf()]])
    await o.choose("Mine")
    o.fake.edit(OBJECT, key(1), {
      updatedAt: at(500),
      body: { ...bodyOf(), format: 2 },
    })
    await o.reload()
    await o.again()
    expect(await o.items()).not.toContain("save")
    expect(
      o.region().querySelector('[data-note="failed"]')?.textContent
    ).toContain("«Mine»: ")
  })
})

describe("what the report no longer has", () => {
  const without = (gone: string): CatalogEntryReport => ({
    ...ENTRY,
    fields: ENTRY.fields.filter(({ id }) => id !== gone),
    measures: ENTRY.measures.filter(({ id }) => id !== gone),
  })
  const note = (o: Opened, name: string) =>
    o.region().querySelector(`[data-note="${name}"]`)?.textContent

  it("a measure falls away, is named, and the rest is formed; saving settles it", async () => {
    const body = bodyOf({ measures: [QUANTITY, SUM] })
    const o = await mount([[1, "Mine", body]], { entry: without(SUM) })
    await o.choose("Mine")
    expect(lastRequest(o).measures).toEqual([QUANTITY])
    expect(note(o, "gone")).toBe("The report no longer has: «Old sum».")
    expect(o.stored(1).body).toEqual(body)
    await o.act("save")
    expect(note(o, "gone")).toBeUndefined()
    expect(o.stored(1).body).toMatchObject({
      settings: { measures: [QUANTITY] },
    })
  })

  it("a filter in force stops the report until the person takes it away, also after a reload", async () => {
    const body = bodyOf({ filters: [FILTER(STORE)] })
    const o = await mount([[1, "Mine", body]], { entry: without(STORE) })
    await o.choose("Mine")
    expect(o.sent).toHaveLength(0)
    expect(note(o, "stuck 0")).toBe(
      "The filter «Store» does not work any more: the report no longer has its field or measure. The report is not formed: without the filter the numbers would cover more records."
    )
    expect(o.text()).not.toContain("then press")
    expect(o.choice().settings.filters).toEqual([FILTER(STORE)])
    // Збережений із новим періодом, він далі називає зникле поле за назвою.
    await changePeriod(o)
    await o.act("save")
    expect(note(o, "stuck 0")).toContain("«Store»")
    await o.again()
    await o.press("Form", o.region())
    expect(o.sent).toHaveLength(0)
    await o.press("Take the filter away")
    expect(document.activeElement).not.toBe(document.body)
    expect(o.sent).toHaveLength(1)
    expect(lastRequest(o)).not.toHaveProperty("filters")
    expect(o.choice().own?.id).toBe(key(1))
  })

  // Мутації: знято рівний відбір із першого ж місця, де він діє; поле без відбору
  // лишилось у дереві.
  it("a filter of a gone field is taken from it alone, and the fields inside take its place", async () => {
    const same = FILTER(CLIENT)
    const text = ENTRY.fields.map((one) => ({
      ...one,
      from: [{ source: ENTRY.sources[0]!.id, attribute: "store" }],
    }))
    const inner = { field: PRODUCT, filters: [same] }
    const parts = [
      { rows: [inner] },
      { rows: [{ field: STORE, filters: [same], rows: [inner] }] },
    ]
    const body = bodyOf({ parts, filters: [same] })
    const entry = {
      ...ENTRY,
      fields: text.filter(({ id }) => id !== STORE),
    }
    const o = await mount([[1, "Mine", body]], { entry })
    await o.choose("Mine")
    expect(o.sent).toHaveLength(0)
    expect(note(o, "stuck 0")).toContain(
      "«Client» does not work any more: the report no longer has the field it narrowed."
    )
    expect(note(o, "gone")).toBe("The report no longer has: «Store».")
    await o.press("Take the filter away")
    expect(o.sent).toHaveLength(1)
    expect(lastRequest(o)).toMatchObject({
      filters: [same],
      parts: [{ rows: [inner] }, { rows: [inner] }],
    })
  })

  // Мутація: знімають лише спільні відбори, або рівний із першого ж місця.
  it("a filter of a part stops the report too, and is taken away from its part", async () => {
    const parts = [
      { rows: [{ field: PRODUCT }], filters: [FILTER(PRODUCT)] },
      { rows: [{ field: CLIENT }], filters: [FILTER(STORE), FILTER(CLIENT)] },
    ]
    const body = bodyOf({ parts, filters: [FILTER(STORE)] })
    const entry = {
      ...without(STORE),
      // Поля лише текстові: посилання значення «North» не взяло б.
      fields: without(STORE).fields.map((one) => ({
        ...one,
        from: [{ source: ENTRY.sources[0]!.id, attribute: "store" }],
      })),
    }
    const o = await mount([[1, "Mine", body]], { entry })
    await o.choose("Mine")
    expect(o.sent).toHaveLength(0)
    const press = async (at: number) => {
      const buttons = within(o.region()).getAllByRole("button", {
        name: "Take the filter away",
      })
      fireEvent.click(buttons[at]!)
      await o.flush()
      return buttons.length
    }
    expect(await press(1)).toBe(2)
    expect(o.choice().settings).toMatchObject({
      filters: [FILTER(STORE)],
      parts: [parts[0], { ...parts[1], filters: [FILTER(CLIENT)] }],
    })
    expect(o.sent).toHaveLength(0)
    expect(await press(0)).toBe(1)
    expect(o.sent).toHaveLength(1)
    expect(lastRequest(o)).not.toHaveProperty("filters")
    expect(lastRequest(o).parts).toEqual([
      parts[0],
      { ...parts[1], filters: [FILTER(CLIENT)] },
    ])
  })

  // Мутації: рантайм не дає полям цілей; показник судять за колонками полів.
  it("a field through a reference and a filter by a measure are still there; a measure that is gone stops the report", async () => {
    const THROUGH = id(14)
    const entry: CatalogEntryReport = {
      ...ENTRY,
      fields: [
        ...ENTRY.fields,
        {
          ...{ id: THROUGH, name: "through", title: { en: "Its name" } },
          from: [
            {
              ...{ source: ENTRY.sources[0]!.id, attribute: "buyer" },
              through: [{ object: TARGET.id, attribute: BUYER_TITLE }],
            },
          ],
        },
      ],
    }
    const more = {
      where: { attribute: SUM, op: "gt" as const, value: "10" },
    }
    const body = bodyOf({
      parts: [{ rows: [{ field: THROUGH }] }],
      filters: [FILTER(THROUGH), more],
      order: [{ by: THROUGH, direction: "asc" }],
    })
    const o = await mount([[1, "Mine", body]], { entry })
    await o.choose("Mine")
    expect(o.sent).toHaveLength(1)
    expect(lastRequest(o)).toEqual(body.settings)
    expect(o.region().querySelectorAll("[data-note]")).toHaveLength(0)
    await changePeriod(o)
    await o.act("save")
    const { parts, filters, order } = body.settings
    expect(o.stored(1).body).toMatchObject({
      settings: { parts, filters, order, period: { from: "2026-11-01" } },
      names: { [THROUGH]: "Its name", [SUM]: "Sum" },
    })
    cleanup()

    const lost = await mount([[1, "Mine", body]], {
      entry: { ...entry, measures: without(SUM).measures },
    })
    await lost.choose("Mine")
    expect(lost.sent).toHaveLength(0)
    expect(note(lost, "stuck 0")).toContain(
      "The filter «Old sum» does not work any more: the report no longer has its field or measure."
    )
    await lost.press("Take the filter away")
    expect(lastRequest(lost).filters).toEqual([FILTER(THROUGH)])
  })

  // Мутації: ключ назви без шляху; крок, якого вже немає, лишено в деревах.
  it("a path is saved with its title, and by it the report names a step that is gone", async () => {
    const PATH = `${BUYER}/${BUYER_TITLE}`
    const parts = [{ rows: [{ field: PATH }, { field: STORE }] }]
    const body = bodyOf({ parts, filters: [] })
    const o = await mount([[1, "Mine", body]])
    await o.choose("Mine")
    expect(lastRequest(o).parts).toEqual(parts)
    await changePeriod(o)
    await o.act("save")
    const saved = o.stored(1).body as ReportVariantBody
    expect(saved.names).toMatchObject({ [PATH]: "buyer.title" })
    cleanup()

    const GONE = `${BUYER}/${id(99)}`
    const text = JSON.stringify(saved).replaceAll(PATH, GONE)
    const lost = await mount([
      [1, "Mine", JSON.parse(text) as ReportVariantBody],
    ])
    await lost.choose("Mine")
    expect(lastRequest(lost).parts).toEqual([{ rows: [{ field: STORE }] }])
    expect(note(lost, "gone")).toContain("«buyer.title»")
  })

  // Мутація: показник доданого відбору стає полем екрана.
  it("a saved filter by a measure the person added is no field of the screen", async () => {
    const more = {
      where: { attribute: SUM, op: "gt" as const, value: "10" },
    }
    const own = bodyOf()
    const settings = {
      ...own.settings,
      filters: [more, FILTER(STORE)],
    }
    const o = await mount([], { initial: { settings } })
    await o.act("saveAs")
    await o.name("Mine")
    const { body } = o.fake.row(OBJECT, o.choice().own!.id)!
      .values as unknown as { body: ReportVariantBody }
    expect(body.settings.filters).toEqual(settings.filters)
    expect(body.look.screen).toEqual([STORE])
    await o.reload()
    expect(o.region().querySelectorAll("[data-note]")).toHaveLength(0)
  })

  it("while it is stopped, nothing offers to form it, and its field is named once", async () => {
    const body = bodyOf({
      ...{ measures: [QUANTITY, SUM], filters: [FILTER(STORE)] },
    })
    const o = await mount([[1, "Mine", body]], {
      entry: {
        ...without(STORE),
        measures: without(SUM).measures,
      },
    })
    const main = () =>
      o.region().querySelector<HTMLElement>('[data-action="form"]')!
    const band = () => o.region().querySelector("[data-band]")
    // Числа варіанта розробника лишаються під стрічкою.
    await o.press("Form", o.region())
    await o.answer()
    expect(main().getAttribute("aria-disabled")).not.toBe("true")
    await o.choose("Mine")
    expect(note(o, "gone")).toBe("The report no longer has: «Old sum».")
    expect(band()!.textContent).toBe("These are the previous numbers.")
    expect(band()!.querySelector("button")).toBeNull()
    expect(main().getAttribute("aria-disabled")).toBe("true")
    expect(
      document.getElementById(main().getAttribute("aria-describedby")!)!
        .textContent
    ).toBe(note(o, "stuck 0"))
    await o.press("Take the filter away")
    expect(note(o, "stuck 0")).toBeUndefined()
    expect(note(o, "gone")).toContain("«Store»")
    expect(note(o, "gone")).toContain("«Old sum»")
    expect(main().getAttribute("aria-disabled")).not.toBe("true")
    expect(main().hasAttribute("aria-describedby")).toBe(false)
  })

  // Мутація: зниклий показник без слів — вікно, єдиний вихід, падало.
  it("with every measure gone the window opens, and a gone filter keeps its saved name", async () => {
    const body = bodyOf({ measures: [SUM], filters: [FILTER(STORE)] })
    const o = await mount([[1, "Mine", body]], {
      entry: { ...without(STORE), measures: without(SUM).measures },
    })
    await o.choose("Mine")
    fireEvent.click(o.region().querySelector('[data-action="settings"]')!)
    await waitFor(() =>
      expect(
        document.querySelector('[data-region="report-settings"]')
      ).not.toBeNull()
    )
    const { textContent } = document.querySelector(
      '[data-region="report-settings"]'
    )!
    expect(textContent).toContain("Store")
    expect(textContent).toContain("Unavailable field")
    expect(textContent).not.toContain("00000000-")
  })

  it("a condition the field no longer takes is said apart from a field that is gone", async () => {
    // Число в умові поля, яке тепер тримає текст.
    const day = {
      ...FILTER(STORE),
      where: { attribute: STORE, op: "eq" as const, value: 5 },
    }
    const o = await mount([[1, "Mine", bodyOf({ filters: [day] as never })]])
    await o.choose("Mine")
    expect(o.sent).toHaveLength(0)
    expect(note(o, "stuck 0")).toContain(
      "The filter «Store» does not work any more: its condition does not fit the field now."
    )
  })
})

describe("the default variant", () => {
  const byDefault = (variant: string) =>
    [9, "", { kind: "defaultVariant", format: 1, variant }] as const

  it("opens a new report, and an explicit start does not take it", async () => {
    const o = await mount([MINE, byDefault(key(1))])
    expect(o.variants().at(-1)).toBe("Mine*")
    const given = await mount([MINE, byDefault(key(1))], {
      initial: { settings: reportVariantSettings(ENTRY.variants[0]!) },
    })
    expect(given.variants()[0]).toBe("By client*")
  })

  it("is not asked for again by an instance that is open: its numbers are there at once", async () => {
    const o = await mount([MINE, byDefault(key(1))])
    await o.choose("By client")
    await o.answer()
    await o.away()
    o.fake.mode = "manual"
    const before = o.fake.pending.length
    o.back()
    expect(o.text()).toContain("Anchor")
    expect(o.region().getAttribute("data-status")).toBe("ready")
    expect(o.variants()[0]).toBe("By client*")
    await o.flush()
    expect(o.fake.pending.slice(before).filter(isCard)).toEqual([])
    expect(o.region().querySelector("[data-note]")).toBeNull()
  })

  it("is awaited by a report that forms itself", async () => {
    const o = await mount(
      [[1, "Mine", bodyOf({ measures: [SUM] })], byDefault(key(1))],
      {
        auto: true,
      }
    )
    expect(o.sent.map(({ settings }) => settings.measures)).toEqual([[SUM]])
  })

  it("not read in a second, it no longer holds the report back, and a late answer changes nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const o = await mount([MINE, byDefault(key(1))], { late: true, auto: true })
    expect(o.sent).toHaveLength(0)
    // Сам вибір прочитано, а варіант, на який він указує, ще в дорозі.
    await act(async () => {
      o.fake.take().answer()
      await settle(2_000)
    })
    await act(async () => {
      vi.advanceTimersByTime(1_000)
      await settle(2_000)
    })
    expect(o.variants()[0]).toBe("By client*")
    expect(o.sent).toHaveLength(1)
    expect(o.text()).toContain("could not be read; the first variant is shown")
    o.fake.hold = undefined
    await act(async () => {
      while (o.fake.pending.length > 0) {
        o.fake.take().answer()
        await settle(2_000)
      }
    })
    expect(o.variants()[0]).toBe("By client*")
    expect(o.text()).toContain("could not be read; the first variant is shown")
  })

  it("gone, it gives the first variant and says so", async () => {
    const o = await mount([byDefault(key(5))])
    expect(o.variants()[0]).toBe("By client*")
    expect(o.text()).toContain("is gone; the first variant is shown")
  })
})

// Мутація: кнопка налаштувань не питає права.
it("without the right to the report there is nothing to set up and no «…»", async () => {
  const buttons = async (mayUse: boolean) => {
    const o = await mount([], { mayUse })
    const found = ["settings", "more"].map(
      (one) => o.region().querySelector(`[data-action="${one}"]`) !== null
    )
    cleanup()
    return found
  }
  expect(await buttons(true)).toEqual([true, true])
  expect(await buttons(false)).toEqual([false, false])
})
