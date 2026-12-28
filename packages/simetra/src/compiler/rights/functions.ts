import {
  PLATFORM_SCHEMA,
  PROVIDER_IDENTITY_SOURCES,
  RIGHTS_COLUMNS,
  HAS_RIGHT_FUNCTION_NAME,
  RIGHTS_ANY_FUNCTION_NAME,
  RIGHTS_MINE_FUNCTION_NAME,
  RIGHTS_MY_SCOPES_FUNCTION_NAME,
  ZERO_UUID,
  deletionMarkColumn,
  keyColumn,
  quoteIdent,
  tabularParentColumn,
  type AttributeCase,
  type GrantPurpose,
  type PhysicalSnapshot,
  type PhysicalTable,
  type StandardColumnDef,
} from "simetra/model"
import {
  mainTableOf,
  type AssignmentSourceContract,
  type CompiledAssignedOn,
  type CompiledRoleLevel,
  type Contracts,
  type ProjectionExtent,
  type QualifiedName,
  type RightsCatalogContract,
  type RightsContract,
  type RightsExtent,
  type RightsLevelKey,
  type RightsProjectionRow,
  type SourceConditionContract,
  type MembershipSourceContract,
  type UsersContract,
  qualified,
  tableRights,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import {
  CURRENT_USER,
  closedFunction,
  memberScopesBody,
  verbatimScopeSetBody,
  withinPin,
  type ClosedFunctionShape,
} from "../membership-functions"
import { sha256HexSync } from "../sha256"
import { dollarTag } from "../movement-functions"
import type { CreationNode } from "../sql/dependencies"
import { executeGrants } from "../sql/execute-grants"
import type { SqlParser } from "../sql/parse"
import { generatedUnit, type SqlUnit } from "../sql/units"
import {
  actionAllowsExtent,
  allowedActions,
  compareExtents,
  levelAllowsExtent,
} from "./expand"
import { levelKey } from "./facts"
import { must } from "./references"
import {
  SNAPSHOT_TABLES,
  dispatcherFunction,
  snapshotDispatcher,
  snapshotInputs,
  type SnapshotFact,
} from "./actor-snapshot"
import {
  GLOBAL_SERVICE_LEVEL,
  hasServiceUsersTable,
  isServiceUserSql,
  serviceLevelFilter,
} from "./service-users"
import { rightsLevelOf } from "./system-catalogs"
import { INVITATION_JOURNAL_TABLE } from "./admin-tables"
import { sqlLiteral } from "../stages/model"
import { standardColumn } from "../standard-column"
import { CURRENT_PIN, VERBATIM_SCOPE_SET_FUNCTION } from "../platform/names"

const platform = (name: string): QualifiedName => ({
  schema: PLATFORM_SCHEMA,
  name,
})

/**
 * Імена функцій прав (`docs/architecture/rights.md` «Функції прав»): одне місце
 * для генератора, будівника умов і тестів.
 */
export const RIGHTS_FUNCTIONS = {
  projection: platform("rights_projection"),
  bump: platform("rights_bump"),
  versions: platform("rights_versions"),
  projectionVersion: platform("rights_projection_version"),
  fullAccessRoles: platform("rights_full_access_roles"),
  roleGrants: platform("rights_role_grants"),
  requires: platform("rights_requires"),
  denials: platform("rights_denials"),
  domain: platform("rights_domain"),
  roles: platform("rights_roles"),
  sourceKeys: platform("rights_source_keys"),
  myScopes: platform(RIGHTS_MY_SCOPES_FUNCTION_NAME),
  myScopesLive: platform("rights_my_scopes_live"),
  mine: platform(RIGHTS_MINE_FUNCTION_NAME),
  minePair: platform(RIGHTS_MINE_FUNCTION_NAME),
  mineLive: platform("rights_mine_live"),
  any: platform(RIGHTS_ANY_FUNCTION_NAME),
  own: platform("rights_own"),
  dim: platform("rights_dim"),
  container: platform("rights_container"),
  containerHeld: platform("rights_container_held"),
  hasRight: platform(HAS_RIGHT_FUNCTION_NAME),
  require: platform("rights_require"),
  requireScope: platform("rights_require_scope"),
  myMembers: platform("rights_my_members"),
  myMembersLive: platform("rights_my_members_live"),
  dimensionValues: platform("rights_dimension_values"),
  dimensionValuesLive: platform("rights_dimension_values_live"),
  scopeSet: VERBATIM_SCOPE_SET_FUNCTION,
  scopeSetLive: platform("rights_scope_set_live"),
  visibleUsers: platform("rights_visible_users"),
  scopesOf: platform("rights_scopes_of"),
  detailOf: platform("rights_detail_of"),
  serviceScope: platform("rights_service_scope"),
  containerHeldOf: platform("rights_container_held_of"),
  membersOf: platform("rights_members_of"),
  dimensionValuesOf: platform("rights_dimension_values_of"),
  scopeSetOf: platform("rights_scope_set_of"),
  visibleUsersOf: platform("rights_visible_users_of"),
  member: platform("rights_member"),
  who: platform("rights_who"),
  explain: platform("rights_explain"),
  journalOf: platform("rights_journal_of"),
  invitationJournalOf: platform("invitation_journal_of"),
} as const satisfies Record<string, QualifiedName>

/**
 * Чиї права рахує шаблон (`docs/architecture/rights.md` «Функції прав»): вираз
 * користувача й функції його множин. Функції поточного користувача й варіанти
 * аналізу `_of` — те саме тіло з іншим користувачем, тож друга реалізація
 * призначень, дельт, замикання чи «моїх скоупів» неможлива.
 */
export interface RightsUser {
  /** Дійсний користувач чи `NULL` — некорельований вираз. */
  user: string
  /** Множина «мої скоупи» цього користувача. */
  scopes: string
  /** Учасники цього користувача виду скоупу `scopeKind`. */
  members: (scopeKind: string) => string
  /**
   * Права цього користувача для пари (SQL-вирази). Рядки пари й дії читач
   * фільтрує сам: публічна пара дає ще й вимоги дії, решта — усі права.
   */
  rights: (action: string, object: string) => string
  /**
   * Поточний користувач сесії: лише його множину знають дослівні функції
   * проєкту (виміру, множини скоупу).
   */
  current: boolean
}

const CURRENT: RightsUser = {
  user: CURRENT_USER,
  scopes: call(RIGHTS_FUNCTIONS.myScopes),
  members: (scopeKind) => call(RIGHTS_FUNCTIONS.myMembers, [scopeKind]),
  rights: (action, object) => call(RIGHTS_FUNCTIONS.minePair, [action, object]),
  current: true,
}

/**
 * Поточний користувач живих варіантів (`docs/architecture/rights.md` «Функції
 * прав»): вкладені множини — теж живі варіанти, бо публічна функція в
 * транзакції зі знімком повернула б знімок, а живий факт рахується лише з живих
 * таблиць.
 */
export const LIVE: RightsUser = {
  user: CURRENT_USER,
  scopes: call(RIGHTS_FUNCTIONS.myScopesLive),
  members: (scopeKind) => call(RIGHTS_FUNCTIONS.myMembersLive, [scopeKind]),
  rights: () => call(RIGHTS_FUNCTIONS.mineLive),
  current: true,
}

/**
 * Користувач аргументу `p_user` варіанта `fn`. Діє лише дійсний — та сама
 * умова, що в `current_user_id()`; інакше вираз — `NULL` і варіант порожній,
 * як і права недійсного поточного користувача. Без «Користувачів» дійсність
 * не визначена, тож аргумент — як є. Вкладені множини кличуть варіанти з
 * тим самим аргументом: кожен перевіряє дійсність сам.
 */
export function userOf(
  fn: QualifiedName,
  contracts: RightsFunctionContracts
): RightsUser {
  return rightsUserOf(param(fn, "p_user"), contracts)
}

/**
 * Користувач SQL-виразу `p` (не поточний) — ядро `userOf`: та сама умова
 * дійсності й ті самі варіанти множин `_of`, тож суд над видавцем запрошення
 * не має другої форми «дійсного користувача».
 */
export function rightsUserOf(
  p: string,
  contracts: Pick<RightsFunctionContracts, "users">
): RightsUser {
  const { users } = contracts
  const key = users === undefined ? "" : `u.${quoteIdent(users.keyColumn)}`
  return {
    user:
      users === undefined
        ? p
        : `(SELECT ${key} FROM ${qualified(users.table)} u WHERE ${key} = ${p} AND NOT u.${quoteIdent(users.invalidColumn)})`,
    scopes: call(RIGHTS_FUNCTIONS.scopesOf, [p]),
    members: (scopeKind) => call(RIGHTS_FUNCTIONS.membersOf, [p, scopeKind]),
    rights: () => call(RIGHTS_FUNCTIONS.detailOf, [p]),
    current: false,
  }
}

/**
 * Хто виконує функції множини й помічники (`docs/architecture/rights.md`
 * «Функції прав»): роль запиту користувача і роль команд. Функції даних не
 * виконує ніхто, крім власника: їх кличуть лише функції `definer`.
 */
const SET_ROLES: readonly GrantPurpose[] = ["user", "command"]

/**
 * Хто виконує функції аналізу прав
 * (`docs/architecture/rights-administration.md` «Аналіз прав»): без гостя — у
 * нього немає користувача, а аналіз розкриває чужі права.
 */
export const ANALYSIS_ROLES: readonly GrantPurpose[] = ["user", "command"]

/**
 * Дослівна функція множини виду скоупу (`setFunction` об'єктом): її вихід —
 * факт актора `scopeSets` (`docs/architecture/rights.md` «Політики читання»).
 */
export interface ScopeSetFunction {
  scopeKindId: string
  fn: QualifiedName
}

/**
 * Xid транзакції для читання знімка: без призначеного xid охорона факту не
 * пускає до таблиць знімка, а `txid_current()` видав би xid читанню.
 */
const SNAPSHOT_XID = "txid_current_if_assigned()"

/** Контракти, з яких генератор будує функції. */
export type RightsFunctionContracts = Pick<
  Contracts,
  | "rights"
  | "roles"
  | "rightsProjection"
  | "rightsCatalogs"
  | "accessDimensions"
  | "membership"
  | "membershipSources"
  | "assignmentSources"
  | "users"
> & {
  scopeSetFunctions: readonly ScopeSetFunction[]
  /**
   * Чи є в проєкті читач закріплення `simetra.current_pin()` (Р-F1-2): гейт
   * аналізу кличе його лише тоді, інакше посилався б на відсутню функцію.
   */
  pinReader: boolean
}

interface Declaration {
  fn: QualifiedName
  /** Аргументи з іменами — у `CREATE`, лише типи — у `GRANT`. */
  args: readonly [name: string, type: string][]
  returns: string
  body: string
  shape: ClosedFunctionShape | "rows" | "stable" | "write" | "dispatcher"
  grants?: readonly GrantPurpose[]
  requires?: readonly CreationNode[]
}

/**
 * Чи є в проєкті `simetra.current_user_id()` (`docs/architecture/rights.md`
 * «Джерела членства й призначень», спека користувачів §7) — одне місце, з яким
 * звіряються шар сесії, генератор прав і генератори політик. Функцію дає шар
 * «Користувачів», а без них — лише прийняте джерело членства, де `sub` і є id
 * користувача (С8): колонка користувача джерела порівнюється з ним напряму.
 */
export function hasSessionUser(
  // Структурно, а не `Pick<Contracts>`: правила стадії 4 судять до побудови
  // контрактів і дають лише факти файлів.
  contracts: { users?: unknown; membershipSources: readonly unknown[] }
): boolean {
  return (
    contracts.users !== undefined ||
    (contracts.membershipSources.length > 0 &&
      PROVIDER_IDENTITY_SOURCES.subjectIsUserId)
  )
}

/**
 * Чи є в проєкті функції прав — одне місце, з яким
 * звіряються генератор функцій і генератор політик: політика, що кличе
 * неіснуючу функцію, не застосувалась би. Без жодної `Role` прав немає; без
 * функції поточного користувача — теж (fail-closed,
 * `docs/architecture/rights.md` «Суть»).
 */
export function hasRightsFunctions(contracts: {
  roles: readonly unknown[]
  users?: unknown
  membershipSources: readonly unknown[]
}): boolean {
  return contracts.roles.length > 0 && hasSessionUser(contracts)
}

/**
 * Чи має проєкт знімок актора (`docs/architecture/rights-administration.md`
 * «Знімок прав актора»): без довідників прав команда прав не змінює, а без
 * функцій прав знімати нічого.
 */
export function hasActorSnapshot(
  contracts: Pick<
    Contracts,
    "rightsCatalogs" | "roles" | "users" | "membershipSources"
  >
): boolean {
  return contracts.rightsCatalogs.length > 0 && hasRightsFunctions(contracts)
}

/**
 * Чи є межа видимості «Користувачів» (`docs/architecture/rights.md` «Політики
 * читання»): функції прав, самі «Користувачі» й хоч одне членство — довідник чи
 * прийняте джерело; без учасників «моїх скоупів» множина звелася б до «я».
 */
export function hasVisibleUsers(contracts: {
  roles: readonly unknown[]
  users?: unknown
  membership: readonly unknown[]
  membershipSources: readonly unknown[]
}): boolean {
  return (
    hasRightsFunctions(contracts) &&
    contracts.users !== undefined &&
    (contracts.membership.length > 0 || contracts.membershipSources.length > 0)
  )
}

/**
 * Функції прав у схемі `simetra` (`docs/architecture/rights.md` «Функції прав»)
 * — згенеровані одиниці без власника, як механіка рядків: вони спільні для всіх
 * об'єктів. Без жодної `Role` функцій немає. Фізичні колонки системних
 * довідників і контейнерів генератор бере зі знімка за походженням колонки, а
 * не за іменем.
 */
export function buildRightsUnits(
  contracts: RightsFunctionContracts,
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  if (!hasRightsFunctions(contracts)) return []
  const F = RIGHTS_FUNCTIONS
  const text = (name: string): [string, string] => [name, "text"]
  const uuid = (name: string): [string, string] => [name, "uuid"]
  const rows = (
    fn: QualifiedName,
    columns: readonly Column[],
    values: Value[][]
  ): Declaration => ({
    fn,
    args: [],
    returns: table(columns),
    body: rowsBody(columns, values),
    shape: "rows",
  })
  const definer = (
    fn: QualifiedName,
    args: Declaration["args"],
    returns: string,
    body: string
  ): Declaration => ({ fn, args, returns, body, shape: "definer" })
  // Варіант аналізу (`docs/architecture/rights.md` «Функції прав»): без
  // `EXECUTE`, його кличуть лише функції аналізу від власника.
  const variant = (
    fn: QualifiedName,
    args: Declaration["args"],
    returns: string,
    body: string
  ): Declaration => ({
    fn,
    args: [uuid("p_user"), ...args],
    returns,
    body,
    shape: "stable",
  })
  // Живий варіант факту актора (`docs/architecture/rights.md` «Функції прав»):
  // без `EXECUTE`, його кличуть лише функції від власника — інакше роль запиту
  // обійшла б знімок.
  const live = (
    fn: QualifiedName,
    args: Declaration["args"],
    returns: string,
    body: string
  ): Declaration => ({ fn, args, returns, body, shape: "stable" })
  const analysis = (
    fn: QualifiedName,
    args: Declaration["args"],
    returns: string,
    body: string
  ): Declaration => ({
    ...definer(fn, args, returns, body),
    grants: ANALYSIS_ROLES,
  })
  const of = (fn: QualifiedName) => userOf(fn, contracts)
  // Знімок актора (`docs/architecture/rights.md` «Функції прав»): публічні
  // функції фактів мають дві гілки — знімок транзакції й живий варіант; без
  // довідників прав знімати нічого, і тіла — як були.
  const snapshot = contracts.rightsCatalogs.length > 0
  const pair: MinePair = {
    action: param(F.minePair, "p_action"),
    object: param(F.minePair, "p_object"),
  }
  // Права актора: диспетчер між двома згенерованими тілами
  // `mineBody` — над входами знімка й над живими входами; без знімка —
  // одне живе тіло.
  const mine = (
    fn: QualifiedName,
    args: Declaration["args"],
    filter?: MinePair
  ): Declaration =>
    snapshot
      ? {
          fn,
          args,
          returns: table(MINE_COLUMNS),
          shape: "dispatcher",
          body: snapshotDispatcher(
            "rights",
            mineBody(
              CURRENT,
              contracts.users,
              false,
              snapshotInputs(SNAPSHOT_XID),
              filter
            ),
            mineBody(
              LIVE,
              contracts.users,
              false,
              liveInputs(contracts, physical, attributeCase, LIVE),
              filter
            )
          ),
        }
      : definer(
          fn,
          args,
          table(MINE_COLUMNS),
          mineBody(
            CURRENT,
            contracts.users,
            false,
            liveInputs(contracts, physical, attributeCase, CURRENT),
            filter
          )
        )
  // Решта публічних функцій фактів — той самий диспетчер, що й
  // `rights_mine`: SQL-функцію з двома гілками Postgres планував на кожен
  // виклик цілою разом з охоронами. Без знімка — одне тіло `current`;
  // функцію без тіла `current` (`rights_scope_set`) без знімка дає генератор
  // членства (закрита обгортка, Р-F1-3).
  const fact = (
    fn: QualifiedName,
    args: Declaration["args"],
    returns: string,
    which: SnapshotFact,
    snapshotSql: string,
    liveSql: string,
    current: string | undefined
  ): Declaration =>
    snapshot || current === undefined
      ? {
          fn,
          args,
          returns,
          shape: "dispatcher",
          body: snapshotDispatcher(which, snapshotSql, liveSql),
        }
      : definer(fn, args, returns, current)
  const heldObject = param(F.containerHeld, "p_object")
  const declarations: Declaration[] = [
    rows(F.projection, PROJECTION_COLUMNS, projectionRows(contracts)),
    rows(F.requires, REQUIRES_COLUMNS, requiresRows(contracts.rights)),
    rows(F.denials, DENIALS_COLUMNS, denialRows(contracts.rights)),
    rows(F.domain, DOMAIN_COLUMNS, domainRows(contracts)),
    rows(F.roles, ROLES_COLUMNS, rolesRows(contracts)),
    rows(F.sourceKeys, SOURCE_KEYS_COLUMNS, sourceKeysRows(contracts)),
    fact(
      F.myScopes,
      [],
      table(MY_SCOPES_COLUMNS),
      "scopes",
      `SELECT s.scope_kind_id, s.scope, s.member\nFROM ${qualified(SNAPSHOT_TABLES.scopes)} s\nWHERE s.xid = ${SNAPSHOT_XID}`,
      `SELECT l.scope_kind_id, l.scope, l.member\nFROM ${call(F.myScopesLive)} l`,
      myScopesBody(contracts, physical, CURRENT)
    ),
    live(
      F.myScopesLive,
      [],
      table(MY_SCOPES_ORIGIN_COLUMNS),
      myScopesBody(contracts, physical, LIVE, true)
    ),
    variant(
      F.scopesOf,
      [],
      table(MY_SCOPES_COLUMNS),
      myScopesBody(contracts, physical, of(F.scopesOf))
    ),
    mine(F.mine, []),
    mine(F.minePair, [text("p_action"), text("p_object")], pair),
    live(
      F.mineLive,
      [],
      table(MINE_COLUMNS),
      mineBody(
        LIVE,
        contracts.users,
        false,
        liveInputs(contracts, physical, attributeCase, LIVE)
      )
    ),
    variant(
      F.detailOf,
      [],
      table(DETAIL_COLUMNS),
      mineBody(
        of(F.detailOf),
        contracts.users,
        true,
        liveInputs(contracts, physical, attributeCase, of(F.detailOf))
      )
    ),
    // Межа тенанта службового актора дослівної функції множини (спека М9
    // §5.2, `scopeSetSelect`): той самий предикат рівня факту, що правило
    // членства й фільтр джерел. `definer`: межу судять політики від ролі
    // запиту, а факт рівня ролям не відкритий.
    ...(contracts.users !== undefined && contracts.scopeSetFunctions.length > 0
      ? [
          definer(
            F.serviceScope,
            [uuid("p_scope_kind"), uuid("p_scope")],
            "boolean",
            `SELECT ${serviceLevelFilter(
              contracts.users,
              hasServiceUsersTable(physical),
              CURRENT_USER,
              {
                scopeKindId: param(F.serviceScope, "p_scope_kind"),
                scope: param(F.serviceScope, "p_scope"),
              }
            )!}`
          ),
        ]
      : []),
    definer(
      F.any,
      [text("p_action"), text("p_object")],
      "SETOF uuid",
      scopesBody(F.any, "any")
    ),
    definer(
      F.own,
      [text("p_action"), text("p_object")],
      "SETOF uuid",
      scopesBody(F.own, "own")
    ),
    definer(
      F.dim,
      [text("p_action"), text("p_object"), uuid("p_dimension")],
      "SETOF uuid",
      scopesBody(F.dim, "dimension")
    ),
    definer(
      F.container,
      [
        text("p_action"),
        text("p_object"),
        text("p_extent"),
        uuid("p_dimension"),
      ],
      "SETOF uuid",
      containerBody()
    ),
    // Контейнери з дієвим призначенням актора (спека прав контейнера §1) —
    // факт `rights` з тими самими гілками й входами, що `rights_mine`.
    // Диспетчер plpgsql граф залежностей не читає, тож таблиці входів знімка
    // — явні ребра.
    {
      ...fact(
        F.containerHeld,
        [text("p_object")],
        table(HELD_COLUMNS),
        "rights",
        containerHeldBody(
          snapshotInputs(SNAPSHOT_XID),
          contracts.rights,
          heldObject
        ),
        containerHeldBody(
          liveInputs(contracts, physical, attributeCase, LIVE),
          contracts.rights,
          heldObject
        ),
        containerHeldBody(
          liveInputs(contracts, physical, attributeCase, CURRENT),
          contracts.rights,
          heldObject
        )
      ),
      ...(snapshot
        ? {
            requires: [SNAPSHOT_TABLES.typed, SNAPSHOT_TABLES.containers].map(
              (t): CreationNode => ({ type: "table", ...t })
            ),
          }
        : {}),
    },
    // Варіант аналізу факту (спека прав контейнера §1): живий, як інші `_of`,
    // тож пояснення неявного читання для іншого користувача — відоме.
    variant(
      F.containerHeldOf,
      [text("p_object")],
      table(HELD_COLUMNS),
      containerHeldBody(
        liveInputs(contracts, physical, attributeCase, of(F.containerHeldOf)),
        contracts.rights,
        param(F.containerHeldOf, "p_object")
      )
    ),
    definer(
      F.hasRight,
      [
        text("p_action"),
        text("p_object"),
        text("p_extent"),
        uuid("p_dimension"),
      ],
      "boolean",
      hasRightBody()
    ),
    definer(
      F.myMembers,
      [uuid("p_scope_kind")],
      "SETOF uuid",
      membersBody(F.myMembers, CURRENT)
    ),
    live(
      F.myMembersLive,
      [uuid("p_scope_kind")],
      "SETOF uuid",
      membersBody(F.myMembersLive, LIVE)
    ),
    variant(
      F.membersOf,
      [uuid("p_scope_kind")],
      "SETOF uuid",
      membersBody(F.membersOf, of(F.membersOf))
    ),
    fact(
      F.dimensionValues,
      [uuid("p_dimension")],
      "SETOF uuid",
      "values",
      `SELECT v.value\nFROM ${qualified(SNAPSHOT_TABLES.values)} v\nWHERE v.xid = ${SNAPSHOT_XID}\n  AND v.dimension_id = ${param(F.dimensionValues, "p_dimension")}`,
      `SELECT l.value\nFROM ${call(F.dimensionValuesLive, [param(F.dimensionValues, "p_dimension")])} AS l(value)`,
      dimensionValuesBody(contracts, F.dimensionValues, CURRENT)
    ),
    live(
      F.dimensionValuesLive,
      [uuid("p_dimension")],
      "SETOF uuid",
      dimensionValuesBody(contracts, F.dimensionValuesLive, LIVE)
    ),
    variant(
      F.dimensionValuesOf,
      [uuid("p_dimension")],
      "SETOF uuid",
      dimensionValuesBody(
        contracts,
        F.dimensionValuesOf,
        of(F.dimensionValuesOf)
      )
    ),
    // Множина дослівної функції виду: межа тенанта й ядро команди
    // читають її через обгортку, тож під знімком вона рахується на початок
    // транзакції.
    ...(snapshot
      ? [
          fact(
            F.scopeSet,
            [uuid("p_scope_kind")],
            "SETOF uuid",
            "scopeSets",
            `SELECT s.scope\nFROM ${qualified(SNAPSHOT_TABLES.scopeSets)} s\nWHERE s.xid = ${SNAPSHOT_XID}\n  AND s.scope_kind_id = ${param(F.scopeSet, "p_scope_kind")}`,
            `SELECT l.value\nFROM ${call(F.scopeSetLive, [param(F.scopeSet, "p_scope_kind")])} AS l(value)`,
            undefined
          ),
        ]
      : []),
    live(
      F.scopeSetLive,
      [uuid("p_scope_kind")],
      "SETOF uuid",
      scopeSetLiveBody(contracts.scopeSetFunctions)
    ),
    variant(
      F.scopeSetOf,
      [uuid("p_scope_kind")],
      "SETOF uuid",
      scopeSetOfBody(contracts, of(F.scopeSetOf))
    ),
    ...(hasVisibleUsers(contracts)
      ? [
          definer(
            F.visibleUsers,
            [],
            "SETOF uuid",
            visibleUsersBody(contracts, physical, CURRENT)
          ),
          variant(
            F.visibleUsersOf,
            [],
            "SETOF uuid",
            visibleUsersBody(contracts, physical, of(F.visibleUsersOf))
          ),
        ]
      : []),
    analysis(
      F.member,
      [uuid("p_scope_kind"), uuid("p_scope"), uuid("p_member")],
      table(MEMBER_COLUMNS),
      memberBody(contracts, physical)
    ),
    analysis(
      F.who,
      [
        text("p_action"),
        text("p_object"),
        uuid("p_scope_kind"),
        uuid("p_scope"),
      ],
      table(WHO_COLUMNS),
      whoBody(contracts, physical, attributeCase)
    ),
  ]
  if (contracts.rightsCatalogs.length > 0) {
    declarations.push(
      rows(
        F.fullAccessRoles,
        FULL_ACCESS_ROLES_COLUMNS,
        contracts.roles
          .filter((role) => role.fullAccess)
          .map((role) => [
            role.roleId,
            ...storageValues(rightsLevelOf(role.assignedOn, contracts)),
          ])
      ),
      {
        fn: F.roleGrants,
        args: [
          text("p_level"),
          uuid("p_level_id"),
          uuid("p_archetype"),
          ["p_delta", "jsonb"],
        ],
        returns: table(PROJECTION_COLUMNS.slice(1)),
        body: roleGrantsBody(),
        shape: "stable",
      },
      {
        fn: F.bump,
        args: [uuid("p_scope_kind"), uuid("p_scope")],
        returns: "void",
        shape: "write",
        requires: [
          { type: "table", schema: PLATFORM_SCHEMA, name: "rights_versions" },
        ],
        body: [
          "BEGIN",
          `  INSERT INTO ${qualified(F.versions)} AS v (scope_kind_id, scope, version)`,
          "  VALUES (p_scope_kind, p_scope, 1)",
          "  ON CONFLICT (scope_kind_id, scope) DO UPDATE SET version = v.version + 1;",
          "END;",
        ].join("\n"),
      },
      analysis(
        F.journalOf,
        [uuid("p_scope_kind"), uuid("p_scope"), ["p_limit", "integer"]],
        table(journalColumns(physical)),
        journalBody(contracts, physical)
      ),
      // Журнал запрошень (спека запрошень §2) — той самий гейт, що журнал
      // прав; функція є лише разом із його таблицею, тобто з видом із
      // запрошеннями.
      ...(physical.tables.some(
        (t) =>
          t.schema === INVITATION_JOURNAL_TABLE.schema &&
          t.name === INVITATION_JOURNAL_TABLE.name
      )
        ? [
            analysis(
              F.invitationJournalOf,
              [uuid("p_scope_kind"), uuid("p_scope")],
              table(journalColumns(physical, INVITATION_JOURNAL_TABLE)),
              invitationJournalBody(contracts, physical)
            ),
          ]
        : []),
      definer(
        F.versions,
        [],
        "TABLE (scope_kind_id uuid, scope uuid, version bigint)",
        [
          `SELECT s.scope_kind_id, s.scope, coalesce(v.version, 0::bigint)`,
          `FROM (SELECT DISTINCT m.scope_kind_id, m.scope FROM ${call(F.myScopes)} m`,
          `      UNION SELECT '${ZERO_UUID}'::uuid, '${ZERO_UUID}'::uuid) s`,
          `LEFT JOIN ${qualified(F.versions)} v USING (scope_kind_id, scope)`,
        ].join("\n")
      )
    )
  }
  const render = ({
    fn,
    args,
    returns,
    body,
    shape,
    grants,
    requires,
  }: Declaration): SqlUnit[] => {
    const named = args.map(([name, type]) => `${name} ${type}`).join(", ")
    const types = args.map(([, type]) => type).join(", ")
    const signature = `${qualified(fn)}(${named})`
    const tag = dollarTag(body)
    const sql =
      shape === "write"
        ? `CREATE OR REPLACE FUNCTION ${signature} RETURNS ${returns} LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS ${tag}\n${body}\n${tag};`
        : shape === "stable"
          ? `CREATE OR REPLACE FUNCTION ${signature} RETURNS ${returns} LANGUAGE sql STABLE SET search_path = '' AS ${tag}\n${body}\n${tag};`
          : shape === "dispatcher"
            ? dispatcherFunction(signature, returns, body)
            : shape === "rows"
              ? rowsFunction(signature, returns, body)
              : closedFunction(signature, returns, body, shape)
    return [
      sql,
      ...executeGrants(
        `${qualified(fn)}(${types})`,
        grants ??
          (shape === "definer" || shape === "dispatcher" ? SET_ROLES : [])
      ),
    ].map((text, i): SqlUnit => ({
      ...generatedUnit(text, PLATFORM_SCHEMA, parse),
      module,
      generator: "rights",
      ...(i === 0 && requires !== undefined ? { requires } : {}),
    }))
  }
  const units = declarations
    .flatMap(render)
    .sort((a, b) => compareStrings(a.identity, b.identity))
  if (contracts.rightsCatalogs.length > 0) {
    const version = sha256HexSync(units.map((unit) => unit.sql).join("\n"))
    units.push(
      ...render({
        fn: F.projectionVersion,
        args: [],
        returns: "text",
        body: `SELECT ${sqlLiteral(version)}::text`,
        shape: "data",
        grants: SET_ROLES,
      })
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Та сама форма рядків і те саме замикання, що у власних правах: зміна
 * вимог не може розійтися між перевіркою приросту й читанням прав актора.
 */
function roleGrantsBody(): string {
  const F = RIGHTS_FUNCTIONS
  const p = (name: string) => param(F.roleGrants, name)
  const shape = `NULL::text AS storage, NULL::uuid AS storage_id, NULL::uuid AS scope, NULL::uuid AS container, NULL::uuid AS custom_role, ${p("p_archetype")} AS archetype, ${p("p_level")} AS level, ${p("p_level_id")} AS level_id`
  return [
    "WITH typed AS (",
    `  SELECT r.role_id FROM ${call(F.roles)} r`,
    `  WHERE r.role_id = ${p("p_archetype")} AND r.level = ${p("p_level")} AND r.level_id IS NOT DISTINCT FROM ${p("p_level_id")}`,
    "), deltas AS (",
    `  SELECT d.object, d.action, d.extent, d.dimension AS dimension_id, d.effect`,
    `  FROM jsonb_to_recordset(${p("p_delta")}) AS d(object text, action text, extent text, dimension uuid, effect text)`,
    "), role_rows AS (",
    // Віднімання `deny` — `EXCEPT` (хеш, `NULL` виміру рівні нативно), а не
    // корельований `NOT EXISTS` над CTE (`docs/architecture/rights.md` «Форма
    // предиката»): рядки архетипу — дії з проєкції, без `NULL` в об'єкті, дії й
    // обсязі, тож `=` і рівність `EXCEPT` збігаються; дублікати знімає
    // `DISTINCT` результату.
    `  SELECT ${shape}, k.object, k.action, k.extent, k.dimension_id`,
    "  FROM (",
    `    SELECT p.object, p.action, p.extent, p.dimension_id FROM typed r JOIN ${call(F.projection)} p ON p.role_id = r.role_id`,
    "    EXCEPT",
    `    SELECT d.object, d.action, d.extent, d.dimension_id FROM ${deniedRows([])} d`,
    "  ) k",
    "  UNION ALL",
    `  SELECT ${shape}, d.object, d.action, d.extent, d.dimension_id`,
    `  FROM typed r CROSS JOIN deltas d JOIN ${call(F.domain)} m`,
    `    ON m.level = ${p("p_level")} AND m.level_id IS NOT DISTINCT FROM ${p("p_level_id")}`,
    "   AND m.object = d.object AND m.action = d.action AND m.extent = d.extent AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id",
    "  WHERE d.effect = 'allow'",
    `), closure_1 AS (\n${closurePass("role_rows", CLOSURE_COLUMNS)}\n), closure_2 AS (\n${closurePass("closure_1", CLOSURE_COLUMNS)}\n)`,
    "SELECT DISTINCT object, action, extent, dimension_id FROM closure_2",
  ].join("\n")
}

// --- Функції даних --------------------------------------------------------

export type Column = readonly [name: string, type: string]
export type Value = string | null

const PROJECTION_COLUMNS: readonly Column[] = [
  ["role_id", "uuid"],
  ["object", "text"],
  ["action", "text"],
  ["extent", "text"],
  ["dimension_id", "uuid"],
]
const REQUIRES_COLUMNS: readonly Column[] = [
  ["object", "text"],
  ["action", "text"],
  ["required", "text"],
]
const DENIALS_COLUMNS: readonly Column[] = [
  ["object", "text"],
  ["action", "text"],
  ["denied", "text"],
]
const DOMAIN_COLUMNS: readonly Column[] = [
  ["level", "text"],
  ["level_id", "uuid"],
  ["object", "text"],
  ["action", "text"],
  ["extent", "text"],
  ["dimension_id", "uuid"],
]
const ROLES_COLUMNS: readonly Column[] = [
  ["role_id", "uuid"],
  ["level", "text"],
  ["level_id", "uuid"],
  ["storage", "text"],
  ["storage_id", "uuid"],
]
const SOURCE_KEYS_COLUMNS: readonly Column[] = [
  ["source_id", "uuid"],
  ["key", "text"],
  ["role_id", "uuid"],
]
const FULL_ACCESS_ROLES_COLUMNS: readonly Column[] = [
  ["role_id", "uuid"],
  ["storage", "text"],
  ["storage_id", "uuid"],
]
const MY_SCOPES_COLUMNS: readonly Column[] = [
  ["scope_kind_id", "uuid"],
  ["scope", "uuid"],
  ["member", "uuid"],
]
/**
 * Мої скоупи з походженням рядка: `catalog` — рядок довідника членства, бо
 * функції членства виду читають лише такі, а не рядки прийнятих джерел.
 */
const MY_SCOPES_ORIGIN_COLUMNS: readonly Column[] = [
  ...MY_SCOPES_COLUMNS,
  ["catalog", "boolean"],
]
const MINE_COLUMNS: readonly Column[] = [
  ["level", "text"],
  ["level_id", "uuid"],
  ["scope", "uuid"],
  ["container", "uuid"],
  ["object", "text"],
  ["action", "text"],
  ["extent", "text"],
  ["dimension_id", "uuid"],
]
/**
 * Рядки прав з походженням (`docs/architecture/rights-administration.md`
 * «Аналіз прав»): архетип, кастомна роль і чи дав рядок архетип, чи дельта
 * `allow`.
 */
const DETAIL_COLUMNS: readonly Column[] = [
  ...MINE_COLUMNS,
  ["role_id", "uuid"],
  ["custom_role", "uuid"],
  ["via", "text"],
]
/**
 * Права учасника в скоупі запиту з походженням
 * (`docs/architecture/rights-administration.md` «Аналіз прав»).
 */
const MEMBER_COLUMNS: readonly Column[] = [
  ["object", "text"],
  ["action", "text"],
  ["extent", "text"],
  ["dimension_id", "uuid"],
  ["container", "uuid"],
  ["role_id", "uuid"],
  ["custom_role", "uuid"],
  ["via", "text"],
]
/**
 * Хто має право через ролі рівня запиту
 * (`docs/architecture/rights-administration.md` «Аналіз прав»).
 */
const WHO_COLUMNS: readonly Column[] = [
  ["user_id", "uuid"],
  ["member", "uuid"],
  ["role_id", "uuid"],
  ["custom_role", "uuid"],
  ["extent", "text"],
  ["dimension_id", "uuid"],
  ["container", "uuid"],
]

/** Пара (обсяг, вимір) рядка: вимір — лише в обсягу `dimension`. */
function extentValues(extent: ProjectionExtent): [string, Value] {
  return typeof extent === "string"
    ? [extent, null]
    : ["dimension", extent.dimensionId]
}

function projectionExtent(extent: RightsExtent): ProjectionExtent {
  return extent.form === "dimension"
    ? { dimensionId: extent.dimensionId }
    : extent.form
}

function levelValues(level: CompiledRoleLevel): [string, Value] {
  switch (level.level) {
    case "scope":
      return ["scope", level.scopeKindId]
    case "container":
      return ["container", level.containerId]
    default:
      return [level.level, null]
  }
}

interface DomainEntry {
  contract: RightsContract
  action: string
  extent: ProjectionExtent
}

/**
 * Домен рівня (`docs/architecture/rights-administration.md` «Системні об'єкти
 * прав»): кожна дія кожного об'єкта, яку рівень дозволяє, на кожному
 * підтриманому обсязі, який рівень має. Ті самі правила, що в розгортанні ролі
 * (`allowedActions`, `levelAllowsExtent`), тож дельта не дасть кастомній ролі
 * нічого, чого не дав би грант її архетипу; з них же розгорнуто `fullAccess`
 * (`docs/architecture/rights.md` «Рівні призначення»). `explicit` — як у
 * `allowedActions`: домен дельти (`domainRows`, `rightsDomainRows`) — явний
 * грант, тож `create` кореня глобальна кастомна роль отримати може (⊆ стримує);
 * розгортання `fullAccess` — ні.
 */
function levelDomain(
  level: CompiledRoleLevel,
  rights: readonly RightsContract[],
  explicit: boolean
): DomainEntry[] {
  return rights.flatMap((contract) => {
    const allowed = allowedActions(level, contract, explicit)
    if (allowed === undefined) return []
    return contract.actions.flatMap(({ action, extents }) =>
      allowed.has(action)
        ? extents
            .map(projectionExtent)
            .filter(
              (extent) =>
                levelAllowsExtent(level, extent) &&
                actionAllowsExtent(contract, action, extent)
            )
            .map((extent) => ({ contract, action, extent }))
        : []
    )
  })
}

/** The desired delta domain for each archetype, using the rights generator's level rules. */
export function rightsDomainRows(
  contracts: Pick<Contracts, "rights" | "roles">
): {
  roleId: string
  object: string
  action: string
  extent: string
  dimensionId: string | null
}[] {
  return contracts.roles.flatMap((role) =>
    levelDomain(role.assignedOn, contracts.rights, true).map((entry) => {
      const [extent, dimensionId] = extentValues(entry.extent)
      return {
        roleId: role.roleId,
        object: entry.contract.kindLabel,
        action: entry.action,
        extent,
        dimensionId,
      }
    })
  )
}

/**
 * Рядки проєкції з розгорнутим `fullAccess` (`docs/architecture/rights.md`
 * «Рівні призначення»): роль з повними правами отримує явні рядки всього домену
 * свого рівня, тож гілки обходу в SQL немає. Порядок — порядок проєкції. Одне
 * місце для таблиці проєкції й для попередження на вид скоупу: «хто читає» в
 * попередженні — рівно те, що побачать політики.
 */
export function expandedProjection(
  contracts: Pick<Contracts, "rights" | "roles" | "rightsProjection">
): Pick<RightsProjectionRow, "roleId" | "objectId" | "action" | "extent">[] {
  const rows = new Map<
    string,
    Pick<RightsProjectionRow, "roleId" | "objectId" | "action" | "extent">
  >()
  const add = (
    roleId: string,
    objectId: string,
    action: string,
    extent: ProjectionExtent
  ) => {
    const [extentName, dimension] = extentValues(extent)
    rows.set(
      JSON.stringify([roleId, objectId, action, extentName, dimension]),
      {
        roleId,
        objectId,
        action,
        extent,
      }
    )
  }
  for (const row of contracts.rightsProjection) {
    add(row.roleId, row.objectId, row.action, row.extent)
  }
  for (const role of contracts.roles) {
    if (!role.fullAccess) continue
    for (const entry of levelDomain(role.assignedOn, contracts.rights, false)) {
      add(role.roleId, entry.contract.objectId, entry.action, entry.extent)
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      compareStrings(a.roleId, b.roleId) ||
      compareStrings(a.objectId, b.objectId) ||
      compareStrings(a.action, b.action) ||
      compareExtents(a.extent, b.extent)
  )
}

function projectionRows(contracts: RightsFunctionContracts): Value[][] {
  const byObject = new Map(contracts.rights.map((c) => [c.objectId, c]))
  return expandedProjection(contracts).map((row) => [
    row.roleId,
    must(byObject.get(row.objectId)).kindLabel,
    row.action,
    ...extentValues(row.extent),
  ])
}

/** Вимоги дій — уже транзитивне замикання контракту (`RightsAction.requires`). */
function requiresRows(rights: readonly RightsContract[]): Value[][] {
  return rights.flatMap((contract) =>
    contract.actions.flatMap(({ action, requires }) =>
      requires.map((required) => [contract.kindLabel, action, required])
    )
  )
}

/** Що ще знімає заборона дії (`RightsAction.deniedWith`, ADR-0205). */
function denialRows(rights: readonly RightsContract[]): Value[][] {
  return rights.flatMap((contract) =>
    contract.actions.flatMap(({ action, deniedWith = [] }) =>
      deniedWith.map((denied) => [contract.kindLabel, denied, action])
    )
  )
}

/** Домени рівнів, на яких є ролі, — кожен рівень раз, у порядку ролей. */
function domainRows(contracts: RightsFunctionContracts): Value[][] {
  const levels = new Map<string, CompiledRoleLevel>()
  for (const role of contracts.roles) {
    levels.set(levelKey(role.assignedOn), role.assignedOn)
  }
  return [...levels.values()].flatMap((level) =>
    levelDomain(level, contracts.rights, true).map(
      ({ contract, action, extent }) => [
        ...levelValues(level),
        contract.kindLabel,
        action,
        ...extentValues(extent),
      ]
    )
  )
}

/**
 * Рівні ролей і рівень зберігання їхніх призначень
 * (`docs/architecture/rights.md` «Джерела членства й призначень») — стала
 * генератора з `rightsLevelOf`: `NULL` — «кожен користувач» чи рівень, покритий
 * прийнятим джерелом, тож рядок довідника призначень такої ролі не вмикає.
 */
function rolesRows(contracts: RightsFunctionContracts): Value[][] {
  return contracts.roles.map((role) => [
    role.roleId,
    ...levelValues(role.assignedOn),
    ...storageValues(rightsLevelOf(role.assignedOn, contracts)),
  ])
}

/**
 * Ключі ролей у прийнятих джерелах призначень (`docs/architecture/rights.md`
 * «Джерела членства й призначень»): (джерело, ключ) → архетип. Стала
 * генератора, тож невідомий ключ у даних цілі не з'єднується ні з чим
 * (fail-closed).
 */
function sourceKeysRows(contracts: RightsFunctionContracts): Value[][] {
  return contracts.roles.flatMap((role) =>
    role.sourceKeys.map(({ sourceId, key }) => [sourceId, key, role.roleId])
  )
}

function storageValues(level: RightsLevelKey | undefined): [Value, Value] {
  if (level === undefined) return [null, null]
  return level.level === "global"
    ? ["global", null]
    : ["scope", level.scopeKindId]
}

function table(columns: readonly Column[]): string {
  return `TABLE (${columns.map(([name, type]) => `${quoteIdent(name)} ${type}`).join(", ")})`
}

/**
 * Функція таблиці прав (`docs/architecture/rights.md` «Функції прав»):
 * `plpgsql`, бо її план живе на з'єднанні. Функцію `sql` з `SET search_path`
 * Postgres не вбудовує й планує все тіло на кожен виклик.
 */
export function rowsFunction(
  signature: string,
  returns: string,
  body: string
): string {
  const tag = dollarTag(body)
  return `CREATE OR REPLACE FUNCTION ${signature} RETURNS ${returns} LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS ${tag}\n${body}\n${tag};`
}

/**
 * Рядки таблиці прав: один літерал масиву на колонку, а не `VALUES`, — інакше
 * план на кожному з'єднанні тримав би окремий вузол на кожне значення.
 */
export function rowsBody(columns: readonly Column[], rows: Value[][]): string {
  const arrays = columns.map(
    ([, type], i) =>
      `    ${sqlLiteral(arrayText(rows.map((row) => must(row[i]))))}::${type}[]`
  )
  return [
    "BEGIN",
    "  RETURN QUERY SELECT * FROM unnest(",
    arrays.join(",\n"),
    `  ) AS v(${columns.map(([name]) => name).join(", ")});`,
    "END",
  ].join("\n")
}

/** Текст масиву Postgres: кожне значення в лапках, тож `NULL` без них — лише `null`. */
function arrayText(values: readonly Value[]): string {
  const items = values.map((v) =>
    v === null ? "NULL" : `"${v.replace(/["\\]/g, "\\$&")}"`
  )
  return `{${items.join(",")}}`
}

/**
 * Рядки сталими `VALUES` з типами — підзапит усередині тіла функції прав; без
 * рядків — порожня множина тих самих типів.
 */
function valuesBody(columns: readonly Column[], rows: Value[][]): string {
  const names = columns.map(([name]) => name).join(", ")
  if (rows.length === 0) return emptySet(columns)
  const value = (v: Value, type: string) =>
    v === null ? `NULL::${type}` : `${sqlLiteral(v)}::${type}`
  const lines = rows.map(
    (row) =>
      `  (${row.map((v, i) => value(v, must(columns[i])[1])).join(", ")})`
  )
  return [
    `SELECT ${names}`,
    `FROM (VALUES`,
    lines.join(",\n"),
    `) AS v(${names})`,
  ].join("\n")
}

function emptySet(columns: readonly Column[]): string {
  return `SELECT ${columns.map(([name, type]) => `NULL::${type} AS ${name}`).join(", ")} WHERE false`
}

// --- Функції множини ------------------------------------------------------

/**
 * Мої скоупи (`docs/architecture/rights.md` «Функції прав»): єдине місце, що
 * читає таблиці членства й прийняті джерела членства, — учасник поточного
 * користувача за видом скоупу, за тією самою умовою, що функція множини
 * членства. Без членства — порожня множина. Множину поточного користувача
 * звужує закріплення (Р-F1-4): з цього тіла виводяться всі його факти й знімок,
 * тож інша умова не потрібна. Варіант `_of` рахує чужі права й закріплення не
 * бере (Р-F1-5): звуження цілі запобіжника робило б його fail-open.
 */
function myScopesBody(
  contracts: RightsFunctionContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  whose: RightsUser,
  withOrigin = false
): string {
  const origin = (catalog: boolean) =>
    withOrigin ? `, ${catalog ? "true" : "false"} AS catalog` : ""
  const pinned = (scope: string) =>
    whose.current ? [`  AND ${withinPin(scope)}`] : []
  const catalogs = contracts.membership.map((m) => {
    const user = `m.${quoteIdent(m.userColumn)}`
    return [
      `SELECT ${uuidLiteral(m.scopeKindId)} AS scope_kind_id, m.${quoteIdent(m.scopeColumn)} AS scope, m.${quoteIdent(m.keyColumn)} AS member${origin(true)}`,
      `FROM ${qualified(m.table)} m`,
      `WHERE ${user} IS NOT NULL`,
      `  AND ${user} = ${whose.user}`,
      ...pinned(`m.${quoteIdent(m.scopeColumn)}`),
    ].join("\n")
  })
  const sources = contracts.membershipSources.map((source) => {
    const user = `s.${quoteIdent(source.user)}`
    return [
      `SELECT ${uuidLiteral(source.scopeKindId)} AS scope_kind_id, s.${quoteIdent(source.scope)} AS scope, s.${quoteIdent(source.member)} AS member${origin(false)}`,
      `FROM ${qualified(source.table)} s`,
      `WHERE ${user} IS NOT NULL`,
      `  AND ${user} = ${whose.user}`,
      // Колонка скоупу прийнятої таблиці може бути nullable: рядок без скоупу
      // членства не дає (fail-closed, як `NULL` активності), інакше жива гілка
      // «моїх скоупів» і версій розійшлася б зі знімком, де скоуп NOT NULL.
      `  AND s.${quoteIdent(source.scope)} IS NOT NULL`,
      ...activeCondition("s", source.active).map((c) => `  AND ${c}`),
      ...sourceConditions("s", source.where).map((c) => `  AND ${c}`),
      ...memberSourceFilter(contracts, physical, source, "s").map(
        (c) => `  AND ${c}`
      ),
      ...pinned(`s.${quoteIdent(source.scope)}`),
    ].join("\n")
  })
  const branches = [...catalogs, ...sources]
  if (branches.length === 0)
    return emptySet(withOrigin ? MY_SCOPES_ORIGIN_COLUMNS : MY_SCOPES_COLUMNS)
  return branches.join("\nUNION ALL\n")
}

/**
 * Фільтр рівня службового користувача рядка прийнятого джерела членства
 * (Р-ПМ1-13): рівень рядка — вид джерела й скоуп рядка. Один для кожного
 * читача рядків джерела членства за користувачем.
 */
export function memberSourceFilter(
  contracts: Pick<Contracts, "users">,
  physical: Pick<PhysicalSnapshot, "tables">,
  source: Pick<MembershipSourceContract, "scopeKindId" | "scope" | "user">,
  alias: string
): string[] {
  const filter = serviceLevelFilter(
    contracts.users,
    hasServiceUsersTable(physical),
    `${alias}.${quoteIdent(source.user)}`,
    {
      scopeKindId: uuidLiteral(source.scopeKindId),
      scope: `${alias}.${quoteIdent(source.scope)}`,
    }
  )
  return filter === undefined ? [] : [filter]
}

/**
 * Фільтр рівня службового користувача рядка прийнятого джерела призначень, що
 * зберігається глобально (глобальне джерело й джерело нескоупленого
 * контейнера): учасник там і є користувач, рівень — глобальний (Р-ПМ1-13).
 */
function globalSourceFilter(
  contracts: Pick<Contracts, "users">,
  physical: Pick<PhysicalSnapshot, "tables">,
  user: string
): string[] {
  const filter = serviceLevelFilter(
    contracts.users,
    hasServiceUsersTable(physical),
    user,
    GLOBAL_SERVICE_LEVEL
  )
  return filter === undefined ? [] : [filter]
}

/**
 * Умова активності рядка прийнятого джерела: `IS TRUE`, тож `NULL` прав не дає
 * (fail-closed); без змапованої колонки активний кожен рядок.
 */
function activeCondition(alias: string, column: string | undefined): string[] {
  return column === undefined ? [] : [`${alias}.${quoteIdent(column)} IS TRUE`]
}

/**
 * Кон'юнкти умови рядків прийнятого джерела чи його таблиці ролей
 * (`docs/architecture/rights.md` «Джерела членства й призначень»): рівність
 * колонки літералу чи `IS [NOT] NULL`. Умова лише звужує, а `NULL = <літерал>`
 * рядка не дає (fail-closed). Ті самі кон'юнкти читає план ключів ролей, тож
 * форма — одна.
 */
export function sourceConditions(
  alias: string,
  conditions: readonly SourceConditionContract[]
): string[] {
  return conditions.map((condition) => {
    const column = `${alias}.${quoteIdent(condition.column)}`
    if ("isNull" in condition) {
      return `${column} IS ${condition.isNull ? "" : "NOT "}NULL`
    }
    const { equals } = condition
    switch (condition.type) {
      case "uuid":
        return `${column} = ${uuidLiteral(String(equals))}`
      case "boolean":
        return `${column} = ${equals === true ? "TRUE" : "FALSE"}`
      default:
        return `${column} = ${sqlLiteral(equals)}`
    }
  })
}

/**
 * З'єднання рядка джерела `src` з таблицею ролей `sr`
 * (`docs/architecture/rights.md` «Джерела членства й призначень»): посилання й
 * умова ролі. Одне місце для гілки джерела `rights_mine` і запиту ключів плану:
 * розійдися вони — план називав би ключі рядків, яких функції прав не читають,
 * чи мовчав би про ті, що читають. Без таблиці ролей — порожньо.
 */
export function roleTableJoin(source: AssignmentSourceContract): string[] {
  const { roleTable } = source
  if (roleTable === undefined) return []
  return [
    `JOIN ${qualified(roleTable.table)} sr`,
    `  ON ${[
      `sr.${quoteIdent(roleTable.id)} = src.${quoteIdent(source.role)}`,
      ...sourceConditions("sr", roleTable.where),
    ].join("\n AND ")}`,
  ]
}

/**
 * Видимі «Користувачі» (`docs/architecture/rights.md` «Політики читання»): я ∪
 * користувачі учасників тих моїх скоупів, де маю `read@any` на «Користувачах».
 * Скоуп із правом визначає саме це тіло: політика `any` нескоуплених
 * «Користувачів» бере право з будь-якого скоупу, тож скоуп, де є лише `own`,
 * тут не рахується. Рівні права — переліком дозволених: контейнерний рядок і
 * «кожен користувач» скоупу не називають.
 *
 * Право й мій скоуп, мій скоуп і членство зіставляються за видом і значенням:
 * id скоупів різних видів можуть збігтися. Глобальне право теж іде через «мої
 * скоупи», тож закріплення звужує і його. Права рахуються раз на тіло
 * (`granted`), а скоуп шукається в хешованій множині: `OR` в умові з'єднання
 * порівнював би кожен мій скоуп з кожним рядком прав.
 */
function visibleUsersBody(
  contracts: RightsFunctionContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  whose: RightsUser
): string {
  const { objectId } = must(contracts.users)
  const object = sqlLiteral(
    must(contracts.rights.find((c) => c.objectId === objectId)).kindLabel
  )
  const granted = [
    `SELECT r.level, r.level_id, r.scope`,
    `FROM ${whose.rights("'read'", object)} r`,
    `WHERE r.object = ${object}`,
    `  AND r.action = 'read'`,
    `  AND r.extent = 'any'`,
  ].join("\n")
  const opened = [
    `SELECT o.scope_kind_id, o.scope`,
    `FROM ${whose.scopes} o`,
    `WHERE EXISTS (SELECT 1 FROM granted g WHERE g.level = 'global')`,
    `   OR (o.scope_kind_id, o.scope) IN (SELECT g.level_id, g.scope FROM granted g WHERE g.level = 'scope')`,
  ].join("\n")
  // Псевдонім відкритого скоупу — не `m` і не `s`: їх займають гілки
  // `scopeMembers`, і умова скоупу порівняла б рядок сам із собою.
  const members = scopeMembers(
    contracts,
    physical,
    { kind: "o.scope_kind_id", scope: "o.scope" },
    undefined
  )
  const users = [
    `SELECT ${whose.user}`,
    `WHERE ${whose.user} IS NOT NULL`,
    `UNION`,
    `SELECT u.user_id`,
    `FROM opened o`,
    `CROSS JOIN LATERAL (`,
    indent(members.join("\nUNION ALL\n")),
    `) u`,
  ].join("\n")
  return withCtes(
    [
      ["granted", granted],
      ["opened", opened],
    ],
    users
  )
}

/**
 * Входи `rights_mine` (`docs/architecture/rights.md` «Функції прав»): рядки CTE
 * `typed` (мої призначення, типізовані рівнем ролі), `containers` і `deltas`.
 * Кожен — самодостатній запит: його читає `mineBody`, а знімок пише в таблиці
 * входів дослівно, тож гілки знімка й живої оцінки — те саме тіло.
 */
export interface MineInputs {
  typed: string
  containers: string
  deltas: string
}

/** Контракти, з яких генератори рахують входи `rights_mine`. */
export type MineInputContracts = Pick<
  RightsFunctionContracts,
  "rights" | "rightsCatalogs" | "assignmentSources" | "users"
>

/**
 * Входи `rights_mine` з живих таблиць для користувача `user`: призначення
 * читають його «мої скоупи», тож `my_scopes` і `assignments` — усередині
 * `typed`, а не CTE тіла, що входи лише читає.
 */
export function liveInputs(
  contracts: MineInputContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  user: RightsUser
): MineInputs {
  return {
    typed: withCtes(
      [
        [
          "my_scopes",
          `SELECT s.scope_kind_id, s.scope, s.member\nFROM ${user.scopes} s`,
        ],
        ["assignments", assignmentsCte(contracts, physical, style, user)],
      ],
      typedCte(contracts.assignmentSources.length > 0)
    ),
    containers: containersCte(contracts.rights, physical, style),
    deltas: deltasCte(contracts.rightsCatalogs, physical, style),
  }
}

/** Входи набору видачі: входи `rights_mine` і носії `fullAccess` набору. */
export interface IssueInputs extends MineInputs {
  /** `SELECT level, level_id, scope` — як рядки `rights_tx_holders`. */
  holders: string
}

/**
 * Входи набору видачі запрошення (спека запрошень §5, крок 9): ті самі генератори й фільтри
 * дієвості, що `liveInputs`, але за переліком id призначень довідника рівня
 * `catalog` (`ids` — SQL-вираз `uuid[]`), а не за користувачем: учасник, що
 * очікує, ще ні в чиїх «моїх скоупах». Носії `fullAccess` — за архетипом
 * прямого призначення набору, без актора: користувача в учасника ще немає.
 * Дельти — лише довідника набору: кастомна роль призначення — того самого
 * рівня й тенанта. Рядок `typed` несе ще й id призначення (`assignment`):
 * функція прийняття пише його в `rights_tx_typed.assignment`, а живий шлях
 * цієї колонки не має, тож його SQL не змінюється.
 */
export function issueInputs(
  contracts: Pick<MineInputContracts, "rights">,
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  ids: string
): IssueInputs {
  const typed = withCtes(
    [["assignments", catalogAssignments(catalog, physical, style, { ids })]],
    typedCte(false, true)
  )
  const storage = storageSql(catalog.level)
  return {
    typed,
    containers: containersCte(contracts.rights, physical, style),
    deltas: deltasCte([catalog], physical, style),
    holders: [
      `SELECT DISTINCT ${sqlLiteral(catalog.level.level)}::text AS level, ${storage.storageId} AS level_id, t.scope`,
      `FROM (\n${indent(typed)}\n) t`,
      `JOIN ${call(RIGHTS_FUNCTIONS.fullAccessRoles)} f`,
      `  ON f.role_id = t.archetype`,
      ` AND f.storage_id IS NOT DISTINCT FROM ${storage.storageId}`,
      `WHERE t.custom_role IS NULL`,
    ].join("\n"),
  }
}

/** `WITH` з CTE `[ім'я, тіло, матеріалізація?]` перед запитом `tail`. */
function withCtes(
  ctes: readonly (readonly [string, string, string?])[],
  tail: string
): string {
  return [
    `WITH ${ctes.map(([name, sql, materialized = ""]) => `${name} AS ${materialized}(\n${indent(sql)}\n)`).join(",\n")}`,
    tail,
  ].join("\n")
}

/**
 * Пара права: дія й мітка об'єкта — SQL-вирази. Тіло з парою рахує лише рядки
 * цієї мітки з дією пари чи її вимогою.
 */
export interface MinePair {
  action: string
  object: string
}

/**
 * Фільтр рядка `alias` за парою: дія пари ∪ її транзитивні вимоги. Контракт —
 * рядки повного тіла з цією міткою й дією множини, точно: замикання з'єднує
 * вимоги лише в межах мітки, а `rights_requires` транзитивно замкнене, тож
 * кожна вимога рядка множини — теж у множині; вікно `deny` розбите за
 * міткою й дією, тож фільтр бере розбиття цілими. Рядки `deny` він судить за
 * дією, яку вони знімають (`deniedRows`), а не за дією дельти: `append` вимог
 * не має, і заборони `write` пара `append` інакше не побачила б.
 */
function pairFilter(alias: string, pair: MinePair): string {
  return `${alias}.object = ${pair.object} AND ${alias}.action = ANY (ARRAY[${pair.action}] || ARRAY(SELECT q.required FROM ${call(RIGHTS_FUNCTIONS.requires)} q WHERE q.object = ${pair.object} AND q.action = ${pair.action}))`
}

/**
 * Рядки заборони з CTE `deltas` — по одному на дію, яку заборона знімає: сама
 * дія дельти й дія, чий `deniedWith` її називає (`rights_denials`, ADR-0205).
 * Один вираз для обох форм віднімання — `EXCEPT` і вікна `denied`. `columns` —
 * колонки дельти понад об'єкт, дію, обсяг і вимір, `where` — ще одна умова
 * на дельту.
 *
 * Форму тримає швидкодія живого читання. Дельти проходяться раз: їх не
 * матеріалізовано, а живі — усіх тенантів. `LEFT JOIN` лишає їх зовнішньою
 * стороною, тож у вкладений цикл вони не потрапляють. Масив сталої довжини дає
 * планувальнику точну оцінку, а корельований підзапит на рядок множив би її на
 * тисячу; дельта без пари дає ще рядок з `NULL` у дії, який нічого не знімає.
 */
function deniedRows(columns: readonly string[], where = ""): string {
  const own = columns.map((column) => `d.${column}, `).join("")
  return (
    `(SELECT ${own}d.object, unnest(ARRAY[d.action, x.denied]) AS action, d.extent, d.dimension_id FROM deltas d` +
    ` LEFT JOIN ${call(RIGHTS_FUNCTIONS.denials)} x ON x.object = d.object AND x.action = d.action` +
    ` WHERE d.effect = 'deny'${where})`
  )
}

/**
 * Лише дельти кастомних ролей актора: без умови живе читання везло б у вікно
 * заборони всіх тенантів. Масив рахується раз (`InitPlan`).
 */
const HELD_CUSTOM_ROLES =
  " AND d.custom_role = ANY (ARRAY(SELECT h.custom_role FROM held h WHERE h.custom_role IS NOT NULL))"

/**
 * Права користувача (`docs/architecture/rights.md` «Функції прав»): призначення
 * з довідників прав, рядки їхніх ролей, замикання вимог і рядки «кожного
 * користувача». Кожен запобіжник — окрема умова, яку мутаційний DB-сценарій
 * прибирає поодинці. `detail` додає походження рядка — лише вихідними
 * колонками: тіло без них — рівно тіло `rights_mine`. Входи — живі
 * (`liveInputs`) чи зі знімка транзакції; `user` тіла — лише для рядків
 * «кожного користувача», яких службовий користувач не має (спека М9 §5.1):
 * умова виду — за `users`, без «Користувачів» службових користувачів немає.
 */
export function mineBody(
  user: Pick<RightsUser, "user">,
  users: Pick<UsersContract, "table" | "keyColumn" | "kindColumn"> | undefined,
  detail: boolean,
  inputs: MineInputs,
  pair?: MinePair
): string {
  const also = (alias: string) =>
    pair === undefined ? "" : ` AND ${pairFilter(alias, pair)}`
  const via = (source: string) => (detail ? `, '${source}'::text AS via` : "")
  const closure = detail ? DETAIL_CLOSURE_COLUMNS : CLOSURE_COLUMNS
  const ctes: [string, string, string?][] = [
    ["typed", inputs.typed],
    ["containers", inputs.containers],
    ["held", heldCte()],
    // Дельти — не матеріалізований CTE (`docs/architecture/rights.md` «Форма
    // предиката»): гілка `allow` з'єднує їх з призначеннями, і з оцінкою в
    // кілька рядків планувальник бере вкладений цикл, що перечитує
    // матеріалізовані дельти всіх тенантів на кожен рядок. Без матеріалізації
    // умова кастомної ролі доходить до таблиці дельт — індекс власника рядка
    // ТЧ, а не перебір. Індекс ТЧ скоупленого виду веде колонкою скоупу, тож
    // гілка `allow` рівняє і її (`scope_key` зі скоупом призначення): кастомна
    // роль — того самого тенанта, що й призначення
    // (`docs/architecture/rights-administration.md` «Системні об'єкти прав»),
    // тож умова лише відкриває індекс.
    ["deltas", inputs.deltas, "NOT MATERIALIZED "],
    [
      "role_rows",
      // Кастомна роль — рядки архетипу без збігів `deny` (з точністю до
      // обсягу й виміру) і дельти `allow` з домену рівня архетипу; невідома
      // мітка, дія, обсяг чи вимір у домен не входить і не діє (fail-closed).
      // Збіг `deny` — вікно за ключем збігу над рядками архетипу й `deny`, а
      // не корельований `NOT EXISTS` над CTE дельт усіх тенантів
      // (`docs/architecture/rights.md` «Форма предиката»): той перечитував
      // дельти на кожен рядок ролі. Розбиття вікна рівняє `NULL` — як `IS NOT
      // DISTINCT FROM` для `storage_id` і виміру; для `storage` і `custom_role`
      // збіг через `=`, тож рядки `deny` з `NULL` там у вікно не беруться:
      // рядок архетипу без кастомної ролі не знімається. Звуження `deny` до ролей
      // актора (`HELD_CUSTOM_ROLES`) результату не міняє: вікно розбите за
      // `custom_role`, а рядки назовні дає лише `held`.
      [
        `SELECT ${CLOSURE_COLUMNS.output.map((c) => `w.${c}`).join(", ")}${detail ? ", w.via" : ""}`,
        `FROM (`,
        `  SELECT c.*, bool_or(c.deny) OVER (PARTITION BY c.storage, c.storage_id, c.custom_role, c.object, c.action, c.extent, c.dimension_id) AS denied`,
        `  FROM (`,
        `    SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, p.object, p.action, p.extent, p.dimension_id${via("archetype")}, false AS deny`,
        `    FROM held h`,
        `    JOIN ${call(RIGHTS_FUNCTIONS.projection)} p ON p.role_id = h.archetype`,
        ...(pair === undefined ? [] : [`    WHERE ${pairFilter("p", pair)}`]),
        `    UNION ALL`,
        `    SELECT d.storage, d.storage_id, NULL, NULL, d.custom_role, NULL, NULL, NULL, d.object, d.action, d.extent, d.dimension_id${detail ? ", NULL AS via" : ""}, true`,
        `    FROM ${deniedRows(["storage", "storage_id", "custom_role"], HELD_CUSTOM_ROLES)} d`,
        `    WHERE d.storage IS NOT NULL AND d.custom_role IS NOT NULL AND d.action IS NOT NULL${also("d")}`,
        `  ) c`,
        `) w`,
        `WHERE NOT w.deny AND NOT w.denied`,
        `UNION ALL`,
        `SELECT h.storage, h.storage_id, h.scope, h.container, h.custom_role, h.archetype, h.level, h.level_id, d.object, d.action, d.extent, d.dimension_id${via("delta")}`,
        `FROM held h`,
        `JOIN deltas d`,
        `  ON d.storage = h.storage`,
        ` AND d.storage_id IS NOT DISTINCT FROM h.storage_id`,
        ` AND d.custom_role = h.custom_role`,
        ` AND d.scope_key = coalesce(h.scope, ${GLOBAL_SCOPE_KEY})`,
        `JOIN ${call(RIGHTS_FUNCTIONS.domain)} m`,
        `  ON m.level = h.level`,
        ` AND m.level_id IS NOT DISTINCT FROM h.level_id`,
        ` AND m.object = d.object`,
        ` AND m.action = d.action`,
        ` AND m.extent = d.extent`,
        ` AND m.dimension_id IS NOT DISTINCT FROM d.dimension_id`,
        `WHERE d.effect = 'allow'${also("d")}`,
      ].join("\n"),
    ],
    // Замикання вимог у межах одного призначення (`docs/architecture/rights.md`
    // «Складання»): рядок лишається, якщо кожна його вимога є в тому самому
    // призначенні на тому самому обсязі (і вимірі) чи на `any`. Рівно два
    // проходи — найбільша нерухома точка, бо `rights_requires` транзитивно
    // замкнене (y ∈ req(x) ⇒ req(y) ⊆ req(x)). Прохід 1 фіксує шар `any`:
    // `x@any` тримається лише на `y@any`, а `y@any` прохід 1 зняв би лише за
    // браком `z@any` для z ∈ req(y) ⊆ req(x) — тоді `x@any` теж зняв би. Прохід
    // 2 фіксує шари `own` і вимірів: `y@e`, на якому тримається `x@e` після
    // проходу 2, міг би впасти в проході 3 лише за браком `z@e` і `z@any`, z ∈
    // req(x) — але їх уже перевірено для `x@e`. Один прохід недостатній через
    // різницю обсягів: коли лишились `post@own`, `update@any` і `read@own`,
    // прохід 1 знімає `update@any` (немає `read@any`), і лише прохід 2 —
    // `post@own`, що тримався на `update@any`. Рекурсивний CTE віднімання не
    // виражає.
    ["closure_1", closurePass("role_rows", closure)],
    ["closure_2", closurePass("closure_1", closure)],
  ]
  return withCtes(
    ctes,
    [
      `SELECT c.level, c.level_id, c.scope, c.container, c.object, c.action, c.extent, c.dimension_id${detail ? ", c.archetype AS role_id, c.custom_role AS custom_role, c.via AS via" : ""}`,
      `FROM closure_2 c`,
      `UNION`,
      // «Кожен користувач» призначень не має: його рядки — без скоупу й
      // контейнера, лише для дійсного користувача.
      `SELECT r.level, r.level_id, NULL::uuid, NULL::uuid, p.object, p.action, p.extent, p.dimension_id${detail ? `, r.role_id AS role_id, NULL::uuid AS custom_role${via("archetype")}` : ""}`,
      ...everyUserRows(),
      `  AND ${user.user} IS NOT NULL${also("p")}`,
      ...(users === undefined
        ? []
        : [`  AND NOT ${isServiceUserSql(users, user.user)}`]),
    ].join("\n")
  )
}

/**
 * Дієві призначення актора з їхнім контейнером (CTE `held`).
 * Контейнер — лише в архетипу контейнерного рівня й лише існуючий
 * контейнер того самого тенанта (`docs/architecture/rights-administration.md`
 * «Системні об'єкти прав»): inner join, тож `NULL`, неіснуючий чи чужий
 * контейнер не дає рядка. Вид скоупу контейнера зіставлено явно з видом скоупу
 * рядка призначення, а не лише через рівень зберігання архетипу (`typed`):
 * скоуп без виду нічого не означає (`docs/architecture/rights.md` «Функції
 * прав»). Вид — колонка `scope_kind_id`, а не `storage_id`: у рядка джерела там
 * id джерела (`docs/architecture/rights.md` «Джерела членства й призначень»).
 * Позначка видалення контейнера прав не відкликає: права зникають із вилученням
 * контейнера.
 *
 * Одне місце для `rights_mine` і `rights_container_held`: критерій
 * «має контейнерне призначення» не розходиться з призначеннями, з яких
 * `rights_mine` рахує права контейнера.
 */
function heldCte(): string {
  return [
    `SELECT t.storage, t.storage_id, t.scope, NULL::uuid AS container, t.custom_role, t.archetype, t.level, t.level_id`,
    `FROM typed t`,
    `WHERE t.level <> 'container'`,
    `UNION ALL`,
    `SELECT t.storage, t.storage_id, t.scope, k.container, t.custom_role, t.archetype, t.level, t.level_id`,
    `FROM typed t`,
    `JOIN containers k`,
    `  ON k.level_id = t.level_id`,
    ` AND k.container = t.container`,
    ` AND k.scope_kind_id IS NOT DISTINCT FROM t.scope_kind_id`,
    ` AND k.scope IS NOT DISTINCT FROM t.scope`,
    `WHERE t.level = 'container'`,
  ].join("\n")
}

const HELD_COLUMNS: readonly Column[] = [
  ["container", "uuid"],
  ["scope", "uuid"],
]

const CONTAINER_LABEL_COLUMNS: readonly Column[] = [
  ["object", "text"],
  ["level_id", "uuid"],
]

/**
 * Контейнери виду з міткою `object`, у яких актор має дієве контейнерне
 * призначення (спека прав контейнера §1), зі скоупом контейнера. Тіло — над
 * входами `rights_mine`, а не над її виходом: роль без грантів чи з дельтою
 * `deny read` рядків прав не дає, а критерій неявного читання — саме
 * призначення. Мітка зіставляється з id контейнерного об'єкта сталою
 * генератора: рівень призначення несе id, а не мітку.
 */
export function containerHeldBody(
  inputs: Pick<MineInputs, "typed" | "containers">,
  rights: readonly RightsContract[],
  object: string
): string {
  const labels = valuesBody(
    CONTAINER_LABEL_COLUMNS,
    rights
      .filter((c) => c.container === true)
      .map((c) => [c.kindLabel, c.objectId])
  )
  return withCtes(
    [
      ["typed", inputs.typed],
      ["containers", inputs.containers],
      ["held", heldCte()],
    ],
    [
      `SELECT DISTINCT h.container, h.scope`,
      `FROM held h`,
      `JOIN (`,
      indent(labels),
      `) o ON o.level_id = h.level_id`,
      `WHERE h.level = 'container'`,
      `  AND o.object = ${object}`,
    ].join("\n")
  )
}

/**
 * Рядки ролей «кожного користувача» — без призначень і замикання: одне місце
 * для `rights_mine` і для «хто може»
 * (`docs/architecture/rights-administration.md` «Аналіз прав»).
 */
function everyUserRows(): string[] {
  return [
    `FROM ${call(RIGHTS_FUNCTIONS.roles)} r`,
    `JOIN ${call(RIGHTS_FUNCTIONS.projection)} p ON p.role_id = r.role_id`,
    `WHERE r.level = 'everyUser'`,
  ]
}

/** Один прохід замикання над попереднім: тримається лише рядок з усіма вимогами. */
const CLOSURE_COLUMNS = {
  output: [
    "storage",
    "storage_id",
    "scope",
    "container",
    "custom_role",
    "archetype",
    "level",
    "level_id",
    "object",
    "action",
    "extent",
    "dimension_id",
  ],
  identity: [
    "storage",
    "storage_id",
    "scope",
    "container",
    "custom_role",
    "archetype",
  ],
} as const

/**
 * Походження `via` проходить замикання лише вихідною колонкою
 * (`docs/architecture/rights-administration.md` «Аналіз прав»): у ідентичності
 * призначення його немає, інакше дія з дельти втратила б вимогу, яку дає рядок
 * архетипу.
 */
const DETAIL_CLOSURE_COLUMNS = {
  output: [...CLOSURE_COLUMNS.output, "via"],
  identity: CLOSURE_COLUMNS.identity,
}

/** Ключ рядка в межах призначення: дія на обсязі (і вимірі). */
const CLOSURE_KEY = ["object", "action", "extent", "dimension_id"] as const

/**
 * Прохід замикання множинами й сортуванням, без з'єднання двох похідних
 * множин (`docs/architecture/rights.md` «Форма предиката»). Корельований `NOT
 * EXISTS` з кортежем ідентичності через `IS NOT DISTINCT FROM` і `OR` обсягу
 * Postgres не хешує, а оцінки рядків CTE тут на порядки менші за справжні, тож
 * і хешоване з'єднання двох CTE планувальник міняє на вкладений цикл — обидва
 * квадратичні за кількістю скоупів власника `fullAccess`. `EXCEPT` і віконні
 * функції від оцінок не залежать: хеш чи сортування, O(n log n). З'єднання
 * лишається лише з малою сталою множиною `rights_requires`.
 *
 * - Ідентичність призначення стискається в номер `assignment` — `dense_rank`
 *   за її колонками: рівні колонки (і `NULL` у тих самих місцях) при
 *   сортуванні рівні й дають той самий номер; сентинел замість `NULL` не
 *   потрібен.
 * - Вимога, не задоволена тим самим обсягом і виміром, — `EXCEPT` (`NULL`
 *   виміру рівні нативно).
 * - Вимогу рятує рядок `any` того самого призначення — вікно за
 *   (призначення, об'єкт, дія, вимога): рядок `any` не має обсягу рядка, що
 *   вимагає, тож множинами того самого складу це не виражається.
 * - Рядок зі знятою вимогою знімається вікном за ключем рядка.
 */
function closurePass(
  previous: string,
  columns: { output: readonly string[]; identity: readonly string[] }
): string {
  const list = (alias: string, names: readonly string[]) =>
    names.map((column) => `${alias}.${column}`).join(", ")
  const key = (alias: string) => list(alias, CLOSURE_KEY)
  const requires = call(RIGHTS_FUNCTIONS.requires)
  // Рядок знятого ключа — лише ключ; решту колонок `UNION ALL` дає `NULL`
  // типу першої гілки. Ім'я колонки — щоб варіант з походженням відрізнявся
  // від `rights_mine` лише колонками `via` (тест «detail_of projects to mine»).
  const droppedRow = columns.output
    .map((column) =>
      (CLOSURE_KEY as readonly string[]).includes(column)
        ? `u.${column}`
        : `NULL AS ${column}`
    )
    .join(", ")
  return [
    `WITH ranked AS (`,
    `  SELECT ${list("g", columns.output)},`,
    `         dense_rank() OVER (ORDER BY ${list("g", columns.identity)}) AS assignment`,
    `  FROM ${previous} g`,
    `), unmet_extent AS (`,
    `  SELECT g.assignment, ${key("g")}, q.required`,
    `  FROM ranked g`,
    `  JOIN ${requires} q ON q.object = g.object AND q.action = g.action`,
    `  EXCEPT`,
    `  SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required`,
    `  FROM ranked s`,
    `  JOIN ${requires} q ON q.object = s.object AND q.required = s.action`,
    `), unmet AS (`,
    `  SELECT w.assignment, ${key("w")}`,
    `  FROM (`,
    `    SELECT c.*, bool_or(c.any_row) OVER (PARTITION BY c.assignment, c.object, c.action, c.required) AS rescued`,
    `    FROM (`,
    `      SELECT u.assignment, ${key("u")}, u.required, false AS any_row`,
    `      FROM unmet_extent u`,
    `      UNION ALL`,
    `      SELECT s.assignment, s.object, q.action, s.extent, s.dimension_id, q.required, true`,
    `      FROM ranked s`,
    `      JOIN ${requires} q ON q.object = s.object AND q.required = s.action`,
    `      WHERE s.extent = 'any'`,
    `    ) c`,
    `  ) w`,
    `  WHERE NOT w.rescued`,
    `)`,
    `SELECT ${list("k", columns.output)}`,
    `FROM (`,
    `  SELECT r.*, bool_or(r.unmet) OVER (PARTITION BY r.assignment, ${key("r")}) AS dropped`,
    `  FROM (`,
    `    SELECT ${list("g", columns.output)}, g.assignment, false AS unmet`,
    `    FROM ranked g`,
    `    UNION ALL`,
    `    SELECT ${droppedRow}, u.assignment, true`,
    `    FROM unmet u`,
    `  ) r`,
    `) k`,
    `WHERE NOT k.dropped`,
  ].join("\n")
}

const ASSIGNMENT_COLUMNS: readonly Column[] = [
  ["storage", "text"],
  ["storage_id", "uuid"],
  ["scope", "uuid"],
  ["container", "uuid"],
  ["custom_role", "uuid"],
  ["archetype", "uuid"],
  ["scope_kind_id", "uuid"],
  ["source_level", "text"],
  ["source_level_id", "uuid"],
]

/**
 * Мої призначення (`docs/architecture/rights-administration.md` «Системні
 * об'єкти прав», `docs/architecture/rights.md` «Джерела членства й призначень»)
 * — з довідників прав і з прийнятих джерел призначень, одним шляхом далі:
 * `scope_kind_id` — вид скоупу рядка (для `held`),
 * `source_level`/`source_level_id` — рівень джерела (для `typed`), у рядка
 * довідника — `NULL`.
 */
function assignmentsCte(
  contracts: MineInputContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  user: RightsUser
): string {
  const branches = [
    ...contracts.rightsCatalogs.map((catalog) =>
      catalogAssignments(catalog, physical, style, { user })
    ),
    ...contracts.assignmentSources.map((source) =>
      sourceAssignments(source, contracts, physical, user)
    ),
  ]
  if (branches.length === 0) return emptySet(ASSIGNMENT_COLUMNS)
  return branches.join("\nUNION ALL\n")
}

/**
 * Чиї призначення читає `catalogAssignments`: користувача (його «мої
 * скоупи» чи він сам) або перелік id призначень — набір видачі запрошення
 * (спека запрошень §5, крок 9), у якого учасник ще без користувача, тож «моїх скоупів» немає.
 */
type AssignmentsOf = { user: RightsUser } | { ids: string }

/**
 * Призначення довідника прав: рівень скоупу — учасник з моїх скоупів того
 * самого виду, глобальний — я сам; або рівно призначення з переліку id.
 * Кастомна роль — того самого рівня й тенанта, без позначки видалення;
 * призначення кастомної ролі, якої немає, не діє. Вид скоупу рядка — рівень
 * зберігання довідника: він і є вид скоупу чи `NULL`.
 */
function catalogAssignments(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  of: AssignmentsOf
): string {
  const assignments = catalogColumns(physical, catalog.assignments.table, style)
  const roles = catalogColumns(physical, catalog.roles.table, style)
  const a = (def: StandardColumnDef) => `a.${quoteIdent(assignments(def))}`
  const c = (def: StandardColumnDef) => `c.${quoteIdent(roles(def))}`
  const R = RIGHTS_COLUMNS
  const KEY = keyColumn(false)
  const DELETION = deletionMarkColumn()
  const { level } = catalog
  const storage = storageSql(level)
  const scope =
    level.level === "scope"
      ? `a.${quoteIdent(scopeColumn(physical, catalog.assignments.table))}`
      : "NULL::uuid"
  // Кастомна роль — з «Ролей» того самого тенанта
  // (`docs/architecture/rights-administration.md` «Системні об'єкти прав»):
  // інакше призначення в A взяло б кастомну роль B з її дельтами.
  const sameTenant =
    level.level === "scope"
      ? [
          `c.${quoteIdent(scopeColumn(physical, catalog.roles.table))} = ${scope}`,
        ]
      : []
  // Учасник рівня скоупу — мій лише в моїх скоупах того самого виду
  // (`docs/architecture/rights.md` «Функції прав»): id учасника задає той, хто
  // пише.
  const mine =
    "ids" in of
      ? []
      : level.level === "scope"
        ? [
            `JOIN my_scopes s`,
            `  ON s.scope_kind_id = ${uuidLiteral(level.scopeKindId)}`,
            ` AND s.scope = ${scope}`,
            ` AND s.member = ${a(R.subject)}`,
          ]
        : []
  return [
    `SELECT ${storage.storage} AS storage, ${storage.storageId} AS storage_id, ${scope} AS scope, ${a(R.container)} AS container, ${a(R.customRole)} AS custom_role,`,
    `       CASE WHEN ${a(R.customRole)} IS NULL THEN ${a(R.archetype)} ELSE ${c(R.archetype)} END AS archetype,`,
    `       ${storage.storageId} AS scope_kind_id, NULL::text AS source_level, NULL::uuid AS source_level_id${"ids" in of ? `, ${a(KEY)} AS assignment` : ""}`,
    `FROM ${qualified(catalog.assignments.table)} a`,
    ...mine,
    `LEFT JOIN ${qualified(catalog.roles.table)} c`,
    `  ON ${[...sameTenant, `${c(KEY)} = ${a(R.customRole)}`].join("\n AND ")}`,
    ` AND NOT ${c(DELETION)}`,
    `WHERE NOT ${a(DELETION)}`,
    `  AND (${a(R.customRole)} IS NULL) = (${c(KEY)} IS NULL)`,
    ...("ids" in of
      ? [`  AND ${a(KEY)} = ANY (${of.ids})`]
      : level.level === "scope"
        ? []
        : [`  AND ${a(R.subject)} = ${of.user.user}`]),
  ].join("\n")
}

/**
 * Призначення прийнятого джерела (`docs/architecture/rights.md` «Джерела
 * членства й призначень»): лише архетип за ключем ролі — внутрішнє з'єднання,
 * тож невідомий ключ чи `NULL` у колонці ролі не дає рядка; кастомних ролей з
 * джерела немає. Учасник рівня скоупу й контейнера зі скоупленим контейнером —
 * мій учасник виду K (`docs/architecture/rights.md` «Функції прав»), скоуп — з
 * моїх скоупів; глобальний і нескоуплений контейнер — я сам.
 */
function sourceAssignments(
  source: AssignmentSourceContract,
  contracts: MineInputContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  user: RightsUser
): string {
  const src = (column: string) => `src.${quoteIdent(column)}`
  const scopeKindId = sourceScopeKind(source.assignedOn, contracts.rights)
  const [level, levelId] = levelValues(source.assignedOn)
  const scoped = scopeKindId !== undefined
  const container =
    source.assignedOn.level === "container" && source.container !== undefined
      ? src(source.container)
      : "NULL::uuid"
  // Рядок скоупленого рівня бере користувача з моїх скоупів — їх уже
  // відфільтровано за рівнем провізії (`memberSourceFilter`, членство
  // службового користувача — лише рядок його провізії); глобальний рядок
  // називає користувача сам, тож фільтр рівня стоїть тут (Р-ПМ1-13).
  const conditions = [
    ...(scoped
      ? []
      : [
          `${src(source.member)} = ${user.user}`,
          ...globalSourceFilter(contracts, physical, src(source.member)),
        ]),
    ...activeCondition("src", source.active),
    // Умова рядків: рядок іншого рівня поліморфної таблиці інакше
    // читався б як призначення цього джерела.
    ...sourceConditions("src", source.where),
  ]
  // Роль через посилання: ключ — у рядку таблиці ролей, а її умова
  // відсікає кастомну роль тенанта з ключем системної. Псевдонім `sr`, бо
  // `r` у `typed` того самого тіла — `rights_roles()`.
  const { roleTable } = source
  const roleKey =
    roleTable === undefined
      ? src(source.role)
      : `sr.${quoteIdent(roleTable.key)}`
  const roleJoin = roleTableJoin(source)
  // Скоуп рядка мусить дорівнювати скоупу учасника: інакше адмін тенанта
  // A вписав би учасника B зі скоупом A, і рядок діяв би в B.
  const rowScope =
    source.scope === undefined ? [] : [` AND s.scope = ${src(source.scope)}`]
  return [
    `SELECT 'source'::text AS storage, ${uuidLiteral(source.sourceId)} AS storage_id, ${scoped ? "s.scope" : "NULL::uuid"} AS scope, ${container} AS container, NULL::uuid AS custom_role, k.role_id AS archetype,`,
    `       ${scoped ? uuidLiteral(scopeKindId) : "NULL::uuid"} AS scope_kind_id, ${sqlLiteral(level)}::text AS source_level, ${levelId === null ? "NULL::uuid" : uuidLiteral(levelId)} AS source_level_id`,
    `FROM ${qualified(source.table)} src`,
    ...roleJoin,
    `JOIN ${call(RIGHTS_FUNCTIONS.sourceKeys)} k`,
    `  ON k.source_id = ${uuidLiteral(source.sourceId)}`,
    ` AND k.key = ${roleKey}`,
    ...(scoped
      ? [
          `JOIN my_scopes s`,
          `  ON s.scope_kind_id = ${uuidLiteral(scopeKindId)}`,
          ` AND s.member = ${src(source.member)}`,
          ...rowScope,
        ]
      : []),
    ...(conditions.length === 0
      ? []
      : [`WHERE ${conditions.join("\n  AND ")}`]),
  ].join("\n")
}

/**
 * Вид скоупу рядків джерела: рівень скоупу — його вид, контейнерний — вид
 * скоупу контейнера; глобальний і нескоуплений контейнер (рівень зберігання
 * глобальний, `rightsLevelOf`) — без виду.
 */
function sourceScopeKind(
  level: CompiledAssignedOn,
  rights: readonly RightsContract[]
): string | undefined {
  switch (level.level) {
    case "scope":
      return level.scopeKindId
    case "container":
      return must(rights.find((c) => c.objectId === level.containerId))
        .scopeKindId
    default:
      return undefined
  }
}

/**
 * Типізація призначень рівнем ролі. Рядок довідника вмикає архетип лише свого
 * рівня зберігання (`docs/architecture/rights-administration.md` «Системні
 * об'єкти прав»): так відкидається і чужий рівень, і зниклий архетип, і «кожен
 * користувач», і рівень, покритий джерелом. Рівень зберігання ролей, покритих
 * джерелом, — `NULL`, тож рядок джерела типізується інакше
 * (`docs/architecture/rights.md` «Джерела членства й призначень»): рівень ролі
 * мусить дорівнювати рівню джерела — сталій генератора, а не даним; ключ
 * глобальної ролі в контейнерному джерелі її не вмикає. `withAssignment` —
 * колонка id призначення лише для входів набору видачі (`issueInputs`).
 */
function typedCte(withSources: boolean, withAssignment = false): string {
  const columns = `SELECT x.storage, x.storage_id, x.scope, x.container, x.custom_role, x.archetype, x.scope_kind_id, r.level, r.level_id${withAssignment ? ", x.assignment" : ""}`
  const roles = `JOIN ${call(RIGHTS_FUNCTIONS.roles)} r`
  return [
    columns,
    `FROM assignments x`,
    roles,
    `  ON r.role_id = x.archetype`,
    ` AND r.storage = x.storage`,
    ` AND r.storage_id IS NOT DISTINCT FROM x.storage_id`,
    ...(withSources
      ? [
          `UNION ALL`,
          columns,
          `FROM assignments x`,
          roles,
          `  ON r.role_id = x.archetype`,
          ` AND r.level = x.source_level`,
          ` AND r.level_id IS NOT DISTINCT FROM x.source_level_id`,
          `WHERE x.storage = 'source'`,
        ]
      : []),
  ].join("\n")
}

const DELTA_COLUMNS: readonly Column[] = [
  ["storage", "text"],
  ["storage_id", "uuid"],
  ["custom_role", "uuid"],
  ["object", "text"],
  ["action", "text"],
  ["extent", "text"],
  ["dimension_id", "uuid"],
  ["effect", "text"],
  ["scope_key", "uuid"],
]

/**
 * Ключ скоупу дельти глобального довідника: у глобальних призначень скоупу
 * немає (`NULL`), а `=` з `NULL` не збігається.
 */
const GLOBAL_SCOPE_KEY = uuidLiteral(ZERO_UUID)

/**
 * Дельти кастомних ролей кожного рівня з рівнем зберігання. `scope_key` —
 * колонка скоупу таблиці дельт (глобальної — константа): нею гілка `allow`
 * читає дельти індексом скоупу й власника, а не перебором.
 */
function deltasCte(
  catalogs: readonly RightsCatalogContract[],
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  if (catalogs.length === 0) return emptySet(DELTA_COLUMNS)
  return catalogs
    .map((catalog) => {
      const delta = catalogColumns(physical, catalog.roles.delta, style)
      const d = (def: StandardColumnDef) => `d.${quoteIdent(delta(def))}`
      const R = RIGHTS_COLUMNS
      const storage = storageSql(catalog.level)
      const scopeKey =
        catalog.level.level === "scope"
          ? `d.${quoteIdent(scopeColumn(physical, catalog.roles.delta))}`
          : GLOBAL_SCOPE_KEY
      return [
        `SELECT ${storage.storage} AS storage, ${storage.storageId} AS storage_id, ${d(tabularParentColumn())} AS custom_role,`,
        `       ${d(R.object)} AS object, ${d(R.action)} AS action, ${d(R.extent)} AS extent, ${d(R.dimension)} AS dimension_id, ${d(R.effect)} AS effect,`,
        `       ${scopeKey} AS scope_key`,
        `FROM ${qualified(catalog.roles.delta)} d`,
      ].join("\n")
    })
    .join("\nUNION ALL\n")
}

const CONTAINER_COLUMNS: readonly Column[] = [
  ["level_id", "uuid"],
  ["container", "uuid"],
  ["scope_kind_id", "uuid"],
  ["scope", "uuid"],
]

/**
 * Рядки кожного виду-контейнера з видом скоупу й скоупом; нескоуплений
 * контейнер — лише існування (вид і скоуп `NULL`, як у глобального довідника
 * призначень).
 */
function containersCte(
  rights: readonly RightsContract[],
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const containers = tableRights(rights).filter((c) => c.container === true)
  if (containers.length === 0) return emptySet(CONTAINER_COLUMNS)
  return containers
    .map((contract) => {
      const table = must(mainTableOf(physical, contract.objectId))
      const key = standardColumn(table, keyColumn(false), style).name
      const { scopeKindId } = contract
      const [kind, scope] =
        scopeKindId === undefined
          ? ["NULL::uuid", "NULL::uuid"]
          : [
              uuidLiteral(scopeKindId),
              `k.${quoteIdent(scopeColumn(physical, contract.table))}`,
            ]
      return [
        `SELECT ${uuidLiteral(contract.objectId)} AS level_id, k.${quoteIdent(key)} AS container, ${kind} AS scope_kind_id, ${scope} AS scope`,
        `FROM ${qualified(contract.table)} k`,
      ].join("\n")
    })
    .join("\nUNION ALL\n")
}

/**
 * Скоупи з правом в обсязі: лише рядки рівня скоупу — глобальні
 * права читає `has_right`, контейнерні — `rights_container`.
 */
function scopesBody(
  fn: QualifiedName,
  extent: "any" | "own" | "dimension"
): string {
  return [
    `SELECT DISTINCT m.scope`,
    `FROM ${minePairCall(fn)} m`,
    `WHERE m.level = 'scope'`,
    `  AND m.extent = ${sqlLiteral(extent)}`,
    `  AND m.object = ${param(fn, "p_object")}`,
    `  AND m.action = ${param(fn, "p_action")}`,
    ...(extent === "dimension"
      ? [`  AND m.dimension_id = ${param(fn, "p_dimension")}`]
      : []),
  ].join("\n")
}

/** Контейнери з правом: лише рядки контейнерного рівня. */
function containerBody(): string {
  const fn = RIGHTS_FUNCTIONS.container
  return [
    `SELECT DISTINCT m.container`,
    `FROM ${minePairCall(fn)} m`,
    `WHERE m.level = 'container'`,
    ...rightFilter(fn),
  ].join("\n")
}

/**
 * Право на нескоуплений об'єкт незалежно від скоупу, без
 * контейнерних рядків: інакше контейнерна роль на одному контейнері відкрила
 * б об'єкти всіх контейнерів.
 */
function hasRightBody(): string {
  const fn = RIGHTS_FUNCTIONS.hasRight
  return [
    `SELECT EXISTS (`,
    `  SELECT 1`,
    `  FROM ${minePairCall(fn)} m`,
    `  WHERE m.level <> 'container'`,
    ...rightFilter(fn).map((line) => `  ${line}`),
    `)`,
  ].join("\n")
}

/**
 * Права пари функції множини: лише рядки її мітки й дії з вимогами, а не всі
 * права актора. Дію фільтр тіла лишає — вихід пари містить і рядки вимог.
 */
function minePairCall(fn: QualifiedName): string {
  return call(RIGHTS_FUNCTIONS.minePair, [
    param(fn, "p_action"),
    param(fn, "p_object"),
  ])
}

function rightFilter(fn: QualifiedName): string[] {
  return [
    `  AND m.object = ${param(fn, "p_object")}`,
    `  AND m.action = ${param(fn, "p_action")}`,
    `  AND m.extent = ${param(fn, "p_extent")}`,
    `  AND m.dimension_id IS NOT DISTINCT FROM ${param(fn, "p_dimension")}`,
  ]
}

/**
 * Мої значення виміру (`docs/architecture/rights.md` «Обсяг: власність,
 * контейнер, вимір»): від гранту не залежать. Зв'язок — рядки, де суб'єкт — мій
 * учасник виду суб'єкта чи я сам; функція — дослівна функція проєкту. Дослівна
 * функція знає лише поточного користувача, тож у варіанті аналізу її гілки
 * немає.
 */
function dimensionValuesBody(
  contracts: RightsFunctionContracts,
  fn: QualifiedName,
  user: RightsUser
): string {
  const dimensions = contracts.accessDimensions.filter(
    (dimension) => user.current || !("function" in dimension.values)
  )
  if (dimensions.length === 0) return "SELECT NULL::uuid WHERE false"
  return dimensions
    .map((dimension) => {
      const guard = `${param(fn, "p_dimension")} = ${uuidLiteral(dimension.dimensionId)}`
      if ("function" in dimension.values) {
        return [
          `SELECT f.value`,
          `FROM ${call(dimension.values.function)} AS f(value)`,
          `WHERE ${guard}`,
        ].join("\n")
      }
      const { relation } = dimension.values
      const subject = `v.${quoteIdent(relation.subject)}`
      const mine =
        "users" in relation.subjectTarget
          ? `${subject} = ${user.user}`
          : `${subject} IN (SELECT ${user.members(uuidLiteral(relation.subjectTarget.membership))})`
      return [
        `SELECT v.${quoteIdent(relation.value)}`,
        `FROM ${qualified(relation.table)} v`,
        `WHERE ${guard}`,
        `  AND ${mine}`,
      ].join("\n")
    })
    .join("\nUNION ALL\n")
}

/** Мої учасники виду скоупу — лише з «моїх скоупів». */
function membersBody(fn: QualifiedName, user: RightsUser): string {
  return [
    `SELECT s.member`,
    `FROM ${user.scopes} s`,
    `WHERE s.scope_kind_id = ${param(fn, "p_scope_kind")}`,
  ].join("\n")
}

/**
 * Варіант функцій множини членства (`docs/architecture/rights.md` «Функції
 * прав»): тіло `<таблиця>_member_scopes` кожного виду з `setFunction:
 * "membership"` під умовою виду — функції множини окремих видів тут зведено в
 * одну. Дослівна функція множини знає лише поточного користувача, тож її виду
 * тут немає.
 */
function scopeSetOfBody(
  contracts: RightsFunctionContracts,
  user: RightsUser
): string {
  const fn = RIGHTS_FUNCTIONS.scopeSetOf
  const arms = contracts.membership
    .filter((m) => m.setFunction !== undefined)
    .map(
      (m) =>
        `${memberScopesBody(m, user.user)}\n  AND ${param(fn, "p_scope_kind")} = ${uuidLiteral(m.scopeKindId)}`
    )
  if (arms.length === 0) return "SELECT NULL::uuid WHERE false"
  return arms.join("\nUNION ALL\n")
}

/**
 * Живий факт `scopeSets` (`docs/architecture/rights.md` «Політики читання»):
 * вихід дослівної функції множини виду під умовою виду й закріпленням — те саме
 * тіло, що в закритої обгортки без знімка (Р-F1-3); знімок пишеться з нього й
 * успадковує закріплення (Р-F1-4).
 */
function scopeSetLiveBody(functions: readonly ScopeSetFunction[]): string {
  return verbatimScopeSetBody(RIGHTS_FUNCTIONS.scopeSetLive, functions)
}

// --- Функції аналізу ------------------------------------------------------

/** Аргументи скоупу запиту функції аналізу. */
export interface AnalysisScope {
  kind: string
  scope: string
}

const analysisScope = (fn: QualifiedName): AnalysisScope => ({
  kind: param(fn, "p_scope_kind"),
  scope: param(fn, "p_scope"),
})

/** Глобальний рівень запиту — нульові вид і скоуп. */
function globalScope({ kind, scope }: AnalysisScope): string {
  return `${kind} = ${uuidLiteral(ZERO_UUID)} AND ${scope} = ${uuidLiteral(ZERO_UUID)}`
}

/**
 * Гейт аналізу (`docs/architecture/rights-administration.md` «Аналіз прав»):
 * рядки — лише коли власні права викликача мають `administerRights` на
 * довіднику призначень ролей рівня запиту. Вид скоупу — явний аргумент: id
 * скоупу задає той, хто пише, тож адміністратор одного виду не питає про скоуп
 * іншого з тим самим id. Без права — порожньо, без помилки. Рівень без
 * довідника призначень (його покриває прийняте джерело) гейта не проходить.
 */
export function analysisGate(
  contracts: RightsFunctionContracts,
  request: AnalysisScope
): string {
  const labels = new Map(contracts.rights.map((c) => [c.objectId, c.kindLabel]))
  // Кожен довідник призначень — своя пара: права лише `administerRights` на
  // його мітці, а не всі права викликача. Глобальний запит під закріпленням —
  // відмова (Р-F1-7): глобальних призначень закріплення не звужує, тож
  // глобальний адміністратор, закріплений за A, інакше побачив би права й ролі
  // користувачів у B. Рука скоупу умови не має: її рядки `rights_mine` — із
  // закріплених «моїх скоупів» (Р-F1-4), тож скоуп поза закріпленням гейта не
  // проходить.
  const unpinned = contracts.pinReader ? ` AND ${CURRENT_PIN} IS NULL` : ""
  const arms = contracts.rightsCatalogs.map((catalog) => {
    const label = must(labels.get(catalog.assignments.objectId))
    return catalog.level.level === "global"
      ? administerRightsArm(
          label,
          `${globalScope(request)}${unpinned} AND g.level = 'global'`
        )
      : scopeAdministerRights(label, catalog.level.scopeKindId, request.scope, {
          guard: `${request.kind} = ${uuidLiteral(catalog.level.scopeKindId)}`,
        })
  })
  if (arms.length === 0) return "false"
  return `(${arms.join("\nOR ")})`
}

/**
 * Рука гейта `administerRights` одного довідника призначень
 * (`docs/architecture/rights-administration.md` «Що дає `administerRights`»):
 * власні права актора — функцією фактів, тож правами початку транзакції.
 * `label` — мітка довідника, `level` — умова над рядком прав `g`. `subject`
 * (SQL-вираз користувача) замінює права актора живими правами цього користувача
 * — тілом `rights_detail_of`: дію й мітку рядка рука фільтрує сама, тож повні
 * права дають ту саму відповідь, що й пара.
 */
function administerRightsArm(
  label: string,
  level: string,
  subject?: string
): string {
  const object = sqlLiteral(label)
  const rows =
    subject === undefined
      ? call(RIGHTS_FUNCTIONS.minePair, ["'administerRights'", object])
      : call(RIGHTS_FUNCTIONS.detailOf, [subject])
  return [
    `EXISTS (`,
    `  SELECT 1`,
    `  FROM ${rows} g`,
    `  WHERE g.action = 'administerRights'`,
    `    AND g.object = ${object}`,
    `    AND ${level}`,
    `)`,
  ].join("\n")
}

/**
 * `administerRights` на довіднику призначень `label` рівня скоупу виду
 * `scopeKindId` у скоупі `scope` (SQL-вираз) — одна форма для гейта аналізу,
 * ядра видачі запрошення й функції запису запрошення: розбіжність дала б
 * видачу тому, хто журналу не читає, чи навпаки. `guard` — умова запиту
 * перед рівнем (вид скоупу запиту гейта аналізу). `subject` — чиї права:
 * типово факти актора (права початку транзакції), а SQL-вираз користувача —
 * його живі права (суд видавця на прийнятті запрошення, спека запрошень §5).
 */
export function scopeAdministerRights(
  label: string,
  scopeKindId: string,
  scope: string,
  options: { guard?: string; subject?: string } = {}
): string {
  const { guard, subject } = options
  const kind = uuidLiteral(scopeKindId)
  return administerRightsArm(
    label,
    `${guard === undefined ? "" : `${guard} AND `}g.level = 'scope' AND g.level_id = ${kind} AND g.scope = ${scope}`,
    subject
  )
}

/**
 * `administerRights` на глобальних «Призначеннях ролей» `label` — функцією
 * фактів, тож правами початку транзакції: та сама рука, що глобальна гілка
 * гейта аналізу; її кличуть ядро й функція провізії глобального рівня (спека
 * М9 §5.2).
 */
export function globalAdministerRights(label: string): string {
  return administerRightsArm(label, "g.level = 'global'")
}

/**
 * Учасники скоупу запиту з їхнім користувачем — для функцій аналізу
 * (`docs/architecture/rights-administration.md` «Аналіз прав»), де скоуп дають
 * аргументи, і для межі «Користувачів», де його дає рядок запиту: довідники
 * членства й прийняті джерела членства виду запиту — з тими самими умовами
 * рядків, що «мої скоупи» (`docs/architecture/rights.md` «Джерела членства й
 * призначень»). Учасник без користувача прав не має.
 */
function scopeMembers(
  contracts: RightsFunctionContracts,
  physical: Pick<PhysicalSnapshot, "tables">,
  request: AnalysisScope,
  member: string | undefined
): string[] {
  const catalogs = contracts.membership.map((m) => {
    const column = (name: string) => `m.${quoteIdent(name)}`
    return [
      `SELECT ${column(m.keyColumn)} AS member, ${column(m.userColumn)} AS user_id`,
      `FROM ${qualified(m.table)} m`,
      `WHERE ${request.kind} = ${uuidLiteral(m.scopeKindId)}`,
      `  AND ${column(m.scopeColumn)} = ${request.scope}`,
      ...(member === undefined
        ? []
        : [`  AND ${column(m.keyColumn)} = ${member}`]),
      `  AND ${column(m.userColumn)} IS NOT NULL`,
    ].join("\n")
  })
  const sources = contracts.membershipSources.map((source) => {
    const column = (name: string) => `s.${quoteIdent(name)}`
    return [
      `SELECT ${column(source.member)} AS member, ${column(source.user)} AS user_id`,
      `FROM ${qualified(source.table)} s`,
      `WHERE ${request.kind} = ${uuidLiteral(source.scopeKindId)}`,
      `  AND ${column(source.scope)} = ${request.scope}`,
      ...(member === undefined
        ? []
        : [`  AND ${column(source.member)} = ${member}`]),
      `  AND ${column(source.user)} IS NOT NULL`,
      ...activeCondition("s", source.active).map((c) => `  AND ${c}`),
      ...sourceConditions("s", source.where).map((c) => `  AND ${c}`),
      ...memberSourceFilter(contracts, physical, source, "s").map(
        (c) => `  AND ${c}`
      ),
    ].join("\n")
  })
  return [...catalogs, ...sources]
}

/**
 * Рядки прав рівня запиту (`docs/architecture/rights-administration.md` «Аналіз
 * прав»): рядок скоупу — свого виду й скоупу, контейнерний — за видом скоупу
 * контейнера й тим самим скоупом; адміністратор виду `team` з підлаштованим id
 * не бачить рядків `org`. Глобальний запит — глобальні рядки, рядки контейнерів
 * без виду скоупу й, якщо `everyUser`, рядки «кожного користувача».
 */
function requestRows(
  contracts: RightsFunctionContracts,
  request: AnalysisScope,
  everyUser: boolean
): string {
  const containerKinds = contracts.rights
    .filter((c) => c.container === true && c.scopeKindId !== undefined)
    .map(
      (c) =>
        `WHEN ${uuidLiteral(c.objectId)} THEN ${uuidLiteral(must(c.scopeKindId))}`
    )
  // Контейнер без виду скоупу зберігає призначення на глобальному рівні
  // (`docs/architecture/rights-administration.md` «Системні об'єкти прав»), тож
  // його рядки бачить лише глобальний запит; рядок скоупу його не покриває:
  // скоупу й виду в нього немає.
  const unscoped = contracts.rights
    .filter((c) => c.container === true && c.scopeKindId === undefined)
    .map((c) => uuidLiteral(c.objectId))
  const levels = `d.level ${everyUser ? "IN ('global', 'everyUser')" : "= 'global'"}`
  const globalLevels =
    unscoped.length === 0
      ? `(${levels}`
      : `(${levels} OR (d.level = 'container' AND d.level_id IN (${unscoped.join(", ")}))`
  return [
    `((d.level = 'scope' AND d.level_id = ${request.kind} AND d.scope = ${request.scope})`,
    ...(containerKinds.length === 0
      ? []
      : [
          ` OR (d.level = 'container' AND CASE d.level_id ${containerKinds.join(" ")} ELSE NULL::uuid END = ${request.kind} AND d.scope = ${request.scope})`,
        ]),
    ` OR (${globalScope(request)} AND ${globalLevels})))`,
  ].join("\n")
}

/**
 * Права учасника в скоупі запиту (`docs/architecture/rights-administration.md`
 * «Аналіз прав»): учасник мусить належати скоупу, інакше — порожньо, як і без
 * користувача: адміністратор A не дізнається, чи учасник B — користувач в A.
 * Глобальний запит — `p_member` і є користувач.
 */
function memberBody(
  contracts: RightsFunctionContracts,
  physical: Pick<PhysicalSnapshot, "tables">
): string {
  const fn = RIGHTS_FUNCTIONS.member
  const request = analysisScope(fn)
  const member = param(fn, "p_member")
  return [
    `SELECT DISTINCT d.object, d.action, d.extent, d.dimension_id, d.container, d.role_id, d.custom_role, d.via`,
    `FROM (`,
    indent(
      [
        ...scopeMembers(contracts, physical, request, member),
        `SELECT ${member} AS member, ${member} AS user_id\nWHERE ${globalScope(request)}`,
      ].join("\nUNION ALL\n")
    ),
    `) u`,
    `CROSS JOIN LATERAL ${call(RIGHTS_FUNCTIONS.detailOf, ["u.user_id"])} d`,
    `WHERE ${analysisGate(contracts, request)}`,
    `  AND ${requestRows(contracts, request, true)}`,
  ].join("\n")
}

/**
 * Хто має право через ролі рівня запиту
 * (`docs/architecture/rights-administration.md` «Аналіз прав»): учасники
 * скоупу, а для глобального запиту — власники глобальних призначень (зокрема
 * призначень контейнера без виду скоупу) і рядок «кожного користувача»
 * (`user_id IS NULL`). Кандидатів лише перелічено: права кожного рахує той
 * самий шаблон `rights_detail_of`.
 */
function whoBody(
  contracts: RightsFunctionContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const fn = RIGHTS_FUNCTIONS.who
  const request = analysisScope(fn)
  const global = globalScope(request)
  const owners = [
    ...contracts.rightsCatalogs
      .filter((catalog) => catalog.level.level === "global")
      .map((catalog) => {
        const subject = `a.${quoteIdent(catalogColumns(physical, catalog.assignments.table, style)(RIGHTS_COLUMNS.subject))}`
        return `SELECT NULL::uuid AS member, ${subject} AS user_id\nFROM ${qualified(catalog.assignments.table)} a\nWHERE ${global}\n  AND ${subject} IS NOT NULL`
      }),
    ...contracts.assignmentSources
      // Власники рівня, що зберігається глобально: глобальне джерело й
      // джерело нескоупленого контейнера — учасник там і є користувач.
      .filter(
        (source) =>
          sourceScopeKind(source.assignedOn, contracts.rights) === undefined
      )
      .map((source) => {
        const member = `src.${quoteIdent(source.member)}`
        return [
          `SELECT NULL::uuid AS member, ${member} AS user_id`,
          `FROM ${qualified(source.table)} src`,
          `WHERE ${global}`,
          `  AND ${member} IS NOT NULL`,
          ...globalSourceFilter(contracts, physical, member).map(
            (c) => `  AND ${c}`
          ),
        ].join("\n")
      }),
  ]
  const object = param(fn, "p_object")
  const action = param(fn, "p_action")
  const gate = analysisGate(contracts, request)
  return [
    `SELECT u.user_id, u.member, d.role_id, d.custom_role, d.extent, d.dimension_id, d.container`,
    `FROM (`,
    indent(
      [
        ...scopeMembers(contracts, physical, request, undefined),
        ...owners,
      ].join("\nUNION\n") ||
        `SELECT NULL::uuid AS member, NULL::uuid AS user_id WHERE false`
    ),
    `) u`,
    `CROSS JOIN LATERAL ${call(RIGHTS_FUNCTIONS.detailOf, ["u.user_id"])} d`,
    `WHERE ${gate}`,
    `  AND d.object = ${object}`,
    `  AND d.action = ${action}`,
    `  AND ${requestRows(contracts, request, false)}`,
    `UNION`,
    `SELECT NULL::uuid, NULL::uuid, r.role_id, NULL::uuid, p.extent, p.dimension_id, NULL::uuid`,
    ...everyUserRows(),
    `  AND ${global}`,
    `  AND p.object = ${object}`,
    `  AND p.action = ${action}`,
    `  AND ${gate}`,
  ].join("\n")
}

const JOURNAL = platform("rights_journal")

/** Колонки журналу — з його фізичної таблиці, у її порядку. */
function journalColumns(
  physical: PhysicalSnapshot,
  journal: QualifiedName = JOURNAL
): Column[] {
  return tableOf(physical, journal).columns.map((column): Column => [
    column.name,
    column.type,
  ])
}

/** Стеля рядків функцій журналу: читання довгоживучого скоупу обмежене. */
const JOURNAL_LIMIT = 1000

/**
 * Журнал прав скоупу запиту: пара (вид, скоуп), бо uuid скоупів
 * різних видів спільно не унікальні
 * (`docs/architecture/rights-administration.md` «Аналіз прав»); новіші першими,
 * `seq` — у межах однієї транзакції, де `at` однаковий. Від'ємний ліміт —
 * порожньо, а не помилка Postgres.
 */
function journalBody(
  contracts: RightsFunctionContracts,
  physical: PhysicalSnapshot
): string {
  const fn = RIGHTS_FUNCTIONS.journalOf
  const request = analysisScope(fn)
  return [
    `SELECT ${journalColumns(physical)
      .map(([name]) => `j.${quoteIdent(name)}`)
      .join(", ")}`,
    `FROM ${qualified(JOURNAL)} j`,
    `WHERE ${analysisGate(contracts, request)}`,
    `  AND j.scope_kind_id = ${request.kind}`,
    `  AND j.scope = ${request.scope}`,
    `ORDER BY j.at DESC, j.seq DESC`,
    `LIMIT greatest(0, least(${param(fn, "p_limit")}, ${JOURNAL_LIMIT}))`,
  ].join("\n")
}

/**
 * Журнал запрошень скоупу запиту (спека запрошень §2): гейт — `administerRights`
 * на «Призначеннях ролей» рівня запиту, як у журналу прав. Рядки без скоупу
 * (`failed` з невідомим секретом) рівністю скоупу не проходять ніколи, тож їх
 * не читає жодна роль застосунку. Новіші першими; `seq` — у межах однієї
 * транзакції. Стеля — та сама, що в журналу прав, без параметра: підпис
 * фіксує спека.
 */
function invitationJournalBody(
  contracts: RightsFunctionContracts,
  physical: PhysicalSnapshot
): string {
  const request = analysisScope(RIGHTS_FUNCTIONS.invitationJournalOf)
  return [
    `SELECT ${journalColumns(physical, INVITATION_JOURNAL_TABLE)
      .map(([name]) => `j.${quoteIdent(name)}`)
      .join(", ")}`,
    `FROM ${qualified(INVITATION_JOURNAL_TABLE)} j`,
    `WHERE ${analysisGate(contracts, request)}`,
    `  AND j.scope_kind_id = ${request.kind}`,
    `  AND j.scope = ${request.scope}`,
    `ORDER BY j.at DESC, j.seq DESC`,
    `LIMIT ${JOURNAL_LIMIT}`,
  ].join("\n")
}

// --- Допоміжне ------------------------------------------------------------

/** Рівень зберігання довідника як сталі SQL тієї ж форми, що в `rights_roles`. */
function storageSql(level: RightsLevelKey): {
  storage: string
  storageId: string
} {
  return level.level === "global"
    ? { storage: "'global'::text", storageId: "NULL::uuid" }
    : { storage: "'scope'::text", storageId: uuidLiteral(level.scopeKindId) }
}

/**
 * Колонки таблиці довідника прав за визначенням стандартної колонки реєстру
 * в стилі проєкту: `origin.standard` у snake_case — `custom_role`, а не
 * `customRole`.
 */
function catalogColumns(
  physical: PhysicalSnapshot,
  name: QualifiedName,
  style: AttributeCase
): (def: StandardColumnDef) => string {
  const table = tableOf(physical, name)
  return (def) => standardColumn(table, def, style).name
}

/** Колонка скоупу таблиці — позначена моделлю, а не вгадана за іменем. */
function scopeColumn(physical: PhysicalSnapshot, name: QualifiedName): string {
  return must(
    tableOf(physical, name).columns.find(
      (c) => c.origin.scopeKindId !== undefined
    )
  ).name
}

function tableOf(
  physical: PhysicalSnapshot,
  name: QualifiedName
): PhysicalTable {
  return must(
    physical.tables.find(
      (t) => t.schema === name.schema && t.name === name.name
    )
  )
}

/** Виклик функції з аргументами-сталими; спільний з будівником умов. */
export function call(fn: QualifiedName, args: readonly string[] = []): string {
  return `${qualified(fn)}(${args.join(", ")})`
}

/**
 * Параметр, кваліфікований іменем функції: колонка з тим самим іменем у
 * тілі SQL-функції перемогла б параметр.
 */
export function param(fn: QualifiedName, name: string): string {
  return `${quoteIdent(fn.name)}.${name}`
}

export function uuidLiteral(value: string): string {
  return `${sqlLiteral(value)}::uuid`
}

function indent(sql: string): string {
  return sql
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")
}
