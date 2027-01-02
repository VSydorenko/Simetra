// @vitest-environment jsdom
import { act, fireEvent, screen } from "@testing-library/react"
import {
  createElement,
  Profiler,
  type ComponentProps,
  type ReactElement,
} from "react"
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import type {
  CatalogEntry,
  CatalogEntryAttribute,
  CatalogForm,
} from "simetra/model"
import { en, type FormController } from "simetra/ui/model"
import { key, TASK } from "../../../data/store/__tests__/core-support"
import type { FakeSource } from "../../../data/store/testing/fake-source"
import {
  SECTION_ID,
  catalogEntryAttribute,
  catalogEntrySection,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import type { CalendarProps } from "../../calendar-source"
import { mockShownWidths } from "../../list/__tests__/shown-width.support"
import { fillColumns } from "../../settings/__tests__/port.support"
import { SettingsPlace } from "../../table-settings/settings-place"
import { CardHost } from "../card-host"
import { NewCardHost } from "../new-card-host"
import {
  cardBody,
  personalDocuments,
  seedChoice,
  storedChoices,
  withIds,
} from "./card-choice.support"
import { pressEscape, settleFocus } from "../../__tests__/dialog.support"
import { flush, opened, save, type } from "./new-card.support"

/*
 * Колонки й ширини табличної частини в справжній картці: вибір людини приходить
 * із її документа, міняється через екран і пишеться в той самий документ.
 */

let form: FormController | undefined
vi.mock("../use-new-card-form", async (importOriginal) => {
  const real = await importOriginal<typeof import("../use-new-card-form")>()
  return {
    useNewCardForm: (input: Parameters<typeof real.useNewCardForm>[0]) => {
      const made = real.useNewCardForm(input)
      form = made.form
      return made
    },
  }
})
/** Намальовані редактори, за іменем контрола. */
const drawn: string[] = []
vi.mock("../../fields", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../fields")>()
  return {
    ...real,
    HostFieldEditor: (props: ComponentProps<typeof real.HostFieldEditor>) => {
      if (props.name !== undefined) drawn.push(props.name)
      return createElement(real.HostFieldEditor, props)
    },
  }
})

const attribute = (
  name: string,
  over: Partial<CatalogEntryAttribute>
): CatalogEntryAttribute =>
  catalogEntryAttribute({
    ...{ name, column: name, required: false, maxLength: undefined },
    ...over,
  })
const LINES = withIds(
  catalogEntrySection({
    attributes: [
      attribute("good", { type: "String", required: true }),
      attribute("qty", { type: "Integer" }),
      attribute("price", { type: "Integer" }),
      attribute("due", { type: "Date" }),
    ],
  })
)
/** Записаних рядків не правлять: картка показує їх без таблиці введення. */
const READ_ONLY = {
  ...LINES,
  attributes: LINES.attributes.map((one) => ({ ...one, update: false })),
}
const WITH_MOMENT = withIds({
  ...LINES,
  attributes: [...LINES.attributes, attribute("moment", { type: "DateTime" })],
})
const PARTS = withIds(
  catalogEntrySection({
    id: "00000000-0000-4000-8000-0000000000a7",
    name: "parts",
    table: { schema: "public", name: "task_parts" },
  })
)
const idOf = (name: string) => `${SECTION_ID}#${name}`
const chosen = (columns: readonly string[], widths?: object) =>
  cardBody({
    [SECTION_ID]: { columns: columns.map(idOf), ...(widths && { widths }) },
  })

const own = { movable: true }
const tabOf = (id: string, { id: section, attributes }: typeof LINES) => ({
  ...{ type: "tab" as const, id, title: { en: id }, ...own },
  children: [
    {
      ...{ type: "table" as const, section, ...own },
      children: attributes.map((one) => ({
        ...{ type: "column" as const, attribute: one.id!, ...own },
      })),
    },
  ],
})
/** Дві частини, кожна на своїй вкладці картки. */
const TWO_TABS = {
  sections: [LINES, PARTS],
  form: [
    {
      ...{ type: "tabs" as const, id: "tabs", ...own },
      children: [tabOf("one", LINES), tabOf("two", PARTS)],
    },
  ],
}

/** Календар застосунку: бере фокус, щойно став. */
const Calendar = ({ onPick }: CalendarProps) =>
  createElement(
    "button",
    {
      ref: (day: HTMLElement | null) => day?.focus(),
      "data-day": "",
      onClick: () => onPick("2027-01-05"),
    },
    "day"
  )
const day = () => document.querySelector<HTMLElement>("[data-day]")
const popup = () => document.querySelector(".simetra-popover")

let documents: CatalogEntry
beforeAll(async () => void (documents = await personalDocuments()))
const commits = vi.fn()
beforeEach(() => {
  drawn.length = 0
  commits.mockClear()
  mockShownWidths()
})
afterEach(() => vi.unstubAllGlobals())

async function open(
  body?: unknown,
  options: {
    sections?: readonly (typeof LINES)[]
    targets?: readonly CatalogEntry[]
    /** Картка наявного запису з цими рядками. */
    stored?: readonly Record<string, unknown>[]
    form?: CatalogForm["elements"]
    prepare?(fake: FakeSource): void
    /** Що стоїть довкола картки. */
    around?(card: ReactElement): ReactElement
  } = {}
) {
  const { stored, around = (card) => card } = options
  const o = await opened({
    entry: { tabularSections: [...(options.sections ?? [LINES])] },
    targets: options.targets ?? [documents],
    ...(options.form && { form: options.form }),
    host: ({ object }) =>
      createElement(
        Profiler,
        { id: "card", onRender: commits },
        around(
          stored
            ? createElement(CardHost, { object, id: key(1) })
            : createElement(NewCardHost, { object })
        )
      ),
    calendar: () => Promise.resolve({ Calendar }),
    seed(fake) {
      fillColumns(fake)
      if (body !== undefined) seedChoice(fake, body)
      if (stored) fake.setLines(TASK, key(1), "lines", stored)
      options.prepare?.(fake)
    },
  })
  const run = vi.spyOn(o.fake.server, "run")
  const table = (section = "lines") =>
    o.c.querySelector<HTMLElement>(`table[data-section="${section}"]`)
  const rows = () => [
    ...table()!.querySelectorAll<HTMLElement>("tr[data-line-key]"),
  ]
  const head = (name: string) =>
    table()!.querySelector<HTMLElement>(`[data-column="${name}"]`)!
  return {
    ...o,
    table,
    rows,
    at: (row: number, name: string) =>
      rows()[row]!.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!,
    columns: () =>
      [...table()!.querySelectorAll<HTMLElement>("th[data-column]")].map(
        (one) => one.dataset.column
      ),
    variable: (name: string) =>
      table()!
        .querySelector("colgroup")!
        .style.getPropertyValue(`--column-width-${name}`),
    handle: (name: string) =>
      head(name).querySelector<HTMLElement>('[role="separator"]')!,
    stored: () => storedChoices(o.fake, run),
    buttons: () => [
      ...o.c.querySelectorAll<HTMLElement>('[data-action="table-settings"]'),
    ],
    async form() {
      await act(
        async () =>
          void fireEvent.click(
            o.c.querySelector('[data-action="table-settings"]')!,
            {
              detail: 0,
            }
          )
      )
      await flush()
      await settleFocus()
      const list = document.querySelector('[data-region="table-settings"]')!
      return {
        list,
        switchOf: (name: string) =>
          list.querySelector<HTMLInputElement>(
            `[data-region="all-fields"] [data-column="${name}"] input`
          )!,
      }
    },
  }
}
const fill = async (values: readonly Record<string, unknown>[]) => {
  act(
    () =>
      void form!
        .getState()
        .change(
          values.map((one) => ({ section: "lines", type: "add", values: one }))
        )
  )
  await flush()
}
const refusal = (...paths: readonly string[]) => ({
  code: "command.rejected" as const,
  reason: "r0",
  fate: "not_applied" as const,
  problems: paths.map((path, i) => ({
    ...{ code: `r${i}`, path, message: { en: `R${i}` } },
  })),
})
const focused = () => document.activeElement as HTMLElement

/** Події миші на ручці: `PointerEvent` у jsdom немає. */
const pointerOn =
  (handle: () => HTMLElement) => (kind: string, clientX: number) => {
    const event = new MouseEvent(kind, {
      ...{ bubbles: true, cancelable: true, clientX },
    })
    Object.defineProperties(event, {
      pointerId: { value: 1 },
      isPrimary: { value: true },
    })
    act(() => void handle().dispatchEvent(event))
  }

describe("колонки табличної частини", () => {
  it("склад, порядок і ширину дає вибір; схована колонка тримає своє й пишеться", async () => {
    const o = await open(chosen(["due", "good"], { [idOf("good")]: 90 }))
    await fill([{ good: "a", qty: 7 }])
    expect(o.columns()).toEqual(["due", "good"])
    expect(o.variable("good")).toBe("90px")
    expect(
      [...o.table()!.querySelectorAll("col")].map((one) => one.style.width)
    ).toEqual([
      "var(--spacing-column-line)",
      // Перша має межу, доки закріплена
      "min(var(--column-width-due), var(--spacing-table-cap) - var(--spacing-table-number) - var(--spacing-column-actions))",
      "var(--column-width-good)",
      "var(--spacing-column-actions)",
      // Вільне місце бере порожній кінець.
      "",
    ])
    type(o, "title", "t")
    await save(o)
    expect(o.server.sent()).toMatchObject([[{ good: "a", qty: 7 }]])
  })

  it("головна колонка частини вужча за головну колонку списку", async () => {
    const o = await open()
    await fill([{ good: "g" }])
    expect(o.variable("good")).toBe("var(--spacing-column-lead-section)")
  })

  it("картка без введення показує ті самі колонки", async () => {
    const o = await open(chosen(["price", "good"]), {
      sections: [READ_ONLY],
      stored: [{ ref: key(11), lineNumber: 1, good: "a", qty: 1, price: 2 }],
    })
    expect(o.table()!.className).not.toContain("--entry")
    expect(o.columns()).toEqual(["price", "good"])
    expect(
      [...o.rows()[0]!.querySelectorAll<HTMLElement>("td [data-field]")].map(
        (one) => one.dataset.field
      )
    ).toEqual(["price", "good"])
  })

  it("рух межі не малює React, відпускання пише документ; набір і далі малює один рядок", async () => {
    const o = await open()
    await fill(Array.from({ length: 50 }, (_, n) => ({ good: "g", qty: n })))
    const due = o.variable("due")
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) =>
      frames.push(run)
    )
    vi.stubGlobal("cancelAnimationFrame", () => {})
    const pointer = pointerOn(() => o.handle("qty"))
    drawn.length = 0
    commits.mockClear()
    pointer("pointerdown", 100)
    for (const x of [110, 130, 150]) {
      pointer("pointermove", x)
      act(() => frames.splice(0).forEach((run) => run(0)))
    }
    expect(o.variable("qty")).toBe("250px")
    expect(commits).not.toHaveBeenCalled()
    pointer("pointerup", 150)
    vi.unstubAllGlobals()
    await flush()
    expect(o.variable("qty")).toBe("250px")
    expect(o.variable("due")).toBe(due)
    expect(drawn).toEqual([])
    expect(o.stored()).toEqual([
      cardBody({ [SECTION_ID]: { widths: { [idOf("qty")]: 250 } } }),
    ])
    act(
      () => void fireEvent.change(o.at(7, "qty"), { target: { value: "70" } })
    )
    expect(new Set(drawn.map((name) => name.split(".")[1]))).toEqual(
      new Set([o.rows()[7]!.dataset.lineKey])
    )
  })

  it("на час руху далекі рядки не займають кадру, а їхнє місце лишається", async () => {
    const o = await open()
    await fill(Array.from({ length: 50 }, () => ({ good: "g" })))
    vi.stubGlobal("innerHeight", 500)
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const at = o.rows().indexOf(this)
        return at === -1
          ? new DOMRect(0, 0, 800, 2000)
          : new DOMRect(0, at * 40)
      }
    )
    const hidden = () =>
      o.rows().filter((row) => row.style.display === "none").length
    const pointer = pointerOn(() => o.handle("qty"))
    for (const leave of [
      () => pointer("pointerup", 140),
      () => pointer("pointercancel", 140),
    ]) {
      pointer("pointerdown", 100)
      // Натиск ще не рух
      expect(hidden()).toBe(0)
      pointer("pointermove", 120)
      // Два екрани — 1000 px: рядки 0–25 лишаються
      expect(hidden()).toBe(24)
      expect(o.rows()[25]!.style.display).toBe("")
      expect(o.table()!.style.marginBlockEnd).toBe("960px")
      leave()
      expect(hidden()).toBe(0)
      expect(o.table()!.style.marginBlockEnd).toBe("")
    }
    await flush()
  })

  it("обов'язкову колонку не сховати: позначка каже чому, а старий вибір її не ховає", async () => {
    const o = await open(chosen(["qty", "due"]))
    expect(o.columns()).toEqual(["qty", "due", "good"])
    const { switchOf } = await o.form()
    expect(switchOf("good").disabled).toBe(true)
    expect(
      document.getElementById(
        switchOf("good").getAttribute("aria-describedby")!
      )?.textContent
    ).toBe(en["columns.required"])
    // «Прибрати» каже те саме, і тоді, коли рядок ліворуч сховав пошук.
    fireEvent.change(focused(), { target: { value: "qty" } })
    expect(
      screen
        .getByRole("button", {
          name: `${en["action.remove"]}: good`,
          description: en["columns.required"],
        })
        .getAttribute("aria-disabled")
    ).toBe("true")
    expect(switchOf("qty").disabled).toBe(false)
    act(() => void fireEvent.click(switchOf("qty")))
    expect(o.columns()).toEqual(["due", "good"])
  })

  it("схована колонка з причиною стоїть у кінці й бере фокус, доки її правлять", async () => {
    const o = await open(chosen(["due", "good"]))
    await fill([{ good: "a", price: 1 }])
    type(o, "title", "t")
    o.server.refuse(refusal("lines.0.price"))
    await save(o)
    expect(o.columns()).toEqual(["due", "good", "price"])
    expect(focused()).toBe(o.at(0, "price"))
    // Причина зникає з першою цифрою, а поле під рукою — ні.
    act(
      () => void fireEvent.change(o.at(0, "price"), { target: { value: "5" } })
    )
    expect(o.c.querySelector("[data-field-error]")).toBeNull()
    expect(focused()).toBe(o.at(0, "price"))
    act(() => o.at(0, "good").focus())
    expect(o.columns()).toEqual(["due", "good"])
  })

  /** Схована колонка з відмовою, фокус у її полі. */
  const refused = async (name: string, options = {}, line = {}) => {
    const o = await open(chosen(["good"]), options)
    await fill([{ good: "a", ...line }])
    type(o, "title", "t")
    o.server.refuse(refusal(`lines.0.${name}`))
    await save(o)
    expect(o.columns()).toEqual(["good", name])
    expect(focused()).toBe(o.at(0, name))
    return o
  }
  const change = (input: HTMLElement, value: string) =>
    act(() => void fireEvent.change(input, { target: { value } }))

  it("день із календаря схованої колонки: поле й календар чекають на час", async () => {
    const o = await refused(
      "moment",
      { sections: [WITH_MOMENT] },
      { moment: "2026-12-25T14:30:00Z" }
    )
    await act(
      async () =>
        void fireEvent.click(
          o.rows()[0]!.querySelector('[data-action="calendar"]')!
        )
    )
    await flush()
    expect(focused()).toBe(day())
    act(() => void fireEvent.click(day()!))
    await flush()
    // Відмови вже немає: колонку тримає лише фокус у спливному вікні.
    expect(o.c.querySelector("[data-field-error]")).toBeNull()
    expect(o.columns()).toEqual(["good", "moment"])
    expect(popup()).not.toBeNull()
    act(() => o.at(0, "good").focus())
    expect(o.columns()).toEqual(["good"])
  })

  it("набрана дата схованої колонки: Alt+Down відкриває календар, і він стоїть", async () => {
    const o = await refused("due")
    change(o.at(0, "due"), "2026-12-25")
    await act(
      async () =>
        void fireEvent.keyDown(o.at(0, "due"), {
          key: "ArrowDown",
          altKey: true,
        })
    )
    await flush()
    expect(focused()).toBe(day())
    expect(o.columns()).toEqual(["good", "due"])
  })

  it.each<[string, (o: Awaited<ReturnType<typeof open>>) => HTMLElement]>([
    ["шапку картки", (o) => o.input("title")!],
    ["кнопку під рядками", (o) => o.c.querySelector('[data-do="addLine"]')!],
  ])("фокус пішов зі схованої колонки в %s: колонка зникає", async (_, to) => {
    const o = await refused("price")
    change(o.at(0, "price"), "5")
    expect(o.columns()).toEqual(["good", "price"])
    act(() => to(o).focus())
    expect(o.columns()).toEqual(["good"])
  })

  it("зміна складу, доки відмова відкрита, схованої колонки не вмикає", async () => {
    const o = await open(chosen(["due", "good"]))
    await fill([{ good: "a", price: 1 }])
    type(o, "title", "t")
    o.server.refuse(refusal("lines.0.price"))
    await save(o)
    const { switchOf } = await o.form()
    expect(switchOf("price").checked).toBe(false)
    act(() => void fireEvent.click(switchOf("qty")))
    expect(o.columns()).toEqual(["due", "good", "qty", "price"])
    act(pressEscape)
    await flush()
    expect(o.stored()).toEqual([chosen(["due", "good", "qty"])])
  })

  it("помилка клітинки теж лишає колонку, яку ховають", async () => {
    const o = await open()
    await fill([{ good: "a" }])
    act(
      () => void fireEvent.change(o.at(0, "price"), { target: { value: "1x" } })
    )
    expect(o.c.querySelector("[data-field-error]")).not.toBeNull()
    const { switchOf } = await o.form()
    act(() => void fireEvent.click(switchOf("price")))
    expect(o.columns()).toEqual(["good", "qty", "due", "price"])
  })

  it("доки вибір читається — скелетон; введене ціле, а фокус дочекається таблиці", async () => {
    const o = await open(chosen(["price", "good"]), {
      prepare: (fake) =>
        void (fake.hold = (read) => read.query?.object.name === documents.name),
    })
    await fill([{ good: "a", price: 1 }])
    expect(o.table()).toBeNull()
    expect(o.c.querySelector('[data-loading="section"]')).not.toBeNull()
    expect(o.c.querySelector('[data-do="addLine"]')).toBeNull()
    type(o, "title", "t")
    o.server.refuse(refusal("lines.0.price"))
    await save(o)
    o.fake.hold = undefined
    act(() => o.fake.deliverAll())
    await flush()
    expect(o.columns()).toEqual(["price", "good"])
    expect(o.at(0, "good").value).toBe("a")
    expect(focused()).toBe(o.at(0, "price"))
  })

  it("підбір міряє й недописане в полі", async () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      measureText: (text: string) => ({ width: text.length * 10 }),
    } as unknown as RenderingContext)
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(0)
    const o = await open()
    await fill([{ good: "a" }, { good: "a" }])
    act(
      () =>
        void fireEvent.change(o.at(1, "due"), {
          target: { value: "1234567890123" },
        })
    )
    act(() => void fireEvent.doubleClick(o.handle("due")))
    await flush()
    // 13 знаків і піксель на заокруглення.
    expect(Number.parseInt(o.variable("due"))).toBeGreaterThanOrEqual(131)
  })
})

describe("«Налаштування…» в картці", () => {
  it("кнопка своя в кожної частини, а причину сказано раз — над першою", async () => {
    const o = await open("damaged", { sections: [LINES, PARTS] })
    const told = o.c.querySelectorAll('[data-region="columns-problem"]')
    expect(told).toHaveLength(1)
    expect(told[0]!.closest(".simetra-card__section")).toBe(
      o.table()!.closest(".simetra-card__section")
    )
    const words = told[0]!.querySelector("[role=status]")!.id
    expect(
      o
        .buttons()
        .map((one) => [
          one.getAttribute("aria-disabled") ??
            String(one.hasAttribute("disabled")),
          one.getAttribute("aria-describedby"),
        ])
    ).toEqual([
      ["true", words],
      ["true", words],
    ])
  })

  it("частини на різних вкладках: причину сказано на відкритій", async () => {
    const o = await open("damaged", TWO_TABS)
    const told = () =>
      o.c
        .querySelector('[data-region="columns-problem"]')!
        .closest(".simetra-card__section")
    expect(told()).toBe(o.table()!.closest(".simetra-card__section"))
    act(() => void fireEvent.click(screen.getByRole("tab", { name: /^two/ })))
    await flush()
    expect(told()).toBe(o.table("parts")!.closest(".simetra-card__section"))
  })

  it("перша частина без таблиці: причину сказано над наступною, і вибір там скидають", async () => {
    const o = await open("damaged", {
      sections: [LINES, PARTS],
      stored: [{ ref: key(11), lineNumber: 1, good: "a" }],
      prepare(fake) {
        const { read } = fake.adapter
        fake.adapter.read = async (items) => {
          const answer = await read(items)
          return {
            ...answer,
            items: answer.items.map((item, i) =>
              JSON.stringify(items[i]).includes(
                `"tabularSection":"${SECTION_ID}"`
              )
                ? {
                    ok: false as const,
                    error: {
                      ...{ code: "command.invalid" as const, path: "lines" },
                      reason: "tabular-too-large",
                      pathKind: "attribute" as const,
                    },
                  }
                : item
            ),
          }
        }
      },
    })
    expect(
      o.c
        .querySelector('[data-section="lines"]')!
        .getAttribute("data-section-state")
    ).toBe("tabular-too-large")
    const [columns, ...more] = o.buttons()
    expect(more).toEqual([])
    const words = document.getElementById(
      columns!.getAttribute("aria-describedby")!
    )
    expect(words?.closest(".simetra-card__section")).toBe(
      columns!.closest(".simetra-card__section")
    )
  })

  it.each<[string, () => readonly CatalogEntry[]]>([
    ["нема де тримати", () => []],
    ["немає права", () => [{ ...documents, rights: catalogRights() }]],
  ])("%s: кнопки немає, а ручки є", async (_, targets) => {
    const o = await open(undefined, { targets: targets() })
    expect(o.buttons()).toEqual([])
    act(() => void fireEvent.keyDown(o.handle("qty"), { key: "ArrowRight" }))
    expect(o.variable("qty")).toBe("210px")
  })

  it("складений рядок ширин не має: вікно каже, що видно, і підбору не дає", async () => {
    const o = await open()
    o.table()!.querySelector("colgroup")!.style.display = "none"
    const { list } = await o.form()
    expect(list.textContent).toContain(en["columns.narrowLines"])
    expect(screen.queryByText(en["columns.fit"])).toBeNull()
  })

  const settings = () =>
    document.querySelector<HTMLElement>('[data-region="table-settings"]')
  const press = (label: string, title: string) =>
    act(async () => screen.getByLabelText(`${label}: ${title}`).click())

  it("недописане в клітинці лишається в тому самому полі, хоч що роблять у вікні", async () => {
    const o = await open()
    await fill([{ good: "a", qty: 1 }])
    const input = o.at(0, "price")
    act(() => void fireEvent.change(input, { target: { value: "1x" } }))
    const stays = () => {
      expect(o.at(0, "price")).toBe(input)
      expect(input.value).toBe("1x")
      expect(o.c.querySelector("[data-field-error]")).not.toBeNull()
    }
    const { switchOf } = await o.form()
    stays()
    act(() => void fireEvent.click(switchOf("due")))
    expect(o.columns()).toEqual(["good", "qty", "price"])
    stays()
    await press(en["columns.up"], "price")
    expect(o.columns()).toEqual(["good", "price", "qty"])
    stays()
    act(() => void fireEvent.click(switchOf("due")))
    stays()
    await press(en["action.remove"], "price")
    stays()
    await act(async () => screen.getByText(en["columns.usual"]).click())
    expect(o.columns()).toEqual(["good", "qty", "price", "due"])
    stays()
    await act(async () =>
      settings()!.querySelector<HTMLElement>('[data-tab="look"]')!.click()
    )
    // Від 0 до 1200 px: закріплення має де діяти, тож перемикач його є.
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return this.role === "dialog"
          ? new DOMRect(1200, 0, 720, 800)
          : new DOMRect(0, 0, 1200, 500)
      })
    act(() => void window.dispatchEvent(new Event("resize")))
    const switches = [
      ...settings()!.querySelectorAll<HTMLInputElement>("[data-look] input"),
    ]
    // Щільності рядок частини не має — ні позначкою, ні словом.
    expect(
      switches.map((one) => [
        one.closest<HTMLElement>("[data-look]")!.dataset.look,
        one.checked,
      ])
    ).toEqual([
      ["stripes", true],
      ["lines", true],
      ["pinned", false],
    ])
    expect(settings()!.textContent).toContain(
      en["tableLook.usualNoteNoDensity"]
    )
    for (const one of [...switches, ...switches]) {
      const attribute = `data-${one.closest<HTMLElement>("[data-look]")!.dataset.look}`
      const was = o.table()!.hasAttribute(attribute)
      one.focus()
      await act(async () => one.click())
      expect(o.table()!.hasAttribute(attribute)).toBe(!was)
      stays()
      expect(focused()).toBe(one)
      await flush()
      stays()
    }
    await act(async () => switches[0]!.click())
    expect(o.table()!.hasAttribute("data-stripes")).toBe(false)
    await act(async () => screen.getByText(en["columns.usual"]).click())
    expect(o.table()!.hasAttribute("data-stripes")).toBe(true)
    stays()
    rect.mockRestore()
    act(pressEscape)
    await settleFocus()
    expect(settings()).toBeNull()
    stays()
  })

  it("розмітка сервера вже має вигляд із вибору", async () => {
    const o = await open(
      cardBody({ [SECTION_ID]: { look: { stripes: false, pinned: true } } })
    )
    const page = document.createElement("div")
    page.innerHTML = o.served()
    const table = page.querySelector('table[data-section="lines"]')!
    expect(
      ["stripes", "lines", "pinned"].map((name) =>
        table.hasAttribute(`data-${name}`)
      )
    ).toEqual([false, true, true])
  })

  it("частина зникла з вкладкою: вікно теж, а зміну записано одразу й раз", async () => {
    const o = await open(undefined, TWO_TABS)
    const run = vi.mocked(o.fake.server.run)
    const { switchOf } = await o.form()
    act(() => void fireEvent.click(switchOf("due")))
    expect(run).not.toHaveBeenCalled()
    act(() => void fireEvent.click(screen.getByRole("tab", { name: /^two/ })))
    await flush()
    expect(settings()).toBeNull()
    expect(run).toHaveBeenCalledOnce()
    expect(o.stored()).toEqual([chosen(["good", "qty", "price"])])
  })

  it("події вікна не доходять ні до частини, ні до того, що довкола неї", async () => {
    const heard = vi.fn()
    const hear = ({ type }: { type: string }) => heard(type)
    const o = await open(undefined, {
      // Місце вікна стоїть поза формою, а все, що в ній, — під її обробниками.
      around: (card) =>
        createElement(
          SettingsPlace,
          null,
          createElement(
            "form",
            { onKeyDown: hear, onFocus: hear, onSubmit: hear },
            card
          )
        ),
    })
    await fill([{ good: "a" }])
    act(() => o.at(0, "good").focus())
    act(() => void fireEvent.keyDown(focused(), { key: "a" }))
    expect(heard.mock.calls).toEqual([["focus"], ["keydown"]])
    await o.form()
    heard.mockClear()
    act(() => void fireEvent.keyDown(focused(), { key: "Enter" }))
    const remove = screen.getByLabelText(`${en["action.remove"]}: due`)
    act(() => remove.focus())
    await act(async () => remove.click())
    await flush()
    expect(remove.isConnected).toBe(false)
    expect(settings()!.contains(focused())).toBe(true)
    expect(heard).not.toHaveBeenCalled()
  })

  it("«Налаштування…» іншої частини міняє таблицю в тому самому вікні", async () => {
    const o = await open(undefined, { sections: [LINES, PARTS] })
    const { switchOf } = await o.form()
    act(() => void fireEvent.click(switchOf("due")))
    await act(async () => void fireEvent.click(o.buttons()[1]!))
    await settleFocus()
    const windows = screen.getAllByRole("dialog")
    expect(windows).toHaveLength(1)
    expect(windows[0]!.getAttribute("aria-label")).toContain("arts")
    await flush()
    expect(o.stored()).toEqual([chosen(["good", "qty", "price"])])
  })
})
