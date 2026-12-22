import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { PLATFORM_ROLES, PROVIDER_API_ROLES } from "simetra/model"
import { scopeSetSelect } from "../access-units"
import { compareStrings } from "../diagnostics"
import { buildExplainUnits } from "../rights/explain-units"
import { RIGHTS_FUNCTIONS } from "../rights/functions"
import { hasEmptySearchPath, routineLanguage } from "../sql/closed-forms"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { withoutLocations, type SqlUnit } from "../sql/units"
import {
  BULLETIN_TABLE,
  HOURS_TABLES,
  LANGUAGES_TABLE,
  ORG_KIND_ID,
  PROJECT_FILE,
  REGION_DIMENSION_ID,
  TASK_FILE,
  adoptedSourcesDomain,
  compiledPolicyDomain,
  globalConstant,
  languagesLayer,
  policyDomain,
  regionDimension,
  snapshotSourcesDomain,
  writeRoles,
} from "./fixtures/rights"
import { pinnedSettingsClause } from "../sql/head-settings"

const F = RIGHTS_FUNCTIONS
const FN = F.explain.name
const P = (name: string) => `${FN}.${name}`
const ZERO = "00000000-0000-0000-0000-000000000000"
const CURRENT = "(SELECT simetra.current_user_id())"

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

function compiled(result: Awaited<ReturnType<typeof compile>>): CompiledModel {
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const explainUnits = (model: CompiledModel) =>
  model.sqlUnits.filter((u) => u.generator === "rightsExplain")

function explainFunction(model: CompiledModel): SqlUnit {
  const found = explainUnits(model).filter((u) => u.class === "function")
  expect(found).toHaveLength(1)
  return found[0]!
}

interface Select {
  op?: string
  larg?: Select
  rarg?: Select
  targetList?: { ResTarget: { name?: string; val: unknown } }[]
  fromClause?: unknown[]
  whereClause?: unknown
}

const selectOf = (node: unknown): Select =>
  (node as { SelectStmt?: Select }).SelectStmt ?? (node as Select)

/** Гілки `UNION ALL` запиту зліва направо. */
function unionArms(node: unknown): Select[] {
  const select = selectOf(node)
  if (select.op === undefined || select.op === "SETOP_NONE") return [select]
  return [...unionArms(select.larg), ...unionArms(select.rarg)]
}

function tree(sql: string): unknown {
  const parsed = parse(sql)
  if (!parsed.ok) throw new Error(`expected SQL does not parse: ${sql}`)
  expect(parsed.statements).toHaveLength(1)
  return withoutLocations(parsed.statements[0]!.stmt)
}

const exprTree = (sql: string): unknown =>
  selectOf(tree(`SELECT ${sql}`)).targetList![0]!.ResTarget.val

/** Дерево тіла функції без позицій. */
function bodyTree(unit: SqlUnit): unknown {
  const create = (
    unit.tree as {
      CreateFunctionStmt: {
        options: {
          DefElem: {
            defname: string
            arg: { List?: { items: { String: { sval: string } }[] } }
          }
        }[]
      }
    }
  ).CreateFunctionStmt
  const body = create.options.find((o) => o.DefElem.defname === "as")!.DefElem
    .arg.List!.items[0]!.String.sval
  return tree(body)
}

/** Кон'юнкти умови `WHERE`. */
function conjuncts(where: unknown): unknown[] {
  const bool = (where as { BoolExpr?: { boolop: string; args: unknown[] } })
    .BoolExpr
  return bool?.boolop === "AND_EXPR" ? bool.args : [where]
}

/** Гілка об'єкта з міткою `label` — за першим кон'юнктом її `WHERE`. */
function branchOf(model: CompiledModel, label: string): Select | undefined {
  const label_ = exprTree(`${P("p_object")} = '${label}'`)
  const found = unionArms(bodyTree(explainFunction(model))).filter(
    (arm) =>
      JSON.stringify(conjuncts(arm.whereClause)[0]) === JSON.stringify(label_)
  )
  expect(found.length).toBeLessThanOrEqual(1)
  return found[0]
}

/** Мітки об'єктів, для яких тіло має гілку. */
const branchLabels = (model: CompiledModel) =>
  unionArms(bodyTree(explainFunction(model))).map((arm) => {
    const first = conjuncts(arm.whereClause)[0] as {
      A_Expr: { rexpr: { A_Const: { sval: { sval: string } } } }
    }
    return first.A_Expr.rexpr.A_Const.sval.sval
  })

/** Таблиця гілки — `FROM <таблиця> r`. */
const tableOf = (branch: Select) =>
  (
    branch.fromClause![0] as {
      JoinExpr: { larg: { RangeVar: { relname: string } } }
    }
  ).JoinExpr.larg.RangeVar.relname

/**
 * Вираз рядка пояснення для викликача: `p_user` → поточний користувач,
 * права `granted` → `caller_granted`, варіанти `_of` → функції множини
 * політики, які читає RLS: зі знімком актора вони судять знімком.
 * Множина членства виду — `_member_scopes` виду з контракту. Підстановка — на
 * дереві.
 */
function asCaller(node: unknown, model: CompiledModel): unknown {
  const userRef = JSON.stringify(exprTree(P("p_user")))
  const current = exprTree(CURRENT)
  const publicOf: Record<string, (args: unknown[]) => unknown> = {
    [F.membersOf.name]: (args) => call(F.myMembers, args),
    [F.dimensionValuesOf.name]: (args) => call(F.dimensionValues, args),
    [F.visibleUsersOf.name]: () => call(F.visibleUsers, []),
    [F.scopeSetOf.name]: ([kind]) => {
      const id = (
        kind as { TypeCast: { arg: { A_Const: { sval: { sval: string } } } } }
      ).TypeCast.arg.A_Const.sval.sval
      const set = model.contracts.membership.find(
        (m) => m.scopeKindId === id
      )!.setFunction!
      return call(set, [])
    },
  }
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (typeof value !== "object" || value === null) return value
    if (JSON.stringify(value) === userRef) return current
    const node = value as Record<string, unknown>
    if (node.relname === "granted")
      return { ...node, relname: "caller_granted" }
    const fn = node.FuncCall as
      { funcname: { String: { sval: string } }[]; args?: unknown[] } | undefined
    const variant = fn?.funcname.at(-1)?.String.sval
    if (fn !== undefined && variant !== undefined && variant in publicOf)
      return publicOf[variant]!((fn.args ?? []).slice(1).map(walk))
    return Object.fromEntries(
      Object.entries(node).map(([key, child]) => [key, walk(child)])
    )
  }
  return walk(node)
}

/** Виклик функції як вузол дерева. */
function call(fn: { schema: string; name: string }, args: unknown[]): unknown {
  const node = exprTree(`${fn.schema}.${fn.name}()`) as {
    FuncCall: Record<string, unknown>
  }
  return {
    FuncCall: { ...node.FuncCall, ...(args.length > 0 ? { args } : {}) },
  }
}

interface Row {
  policy: string
  kind: string
  extent: string | null
  hasRight: unknown
  carrierMatch: unknown
  roles: unknown
}

/** Стала цілі: `'x'::text` чи `NULL::text`. */
function constant(node: unknown): string | null {
  const cast = (node as { TypeCast?: { arg: unknown } }).TypeCast
  if (cast !== undefined) return constant(cast.arg)
  const value = (
    node as { A_Const: { isnull?: boolean; sval?: { sval: string } } }
  ).A_Const
  return value.isnull === true ? null : value.sval!.sval
}

/**
 * Збіг носія рядка `public_read` об'єкта `simetra_user` (#318): `p_user` —
 * дійсний користувач, як `current_user_id()` у політиці.
 */
function validUser(model: CompiledModel): unknown {
  return exprTree(validUserSql(model))
}

function validUserSql(model: CompiledModel): string {
  const users = model.contracts.users!
  const key = users.keyColumn
  return `(SELECT u.${key} FROM public.${users.table.name} u WHERE u.${key} = ${P("p_user")} AND NOT u.${users.invalidColumn}) IS NOT NULL`
}

/**
 * Пояснення над контрактами доступу, де `Task` має умову публікації:
 * контракт зібрано вручну: `Task` у фікстурі — Document, а Document не може
 * мати умовну форму (`rights.public-read-published-kind`); генератор той самий.
 */
function withPublishedTask(domain: CompiledModel): CompiledModel {
  const units = buildExplainUnits(
    {
      ...domain.contracts,
      scopeSetFunctions: [],
      // policyDomain має вид `org`, тож читач закріплення є, як у компіляції.
      pinReader: true,
      access: domain.contracts.access.map((a) =>
        a.table.name === "task"
          ? { ...a, published: { column: "published", mark: "deletion_mark" } }
          : a
      ),
      kindLabels: new Map(
        domain.contracts.rights.map((c) => [c.objectId, c.kindLabel])
      ),
    },
    domain.physical,
    domain.project.name,
    parse
  )
  return { ...domain, sqlUnits: units }
}

const PUBLISHED_ROW = "r.published AND NOT r.deletion_mark"
const TASK_MEMBER = `EXISTS (SELECT 1 FROM simetra.rights_scopes_of(${P("p_user")}) s WHERE s.scope_kind_id = '${ORG_KIND_ID}'::uuid AND s.scope = r.org_id)`

/** Рядки пояснення гілки — гілки підзапиту `CROSS JOIN LATERAL (…) e`. */
function rowsOf(branch: Select): Row[] {
  // Гілка повертає лише колонки рядків пояснення, а не колонки рядка об'єкта.
  expect(branch.targetList).toEqual(
    selectOf(
      tree(
        "SELECT e.policy, e.kind, e.extent, e.has_right, e.carrier_match, e.roles"
      )
    ).targetList
  )
  const join = (branch.fromClause![0] as { JoinExpr: { rarg: unknown } })
    .JoinExpr
  const lateral = (
    join.rarg as { RangeSubselect: { lateral: boolean; subquery: unknown } }
  ).RangeSubselect
  expect(lateral.lateral).toBe(true)
  return unionArms(lateral.subquery).map((arm) => {
    const value = (name: string) =>
      arm.targetList!.find((t) => t.ResTarget.name === name)!.ResTarget.val
    expect(arm.targetList!.map((t) => t.ResTarget.name)).toEqual([
      "policy",
      "kind",
      "extent",
      "has_right",
      "carrier_match",
      "roles",
    ])
    return {
      policy: constant(value("policy"))!,
      kind: constant(value("kind"))!,
      extent: constant(value("extent")),
      hasRight: value("has_right"),
      carrierMatch: value("carrier_match"),
      roles: value("roles"),
    }
  })
}

function rowNamed(rows: Row[], policy: string): Row {
  const found = rows.filter((r) => r.policy === policy)
  expect(found).toHaveLength(1)
  return found[0]!
}

/**
 * Політики `SELECT` таблиці, які застосовуються до ролі запиту користувача:
 * (ім'я, `permissive`/`restrictive`) — те, що пояснення мусить назвати.
 */
function selectPolicies(model: CompiledModel, table: string): string[][] {
  const user = PROVIDER_API_ROLES.user
  return model.sqlUnits
    .filter((u) => u.generator === "access" && u.class === "policy")
    .map(
      (u) =>
        (
          u.tree as {
            CreatePolicyStmt: {
              policy_name: string
              table: { relname: string }
              cmd_name: string
              permissive?: boolean
              roles: { RoleSpec: { rolename?: string } }[]
            }
          }
        ).CreatePolicyStmt
    )
    .filter(
      (p) =>
        p.table.relname === table &&
        p.cmd_name === "select" &&
        p.roles.some((r) => r.RoleSpec.rolename === user)
    )
    .map((p) => [
      p.policy_name,
      p.permissive === true ? "permissive" : "restrictive",
    ])
    .sort((a, b) => compareStrings(a.join(), b.join()))
}

const explained = (rows: Row[]) =>
  rows
    .map((r) => [r.policy, r.kind])
    .sort((a, b) => compareStrings(a.join(), b.join()))

/** Права `p_user` у формі предиката: той самий фільтр у `has_right` і `roles`. */
const granted = (filter: string) => ({
  hasRight: exprTree(`EXISTS (SELECT 1 FROM granted g WHERE ${filter})`),
  roles: exprTree(
    `ARRAY(SELECT DISTINCT x.role FROM granted g CROSS JOIN LATERAL (VALUES (g.role_id), (g.custom_role)) AS x(role) WHERE ${filter} AND x.role IS NOT NULL ORDER BY x.role)`
  ),
})

const right = (label: string, extent: string, dimension = "NULL") =>
  `g.object = '${label}' AND g.action = 'read' AND g.extent = '${extent}' AND g.dimension_id IS NOT DISTINCT FROM ${dimension}`

/** Значення колонки рядка ∈ множини `set` — строго TRUE чи FALSE. */
const member = (set: string, column: string) =>
  `EXISTS (SELECT 1 FROM ${set} AS v(value) WHERE v.value = r.${column})`

/**
 * Гейт аналізу запиту (вид, скоуп): пара `administerRights` на кожному
 * довіднику призначень домену — глобальному й `org`.
 */
// Глобальна рука — лише без закріплення (Р-F1-7): фікстура має вид `org`.
const gate = (kind: string, scope: string) =>
  [
    `(EXISTS (SELECT 1 FROM simetra.rights_mine('administerRights', 'global_role_assignments') g WHERE g.action = 'administerRights' AND g.object = 'global_role_assignments' AND ${kind} = '${ZERO}'::uuid AND ${scope} = '${ZERO}'::uuid AND (SELECT simetra.current_pin()) IS NULL AND g.level = 'global')`,
    `EXISTS (SELECT 1 FROM simetra.rights_mine('administerRights', 'org_role_assignments') g WHERE g.action = 'administerRights' AND g.object = 'org_role_assignments' AND ${kind} = '${ORG_KIND_ID}'::uuid AND g.level = 'scope' AND g.level_id = '${ORG_KIND_ID}'::uuid AND g.scope = ${scope}))`,
  ].join(" OR ")

const REGION = `'${REGION_DIMENSION_ID}'::uuid`
const NO_ROLES_SQL = "'{}'::uuid[]"

let NO_ROLES: unknown
let TRUE: unknown
beforeAll(() => {
  NO_ROLES = exprTree(NO_ROLES_SQL)
  TRUE = exprTree("TRUE")
})

describe("rights_explain", () => {
  let model: CompiledModel
  beforeAll(async () => {
    model = compiled(await compile(policyDomain()))
  })

  it("is an analysis function: definer, sql, executed by the user and command roles", () => {
    const unit = explainFunction(model)
    expect(unit.identity).toBe(
      "function:simetra.rights_explain(text,uuid,uuid)"
    )
    expect(routineLanguage(unit.tree as never)).toBe("sql")
    expect(hasEmptySearchPath(unit.tree as never)).toBe(true)
    expect(unit.sql).toContain("STABLE SECURITY DEFINER")
    expect(unit.sql).toContain(
      "RETURNS TABLE (policy text, kind text, extent text, has_right boolean, carrier_match boolean, roles uuid[])"
    )
    const grants = explainUnits(model)
      .filter((u) => u.class !== "function")
      .map((u) => u.sql)
      .sort()
    const target = "FUNCTION simetra.rights_explain(text, uuid, uuid)"
    expect(grants).toEqual(
      [
        `REVOKE EXECUTE ON ${target} FROM PUBLIC;`,
        `REVOKE EXECUTE ON ${target} FROM ${PROVIDER_API_ROLES.anonymous};`,
        `GRANT EXECUTE ON ${target} TO ${PROVIDER_API_ROLES.user};`,
        `GRANT EXECUTE ON ${target} TO ${PLATFORM_ROLES.command};`,
      ].sort()
    )
  })

  it("names every read policy of each explained object's main table, and only them", () => {
    // `docs/architecture/rights.md` «Функції прав»: рядок на кожен предикат
    // читання й рядок межі — рівно політики `SELECT` основної таблиці, що діють
    // на роль запиту користувача.
    const labels = branchLabels(model)
    expect(labels).toContain("task")
    expect(labels).toContain("users")
    for (const label of labels) {
      const branch = branchOf(model, label)!
      expect(explained(rowsOf(branch)), label).toEqual(
        selectPolicies(model, tableOf(branch))
      )
    }
  })

  it("a public read object without a rights contract gets its public_read branch", async () => {
    // `docs/architecture/rights.md` «Функції прав»: політику `<t>_public_read`
    // `buildAccessUnits` ставить і без контракту прав — її рядок видно кожному,
    // тож і пояснення є. Кожен вид з RLS нині має обсяги прав, тож об'єкт без
    // контракту — ті самі контракти домену без контракту прав `Bulletin`.
    const domain = compiled(await compile(policyDomain(writeRoles())))
    const bulletin = domain.contracts.rights.find(
      (c) => c.kindLabel === BULLETIN_TABLE
    )!
    const units = buildExplainUnits(
      {
        ...domain.contracts,
        scopeSetFunctions: [],
        pinReader: true,
        rights: domain.contracts.rights.filter((c) => c !== bulletin),
        access: domain.contracts.access.map((a) =>
          a.objectId === bulletin.objectId ? { ...a, rights: undefined } : a
        ),
        kindLabels: new Map(
          domain.contracts.rights.map((c) => [c.objectId, c.kindLabel])
        ),
      },
      domain.physical,
      domain.project.name,
      parse
    )
    const written = { ...domain, sqlUnits: units }
    const branch = branchOf(written, BULLETIN_TABLE)!
    expect(rowsOf(branch)).toEqual([
      {
        policy: `${BULLETIN_TABLE}_public_read`,
        kind: "permissive",
        extent: null,
        hasRight: TRUE,
        carrierMatch: validUser(domain),
        roles: NO_ROLES,
      },
    ])
    expect(explained(rowsOf(branch))).toEqual(
      selectPolicies(domain, BULLETIN_TABLE)
    )
    // Гейт лишається (довідник скоуплений — гейт `org` зі скоупом рядка);
    // `p_user` мусить належати скоупу рядка, бо `carrier_match` — його
    // дійсність (#318).
    expect(conjuncts(branch.whereClause)).toEqual(
      [
        `${P("p_object")} = '${BULLETIN_TABLE}'`,
        `r.id = ${P("p_row")}`,
        gate(`'${ORG_KIND_ID}'::uuid`, "r.org_id"),
        `EXISTS (SELECT 1 FROM simetra.rights_scopes_of(${P("p_user")}) s WHERE s.scope_kind_id = '${ORG_KIND_ID}'::uuid AND s.scope = r.org_id)`,
        // Видимість викликачу — та сама умова дійсного користувача (#318).
        "(TRUE AND (SELECT simetra.current_user_id()) IS NOT NULL)",
      ].map(exprTree)
    )
  })

  it("explains only a row the caller sees: the same rows for the current user under the RLS rule", () => {
    // `docs/architecture/rights.md` «Функції прав»: та сама побудова рядків,
    // але для `current_user_id()` і його прав (`caller_granted`) — RESTRICTIVE
    // через AND, PERMISSIVE через OR.
    const branch = branchOf(model, "task")!
    const scope = model.contracts.access.find(
      (a) => a.table.name === "task"
    )!.scope!
    const caller = rowsOf(branch).map((r) => ({
      ...r,
      hasRight: asCaller(r.hasRight, model),
      // Межа тенанта викликача — запит межі RLS (`scopeSetSelect`), а не
      // варіант `_of` з поточним користувачем: пояснення й RLS судять одну межу.
      carrierMatch:
        r.policy === "task_scope_read"
          ? exprTree(member(`(${scopeSetSelect(scope)})`, scope.carrier))
          : asCaller(r.carrierMatch, model),
    }))
    // `WHERE` складає кон'юнкти через AND, тож межі викликача — окремі
    // кон'юнкти після членства `p_user`, далі OR предикатів.
    const visibility = conjuncts(branch.whereClause).slice(4)
    expect(visibility).toEqual([
      ...caller
        .filter((r) => r.kind === "restrictive")
        .map((r) => r.carrierMatch),
      {
        BoolExpr: {
          boolop: "OR_EXPR",
          args: caller
            .filter((r) => r.kind === "permissive")
            .map((r) => ({
              BoolExpr: {
                boolop: "AND_EXPR",
                args: [r.hasRight, r.carrierMatch],
              },
            })),
        },
      },
    ])
    const text = JSON.stringify(visibility)
    expect(text).not.toContain('"p_user"')
    // Викликача судять функції множини політики, а не варіанти `_of`.
    expect(text).not.toMatch(/_of"/)
    expect(text).toContain(`"${F.myMembers.name}"`)
  })

  it("the task branch: gate of the row's scope, p_user a member of it, the row by key", () => {
    // Гейт — вид скоупу об'єкта й скоуп рядка; `p_user` мусить належати
    // скоупу рядка, інакше порожньо
    // (`docs/architecture/rights-administration.md` «Аналіз прав»).
    expect(conjuncts(branchOf(model, "task")!.whereClause).slice(0, 4)).toEqual(
      [
        `${P("p_object")} = 'task'`,
        `r.id = ${P("p_row")}`,
        gate(`'${ORG_KIND_ID}'::uuid`, "r.org_id"),
        `EXISTS (SELECT 1 FROM simetra.rights_scopes_of(${P("p_user")}) s WHERE s.scope_kind_id = '${ORG_KIND_ID}'::uuid AND s.scope = r.org_id)`,
      ].map(exprTree)
    )
  })

  it("the task rows: has_right by the extent form, carrier_match from the _of sets", () => {
    const rows = rowsOf(branchOf(model, "task")!)
    const boundary = rowNamed(rows, "task_scope_read")
    expect(boundary).toEqual({
      policy: "task_scope_read",
      kind: "restrictive",
      extent: null,
      hasRight: TRUE,
      carrierMatch: exprTree(
        member(
          `simetra.rights_scope_set_of(${P("p_user")}, '${ORG_KIND_ID}'::uuid)`,
          "org_id"
        )
      ),
      roles: NO_ROLES,
    })
    const scope = "g.level = 'scope' AND g.scope = r.org_id"
    const container = "g.level = 'container' AND g.container = r.project_id"
    const own = exprTree(
      member(
        `simetra.rights_members_of(${P("p_user")}, '${ORG_KIND_ID}'::uuid)`,
        "assignee_id"
      )
    )
    const region = exprTree(
      member(
        `simetra.rights_dimension_values_of(${P("p_user")}, ${REGION})`,
        "region_id"
      )
    )
    const expected: [string, string, string, unknown][] = [
      ["task_read_any", "any", `${scope} AND ${right("task", "any")}`, TRUE],
      ["task_read_own", "own", `${scope} AND ${right("task", "own")}`, own],
      [
        "task_read_region",
        "dimension",
        `${scope} AND ${right("task", "dimension", REGION)}`,
        region,
      ],
      [
        "task_read_in_project_any",
        "any",
        `${container} AND ${right("task", "any")}`,
        TRUE,
      ],
      [
        "task_read_in_project_own",
        "own",
        `${container} AND ${right("task", "own")}`,
        own,
      ],
      [
        "task_read_in_project_region",
        "dimension",
        `${container} AND ${right("task", "dimension", REGION)}`,
        region,
      ],
    ]
    for (const [policy, extent, filter, carrier] of expected) {
      expect(rowNamed(rows, policy), policy).toEqual({
        policy,
        kind: "permissive",
        extent,
        ...granted(filter),
        carrierMatch: carrier,
      })
    }
  })

  it("the users branch: global gate, visible users boundary, unscoped has_right", () => {
    const users = model.contracts.users!
    const key = users.keyColumn
    const branch = branchOf(model, "users")!
    expect(conjuncts(branch.whereClause).slice(0, 3)).toEqual(
      [
        `${P("p_object")} = 'users'`,
        `r.${key} = ${P("p_row")}`,
        gate(`'${ZERO}'::uuid`, `'${ZERO}'::uuid`),
      ].map(exprTree)
    )
    const rows = rowsOf(branch)
    expect(rowNamed(rows, "users_scope_read")).toEqual({
      policy: "users_scope_read",
      kind: "restrictive",
      extent: null,
      hasRight: TRUE,
      carrierMatch: exprTree(
        member(`simetra.rights_visible_users_of(${P("p_user")})`, key)
      ),
      roles: NO_ROLES,
    })
    // Носій на «Користувачів» — сам `p_user`, лише дійсний (як
    // `current_user_id()`); недійсний — FALSE, а не NULL.
    expect(rowNamed(rows, "users_read_own")).toEqual({
      policy: "users_read_own",
      kind: "permissive",
      extent: "own",
      ...granted(`g.level <> 'container' AND ${right("users", "own")}`),
      carrierMatch: exprTree(
        `COALESCE(r.${key} = (SELECT u.${key} FROM public.${users.table.name} u WHERE u.${key} = ${P("p_user")} AND NOT u.${users.invalidColumn}), FALSE)`
      ),
    })
  })

  it("a verbatim dimension function is known only for the current user", async () => {
    // `docs/architecture/rights.md` «Відомі обмеження»: множина дослівної
    // функції для іншого користувача невідома — NULL; для себе — та сама
    // функція, що в політиці.
    const verbatim = compiled(
      await compiledPolicyDomain(
        {
          "sql/public/region-ids.sql": `CREATE FUNCTION public.region_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinnedSettingsClause()} AS $$ SELECT r.id FROM public.region r $$;`,
        },
        [
          {
            [PROJECT_FILE]: {
              accessDimensions: [
                {
                  ...regionDimension(),
                  values: { function: { name: "region_ids" } },
                },
              ],
            },
          },
        ]
      )
    )
    expect(
      rowNamed(rowsOf(branchOf(verbatim, "task")!), "task_read_region")
        .carrierMatch
    ).toEqual(
      exprTree(
        `CASE WHEN ${P("p_user")} = ${CURRENT} THEN ${member(`simetra.rights_dimension_values(${REGION})`, "region_id")} ELSE NULL END`
      )
    )
  })

  it("the container row: read_as_container is not a grant, p_user's match is the live _of variant", () => {
    // Спека прав контейнера §1: ім'я рядка — ім'я політики; збіг `p_user` —
    // живий варіант `_of`, викликача — функція фактів, як у RLS.
    const held = `EXISTS (SELECT 1 FROM simetra.rights_container_held('project') h WHERE h.container = r.id)`
    const heldOf = `EXISTS (SELECT 1 FROM simetra.rights_container_held_of(${P("p_user")}, 'project') h WHERE h.container = r.id)`
    expect(
      rowNamed(rowsOf(branchOf(model, "project")!), "project_read_as_container")
    ).toEqual({
      policy: "project_read_as_container",
      kind: "permissive",
      extent: null,
      hasRight: TRUE,
      carrierMatch: exprTree(heldOf),
      roles: NO_ROLES,
    })
    // Видимість викликачу — той самий збіг без `CASE`.
    expect(conjuncts(branchOf(model, "project")!.whereClause).at(-1)).toEqual(
      expect.objectContaining({
        BoolExpr: expect.objectContaining({
          args: expect.arrayContaining([
            {
              BoolExpr: {
                boolop: "AND_EXPR",
                args: [TRUE, exprTree(held)],
              },
            },
          ]),
        }),
      })
    )
  })

  it("a verbatim scope set function is known only for the current user", async () => {
    // Р-F1-3: для себе — закрита обгортка межі RLS, а не функція проєкту
    // напряму: та несе закріплення, функція проєкту — ні.
    const adopted = compiled(await compile(adoptedSourcesDomain()))
    const scope = adopted.contracts.access.find(
      (a) => a.table.name === "task"
    )!.scope!
    // Для себе — межа RLS поточного користувача (`scopeSetSelect`): закрита
    // обгортка й умова рівня факту службового актора (спека М9 §5.2).
    expect(scope.scopeKindId).toBe(ORG_KIND_ID)
    const set = `(SELECT s.scope FROM simetra.rights_scope_set('${ORG_KIND_ID}'::uuid) AS s(scope) WHERE simetra.rights_service_scope('${ORG_KIND_ID}'::uuid, s.scope))`
    expect(
      rowNamed(rowsOf(branchOf(adopted, "task")!), "task_scope_read")
        .carrierMatch
    ).toEqual(
      exprTree(
        `CASE WHEN ${P("p_user")} = ${CURRENT} THEN ${member(set, "org_id")} ELSE NULL END`
      )
    )
  })

  it("a public read object: one public_read row, no boundary, the membership check of p_user", async () => {
    // `docs/architecture/rights.md` «Функції прав»: рядок `publicRead` видно
    // кожному, але `carrier_match` `simetra_user` — дійсність `p_user` (#318),
    // тож `p_user` мусить належати скоупу рядка, як для об'єкта без
    // `publicRead`; гейт лишається.
    const open = compiled(
      await compile(
        policyDomain({ [TASK_FILE]: { publicRead: "authenticated" } })
      )
    )
    const branch = branchOf(open, "task")!
    expect(rowsOf(branch)).toEqual([
      {
        policy: "task_public_read",
        kind: "permissive",
        extent: null,
        hasRight: TRUE,
        carrierMatch: validUser(open),
        roles: NO_ROLES,
      },
    ])
    const where = conjuncts(branch.whereClause)
    expect(where).toHaveLength(5)
    expect(where[3]).toEqual(
      exprTree(
        `EXISTS (SELECT 1 FROM simetra.rights_scopes_of(${P("p_user")}) s WHERE s.scope_kind_id = '${ORG_KIND_ID}'::uuid AND s.scope = r.org_id)`
      )
    )
    expect(where[4]).toEqual(
      exprTree("(TRUE AND (SELECT simetra.current_user_id()) IS NOT NULL)")
    )
  })

  // Р-D1-6: рядок `public_read` — будівник для `p_user`, `scope_read` — лівий
  // диз'юнкт умов рядка OR межа, рядки прав — як без `publicRead`.
  describe("a conditional public read object", () => {
    const boundary = member(
      `simetra.rights_scope_set_of(${P("p_user")}, '${ORG_KIND_ID}'::uuid)`,
      "org_id"
    )
    const readRows = () =>
      rowsOf(branchOf(model, "task")!).filter((r) =>
        r.policy.startsWith("task_read_")
      )

    it("anon: the rows, and outside the row's scope only the public_read row of a published row", async () => {
      const open = compiled(
        await compile(policyDomain({ [TASK_FILE]: { publicRead: "anon" } }))
      )
      const branch = branchOf(withPublishedTask(open), "task")!
      expect(readRows().length).toBeGreaterThan(0)
      expect(rowsOf(branch)).toEqual([
        {
          policy: "task_scope_read",
          kind: "restrictive",
          extent: null,
          hasRight: TRUE,
          carrierMatch: exprTree(`(${PUBLISHED_ROW}) OR ${boundary}`),
          roles: NO_ROLES,
        },
        {
          policy: "task_public_read",
          kind: "permissive",
          extent: null,
          hasRight: TRUE,
          carrierMatch: exprTree(PUBLISHED_ROW),
          roles: NO_ROLES,
        },
        ...readRows(),
      ])
      expect(conjuncts(branch.whereClause)[3]).toEqual(
        exprTree(
          `(${TASK_MEMBER} OR (${PUBLISHED_ROW} AND e.policy = 'task_public_read'))`
        )
      )
    })

    it("authenticated with current_user_id(): validUser of p_user, and p_user always in the row's scope", async () => {
      const open = compiled(
        await compile(
          policyDomain({ [TASK_FILE]: { publicRead: "authenticated" } })
        )
      )
      const branch = branchOf(withPublishedTask(open), "task")!
      const rows = rowsOf(branch)
      // Лівий диз'юнкт межі — без `validUser`, як у політиці.
      expect(rowNamed(rows, "task_scope_read").carrierMatch).toEqual(
        exprTree(`(${PUBLISHED_ROW}) OR ${boundary}`)
      )
      expect(rowNamed(rows, "task_public_read").carrierMatch).toEqual(
        exprTree(`${PUBLISHED_ROW} AND ${validUserSql(open)}`)
      )
      expect(rows.slice(2)).toEqual(readRows())
      expect(conjuncts(branch.whereClause)[3]).toEqual(exprTree(TASK_MEMBER))
    })
  })

  it("a languages catalog explains its published read next to the rights rows (Р-B2-5)", async () => {
    // Пояснення ≡ RLS викликача (`docs/architecture/rights.md` «Функції прав»):
    // політика `<t>_published_read` діє на роль запиту користувача, тож і її
    // рядок є.
    const languages = compiled(await compile(policyDomain(languagesLayer())))
    const branch = branchOf(languages, LANGUAGES_TABLE)!
    const rows = rowsOf(branch)
    expect(rowNamed(rows, `${LANGUAGES_TABLE}_published_read`)).toEqual({
      policy: `${LANGUAGES_TABLE}_published_read`,
      kind: "permissive",
      extent: null,
      hasRight: TRUE,
      carrierMatch: exprTree("r.state = 'published'"),
      roles: NO_ROLES,
    })
    expect(explained(rows)).toEqual(selectPolicies(languages, LANGUAGES_TABLE))
    // Без контракту прав рядки «Мов» відкриває лише ця політика — гілка
    // лишається з одним її рядком, як у `publicRead`.
    const own = languages.contracts.rights.find(
      (c) => c.kindLabel === LANGUAGES_TABLE
    )!
    const units = buildExplainUnits(
      {
        ...languages.contracts,
        scopeSetFunctions: [],
        pinReader: true,
        rights: languages.contracts.rights.filter((c) => c !== own),
        access: languages.contracts.access.map((a) =>
          a.objectId === own.objectId ? { ...a, rights: undefined } : a
        ),
        kindLabels: new Map(
          languages.contracts.rights.map((c) => [c.objectId, c.kindLabel])
        ),
      },
      languages.physical,
      languages.project.name,
      parse
    )
    expect(
      rowsOf(branchOf({ ...languages, sqlUnits: units }, LANGUAGES_TABLE)!)
    ).toEqual([rowNamed(rows, `${LANGUAGES_TABLE}_published_read`)])
  })

  it("registers and constants have no branch", async () => {
    // Без одноколонкового uuid-ключа рядок не названо одним `p_row`.
    expect(branchOf(model, HOURS_TABLES.movements)).toBeUndefined()
    const withConstant = compiled(await compile(policyDomain(globalConstant())))
    const constants = withConstant.contracts.rights.filter(
      (c) => !model.contracts.rights.some((m) => m.objectId === c.objectId)
    )
    expect(constants.length).toBeGreaterThan(0)
    for (const c of constants) {
      expect(branchOf(withConstant, c.kindLabel), c.kindLabel).toBeUndefined()
    }
  })
})

describe("rights_explain with an actor snapshot", () => {
  // Пояснення ≡ RLS викликача — його права й множини читають ті самі
  // функції, що політики, тож у транзакції зі знімком — знімок.
  it("judges caller visibility by snapshot-aware functions", async () => {
    const result = await compile(snapshotSourcesDomain())
    expect(
      result.diagnostics.filter(
        (d) =>
          d.severity === "error" && d.code !== "rights.adopted-source-writes"
      )
    ).toEqual([])
    const model = result.model!
    const body = bodyTree(explainFunction(model)) as {
      SelectStmt: {
        withClause: {
          ctes: { CommonTableExpr: { ctename: string; ctequery: unknown } }[]
        }
      }
    }
    const caller = body.SelectStmt.withClause.ctes.find(
      (c) => c.CommonTableExpr.ctename === "caller_granted"
    )!.CommonTableExpr.ctequery
    expect(caller).toEqual(
      tree(
        "SELECT m.level, m.scope, m.container, m.object, m.action, m.extent, m.dimension_id, NULL::uuid AS role_id, NULL::uuid AS custom_role FROM simetra.rights_mine() m"
      )
    )
    // Межа тенанта викликача — запит межі RLS: `rights_scope_set` для
    // дослівної функції виду (Р-F1-3) і службовому актору лише скоупи його
    // факту (`rights_service_scope`, спека М9 §5.2); для `p_user` дослівна
    // функція відома лише поточному користувачу — та сама межа.
    const branch = branchOf(model, "task")!
    const set = `(SELECT s.scope FROM simetra.rights_scope_set('${ORG_KIND_ID}'::uuid) AS s(scope) WHERE simetra.rights_service_scope('${ORG_KIND_ID}'::uuid, s.scope))`
    const boundary = conjuncts(branch.whereClause)[4]
    expect(boundary).toEqual(exprTree(member(set, "org_id")))
    expect(rowNamed(rowsOf(branch), "task_scope_read").carrierMatch).toEqual(
      exprTree(
        `CASE WHEN ${P("p_user")} = ${CURRENT} THEN ${member(set, "org_id")} ELSE NULL END`
      )
    )
    // Жодного варіанта `_of` у перевірці викликача.
    const visibility = JSON.stringify(conjuncts(branch.whereClause).slice(4))
    expect(visibility).not.toMatch(/_of"/)
    expect(visibility).not.toContain('"p_user"')
  })
})
