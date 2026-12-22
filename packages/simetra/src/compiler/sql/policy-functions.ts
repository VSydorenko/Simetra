import type { Node } from "libpg-query"
import type { GrantPurpose, PhysicalTable } from "simetra/model"
import { compareStrings, diagnostic, type Diagnostic } from "../diagnostics"
import { CURRENT_USER_FUNCTION } from "../platform/names"
import type { PlatformFormSource } from "./closed-forms"
import { routineLanguage } from "./closed-forms"
import { schemaOpeners, type KindTable } from "./closed-schema"
import type { DeclaredFunction } from "./declarations"
import { isSecurityDefiner } from "./definer-reads"
import { unitCalls } from "./dependencies"
import { callersOfRole } from "./execute-grants"
import { isExternalRole } from "./external-roles"
import { checkHeadSettings } from "./function-settings-shell"
import { PUBLIC } from "./grant-facts"
import {
  attributeNames,
  headDiagnostic,
  judgeQueryFunction,
  scopeSetDiagnostics,
  singleArgument,
  type HeadScope,
} from "./heads"
import { functionIdentity } from "./identity"
import type { SqlParser } from "./parse"
import { selectOfCall } from "./select-of-call"
import { statementTargets } from "./unit-target"
import type { VerbatimUnit } from "./units"

/*
 * Функції політик боргу (спека декларацій функцій §5.8, ADR-0194):
 * definer-функція, яку прямо кличе вираз дослівної політики. `EXECUTE` на неї
 * має роль запиту, а прямий виклик закриває схема: назвати функцію роль не
 * може. Тож суддя не доводить, що виклик нешкідливий, а судить форму функції,
 * закритість схеми, ролі `TO` і перевірку нового рядка. Розпізнавання й суд —
 * за деревами розбору; голову судить наявний суддя голів (Правило 3).
 */

/**
 * Причина `sql.policy-helper-correlated` у порядку переліку §5.8: перша — у
 * `params.reason`, решта — у `detail`, щоб ключ ремонту не множився.
 */
const REASONS = [
  "parameters",
  "language",
  "volatility",
  "returns",
  "dimension",
  "openSchema",
  "checkOwnKey",
  "policyRoles",
] as const

export type PolicyFunctionReason = (typeof REASONS)[number]

/** Скільки причин відкритості схеми називає `detail`; решта — числом. */
const NAMED_OPENERS = 5

/** Функція політики: форма пройдена, призначення `EXECUTE` виведено. */
export interface PolicyFunction {
  function: { schema: string; name: string }
  unit: VerbatimUnit
  callers: readonly VerbatimUnit[]
  /** Призначення ролей `TO` усіх політик-викликачів. */
  purposes: readonly GrantPurpose[]
  /** Зовнішні ролі з `TO` політик-викликачів (ADR-0160), відсортовані. */
  externalRoles: readonly string[]
}

export interface PolicyFunctions {
  functions: PolicyFunction[]
  /** `sql.policy-helper-correlated`: одна на функцію поза формою. */
  diagnostics: Diagnostic[]
  /**
   * Ідентичності одиниць цих діагностик: поки функція має
   * `sql.policy-helper-correlated`, інші коди ремонту тієї самої функції
   * вона поглинає (одна функція — одна причина ремонту, §5.8).
   */
  refused: RefusedPolicyFunction[]
  /**
   * Одиниці всіх функцій політик, прийнятих і відхилених. Функції значень
   * виміру тут немає: вона — інша форма платформи, лише покликана помилково.
   */
  candidates: VerbatimUnit[]
  /** Закриті схеми функцій політик (`schemaOpeners` нічого не назвав). */
  closedSchemas: ReadonlySet<string>
}

/**
 * Функція, яку кличе політика, поза формою. Ролі `TO` викликачів — ті, яким
 * `EXECUTE` дасть генератор після ремонту: прийом бази їхніх грантів у теку не
 * пише. Порожні, коли `TO` називає роль, якій генератор його не дасть.
 */
export interface RefusedPolicyFunction extends Pick<
  PolicyFunction,
  "purposes" | "externalRoles"
> {
  /** Ідентичність одиниці. */
  identity: string
}

export interface PolicyFunctionsInput {
  units: readonly VerbatimUnit[]
  /** Таблиці фізичного знімка: колонки й ключ таблиці політики. */
  tables: readonly PhysicalTable[]
  /**
   * Інші форми платформи (функції множини, обробники, функції значень
   * виміру): функцією політики вони не бувають.
   */
  forms: readonly PlatformFormSource[]
  /** Таблиці видів і декларації: вони відкривають свою схему. */
  kindTables: readonly KindTable[]
  declared: readonly DeclaredFunction[]
  parse: SqlParser
}

/** Призначення, ролі яких мають сесію користувача (§5.8). */
const SESSION_PURPOSES: readonly GrantPurpose[] = ["user", "command"]

interface PolicyTree {
  cmd_name?: string
  roles?: { RoleSpec?: { roletype?: string; rolename?: string } }[]
  qual?: unknown
  with_check?: unknown
}

interface Policy {
  unit: VerbatimUnit
  tree: PolicyTree
  table: { schema: string; name: string }
  /** `PUBLIC` чи ім'я ролі; `CURRENT_USER` тощо — порожній рядок. */
  roles: readonly string[]
  /**
   * Ефективна перевірка нового рядка: `WITH CHECK`, а для `ALL`/`UPDATE` без
   * нього — `USING`, бо Postgres тоді перевіряє ним і новий рядок.
   */
  check: unknown
}

type Fields = readonly { String?: { sval?: string } }[]

interface ColumnRefNode {
  fields?: Fields
}

interface SubLinkNode {
  subLinkType?: string
  testexpr?: unknown
  operName?: Fields
  subselect?: { SelectStmt?: unknown }
}

interface AExprNode {
  kind?: string
  name?: Fields
  lexpr?: unknown
  rexpr?: unknown
}

const names = (fields: Fields | undefined): (string | undefined)[] =>
  (fields ?? []).map((f) => f.String?.sval)

function policyOf(unit: VerbatimUnit): Policy | undefined {
  const tree = (unit.tree as { CreatePolicyStmt?: PolicyTree }).CreatePolicyStmt
  if (unit.class !== "policy" || tree === undefined) return undefined
  const target = statementTargets(unit.tree as Node, unit.schema)[0]
  const roles = (tree.roles ?? []).map(({ RoleSpec: spec }) =>
    spec?.roletype === "ROLESPEC_PUBLIC"
      ? PUBLIC
      : spec?.roletype === "ROLESPEC_CSTRING"
        ? (spec.rolename ?? "")
        : ""
  )
  return {
    unit,
    tree,
    table: {
      schema: target?.schema ?? unit.schema,
      name: target?.object ?? "",
    },
    roles: roles.length === 0 ? [PUBLIC] : roles,
    check:
      tree.with_check ??
      (tree.cmd_name === "all" || tree.cmd_name === "update"
        ? tree.qual
        : undefined),
  }
}

/** Вирази політики: `USING` і `WITH CHECK`. */
function expressions(policy: Policy): unknown[] {
  return [policy.tree.qual, policy.tree.with_check].filter(
    (e) => e !== undefined
  )
}

/**
 * Функції моделі, які вираз кличе прямо: виклик за `схема.ім'я`
 * (некваліфікований — у будь-якій схемі: вираз політики зв'язано за шляхом
 * сесії) і запис `x.f` — виклик функції з одним аргументом.
 */
function calledFunctions(
  expr: unknown,
  units: readonly VerbatimUnit[],
  parse: SqlParser
): VerbatimUnit[] {
  const calls = unitCalls({ tree: expr }, parse)
  const attributes = new Set(attributeNames(expr))
  return units.filter(
    (u) =>
      u.class === "function" &&
      (calls.some(
        (c) =>
          c.name === u.name && (c.schema === undefined || c.schema === u.schema)
      ) ||
        (attributes.has(u.name) && singleArgument(u)))
  )
}

/**
 * Зовнішні ролі з `TO` політик, чий вираз прямо кличе
 * `simetra.current_user_id()`, відсортовані. Функція — об'єкт платформи, тож
 * права на неї застосунок не оголошує (`schema.reserved`), а виводить
 * генератор (ADR-0160). Виклик усередині definer-функції права ролі не
 * потребує: його виконує власник.
 */
export function externalSessionRoles(
  units: readonly VerbatimUnit[],
  parse: SqlParser
): string[] {
  const roles = units.flatMap((unit) => {
    const policy = policyOf(unit)
    if (policy === undefined) return []
    const reads = expressions(policy).some((expr) =>
      unitCalls({ tree: expr }, parse).some(
        (c) =>
          c.schema === CURRENT_USER_FUNCTION.schema &&
          c.name === CURRENT_USER_FUNCTION.name
      )
    )
    return reads ? policy.roles.filter(isExternalRole) : []
  })
  return [...new Set(roles)].sort(compareStrings)
}

/** Атом `<колонка> IN (SELECT f())` чи `<колонка> = ANY(ARRAY(SELECT f()))`. */
function setAtom(expr: unknown): { column: Fields; fn: string } | undefined {
  const link = (expr as { SubLink?: SubLinkNode })?.SubLink
  if (link !== undefined) {
    const column = (link.testexpr as { ColumnRef?: ColumnRefNode })?.ColumnRef
    const fn = selectOfCall(link.subselect?.SelectStmt)
    return link.subLinkType === "ANY_SUBLINK" &&
      link.operName === undefined &&
      column?.fields !== undefined &&
      fn !== undefined
      ? { column: column.fields, fn }
      : undefined
  }
  const op = (expr as { A_Expr?: AExprNode })?.A_Expr
  if (op?.kind !== "AEXPR_OP_ANY" || names(op.name).join() !== "=") {
    return undefined
  }
  const column = (op.lexpr as { ColumnRef?: ColumnRefNode })?.ColumnRef
  const array = (op.rexpr as { SubLink?: SubLinkNode })?.SubLink
  const fn =
    array?.subLinkType === "ARRAY_SUBLINK"
      ? selectOfCall(array.subselect?.SelectStmt)
      : undefined
  return column?.fields !== undefined && fn !== undefined
    ? { column: column.fields, fn }
    : undefined
}

/**
 * Чи колонка називає сам рядок таблиці, а не рядок, на який він посилається:
 * атом над нею в перевірці бачить старий рядок і пропускає його перенесення.
 * Порядок кроків — частина правила (§5.8): єдина колонка первинного ключа
 * лишається ключем, хоч вона й зовнішній ключ, а частина складеного з власним
 * одноколонковим зовнішнім ключем — посилання. Складений зовнішній ключ
 * частину ключа чи унікальності посиланням не робить: батько з тим самим `id`
 * буває в двох командах, а з `NULL` у парі Postgres його не перевіряє, тож
 * перенесення рядка пройшло б. Без первинного ключа рядок називає невідомо
 * що, тож ключем є кожна колонка, крім посилань. Тип колонки не питаємо: той
 * самий `uuid` каталог пише доменом чи іншим іменем.
 */
function isOwnKey(table: PhysicalTable, column: string): boolean {
  const key = table.primaryKey?.columns
  if (key?.length === 1 && key[0] === column) return true
  const references = table.foreignKeys.filter((fk) =>
    fk.columns.includes(column)
  )
  if (references.some((fk) => fk.columns.length === 1)) return false
  if (key?.includes(column)) return true
  const uniqueness = [
    ...table.uniques.map((u) => u.columns),
    ...table.indexes
      .filter((i) => i.unique && i.where === undefined)
      .map((i) => i.keys.map((k) => ("column" in k ? k.column : undefined))),
  ].filter((columns) => columns.includes(column))
  if (references.length > 0) return uniqueness.length > 0
  return key === undefined || uniqueness.some((columns) => columns.length === 1)
}

/**
 * Чи посилання називає колонку таблиці політики, що не є її ключем
 * (`isOwnKey`): голе ім'я чи кваліфіковане таблицею. Невідома таблиця чи
 * колонка — «ні» (fail-closed).
 */
function namesOtherColumn(
  fields: Fields,
  policy: Policy,
  tables: readonly PhysicalTable[]
): boolean {
  const { schema, name } = policy.table
  const parts = names(fields)
  const column = parts.at(-1)
  const own = tables.find((t) => t.schema === schema && t.name === name)
  return (
    own !== undefined &&
    column !== undefined &&
    parts.length <= 3 &&
    parts
      .slice(0, -1)
      .every((p, i, all) => p === [schema, name].slice(-all.length)[i]) &&
    own.columns.some((c) => c.name === column) &&
    !isOwnKey(own, column)
  )
}

/**
 * Вираз без атомів множини над іншою колонкою таблиці політики. У підзапит
 * обхід не заходить: голе ім'я там може бути колонкою іншої таблиці, а
 * рівність у його `WHERE` — повернути ключ нового рядка.
 */
function withoutOtherColumnAtoms(
  expr: unknown,
  policy: Policy,
  tables: readonly PhysicalTable[]
): unknown {
  if (Array.isArray(expr))
    return expr.map((e) => withoutOtherColumnAtoms(e, policy, tables))
  if (typeof expr !== "object" || expr === null) return expr
  const atom = setAtom(expr)
  if (atom !== undefined && namesOtherColumn(atom.column, policy, tables))
    return {}
  if ("SubLink" in expr) return expr
  return Object.fromEntries(
    Object.entries(expr).map(([key, child]) => [
      key,
      withoutOtherColumnAtoms(child, policy, tables),
    ])
  )
}

const rolesOf = (callers: readonly Policy[]) => [
  ...new Set(callers.flatMap((p) => p.roles)),
]

/**
 * Ролі `TO` політик-викликачів: призначення ролей сесії й імена зовнішніх
 * ролей (ADR-0160). `undefined` — котрась роль не є ні тією, ні тією.
 */
function callerRoles(
  callers: readonly Policy[]
): Pick<PolicyFunction, "purposes" | "externalRoles"> | undefined {
  const purposes = new Set<GrantPurpose>()
  const external = new Set<string>()
  for (const role of rolesOf(callers)) {
    const own = sessionPurposes(role)
    if (own === undefined) return undefined
    for (const p of own) purposes.add(p)
    if (isExternalRole(role)) external.add(role)
  }
  return {
    purposes: SESSION_PURPOSES.filter((p) => purposes.has(p)),
    externalRoles: [...external].sort(compareStrings),
  }
}

/**
 * Призначення ролі `TO`, якщо вона — роль сесії; зовнішня роль призначень не
 * має, але дозволена; інакше `undefined`.
 */
function sessionPurposes(role: string): GrantPurpose[] | undefined {
  if (isExternalRole(role)) return []
  if (role === PUBLIC || role === "") return undefined
  const purposes = callersOfRole(role)
  return purposes !== undefined &&
    purposes.every((p) => SESSION_PURPOSES.includes(p))
    ? purposes
    : undefined
}

interface FunctionTree {
  parameters?: { FunctionParameter?: { mode?: string } }[]
  returnType?: { names?: Fields; setof?: boolean; arrayBounds?: unknown[] }
  options?: {
    DefElem?: { defname?: string; arg?: { String?: { sval?: string } } }
  }[]
}

const INPUT_MODES: ReadonlySet<string> = new Set([
  "FUNC_PARAM_DEFAULT",
  "FUNC_PARAM_IN",
  "FUNC_PARAM_INOUT",
  "FUNC_PARAM_VARIADIC",
])

/**
 * Розпізнавач і суддя функцій політик (§5.8). Кандидат —
 * definer-функція, яку прямо кличе вираз дослівної політики, крім інших форм
 * платформи; функція значень виміру в політиці — завжди `dimension`: ролі
 * запиту `EXECUTE` на неї не мають. Кандидат без причин — функція політики з
 * призначеннями; з причинами — одна діагностика класу ремонту.
 */
export function policyFunctions(input: PolicyFunctionsInput): PolicyFunctions {
  const { units, forms, parse } = input
  const policies = units.flatMap((u) => policyOf(u) ?? [])
  const formIdentity = (form: PlatformFormSource) =>
    functionIdentity(form.function.schema, form.function.name, [])
  const others = new Set(
    forms.filter((f) => f.form !== "dimension").map(formIdentity)
  )
  const dimensions = new Set(
    forms.filter((f) => f.form === "dimension").map(formIdentity)
  )
  const callers = new Map<VerbatimUnit, Policy[]>()
  for (const policy of policies) {
    for (const expr of expressions(policy)) {
      for (const fn of calledFunctions(expr, units, parse)) {
        if (others.has(fn.identity)) continue
        if (!dimensions.has(fn.identity) && !isSecurityDefiner(fn, units)) {
          continue
        }
        const list = callers.get(fn) ?? []
        if (!list.includes(policy)) list.push(policy)
        callers.set(fn, list)
      }
    }
  }
  const candidates = [...callers.keys()].filter(
    (u) => !dimensions.has(u.identity)
  )
  const openersOf = schemaOpeners({
    ...input,
    policyFunctions: new Set(candidates.map((u) => u.identity)),
  })
  const result: PolicyFunctions = {
    functions: [],
    diagnostics: [],
    refused: [],
    candidates,
    closedSchemas: new Set(
      candidates
        .map((u) => u.schema)
        .filter((schema) => openersOf(schema).length === 0)
    ),
  }
  for (const [unit, list] of callers) {
    const dimension = dimensions.has(unit.identity)
    const roles = dimension ? undefined : callerRoles(list)
    const openers = dimension ? [] : openersOf(unit.schema)
    const reasons = dimension
      ? new Set<PolicyFunctionReason>(["dimension"])
      : formReasons(unit)
    if (openers.length > 0) reasons.add("openSchema")
    if (!dimension) {
      if (list.some((p) => checksOwnKey(unit, p, input)))
        reasons.add("checkOwnKey")
      if (roles === undefined) reasons.add("policyRoles")
    }
    if (reasons.size === 0 && roles !== undefined) {
      result.functions.push({
        function: { schema: unit.schema, name: unit.name },
        unit,
        callers: list.map((p) => p.unit),
        ...roles,
      })
      continue
    }
    const [reason, ...rest] = REASONS.filter((r) => reasons.has(r))
    result.refused.push({
      identity: unit.identity,
      ...(roles ?? { purposes: [], externalRoles: [] }),
    })
    const detail = detailOf(reason!, rest, openers)
    result.diagnostics.push(
      diagnostic("sql.policy-helper-correlated", unit.file, "", {
        schema: unit.schema,
        name: unit.name,
        function: `${unit.schema}.${unit.name}`,
        reason: reason!,
        ...(detail === "" ? {} : { detail }),
        line: unit.line,
      })
    )
  }
  return result
}

/**
 * Решта причин, а для `openSchema` — ще й те, що відкриває схему: спершу, коли
 * це перша причина, інакше в дужках після неї.
 */
function detailOf(
  reason: PolicyFunctionReason,
  rest: readonly PolicyFunctionReason[],
  openers: readonly string[]
): string {
  const more = openers.length - NAMED_OPENERS
  const opened = [
    ...openers.slice(0, NAMED_OPENERS),
    ...(more > 0 ? [`+${more}`] : []),
  ].join(", ")
  const others = rest
    .map((r) => (r === "openSchema" ? `${r} (${opened})` : r))
    .join(", ")
  return [reason === "openSchema" ? opened : "", others]
    .filter((part) => part !== "")
    .join("; ")
}

/** Причини форми самої функції: підпис, мова, волатильність, вивід. */
function formReasons(unit: VerbatimUnit): Set<PolicyFunctionReason> {
  const reasons = new Set<PolicyFunctionReason>()
  const fn = (unit.tree as { CreateFunctionStmt?: FunctionTree })
    .CreateFunctionStmt
  const modes = (fn?.parameters ?? []).map(
    (p) => p.FunctionParameter?.mode ?? ""
  )
  if (modes.some((m) => INPUT_MODES.has(m))) reasons.add("parameters")
  if (routineLanguage(unit.tree as Node) !== "sql") reasons.add("language")
  const volatility = (fn?.options ?? []).find(
    (o) => o.DefElem?.defname === "volatility"
  )?.DefElem?.arg?.String?.sval
  // Без ключового слова Postgres бере VOLATILE; IMMUTABLE не може читати.
  if (volatility !== "stable") reasons.add("volatility")
  const returned = names(fn?.returnType?.names)
  if (
    modes.some((m) => !INPUT_MODES.has(m)) ||
    fn?.returnType?.setof !== true ||
    (fn.returnType.arrayBounds ?? []).length > 0 ||
    returned.at(-1) !== "uuid" ||
    !(
      returned.length === 1 ||
      (returned.length === 2 && returned[0] === "pg_catalog")
    )
  ) {
    reasons.add("returns")
  }
  return reasons
}

/**
 * Чи ефективна перевірка кличе функцію інакше, ніж атомом над іншою колонкою
 * таблиці. Ключа нового рядка в множині немає, а `UPDATE` бачив би лише старий
 * рядок, тож перенесення рядка під чужий контейнер пройшло б. Форму, якої
 * суддя не розпізнав, відхилено разом із ключем: ключ можна назвати й рядком
 * цілком (`docs.*`), і рівністю в підзапиті.
 */
function checksOwnKey(
  unit: VerbatimUnit,
  policy: Policy,
  { units, tables, parse }: PolicyFunctionsInput
): boolean {
  return (
    policy.check !== undefined &&
    calledFunctions(
      withoutOtherColumnAtoms(policy.check, policy, tables),
      units,
      parse
    ).includes(unit)
  )
}

/**
 * `sql.head-not-allowed` на кожній функції політики: голову судить той самий
 * суддя Правила 3, що й функцію множини скоупу; функція політики — корінь
 * голови, тож і її оболонка фіксує налаштування сесії (`sql.head-settings`).
 */
export function checkPolicyFunctionHeads(
  functions: readonly PolicyFunction[],
  scope: HeadScope
): Diagnostic[] {
  return [
    ...checkHeadSettings(
      functions.map((f) => f.unit),
      scope.units
    ),
    ...functions.flatMap(({ unit }) => {
      const head = `${unit.schema}.${unit.name}`
      const judgement = judgeQueryFunction(unit, scope, [head], true)
      return [
        ...scopeSetDiagnostics(judgement, unit.file, unit.line),
        ...judgement.findings.map((finding) =>
          headDiagnostic(unit.file, head, unit.line, finding, scope.foreign)
        ),
      ]
    }),
  ]
}
