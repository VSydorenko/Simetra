import type { Node, RoleSpec } from "libpg-query"
import {
  canonicalize,
  platformTriggers,
  unitIdentity,
  withoutLocations,
  type CompiledModel,
  type SqlParser,
} from "simetra/compiler"
import {
  isObjectTable,
  KIND_REGISTRY,
  type CatalogModel,
  type CatalogUnit,
} from "simetra/model"
import type { EngineObjectRef } from "../engine"
import { tableKey } from "./table-key"
import { stringsOf } from "./type-guard"

/** Роль оператора; `PUBLIC` — `public`. */
export const roleName = (spec: RoleSpec): string =>
  spec.rolename ?? (spec.roletype ?? "").replace(/^ROLESPEC_/, "").toLowerCase()

/** Політика з дерева `CREATE POLICY`; без `TO` вона діє для `public`. */
export interface PolicyShape {
  /** Немає — оператор схеми не назвав. */
  schema?: string
  table: string
  name: string
  permissive: boolean
  command: string
  roles: string[]
  /** Дерева виразів без позицій, канонічним рядком: рівні — той самий вираз. */
  using?: string
  check?: string
}

const rolesOf = (roles: readonly Node[] | undefined): string[] =>
  (roles ?? []).flatMap((r) => ("RoleSpec" in r ? [roleName(r.RoleSpec)] : []))

const expression = (node: Node): string => canonicalize(withoutLocations(node))

export function policyShape(stmt: Node): PolicyShape | undefined {
  if (!("CreatePolicyStmt" in stmt)) return undefined
  const node = stmt.CreatePolicyStmt
  const roles = rolesOf(node.roles)
  return {
    schema: node.table?.schemaname,
    table: node.table?.relname ?? "",
    name: node.policy_name ?? "",
    permissive: node.permissive === true,
    command: node.cmd_name ?? "all",
    roles: roles.length === 0 ? ["public"] : roles,
    ...(node.qual === undefined ? {} : { using: expression(node.qual) }),
    ...(node.with_check === undefined
      ? {}
      : { check: expression(node.with_check) }),
  }
}

/** Ім'я об'єкта таблиці з `DROP POLICY` чи `DROP TRIGGER`. */
interface TableObject {
  schema: string
  table: string
  name: string
}

function droppedOn(object: Node): TableObject | undefined {
  const names = "List" in object ? stringsOf(object.List.items) : []
  const [schema, table, name] = names
  return names.length === 3 && schema && table && name
    ? { schema, table, name }
    : undefined
}

const unitOf = (
  model: CatalogModel,
  cls: "policy" | "trigger",
  at: TableObject
): CatalogUnit | undefined =>
  model.units.find(
    (u) =>
      u.class === cls &&
      u.identity === unitIdentity(cls, at.schema, at.table, at.name)
  )

/** Оператор одиниці; не розібрано — `undefined`, і зняття лишається послабленням. */
function statementOf(
  unit: CatalogUnit | undefined,
  parse: SqlParser
): Node | undefined {
  const parsed = unit === undefined ? undefined : parse(unit.sql)
  return parsed?.ok === true ? parsed.statements[0]?.stmt : undefined
}

/** Стани, з якими звіряють зняття тригера платформи. */
export interface OwnState {
  /** Останній застосований стан (каталог marker). */
  applied: CatalogModel
  desired: CatalogModel
  /** Ім'я кроку → ім'я `applied`, як у `foreignChanges`. */
  original: (ref: EngineObjectRef) => EngineObjectRef
  /**
   * Таблиці прийнятих об'єктів бажаної моделі (`tableKey`). Тригерів платформа
   * їм не дає, хоч факти прав їх читають: таблиця виду, що стала прийнятою,
   * губить запобіжники, а не потребу в них.
   */
  adopted: ReadonlySet<string>
}

/** Таблиці прийнятих об'єктів моделі: їхню форму описує файл, а не вид. */
export function adoptedTables(
  model: Pick<CompiledModel, "objects" | "physical">
): Set<string> {
  const declared = new Set(
    model.objects.filter((o) => KIND_REGISTRY[o.kind].declared).map((o) => o.id)
  )
  return new Set(
    model.physical.tables
      .filter((t) => isObjectTable(t) && declared.has(t.origin.objectId))
      .map((t) => tableKey(t.schema, t.name))
  )
}

const sharedCommand = (a: PolicyShape, b: PolicyShape): boolean =>
  a.command === "all" || b.command === "all" || a.command === b.command

const sharedRole = (a: PolicyShape, b: PolicyShape): boolean =>
  a.roles.includes("public") ||
  b.roles.includes("public") ||
  a.roles.some((r) => b.roles.includes(r))

/** `now` пропускає лише те, що вже пропускала `was`. */
const notWider = (now: PolicyShape, was: PolicyShape): boolean =>
  was.permissive &&
  now.command === was.command &&
  now.using === was.using &&
  now.check === was.check &&
  (was.roles.includes("public") ||
    now.roles.every((r) => was.roles.includes(r)))

/**
 * Чи зняття політики чи тригера нічого не послаблює (платформна спека §6.6).
 *
 * Дозвільна політика лише відкриває рядки, тож її зняття доступ звужує — доки
 * план не чіпає на тій самій таблиці іншої для спільної команди й ролі. Ширша
 * дозвільна:
 * пункт `access:` політик не судить, і вузьку мовчки замінила б ширша під
 * іншим іменем. Не ширша — та, чий вираз і ролі вже мала якась дозвільна
 * політика цілі на цій таблиці: дозвільні політики після плану відкривають
 * лише те, що вже відкривали.
 * Порівняння саме з усіма політиками цілі, а не лише зі знятою: з двох носіїв
 * `own_a` і `own_b` лишається `own` з виразом одного з них. Обмежувальна,
 * створена чи змінена, заважає завжди, хоч би з тим самим виразом: слабша
 * відкрила б рядки, а сама зміна дозволу не просить.
 *
 * Тригер — лише з реєстру `platformTriggers` з позначкою `dropIsHarmless`,
 * застосований платформою й відсутній у бажаній моделі, де таблиця лишається
 * таблицею виду. `stmts` — оператори всіх кроків плану: порядок кроків значення
 * не має.
 */
export function harmlessDrops(p: {
  stmts: readonly Node[]
  target: CatalogModel
  state: OwnState
  parse: SqlParser
}): (stmt: Node) => boolean {
  const { target, state, parse } = p
  const inTarget = (at: TableObject): PolicyShape | undefined => {
    const stmt = statementOf(unitOf(target, "policy", at), parse)
    return stmt === undefined ? undefined : policyShape(stmt)
  }
  const onTable = (
    policy: { schema?: string; table: string },
    at: { schema: string; table: string }
  ) =>
    policy.table === at.table &&
    (policy.schema === undefined || policy.schema === at.schema)

  /**
   * Політики таблиці, які план створює чи змінює; `undefined` — стан зміненої
   * невідомий. Поруч з новим станом — старий стан обмежувальної: та, що
   * звузила ролі чи команду, більше не стримує саме тих, кого стримувала.
   */
  const touched = (at: TableObject): (PolicyShape | undefined)[] =>
    p.stmts.flatMap((stmt) => {
      const created = policyShape(stmt)
      if (created !== undefined) {
        if (!onTable(created, at)) return []
        const was = inTarget({ ...at, name: created.name })
        return was?.permissive === false ? [created, was] : [created]
      }
      if (!("AlterPolicyStmt" in stmt)) return []
      const { table, policy_name, roles, qual, with_check } =
        stmt.AlterPolicyStmt
      const relation = {
        schema: table?.schemaname,
        table: table?.relname ?? "",
      }
      if (!onTable(relation, at)) return []
      const was = inTarget({ ...at, name: policy_name ?? "" })
      if (was === undefined) return [undefined]
      const to = rolesOf(roles)
      return [
        {
          ...was,
          roles: to.length === 0 ? was.roles : to,
          ...(qual === undefined ? {} : { using: expression(qual) }),
          ...(with_check === undefined
            ? {}
            : { check: expression(with_check) }),
        },
        ...(was.permissive ? [] : [was]),
      ]
    })

  const policyIsHarmless = (at: TableObject): boolean => {
    const dropped = inTarget(at)
    if (dropped?.permissive !== true) return false
    const before = target.units.flatMap((unit) => {
      const stmt =
        unit.class === "policy" ? statementOf(unit, parse) : undefined
      const shape = stmt === undefined ? undefined : policyShape(stmt)
      return shape !== undefined &&
        onTable({ ...shape, schema: shape.schema ?? unit.schema }, at)
        ? [shape]
        : []
    })
    return touched(at).every(
      (now) =>
        now !== undefined &&
        (!sharedCommand(now, dropped) ||
          !sharedRole(now, dropped) ||
          (now.permissive && before.some((was) => notWider(now, was))))
    )
  }

  const triggerIsHarmless = (at: TableObject): boolean => {
    const was = state.original({ kind: "trigger", ...at })
    if (
      state.adopted.has(tableKey(at.schema, at.table)) ||
      unitOf(state.desired, "trigger", at) !== undefined ||
      unitOf(state.applied, "trigger", {
        schema: was.schema,
        table: was.table ?? "",
        name: was.name,
      }) === undefined
    )
      return false
    const stmt = statementOf(unitOf(target, "trigger", at), parse)
    if (stmt === undefined || !("CreateTrigStmt" in stmt)) return false
    const fn = stringsOf(stmt.CreateTrigStmt.funcname)
    return platformTriggers({ schema: at.schema, name: at.table }).some(
      (t) =>
        t.dropIsHarmless &&
        t.trigger === at.name &&
        t.function.name === fn.at(-1) &&
        t.function.schema === (fn.at(-2) ?? at.schema)
    )
  }

  return (stmt) => {
    if (!("DropStmt" in stmt)) return false
    const { removeType, objects } = stmt.DropStmt
    const judge =
      removeType === "OBJECT_POLICY"
        ? policyIsHarmless
        : removeType === "OBJECT_TRIGGER"
          ? triggerIsHarmless
          : undefined
    return (
      judge !== undefined &&
      (objects ?? []).every((object) => {
        const at = droppedOn(object)
        return at !== undefined && judge(at)
      })
    )
  }
}
