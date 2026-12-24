import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  isObjectTable,
  makeObjectName,
  type PhysicalTable,
} from "simetra/model"
import { policy } from "./access-units"
import type { RenderedUnit } from "./mechanics-units"
import { ACT_CLAIM_SQL } from "./platform/names"
import type { KindTables } from "./sql/kind-tables"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"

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
