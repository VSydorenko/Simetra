// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react"
import { createElement, useSyncExternalStore, type ComponentProps } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CatalogEntryAttribute } from "simetra/model"
import { en, type FormController } from "simetra/ui/model"
import {
  S,
  TASK,
  isCard,
  key,
  task,
} from "../../../data/store/__tests__/core-support"
import {
  T,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import type { FakeSource } from "../../../data/store/testing/fake-source"
import {
  catalogEntryAttribute,
  catalogEntrySection,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { answer, confirmDiscard } from "../../__tests__/dialog.support"
import {
  CLIENT,
  CLIENT_ID,
  client,
  reference,
  target,
  readIn,
} from "../../__tests__/ref-targets"
import type { TableLook } from "../../list/table-look"
import { takeFocus } from "../focus-handover"
import {
  cardBody,
  personalDocuments,
  seedChoice,
  withIds,
} from "./card-choice.support"
import {
  CREATE_RIGHTS,
  click,
  flush,
  opened,
  save,
  type,
  type Opened,
} from "./new-card.support"

/*
 * Таблиця введених рядків у справжній картці нового запису над справжнім ядром.
 * Людина вводить лише через DOM; оракул — те, що видно, і рядки сервера.
 */

// Контролер — лише щоб наповнити таблицю сотнями рядків: дії тестів ідуть
// через екран.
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
/** Вигляд, який людина міняє при відкритій картці; без нього — чинний. */
const chosenLook = {
  now: undefined as TableLook | undefined,
  told: new Set<() => void>(),
  subscribe(tell: () => void) {
    chosenLook.told.add(tell)
    return () => void chosenLook.told.delete(tell)
  },
  set(next: TableLook | undefined) {
    chosenLook.now = next
    for (const tell of chosenLook.told) tell()
  },
}
vi.mock("../section-columns", async (importOriginal) => {
  const real = await importOriginal<typeof import("../section-columns")>()
  return {
    ...real,
    useSectionColumns: (
      ...input: Parameters<typeof real.useSectionColumns>
    ) => {
      const choice = real.useSectionColumns(...input)
      const look = useSyncExternalStore(
        chosenLook.subscribe,
        () => chosenLook.now
      )
      return look === undefined ? choice : { ...choice, look }
    },
  }
})
beforeEach(() => chosenLook.set(undefined))

/** Скільки разів намальовано редактор кожного імені. */
const NO_ACCESS = en["value.missing.unavailable"]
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
beforeEach(() => void (drawn.length = 0))

const plain = (
  name: string,
  over: Partial<CatalogEntryAttribute>
): CatalogEntryAttribute =>
  catalogEntryAttribute({
    name,
    column: name,
    required: false,
    maxLength: undefined,
    ...over,
  })
const ATTRIBUTES = [
  plain("qty", { type: "Integer" }),
  reference("client", CLIENT_ID),
  plain("due", { type: "Date" }),
  plain("price", { type: "Numeric", precision: 10, scale: 2 }),
  plain("unit", {
    type: "Ref",
    enumValues: [
      { name: "Piece", label: "piece" },
      { name: "Box", label: "box" },
    ],
  }),
  plain("comment", { type: "String", defaultValue: "new" }),
  // Рахує сервер: вставка його не пише, хоч тип редагується й типове є.
  plain("total", { type: "Integer", insert: false, defaultValue: 7 }),
]
const { scopeKindId, scopeKindName, scopeColumn } = task
/** Ціль у скоупі документа: перелік звужує скоуп, а зміни доходять сигналом. */
const CLIENTS = client({
  ...{ rights: catalogRights(), scopeKindId, scopeKindName, scopeColumn },
})
const NAMES = ["Alpha", "Beta"]
const clients = (fake: FakeSource) => {
  NAMES.forEach((title, i) =>
    fake.insert(CLIENT, { ref: key(11 + i), org: S, title })
  )
  fake.insert(CLIENT, { ref: key(13), org: T, title: "Foreign" })
}

const offered = () => [
  ...document.querySelectorAll<HTMLElement>('[role="option"]'),
]
const choose = (name: string) =>
  act(async () => {
    const option = offered().find((one) => one.textContent === name)!
    fireEvent.keyDown(option, { key: "Enter" })
    fireEvent.click(option)
  })

const menuItem = (name: string) =>
  document.querySelector<HTMLElement>(`[role="menuitem"][data-do="${name}"]`)
/** Тисне пункт відкритого меню й чекає, доки меню зникне. */
async function runItem(name: string) {
  await waitFor(() => expect(menuItem(name)).not.toBeNull())
  act(() => void fireEvent.click(menuItem(name)!))
  if (menuItem(name)?.getAttribute("aria-disabled") !== "true")
    await waitFor(() => expect(menuItem(name)).toBeNull())
  await flush()
}

async function open(options: Parameters<typeof opened>[0] = {}) {
  const o = await opened({
    targets: [CLIENTS],
    seed: clients,
    lineDefaults: { comment: "new" },
    entry: {
      attributes: [...task.attributes, reference("client", CLIENT_ID)],
      tabularSections: [catalogEntrySection({ attributes: ATTRIBUTES })],
    },
    ...options,
  })
  const rows = () => [
    // Лише введені: у розбіжності під ними стоять і рядки сервера.
    ...o.c.querySelectorAll<HTMLElement>(
      '[data-section="lines"] tr[data-line-key]'
    ),
  ]
  const at = (row: number, name: string) =>
    rows()[row]!.querySelector<HTMLInputElement>(`[data-field="${name}"]`)!
  const press = (name: string, row?: number) =>
    act(
      () =>
        void fireEvent.click(
          (row === undefined ? o.c : rows()[row]!).querySelector(
            `[data-do="${name}"]`
          )!
        )
    )
  /** Відкриває «…» рядка й тисне пункт; дія йде, коли меню вже зникло. */
  const lineAct = async (name: string, row: number) => {
    act(
      () =>
        void fireEvent.click(
          rows()[row]!.querySelector('[data-action="more"]')!
        )
    )
    await runItem(name)
  }
  const enter = (row: number, name: string, value: string) =>
    act(() => void fireEvent.change(at(row, name), { target: { value } }))
  return {
    ...o,
    rows,
    at,
    press,
    lineAct,
    enter,
    keys: () => rows().map((row) => row.dataset.lineKey),
    /** Що стоїть у клітинці: у полі чи в показі. */
    shown: (name: string) =>
      rows().map((_, i) => {
        const cell: HTMLElement = at(i, name)
        return cell instanceof HTMLInputElement
          ? readIn(cell)
          : cell.textContent
      }),
    /** Додає рядок і вводить кількість. */
    add(qty: string) {
      press("addLine")
      enter(rows().length - 1, "qty", qty)
    },
    /** Вибирає ціль у полі `field`. */
    async pick(field: HTMLElement, name: string) {
      act(() => field.focus())
      await act(async () => void fireEvent.keyDown(field, { key: "ArrowDown" }))
      await flush()
      await choose(name)
    },
    async pickUnit(row: number, name: string) {
      const button = rows()[row]!.querySelector('button[role="combobox"]')!
      await act(async () => void fireEvent.click(button, { detail: 0 }))
      await choose(name)
    },
    editors: () =>
      o.c.querySelectorAll(
        '[data-section="lines"] :is(input, textarea, [role="combobox"], [data-action="more"]), [data-do]'
      ).length,
    text: (selector: string) => o.c.querySelector(selector)?.textContent,
  }
}
/** Читання цілей: власне читання клітинки дало б по одному на ціль. */
const targetReads = (o: Opened) => o.events.viewRequests(CLIENT).length

/** Рядки понад кілька — одним переходом форми, як вставка застосунку. */
const fill = async (values: readonly Record<string, unknown>[]) => {
  act(() => {
    const answers = form!
      .getState()
      .change(
        values.map((one) => ({ section: "lines", type: "add", values: one }))
      )
    expect(new Set(answers)).toEqual(new Set(["ok"]))
  })
  await flush()
}

describe("таблиця рядків — введення", () => {
  it("усі види клітинок: один документ, рядки сервера — введені, у показаному порядку", async () => {
    const o = await open()
    type(o, "title", "first")
    expect(o.text('[data-hint="no-lines"]')).toBe(en["lines.empty"])
    o.add("1")
    o.add("2")
    expect(o.c.querySelector('[data-hint="no-lines"]')).toBeNull()
    o.enter(0, "due", "2026-12-25")
    o.enter(0, "price", "10.50")
    await o.pick(o.at(0, "client"), "Beta")
    await o.pickUnit(0, "Box")
    const [a, b] = o.keys()
    await save(o)
    expect(o.server.rows()).toHaveLength(1)
    expect(o.server.lines()).toMatchObject([
      {
        ...{ ref: a, qty: 1, due: "2026-12-25", price: "10.50" },
        ...{ client: key(12), unit: "Box", comment: "new" },
      },
      { ref: b, qty: 2, client: null, comment: "new" },
    ])
  })

  it("два введення поспіль у різних клітинках одного кадру обидва лишаються", async () => {
    const o = await open()
    o.add("1")
    o.add("2")
    act(() => {
      fireEvent.change(o.at(0, "qty"), { target: { value: "5" } })
      fireEvent.change(o.at(0, "comment"), { target: { value: "five" } })
      fireEvent.change(o.at(1, "qty"), { target: { value: "6" } })
    })
    expect(o.shown("qty")).toEqual(["5", "6"])
    expect(o.shown("comment")).toEqual(["five", "new"])
  })

  it("правка шапки, сусіда, перестановка й видалення іншого рядка введеного й самого поля не чіпають", async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    const [a, b, c] = o.keys()
    const field = o.at(1, "comment")
    act(() => field.focus())
    o.enter(1, "comment", "mine")
    type(o, "title", "header")
    o.enter(0, "comment", "neighbour")
    await o.lineAct("lineUp", 2)
    expect(o.keys()).toEqual([a, c, b])
    // Той самий елемент: набране в полі, але ще не віддане, живе в ньому.
    expect(o.at(2, "comment")).toBe(field)
    await o.lineAct("removeLine", 0)
    expect(o.keys()).toEqual([c, b])
    expect(o.shown("comment")).toEqual(["new", "mine"])
    expect(o.at(1, "comment")).toBe(field)
  })

  it("дії рядка: порядок іде на сервер; з краю рядок не зрушити", async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    expect(
      o.rows().map((row) => row.querySelector("button[aria-haspopup=menu]")!)
    ).toMatchObject(
      [1, 2, 3].map((n) => ({ ariaLabel: `${en["lines.actions"]} ${n}` }))
    )
    /** Пункти, яких меню рядка не дає натиснути. */
    const closed = async (row: number) => {
      act(() => focusMenu(o, row).click())
      await waitFor(() => expect(menuItem("removeLine")).not.toBeNull())
      const names = ["lineUp", "lineDown", "removeLine"].filter(
        (name) => menuItem(name)!.getAttribute("aria-disabled") === "true"
      )
      for (const name of names) act(() => void fireEvent.click(menuItem(name)!))
      act(
        () => void fireEvent.keyDown(menuItem("removeLine")!, { key: "Escape" })
      )
      await waitFor(() => expect(menuItem("removeLine")).toBeNull())
      return names
    }
    expect(await closed(0)).toEqual(["lineUp"])
    expect(await closed(1)).toEqual([])
    expect(await closed(2)).toEqual(["lineDown"])
    expect(o.shown("qty")).toEqual(["1", "2", "3"])
    await o.lineAct("lineDown", 0)
    await o.lineAct("lineDown", 1)
    expect(o.shown("qty")).toEqual(["2", "3", "1"])
    await o.lineAct("removeLine", 1)
    await save(o)
    expect(o.server.lines()).toMatchObject([{ qty: 2 }, { qty: 1 }])
  })

  it("порожній рядок іде на сервер, а не зникає", async () => {
    const o = await open()
    o.press("addLine")
    const [line] = o.keys()
    await save(o)
    expect(o.server.sent()).toEqual([[{ id: line, comment: "new" }]])
  })

  it("реквізит поза вставкою — показ без редактора, його типове на дріт не йде", async () => {
    const o = await open()
    o.add("1")
    expect(o.at(0, "total").tagName).toBe("SPAN")
    await save(o)
    expect(o.server.sent()[0]![0]).not.toHaveProperty("total")
  })

  it("імена й id контролів різні в кожному рядку; клітинку названо колонкою й номером", async () => {
    const o = await open()
    o.add("1")
    o.add("2")
    const controls = [
      ...o.c.querySelectorAll<HTMLInputElement>(
        '[data-section="lines"] :is(input, button[role="combobox"])'
      ),
    ]
    for (const of of ["id", "name"] as const) {
      const given = controls.map((one) => one[of]).filter((one) => one !== "")
      expect(given.length).toBeGreaterThan(8)
      expect(new Set(given).size).toBe(given.length)
    }
    const names = o
      .at(1, "qty")
      .getAttribute("aria-labelledby")!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent)
    expect(names).toEqual(["qty", "2"])
  })

  it("обов'язкова колонка: знак у заголовку, слова — в описі клітинки", async () => {
    const o = await open({
      entry: {
        attributes: [...task.attributes, reference("client", CLIENT_ID)],
        tabularSections: [
          catalogEntrySection({
            attributes: ATTRIBUTES.map((a) =>
              a.name === "qty"
                ? { ...a, required: true }
                : a.name === "price"
                  ? { ...a, requiredOnPost: true as const }
                  : a
            ),
          }),
        ],
      },
    })
    o.add("1")
    const said = (name: string) => {
      const field = o.at(0, name)
      const id = field.getAttribute("aria-describedby")
      return [
        field.getAttribute("aria-required"),
        id === null ? null : document.getElementById(id)?.textContent,
      ]
    }
    expect(said("qty")).toEqual(["true", "required"])
    expect(said("price")).toEqual([null, "required to post the document"])
    expect(said("due")).toEqual([null, "YYYY-MM-DD"])
    const marked = o.c.querySelectorAll(
      '[data-section="lines"] thead [data-required]'
    )
    expect(marked).toHaveLength(2)
  })

  it("відмова кодека — під своєю клітинкою, зв'язана з полем; зберегти не можна", async () => {
    const o = await open()
    o.add("1")
    o.add("2x")
    const field = o.at(1, "qty")
    expect(field.value).toBe("2x")
    expect(field.getAttribute("aria-invalid")).toBe("true")
    const said = document.getElementById(
      field.getAttribute("aria-describedby")!
    )!
    expect(said.textContent).toBe(en["outcome.invalid"])
    expect(field.closest("td")!.contains(said)).toBe(true)
    expect(o.c.querySelectorAll("[data-field-error]")).toHaveLength(1)
    expect(o.enabled("action.save")).toBe(false)
    o.enter(1, "qty", "2")
    expect(o.enabled("action.save")).toBe(true)
  })

  it("введення, якого форма вже не бере, не зникає мовчки", async () => {
    const o = await open()
    o.add("1")
    o.wire.hold = true
    act(() => {
      fireEvent.click(o.button("action.save")!)
      fireEvent.change(o.at(0, "qty"), { target: { value: "9" } })
    })
    expect(o.text('[data-hint="input-lost"]')).toBe(en["state.inputLost"])
  })
})

describe("таблиця рядків — збереження", () => {
  it("доки зберігається: показ без редакторів і дій, причину сказано; далі рядки, які лишив сервер, знову правляться", async () => {
    const o = await open()
    o.server.hook((lines) => lines.map((line) => ({ ...line, qty: 40 })))
    o.add("4")
    await o.pick(o.at(0, "client"), "Alpha")
    o.wire.hold = true
    click(o, "action.save")
    expect(o.editors()).toBe(0)
    expect(o.text("[data-blocked]")).toBe(en["lines.saving"])
    expect(o.shown("qty")).toEqual(["4"])
    expect(o.shown("client")).toEqual(["Alpha"])
    // Місце значення те саме: висоту рядка дає воно.
    expect(o.at(0, "qty").closest(".simetra-card__value")).not.toBeNull()
    act(() => o.wire.release())
    await flush()
    expect(o.shown("qty")).toEqual(["40"])
    expect(o.editors()).toBeGreaterThan(0)
    expect(o.c.querySelector("[data-blocked]")).toBeNull()
  })

  it.each(["loseRequest", "loseAnswer"] as const)(
    "%s і повтор: один документ, кожен рядок раз, хибної різниці немає",
    async (lose) => {
      const o = await open()
      o.add("1")
      o.add("2")
      const keys = o.keys()
      o.server[lose]()
      await save(o)
      if (o.stage() === "new") {
        expect(o.shown("qty")).toEqual(["1", "2"])
        await save(o)
      }
      expect(o.server.rows()).toHaveLength(1)
      expect(o.server.lines().map((line) => line.ref)).toEqual(keys)
      expect(o.c.querySelector("[data-save-error]")).toBeNull()
      expect(o.openCard).toHaveBeenCalledTimes(1)
    }
  )

  it("відмова ТЧ — раз, над її таблицею й не під клітинкою; смуга лише веде до неї", async () => {
    const o = await open()
    o.add("1")
    o.server.refuse({
      code: "command.invalid",
      path: "lines.0.qty",
      pathKind: "attribute",
      fate: "not_applied",
    })
    await save(o)
    const text = en["outcome.invalid"]
    // Номер — з порядку рядків, які бачив сервер.
    expect(o.text("[data-section-error]")).toBe(
      `lines, ${en["lines.line"]} 1, qty: ${text}`
    )
    expect(o.c.textContent!.split(text)).toHaveLength(2)
    expect(
      o.c.querySelector('[data-section="lines"]')!.textContent
    ).not.toContain(text)
    expect(o.text('[data-hint="refused-lines"]')).toBe(
      `${en["lines.refused"]} lines`
    )
    expect(o.shown("qty")).toEqual(["1"])
    // Рядки знову вводяться, і виправлене знімає відмову.
    o.enter(0, "qty", "3")
    expect(o.c.querySelector("[data-section-error]")).toBeNull()
    expect(o.c.querySelector('[data-hint="refused-lines"]')).toBeNull()
  })

  it("новий корінь скоупу: рядків не вводять, причину сказано", async () => {
    const o = await open({
      object: "Catalog.Organization",
      scope: {},
      root: {
        tabularSections: [catalogEntrySection({ attributes: ATTRIBUTES })],
      },
    })
    expect(o.editors()).toBe(0)
    expect(o.text("[data-blocked]")).toBe(en["lines.root"])
  })
})

describe("введене не губиться мовчки", () => {
  it("«Скасувати» на новому документі питає й береже шапку та рядки", async () => {
    const o = await open()
    o.add("5")
    click(o, "action.cancel")
    expect(o.shown("qty")).toEqual(["5"])
    answer(en["exit.stay"])
    expect(o.shown("qty")).toEqual(["5"])
    click(o, "action.cancel")
    confirmDiscard()
    expect(o.rows()).toEqual([])
  })

  it("набране в посиланні рядка без вибору лишається з відмовою, і запис не йде", async () => {
    const o = await open()
    o.add("5")
    const field = o.at(0, "client")
    act(() => field.focus())
    act(
      () =>
        void fireEvent.input(field, {
          target: { value: "Alp" },
          inputType: "insertText",
        })
    )
    // Перехід далі не блокується.
    act(() => o.at(0, "qty").focus())
    await flush()
    expect(field.value).toBe("Alp")
    expect(o.rows()[0]!.textContent).toContain(en["ref.notChosen"])
    expect(o.enabled("action.save")).toBe(false)
    click(o, "action.save")
    await flush()
    expect(o.server.runs()).toHaveLength(0)
    act(() => field.focus())
    await act(async () => void fireEvent.keyDown(field, { key: "ArrowDown" }))
    // Пауза набору: перелік шукає за тим самим текстом.
    await act(async () => void (await new Promise((r) => setTimeout(r, 300))))
    await flush()
    await choose("Alpha")
    expect(o.rows()[0]!.textContent).not.toContain(en["ref.notChosen"])
    expect(o.enabled("action.save")).toBe(true)
  })
})

/** Таблиця, у якій підсумок мають названі колонки. */
const withTotals = (...names: string[]) => ({
  tabularSections: [
    catalogEntrySection({
      attributes: ATTRIBUTES.map((one) =>
        names.includes(one.name) ? { ...one, total: true } : one
      ),
    }),
  ],
})
const strips = (o: Opened) => [
  ...o.c.querySelectorAll<HTMLElement>(".simetra-card__totals"),
]
const strip = (o: Opened) =>
  strips(o).map((one) => [...one.children].map((part) => part.textContent))

describe("таблиця рядків — підсумки", () => {
  it("рядок додали, змінили, видалили: число відповідає показаним рядкам", async () => {
    const o = await open({ entry: withTotals("qty") })
    // Рядків ще немає — і смуги немає.
    expect(o.c.querySelector('[data-hint="no-lines"]')).not.toBeNull()
    expect(strip(o)).toEqual([])
    o.add("1200")
    o.add("30")
    o.press("addLine")
    expect(strip(o)).toEqual([["Lines 3", "Total 1,230"]])
    // Рядок, що вже має число: з типовим значенням чи від коду застосунку.
    await fill([{ qty: 70 }])
    expect(strip(o)).toEqual([["Lines 4", "Total 1,300"]])
    o.enter(1, "qty", "5")
    expect(strip(o)).toEqual([["Lines 4", "Total 1,275"]])
    await o.lineAct("removeLine", 0)
    expect(strip(o)).toEqual([["Lines 3", "Total 75"]])
    const [one] = strips(o)
    // Текст після таблиці: поза прокруткою й не оголошується на кожну цифру.
    expect(one!.closest('[role="region"], [aria-live]')).toBeNull()
    expect(
      o.c.querySelector("table")!.compareDocumentPosition(one!) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("клітинка з відмовою: замість суми «—» із причиною словами, сусідня колонка рахується", async () => {
    const o = await open({ entry: withTotals("qty", "price") })
    o.add("1")
    o.add("2")
    o.enter(0, "price", "10.50")
    o.enter(1, "price", "1x")
    // Колонок кілька: кожну названо, «Разом» їх не розрізнило б.
    expect(strip(o)).toEqual([
      ["Lines 2", "qty 3", `price — ${en["totals.refused"]}`],
    ])
    // Знак диктор пропускає, причину читає.
    const [dash, hint] = strips(o)[0]!.lastElementChild!.children
    expect(dash!.getAttribute("aria-hidden")).toBe("true")
    expect(hint!.closest("[aria-hidden]")).toBeNull()
    o.enter(1, "price", "1")
    expect(strip(o)).toEqual([["Lines 2", "qty 3", "price 11.50"]])
  })

  it("жодна показана колонка не має підсумку: смуги немає", async () => {
    const o = await open()
    o.add("1")
    expect(o.rows()).toHaveLength(1)
    expect(strip(o)).toEqual([])
  })

  it("набір у клітинці міняє підсумок і малює лише свій рядок", async () => {
    const o = await open({ entry: withTotals("qty") })
    for (const qty of ["1", "2", "3"]) o.add(qty)
    drawn.length = 0
    o.enter(1, "qty", "20")
    expect(strip(o)).toEqual([["Lines 3", "Total 24"]])
    expect(new Set(drawn.map((name) => name.split(".")[1]))).toEqual(
      new Set([o.keys()[1]])
    )
  })
})

describe("таблиця рядків — вигляд", () => {
  it("типово — смуги й лінії; перемикачі не чіпають ні рядків, ні недописаного", async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    o.enter(1, "due", "2026-1")
    const table = o.c.querySelector<HTMLElement>('table[data-section="lines"]')!
    const seen = () =>
      ["stripes", "lines", "pinned"].filter((name) =>
        table.hasAttribute(`data-${name}`)
      )
    expect(seen()).toEqual(["stripes", "lines"])
    const nodes = () => [...table.querySelectorAll("tbody, tbody *")]
    const before = nodes()
    const field = o.at(1, "due")
    act(() => field.focus())
    drawn.length = 0
    const off = { stripes: false, lines: false, pinned: false }
    for (const [look, shown] of [
      [off, []],
      [{ ...off, stripes: true }, ["stripes"]],
      [{ ...off, lines: true }, ["lines"]],
      [{ ...off, pinned: true }, ["pinned"]],
      [{ ...off, dense: true }, []],
    ] as const) {
      act(() => chosenLook.set(look))
      expect(seen()).toEqual(shown)
      const now = nodes()
      expect(now).toHaveLength(before.length)
      expect(now.every((node, at) => node === before[at])).toBe(true)
      expect(readIn(field)).toBe("2026-1")
      expect(document.activeElement).toBe(field)
    }
    expect(drawn).toEqual([])
  })

  it("закріплене — перша колонка за вибором людини разом із номером", async () => {
    const section = withIds(catalogEntrySection({ attributes: ATTRIBUTES }))
    const columns = ["due", "qty"].map((name) => `${section.id}#${name}`)
    const o = await open({
      entry: { tabularSections: [section] },
      targets: [CLIENTS, await personalDocuments()],
      seed: (fake) => {
        clients(fake)
        seedChoice(
          fake,
          cardBody({
            [section.id]: { columns, look: { pinned: true, lines: false } },
          })
        )
      },
    })
    o.add("1")
    const table = o.c.querySelector<HTMLElement>('table[data-section="lines"]')!
    expect(table.hasAttribute("data-pinned")).toBe(true)
    expect(table.hasAttribute("data-lines")).toBe(false)
    expect(table.hasAttribute("data-stripes")).toBe(true)
    const box = table.parentElement!
    expect(box.style.getPropertyValue("--spacing-table-pinned")).toContain(
      "--spacing-column-date"
    )
    expect(box.style.getPropertyValue("--spacing-table-number")).toBe(
      "var(--spacing-column-line)"
    )
    expect(box.hasAttribute("data-moved")).toBe(false)
    box.scrollLeft = 30
    fireEvent.scroll(box)
    expect(box.hasAttribute("data-moved")).toBe(true)
  })
})

describe("таблиця рядків — документ на сервері інший, ніж введено", () => {
  /** Відповідь про запис загублено, і рядок змінено, доки документ читався. */
  const conflicted = async (
    options?: Parameters<typeof open>[0],
    theirs: (
      lines: readonly Record<string, unknown>[]
    ) => readonly Record<string, unknown>[] = (lines) => lines
  ) => {
    const o = await open(options)
    o.add("1")
    o.add("2")
    o.server.loseAnswer()
    o.fake.hold = isCard
    await save(o)
    const { id } = o.server.runs()[0]!
    o.fake.setLines(TASK, id!, "lines", theirs(o.server.lines()))
    o.enter(0, "qty", "5")
    o.enter(1, "comment", "mine")
    o.fake.hold = undefined
    while (o.fake.pending.length > 0) {
      act(() => o.fake.deliverAll())
      await flush()
    }
    expect(
      o.c.querySelector<HTMLElement>('[data-region="card"]')!.dataset.draft
    ).toBe("conflict")
    return o
  }

  it("різниця — словом біля рядка в обох таблицях, реквізит без колонки названо, ціну сказано до вибору", async () => {
    // `batch` пише запис, а колонки в таблиці він не має.
    const batch = plain("batch", {
      ...{ type: "Integer", service: true, defaultValue: 1 },
    })
    const added = { ref: key(77), qty: 9, comment: "theirs", batch: 1 }
    const o = await conflicted(
      {
        entry: {
          tabularSections: [
            catalogEntrySection({ attributes: [...ATTRIBUTES, batch] }),
          ],
        },
      },
      ([first]) => [{ ...first, batch: 2 }, added]
    )
    const marks = (rows: string) =>
      [...o.c.querySelectorAll(`${rows} th[scope="row"]`)].map(
        (th) => th.textContent
      )
    expect(marks("tr[data-line-key]")).toEqual([
      `1 ${en["lines.changed"]}`,
      `2 ${en["lines.onlyMine"]}`,
    ])
    expect(marks("tr[data-server-line]")).toEqual([
      `1 ${en["lines.changed"]}`,
      `2 ${en["lines.onlyServer"]}`,
    ])
    expect(
      o.c.querySelectorAll("tr[data-server-line] td[data-differs]")
    ).toHaveLength(1)
    expect(o.text('[data-hidden-difference="batch"]')).toBe(
      `${en["lines.line"]} 1, batch. ${en["lines.sideMine"]}: 1; ${en["lines.sideServer"]}: 2`
    )
    expect(o.text('[data-hint="mine-price"]')).toBe(
      `${en["lines.mineDrops"]} 1`
    )

    click(o, "lines.keepMine")
    expect(o.button("lines.keepMine")!.getAttribute("aria-pressed")).toBe(
      "true"
    )
    click(o, "action.transfer")
    await flush()
    expect(o.shown("qty")).toEqual(["5", "2"])
    expect(o.c.querySelector("tr[data-server-line]")).toBeNull()
  })

  it("обидві таблиці мають ті самі колонки за вибором людини; різницю в схованій названо", async () => {
    const section = withIds(
      catalogEntrySection({
        // Старий вибір ховає й обов'язкову: її показують обидві.
        attributes: ATTRIBUTES.map((one) =>
          one.name === "price" ? { ...one, requiredOnPost: true } : one
        ),
      })
    )
    const columns = ["comment", "qty"].map((name) => `${section.id}#${name}`)
    const o = await conflicted(
      {
        entry: { tabularSections: [section] },
        targets: [CLIENTS, await personalDocuments()],
        seed: (fake) => {
          clients(fake)
          seedChoice(
            fake,
            cardBody({
              [section.id]: { columns, widths: { [columns[1]!]: 90 } },
            })
          )
        },
      },
      ([first]) => [{ ...first, due: "2026-12-25" }]
    )
    const tables = [
      ...o.c.querySelectorAll<HTMLElement>('table[data-section="lines"]'),
    ].map((table) => ({
      columns: [...table.querySelectorAll<HTMLElement>("th[data-column]")].map(
        (head) => head.dataset.column
      ),
      width: table
        .querySelector("colgroup")!
        .style.getPropertyValue("--column-width-qty"),
    }))
    expect(tables).toEqual([
      { columns: ["comment", "qty", "price"], width: "90px" },
      { columns: ["comment", "qty", "price"], width: "90px" },
    ])
    expect(o.c.querySelector('[data-hidden-difference="due"]')).not.toBeNull()
  })

  it("підсумок має лише таблиця введених рядків", async () => {
    const o = await conflicted({ entry: withTotals("qty") })
    expect(o.c.querySelectorAll("tr[data-server-line]")).toHaveLength(2)
    expect(strip(o)).toEqual([["Lines 2", "Total 7"]])
    expect(
      strips(o)[0]!
        .closest(".simetra-card__section")!
        .querySelector("tr[data-line-key]")
    ).not.toBeNull()
  })

  it("введені рядки лишаються в таблиці, а не заміняються серверними", async () => {
    const o = await conflicted()
    expect(o.shown("qty")).toEqual(["5", "2"])
    expect(o.shown("comment")).toEqual(["new", "mine"])
  })

  it("ціну вибору з назвою ТЧ сказано при діях до натискання", async () => {
    const o = await conflicted()
    expect(
      o.text('[data-region="card-actions"] [data-hint="transfer-blocked"]')
    ).toBe(`${en["lines.transferBlocked"]}.`)
  })

  it("«Перенести» недоступне: натиск рядків не чіпає і нічого не шле", async () => {
    const o = await conflicted()
    const sent = o.server.runs().length
    expect(o.enabled("action.transfer")).toBe(false)
    expect(o.button("action.transfer")).toBeDefined()
    click(o, "action.transfer")
    await flush()
    expect(o.shown("qty")).toEqual(["5", "2"])
    expect(o.server.runs()).toHaveLength(sent)
  })
})

describe("таблиця рядків — показ прихованого", () => {
  it("рантайм закрито: рядків немає в тому самому кадрі", async () => {
    const o = await open()
    o.add("1")
    o.enter(0, "comment", "secret")
    act(() => o.holder.replace(undefined, "signed-out"))
    expect(o.rows()).toEqual([])
    expect(o.c.innerHTML).not.toContain("secret")
  })

  it("знайдений рядок сховано: введених рядків на екрані немає", async () => {
    const o = await open({
      entry: {
        rights: CREATE_RIGHTS,
        tabularSections: [catalogEntrySection({ attributes: ATTRIBUTES })],
      },
      seed: (fake) => {
        fake.rightsSnapshot = snapshotOf([
          readRow(S),
          readRow(S, { action: "create" }),
        ])
      },
    })
    o.add("1")
    o.enter(0, "comment", "secret")
    await save(o)
    expect(o.stage()).toBeUndefined()
    expect(o.shown("comment")).toEqual(["secret"])
    await act(() => o.events.rightsNarrowed({ hold: true }))
    await flush()
    expect(o.rows()).toEqual([])
    expect(o.c.innerHTML).not.toContain("secret")
  })

  it("запис створено, а читати його не можна: ні введених рядків, ні порожньої таблиці", async () => {
    const o = await open({
      rights: snapshotOf([readRow(S, { action: "create" })]),
    })
    o.add("1")
    o.enter(0, "comment", "secret")
    await save(o)
    expect(o.server.lines()).toHaveLength(1)
    expect(o.stage()).toBe("final")
    expect(o.c.innerHTML).not.toContain("secret")
    expect(o.c.querySelector("[data-section]")).toBeNull()
  })

  it("підпис цілі в клітинці той самий, що в полі шапки: назва, нова назва, вилучений рядок", async () => {
    const o = await open()
    o.add("1")
    await o.pick(o.at(0, "client"), "Alpha")
    await o.pick(o.input("client")!, "Alpha")
    await flush()
    const both = () => [readIn(o.input("client")!), o.shown("client")[0]]
    expect(both()).toEqual(["Alpha", "Alpha"])
    await act(() =>
      o.events.foreignChange(CLIENT, key(11), { title: "Renamed" })
    )
    expect(both()).toEqual(["Renamed", "Renamed"])
    await act(() => o.events.rowRemoved(CLIENT, key(11)))
    expect(both()).toEqual([NO_ACCESS, NO_ACCESS])
  })

  it("цілі, якої немає чи не видно, — «немає доступу», як у полі", async () => {
    const o = await open()
    await fill([{ client: key(99) }])
    expect(o.shown("client")).toEqual([NO_ACCESS])
    expect(targetReads(o)).toBe(1)
  })

  it("доступ до об'єкта-цілі забрали: у клітинці й полі «немає доступу», назв у документі немає", async () => {
    const o = await open()
    o.add("1")
    await o.pick(o.at(0, "client"), "Alpha")
    await o.pick(o.input("client")!, "Beta")
    await flush()
    await act(() => o.events.accessLost())
    await flush()
    expect(o.shown("client")).toEqual([NO_ACCESS])
    expect(readIn(o.input("client")!)).toBe(NO_ACCESS)
    expect(document.body.innerHTML).not.toContain("Alpha")
  })

  /** Поле шапки й клітинка з однією ціллю. */
  const same = async (
    target: string,
    options: Parameters<typeof open>[0] = {}
  ) => {
    const o = await open(options)
    await fill([{ client: target }])
    act(() =>
      expect(
        form!.getState().change([{ field: "client", value: target }])
      ).toEqual(["ok"])
    )
    await flush()
    return {
      o,
      /** Системне перечитування цілей. */
      reread: async () => {
        await act(async () => {
          await o.events.channelLost(CLIENT)
          await o.events.channelRejoined(CLIENT)
        })
        await flush()
      },
      both: () => [readIn(o.input("client")!), o.shown("client")[0]],
    }
  }

  it("доступ до об'єкта-цілі повернули: у клітинці й полі та сама назва", async () => {
    const { o, both } = await same(key(11))
    expect(both()).toEqual(["Alpha", "Alpha"])
    let back: () => Promise<void> = async () => {}
    await act(async () => void (back = await o.events.accessLost()))
    await flush()
    expect(both()).toEqual([NO_ACCESS, NO_ACCESS])
    await act(() => back())
    await flush()
    expect(both()).toEqual(["Alpha", "Alpha"])
  })

  it("доступ до цілей одного скоупу забрали й повернули: у клітинці й полі та сама назва", async () => {
    // Скоупи людини ті самі: забирають лише право читати цілі в одному з них.
    const rights = (scopes: string[]) =>
      snapshotOf(
        scopes.map((scope) => readRow(scope, { object: CLIENTS.kindLabel }))
      )
    const { o, both } = await same(key(11), {
      seed: (fake) => {
        clients(fake)
        fake.rightsSnapshot = rights([S, T])
      },
    })
    expect(both()).toEqual(["Alpha", "Alpha"])
    o.fake.rightsSnapshot = rights([T])
    await act(() => o.events.rightsNarrowed())
    await flush()
    expect(both()).toEqual([NO_ACCESS, NO_ACCESS])
    o.fake.rightsSnapshot = rights([S, T])
    await act(() => o.events.rightsNarrowed())
    await flush()
    expect(both()).toEqual(["Alpha", "Alpha"])
  })

  it("рядок цілі з'явився після першого читання: у клітинці й полі та сама назва", async () => {
    const { o, both, reread } = await same(key(14))
    expect(both()).toEqual([NO_ACCESS, NO_ACCESS])
    o.fake.insert(CLIENT, { ref: key(14), org: S, title: "Late" })
    await reread()
    expect(both()).toEqual(["Late", "Late"])
  })

  it("доступ до одного рядка забрали й повернули: у клітинці й полі та сама назва", async () => {
    const { o, both, reread } = await same(key(11))
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      // Сервер рядка більше не віддає, сигналу про нього немає.
      o.fake.remove(CLIENT, key(11))
      await reread()
      expect(both()).toEqual([NO_ACCESS, NO_ACCESS])
      o.fake.insert(CLIENT, { ref: key(11), org: S, title: "Alpha" })
      // Наступна хвиля йде не раніше ніж за `REJOIN_JITTER_MS`.
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      await reread()
      expect(both()).toEqual(["Alpha", "Alpha"])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("таблиця рядків — посилання", () => {
  it("щойно вибрана ціль має назву одразу, хоч сервер ще мовчить", async () => {
    const o = await open()
    o.add("1")
    act(() => o.at(0, "client").focus())
    await act(
      async () =>
        void fireEvent.keyDown(o.at(0, "client"), { key: "ArrowDown" })
    )
    await flush()
    // Скоуп рядка звужує перелік: чужого запису в ньому немає.
    expect(
      [...document.querySelectorAll('[role="option"]')].map(
        (x) => x.textContent
      )
    ).toEqual([...NAMES, en["ref.pickFromList"]])
    o.fake.hold = () => true
    act(
      () =>
        void fireEvent.click(document.querySelectorAll('[role="option"]')[1]!)
    )
    expect(o.shown("client")).toEqual(["Beta"])
  })

  it("300 рядків із 300 різними цілями й відкритий перелік: форма жива, введене на місці", async () => {
    const MANY = 300
    const o = await open({
      seed: (fake) => {
        clients(fake)
        for (let n = 0; n < MANY; n++)
          fake.insert(CLIENT, { ref: key(1000 + n), org: S, title: `C${n}` })
      },
    })
    type(o, "title", "mine")
    await fill(
      Array.from({ length: MANY }, (_, n) => ({
        qty: n,
        client: key(1000 + n),
      }))
    )
    expect(o.shown("client")).toEqual(
      Array.from({ length: MANY }, (_, n) => `C${n}`)
    )
    // Двома частинами: ключів більше, ніж бере одна (`keysPerRequest`).
    expect(targetReads(o)).toBe(2)
    await o.pick(o.at(0, "client"), "Alpha")
    await flush()
    expect(o.input("title")!.value).toBe("mine")
    expect(o.shown("client").slice(0, 2)).toEqual(["Alpha", "C1"])
    expect(o.shown("qty")[MANY - 1]).toBe(String(MANY - 1))
  }, 60_000)
})

describe("таблиця рядків — швидкодія", () => {
  it("посилання рядка звужує шапка чи сам рядок; малює рядки лише потрібне їм поле шапки", async () => {
    const CONTRACT = "Catalog.Contract"
    const CONTRACT_ID = "00000000-0000-4000-8000-000000000302"
    const title = catalogEntryAttribute({ name: "title", column: "title" })
    // Права й скоуп — щоб чужа зміна рядка дійшла до клієнта.
    const contracts = target(CONTRACT_ID, "Catalog", "Contract", title, {
      ...{ rights: catalogRights(), scopeKindId, scopeKindName, scopeColumn },
    })
    contracts.attributes.push(reference("client", CLIENT_ID))
    const byClient = { attribute: "client", from: "client" }
    const o = await open({
      targets: [CLIENTS, contracts],
      seed: (fake) => {
        clients(fake)
        NAMES.forEach((name, i) =>
          fake.insert(CONTRACT, {
            ...{ ref: key(21 + i), org: S, title: `${name} 1` },
            client: key(11 + i),
          })
        )
      },
      entry: {
        attributes: [...task.attributes, reference("client", CLIENT_ID)],
        tabularSections: [
          catalogEntrySection({
            attributes: [
              ...ATTRIBUTES,
              reference("contract", CONTRACT_ID, {
                choice: [{ ...byClient, header: true }],
              }),
              reference("own", CONTRACT_ID, { choice: [byClient] }),
            ],
          }),
        ],
      },
    })
    o.add("1")
    o.add("2")
    await o.pick(o.at(0, "client"), "Alpha")
    drawn.length = 0
    type(o, "title", "header")
    expect(drawn).toEqual([])

    await o.pick(o.input("client")!, "Beta")
    expect(new Set(drawn.map((name) => name.split(".")[1]))).toEqual(
      new Set(o.keys())
    )
    const press = (name: string, code: string) => {
      act(() => o.at(0, name).focus())
      return act(
        async () => void fireEvent.keyDown(o.at(0, name), { key: code })
      )
    }
    const PICK = en["ref.pickFromList"]
    const names = () => offered().map((one) => one.textContent)
    await press("own", "ArrowDown")
    await flush()
    expect(names()).toEqual(["Alpha 1", PICK])
    await press("own", "Escape")
    await press("contract", "ArrowDown")
    await flush()
    expect(names()).toEqual(["Beta 1", PICK])
    // Договір віддали іншому клієнтові: вигляд рядок тримає, поле — ні.
    await act(() =>
      o.events.foreignChange(CONTRACT, key(22), { client: key(11) })
    )
    await flush()
    expect(names()).toEqual([PICK])
  })

  it("набір в одній клітинці серед 200 рядків малює один рядок", async () => {
    const o = await open()
    await fill(
      Array.from({ length: 200 }, (_, n) => ({
        qty: n,
        client: key(11 + (n % 2)),
      }))
    )
    const line = o.keys()[7]!
    drawn.length = 0
    o.enter(7, "qty", "70")
    expect(o.shown("qty")[7]).toBe("70")
    expect(drawn.length).toBeGreaterThan(0)
    expect(new Set(drawn.map((name) => name.split(".")[1]))).toEqual(
      new Set([line])
    )
    drawn.length = 0
    type(o, "title", "header")
    expect(drawn).toEqual([])
  }, 60_000)
})

/** Де стоїть фокус: `<рядок>.<колонка чи дія>` або назва місця поза рядком. */
const focused = () => {
  const at = document.activeElement as HTMLElement
  if (at === document.body) return "body"
  if (at.getAttribute("role") === "region") return "table"
  if (at.dataset.region === "card") return "card"
  if (at.getAttribute("role") === "separator")
    return `width.${at.closest<HTMLElement>("[data-column]")!.dataset.column}`
  const row = at.closest("tr")
  if (at.dataset.lineToggle !== undefined)
    return `${[...row!.parentElement!.children].indexOf(row!)}.summary`
  const name =
    at.dataset.field ?? at.dataset.do ?? at.dataset.action ?? at.textContent
  return row === null
    ? name
    : `${[...row.parentElement!.children].indexOf(row)}.${name}`
}
const focus = (element: HTMLElement, where: string) => {
  act(() => element.focus())
  expect(focused()).toBe(where)
}
const active = () => document.activeElement as HTMLElement
/** Кнопка «…» рядка, з фокусом, як після натиску. */
const focusMenu = (o: { rows(): HTMLElement[] }, row: number) => {
  const line = o.rows()[row]!
  const button = line.querySelector<HTMLElement>('[data-action="more"]')!
  button.focus()
  return button
}
/** Зупинки Tab у порядку DOM: jsdom фокуса клавішею не рухає. */
const stops = (root: ParentNode = document) =>
  [
    ...root.querySelectorAll<HTMLElement>(
      "input, textarea, button, [tabindex]"
    ),
  ].filter((one) => one.tabIndex >= 0 && one.closest("[aria-hidden]") === null)
/** Tab, доки фокус не стане на `where`. */
const tabTo = (where: string) => {
  const all = stops()
  const from = all.indexOf(active())
  for (const one of [...all.slice(from + 1), ...all.slice(0, from + 1)]) {
    act(() => one.focus())
    if (focused() === where) return
  }
  throw new Error(`Tab не доходить до ${where}`)
}
/** Enter там, де фокус; кнопку він натискає, як у браузері. */
const pressEnter = (init: KeyboardEventInit = {}) =>
  act(async () => {
    const at = active()
    const free = fireEvent.keyDown(at, { key: "Enter", ...init })
    if (free && at.tagName === "BUTTON") fireEvent.click(at, { detail: 0 })
  })
const said = (o: Opened) => o.c.querySelector("[data-said]")

describe("таблиця рядків — клавіатура", () => {
  it("текст із переносом у клітинці: Enter лишається йому, перенос доходить до сервера", async () => {
    const o = await open()
    type(o, "title", "first")
    await fill([{ qty: 1, comment: "one\r\ntwo" }])
    const field = o.at(0, "comment")
    expect(field.tagName).toBe("TEXTAREA")
    act(() => field.focus())
    await pressEnter()
    expect(o.rows()).toHaveLength(1)
    expect(document.activeElement).toBe(field)
    o.enter(0, "comment", "one!\ntwo")
    await save(o)
    expect(o.server.lines()).toMatchObject([{ comment: "one!\r\ntwo" }])
  })

  it("весь шлях без миші: шапка, три рядки, перестановка, видалення, збереження", async () => {
    const o = await open()
    const write = (value: string) =>
      act(() => void fireEvent.change(active(), { target: { value } }))
    tabTo("title")
    write("first")
    tabTo("addLine")
    await pressEnter()
    expect(focused()).toBe("0.qty")
    write("1")
    await pressEnter()
    expect(focused()).toBe("1.qty")
    write("2")
    tabTo("1.price")
    write("2.50")
    await pressEnter()
    expect(focused()).toBe("2.qty")
    write("3")
    tabTo("0.more")
    await pressEnter()
    await runItem("lineDown")
    expect(focused()).toBe("1.more")
    expect(o.shown("qty")).toEqual(["2", "1", "3"])
    tabTo("2.more")
    await pressEnter()
    await runItem("removeLine")
    expect(focused()).toBe("1.more")
    tabTo(en["action.save"])
    await pressEnter()
    await flush()
    expect(o.server.rows()).toMatchObject([{ values: { title: "first" } }])
    expect(o.server.lines()).toMatchObject([
      { qty: 2, price: "2.50" },
      { qty: 1 },
    ])
  })

  it("Tab: клітинки рядка, його дії, наступний рядок, «Додати»; сама рамка — зупинка, лише доки контролів у ній немає", async () => {
    const o = await open()
    const section = o.c.querySelector(".simetra-card__section")!
    const order = () =>
      stops(section).map((one) => {
        act(() => one.focus())
        return focused()
      })
    expect(order()).toEqual(["table", "width.client", "addLine"])
    o.add("1")
    o.add("2")
    const parts = [
      // Кнопку підсумка на широкій картці ховають стилі, яких jsdom не має.
      "summary",
      ...["qty", "client", "due", "price", "unit", "comment"],
      "more",
    ]
    expect(order()).toEqual([
      // Ручка ширини: id серед колонок фікстури має лише посилання.
      "width.client",
      ...parts.map((part) => `0.${part}`),
      ...parts.map((part) => `1.${part}`),
      "addLine",
    ])
    o.wire.hold = true
    click(o, "action.save")
    expect(order()).toEqual(["table", "width.client", "0.summary", "1.summary"])
  })

  const EXTRA = [
    plain("done", { type: "Boolean" }),
    plain("note", { type: "Text" }),
  ]
  const wide = () =>
    open({
      entry: {
        tabularSections: [
          catalogEntrySection({ attributes: [...ATTRIBUTES, ...EXTRA] }),
        ],
      },
    })

  it.each<[string, string, KeyboardEventInit]>([
    ["не останній рядок", "0.qty", {}],
    ["Shift", "1.qty", { shiftKey: true }],
    ["Ctrl", "1.qty", { ctrlKey: true }],
    ["Alt", "1.qty", { altKey: true }],
    ["Meta", "1.qty", { metaKey: true }],
    ["набір IME", "1.comment", { isComposing: true }],
    ["кінець набору IME у Safari", "1.comment", { keyCode: 229 }],
    ["затиснута клавіша", "1.qty", { repeat: true }],
    ["багаторядковий текст", "1.note", {}],
    ["перемикач", "1.done", {}],
    ["кнопка переліку", "1.unit", {}],
    ["кнопка дій", "1.more", {}],
  ])("Enter рядка не додає: %s", async (_, where, init) => {
    const o = await wide()
    o.add("1")
    o.add("2")
    tabTo(where)
    await pressEnter(init)
    expect(o.rows()).toHaveLength(2)
    // Той самий екран на звичайний Enter рядок додає.
    focus(o.at(1, "qty"), "1.qty")
    await pressEnter()
    expect(o.rows()).toHaveLength(3)
  })

  it("Enter, який поле вжило саме, рядка не додає; решта — додає й форми навколо не шле", async () => {
    const o = await open()
    o.add("1")
    focus(o.at(0, "qty"), "0.qty")
    active().addEventListener("keydown", (event) => event.preventDefault(), {
      once: true,
    })
    await pressEnter()
    expect(o.rows()).toHaveLength(1)
    let free = true
    act(() => void (free = fireEvent.keyDown(active(), { key: "Enter" })))
    expect(o.rows()).toHaveLength(2)
    expect(free).toBe(false)
  })

  it("Enter у відкритому переліку посилання рядка не додає, у закритому — додає", async () => {
    const o = await open()
    o.add("1")
    focus(o.at(0, "client"), "0.client")
    await act(
      async () =>
        void fireEvent.input(active(), {
          target: { value: "Al" },
          inputType: "insertText",
        })
    )
    expect(active().getAttribute("aria-expanded")).toBe("true")
    // Нічого не підсвічено: Enter поле не вживає, і подія доходить до таблиці.
    await pressEnter()
    expect(o.rows()).toHaveLength(1)
    await act(async () => void fireEvent.keyDown(active(), { key: "Escape" }))
    await o.pick(o.at(0, "client"), "Alpha")
    expect(o.rows()).toHaveLength(1)
    expect(o.shown("client")).toEqual(["Alpha"])
    expect(focused()).toBe("0.client")
    expect(active().getAttribute("aria-expanded")).toBe("false")
    await pressEnter()
    expect(focused()).toBe("1.qty")
  })

  it("Enter у відкритому переліку перерахування вибирає, а не додає", async () => {
    const o = await open()
    o.add("1")
    await o.pickUnit(0, "Box")
    expect(o.rows()).toHaveLength(1)
    expect(o.rows()[0]!.textContent).toContain("Box")
  })

  it("недописана дата: Enter додає рядок, а поле тримає недописане й свою відмову", async () => {
    const o = await open()
    o.add("1")
    const due = o.at(0, "due")
    // Порожню дату рядок у спокої не показує, недописану — мусить.
    const cell = due.closest("td")!
    expect(cell.hasAttribute("data-empty")).toBe(true)
    focus(due, "0.due")
    act(() => void fireEvent.change(due, { target: { value: "2026-1" } }))
    await pressEnter()
    expect(cell.hasAttribute("data-empty")).toBe(false)
    expect(focused()).toBe("1.qty")
    expect(o.at(0, "due")).toBe(due)
    expect(due.getAttribute("aria-invalid")).toBe("true")
    expect(o.enabled("action.save")).toBe(false)
  })

  // У чернетці стоїть набраний текст, а не попереднє значення.
  it("недописана дата рядка не йде на сервер ні сама, ні з іншими правками, доки її не дописано", async () => {
    const o = await open()
    o.add("2")
    o.enter(0, "due", "2026-1")
    o.enter(0, "comment", "mine")
    click(o, "action.save")
    await flush()
    await pressEnter()
    expect(o.server.runs()).toHaveLength(0)
    o.enter(0, "due", "2026-12-25")
    click(o, "action.save")
    await flush()
    // Другий рядок додав `Enter`.
    expect(o.server.sent()).toHaveLength(1)
    expect(o.server.sent()[0]![0]).toMatchObject({
      comment: "mine",
      due: "2026-12-25",
    })
  })
})

describe("таблиця рядків — фокус після дії", () => {
  // `press` фокуса на кнопку не ставить: так мишею тисне WebKit.
  it("доданий рядок: його перше поле з редактором", async () => {
    const o = await open({
      entry: {
        tabularSections: [
          catalogEntrySection({
            attributes: [...ATTRIBUTES].sort(
              (a, b) => Number(a.insert) - Number(b.insert)
            ),
          }),
        ],
      },
    })
    expect(focused()).toBe("body")
    o.press("addLine")
    // Першою стоїть колонка, яку рахує сервер.
    expect(o.rows()[0]!.querySelector("[data-field]")).toBe(o.at(0, "total"))
    expect(focused()).toBe("0.qty")
    o.press("addLine")
    expect(focused()).toBe("1.qty")
  })

  it("перша колонка лише для читання: новий рядок і `Enter` ведуть у наступну", async () => {
    const id = (n: number) =>
      `00000000-0000-4000-8000-${String(800 + n).padStart(12, "0")}`
    const attributes = ["amount", "qty"].map((name, i) =>
      plain(name, { type: "Integer", id: id(i) })
    )
    const section = catalogEntrySection({ attributes })
    const own = { movable: true }
    const o = await open({
      entry: { tabularSections: [section] },
      form: [
        {
          ...{ type: "table", section: section.id, ...own },
          children: attributes.map((one, i) => ({
            ...{ type: "column", attribute: one.id!, ...own },
            readOnly: i === 0,
          })),
        },
      ],
    })
    o.press("addLine")
    expect(o.rows()[0]!.querySelectorAll("input")).toHaveLength(1)
    expect(focused()).toBe("0.qty")
    fireEvent.keyDown(o.at(0, "qty"), { key: "Enter" })
    expect(focused()).toBe("1.qty")
  })

  it("жодної колонки з редактором: фокус на дії доданого рядка", async () => {
    const o = await open({
      entry: {
        tabularSections: [
          catalogEntrySection({
            attributes: [plain("total", { type: "Integer", insert: false })],
          }),
        ],
      },
    })
    expect(focused()).toBe("body")
    o.press("addLine")
    expect(focused()).toBe("0.more")
  })

  it("видалений рядок: меню наступного, інакше попереднього, інакше «Додати»", async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    await o.lineAct("removeLine", 1)
    expect(o.shown("qty")).toEqual(["1", "3"])
    expect(focused()).toBe("1.more")
    await o.lineAct("removeLine", 1)
    expect(o.shown("qty")).toEqual(["1"])
    expect(focused()).toBe("0.more")
    await o.lineAct("removeLine", 0)
    expect(o.rows()).toEqual([])
    expect(focused()).toBe("addLine")
  })

  it("пересунутий рядок: його ж меню, і Enter відкриває його знову", async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    await o.lineAct("lineDown", 0)
    expect(o.shown("qty")).toEqual(["2", "1", "3"])
    expect(focused()).toBe("1.more")
    await pressEnter()
    await runItem("lineDown")
    expect(o.shown("qty")).toEqual(["2", "3", "1"])
    expect(focused()).toBe("2.more")
    await pressEnter()
    await runItem("lineUp")
    expect(o.shown("qty")).toEqual(["2", "1", "3"])
    expect(focused()).toBe("1.more")
  })
})

// Згортає лише вузька картка, а це знають стилі: тут — який рядок відкрито.
describe("таблиця рядків — згорнутий рядок", () => {
  const toggle = (o: Opened & { rows(): HTMLElement[] }, row: number) =>
    o.rows()[row]!.querySelector<HTMLElement>("[data-line-toggle]")!
  const press = (o: Parameters<typeof toggle>[0], row: number) =>
    act(() => void fireEvent.click(toggle(o, row)))
  const openRows = (o: { rows(): HTMLElement[] }) =>
    o.rows().flatMap((row, i) => (row.dataset.open === undefined ? [] : [i]))
  const lines = async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    return o
  }

  it("доданий рядок відкрито, і фокус у ньому; натиск лишає один відкритий або жодного", async () => {
    const o = await lines()
    expect(openRows(o)).toEqual([2])
    expect(focused()).toBe("2.qty")
    press(o, 0)
    expect(openRows(o)).toEqual([0])
    expect(focused()).toBe("0.summary")
    expect(toggle(o, 0).getAttribute("aria-expanded")).toBe("true")
    expect(toggle(o, 1).getAttribute("aria-expanded")).toBe("false")
    press(o, 0)
    expect(openRows(o)).toEqual([])
  })

  it("рядок із недописаним не згортається, а виправлений лишається до наступного натиску", async () => {
    const o = await lines()
    press(o, 0)
    const due = o.at(0, "due")
    act(() => due.focus())
    act(() => void fireEvent.change(due, { target: { value: "2026-1" } }))
    // Відмову поле дає, коли фокус його лишає, — цим самим натиском.
    press(o, 1)
    expect(due.getAttribute("aria-invalid")).toBe("true")
    expect(openRows(o)).toEqual([0, 1])
    press(o, 0)
    expect(openRows(o)).toContain(0)
    act(() => due.focus())
    o.enter(0, "due", "2026-12-26")
    expect(due.getAttribute("aria-invalid")).toBeNull()
    expect(o.at(0, "due")).toBe(due)
    expect(openRows(o)).toContain(0)
    press(o, 1)
    expect(openRows(o)).toEqual([1])
  })

  it("відмова сервера відкриває свій рядок, дає його закрити й лишає слово до першої правки", async () => {
    const o = await lines()
    press(o, 2)
    expect(openRows(o)).toEqual([])
    o.server.refuse({
      code: "command.invalid",
      fate: "not_applied",
      path: "lines.1.qty",
      pathKind: "attribute",
    })
    await save(o)
    const said = () =>
      o
        .rows()
        .flatMap((row, i) =>
          row.querySelector("[data-refused]") === null ? [] : [i]
        )
    expect(openRows(o)).toEqual([1])
    expect(said()).toEqual([1])
    press(o, 1)
    expect(openRows(o)).toEqual([])
    expect(said()).toEqual([1])
    o.enter(0, "qty", "9")
    expect(said()).toEqual([])
  })

  it("причину словами застосунку каже клітинка: поле нею описане, вказівки на смугу немає", async () => {
    const o = await lines()
    const message = { uk: "Вкажіть ціну", en: "Give a price" }
    o.server.refuse({
      code: "command.rejected",
      reason: "price-missing",
      fate: "not_applied",
      problems: [{ code: "price-missing", path: "lines.1.qty", message }],
    })
    await save(o)
    const cell = o.at(1, "qty").closest("td")!
    expect(cell.querySelector("[data-field-error]")?.textContent).toMatch(
      /^(Вкажіть ціну|Give a price)$/
    )
    const described = o
      .at(1, "qty")
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent)
    expect(described).toContain(
      cell.querySelector("[data-field-error]")!.textContent
    )
    expect(o.at(1, "qty").getAttribute("aria-invalid")).toBe("true")
    expect(o.at(0, "qty").getAttribute("aria-invalid")).toBeNull()
    expect(o.rows().some((row) => row.querySelector("[data-refused]"))).toBe(
      false
    )
    expect(openRows(o)).toContain(1)
    o.enter(0, "qty", "9")
    expect(o.at(1, "qty").getAttribute("aria-invalid")).toBe("true")
    o.enter(1, "qty", "9")
    expect(o.at(1, "qty").getAttribute("aria-invalid")).toBeNull()
  })

  it("виправлена причина перемальовує лише свій рядок", async () => {
    const o = await lines()
    o.server.refuse({
      code: "command.rejected",
      fate: "not_applied",
      problems: [0, 1, 2].map((i) => ({ code: "x", path: `lines.${i}.qty` })),
    })
    await save(o)
    expect(o.c.querySelectorAll("[data-line-reasons]")).toHaveLength(3)
    drawn.length = 0
    o.enter(1, "qty", "9")
    expect(o.c.querySelectorAll("[data-line-reasons]")).toHaveLength(2)
    expect(new Set(drawn.map((name) => name.split(".")[1]))).toEqual(
      new Set([o.keys()[1]])
    )
  })

  it("рядок, у якому пишуть, відкрито й без натиску на підсумок: поворот поля не сховає", async () => {
    const o = await lines()
    act(() => o.at(0, "qty").focus())
    expect(openRows(o)).toEqual([0])
  })

  it("підсумок називає кнопку номером і першою колонкою; поля згорнутого лишаються в DOM", async () => {
    const o = await lines()
    const named = toggle(o, 1).getAttribute("aria-labelledby")!.split(" ")
    expect(named.map((id) => document.getElementById(id)!.textContent)).toEqual(
      ["2", "2"]
    )
    const field = o.at(1, "comment")
    press(o, 1)
    press(o, 1)
    expect(o.at(1, "comment")).toBe(field)
  })
})

describe("таблиця рядків — фокус під час збереження", () => {
  /** Зберігає, доки фокус у клітинці: так пише сполучення клавіш. */
  const saving = async (part: string) => {
    const o = await open()
    o.add("1")
    o.add("2")
    tabTo(part)
    o.wire.hold = true
    click(o, "action.save")
    expect(o.editors()).toBe(0)
    expect(focused()).toBe("table")
    return o
  }
  const answer = async (o: Opened) => {
    act(() => o.wire.release())
    await flush()
  }
  const refuse = (o: Opened) =>
    o.server.refuse({ code: "command.rejected", fate: "not_applied" })

  it.each(["1.price", "0.unit", "1.more", "addLine"])(
    "%s: на час збереження — таблиця, після відмови — назад",
    async (part) => {
      const o = await saving(part)
      refuse(o)
      await answer(o)
      expect(o.stage()).toBe("new")
      expect(focused()).toBe(part)
      // Повернено раз: далі фокус веде людина.
      const frame = o.c.querySelector<HTMLElement>('[role="region"]')!
      focus(frame, "table")
      type(o, "title", "later")
      expect(focused()).toBe("table")
    }
  )

  it("збереження з відкритим меню рядка: меню зникає, дії немає, рядки цілі", async () => {
    const o = await open()
    o.add("1")
    o.add("2")
    act(() => focusMenu(o, 1).click())
    await waitFor(() => expect(menuItem("removeLine")).not.toBeNull())
    o.wire.hold = true
    act(() => {
      fireEvent.click(menuItem("removeLine")!)
      fireEvent.click(o.button("action.save")!)
    })
    await flush()
    expect(menuItem("removeLine")).toBeNull()
    refuse(o)
    await answer(o)
    expect(o.stage()).toBe("new")
    expect(o.shown("qty")).toEqual(["1", "2"])
    // Після відмови меню знову відкривається на своєму рядку.
    await o.lineAct("removeLine", 0)
    expect(o.shown("qty")).toEqual(["2"])
  })

  it("людина пішла в шапку: після відмови фокус лишається там", async () => {
    const o = await saving("1.price")
    focus(o.input("title")!, "title")
    refuse(o)
    await answer(o)
    expect(o.stage()).toBe("new")
    expect(o.editors()).toBeGreaterThan(0)
    expect(focused()).toBe("title")
  })

  it("людина пішла в шапку й повернулась на рамку: після відмови фокус лишається на рамці", async () => {
    const o = await saving("1.price")
    focus(o.input("title")!, "title")
    focus(o.c.querySelector<HTMLElement>('[role="region"]')!, "table")
    refuse(o)
    await answer(o)
    expect(o.stage()).toBe("new")
    expect(o.editors()).toBeGreaterThan(0)
    expect(focused()).toBe("table")
  })

  it("збережено: фокус вертається в клітинку, а картка запису забирає його на себе", async () => {
    const o = await saving("1.price")
    await answer(o)
    expect(focused()).toBe("1.price")
    const [object, id, how] = o.openCard.mock.lastCall as [
      string,
      string,
      { still(): boolean },
    ]
    expect(object).toBe(TASK)
    expect(how.still()).toBe(true)
    cleanup()
    expect(focused()).toBe("body")
    const card = document.createElement("div")
    card.tabIndex = -1
    card.innerHTML =
      '<div data-field-slot="title"><input data-field="title" /></div>'
    document.body.append(card)
    takeFocus(TASK, id, card)
    expect(active()).toBe(card)
    card.remove()
  })
})

describe("таблиця рядків — диктор", () => {
  it("додано, пересунуто, видалено — з новим номером, у ввічливому регіоні, що вже стоїть", async () => {
    const o = await open()
    const region = o.c.querySelector(
      '.simetra-card__section [aria-live="polite"].simetra-hidden-text'
    )!
    expect(region.textContent).toBe("")
    const told = (text: string) => {
      expect(region.textContent).toBe(text)
      expect(region.contains(said(o))).toBe(true)
    }
    o.press("addLine")
    told("Added line 1")
    o.press("addLine")
    o.press("addLine")
    told("Added line 3")
    await o.lineAct("lineUp", 2)
    told("Moved, now line 2")
    await o.lineAct("lineDown", 0)
    told("Moved, now line 2")
    await o.lineAct("removeLine", 2)
    told("Removed line 3")
  })

  it("однакове підряд — новий вузол, а набір у клітинці його не міняє", async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    await o.lineAct("removeLine", 0)
    const first = said(o)!
    expect(first.textContent).toBe("Removed line 1")
    o.enter(0, "qty", "9")
    expect(said(o)).toBe(first)
    await o.lineAct("removeLine", 0)
    expect(said(o)!.textContent).toBe("Removed line 1")
    expect(said(o)).not.toBe(first)
  })

  it("дію, якої форма вже не взяла, не оголошено", async () => {
    const o = await open()
    o.add("1")
    const add = o.c.querySelector('[data-do="addLine"]')!
    o.wire.hold = true
    act(() => {
      fireEvent.click(o.button("action.save")!)
      fireEvent.click(add)
    })
    expect(o.rows()).toHaveLength(1)
    expect(said(o)!.textContent).toBe("Added line 1")
    expect(o.text('[data-hint="input-lost"]')).toBe(en["state.inputLost"])
  })
})
