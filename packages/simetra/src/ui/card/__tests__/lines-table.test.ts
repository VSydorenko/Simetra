// @vitest-environment jsdom
import { act, fireEvent } from "@testing-library/react"
import { createElement, type ComponentProps } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { CatalogEntryAttribute } from "simetra/model"
import { en, type FormController } from "simetra/ui/model"
import { S, key, task } from "../../../data/store/__tests__/core-support"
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
import { stubDialog } from "../../__tests__/dialog-stub"
import {
  CLIENT,
  CLIENT_ID,
  client,
  reference,
} from "../../__tests__/ref-targets"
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
/** Скільки разів намальовано редактор кожного імені. */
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
stubDialog()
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
    ...o.c.querySelectorAll<HTMLElement>('[data-section="lines"] tbody tr'),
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
  const enter = (row: number, name: string, value: string) =>
    act(() => void fireEvent.change(at(row, name), { target: { value } }))
  return {
    ...o,
    rows,
    at,
    press,
    enter,
    keys: () => rows().map((row) => row.dataset.lineKey),
    /** Що стоїть у клітинці: у полі чи в показі. */
    shown: (name: string) =>
      rows().map((_, i) => {
        const cell: HTMLElement = at(i, name)
        return cell instanceof HTMLInputElement ? cell.value : cell.textContent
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
        '[data-section="lines"] :is(input, textarea, [role="combobox"]), [data-do]'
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
    expect(o.text('[data-hint="no-lines"]')).toBe(en["state.emptyList"])
    o.add("1")
    o.add("2")
    expect(o.c.querySelector('[data-hint="no-lines"]')).toBeNull()
    o.enter(0, "due", "2026-12-25")
    o.enter(0, "price", "10.50")
    await o.pick(o.at(0, "client"), "Beta")
    await o.pickUnit(0, "box")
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
    o.press("lineUp", 2)
    expect(o.keys()).toEqual([a, c, b])
    // Той самий елемент: набране в полі, але ще не віддане, живе в ньому.
    expect(o.at(2, "comment")).toBe(field)
    o.press("removeLine", 0)
    expect(o.keys()).toEqual([c, b])
    expect(o.shown("comment")).toEqual(["new", "mine"])
    expect(o.at(1, "comment")).toBe(field)
  })

  it("дії рядка: порядок іде на сервер; з краю рядок не зрушити", async () => {
    const o = await open()
    for (const qty of ["1", "2", "3"]) o.add(qty)
    const button = (row: number, name: string) =>
      o.rows()[row]!.querySelector(`[data-do="${name}"]`)!
    expect(button(0, "lineUp").getAttribute("aria-disabled")).toBe("true")
    expect(button(2, "lineDown").getAttribute("aria-disabled")).toBe("true")
    expect(button(1, "lineUp").getAttribute("aria-disabled")).not.toBe("true")
    expect(button(1, "removeLine").textContent).toBe(
      `${en["action.removeLine"]} 2`
    )
    o.press("lineUp", 0)
    o.press("lineDown", 2)
    expect(o.shown("qty")).toEqual(["1", "2", "3"])
    o.press("lineDown", 0)
    o.press("lineDown", 1)
    expect(o.shown("qty")).toEqual(["2", "3", "1"])
    o.press("removeLine", 1)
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
  it("доки зберігається: показ без редакторів і дій, причину сказано; далі рядки, які лишив сервер", async () => {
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
    expect(o.editors()).toBe(0)
    expect(o.text("[data-blocked]")).toBe(en["lines.existing"])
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
    expect(o.text("[data-section-error]")).toBe(text)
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
    const both = () => [o.input("client")!.value, o.shown("client")[0]]
    expect(both()).toEqual(["Alpha", "Alpha"])
    await act(() =>
      o.events.foreignChange(CLIENT, key(11), { title: "Renamed" })
    )
    expect(both()).toEqual(["Renamed", "Renamed"])
    await act(() => o.events.rowRemoved(CLIENT, key(11)))
    expect(both()).toEqual([key(11), key(11)])
  })

  it("цілі, якої немає чи не видно, — ключ, як у полі", async () => {
    const o = await open()
    await fill([{ client: key(99) }])
    expect(o.shown("client")).toEqual([key(99)])
    expect(targetReads(o)).toBe(1)
  })

  it("доступ до об'єкта-цілі забрали: у клітинці й полі ключ, назв у документі немає", async () => {
    const o = await open()
    o.add("1")
    await o.pick(o.at(0, "client"), "Alpha")
    await o.pick(o.input("client")!, "Beta")
    await flush()
    await act(() => o.events.accessLost())
    await flush()
    expect(o.shown("client")).toEqual([key(11)])
    expect(o.input("client")!.value).toBe(key(12))
    expect(document.body.innerHTML).not.toContain("Alpha")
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
    ).toEqual(NAMES)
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
