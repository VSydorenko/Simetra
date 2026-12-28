import { useMemo } from "react"
import type { CatalogEntryRegister } from "simetra/model"
import { momentPeriodText, valueText } from "simetra/ui/model"
import { useCatalogIndex, useTimeZone } from "../catalog"
import { isObjectRef, type FieldColumn } from "../fields"
import { useTextOptions, useTexts } from "../messages"
import { useRecordTitles } from "../record-title"
import { recorderOf, standardColumn, stepOf } from "./register-columns"

type Values = Readonly<Record<string, unknown>>

/** The words that tell one record of a register from the others. */
export interface RecordName {
  /** One value: the title of what it refers to, else its text. */
  value(this: void, column: FieldColumn, values: Values): string
  /** The dimensions, then the period: «Nail 80 mm, 27.12.2026». */
  key(this: void, values: Values): string
  /** {@link RecordName.key} and the resources: «…, 41.50». */
  whole(this: void, values: Values): string
}

/**
 * Names the records of a register by the titles of what they refer to, never by
 * a key. `shown` — every record the screen may name: their titles are read
 * ahead.
 */
export function useRecordName(
  register: CatalogEntryRegister,
  columns: readonly FieldColumn[],
  shown: readonly (Values | undefined)[]
): RecordName {
  const catalog = useCatalogIndex()
  const { message, title } = useTexts()
  const options = useTextOptions()
  const timezone = useTimeZone()
  const { period, dimensions, resources, named } = useMemo(() => {
    const role = new Map(register.fields.map(({ id, role }) => [id, role]))
    const of = (one: string) =>
      columns.filter(({ attribute: { id } }) => role.get(id) === one)
    const [dimensions, resources] = [of("dimension"), of("resource")]
    return {
      ...{ dimensions, resources },
      period: columns.filter(
        ({ name }) => name === standardColumn(register, "period")?.name
      ),
      // Пару поле форми теж називає звідси, хоч вона й не в назві запису.
      named: new Set([
        ...dimensions,
        ...resources,
        ...columns.filter(({ attribute }) => attribute.pair !== undefined),
      ]),
    }
  }, [register, columns])

  const targetOf = (
    { attribute, name }: FieldColumn,
    values: Values
  ): { object: string; id: string } | undefined => {
    const value = values[name]
    if (attribute.pair !== undefined) return recorderOf(value)
    const entry = isObjectRef(attribute)
      ? catalog.byId.get(attribute.ref!.object)
      : undefined
    return entry === undefined || typeof value !== "string"
      ? undefined
      : { object: `${entry.kind}.${entry.name}`, id: value }
  }
  const keys = new Map<string, Set<string>>()
  for (const values of shown)
    for (const column of named) {
      const target = values && targetOf(column, values)
      if (target !== undefined)
        keys.set(
          target.object,
          (keys.get(target.object) ?? new Set()).add(target.id)
        )
    }
  const titleOf = useRecordTitles(
    [...keys].map(([object, ids]) => ({ object, keys: [...ids] }))
  )

  const textOf = (column: FieldColumn, values: Values): string => {
    const { attribute, name } = column
    const value = values[name]
    const target = targetOf(column, values)
    if (target !== undefined) {
      const read = catalog.byRef.has(target.object)
        ? titleOf(target.object, target.id)
        : undefined
      if (read?.state === "named") return read.text
      // Ключ людині нічого не каже.
      return message(
        read?.state === "reading" ? "state.loading" : "value.hiddenRef"
      )
    }
    const step = stepOf(register)
    if (
      period.includes(column) &&
      step !== undefined &&
      typeof value === "string"
    )
      return momentPeriodText(value, step, { ...options, timezone })
    const text = valueText(attribute, value, {
      ...{ ...options, timezone },
      unknown: value === undefined,
    })
    if (text.type === "text") return text.text
    return message(
      text.type === "empty"
        ? "value.empty"
        : text.type === "unknown"
          ? "value.unknown"
          : "value.hiddenRef"
    )
  }
  const list = (among: readonly FieldColumn[], values: Values) =>
    among.map((column) => textOf(column, values))
  return {
    value: textOf,
    key: (values) => list([...dimensions, ...period], values).join(", "),
    whole: (values) =>
      [
        ...list([...dimensions, ...period], values),
        // Одне число саме каже, що воно; з кількох кожному потрібна назва.
        ...list(resources, values).map((text, i) => {
          const { name, attribute } = resources[i]!
          return resources.length === 1
            ? text
            : `${title(
                `catalog.${register.kind}.${register.name}.${name}`,
                attribute.title,
                name
              )}: ${text}`
        }),
      ].join(", "),
  }
}
