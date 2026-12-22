import { quoteIdent } from "simetra/model"
import { CURRENT_USER_FUNCTION } from "./platform/names"
import { qualifiedName } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import { externalSessionRoles } from "./sql/policy-functions"
import { generatedUnit, type SqlUnit, type VerbatimUnit } from "./sql/units"

/**
 * `USAGE` на `simetra` і `EXECUTE` на `current_user_id()` зовнішнім ролям,
 * чиї політики кличуть її прямо (`externalSessionRoles`): без них політика
 * падає з `42501`. Лише ця функція: решта схеми платформи зовнішній ролі
 * закрита.
 */
export function buildExternalSessionUnits(
  units: readonly VerbatimUnit[],
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const { schema, name } = CURRENT_USER_FUNCTION
  return externalSessionRoles(units, parse).flatMap((role) =>
    [
      `GRANT USAGE ON SCHEMA ${quoteIdent(schema)} TO ${quoteIdent(role)};`,
      `GRANT EXECUTE ON FUNCTION ${qualifiedName(schema, name)}() TO ${quoteIdent(role)};`,
    ].map((sql): SqlUnit => ({
      ...generatedUnit(sql, schema, parse),
      module,
      generator: "functionExecute",
    }))
  )
}
