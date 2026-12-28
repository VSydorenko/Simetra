import type { CompiledModel } from "./compile"
import type { QualifiedName } from "./contracts"
import { periodCheckExpression } from "./record-period"
import { singletonColumn } from "simetra/model"

/**
 * What keeps the records of an information register apart, by the names stage 3
 * assigned: the UNIQUE of the record key and the CHECK of the period.
 */
export interface RegisterKeyContract {
  registerId: string
  table: QualifiedName
  /** Records are written by posting, not by a command. */
  subordinate: boolean
  /**
   * `columns` is empty for a register without a scope, dimensions and a period:
   * it keeps one record, by the key of its singleton column.
   */
  key?: { constraint: string; columns: string[] }
  period?: {
    column: string
    /** The CHECK that the moment is the start of its period. */
    constraint: string
    expression: string
    /** The same condition over a column that has another name yet. */
    on: (column: string) => string
    /** `periodicity` of the register, as the file writes it. */
    periodicity: string
    timezone: string
  }
}

/**
 * Регістри, чий ключ запису унікальний. Похідне від знімка, як
 * `folderContracts`: контракт регістра імен обмежень не перераховує.
 */
export function registerKeyContracts(
  model: Pick<CompiledModel, "objects" | "physical" | "contracts" | "project">
): RegisterKeyContract[] {
  return model.contracts.registers.flatMap((contract) => {
    const { recordKey, movements, registerId } = contract
    if (recordKey === undefined) return []
    const object = model.objects.find((o) => o.id === registerId)
    const table = model.physical.tables.find(
      (t) => t.schema === movements.schema && t.name === movements.name
    )
    if (object === undefined || table === undefined)
      throw new Error(`internal: register ${registerId} has no table`)
    // Без вимірів і періоду ключ незалежного регістра — первинний: колонка
    // скоупу або одинак.
    const placed =
      recordKey.length === 0 ? [singletonColumn().physicalName] : recordKey
    const unique = [
      ...table.uniques,
      ...(table.primaryKey === undefined ? [] : [table.primaryKey]),
    ].find(
      (u) =>
        u.columns.length === placed.length &&
        u.columns.every((c, i) => c === placed[i])
    )
    const { timezone } = model.project
    const data = object.data as { periodicity?: string; writeMode?: string }
    const period = recordKey.flatMap((column) => {
      const expression = periodCheckExpression(object, column, timezone)
      const check = table.checks.find((c) => c.expression === expression)
      return expression === undefined || check === undefined
        ? []
        : [
            {
              column,
              constraint: check.name,
              expression,
              on: (other: string) =>
                periodCheckExpression(object, other, timezone) ?? expression,
              periodicity: data.periodicity ?? "NonPeriodic",
              timezone,
            },
          ]
    })[0]
    return [
      {
        registerId,
        table: movements,
        subordinate: data.writeMode === "RecorderSubordinate",
        ...(unique === undefined
          ? {}
          : { key: { constraint: unique.name, columns: recordKey } }),
        ...(period === undefined ? {} : { period }),
      },
    ]
  })
}
