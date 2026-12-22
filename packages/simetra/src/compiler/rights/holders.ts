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
import { RIGHTS_FUNCTIONS, sourceConditions } from "./functions"
import {
  hasServiceUsersTable,
  isMachineUserSql,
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
 * Holder kind policies (`docs/architecture/rights-administration.md` «Носії»):
 * which user kinds a count of holders leaves out, as a predicate on the
 * holder's actor. A closed table — every caller of `holderRows` names its
 * policy, there is no default.
 */
const HOLDER_POLICIES = {
  all: undefined,
  nonService: isServiceUserSql,
  // Принципал-машина ключів не видає (спека ключів §5.3): крадіжка
  // її ключа дала б ключі всіх принципалів рівня. Системний виконавець —
  // код host-а, а не ключ ззовні, — лишається.
  keyIssuer: isMachineUserSql,
} as const satisfies Record<
  string,
  | ((users: Parameters<typeof isServiceUserSql>[0], actor: string) => string)
  | undefined
>

export type HolderPolicy = keyof typeof HOLDER_POLICIES

type PolicyUsers = Parameters<typeof isServiceUserSql>[0]

/**
 * The policy `policy` as a predicate on the actor `actor` (an SQL
 * expression): the one owner of the kind rule for a caller that holds holder
 * rows already judged by kind elsewhere (the actor snapshot counts holders
 * under `all`). `true` for a policy that leaves nobody out or without Users.
 */
export function holderPolicyAdmits(
  policy: HolderPolicy,
  users: PolicyUsers | undefined,
  actor: string
): string {
  const excluded = HOLDER_POLICIES[policy]
  return excluded === undefined || users === undefined
    ? "true"
    : `NOT ${excluded(users, actor)}`
}

/**
 * The slice of `holderRows`: `fullAccess` keeps holders of a `fullAccess`
 * role of the level as `SELECT scope, actor`; `container` adds the
 * assignment's container column for a per-container count. Without either —
 * `SELECT scope, actor, archetype`, so that the caller applies its own role
 * set.
 */
export type HolderSlice =
  | { fullAccess: true; container?: never }
  | { fullAccess?: never; container?: boolean }

type HolderCatalog = {
  level: RightsLevelKey
  assignments: { table: QualifiedName }
}

/**
 * Direct, active holders of a rights level
 * (`docs/architecture/rights-administration.md` «Носії») under the kind policy
 * `policy` — the one builder of holder rows for the guards, the snapshot, the
 * deploy plan and the maintenance tool.
 */
export function holderRows(
  policy: HolderPolicy,
  slice: HolderSlice,
  catalog: HolderCatalog,
  contracts: HolderContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  attributeCase: AttributeCase
): string {
  const container = slice.container === true
  const base = directHolderRows(
    catalog,
    contracts,
    physical,
    attributeCase,
    container
  )
  const { users } = contracts
  // Колонка виду — зі знімка, а не з контракту: T2 судить і застосовану
  // модель, контракт якої колонки виду не несе.
  const rows =
    HOLDER_POLICIES[policy] === undefined || users === undefined
      ? base
      : `SELECT h.scope, h.actor, h.archetype${container ? ", h.container" : ""} FROM (${base}) h WHERE ${holderPolicyAdmits(
          policy,
          {
            table: users.table,
            keyColumn: users.keyColumn,
            kindColumn: standardColumn(
              tableOf(physical, users.table),
              USER_PLATFORM_COLUMNS.userKind,
              attributeCase
            ).name,
          },
          "h.actor"
        )}`
  return slice.fullAccess === true ? fullAccessOf(catalog, rows) : rows
}

/**
 * Holder candidates `rows` (`SELECT scope, actor, archetype`) whose archetype
 * is a `fullAccess` role of the level, as `SELECT scope, actor`.
 */
function fullAccessOf(catalog: HolderCatalog, rows: string): string {
  return `SELECT h.scope, h.actor FROM (${rows}) h JOIN ${qualified(RIGHTS_FUNCTIONS.fullAccessRoles)}() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM ${catalog.level.level === "scope" ? `${sqlLiteral(catalog.level.scopeKindId)}::uuid` : "NULL::uuid"}`
}

/** Прямі активні кандидати в носії всіх видів — основа кожної політики. */
function directHolderRows(
  catalog: HolderCatalog,
  contracts: HolderContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  attributeCase: AttributeCase,
  container: boolean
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
    return `SELECT NULL::uuid AS scope, NULL::uuid AS actor, NULL::uuid AS archetype${container ? ", NULL::uuid AS container" : ""} WHERE false`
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
    `SELECT ${scope === undefined ? `${sqlLiteral(ZERO_UUID)}::uuid` : `a.${q(scope)}`} AS scope, ${actor} AS actor, ${a(R.archetype)} AS archetype${container ? `, ${a(R.container)} AS container` : ""} FROM ${qualified(catalog.assignments.table)} a`,
    join,
    valid,
    `WHERE ${a(R.customRole)} IS NULL AND NOT ${a(deletionMarkColumn())} AND ${actor} IS NOT NULL`,
  ]
    .filter(Boolean)
    .join("\n")
}
