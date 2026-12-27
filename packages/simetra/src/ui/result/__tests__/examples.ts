import type { ResultCell, ResultTableProps } from "../types"

/*
 * Дві сторінки регістра: з посиланнями в кожному рядку й з рухами.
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

/** Рядки з посиланнями: відкрите, закрите й без цілі. */
export const stores: ResultTableProps = {
  label: "Sales by store",
  columns: [
    { id: "store", title: "Store", align: "start" },
    { id: "item", title: "Item", align: "start" },
    { id: "sold", title: "Sold", align: "end" },
  ],
  rows: [
    {
      key: "w-1",
      cells: [ref("Main store", "w-1"), ref("Nail", "g-1"), text("12.00")],
    },
    {
      key: "w-2",
      cells: [
        { type: "hiddenRef", id: "w-2" },
        { type: "empty" },
        text("5.00"),
      ],
    },
    {
      key: "s-3",
      cells: [
        { type: "ref", label: "s-3", target: null },
        ref("Screw", "g-2"),
        { type: "unknown" },
      ],
    },
  ],
  state: { type: "ready" },
  height: 480,
}

export const register: ResultTableProps = {
  label: "Movements",
  columns: [
    { id: "period", title: "Period", align: "start" },
    { id: "item", title: "Item", align: "start" },
    { id: "qty", title: "Quantity", align: "end" },
  ],
  rows: [
    {
      key: '["r-1",1]',
      cells: [
        text("2026-12-31 23:30"),
        ref("Nail", "g-1"),
        text("12345678901234567890.123456789"),
      ],
    },
    {
      key: '["r-2",1]',
      cells: [text("2026-12-31 10:00"), { type: "empty" }, text("0")],
    },
  ],
  state: { type: "ready" },
  height: 480,
}
