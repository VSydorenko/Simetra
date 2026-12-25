import type { ResultCell, ResultTableProps } from "../types"

/*
 * Дані обох хостів: дерево звіту (спека звітів §5.5) і пласка сторінка регістра.
 */

export const text = (value: string): ResultCell => ({
  type: "text",
  text: value,
})
export const ref = (label: string, key: string): ResultCell => ({
  type: "ref",
  label,
  target: { object: "Catalog.Goods", key },
})

const main = ref("Main store", "w-1")
const closed: ResultCell = { type: "hiddenRef", id: "w-2" }
/** Корінь скоупу поза метаданими: відкрити нема чого. */
const root: ResultCell = { type: "ref", label: "s-3", target: null }
const numbers = [text("12.00"), text("8.33"), text("340.10")]

export const report: ResultTableProps = {
  label: "Sales by store",
  groupColumns: [
    { id: "f-store", title: "Store", align: "start" },
    { id: "f-item", title: "Item", align: "start" },
    { id: "f-batch", title: "Batch", align: "start" },
  ],
  columns: [
    { id: "m-sold", title: "Sold", align: "end" },
    { id: "m-returned", title: "Returned, %", align: "end" },
    { id: "m-cost", title: "Cost", align: "end" },
  ],
  rows: [
    {
      key: "total",
      groups: [],
      cells: [
        text("17.00"),
        text("5.88"),
        { type: "missing", reason: "notApplicable" },
      ],
    },
    { key: "w-1", groups: [main], cells: numbers },
    { key: "w-1/g-1", groups: [main, ref("Nail", "g-1")], cells: numbers },
    {
      key: "w-1/g-1/b-1",
      groups: [main, ref("Nail", "g-1"), text("B-1")],
      cells: numbers,
    },
    {
      key: "w-1/g-2",
      groups: [main, ref("Screw", "g-2")],
      cells: [
        text("0"),
        { type: "missing", reason: "undefined" },
        { type: "missing", reason: "none" },
      ],
    },
    {
      key: "w-2",
      groups: [closed],
      cells: [
        text("5.00"),
        text("0.00"),
        { type: "missing", reason: "unavailable" },
      ],
    },
    {
      key: "w-2/-",
      groups: [closed, { type: "empty" }],
      cells: [text("5.00"), text("0.00"), { type: "unknown" }],
    },
    { key: "s-3", groups: [root], cells: numbers },
  ],
  state: { type: "ready" },
  height: 480,
}

export const register: ResultTableProps = {
  label: "Movements",
  groupColumns: [],
  columns: [
    { id: "period", title: "Period", align: "start" },
    { id: "item", title: "Item", align: "start" },
    { id: "qty", title: "Quantity", align: "end" },
  ],
  rows: [
    {
      key: '["r-1",1]',
      groups: [],
      cells: [
        text("2026-12-31 23:30"),
        ref("Nail", "g-1"),
        text("12345678901234567890.123456789"),
      ],
    },
    {
      key: '["r-2",1]',
      groups: [],
      cells: [text("2026-12-31 10:00"), { type: "empty" }, text("0")],
    },
  ],
  state: { type: "ready" },
  height: 480,
}
