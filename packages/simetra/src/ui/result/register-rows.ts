import type { RowView, UseResultResult } from "simetra/data/react"
import { isUnknownValue } from "simetra/data"
import {
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type CatalogIndex,
} from "simetra/model"
import {
  consequenceText,
  offersReadRetry,
  resolveText,
  valueText,
  type MessageKey,
  type ValueTextOptions,
} from "simetra/ui/model"
import { refInclude } from "../fields"
import { refLabel } from "../fields/ref-label"
import type { ResultCell, ResultTableRow, ResultTableState } from "./types"

/*
 * Знімок `useResult` над рухами → готові клітинки `ResultTable`. Чисті функції:
 * вкладка документа й сторінка регістра показують той самий рух однаково.
 */

const ROLES = ["dimension", "resource", "attribute"] as const

const MOVEMENT_TYPES: Readonly<Record<string, MessageKey>> = {
  Receipt: "movements.receipt",
  Expense: "movements.expense",
}

/**
 * The standard column of the movements of a register. By the id, not by the
 * name: the naming style of the project changes the name.
 */
export function movementColumn(
  register: CatalogEntryRegister,
  logicalName: "recorder" | "movementType" | "period"
): CatalogEntryAttribute | undefined {
  const id = standardElementId(register.id, { logicalName })
  return register.movements?.columns.find((column) => column.id === id)
}

/** The registers the documents of `object` write movements to, in the order of the catalog. */
export function registersOf(
  object: string,
  catalog: CatalogIndex
): CatalogEntryRegister[] {
  return [...catalog.registerByRef.values()].filter((register) =>
    movementColumn(register, "recorder")?.pair?.targets.some(
      ({ object: target }) => `${target.kind}.${target.name}` === object
    )
  )
}

/**
 * What a person reads of a movement: its type, the period, the dimensions, the
 * resources, the attributes. The recorder, the line number and the activity
 * are not for reading.
 */
export function shownColumns(
  register: CatalogEntryRegister
): CatalogEntryAttribute[] {
  const role = new Map(register.fields.map(({ id, role }) => [id, role]))
  const own = register.movements?.columns.filter((c) => c.service !== true)
  return [
    movementColumn(register, "movementType"),
    movementColumn(register, "period"),
    ...ROLES.flatMap((one) =>
      (own ?? []).filter(({ id }) => id !== undefined && role.get(id) === one)
    ),
  ].filter((column) => column !== undefined)
}

/**
 * The two lines of a row on a phone: the first dimension and the resource, the
 * rest under them. `undefined` — a second resource or too many columns: without
 * their titles the values would say nothing, so the table scrolls.
 */
export function narrowRow(
  register: CatalogEntryRegister,
  columns: readonly CatalogEntryAttribute[]
): { readonly lead: string; readonly value: string } | undefined {
  const role = new Map(register.fields.map(({ id, role }) => [id, role]))
  const of = (one: (typeof ROLES)[number]) =>
    columns.filter(({ id }) => id !== undefined && role.get(id) === one)
  const [lead] = of("dimension")
  const [value, second] = of("resource")
  return lead === undefined ||
    value === undefined ||
    second !== undefined ||
    columns.length > NARROW_COLUMNS_MAX
    ? undefined
    : { lead: lead.name, value: value.name }
}

/** Дві колонки першої лінії й три під ними: стільки вміщує телефон. */
const NARROW_COLUMNS_MAX = 5

/** The `include` of the read: the references whose targets the catalog knows. */
export const shownRefs = (
  columns: readonly CatalogEntryAttribute[],
  catalog: CatalogIndex
): string[] =>
  refInclude(
    columns.map((attribute) => ({ name: attribute.name, attribute })),
    catalog
  )

/** One value as a ready cell; `ref` — the row the read brought, `null` — not visible. */
function cellOf(
  attribute: CatalogEntryAttribute,
  value: unknown,
  ref: RowView | null | undefined,
  catalog: CatalogIndex,
  options: ValueTextOptions
): ResultCell {
  const shown = valueText(attribute, value, options)
  switch (shown.type) {
    case "text":
    case "empty":
    case "unknown":
      return shown
    case "notInSlice":
      return { type: "text", text: resolveText("value.notInSlice", options) }
    case "object": {
      const { key } = shown
      const entry = catalog.byId.get(attribute.ref?.object ?? "")
      // Цілі приходять разом зі сторінкою: `null` — людина їх не бачить.
      if (ref === null || ref?.state === "hidden")
        return { type: "hiddenRef", id: key }
      const label =
        ref === undefined || entry === undefined
          ? key
          : refLabel(key, ref, entry)
      return { type: "ref", label, target: null }
    }
  }
}

/** The rows of a page of movements as the table shows them. */
export function movementRows(
  register: CatalogEntryRegister,
  columns: readonly CatalogEntryAttribute[],
  rows: UseResultResult["rows"],
  catalog: CatalogIndex,
  options: Omit<ValueTextOptions, "unknown">
): ResultTableRow[] {
  const type = movementColumn(register, "movementType")
  return rows.map(({ key, values, refs }) => ({
    key,
    groups: [],
    cells: columns.map((column) => {
      const value = values[column.name]
      const named = column === type ? MOVEMENT_TYPES[String(value)] : undefined
      return named === undefined
        ? cellOf(column, value, refs[column.name], catalog, {
            ...options,
            unknown: isUnknownValue(values, column.name),
          })
        : { type: "text", text: resolveText(named, options) }
    }),
  }))
}

/** The state of a result view as the table says it. */
export function resultState(
  view: Pick<UseResultResult, "status" | "error" | "isStale" | "refresh">,
  message: (
    key: MessageKey,
    params?: Readonly<Record<string, string>>
  ) => string
): ResultTableState {
  if (view.status === "purged")
    return { type: "failed", message: message("state.purged") }
  if (view.isStale)
    return { type: "failed", message: message("app.updateRequired") }
  if (view.status === "error") {
    const text = view.error && consequenceText(view.error)
    return {
      type: "failed",
      message: message(text?.key ?? "outcome.tryAgain", text?.params),
      ...(offersReadRetry(view) ? { retry: view.refresh } : {}),
    }
  }
  return { type: view.status === "ready" ? "ready" : "reading" }
}
