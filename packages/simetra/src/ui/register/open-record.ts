import { useState } from "react"
import { useNavigation } from "../navigation"
import {
  isPlainObject,
  keyColumnAttribute,
  sameFieldValue,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
} from "simetra/model"

/**
 * The value of a key attribute: a plain JSON one, a reference to one of several
 * objects as its type and key. A `bigint` goes as its decimal text.
 */
export type RegisterKeyValue =
  | string
  | number
  | boolean
  | null
  | { readonly type: string; readonly id: string }

/**
 * A record of a register to open in its form. `key` — a stored one: every
 * dimension and the period by the logical name, the scope when the row has it.
 * `initial` — a new one and the dimensions it starts with.
 */
export type RegisterRecord =
  | { readonly key: Readonly<Record<string, RegisterKeyValue>> }
  | { readonly initial: Readonly<Record<string, RegisterKeyValue>> }

type Values = Readonly<Record<string, unknown>>

/** The attributes that name one record of the register. */
export function recordKeyColumns(
  register: CatalogEntryRegister
): readonly CatalogEntryAttribute[] {
  const { columns, key } = register.records ?? { columns: [], key: [] }
  return columns.filter((column) =>
    key.some((one) => keyColumnAttribute(columns, one) === column)
  )
}

/** The value as a key carries it; `undefined` — it is not known. */
export function keyValueOf(value: unknown): RegisterKeyValue | undefined {
  if (typeof value === "bigint") return String(value)
  if (isPlainObject(value)) {
    const { type, id } = value
    return typeof type === "string" && typeof id === "string"
      ? { type, id }
      : undefined
  }
  return value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
    ? value
    : undefined
}

/**
 * The whole key of a record by the values of its row; `undefined` — a part of it
 * is not known, and a part of a key is not a record but a set of them.
 */
export function recordKeyOfValues(
  register: CatalogEntryRegister,
  values: Values
): Readonly<Record<string, RegisterKeyValue>> | undefined {
  const key: Record<string, RegisterKeyValue> = {}
  for (const { name, service } of recordKeyColumns(register)) {
    const value = keyValueOf(values[name])
    if (value !== undefined) key[name] = value
    // Носія скоупу рядок може не мати: його знає й сам екран.
    else if (service !== true) return undefined
  }
  return key
}

/**
 * Whether the values are those of the record with this key. By the value, not by
 * the text: the period of a key may have no fraction of a second.
 */
export const isRecordOf = (
  register: CatalogEntryRegister,
  key: Values,
  values: Values
): boolean =>
  recordKeyColumns(register).every(
    (column) =>
      key[column.name] === undefined ||
      (values[column.name] === undefined
        ? column.service === true
        : sameFieldValue(column, key[column.name], values[column.name]))
  )

/** Where the open record of a register stands. */
export interface RegisterRecordPlace {
  /** The record open in its form; `undefined` — none. */
  readonly opened: RegisterRecord | undefined
  /**
   * Opens the record, in the place of the one already open: its form is asked
   * first, as for any exit, and an answer of the user may keep it.
   */
  onOpen(this: void, record: RegisterRecord): void
  /** Closes the form at once: ask about unsaved values before. */
  onClose(this: void): void
}

/** The place `given` by the route, else one the host keeps itself. */
export function useOpenRecord(
  register: string,
  given: RegisterRecordPlace | undefined
): RegisterRecordPlace {
  // Разом із регістром: ключ одного регістра в іншому назвав би чужий запис.
  const [own, setOwn] = useState<{ register: string; opened: RegisterRecord }>()
  const { leave } = useNavigation()
  if (given !== undefined) return given
  const opened = own?.register === register ? own.opened : undefined
  return {
    opened,
    onOpen(next) {
      if (JSON.stringify(next) === JSON.stringify(opened)) return
      const open = () => setOwn({ register, opened: next })
      // Панель сторінки не закриває: інший рядок натискають і над набраним.
      if (opened === undefined) open()
      else leave(open)
    },
    // Лише свій: на місці закритого вже міг стати запис, який чекав збереження.
    onClose: () => setOwn((now) => (now?.opened === opened ? undefined : now)),
  }
}
