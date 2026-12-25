import {
  COMMAND_CORE_ERRORS,
  KIND_REGISTRY,
  isObjectTable,
  quoteIdent,
  type AttributeCase,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import { platformBeforeTriggerName } from "./before-trigger-names"
import type { QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import { ifThen, indent } from "./plpgsql-text"
import { definerTrigger } from "./rights/definer"
import { executeGrants } from "./sql/execute-grants"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import type { ParsedObject } from "./stages/files"
import { standardColumn } from "./standard-column"
import { sqlLiteral } from "./stages/model"

/**
 * Імена тригера версії формату тіла: рядковий `BEFORE` у групі платформи перед
 * `simetra_touch`, тож відмовлений запис не бере версії. Функція — у схемі
 * таблиці з іменем тригера.
 */
export function bodyFormatNames(table: QualifiedName): {
  row: string
  fn: QualifiedName
} {
  const row = platformBeforeTriggerName(table.name, "simetra_format")
  return { row, fn: { schema: table.schema, name: row } }
}

/** Основна таблиця об'єкта з фактом `bodyFormat`. */
export interface BodyFormatTable {
  table: ObjectTable
  /** Фізична колонка тіла. */
  column: string
  /** Ключ версії формату в тілі. */
  key: string
}

/** Таблиці, чия роль тримає версію формату тіла (факт реєстру видів). */
export function bodyFormatTables(
  physical: Pick<PhysicalSnapshot, "tables">,
  objects: readonly ParsedObject[],
  attributeCase: AttributeCase
): BodyFormatTable[] {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  return physical.tables
    .flatMap((table): BodyFormatTable[] => {
      if (
        !isObjectTable(table) ||
        table.origin.tabularSectionId !== undefined ||
        table.origin.part !== undefined
      )
        return []
      const object = byId.get(table.origin.objectId)
      if (object === undefined) return []
      const kind = KIND_REGISTRY[object.kind]
      const fact = kind.bodyFormat?.(object.data)
      if (fact === undefined) return []
      const def = kind
        .standardColumns(object.data, undefined)
        .find((d) => d.logicalName === fact.bodyColumn)
      if (def === undefined)
        throw new Error(
          `internal: ${object.name} has no standard column ${fact.bodyColumn}`
        )
      return [
        {
          table,
          column: standardColumn(table, def, attributeCase).name,
          key: fact.formatKey,
        },
      ]
    })
    .sort(
      (a, b) =>
        compareStrings(a.table.schema, b.table.schema) ||
        compareStrings(a.table.name, b.table.name)
    )
}

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

/**
 * Тригер версії формату тіла: старіший клієнт не перезаписує тіло новішого
 * формату. Інваріант бази для будь-якого автора, тож тригер є незалежно від
 * функцій прав. `SECURITY DEFINER` з порожнім `search_path`, `EXECUTE` —
 * нікому: тригер спрацьовує без права виконання (платформна спека §6.7).
 */
export function buildBodyFormatUnits(
  physical: PhysicalSnapshot,
  objects: readonly ParsedObject[],
  attributeCase: AttributeCase,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  return bodyFormatTables(physical, objects, attributeCase)
    .flatMap((entry) => {
      const { table } = entry
      const names = bodyFormatNames(table)
      return [
        definerTrigger(names.fn, bodyFormatBody(entry), { rowSecurity: "off" }),
        ...executeGrants(`${relation(names.fn)}()`, []),
        `CREATE TRIGGER ${q(names.row)} BEFORE UPDATE ON ${relation(table)} FOR EACH ROW EXECUTE FUNCTION ${relation(names.fn)}();`,
      ].map((sql): SqlUnit => ({
        ...generatedUnit(sql, table.schema, parse),
        ownerObjectId: table.origin.objectId,
        module,
        generator: "mechanics",
      }))
    })
    .sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Судиться лише змінене тіло: назву й позначку можна змінити, не чіпаючи його.
 * Версії порівнюються як `jsonb`, а не числом після приведення: порівняння не
 * кидає на жодному типі, числа звіряє як числа, а відсутній ключ дає `NULL` —
 * відмову. Значення іншого типу, яке `jsonb` ставить вище за число, відмовляє
 * `CHECK` колонки.
 */
function bodyFormatBody({ column, key }: BodyFormatTable): string {
  const E = COMMAND_CORE_ERRORS.invalid
  const refuse = `RAISE EXCEPTION USING ERRCODE = '${E.errcode}', MESSAGE = '${E.message}', DETAIL = ${sqlLiteral(E.formatOlder)};`
  const body = (row: "NEW" | "OLD") => `${row}.${q(column)}`
  const format = (row: "NEW" | "OLD") => `(${body(row)} -> ${sqlLiteral(key)})`
  return [
    "BEGIN",
    ...indent([
      ...ifThen(
        `${body("NEW")} IS DISTINCT FROM ${body("OLD")} AND (${format("NEW")} >= ${format("OLD")}) IS NOT TRUE`,
        [refuse]
      ),
      "RETURN NEW;",
    ]),
    "END",
  ].join("\n")
}
