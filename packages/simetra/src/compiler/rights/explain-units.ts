import {
  PLATFORM_SCHEMA,
  ZERO_UUID,
  quoteIdent,
  type PhysicalSnapshot,
  type ObjectTable,
} from "simetra/model"
import {
  ACT_CLOSED_USING,
  accessPolicyNames,
  publishedReadUsing,
  rightsPolicyLabel,
  scopeSetSelect,
} from "../access-units"
import {
  mainTableOf,
  qualified,
  rootFamilyKey,
  type AccessContract,
  type Contracts,
  type ProjectionExtent,
  type QualifiedName,
  type TableRightsContract,
  tableRights,
} from "../contracts"
import { CURRENT_USER, closedFunction } from "../membership-functions"
import { executeGrants } from "../sql/execute-grants"
import type { SqlParser } from "../sql/parse"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { sqlLiteral } from "../stages/model"
import {
  ANALYSIS_ROLES,
  RIGHTS_FUNCTIONS,
  analysisGate,
  call,
  hasRightsFunctions,
  hasSessionUser,
  hasVisibleUsers,
  param,
  rightsUserOf,
  userOf,
  uuidLiteral,
  type AnalysisScope,
  type RightsFunctionContracts,
} from "./functions"
import {
  renderCondition,
  rightsPredicates,
  type PredicateCondition,
  type RightsCondition,
  type RightsPredicate,
} from "./predicates"
import {
  opensEveryRow,
  opensPublishedRows,
  publicReadConditions,
  publicReadNeedsUser,
} from "./public-read"
import { must } from "./references"

/**
 * Контракти пояснення: функції прав, контракти доступу таблиць і мітки виду
 * об'єктів за id — об'єкт з `publicRead` без контракту прав мітку бере звідси.
 */
export type ExplainContracts = RightsFunctionContracts &
  Pick<Contracts, "access"> & { kindLabels: ReadonlyMap<string, string> }

const F = RIGHTS_FUNCTIONS
const FN = F.explain
const USER = param(FN, "p_user")

/**
 * Чиї права й множини підставляє гілка: `p_user` — для рядків пояснення,
 * поточний користувач — для перевірки, що рядок бачить сам викликач
 * (`docs/architecture/rights.md` «Функції прав»). Одна побудова рядків для
 * обох, тож перевірка — ті самі предикати, що й політики, а не друга
 * реалізація.
 */
interface Subject {
  /** Аргумент варіантів `_of` і порівняння з поточним користувачем. */
  user: string
  /** Дійсний користувач для носія на «Користувачів». */
  valid: string
  /** CTE рядків прав цього користувача. */
  granted: string
  /**
   * Множини носіїв: варіанти `_of` з `user` чи публічні функції поточного
   * користувача — ті самі, що читає RLS, тож у транзакції зі знімком
   * актора видимість викликача судиться знімком.
   */
  sets: "of" | "current"
}

const CALLER: Subject = {
  user: CURRENT_USER,
  valid: CURRENT_USER,
  granted: "caller_granted",
  sets: "current",
}

const DETAIL_SELECT =
  "SELECT d.level, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, d.role_id, d.custom_role"

/** Рядок пояснення: стала політики й вирази без колонок рядка об'єкта. */
interface ExplainRow {
  policy: string
  kind: "permissive" | "restrictive"
  extent: string | null
  hasRight: string
  carrierMatch: string
  roles: string
}

const OUTPUT: readonly [name: string, type: string][] = [
  ["policy", "text"],
  ["kind", "text"],
  ["extent", "text"],
  ["has_right", "boolean"],
  ["carrier_match", "boolean"],
  ["roles", "uuid[]"],
]

const NO_ROLES = "'{}'::uuid[]"

/**
 * «Чому рядок видно» (`docs/architecture/rights.md` «Функції прав»):
 * `simetra.rights_explain` — по рядку на кожну політику читання основної
 * таблиці об'єкта, яку бачить роль запиту користувача. Рядки будує той самий
 * будівник предикатів і ті самі імена політик, що й `buildAccessUnits`, тож
 * пояснення не розходиться з RLS: рядок видно ⇔ рядок межі (якщо є) має
 * `carrier_match` і хоч один `permissive` рядок має
 * `has_right AND carrier_match` — `RESTRICTIVE` складаються через AND,
 * `PERMISSIVE` — через OR. Без функцій прав політик прав немає, тож і
 * пояснювати нічого.
 */
export function buildExplainUnits(
  contracts: ExplainContracts,
  physical: PhysicalSnapshot,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  if (!hasRightsFunctions(contracts)) return []
  const named = OUTPUT.map(([name, type]) => `${quoteIdent(name)} ${type}`)
  const sql = closedFunction(
    `${qualified(FN)}(p_object text, p_row uuid, p_user uuid)`,
    `TABLE (${named.join(", ")})`,
    explainBody(contracts, physical)
  )
  return [
    sql,
    ...executeGrants(`${qualified(FN)}(text, uuid, uuid)`, ANALYSIS_ROLES),
  ].map((text): SqlUnit => ({
    ...generatedUnit(text, PLATFORM_SCHEMA, parse),
    module,
    generator: "rightsExplain",
  }))
}

/**
 * Тіло: права `p_user` раз (`granted`), далі гілка на кожен підтриманий
 * об'єкт. Гілка дає рядки, лише коли мітка збіглась, рядок є, гейт аналізу
 * пройдено (`docs/architecture/rights-administration.md` «Аналіз прав») і
 * `p_user` належить скоупу рядка — інакше порожньо тієї самої форми, тож
 * відповідь не каже, чи рядок існує.
 */
function explainBody(
  contracts: ExplainContracts,
  physical: PhysicalSnapshot
): string {
  const rightsById = new Map(
    tableRights(contracts.rights).map((c) => [c.objectId, c])
  )
  const context: BranchContext = {
    contracts,
    label: rightsPolicyLabel(contracts),
    visibleUsers: hasVisibleUsers(contracts),
    sessionUser: hasSessionUser(contracts),
    subject: {
      user: USER,
      valid: userOf(FN, contracts).user,
      granted: "granted",
      sets: "of",
    },
  }
  const branches = contracts.access.flatMap((access) => {
    const rights =
      access.rights === undefined
        ? undefined
        : rightsById.get(access.rights.objectId)
    // Рядки об'єкта без контракту прав відкриває лише `publicRead` чи
    // читання опублікованих (`buildAccessUnits` ставить їхні політики
    // незалежно від прав); без них такого рядка не бачить ніхто —
    // пояснювати нічого.
    if (
      rights === undefined &&
      access.publicRead.length === 0 &&
      access.publishedRead === undefined
    )
      return []
    const main = must(mainTableOf(physical, access.objectId))
    if (main.schema !== access.table.schema || main.name !== access.table.name)
      return []
    // Рядок названо одним `p_row` лише за одноколонковим uuid-ключем `ref`:
    // регістр (реєстратор і рядок) і константа пояснення не мають; рядок ТЧ
    // пояснює рядок власника.
    const key = rootFamilyKey(main, main)
    if (key === undefined) return []
    const label = must(contracts.kindLabels.get(access.objectId))
    return branch(access, rights, label, main, key, context) ?? []
  })
  if (branches.length === 0) {
    return `SELECT ${OUTPUT.map(([name, type]) => `NULL::${type} AS ${name}`).join(", ")} WHERE false`
  }
  return [
    "WITH granted AS (",
    `  ${DETAIL_SELECT}`,
    `  FROM ${call(F.detailOf, [USER])} d`,
    // Права викликача — ті самі, що читає RLS: `rights_mine()` зі знімком
    // транзакції; походження ролі для перевірки видимості не потрібне.
    `), ${CALLER.granted} AS (`,
    `  SELECT m.level, m.scope, m.container, m.object, m.action, m.extent, m.dimension_id, NULL::uuid AS role_id, NULL::uuid AS custom_role`,
    `  FROM ${call(F.mine)} m`,
    ")",
    branches.join("\nUNION ALL\n"),
  ].join("\n")
}

interface BranchContext {
  contracts: ExplainContracts
  label: (predicate: RightsPredicate, contract: TableRightsContract) => string
  visibleUsers: boolean
  /** Чи є `current_user_id()` (`hasSessionUser`): від нього залежить `publicRead`. */
  sessionUser: boolean
  /** Користувач рядків пояснення — `p_user`. */
  subject: Subject
}

/**
 * Гілка об'єкта: рядки пояснення його основної таблиці під гейтом. Таблицю
 * без жодної політики читання не відкриває ніщо — гілки немає, і пояснення
 * порожнє, як для невідомої мітки.
 */
function branch(
  access: AccessContract,
  rights: TableRightsContract | undefined,
  kindLabel: string,
  main: ObjectTable,
  key: string,
  context: BranchContext
): string | undefined {
  const rows = explainRows(access, rights, main, context, context.subject)
  if (rows.length === 0) return undefined
  const { contracts } = context
  const { scope } = access
  const needsUser = publicReadNeedsUser(access, context.sessionUser)
  const member =
    scope === undefined
      ? undefined
      : `EXISTS (SELECT 1 FROM ${call(F.scopesOf, [USER])} s WHERE s.scope_kind_id = ${uuidLiteral(scope.scopeKindId)} AND s.scope = ${row(scope.carrier)})`
  // Опублікований рядок і лише рядок `public_read` (виняток умовного об'єкта).
  const publishedOnly = () =>
    `${publicReadMatch(publicReadConditions(access, context.sessionUser), access, context.subject)} AND e.policy = ${sqlLiteral(accessPolicyNames(access.table).publicRead)}`
  // Скоуп рядка задає вид скоупу об'єкта й колонка скоупу рядка;
  // нескоуплений об'єкт питає лише глобальний адміністратор
  // (`docs/architecture/rights-administration.md` «Аналіз прав»).
  const request: AnalysisScope =
    scope === undefined
      ? { kind: uuidLiteral(ZERO_UUID), scope: uuidLiteral(ZERO_UUID) }
      : { kind: uuidLiteral(scope.scopeKindId), scope: row(scope.carrier) }
  const where = [
    `${param(FN, "p_object")} = ${sqlLiteral(kindLabel)}`,
    `${row(key)} = ${param(FN, "p_row")}`,
    analysisGate(contracts, request),
    // `p_user` мусить належати скоупу рядка (`docs/architecture/rights.md`
    // «Функції прав»): адміністратор A не дізнається фактів користувача, що
    // належить лише B. Рядок `publicRead` видно кожному — пояснення фактів
    // `p_user` не розкриває; крім `authenticated`: його `carrier_match` —
    // дійсність `p_user`, і без цієї перевірки адміністратор A дізнався б, чи
    // існує й чи дійсний користувач B. Умовний — так само, але лише
    // опублікований рядок і лише рядок `public_read`: рядки прав і межі несли б
    // права, носії й ролі `p_user` поза скоупом рядка, а чернетку поза скоупом
    // не видно, як випадковий id. Нескоуплений об'єкт питає лише глобальний
    // адміністратор, якому видно всіх користувачів.
    ...(member === undefined || (opensEveryRow(access) && !needsUser)
      ? []
      : opensPublishedRows(access) && !needsUser
        ? [`(${member} OR (${publishedOnly()}))`]
        : [member]),
    // Пояснюється лише рядок, який бачить сам викликач
    // (`docs/architecture/rights-administration.md` «Аналіз прав»): інакше
    // адміністратор без `read` дізнався б носії рядка з `carrier_match`.
    visibility(explainRows(access, rights, main, context, CALLER)),
  ]
  return [
    "SELECT e.policy, e.kind, e.extent, e.has_right, e.carrier_match, e.roles",
    `FROM ${qualified(access.table)} r`,
    "CROSS JOIN LATERAL (",
    rows.map(renderRow).join("\n  UNION ALL\n"),
    ") e",
    `WHERE ${where.join("\n  AND ")}`,
  ].join("\n")
}

/**
 * Правило видимості над рядками пояснення — те саме, що RLS: кожен
 * `restrictive` (AND) і хоч один `permissive` (OR) з `has_right AND
 * carrier_match`. `NULL` у `WHERE` — не видно, як у політики.
 */
function visibility(
  rows: readonly Pick<ExplainRow, "kind" | "hasRight" | "carrierMatch">[]
): string {
  const restrictive = rows
    .filter((r) => r.kind === "restrictive")
    .map((r) => `(${r.carrierMatch})`)
  const permissive = rows
    .filter((r) => r.kind === "permissive")
    .map((r) => `(${r.hasRight} AND ${r.carrierMatch})`)
  return [
    ...restrictive,
    permissive.length === 0 ? "FALSE" : `(${permissive.join(" OR ")})`,
  ].join(" AND ")
}

/** Рядки пояснення основної таблиці для користувача `subject`. */
function explainRows(
  access: AccessContract,
  rights: TableRightsContract | undefined,
  main: ObjectTable,
  { contracts, label, visibleUsers, sessionUser }: BranchContext,
  subject: Subject
): ExplainRow[] {
  const names = accessPolicyNames(access.table)
  const publicRead = access.publicRead.length > 0
  const everyRow = opensEveryRow(access)
  const rows: ExplainRow[] = []
  const { scope } = access
  // Межі — ті самі умови, що вирішують, чи `buildAccessUnits` ставить
  // політику межі: інакше пояснення назвало б політику, якої немає.
  if (scope !== undefined && !everyRow) {
    const boundary = scopeSetMatch(
      contracts,
      scope,
      row(scope.carrier),
      subject
    )
    rows.push({
      policy: names.scopeRead,
      kind: "restrictive",
      extent: null,
      hasRight: "TRUE",
      // Лівий диз'юнкт — той самий, що в політиці: лише умови рядка.
      carrierMatch: opensPublishedRows(access)
        ? `(${publicReadMatch(
            publicReadConditions(access, sessionUser).filter(
              (c) => c.kind === "rowLiteral"
            ),
            access,
            subject
          )}) OR ${boundary}`
        : boundary,
      roles: NO_ROLES,
    })
  }
  if (visibleUsers && access.users) {
    rows.push({
      policy: names.scopeRead,
      kind: "restrictive",
      extent: null,
      hasRight: "TRUE",
      carrierMatch: inSet(
        subject.sets === "of"
          ? call(F.visibleUsersOf, [subject.user])
          : call(F.visibleUsers),
        row(must(contracts.users).keyColumn)
      ),
      roles: NO_ROLES,
    })
  }
  if (access.closedToAct === true) {
    // Умова — про запит, а не про користувача: для `p_user` і для викликача
    // вона та сама, тож запит з `act` пояснення рядка не дістає.
    rows.push({
      policy: names.actClosed,
      kind: "restrictive",
      extent: null,
      hasRight: "TRUE",
      carrierMatch: ACT_CLOSED_USING,
      roles: NO_ROLES,
    })
  }
  if (publicRead) {
    rows.push({
      policy: names.publicRead,
      kind: "permissive",
      extent: null,
      hasRight: "TRUE",
      // Та сама умова, що в політиці (`publicReadConditions`): недійсний
      // користувач рядків `authenticated`-об'єкта не бачить.
      carrierMatch: publicReadMatch(
        publicReadConditions(access, sessionUser),
        access,
        subject
      ),
      roles: NO_ROLES,
    })
  }
  if (
    !everyRow &&
    rights !== undefined &&
    rights.actions.some((a) => a.action === "read")
  ) {
    const dimensions = new Map(
      contracts.accessDimensions.map((d) => [uuidLiteral(d.dimensionId), d])
    )
    for (const predicate of rightsPredicates(
      rights,
      "read",
      main,
      main,
      "select"
    )) {
      const policy = names.rights(label(predicate, rights))
      rows.push(
        predicate.extent === "as_container"
          ? asContainerRow(predicate, policy, subject)
          : predicateRow(predicate, rights, policy, dimensions, subject)
      )
    }
  }
  if (access.publishedRead !== undefined) {
    // Та сама умова, що в політиці `<t>_published_read` (Р-B2-5): рядок
    // видно кожному, хто його бачить за станом, незалежно від прав.
    rows.push({
      policy: names.publishedRead,
      kind: "permissive",
      extent: null,
      hasRight: "TRUE",
      carrierMatch: publishedReadUsing(
        row(access.publishedRead.stateColumn),
        access.publishedRead.publishedState
      ),
      roles: NO_ROLES,
    })
  }
  return rows
}

/** Контракти суду «користувач має `update` на рядку» (`subjectUpdatesRow`). */
export type SubjectRowContracts = Pick<
  ExplainContracts,
  "accessDimensions" | "membership" | "users"
>

/**
 * «Користувач `user` (SQL-вираз) має `update` на рядку `rowId` основної
 * таблиці об'єкта» — третя частина суду видавця на прийнятті запрошення
 * (спека запрошень §5, «Суд видавця»): те, що ядро видачі судить замком рядка під
 * RLS і `rightsCheck` з `dml` `update`, для іншого користувача. Рендери ті
 * самі, що в пояснення для `p_user`: предикати — `rightsPredicates` дії
 * `action` (мітка `update` контракту команди), права — `rights_detail_of`,
 * множини носіїв — варіанти `_of`; межа — множина скоупів, яку судить і
 * `scope_update`, і межа читання. Публічне читання й читання опублікованих —
 * політики `SELECT`, права запису вони не дають, тож їхніх рядків немає.
 * Дослівна функція виміру чи множини скоупів іншого користувача не знає: її
 * умова — `NULL`, і `EXISTS` дає FALSE (fail-closed). Вираз — строго
 * логічний, тож `IF NOT …` відмовляє й на невідомому. Лише для таблиць без
 * межі «Користувачів» (`readBoundaries`): її рендер не відтворює, тож
 * таблиця самих «Користувачів» — внутрішня помилка, а не мовчазний дозвіл.
 */
export function subjectUpdatesRow(
  contracts: SubjectRowContracts,
  access: AccessContract,
  rights: TableRightsContract,
  main: ObjectTable,
  action: string,
  user: string,
  rowId: string
): string {
  if (access.users)
    throw new Error(`internal: ${qualified(main)} has a users boundary`)
  const subject: Subject = {
    user,
    valid: rightsUserOf(user, contracts).user,
    granted: call(F.detailOf, [user]),
    sets: "of",
  }
  const dimensions = new Map(
    contracts.accessDimensions.map((d) => [uuidLiteral(d.dimensionId), d])
  )
  const { scope } = access
  const rows: Pick<ExplainRow, "kind" | "hasRight" | "carrierMatch">[] = [
    ...(scope === undefined
      ? []
      : [
          {
            kind: "restrictive" as const,
            hasRight: "TRUE",
            carrierMatch: scopeSetMatch(
              contracts,
              scope,
              row(scope.carrier),
              subject
            ),
          },
        ]),
    ...rightsPredicates(rights, action, main, main, "update").map((predicate) =>
      predicateMatch(predicate, rights, dimensions, subject, action)
    ),
  ]
  const key = must(rootFamilyKey(main, main))
  return `EXISTS (SELECT 1 FROM ${qualified(main)} r WHERE ${row(key)} = ${rowId} AND ${visibility(rows)})`
}

/**
 * Умови будівника публічного читання для `subject`: `validUser` — дійсність
 * його користувача, як `current_user_id()` у політиці; умови рядка — над
 * рядком `r` тим самим рендером, що й політика.
 */
function publicReadMatch(
  conditions: readonly RightsCondition[],
  access: AccessContract,
  subject: Subject
): string {
  if (conditions.length === 0) return "TRUE"
  return conditions
    .map((c) =>
      c.kind === "validUser"
        ? `${subject.valid} IS NOT NULL`
        : renderCondition(c, "r", access.published)
    )
    .join(" AND ")
}

/**
 * Рядок предиката: умова гранту — `has_right` і `roles`, решта умов —
 * `carrier_match`. AND тих самих умов, що в політиці, лише розкладений на дві
 * частини, тож `has_right AND carrier_match` = `USING` політики для `p_user`.
 */
function predicateRow(
  predicate: RightsPredicate,
  rights: TableRightsContract,
  policy: string,
  dimensions: ReadonlyMap<string, ExplainContracts["accessDimensions"][number]>,
  subject: Subject
): ExplainRow {
  return {
    policy,
    ...predicateMatch(predicate, rights, dimensions, subject, "read"),
  }
}

/** Рядок предиката без імені політики: предикат дії `action`. */
function predicateMatch(
  predicate: RightsPredicate,
  rights: TableRightsContract,
  dimensions: ReadonlyMap<string, ExplainContracts["accessDimensions"][number]>,
  subject: Subject,
  action: string
): Omit<ExplainRow, "policy"> {
  const grants = predicate.conditions.filter(isGrant)
  if (grants.length !== 1) throw new Error("internal: one grant per predicate")
  const grant = must(grants[0])
  const filter = grantFilter(predicate, grant, rights, action)
  const mine = predicate.conditions.filter((c) => !isGrant(c))
  const { inner } = extentOf(predicate)
  return {
    kind: "permissive",
    extent: typeof inner === "string" ? inner : "dimension",
    hasRight: `EXISTS (SELECT 1 FROM ${subject.granted} g WHERE ${filter})`,
    carrierMatch:
      mine.length === 0
        ? "TRUE"
        : mine
            .map((condition) => carrierMatch(condition, dimensions, subject))
            .join(" AND "),
    roles: `ARRAY(SELECT DISTINCT x.role FROM ${subject.granted} g CROSS JOIN LATERAL (VALUES (g.role_id), (g.custom_role)) AS x(role) WHERE ${filter} AND x.role IS NOT NULL ORDER BY x.role)`,
  }
}

/**
 * Рядок неявного читання рядка контейнера (спека прав контейнера §1): не
 * грант, тож без ролей і обсягу; `carrier_match` — рядок серед контейнерів з
 * дієвим призначенням `subject`: для викликача — функція фактів, як у RLS,
 * для `p_user` — її живий варіант `rights_container_held_of`.
 */
function asContainerRow(
  predicate: RightsPredicate,
  policy: string,
  subject: Subject
): ExplainRow {
  const [condition, ...rest] = predicate.conditions
  if (condition?.kind !== "column" || rest.length > 0)
    throw new Error("internal: as_container is one set condition")
  const { fn, args, field } = condition.set
  const held =
    subject.sets === "current"
      ? call(fn, args)
      : call(F.containerHeldOf, [subject.user, ...args])
  return {
    policy,
    kind: "permissive",
    extent: null,
    hasRight: "TRUE",
    carrierMatch: `EXISTS (SELECT 1 FROM ${held} h WHERE h.${quoteIdent(must(field))} = ${row(condition.column)})`,
    roles: NO_ROLES,
  }
}

const isGrant = (condition: PredicateCondition) =>
  condition.kind === "boolean" ||
  (condition.kind === "column" && condition.grantDependent)

/**
 * Рядки прав `p_user`, що дають грант предиката (`docs/architecture/rights.md`
 * «Функції прав»), — ті самі, що читає функція множини політики: скоуплений
 * об'єкт — рядки рівня скоупу зі скоупом рядка (`rights_any`/`own`/`dim`),
 * контейнерний предикат — рядки рівня контейнера з контейнером рядка
 * (`rights_container`), нескоуплений — будь-які рядки, крім контейнерних
 * (`has_right`). `action` — дія предиката: та сама, з якою його побудував
 * `rightsPredicates`.
 */
function grantFilter(
  predicate: RightsPredicate,
  grant: PredicateCondition,
  rights: TableRightsContract,
  action: string
): string {
  const { inner, container } = extentOf(predicate)
  const [name, dimension] =
    typeof inner === "string"
      ? [inner, "NULL"]
      : ["dimension", uuidLiteral(inner.dimensionId)]
  const column = columnOf(grant)
  const level =
    column === undefined
      ? "g.level <> 'container'"
      : container
        ? `g.level = 'container' AND g.container = ${row(column)}`
        : `g.level = 'scope' AND g.scope = ${row(column)}`
  return `${level} AND g.object = ${sqlLiteral(rights.kindLabel)} AND g.action = ${sqlLiteral(action)} AND g.extent = ${sqlLiteral(name)} AND g.dimension_id IS NOT DISTINCT FROM ${dimension}`
}

/** Обсяг предиката без контейнера й чи це предикат у контейнері. */
function extentOf(predicate: RightsPredicate): {
  inner: ProjectionExtent
  container: boolean
} {
  const { extent } = predicate
  if (extent === "as_container")
    throw new Error("internal: as_container has no grant extent")
  return typeof extent === "object" && "container" in extent
    ? { inner: extent.inner, container: true }
    : { inner: extent, container: false }
}

const columnOf = (condition: PredicateCondition): string | undefined =>
  condition.kind === "boolean" ? undefined : condition.column

/**
 * Носій рядка ∈ множини `p_user` (`docs/architecture/rights.md` «Функції
 * прав»): функцію множини поточного користувача замінює її варіант `_of` з
 * `p_user`. Дослівна функція виміру знає лише поточного користувача: для себе —
 * вона сама, для іншого — `NULL` (невідомо), а не FALSE.
 */
function carrierMatch(
  condition: PredicateCondition,
  dimensions: ReadonlyMap<string, ExplainContracts["accessDimensions"][number]>,
  subject: Subject
): string {
  switch (condition.kind) {
    case "currentUser":
      // Носій на «Користувачів» — сам `p_user`, лише дійсний, як у
      // `current_user_id()`; недійсний — FALSE, як і порожня множина.
      return `COALESCE(${row(condition.column)} = ${subject.valid}, FALSE)`
    case "column": {
      const { fn, args } = condition.set
      const column = row(condition.column)
      // Викликач — функції множини політики як є.
      if (subject.sets === "current") return inSet(call(fn, args), column)
      if (same(fn, F.myMembers)) {
        return inSet(call(F.membersOf, [subject.user, ...args]), column)
      }
      if (same(fn, F.dimensionValues)) {
        const dimension = must(dimensions.get(must(args[0])))
        return "function" in dimension.values
          ? currentOnly(inSet(call(fn, args), column), subject)
          : inSet(call(F.dimensionValuesOf, [subject.user, ...args]), column)
      }
      throw new Error(`internal: no analysis variant of ${qualified(fn)}`)
    }
    case "boolean":
      throw new Error("internal: a boolean condition is always a grant")
  }
}

/**
 * Межа тенанта: скоуп рядка ∈ множини скоупів `p_user`. Функцію множини
 * членства має варіант `rights_scope_set_of`; дослівна функція множини знає
 * лише поточного користувача. Поточний користувач — запит межі RLS
 * (`scopeSetSelect`): та сама закрита обгортка з закріпленням скоупу
 * (Р-F1-3) і умова рівня факту службового актора дослівної функції (спека
 * М9 §5.2) — пояснення й RLS судять одну межу.
 */
function scopeSetMatch(
  contracts: Pick<ExplainContracts, "membership">,
  scope: NonNullable<AccessContract["scope"]>,
  column: string,
  subject: Subject
): string {
  const own = inSet(`(${scopeSetSelect(scope)})`, column)
  if (subject.sets === "current") return own
  const membership = contracts.membership.some(
    (m) =>
      m.scopeKindId === scope.scopeKindId &&
      m.setFunction !== undefined &&
      same(m.setFunction, scope.setFunction)
  )
  return membership
    ? inSet(
        call(F.scopeSetOf, [subject.user, uuidLiteral(scope.scopeKindId)]),
        column
      )
    : currentOnly(own, subject)
}

/** Для іншого користувача множина невідома — `NULL`, а не FALSE. */
const currentOnly = (match: string, subject: Subject) =>
  `CASE WHEN ${subject.user} = ${CURRENT_USER} THEN ${match} ELSE NULL END`

/**
 * Значення ∈ множини — строго TRUE чи FALSE: `EXISTS` істинний рівно тоді,
 * коли істинне `= ANY` політики, а `NULL` носія не робить відповідь невідомою.
 */
const inSet = (set: string, column: string) =>
  `EXISTS (SELECT 1 FROM ${set} AS v(value) WHERE v.value = ${column})`

const row = (column: string) => `r.${quoteIdent(column)}`

const same = (a: QualifiedName, b: QualifiedName) =>
  a.schema === b.schema && a.name === b.name

function renderRow(r: ExplainRow): string {
  return `  SELECT ${sqlLiteral(r.policy)}::text AS policy, ${sqlLiteral(r.kind)}::text AS kind, ${r.extent === null ? "NULL" : sqlLiteral(r.extent)}::text AS extent, ${r.hasRight} AS has_right, ${r.carrierMatch} AS carrier_match, ${r.roles} AS roles`
}
