import {
  RIGHTS_COLUMNS,
  USER_PLATFORM_COLUMNS,
  ZERO_UUID,
  deletionMarkColumn,
  quoteIdent,
  type AttributeCase,
  type PhysicalSnapshot,
  type PhysicalTable,
  type StandardColumnDef,
} from "simetra/model"
import {
  qualified,
  type Contracts,
  type QualifiedName,
  type RightsLevelKey,
} from "../contracts"
import { sqlLiteral } from "../stages/model"
import { standardColumn } from "../standard-column"
import { sourceConditions } from "./functions"
import {
  hasServiceUsersTable,
  isServiceUserSql,
  serviceLevelFilter,
} from "./service-users"

type HolderContracts = Pick<
  Contracts,
  "membership" | "membershipSources" | "users"
>

function tableOf(
  physical: Pick<PhysicalSnapshot, "tables">,
  name: QualifiedName
): PhysicalTable {
  const found = physical.tables.find(
    (table) => table.schema === name.schema && table.name === name.name
  )
  if (found === undefined)
    throw new Error(`internal: missing rights table ${qualified(name)}`)
  return found
}

/**
 * Фільтр рівня службового користувача рядка джерела членства (Р-ПМ1-13):
 * рядок, відкинутий фільтром, не дає й носія. Колонку виду й таблицю факту
 * дає знімок, а не контракт: T2 рахує носіїв і над застосованою моделлю, де
 * таблиці факту ще могло не бути — тоді службовий рядок не дає нічого.
 */
function sourceFilter(
  contracts: HolderContracts,
  source: HolderContracts["membershipSources"][number],
  physical: Pick<PhysicalSnapshot, "tables">,
  attributeCase: AttributeCase
): string[] {
  const { users } = contracts
  if (users === undefined) return []
  const kind = standardColumn(
    tableOf(physical, users.table),
    USER_PLATFORM_COLUMNS.userKind,
    attributeCase
  ).name
  const filter = serviceLevelFilter(
    { table: users.table, keyColumn: users.keyColumn, kindColumn: kind },
    hasServiceUsersTable(physical),
    `m.${quoteIdent(source.user)}`,
    {
      scopeKindId: `${sqlLiteral(source.scopeKindId)}::uuid`,
      scope: `m.${quoteIdent(source.scope)}`,
    }
  )
  return filter === undefined ? [] : [filter]
}

/**
 * Return direct, active holder candidates so callers can apply their own role
 * set; `container` adds the assignment's container column for a per-container
 * count.
 */
export function effectiveHolderRows(
  catalog: { level: RightsLevelKey; assignments: { table: QualifiedName } },
  contracts: HolderContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  attributeCase: AttributeCase,
  options: { container?: boolean } = {}
): string {
  const table = tableOf(physical, catalog.assignments.table)
  const q = quoteIdent
  // Колонки — за визначенням реєстру в стилі проєкту.
  const a = (def: StandardColumnDef) =>
    `a.${q(standardColumn(table, def, attributeCase).name)}`
  const R = RIGHTS_COLUMNS
  const scope = table.columns.find(
    (column) => column.origin.scopeKindId !== undefined
  )?.name
  const member = contracts.membership.find(
    (value) =>
      catalog.level.level === "scope" &&
      value.scopeKindId === catalog.level.scopeKindId
  )
  const source = contracts.membershipSources.find(
    (value) =>
      catalog.level.level === "scope" &&
      value.scopeKindId === catalog.level.scopeKindId
  )
  if (
    catalog.level.level === "scope" &&
    member === undefined &&
    source === undefined
  ) {
    return `SELECT NULL::uuid AS scope, NULL::uuid AS actor, NULL::uuid AS archetype${options.container === true ? ", NULL::uuid AS container" : ""} WHERE false`
  }
  const actor =
    member !== undefined
      ? `m.${q(member.userColumn)}`
      : source !== undefined
        ? `m.${q(source.user)}`
        : a(R.subject)
  const join =
    member !== undefined
      ? `JOIN ${qualified(member.table)} m ON m.${q(member.keyColumn)} = ${a(R.subject)} AND m.${q(member.scopeColumn)} = a.${q(scope!)}`
      : source !== undefined
        ? `JOIN ${qualified(source.table)} m ON m.${q(source.member)} = ${a(R.subject)} AND m.${q(source.scope)} = a.${q(scope!)}${source.active === undefined ? "" : ` AND m.${q(source.active)} IS TRUE`}${[
            ...sourceConditions("m", source.where),
            ...sourceFilter(contracts, source, physical, attributeCase),
          ]
            .map((condition) => ` AND ${condition}`)
            .join("")}`
        : ""
  const valid =
    contracts.users === undefined
      ? ""
      : `JOIN ${qualified(contracts.users.table)} u ON u.${q(contracts.users.keyColumn)} = ${actor} AND NOT u.${q(contracts.users.invalidColumn)}`
  return [
    `SELECT ${scope === undefined ? `${sqlLiteral(ZERO_UUID)}::uuid` : `a.${q(scope)}`} AS scope, ${actor} AS actor, ${a(R.archetype)} AS archetype${options.container === true ? `, ${a(R.container)} AS container` : ""} FROM ${qualified(catalog.assignments.table)} a`,
    join,
    valid,
    `WHERE ${a(R.customRole)} IS NULL AND NOT ${a(deletionMarkColumn())} AND ${actor} IS NOT NULL`,
  ]
    .filter(Boolean)
    .join("\n")
}

/**
 * Effective non-service holder candidates of a rights level as
 * `SELECT scope, actor, archetype` (spec M9 §5.2, Р-ПМ1-3):
 * `effectiveHolderRows` without holders of a service user kind; an agent
 * counts. The one kind filter for every count of `fullAccess` holders —
 * `last-full-access`, both maintenance `holder-exists` checks and the deploy
 * plan check (rights spec Рх20); the archetype stays so that each caller
 * applies its own role set.
 */
export function nonServiceHolderRows(
  catalog: { level: RightsLevelKey; assignments: { table: QualifiedName } },
  contracts: HolderContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  attributeCase: AttributeCase
): string {
  const rows = effectiveHolderRows(catalog, contracts, physical, attributeCase)
  const { users } = contracts
  if (users === undefined) return rows
  // Колонка виду — зі знімка, а не з контракту: T2 судить і застосовану
  // модель, контракт якої колонки виду не несе.
  const kindColumn = standardColumn(
    tableOf(physical, users.table),
    USER_PLATFORM_COLUMNS.userKind,
    attributeCase
  ).name
  return `SELECT h.scope, h.actor, h.archetype FROM (${rows}) h WHERE NOT ${isServiceUserSql({ table: users.table, keyColumn: users.keyColumn, kindColumn }, "h.actor")}`
}
