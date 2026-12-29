// @vitest-environment jsdom
import { testCatalog } from "../../../data/store/testing/test-runtime"
import { CatalogProvider } from "../../catalog"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import type { RowView } from "simetra/data/react"
import type { CatalogEntryAttribute } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { MessagesProvider } from "../../messages"
import { RefusalText } from "../../refusal"
import {
  FieldEditor,
  FieldView,
  HostFieldEditor,
  HostFieldView,
  requiredFor,
} from "../field"

afterEach(cleanup)

const attr = (overrides: Partial<CatalogEntryAttribute>) =>
  catalogEntryAttribute({ name: "f", column: "f", ...overrides })

const ENUM = [
  { name: "Open", label: "open" },
  { name: "Closed", label: "closed", title: { en: "Done" } },
]
const TONED = [
  {
    name: "Won",
    label: "won",
    title: { en: "Deal" },
    tone: "success" as const,
  },
  { name: "Lost", label: "lost" },
]
const PAIR = {
  typeColumn: "f_type",
  targets: [{ object: { kind: "Catalog" as const, name: "P" }, label: "p" }],
}
const FILLED = { type: "Integer" as const, notNull: true as const }
const NUMERIC = { type: "Numeric" as const, precision: 12, scale: 2 }

const shown = (
  attribute: CatalogEntryAttribute,
  value: unknown,
  unknown?: boolean
) => {
  const { container } = render(
    createElement(FieldView, { attribute, value, unknown })
  )
  return container.textContent
}

describe("FieldView — таблиця спеки П4-D §5.3", () => {
  const NOT_IN_SLICE = "Not shown in this slice"
  it.each<[string, Partial<CatalogEntryAttribute>, unknown, string]>([
    ["String", { type: "String" }, "abc", "abc"],
    ["Text", { type: "Text" }, "long", "long"],
    ["Integer", { type: "Integer" }, 5, "5"],
    ["SmallInt", { type: "SmallInt" }, -3, "-3"],
    [
      "BigInt 2^53+1 без втрат",
      { type: "BigInt" },
      "9007199254740993",
      "9,007,199,254,740,993",
    ],
    ["Numeric без перетворення", NUMERIC, "10.50", "10.50"],
    ["Boolean так", { type: "Boolean" }, true, "Yes"],
    ["Boolean ні", { type: "Boolean" }, false, "No"],
    ["Date", { type: "Date" }, "2026-01-31", "2026-01-31"],
    [
      "Ref на перерахування — назва",
      { type: "Ref", enumValues: ENUM },
      "Closed",
      "Done",
    ],
    [
      "UUID",
      { type: "UUID" },
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000001",
    ],
    ["Json", { type: "Json" }, { a: 1 }, NOT_IN_SLICE],
    ["Bytes", { type: "Bytes" }, "\\x00", NOT_IN_SLICE],
    ["масив", { type: "String", array: true }, ["a"], NOT_IN_SLICE],
    ["пара Ref", { type: "Ref", pair: PAIR }, "x", NOT_IN_SLICE],
    ["null — порожньо", { type: "String" }, null, ""],
  ])("%s", (_, overrides, value, expected) => {
    expect(shown(attr(overrides), value)).toBe(expected)
  })

  // Одна гілка для кожного типу й незалежно від обов'язковості: порожнє місце
  // сказало б, що значення немає (#1467).
  it.each<[string, Partial<CatalogEntryAttribute>]>([
    ["перерахування", { type: "Ref", enumValues: ENUM, required: false }],
    ["обов'язкове", { type: "Ref", enumValues: ENUM, required: true }],
    ["масив", { type: "Ref", enumValues: ENUM, array: true }],
    ["пара", { type: "Ref", pair: PAIR }],
    ["дата з часом без провайдера", { type: "DateTime" }],
  ])("невідоме каталогу значення названо: %s", (_, overrides) => {
    expect(shown(attr(overrides), undefined, true)).toBe(
      "Unknown to this version, reload the page"
    )
  })

  it.each<[string, unknown, boolean, [string, string][]]>([
    ["з тоном", "Won", false, [["Deal", "success"]]],
    ["без тону", "Lost", false, []],
    ["якого немає в каталозі", "Gone", false, []],
    ["невідоме цій версії", "Won", true, []],
    ["порожнє", null, false, []],
  ])("крапка значення переліку: %s", (_, value, unknown, marks) => {
    const attribute = attr({ type: "Ref", enumValues: TONED })
    const { container } = render(
      createElement(FieldView, { attribute, value, unknown })
    )
    expect(
      [...container.querySelectorAll(".simetra-mark")].map((mark) => [
        mark.textContent,
        mark.getAttribute("data-tone"),
      ])
    ).toEqual(marks)
  })

  // Саме значення не каже, чи поле прочитано: новий запис теж дає `undefined`.
  it("`undefined` без ознаки — порожньо: у показі й у полі без редактора", () => {
    expect(shown(attr({ type: "Ref", enumValues: ENUM }), undefined)).toBe("")
    const { container } = render(
      createElement(FieldEditor, {
        attribute: attr({ type: "UUID" }),
        value: undefined,
        onChange: () => {},
      })
    )
    expect(container.textContent).toBe("")
  })

  it("Ref на об'єкт показує представлення цілі", () => {
    const row: RowView = {
      key: "k",
      version: 1,
      values: { description: "Acme" },
      state: "synced",
      stale: false,
      staleFields: [],
      fields: {},
    }
    const entry = catalogEntry({ presentation: { attribute: "description" } })
    const { container } = render(
      createElement(FieldView, {
        attribute: attr({ type: "Ref" }),
        value: "k",
        target: { row, entry },
      })
    )
    expect(container.textContent).toBe("Acme")
  })

  const entry = catalogEntry({ presentation: { attribute: "description" } })
  const NAMELESS = catalogEntry({
    ...{ id: "00000000-0000-4000-8000-0000000009fe", name: "Nameless" },
    presentation: undefined,
  })
  const closed = { key: "k", values: {} }
  it.each<[string, RowView | null, string]>([
    ["рядка немає", null, "no access"],
    [
      "рядок видалено",
      { ...closed, state: "removed" } as unknown as RowView,
      "no access",
    ],
    [
      "рядок схований",
      { ...closed, state: "hidden" } as unknown as RowView,
      "",
    ],
    [
      "назва порожня",
      { ...closed, values: { description: null } } as unknown as RowView,
      "Untitled",
    ],
    [
      "назва із самих пробілів",
      { ...closed, values: { description: "  " } } as unknown as RowView,
      "Untitled",
    ],
  ])("Ref на об'єкт, %s — ключа не видно", (_, row, expected) => {
    const { container } = render(
      createElement(FieldView, {
        attribute: attr({ type: "Ref" }),
        value: "k",
        target: { row, entry },
      })
    )
    expect(container.textContent).toBe(expected)
  })

  it.each([
    ["ціль у каталозі", entry.id, "The name could not be read"],
    ["ціль без головного реквізиту", NAMELESS.id, "Untitled"],
    [
      "цілі в каталозі немає",
      "00000000-0000-4000-8000-0000000009ff",
      "no access",
    ],
  ])(
    "Ref на об'єкт без target, %s — слова, а не ключ",
    (_, object, expected) => {
      const { container } = render(
        createElement(
          CatalogProvider,
          { catalog: testCatalog([entry, NAMELESS]) },
          createElement(FieldView, {
            attribute: attr({ type: "Ref", ref: { object, constraint: "c" } }),
            value: "k",
          })
        )
      )
      expect(container.textContent).toBe(expected)
    }
  )

  it("носій скоупу без кореня в каталозі — «немає доступу», звичайний UUID — як є", () => {
    const shown = (service?: true) =>
      render(
        createElement(FieldView, {
          attribute: attr({ type: "UUID", ...(service && { service }) }),
          value: "k",
        })
      ).container.textContent
    expect([shown(true), shown()]).toEqual(["no access", "k"])
  })

  it("Ref на об'єкт, ціль ще читається — нічого", () => {
    const { container } = render(
      createElement(HostFieldView, {
        attribute: attr({ type: "Ref" }),
        value: "k",
        target: { row: { state: "reading" }, entry },
      })
    )
    expect(container.textContent).toBe("")
  })
})

function edit(attribute: CatalogEntryAttribute, value: unknown = null) {
  const onChange = vi.fn()
  const view = render(
    createElement(FieldEditor, { attribute, value, onChange })
  )
  return { onChange, ...view }
}
/** Хост, який тримає значення, як чернетка картки. */
function held(attribute: CatalogEntryAttribute, start: unknown) {
  const onChange = vi.fn()
  let replace!: (value: unknown) => void
  function Host() {
    const [value, setValue] = useState(start)
    replace = setValue
    return createElement(FieldEditor, {
      attribute,
      value,
      onChange: (...given: [unknown, unknown?]) => {
        onChange(...given)
        setValue(given[0])
      },
    })
  }
  const { container } = render(createElement(Host))
  return { onChange, replace, input: control(container)! }
}
const control = (c: HTMLElement) =>
  c.querySelector(
    "input[data-field], textarea[data-field], button[data-field]"
  ) as HTMLInputElement | null

/** Opens the list of an enumeration and picks an item from the keyboard. */
async function choose(c: HTMLElement, label: string) {
  await act(async () => void fireEvent.click(control(c)!, { detail: 0 }))
  const option = await screen.findByRole("option", { name: label })
  await act(async () => void fireEvent.keyDown(option, { key: "Enter" }))
}

describe("FieldEditor — редагування за таблицею §5.3", () => {
  it.each<[string, Partial<CatalogEntryAttribute>, string, string]>([
    ["String", { type: "String", maxLength: 5 }, "INPUT", "text"],
    ["Text", { type: "Text" }, "TEXTAREA", ""],
    ["Integer", { type: "Integer" }, "INPUT", "text"],
    ["BigInt", { type: "BigInt" }, "INPUT", "text"],
    ["Numeric", NUMERIC, "INPUT", "text"],
    ["Boolean", { type: "Boolean" }, "INPUT", "checkbox"],
    ["Date", { type: "Date" }, "INPUT", "text"],
    ["перерахування", { type: "Ref", enumValues: ENUM }, "BUTTON", ""],
  ])("%s редагується", (_, overrides, tag, type) => {
    const { container } = edit(attr(overrides))
    const el = control(container)
    expect(el?.tagName).toBe(tag)
    if (type !== "") expect(el?.getAttribute("type")).toBe(type)
  })

  it.each<[string, Partial<CatalogEntryAttribute>]>([
    ["Ref на об'єкт", { type: "Ref" }],
    ["UUID", { type: "UUID" }],
    ["Json", { type: "Json" }],
    ["Bytes", { type: "Bytes" }],
    ["масив", { type: "String", array: true }],
    ["пара Ref", { type: "Ref", pair: PAIR }],
  ])("%s — лише читання", (_, overrides) => {
    const { container } = edit(attr(overrides), "x")
    expect(control(container)).toBeNull()
  })

  it("BigInt 2^53+1 іде рядком без втрат", () => {
    const { container, onChange } = edit(attr({ type: "BigInt" }))
    fireEvent.change(control(container)!, {
      target: { value: "9007199254740993" },
    })
    expect(onChange).toHaveBeenCalledWith("9007199254740993")
  })

  it("Numeric «10.50» іде рядком без перетворення; зайвий масштаб кодек відхиляє", () => {
    const { container, onChange } = edit(attr(NUMERIC))
    fireEvent.change(control(container)!, { target: { value: "10.50" } })
    expect(onChange).toHaveBeenLastCalledWith("10.50")
    fireEvent.change(control(container)!, { target: { value: "10.505" } })
    expect(onChange).toHaveBeenLastCalledWith("10.505", {
      code: "command.invalid",
      path: "f",
      pathKind: "attribute",
    })
  })

  // Межі судять віддане: «0» на шляху до «0,5» — ще не відмова.
  it.each<[string, Partial<CatalogEntryAttribute>, string, string | undefined]>(
    [
      ["positive", { positive: true }, "0", "number-positive"],
      ["positive", { positive: true }, "0.00", "number-positive"],
      ["positive", { positive: true }, "-3", "number-positive"],
      ["positive", { positive: true }, "0.01", undefined],
      ["positive, порожнє", { positive: true }, "", undefined],
      ["nonNegative", { nonNegative: true }, "0", undefined],
      ["nonNegative", { nonNegative: true }, "-0.01", "number-non-negative"],
      ["minValue", { minValue: 5 }, "4.99", "number-min"],
      ["maxValue", { maxValue: "10" }, "10.01", "number-max"],
      ["без меж", {}, "-3", undefined],
    ]
  )("%s: %s, введено %s", (_, bounds, typed, reason) => {
    const { input, onChange } = held(attr({ ...NUMERIC, ...bounds }), "7")
    fireEvent.change(input, { target: { value: typed } })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.lastCall).toHaveLength(1)
    fireEvent.blur(input)
    expect(onChange.mock.lastCall?.[1]?.reason).toBe(reason)
  })

  it("межу названо людині числом її мови", () => {
    const { input, onChange } = held(attr({ ...NUMERIC, minValue: 5.5 }), "7")
    fireEvent.change(input, { target: { value: "1" } })
    fireEvent.blur(input)
    const { container } = render(
      createElement(RefusalText, { error: onChange.mock.lastCall![1] })
    )
    expect(container.textContent).toBe("Must be no less than 5.50.")
  })

  it("значення, яке хост уже замінив, вихід із поля не повертає", () => {
    const { input, onChange, replace } = held(
      attr({ ...NUMERIC, positive: true }),
      "7"
    )
    fireEvent.change(input, { target: { value: "-3" } })
    act(() => replace("7"))
    onChange.mockClear()
    fireEvent.blur(input)
    expect(onChange).not.toHaveBeenCalled()
  })

  it("номер дає система: підказка в порожньому полі, а не в умові відбору", () => {
    const attribute = attr({ type: "String", autonumber: true })
    const hint = (condition: boolean) => {
      const { container } = render(
        createElement(HostFieldEditor, {
          ...{ attribute, condition, value: null, onChange: vi.fn() },
        })
      )
      return control(container)!.placeholder
    }
    expect(hint(false)).toBe("Assigned by the system")
    expect(hint(true)).toBe("")
  })

  it.each<[string, Partial<CatalogEntryAttribute>, string | undefined]>([
    ["обов'язкове", { required: true }, "save"],
    ["для проведення", { requiredOnPost: true }, "post"],
    ["номер дає система", { required: true, autonumber: true }, undefined],
    [
      "з типовим: стерте не збережеться",
      { ...FILLED, defaultValue: 1 },
      "save",
    ],
    ["заповнює база", FILLED, undefined],
    ["обов'язкове для елемента", { requiredForItem: true }, "save"],
    [
      "для елемента з типовим: стерте не збережеться",
      { type: "Integer", notNullForItem: true, defaultValue: 1 },
      "save",
    ],
    [
      "Boolean не стирають",
      { ...FILLED, type: "Boolean", defaultValue: false },
      undefined,
    ],
    ["необов'язкове", { required: false }, undefined],
  ])("позначка: %s", (_, overrides, expected) => {
    expect(requiredFor(attr({ required: false, ...overrides }))).toBe(expected)
  })

  it("незаймане поле меж не судить: збережене старе значення — не помилка людини", () => {
    const { container, onChange } = edit(
      attr({ ...NUMERIC, positive: true }),
      "-3"
    )
    fireEvent.blur(control(container)!)
    expect(onChange).not.toHaveBeenCalled()
  })

  /** Правка браузера: виділене замінено, про що він попереджає подією. */
  function replace(
    input: HTMLInputElement,
    from: number,
    to: number,
    by: string
  ) {
    input.setSelectionRange(from, to)
    input.dispatchEvent(new InputEvent("beforeinput", { bubbles: true }))
    const { value } = input
    fireEvent.change(input, {
      target: { value: value.slice(0, from) + by + value.slice(to) },
    })
  }

  function numberField(locale: string, start: string) {
    const seen: unknown[] = []
    function Host() {
      const [value, setValue] = useState<unknown>(start)
      return createElement(
        MessagesProvider,
        { locale },
        createElement(FieldEditor, {
          attribute: attr(NUMERIC),
          value,
          onChange: (next: unknown) => {
            seen.push(next)
            setValue(next)
          },
        })
      )
    }
    const { container } = render(createElement(Host))
    return { seen, input: control(container)! }
  }

  it("поле числа показує запис мовою; правка прибирає його розряди, вихід — вертає", () => {
    const { seen, input } = numberField("uk", "75000.00")
    expect(input.value).toBe("75\u00a0000,00")
    fireEvent.focus(input)
    expect(input.value).toBe("75\u00a0000,00")
    // Нуль після «75»: пробіл був від поля, а не від людини.
    replace(input, 2, 2, "0")
    expect(input.value).toBe("750000,00")
    expect(seen).toEqual(["750000.00"])
    fireEvent.blur(input)
    expect(input.value).toBe("750\u00a0000,00")
    expect(seen).toHaveLength(1)
  })

  // Так пише код і браузер, яким керує агент.
  it("`focus()` і одразу `select()`: введене замінює число, а не стає перед ним", () => {
    const { seen, input } = numberField("en", "5000.00")
    act(() => {
      input.focus()
      input.select()
    })
    replace(input, input.selectionStart!, input.selectionEnd!, "6")
    expect(seen).toEqual(["6"])
  })

  it("число, що прийшло ззовні, виділено цілком, лише поки людина в полі не набирала", () => {
    const field = (value: unknown) =>
      createElement(FieldEditor, {
        attribute: attr(NUMERIC),
        value,
        onChange: () => {},
      })
    const { container, rerender } = render(field(null))
    const input = control(container) as HTMLInputElement
    const selected = () => [input.selectionStart, input.selectionEnd]
    rerender(field("7.50"))
    expect(selected()).not.toEqual([0, 4])
    act(() => input.focus())
    rerender(field("12.50"))
    expect(selected()).toEqual([0, 5])
    // Набране — вже правка людини: курсор лишається її
    fireEvent.change(input, { target: { value: "12.5" } })
    rerender(field("40.00"))
    expect(input.value).toBe("40.00")
    expect(selected()).not.toEqual([0, 5])
  })

  it("вікно втратило фокус: власне число повертає розряди, але не виділяється", () => {
    const { input } = numberField("en", "1.00")
    act(() => input.focus())
    fireEvent.change(input, { target: { value: "12" } })
    // Браузер шле `blur`, а `document.activeElement` лишається полем
    fireEvent.blur(input)
    expect(input.value).toBe("12.00")
    expect(document.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).not.toEqual([0, 5])
  })

  // Текст збігається з початком і кінцем показаного, але кома тут — людини.
  it("вставлене замість усього «1,5» англійською — відмова, а не 15", () => {
    const { seen, input } = numberField("en", "1235")
    expect(input.value).toBe("1,235.00")
    replace(input, 0, 8, "1,5")
    expect(input.value).toBe("1,5")
    expect(seen).toEqual(["1,5"])
  })

  it("Integer — число; поза межами типу кодек відхиляє", () => {
    const { container, onChange } = edit(attr({ type: "SmallInt" }))
    fireEvent.change(control(container)!, { target: { value: "12" } })
    expect(onChange).toHaveBeenLastCalledWith(12)
    fireEvent.change(control(container)!, { target: { value: "99999" } })
    expect(onChange).toHaveBeenLastCalledWith(
      99999,
      expect.objectContaining({ code: "command.invalid" })
    )
  })

  it.each([["0x10"], ["1e3"], ["abc"], ["1.5"], ["+5"]])(
    "Integer: %s лишається текстом і відхиляється кодеком",
    (text) => {
      const { container, onChange } = edit(attr({ type: "Integer" }))
      fireEvent.change(control(container)!, { target: { value: text } })
      expect(onChange).toHaveBeenCalledWith(
        text,
        expect.objectContaining({ code: "command.invalid" })
      )
    }
  )

  it("довжина String — з каталогу", () => {
    const { container, onChange } = edit(attr({ type: "String", maxLength: 3 }))
    fireEvent.change(control(container)!, { target: { value: "abcd" } })
    expect(onChange).toHaveBeenLastCalledWith(
      "abcd",
      expect.objectContaining({ code: "command.invalid" })
    )
  })

  it("порожнє поле — null; Boolean і перерахування віддають значення", async () => {
    const text = edit(attr({ type: "String" }), "a")
    fireEvent.change(control(text.container)!, { target: { value: "" } })
    expect(text.onChange).toHaveBeenCalledWith(null)

    const bool = edit(attr({ type: "Boolean" }), false)
    fireEvent.click(control(bool.container)!)
    expect(bool.onChange).toHaveBeenCalledWith(true, undefined, true)

    const en = edit(attr({ type: "Ref", enumValues: ENUM }))
    await choose(en.container, "Done")
    expect(en.onChange).toHaveBeenCalledWith("Closed", undefined, true)
  })

  it("вибір значення переліку показує тон значення", () => {
    const { container } = edit(attr({ type: "Ref", enumValues: TONED }), "Won")
    const mark = control(container)!.querySelector(".simetra-mark")!
    expect(mark.textContent).toBe("Deal")
    expect(mark.getAttribute("data-tone")).toBe("success")
  })

  it("порожній вибір перерахування — null; невідоме збережене значення видно як є", async () => {
    const { container, onChange } = edit(
      attr({ type: "Ref", enumValues: ENUM }),
      "Gone"
    )
    expect(control(container)!.textContent).toBe("Gone")
    await choose(container, "Not selected")
    expect(onChange.mock.calls).toEqual([[null, undefined, true]])
  })

  it.each<[string, Partial<CatalogEntryAttribute>, string, unknown]>([
    ["String", { type: "String" }, "textbox", "a"],
    ["Text", { type: "Text" }, "textbox", "a"],
    ["Numeric", NUMERIC, "textbox", "1"],
    ["Boolean", { type: "Boolean" }, "switch", true],
    ["перерахування", { type: "Ref", enumValues: ENUM }, "combobox", "Open"],
  ])(
    "%s: підпис і відмова зв'язані з елементом, що несе data-field; name — один на поле",
    (_, overrides, role, value) => {
      render(
        createElement(
          "div",
          null,
          createElement("p", { id: "label" }, "Name"),
          createElement(FieldEditor, {
            attribute: attr(overrides),
            value,
            onChange: () => {},
            id: "x",
            "aria-labelledby": "label",
            "aria-describedby": "why",
            "aria-invalid": true,
          }),
          createElement("p", { id: "why" }, "Refused")
        )
      )
      const element = screen.getByRole(role, {
        name: "Name",
        description: "Refused",
      })
      expect(element.getAttribute("aria-invalid")).toBe("true")
      expect(element.id).toBe("x")
      expect(document.querySelectorAll('[name="f"]')).toHaveLength(1)
      expect([...document.querySelectorAll("[data-field]")]).toEqual([element])
    }
  )

  it("число стоїть праворуч, текст — ні", () => {
    const numeric = (overrides: Partial<CatalogEntryAttribute>) =>
      control(edit(attr(overrides)).container)!.hasAttribute("data-numeric")
    expect(numeric({ type: "Integer" })).toBe(true)
    expect(numeric(NUMERIC)).toBe(true)
    expect(numeric({ type: "String" })).toBe(false)
  })
})

describe("FieldEditor — String із переносом рядка", () => {
  const STRING = attr({ type: "String", maxLength: 40 })
  const put = (field: Element, value: string) =>
    fireEvent.change(field, { target: { value } })

  it("стерті всі переноси чи весь текст: те саме поле з фокусом; скасоване вертає початкове", () => {
    const o = held(STRING, "one\r\ntwo\r\n")
    const field = o.input
    expect(field.tagName).toBe("TEXTAREA")
    field.focus()
    put(field, "onetwo")
    expect(o.onChange).toHaveBeenLastCalledWith("onetwo")
    put(field, "")
    expect(o.onChange).toHaveBeenLastCalledWith(null)
    expect(field.isConnected).toBe(true)
    expect(document.activeElement).toBe(field)
    put(field, "one\ntwo\n")
    expect(o.onChange).toHaveBeenLastCalledWith("one\r\ntwo\r\n")
  })

  it("новий перенос — як решта в тексті, а в тексті без жодного — \\n", () => {
    const o = held(STRING, "one\r\ntwo")
    put(o.input, "one\nnew\ntwo")
    expect(o.onChange).toHaveBeenLastCalledWith("one\r\nnew\r\ntwo")
    const long = held(attr({ type: "Text" }), "one")
    put(long.input, "one\ntwo")
    expect(long.onChange).toHaveBeenLastCalledWith("one\ntwo")
  })

  it("умова відбору лишається однорядковою", () => {
    const { container } = render(
      createElement(HostFieldEditor, {
        attribute: STRING,
        value: "one\ntwo",
        onChange: vi.fn(),
        condition: true,
      })
    )
    expect(control(container)!.tagName).toBe("INPUT")
  })
})
