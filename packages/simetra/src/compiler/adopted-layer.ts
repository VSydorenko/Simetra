import type { GrantStmt, Node } from "libpg-query"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_OWNER_ROLES,
  isObjectTable,
  makeObjectName,
  quoteIdent,
  type PhysicalTable,
} from "simetra/model"
import { policy } from "./access-units"
import { qualified } from "./contracts"
import { compareStrings, diagnostic, type Diagnostic } from "./diagnostics"
import type { RenderedUnit } from "./mechanics-units"
import { ACT_CLAIM_SQL } from "./platform/names"
import {
  PUBLIC,
  WRITE_PRIVILEGES,
  defaultPrivilegeFacts,
  grantFacts,
  type DefaultPrivilegeFact,
  type GrantFact,
} from "./sql/grant-facts"
import { qualifiedName } from "./sql/identity"
import type { KindTables } from "./sql/kind-tables"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit, type VerbatimUnit } from "./sql/units"
import type { ParsedObject } from "./stages/files"

/**
 * Ролі, через які сесія дістає таблицю: запиту (користувач і гість — сесія може
 * нести `act` разом з ознакою гостя) і команд.
 */
const SESSION_ROLES: readonly string[] = [
  PROVIDER_API_ROLES.anonymous,
  PROVIDER_API_ROLES.user,
  PLATFORM_ROLES.command,
]

type AdoptedTable = Pick<PhysicalTable, "schema" | "name" | "rowLevelSecurity">

/**
 * The platform layer of an adopted table (`CustomTable`): every generated unit
 * the platform puts on it. The compiler emits the list, and a reader of a live
 * catalog takes it as the reference of what is not the application's, so a new
 * unit is added only here. Today it is one policy: a session with the `act`
 * claim (an agent) neither reads nor writes the table
 * (`docs/architecture/rights.md` "Act-as і закріплення"). Without row-level
 * security a policy does nothing, so such a table has no layer.
 */
export function adoptedLayer(
  table: AdoptedTable,
  parse: SqlParser
): RenderedUnit[] {
  if (table.rowLevelSecurity === "off") return []
  return [
    {
      ...generatedUnit(
        // Без `WITH CHECK`: Postgres бере `USING` і для нового рядка. Підзапит
        // не посилається на рядок, тож умова рахується раз на запит, а не
        // викликом на кожен рядок
        policy(
          makeObjectName(table.name, undefined, "agent"),
          table,
          "RESTRICTIVE",
          "ALL",
          SESSION_ROLES,
          { using: `(SELECT NOT ${ACT_CLAIM_SQL})` }
        ),
        table.schema,
        parse
      ),
      generator: "access",
    },
  ]
}

/** Шар кожної прийнятої таблиці моделі: одиниці з власником і модулем. */
export function buildAdoptedUnits(
  tables: readonly PhysicalTable[],
  kinds: Pick<KindTables, "declaredTables">,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  return adoptedTables(tables, kinds).flatMap((table) =>
    adoptedLayer(table, parse).map((unit) => ({
      ...unit,
      ownerObjectId: table.origin.objectId,
      module,
    }))
  )
}

const adoptedTables = (
  tables: readonly PhysicalTable[],
  kinds: Pick<KindTables, "declaredTables">
) =>
  tables
    .filter(isObjectTable)
    .filter((t) => kinds.declaredTables?.has(`${t.schema}.${t.name}`) === true)

/**
 * Прийнята таблиця з RLS `off`, яку дістає роль запиту чи роль команд: політика
 * межі на ній не діє, тож агент читав би її. Доступ — за дієвими привілеями
 * (`docs/architecture/rights.md` «Act-as і закріплення»). Клас ремонту: таку
 * теку пише зворотна генерація, а план і застосування її не приймають.
 */
export function checkAdoptedAccess(
  tables: readonly PhysicalTable[],
  kinds: Pick<KindTables, "declaredTables">,
  objects: readonly ParsedObject[],
  units: readonly VerbatimUnit[],
  parse: SqlParser
): Diagnostic[] {
  const open = adoptedTables(tables, kinds).filter(
    (t) => t.rowLevelSecurity === "off"
  )
  if (open.length === 0) return []
  const files = new Map(objects.map((o) => [o.id ?? "", o.file]))
  const grants = grantFacts(units, parse)
  const adp = defaultPrivilegeFacts(units)
  return open.flatMap((table) => {
    const grantees = accessGrantees(table, grants, adp)
    const reached = grantees.filter(
      (role) => role === PUBLIC || SESSION_ROLES.includes(role)
    )
    if (reached.length === 0) return []
    return [
      diagnostic(
        "customTable.rls-off-reachable",
        files.get(table.origin.objectId) ?? "",
        "/rowLevelSecurity",
        {
          schema: table.schema,
          name: table.name,
          table: qualifiedName(table.schema, table.name),
          roles: reached.join(", "),
          fix: accessFix(table, grantees),
          revoke: `REVOKE ALL ON TABLE ${qualified(table)} FROM ${granteeList(reached)};`,
        }
      ),
    ]
  })
}

/**
 * Готове виправлення в базі. Одна транзакція: сама RLS, без політики, забирає в
 * людей усі рядки. RLS закрила б таблицю кожному отримувачу гранту, зокрема
 * зовнішній ролі, тож політика називає їх усіх.
 */
function accessFix(table: AdoptedTable, grantees: readonly string[]): string {
  // `PUBLIC` решту ролей уже містить
  const to = grantees.includes(PUBLIC) ? PUBLIC : granteeList(grantees)
  const name = quoteIdent(makeObjectName(table.name, undefined, "access"))
  return [
    "BEGIN;",
    `ALTER TABLE ${qualified(table)} ENABLE ROW LEVEL SECURITY;`,
    `CREATE POLICY ${name} ON ${qualified(table)} AS PERMISSIVE FOR ALL TO ${to} USING (true) WITH CHECK (true);`,
    "COMMIT;",
  ].join(" ")
}

/** `PUBLIC` — ключове слово, а не ім'я ролі. */
const granteeList = (roles: readonly string[]) =>
  roles.map((role) => (role === PUBLIC ? PUBLIC : quoteIdent(role))).join(", ")

/** Привілеї, що відкривають рядки таблиці. */
const ACCESS_PRIVILEGES: readonly string[] = ["select", ...WRITE_PRIVILEGES]

/** Привілеї доступу, які називає перелік; порожній перелік чи `ALL` — усі. */
const accessOf = (names: readonly string[]): readonly string[] =>
  names.length === 0 || names.includes("all")
    ? ACCESS_PRIVILEGES
    : ACCESS_PRIVILEGES.filter((p) => names.includes(p))

/**
 * Хто, крім власника, читає чи пише таблицю: явний грант (на таблицю чи
 * колонки) і типові привілеї її схеми, доки їх не відкликано поіменно. Порядок
 * операторів не моделюється, тож явний грант перемагає відкликання: зайва
 * помилка безпечніша за пропуск. `privilegedRoles` тут не підходить: вона судить
 * функції й подання, де `PUBLIC` має право, доки його не відкликано, а на
 * таблицю `PUBLIC` типового права не має.
 */
function accessGrantees(
  table: AdoptedTable,
  grants: readonly GrantFact[],
  adp: readonly DefaultPrivilegeFact[]
): string[] {
  const key = `table|${qualifiedName(table.schema, table.name)}`
  const facts = grants.filter((f) => f.keys.includes(key))
  const access = (f: GrantFact) => accessOf(f.privileges.map((p) => p.name))
  const direct = facts
    .filter((f) => f.grant && access(f).length > 0)
    .flatMap((f) => [...f.roles])
  const revoked = (role: string) =>
    new Set(
      facts
        .filter(
          (f) =>
            !f.grant &&
            !f.optionOnly &&
            f.roles.has(role) &&
            // Відкликання на колонки привілею таблиці не прибирає
            !f.privileges.some((p) => p.columns)
        )
        .flatMap(access)
    )
  const byDefault = adp
    .filter(
      (f) => f.objtype === "OBJECT_TABLE" && f.schemas.includes(table.schema)
    )
    .flatMap((f) => {
      const given = accessOf(defaultPrivilegeNames(f))
      return f.grantees.filter((role) => {
        const taken = revoked(role)
        return given.some((privilege) => !taken.has(privilege))
      })
    })
  return [...new Set([...direct, ...byDefault])]
    .filter((role) => role !== PROVIDER_OWNER_ROLES)
    .sort(compareStrings)
}

function defaultPrivilegeNames({ unit }: DefaultPrivilegeFact): string[] {
  const { action } = (
    unit.tree as { AlterDefaultPrivilegesStmt: { action: GrantStmt } }
  ).AlterDefaultPrivilegesStmt
  return (action.privileges ?? []).map((node: Node) =>
    "AccessPriv" in node ? (node.AccessPriv.priv_name ?? "all") : "all"
  )
}
