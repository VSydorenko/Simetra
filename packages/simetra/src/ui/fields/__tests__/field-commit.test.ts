// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import type { CatalogEntryAttribute, CommandError } from "simetra/model"
import { afterEach, describe, expect, it } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { clientCatalog } from "../../../data/__tests__/support"
import { CatalogProvider } from "../../catalog"
import { FieldEditor } from "../field"

/*
 * Коли поле каже, що правку завершено. Журнал хоста — усе, що він почув, за
 * порядком: зайве завершення кликало б код форми на кожну літеру, пропущене
 * лишило б залежні значення старими. Посилання — у ref-field та ref-windows,
 * календар — у date-calendar.
 */

afterEach(cleanup)

const attr = (overrides: Partial<CatalogEntryAttribute>) =>
  catalogEntryAttribute({ name: "f", column: "f", ...overrides })
const NUMERIC = { type: "Numeric" as const, precision: 12, scale: 2 }
const ENUM = [
  { name: "Open", label: "open" },
  { name: "Closed", label: "closed" },
]

function mount(attribute: CatalogEntryAttribute, start: unknown = null) {
  const heard: unknown[][] = []
  function Host() {
    const [value, setValue] = useState(start)
    return createElement(FieldEditor, {
      attribute,
      value,
      onChange: (next: unknown, error?: CommandError, done?: boolean) => {
        heard.push([
          done === true ? "done" : "typed",
          next,
          ...(error === undefined ? [] : [error.reason]),
        ])
        setValue(next)
      },
      onCommit: () => void heard.push(["commit"]),
    })
  }
  const { container } = render(
    createElement(
      CatalogProvider,
      { catalog: { ...clientCatalog(), timezone: "Europe/Kyiv" } },
      createElement(Host)
    )
  )
  const input = container.querySelector<HTMLInputElement>(
    "input[data-field], textarea[data-field], button[data-field]"
  )!
  return { heard, input }
}
const type = (input: HTMLElement, value: string) =>
  void fireEvent.change(input, { target: { value } })
const leave = (input: HTMLElement) => void fireEvent.blur(input)
const enter = (input: HTMLElement, init: object = {}) =>
  void fireEvent.keyDown(input, { key: "Enter", ...init })

describe("рівно одне завершення на правку", () => {
  it.each<[string, Partial<CatalogEntryAttribute>, string, unknown, boolean]>([
    ["текст", { type: "String" }, "ab", "ab", true],
    ["код", { type: "String", autonumber: true }, "7", "7", true],
    ["ціле", { type: "Integer" }, "7", 7, true],
    ["дробове", NUMERIC, "7.5", "7.5", true],
    ["довгий текст", { type: "Text" }, "ab", "ab", false],
    ["дата", { type: "Date" }, "2026-12-25", "2026-12-25", true],
    [
      "дата з часом",
      { type: "DateTime" },
      "2026-12-25 10:00",
      "2026-12-25T08:00:00Z",
      true,
    ],
    [
      "день, якому час дасть сервер",
      { type: "DateTime", autotime: true },
      "2026-12-25",
      "2026-12-25",
      true,
    ],
  ])(
    "%s: вихід завершує, набір — ні",
    (_, overrides, typed, value, oneLine) => {
      const left = mount(attr(overrides))
      type(left.input, typed)
      expect(left.heard).toEqual([["typed", value]])
      leave(left.input)
      expect(left.heard).toEqual([["typed", value], ["commit"]])

      const entered = mount(attr(overrides))
      type(entered.input, typed)
      enter(entered.input)
      expect(entered.heard).toEqual([
        ["typed", value],
        ...(oneLine ? [["commit"]] : []),
      ])
    }
  )

  it("текст із переносом: Enter — новий рядок, завершує лише вихід", () => {
    const { heard, input } = mount(attr({ type: "String" }), "a\nb")
    enter(input)
    expect(heard).toEqual([])
    leave(input)
    expect(heard).toEqual([["commit"]])
  })

  it("прапорець і перелік завершують самою зміною", async () => {
    const flag = mount(attr({ type: "Boolean" }), false)
    fireEvent.click(flag.input)
    leave(flag.input)
    expect(flag.heard).toEqual([["done", true]])

    const list = mount(attr({ type: "Ref", enumValues: ENUM }))
    await act(async () => void fireEvent.click(list.input, { detail: 0 }))
    const option = await screen.findByRole("option", { name: "Closed" })
    await act(async () => void fireEvent.keyDown(option, { key: "Enter" }))
    leave(list.input)
    expect(list.heard).toEqual([["done", "Closed"]])
  })
})

describe("Enter у числі", () => {
  it("спершу судить межі: завершення йде після відмови, а не до неї", () => {
    const { heard, input } = mount(attr({ ...NUMERIC, positive: true }))
    type(input, "0")
    enter(input)
    expect(heard).toEqual([
      ["typed", "0"],
      ["typed", "0", "number-positive"],
      ["commit"],
    ])
  })

  it("вихід після Enter нічого не вводить удруге", () => {
    const { heard, input } = mount(attr(NUMERIC))
    type(input, "7")
    enter(input)
    leave(input)
    expect(heard).toEqual([["typed", "7"], ["commit"], ["commit"]])
  })
})

it.each([
  ["числі", NUMERIC],
  ["тексті", { type: "String" as const }],
  ["даті", { type: "Date" as const }],
])("Enter, що завершує набір IME, у %s правки не завершує", (_, overrides) => {
  const { heard, input } = mount(attr(overrides))
  type(input, "7")
  heard.length = 0
  enter(input, { isComposing: true })
  // Safari: подія вже після набору, з кодом 229
  enter(input, { keyCode: 229 })
  expect(heard).toEqual([])
})
