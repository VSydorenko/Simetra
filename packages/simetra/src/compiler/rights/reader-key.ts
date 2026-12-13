import { PLATFORM_SCHEMA, type PhysicalTable } from "simetra/model"
import type { CompiledModel } from "../compile"
import type { SqlUnit } from "../sql/units"

// --- Ключ читача ---------------------------------------------------------

/**
 * Стабільний ключ одиниці: генератор + логічна роль. Платформна одиниця —
 * своя ідентичність (імена схеми `simetra` не залежать від фікстури);
 * одиниця таблиці — ім'я з таблицею, заміненою її роллю прав; дослівна —
 * її роль у контрактах (функція множини, функція виміру) чи ідентичність.
 */
export function readerKey(unit: SqlUnit, model: CompiledModel): string {
  if (unit.generator === undefined) {
    const role = appFunctionRole(model, unit)
    return `app:${role ?? unit.identity}`
  }
  if (unit.schema === PLATFORM_SCHEMA)
    return `${unit.generator}:${unit.identity.replace(`:${PLATFORM_SCHEMA}.`, ":")}`
  const table = ownerTable(unit, model)
  if (table === undefined) return `${unit.generator}:${unit.identity}`
  const role = tableRole(model, table)
  const [cls, rest] = splitIdentity(unit.identity)
  return `${unit.generator}:${cls}:${rest.replaceAll(table.name, `<${role}>`)}`
}

function splitIdentity(identity: string): [string, string] {
  const at = identity.indexOf(":")
  return [identity.slice(0, at), identity.slice(at + 1)]
}

/** Таблиця, чиє ім'я несе одиниця: найдовше ім'я таблиці схеми одиниці. */
function ownerTable(
  unit: SqlUnit,
  model: CompiledModel
): PhysicalTable | undefined {
  const rest = splitIdentity(unit.identity)[1]
  return model.physical.tables
    .filter(
      (t) =>
        t.schema === unit.schema &&
        (rest.startsWith(`${t.schema}.${t.name}_`) ||
          rest.startsWith(`${t.schema}.${t.name}.`))
    )
    .sort((a, b) => b.name.length - a.name.length)[0]
}

function tableRole(model: CompiledModel, table: PhysicalTable): string {
  const c = model.contracts
  const is = (q: { schema: string; name: string }) =>
    q.schema === table.schema && q.name === table.name
  if (c.membership.some((m) => is(m.table))) return "membership"
  const catalog = c.rightsCatalogs.find((r) => is(r.assignments.table))
  if (catalog !== undefined) return `${catalog.level.level}Assignments`
  if (c.membershipSources.some((s) => is(s.table))) return "membershipSource"
  if (c.assignmentSources.some((s) => is(s.table))) return "assignmentSource"
  if (c.users !== undefined && is(c.users.table)) return "users"
  return "table"
}

function appFunctionRole(
  model: CompiledModel,
  unit: { schema: string; name: string; class: string }
): string | undefined {
  if (unit.class !== "function") return undefined
  const is = (q: { schema: string; name: string }) =>
    q.schema === unit.schema && q.name === unit.name
  if (verbatimSetFunctions(model).some(is)) return "setFunction"
  if (
    model.contracts.accessDimensions.some(
      (d) => "function" in d.values && is(d.values.function)
    )
  )
    return "dimensionValues"
  return undefined
}

/** Дослівні функції множини видів скоупу: вид обирає не `"membership"`. */
export function verbatimSetFunctions(
  model: CompiledModel
): { schema: string; name: string }[] {
  return model.scopeKinds
    .filter((k) =>
      model.project.scopeKinds.some(
        (d) => d.id === k.id && typeof d.setFunction !== "string"
      )
    )
    .map((k) => k.setFunction)
}
