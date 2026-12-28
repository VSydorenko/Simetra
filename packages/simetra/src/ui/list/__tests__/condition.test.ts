// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import type { CatalogEntryAttribute } from "simetra/model"
import { afterEach, expect, it, vi } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import type { FieldColumn } from "../../fields"
import { inZone } from "../../fields/__tests__/zone.support"
import { MessagesProvider } from "../../messages"
import { ConditionForm } from "../condition-form"
import { ConditionText } from "../condition-text"
import type { ListCondition } from "../list-address"

afterEach(cleanup)

const column = (overrides: Partial<CatalogEntryAttribute>): FieldColumn => ({
  name: "f",
  attribute: catalogEntryAttribute({ name: "f", column: "f", ...overrides }),
})
const AMOUNT = column({ type: "Numeric", precision: 12, scale: 2 })

const inUkrainian = (child: ReactNode) =>
  render(inZone(createElement(MessagesProvider, { locale: "uk" }, child)))

it.each<[string, FieldColumn, ListCondition, string]>([
  ["число", AMOUNT, { from: "75000.00" }, "Від 75\u00a0000,00"],
  [
    "дні дати з часом",
    column({ type: "DateTime" }),
    { from: "2026-12-01", to: "2026-12-25" },
    "01.12.2026 – 25.12.2026",
  ],
  [
    "перелік",
    column({
      type: "Ref",
      enumValues: [{ name: "Open", label: "open", title: { uk: "Відкрито" } }],
    }),
    { in: ["Open"] },
    "Відкрито",
  ],
  [
    "усе, крім",
    column({
      type: "Ref",
      enumValues: [{ name: "Open", label: "open", title: { uk: "Відкрито" } }],
    }),
    { except: ["Open"] },
    "крім Відкрито",
  ],
])(
  "мітка умови — той самий запис, що в списку: %s",
  (_, of, condition, text) => {
    const { container } = inUkrainian(
      createElement(ConditionText, { column: of, condition, rowScope: null })
    )
    expect(container.textContent).toBe(text)
  }
)

// Умова йде в адресу: там канонічне значення, а не запис мовою.
it("межа числа показана мовою, а застосована — канонічна", () => {
  const onApply = vi.fn()
  const { container } = inUkrainian(
    createElement(ConditionForm, {
      columns: [AMOUNT],
      titleOf: () => "Сума",
      filter: new Map([["f", { from: "75000.00" }]]),
      rowScope: null,
      onApply,
    })
  )
  const from = screen.getByLabelText<HTMLInputElement>("Від")
  expect(from.value).toBe("75\u00a0000,00")
  fireEvent.change(from, { target: { value: "1 234,5" } })
  fireEvent.submit(container.querySelector("form")!)
  expect(onApply).toHaveBeenCalledWith("f", { from: "1234.5" })
})

// Від'ємну кількість не запишеш, але шукати її можна.
it("умова меж реквізиту не судить", () => {
  const onApply = vi.fn()
  const { container } = inUkrainian(
    createElement(ConditionForm, {
      columns: [
        column({ type: "Numeric", precision: 12, scale: 2, positive: true }),
      ],
      titleOf: () => "Сума",
      filter: new Map([["f", { from: "1.00" }]]),
      rowScope: null,
      onApply,
    })
  )
  const from = screen.getByLabelText<HTMLInputElement>("Від")
  fireEvent.change(from, { target: { value: "-5" } })
  fireEvent.blur(from)
  fireEvent.submit(container.querySelector("form")!)
  expect(onApply).toHaveBeenCalledWith("f", { from: "-5" })
})

it("чинне «крім» форма відкриває з вибраним, а зміна виду його не губить", async () => {
  const onApply = vi.fn()
  const status = column({
    type: "Ref",
    enumValues: [
      { name: "Open", label: "open", title: { uk: "Відкрито" } },
      { name: "Closed", label: "closed", title: { uk: "Закрито" } },
    ],
  })
  const { container } = inUkrainian(
    createElement(ConditionForm, {
      columns: [status],
      titleOf: () => "Стан",
      filter: new Map([["f", { except: ["Open"] }]]),
      rowScope: null,
      onApply,
    })
  )
  const form = container.querySelector("form")!
  fireEvent.submit(form)
  expect(onApply).toHaveBeenLastCalledWith("f", { except: ["Open"] })
  fireEvent.click(screen.getByRole("combobox", { name: "Умова" }))
  const option = await screen.findByRole("option", { name: "одне з" })
  fireEvent.pointerDown(option, { pointerType: "mouse" })
  fireEvent.click(option)
  fireEvent.submit(form)
  expect(onApply).toHaveBeenLastCalledWith("f", { in: ["Open"] })
})
