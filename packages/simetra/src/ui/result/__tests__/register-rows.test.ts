import { expect, it, vi } from "vitest"
import type { RowView } from "simetra/data/react"
import { catalogIndex } from "simetra/model"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import {
  movementRows,
  narrowRow,
  registersOf,
  resultState,
  shownColumns,
  shownRefs,
} from "../register-rows"
import { SALES, STOCK } from "./movements.support"

const task = catalogEntry({ presentation: { attribute: "title" } })
const catalog = catalogIndex([task], [STOCK, SALES])
const options = { locale: "uk", timezone: "Europe/Kyiv" }

it("регістри документа — ті, чий реєстратор його називає", () => {
  expect(registersOf("Catalog.Task", catalog)).toEqual([STOCK, SALES])
  expect(registersOf("Catalog.Organization", catalog)).toEqual([])
})

it("колонки: вид руху, період, виміри, ресурси, реквізити; службових немає", () => {
  const names = (register: typeof STOCK) =>
    shownColumns(register).map(({ name }) => name)
  expect(names(STOCK)).toEqual([
    ...["movementType", "period", "goods", "quantity", "note"],
  ])
  // Оборотний регістр виду руху не має.
  expect(names(SALES)).toEqual(["period", "goods", "quantity", "note"])
  expect(shownRefs(shownColumns(STOCK), catalog)).toEqual(["goods"])
})

it("вузький рядок: вимір і ресурс; другий ресурс чи шоста колонка — таблиця гортається", () => {
  const columns = shownColumns(STOCK)
  expect(narrowRow(STOCK, columns)).toEqual({
    lead: "goods",
    value: "quantity",
  })
  expect(narrowRow(STOCK, [...columns, columns.at(-1)!])).toBeUndefined()
  const quantity = columns.find(({ name }) => name === "quantity")!
  expect(
    narrowRow(STOCK, [...columns.slice(1), { ...quantity, name: "amount" }])
  ).toBeUndefined()
})

const bolt = {
  ...{ key: "k", version: 1, values: { title: "Болт" }, state: "synced" },
  ...{ stale: false, staleFields: [], fields: {} },
} as RowView

it.each([
  ["Receipt", "Прихід", bolt, { type: "ref", label: "Болт", target: null }],
  ["Expense", "Витрата", null, { type: "hiddenRef", id: "k" }],
] as const)(
  "рух %s: назва виду, запис мовою, ціль",
  (type, named, ref, goods) => {
    const [row] = movementRows(
      STOCK,
      shownColumns(STOCK),
      [
        {
          key: "r",
          values: {
            movementType: type,
            period: "2026-12-25T09:00:00Z",
            goods: "k",
            quantity: "12345678901234567890.5",
            note: null,
          },
          refs: { goods: ref },
        },
      ],
      catalog,
      options
    )
    expect(row).toEqual({
      key: "r",
      groups: [],
      cells: [
        { type: "text", text: named },
        { type: "text", text: "25.12.2026 11:00" },
        goods,
        {
          type: "text",
          text: "12 345 678 901 234 567 890,500".replaceAll(" ", "\u00a0"),
        },
        { type: "empty" },
      ],
    })
  }
)

it("стан: закритий і несумісний вигляд не пропонує «Повторити»", () => {
  const refresh = vi.fn()
  const state = (view: object) =>
    resultState(
      { status: "ready", isStale: false, refresh, ...view },
      (key) => key
    )
  expect(state({})).toEqual({ type: "ready" })
  expect(state({ status: "refreshing" })).toEqual({ type: "reading" })
  expect(
    state({ status: "error", error: { code: "command.unavailable" } })
  ).toEqual({ type: "failed", message: "outcome.tryAgain", retry: refresh })
  expect(state({ status: "purged" })).toEqual({
    ...{ type: "failed", message: "state.purged" },
  })
  expect(state({ isStale: true })).toEqual({
    ...{ type: "failed", message: "app.updateRequired" },
  })
})
