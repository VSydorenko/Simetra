import {
  PLATFORM_SCHEMA,
  PROVIDER_LOGIN_ROLES,
  RIGHTS_COLUMNS,
  RIGHTS_MAINTENANCE_SETTING,
  USER_PLATFORM_COLUMNS,
  ZERO_UUID,
  deletionMarkColumn,
  keyColumn,
  quoteIdent,
  tabularParentColumn,
  objectTable,
  type AttributeCase,
  type DatabaseProvider,
  type PhysicalSnapshot,
  type PhysicalTable,
  type StandardColumnDef,
  COMMAND_CORE_ERRORS,
  CURRENT_USER_FUNCTION_NAME,
  type ObjectTable,
} from "simetra/model"
import {
  qualified,
  type Contracts,
  type QualifiedName,
  type RightsCatalogContract,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import { withinPin } from "../membership-functions"
import { dollarTag } from "../movement-functions"
import type { CreationNode } from "../sql/dependencies"
import { executeGrants } from "../sql/execute-grants"
import type { SqlParser } from "../sql/parse"
import { functionIdentity, functionKey, keyIdentity } from "../sql/identity"
import { generatedUnit, type SqlUnit } from "../sql/units"
import { fieldForeignKey, sqlLiteral } from "../stages/model"
import { standardColumn } from "../standard-column"
import type { ParsedObject } from "../stages/files"
import type { CompiledScopeKind } from "../compile"
import {
  INVITATIONS_TABLE,
  ROOT_CREATOR_REASON,
  ROOT_MARKER_TABLE,
} from "./admin-tables"
import { COMMAND_FUNCTIONS } from "./command-units"
import {
  FACT_TABLE,
  SNAPSHOT_TABLES,
  inputColumns,
  snapshotInputs,
  type SnapshotFact,
} from "./actor-snapshot"
import {
  LIVE,
  RIGHTS_FUNCTIONS,
  hasActorSnapshot,
  liveInputs,
  mineBody,
  type ScopeSetFunction,
} from "./functions"
import { generatedTableFunctionName } from "./generated-names"
import { PRINCIPAL_PENDING_KIND } from "./principal-names"
import { rightsGuardNames } from "./guard-names"
import { effectiveHolderRows, nonServiceHolderRows } from "./holders"
import { triggeredRelationTable } from "./relation-table"
import type { SnapshotSources } from "./snapshot-sources"
import { rightsLevelOf } from "./system-catalogs"

/** Контракти запобіжників прав і аналізу джерел знімка. */
export type GuardContracts = Pick<
  Contracts,
  | "roles"
  | "users"
  | "membershipSources"
  | "assignmentSources"
  | "membership"
  | "rightsCatalogs"
  | "accessDimensions"
  | "rights"
> & { scopeSetFunctions: readonly ScopeSetFunction[] }

/** Контракти рядків факту `rights` знімка: входи `rights_mine` і носії. */
export type RightsFactContracts = Pick<
  GuardContracts,
  | "rights"
  | "rightsCatalogs"
  | "assignmentSources"
  | "membership"
  | "membershipSources"
  | "users"
>

type CatalogKind = "role" | "delta" | "assignment"
interface CatalogTable {
  table: ObjectTable
  kind: CatalogKind
  catalog: RightsCatalogContract
  key: string
  scope?: string
  parent?: string
  /** Колонки кастомної ролі й архетипу — лише в призначень. */
  customRole?: string
  archetype?: string
  /** Ролі рівня з `maxHolders` — лише в призначень. */
  capped?: readonly CappedRole[]
  object: string
}

interface CappedRole {
  roleId: string
  maxHolders: number
  /** Контейнерна роль: значення рівня — пара (скоуп, контейнер). */
  byContainer: boolean
}

/**
 * Ролі з `maxHolders`, призначення яких лежать у довіднику рівня `catalog`:
 * контейнерна роль — у довіднику виду скоупу свого контейнера (спека прав §7,
 * межа `maxHolders`).
 */
function cappedRoles(
  catalog: RightsCatalogContract,
  contracts: Pick<GuardContracts, "roles" | "rights" | "assignmentSources">
): CappedRole[] {
  return contracts.roles.flatMap((role) => {
    if (role.maxHolders === undefined) return []
    const level = rightsLevelOf(role.assignedOn, contracts)
    const same =
      level !== undefined &&
      level.level === catalog.level.level &&
      (level.level === "global" ||
        (catalog.level.level === "scope" &&
          level.scopeKindId === catalog.level.scopeKindId))
    return same
      ? [
          {
            roleId: role.roleId,
            maxHolders: role.maxHolders,
            byContainer: role.assignedOn.level === "container",
          },
        ]
      : []
  })
}

const cappedIds = (capped: readonly CappedRole[]) =>
  capped.map((role) => `${sqlLiteral(role.roleId)}::uuid`).join(", ")

const q = quoteIdent
const platform = (name: string): QualifiedName => ({
  schema: PLATFORM_SCHEMA,
  name,
})
const ref = (name: QualifiedName) => qualified(name)
const tableName = (table: PhysicalTable): QualifiedName => ({
  schema: table.schema,
  name: table.name,
})
const unitNode = (name: QualifiedName): CreationNode => ({
  type: "unit",
  identity: functionIdentity(name.schema, name.name, []),
})

/** Ключ функції платформи за типами каталогу — правилом `identity.ts`. */
const call = (name: QualifiedName, ...types: string[]): string =>
  functionKey(name.schema, name.name, types)

/** Ребро до `rights_bump(uuid, uuid)`. */
const BUMP_NODE: CreationNode = {
  type: "unit",
  identity: keyIdentity(
    "function",
    call(RIGHTS_FUNCTIONS.bump, "uuid", "uuid")
  ),
}

/**
 * Режим обслуговування оминає перевірку приросту, а налаштування сесії ставить
 * будь-хто, тож режим діє лише для входу власника функцій прав — мігратора, що
 * застосував план (спека прав §7). Усі вживання виразу — у функціях
 * `SECURITY DEFINER`, тож `current_user` там — власник функції, і
 * `session_user = current_user` означає «увійшли під мігратором». Власник
 * таблиць і так може вимкнути тригер, тож довіра до нього не додає поверхні
 * атаки. Сторонній логін, рантайм платформи (він не власник) і
 * суперкористувач, що не власник, відпадають. Залишковий перелік входів
 * провайдера закриває план, помилково застосований під спільним входом, під
 * яким працюють сервіси провайдера: тоді власник — цей вхід. Коли власник —
 * групова `NOLOGIN`-роль, а мігратор лише її член, режим недоступний: членство
 * пропустило б суперкористувача.
 */
export function maintenanceSql(provider: DatabaseProvider): string {
  const logins = PROVIDER_LOGIN_ROLES[provider].map(sqlLiteral).join(", ")
  return `coalesce(current_setting(${sqlLiteral(RIGHTS_MAINTENANCE_SETTING)}, true) = 'on', false) AND session_user = current_user AND session_user::text <> ALL (ARRAY[${logins}]::text[])`
}

// Визначення стандартних колонок з реєстру: ім'я в стилі проєкту дає
// `standardColumn`, а не літерал.
const R = RIGHTS_COLUMNS
const KEY = keyColumn(false)
const PARENT = tabularParentColumn()
const DELETION = deletionMarkColumn()

function column(
  table: PhysicalTable,
  def: StandardColumnDef,
  style: AttributeCase
): string {
  return standardColumn(table, def, style).name
}

function scopeColumn(table: PhysicalTable): string | undefined {
  return table.columns.find((entry) => entry.origin.scopeKindId !== undefined)
    ?.name
}

/**
 * Живі призначення учасника `member` у скоупі `scope` (псевдонім `a`): одна
 * умова для набору видачі й замків кроку 5 прийняття запрошення (замок мусить
 * тримати рівно ті рядки, які читає звірка) і для судді провізії (спека М9
 * §5.2, крок 3).
 */
export function liveAssignments(
  assignments: PhysicalTable,
  style: AttributeCase,
  member: string,
  scope: string
): string {
  const own = scopeColumn(assignments)
  if (own === undefined)
    throw new Error(`internal: ${assignments.name} has no scope column`)
  return `a.${q(column(assignments, R.subject, style))} = ${member} AND a.${q(own)} = ${scope} AND NOT a.${q(column(assignments, DELETION, style))}`
}

// Таблиці прав і їхніх джерел — таблиці об'єктів.
function tableOf(physical: PhysicalSnapshot, name: QualifiedName): ObjectTable {
  const found = physical.tables.find(
    (table) => table.schema === name.schema && table.name === name.name
  )
  if (found === undefined)
    throw new Error(`internal: missing rights table ${ref(name)}`)
  return objectTable(found)
}

function catalogTables(
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): CatalogTable[] {
  const labels = new Map(
    contracts.rights.map((right) => [right.objectId, right.kindLabel])
  )
  return contracts.rightsCatalogs.flatMap((catalog) => {
    const role = tableOf(physical, catalog.roles.table)
    const delta = tableOf(physical, catalog.roles.delta)
    const assignment = tableOf(physical, catalog.assignments.table)
    return [
      {
        table: role,
        kind: "role",
        catalog,
        key: column(role, KEY, style),
        scope: scopeColumn(role),
        object: labels.get(catalog.roles.objectId) ?? role.name,
      },
      {
        table: delta,
        kind: "delta",
        catalog,
        key: column(delta, KEY, style),
        scope: scopeColumn(delta),
        parent: column(delta, PARENT, style),
        object: labels.get(catalog.roles.objectId) ?? role.name,
      },
      {
        table: assignment,
        kind: "assignment",
        catalog,
        key: column(assignment, KEY, style),
        scope: scopeColumn(assignment),
        customRole: column(assignment, R.customRole, style),
        archetype: column(assignment, R.archetype, style),
        capped: cappedRoles(catalog, contracts),
        object: labels.get(catalog.assignments.objectId) ?? assignment.name,
      },
    ]
  })
}

const labels = {
  rights: "simetra_rights",
  snapshot: "simetra_rights_snapshot",
  truncate: "simetra_rights_truncate",
  check: "rights_tx_check",
} as const

function functionName(table: QualifiedName, label: string): QualifiedName {
  const found = rightsGuardNames(table).find(
    (entry) =>
      entry.function.name === generatedTableFunctionName(table.name, label)
  )
  if (found === undefined)
    throw new Error(`internal: unknown rights guard ${label}`)
  return found.function
}

function triggerName(table: QualifiedName, label: string): string {
  const found = rightsGuardNames(table).find((entry) => entry.label === label)
  if (found === undefined)
    throw new Error(`internal: unknown rights trigger ${label}`)
  return found.trigger
}

function definer(fn: QualifiedName, returns: string, body: string): string {
  const tag = dollarTag(body)
  return `CREATE OR REPLACE FUNCTION ${ref(fn)}() RETURNS ${returns} LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET row_security = off AS ${tag}\n${body}\n${tag};`
}

export function refusal(detail: string, table?: PhysicalTable): string {
  return `RAISE EXCEPTION USING ERRCODE = '${COMMAND_CORE_ERRORS.forbidden.errcode}', MESSAGE = '${COMMAND_CORE_ERRORS.forbidden.message}', DETAIL = ${sqlLiteral(detail)}${table === undefined ? "" : `, TABLE = ${sqlLiteral(table.name)}`};`
}

/**
 * Ім'я відношення в журналі: його пише тригер і за ним читає перший образ
 * перевірка; один форматер, бо два розійшлися б і образ «до» загубився б.
 */
function journalRelation(table: PhysicalTable): string {
  return `${table.schema}.${table.name}`
}

function scopeSql(config: CatalogTable, alias: string): [string, string] {
  return [
    sqlLiteral(
      config.catalog.level.level === "scope"
        ? config.catalog.level.scopeKindId
        : ZERO_UUID
    ) + "::uuid",
    config.scope === undefined
      ? `${sqlLiteral(ZERO_UUID)}::uuid`
      : `${alias}.${q(config.scope)}`,
  ]
}

function transitionSql(
  config: CatalogTable,
  operation: "INSERT" | "UPDATE" | "DELETE",
  style: AttributeCase
): string {
  const old = operation !== "INSERT"
  const next = operation !== "DELETE"
  const source =
    operation === "INSERT"
      ? "new_rows n"
      : operation === "DELETE"
        ? "old_rows o"
        : `old_rows o FULL JOIN new_rows n ON n.${q(config.key)} = o.${q(config.key)}`
  const key =
    next && old
      ? `coalesce(n.${q(config.key)}, o.${q(config.key)})`
      : `${next ? "n" : "o"}.${q(config.key)}`
  const [scopeKind, oldScope] = scopeSql(config, "o")
  const [, newScope] = scopeSql(config, "n")
  const scope =
    next && old
      ? `coalesce(${newScope}, ${oldScope})`
      : next
        ? newScope
        : oldScope
  const parent =
    config.parent === undefined
      ? "NULL::uuid"
      : next && old
        ? `coalesce(n.${q(config.parent)}, o.${q(config.parent)})`
        : `${next ? "n" : "o"}.${q(config.parent)}`
  const before = old ? "to_jsonb(o)" : "NULL::jsonb"
  const after = next ? "to_jsonb(n)" : "NULL::jsonb"
  const rows = `SELECT ${scopeKind} AS scope_kind_id, ${scope} AS scope, ${key} AS row_id, ${parent} AS parent_id, ${before} AS before, ${after} AS after FROM ${source}`
  const versionRows =
    operation === "UPDATE"
      ? `SELECT ${scopeKind} AS scope_kind_id, ${oldScope} AS scope FROM old_rows o UNION SELECT ${scopeKind}, ${newScope} FROM new_rows n`
      : `SELECT ${scopeKind} AS scope_kind_id, ${scope} AS scope FROM ${source}`
  const relation = journalRelation(config.table)
  // Причина творця кореня — лише першому образу вставки призначення,
  // яке функція гранту записала входом знімка з походженням: зміна й
  // видалення того самого рядка — уже дії творця командою.
  const creator =
    config.kind === "assignment" && operation === "INSERT"
      ? ` WHEN EXISTS (SELECT 1 FROM ${ref(SNAPSHOT_TABLES.typed)} t WHERE t.xid = txid_current() AND t.provenance = ${sqlLiteral(ROOT_CREATOR_REASON)} AND t.assignment = r.row_id) AND NOT EXISTS (SELECT 1 FROM ${ref(platform("rights_journal"))} j WHERE j.xid = txid_current() AND j.relation = ${sqlLiteral(relation)} AND j.row_id = r.row_id) THEN ${sqlLiteral(ROOT_CREATOR_REASON)}`
      : ""
  return [
    `PERFORM ${ref(RIGHTS_FUNCTIONS.bump)}(s.scope_kind_id, s.scope) FROM (SELECT DISTINCT r.scope_kind_id, r.scope FROM (${versionRows}) r) s;`,
    `INSERT INTO ${ref(platform("rights_journal"))} (xid, scope_kind_id, scope, actor, reason, action, object, relation, operation, row_id, parent_id, before, after)`,
    `SELECT txid_current(), r.scope_kind_id, r.scope, CASE WHEN v_maintenance THEN NULL ELSE ${ref(platform(CURRENT_USER_FUNCTION_NAME))}() END, CASE WHEN v_maintenance THEN 'maintenance'${creator} ELSE 'command' END, v_action, ${sqlLiteral(config.object)}, ${sqlLiteral(relation)}, ${sqlLiteral(operation)}, r.row_id, r.parent_id, r.before, r.after FROM (${rows}) r;`,
    pendingSql(config, operation, style),
  ].join("\n")
}

function catalogBody(
  config: CatalogTable,
  provider: DatabaseProvider,
  style: AttributeCase
): string {
  const branches = (["INSERT", "UPDATE", "DELETE"] as const).map(
    (operation, index) =>
      `${index === 0 ? "IF" : "ELSIF"} TG_OP = '${operation}' THEN\n${transitionSql(
        config,
        operation,
        style
      )
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n")}`
  )
  return [
    "DECLARE",
    "  v_action text;",
    "  v_maintenance boolean;",
    "BEGIN",
    `  v_maintenance := (${maintenanceSql(provider)});`,
    `  SELECT c.action INTO v_action FROM ${ref(COMMAND_FUNCTIONS.current)}() c;`,
    `  IF v_action IS NULL AND NOT v_maintenance THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext, config.table)} END IF;`,
    `  ${branches.join("\n  ")}\n  END IF;`,
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

function truncateBody(table: PhysicalTable): string {
  return `BEGIN\n  ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext, table)}\n  RETURN NULL;\nEND`
}

const HEADER = ref(SNAPSHOT_TABLES.header)

/**
 * Рядки факту `rights` знімка: входи `rights_mine` тими самими
 * генераторами, що й живий варіант, з живим користувачем — фільтри
 * прийнятих джерел діють на заповненні самі. Контейнери й дельти — лише ті,
 * на які посилаються призначення актора: інших `rights_mine` не читає
 * (`held` з'єднує контейнер за рівнем і id, гілки дельт — за кастомною
 * роллю), а повна копія множила б знімок на всіх тенантів. Дельти звужено
 * лише кастомною роллю призначення, без `scope_key`: вікно `deny` живої
 * гілки `scope_key` не читає, а збіг ключа скоупу точний лише за інваріантом
 * тенанта кастомної ролі — знімок на нього не спирається. Колонка `scope_key`
 * лишається: її рівняє гілка `allow` над знімком так само, як над живими.
 * Носії `fullAccess` — лише цього актора, у межах закріплення; `v_actor` —
 * актор знімка. Актор звужується рівністю, а не `IS NOT DISTINCT FROM`:
 * друга форма не індексується, і план перебирав усі призначення рівня (на
 * актора з одним носієм — тисячі рядків), а рівність іде індексом учасника
 * за користувачем. Множина та сама: носії без актора відсіює сам генератор
 * (`actor IS NOT NULL`), тож порожній `v_actor` і там, і тут дає нуль рядків.
 */
function rightsFactRows(
  contracts: RightsFactContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string[] {
  const inputs = liveInputs(contracts, physical, style, LIVE)
  const T = SNAPSHOT_TABLES
  const held = (condition: string) =>
    `WHERE EXISTS (SELECT 1 FROM ${ref(T.typed)} t WHERE t.xid = txid_current() AND ${condition})`
  return [
    `INSERT INTO ${ref(T.typed)} (xid, ${inputColumns("typed")})`,
    `SELECT txid_current(), ${inputColumns("typed", "t")} FROM (${inputs.typed}) t;`,
    `INSERT INTO ${ref(T.containers)} (xid, ${inputColumns("containers")})`,
    `SELECT txid_current(), ${inputColumns("containers", "k")} FROM (${inputs.containers}) k`,
    `${held("t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container")};`,
    `INSERT INTO ${ref(T.deltas)} (xid, ${inputColumns("deltas")})`,
    `SELECT txid_current(), ${inputColumns("deltas", "d")} FROM (${inputs.deltas}) d`,
    `${held("t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role")};`,
    ...contracts.rightsCatalogs.flatMap((catalog) => {
      const holders = userHolders(
        catalog,
        contracts,
        physical,
        style,
        "v_actor"
      )
      // Носії рахуються повз «мої скоупи», тож закріплення (Р-F1-4) — тут, на
      // виклику для актора, а не в спільних `effectiveHolderRows` /
      // `fullAccessHolderRows`: ті рахують і чужих носіїв для запобіжників, і
      // менше носіїв там — fail-open (Р-F1-8). Глобальний рівень поза
      // закріпленням (Р-F1-7).
      const pinned =
        catalog.level.level === "scope" ? ` AND ${withinPin("h.scope")}` : ""
      return [
        `INSERT INTO ${ref(T.holders)} (xid, level, level_id, scope)`,
        `SELECT txid_current(), ${holders.level}, ${holders.levelId}, h.scope`,
        `${holders.rows}${pinned};`,
      ]
    }),
  ]
}

/**
 * Носії `fullAccess` користувача `user` (SQL-вираз) на рівні довідника:
 * сталі рівня рядка й `FROM … h WHERE` над `fullAccessHolderRows`. Одне
 * джерело для факту `rights` знімка (носії актора) і для прав видавця
 * запрошення (`userCoverageRows`), тож носії обох рахує та сама форма.
 */
function userHolders(
  catalog: RightsCatalogContract,
  contracts: Pick<Contracts, "membership" | "membershipSources" | "users">,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  user: string
): { level: string; levelId: string; rows: string } {
  return {
    level: sqlLiteral(catalog.level.level),
    levelId: catalogStorageKind(catalog),
    rows: `FROM (${fullAccessHolderRows(catalog, contracts, physical, style)}) h WHERE h.actor = ${user}`,
  }
}

/**
 * Права користувача `user` (SQL-вираз) рядками кешу прав початку
 * (`rights_tx_start`: `level, level_id, scope, container, object, action,
 * extent, dimension_id, full_access`) — джерело покриття `escalationSql` для
 * суду видавця на прийнятті запрошення (спека запрошень §5, «Суд видавця»). Те
 * саме, що кеш прав початку бере для актора, лише живе: права — тіло
 * `rights_detail_of` (живі входи `rights_mine` від цього користувача), носії
 * `fullAccess` — `userHolders`. Недійсний користувач дає нуль рядків в обох
 * частинах (дійсність судять `userOf` і `fullAccessHolderRows`), тож суд
 * відмовляє.
 */
export function userCoverageRows(
  contracts: Pick<
    Contracts,
    "rightsCatalogs" | "membership" | "membershipSources" | "users"
  >,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  user: string
): string {
  return [
    `SELECT d.level, d.level_id, d.scope, d.container, d.object, d.action, d.extent, d.dimension_id, false AS full_access FROM ${ref(RIGHTS_FUNCTIONS.detailOf)}(${user}) d`,
    ...contracts.rightsCatalogs.map((catalog) => {
      const holders = userHolders(catalog, contracts, physical, style, user)
      return `UNION ALL SELECT ${holders.level}::text, ${holders.levelId}, h.scope, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::uuid, true ${holders.rows}`
    }),
  ].join("\n")
}

/**
 * Права актора на початок транзакції `xid`: `mineBody` над входами
 * знімка, повний; користувач — актор заголовка факту `rights`, тож рядки
 * «кожного користувача» — його, хоч би хто виконував перевірку.
 */
export function startRights(xid: string, users: Contracts["users"]): string {
  return mineBody(
    {
      user: `(SELECT h.actor FROM ${HEADER} h WHERE h.xid = ${xid} AND h.fact = 'rights')`,
    },
    users,
    false,
    snapshotInputs(xid)
  )
}

/**
 * Кеш прав початку на COMMIT: перша перевірка черги транзакції, що
 * його читає, рахує права початку раз — замість повної оцінки в кожній
 * перевірці. Рядки носіїв — `full_access`; маркер без рівня пишеться
 * завжди, щоб порожні права теж були «закешовані». Кеш — рядки транзакції,
 * тож відкат точки збереження, що його заповнила, прибирає і його.
 */
function startCache(xid: string, users: Contracts["users"]): string[] {
  const start = ref(SNAPSHOT_TABLES.start)
  return [
    `IF NOT EXISTS (SELECT 1 FROM ${start} WHERE xid = ${xid}) THEN`,
    `  INSERT INTO ${start} (xid, level, level_id, scope, container, object, action, extent, dimension_id, full_access)`,
    `  SELECT ${xid}, r.level, r.level_id, r.scope, r.container, r.object, r.action, r.extent, r.dimension_id, false FROM (${startRights(xid, users)}) r;`,
    `  INSERT INTO ${start} (xid, level, level_id, scope, full_access)`,
    `  SELECT ${xid}, h.level, h.level_id, h.scope, true FROM ${ref(SNAPSHOT_TABLES.holders)} h WHERE h.xid = ${xid};`,
    `  INSERT INTO ${start} (xid, full_access) VALUES (${xid}, false);`,
    "END IF;",
  ]
}

/**
 * Рядки факту — вихід його живого варіанта: знімок успадковує фільтри
 * живих функцій (активність і умови рядків прийнятих джерел, дієвість
 * носіїв), тож гілка знімка повторно не фільтрує. Рядка скоупу з `NULL` у
 * `scope` чи `member` жива гілка `rights_my_scopes` не дає (рядок прийнятого
 * джерела без скоупу членства не дає, а `member` — ключ таблиці); фільтр
 * лишається, бо таблиця знімка NOT NULL і вставка не має падати.
 */
function factRows(
  fact: SnapshotFact,
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string[] {
  switch (fact) {
    case "rights":
      return rightsFactRows(contracts, physical, style)
    case "scopes":
      return [
        `INSERT INTO ${ref(SNAPSHOT_TABLES.scopes)} (xid, scope_kind_id, scope, member, catalog)`,
        `SELECT txid_current(), s.scope_kind_id, s.scope, s.member, s.catalog FROM ${ref(RIGHTS_FUNCTIONS.myScopesLive)}() s WHERE s.scope IS NOT NULL AND s.member IS NOT NULL;`,
      ]
    case "values": {
      const arms = contracts.accessDimensions.map(
        (dimension) =>
          `SELECT ${sqlLiteral(dimension.dimensionId)}::uuid AS dimension_id, v.value FROM ${ref(RIGHTS_FUNCTIONS.dimensionValuesLive)}(${sqlLiteral(dimension.dimensionId)}::uuid) AS v(value)`
      )
      if (arms.length === 0) return []
      return [
        `INSERT INTO ${ref(SNAPSHOT_TABLES.values)} (xid, dimension_id, value)`,
        `SELECT txid_current(), d.dimension_id, d.value FROM (${arms.join(" UNION ALL ")}) d;`,
      ]
    }
    case "scopeSets": {
      const arms = contracts.scopeSetFunctions.map(
        (set) =>
          `SELECT ${sqlLiteral(set.scopeKindId)}::uuid AS scope_kind_id, v.scope FROM ${ref(RIGHTS_FUNCTIONS.scopeSetLive)}(${sqlLiteral(set.scopeKindId)}::uuid) AS v(scope)`
      )
      if (arms.length === 0) return []
      return [
        `INSERT INTO ${ref(SNAPSHOT_TABLES.scopeSets)} (xid, scope_kind_id, scope)`,
        `SELECT txid_current(), d.scope_kind_id, d.scope FROM (${arms.join(" UNION ALL ")}) d;`,
      ]
    }
  }
}

/**
 * Функції, які кличе тіло знімка факту: для `rights` — генератори входів
 * (мої скоупи, ролі, ключі джерел) і носії `fullAccess`, для решти — живий
 * варіант.
 */
const FACT_CALLS: Record<SnapshotFact, readonly string[]> = {
  rights: [
    call(RIGHTS_FUNCTIONS.myScopesLive),
    call(RIGHTS_FUNCTIONS.roles),
    call(RIGHTS_FUNCTIONS.sourceKeys),
    call(RIGHTS_FUNCTIONS.fullAccessRoles),
  ],
  scopes: [call(RIGHTS_FUNCTIONS.myScopesLive)],
  values: [call(RIGHTS_FUNCTIONS.dimensionValuesLive, "uuid")],
  scopeSets: [call(RIGHTS_FUNCTIONS.scopeSetLive, "uuid")],
}

const factPresent = (fact: SnapshotFact) =>
  `EXISTS (SELECT 1 FROM ${HEADER} WHERE xid = txid_current() AND fact = ${sqlLiteral(fact)})`

/**
 * Знімок одного факту, якщо його ще не взято: рядки факту, потім заголовок
 * з актором `v_actor`.
 */
function factBlock(fact: SnapshotFact, rows: readonly string[]): string[] {
  return [
    `IF NOT ${factPresent(fact)} THEN`,
    ...rows.map((l) => `  ${l}`),
    `  INSERT INTO ${HEADER} (xid, fact, actor) VALUES (txid_current(), ${sqlLiteral(fact)}, v_actor);`,
    "END IF;",
  ]
}

/**
 * Знімок факту `rights` тим самим тілом, що тригер знімка, — для функції
 * видачі запрошення (спека запрошень §4, крок 3): вона не змінює джерела
 * фактів, а без знімка права початку транзакції були б порожні. Актор —
 * змінна `v_actor` викликача.
 */
export function rightsSnapshotLines(
  contracts: RightsFactContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string[] {
  return factBlock("rights", rightsFactRows(contracts, physical, style))
}

/**
 * Знімок фактів актора — до першої зміни їхнього джерела в транзакції
 * команди (спека прав §7): права, якими транзакція користується, — права її
 * початку, і перевірка приросту на COMMIT порівнює з ними, інакше актор, що
 * призначив собі роль, покрив би приріст власними новими правами. Тіло
 * знімає лише відсутні факти своєї таблиці, і заголовок факту пишеться після
 * його рядків: оператор, що бере знімок, сам читає живі факти, рівні знімку.
 */
function snapshotBody(
  provider: DatabaseProvider,
  facts: readonly SnapshotFact[],
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const currentUser = `${ref(platform(CURRENT_USER_FUNCTION_NAME))}()`
  const missing = facts.map((fact) => `(${sqlLiteral(fact)})`).join(", ")
  return [
    "DECLARE",
    "  v_action text;",
    "  v_actor uuid;",
    "BEGIN",
    `  SELECT c.action INTO v_action FROM ${ref(COMMAND_FUNCTIONS.current)}() c;`,
    `  IF v_action IS NULL OR (${maintenanceSql(provider)}) THEN RETURN NULL; END IF;`,
    `  v_actor := ${currentUser};`,
    `  IF EXISTS (SELECT 1 FROM ${HEADER} WHERE xid = txid_current() AND actor IS DISTINCT FROM v_actor) THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)} END IF;`,
    `  IF NOT EXISTS (SELECT 1 FROM (VALUES ${missing}) f(fact) WHERE NOT EXISTS (SELECT 1 FROM ${HEADER} h WHERE h.xid = txid_current() AND h.fact = f.fact)) THEN RETURN NULL; END IF;`,
    // Рядки завершених транзакцій прибирає наступний знімок: чужі
    // видимі рядки — лише закомічені, а замок рядка й видалення — один
    // оператор, тож прибиральники не чекають один одного. В інших рівнях
    // ізоляції видно не всі закомічені рядки — прибирання пропускається.
    "  IF current_setting('transaction_isolation') = 'read committed' THEN",
    ...Object.values(SNAPSHOT_TABLES).map((table) => {
      const name = ref(table)
      return `    DELETE FROM ${name} WHERE ctid = ANY (ARRAY(SELECT ctid FROM ${name} WHERE xid <> txid_current() FOR UPDATE SKIP LOCKED));`
    }),
    "  END IF;",
    ...facts.flatMap((fact) =>
      factBlock(fact, factRows(fact, contracts, physical, style)).map(
        (l) => `  ${l}`
      )
    ),
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

/**
 * Ключі одного оператора — одним `INSERT`: `ON CONFLICT` не зачіпає рядок
 * двічі (21000), а старий і новий образи рядка, перенесеного в інший скоуп,
 * дають той самий ключ. Тому ключі спершу зводяться за первинним ключем, і
 * скоуп береться з нового образу (`image = 0`), коли він є: перевірка читає
 * живий рядок. Ключ `holders` — сам скоуп, тож старий і новий скоупи
 * лишаються різними ключами й перевіряються обидва.
 */
function pendingInsert(rows: readonly string[], maintenance: string): string {
  return [
    `INSERT INTO ${ref(platform("rights_tx_pending"))} (xid, kind, key, scope_kind_id, scope, maintenance)`,
    `SELECT DISTINCT ON (k.kind, k.scope_kind_id, k.key) txid_current(), k.kind, k.key, k.scope_kind_id, k.scope, ${maintenance} FROM (${rows.join("\nUNION ALL\n")}) k`,
    "ORDER BY k.kind, k.scope_kind_id, k.key, k.image",
    "ON CONFLICT (xid, kind, scope_kind_id, key) DO UPDATE SET maintenance = rights_tx_pending.maintenance AND excluded.maintenance;",
  ].join("\n")
}

/**
 * Ключ `actor`: на COMMIT перевіряє приріст власних прав актора. Ставиться за
 * заголовком факту `rights`, а не за рядком прав: у актора без прав рядків
 * немає, а його самоприйняття з призначеннями ⊆ теж судить.
 */
function actorPending(): string {
  return `SELECT 'actor'::text AS kind, ${sqlLiteral(ZERO_UUID)}::uuid AS key, ${sqlLiteral(ZERO_UUID)}::uuid AS scope_kind_id, NULL::uuid AS scope, 0 AS image WHERE ${factPresent("rights")}`
}

/**
 * Ключ `max-holders` — роль і значення рівня: «носіїв ролі R на значенні V
 * могло побільшати» (спека прав §7); значення рівня — скоуп, а для
 * контейнерної ролі — пара (скоуп, контейнер), інакше контейнер понад межу
 * відмовляв би новим носіям в інших контейнерах скоупу. md5, бо первинний
 * ключ черги `(xid, kind, scope_kind_id, key)` без `scope`: голий id ролі злив
 * би два скоупи однієї ролі в одній транзакції й перевірено було б лише один.
 * Склейка `роль || скоуп || контейнер` однозначна: роль і скоуп — текст uuid
 * сталої довжини, а контейнер — останній (`''` замість `NULL`, і в ролі без
 * контейнера). `container` — уже текстовий вираз (`containerPart`), без
 * нього ключ дорівнює ключу з порожнім контейнером.
 */
function maxHoldersKey(
  role: string,
  scope: string,
  container?: string
): string {
  return `md5(${role}::text || ${scope}::text${container === undefined ? "" : ` || ${container}`})::uuid`
}

/**
 * Частина контейнера ключа `max-holders` для рядка призначень: контейнер — лише
 * в контейнерних обмежених ролей; без них рівень частини не має.
 */
function containerPart(
  capped: readonly CappedRole[],
  archetype: string,
  container: string
): string | undefined {
  const byContainer = capped.filter((role) => role.byContainer)
  return byContainer.length === 0
    ? undefined
    : `CASE WHEN ${archetype} IN (${cappedIds(byContainer)}) THEN coalesce(${container}::text, '') ELSE '' END`
}

/**
 * Ключ `max-holders` від тригера призначень (спека прав §7): новий образ, що
 * став дієвим прямим рядком обмеженої ролі, — вставка, зняття позначки чи
 * зміна архетипу, суб'єкта, контейнера чи скоупу; кастомної ролі на архетипі
 * це теж стосується (`customRole` → `NULL`). Ключ — архетип рядка й нове
 * значення рівня (`maxHoldersKey`). Зняття, позначка й незмінений носій ключа
 * не ставлять: значення рівня, уже понад межу, лишається виправним. Порівняння
 * NULL-безпечне: `<>` на порожньому контейнері мовчки пропустив би ключ.
 */
function maxHoldersPending(
  config: CatalogTable,
  style: AttributeCase,
  before: boolean,
  kind: string,
  scope: string
): string[] {
  const capped = config.capped ?? []
  if (capped.length === 0) return []
  const table = config.table
  const holder = (alias: string) =>
    `${alias}.${q(config.customRole!)} IS NULL AND NOT ${alias}.${q(column(table, DELETION, style))}`
  const same = [
    config.key,
    config.archetype!,
    column(table, R.subject, style),
    column(table, R.container, style),
    ...(config.scope === undefined ? [] : [config.scope]),
  ].map((name) => `o.${q(name)} IS NOT DISTINCT FROM r.${q(name)}`)
  const archetype = `r.${q(config.archetype!)}`
  const unchanged = before
    ? ` AND NOT EXISTS (SELECT 1 FROM old_rows o WHERE ${same.join(" AND ")} AND ${holder("o")})`
    : ""
  return [
    `SELECT 'max-holders'::text, ${maxHoldersKey(archetype, scope, containerPart(capped, archetype, `r.${q(column(table, R.container, style))}`))}, ${kind}, ${scope}, 0 FROM new_rows r WHERE ${holder("r")} AND ${archetype} IN (${cappedIds(capped)})${unchanged}`,
  ]
}

function pendingSql(
  config: CatalogTable,
  operation: "INSERT" | "UPDATE" | "DELETE",
  style: AttributeCase
): string {
  const before = operation !== "INSERT"
  const after = operation !== "DELETE"
  const [kind] = scopeSql(config, "r")
  const events = [
    ...(before ? [`SELECT o.*, 1 AS image FROM old_rows o`] : []),
    ...(after ? [`SELECT n.*, 0 AS image FROM new_rows n`] : []),
  ].join(" UNION ALL ")
  const scope =
    config.scope === undefined
      ? `${sqlLiteral(ZERO_UUID)}::uuid`
      : `r.${q(config.scope)}`
  const roleKey =
    config.kind === "delta" ? `r.${q(config.parent!)}` : `r.${q(config.key)}`
  const kindKey = config.kind === "assignment" ? "assignment" : "role"
  const rows = [
    `SELECT ${sqlLiteral(kindKey)}::text AS kind, ${config.kind === "assignment" ? `r.${q(config.key)}` : roleKey} AS key, ${kind} AS scope_kind_id, ${scope} AS scope, r.image FROM (${events}) r`,
    ...(config.kind === "assignment"
      ? [
          `SELECT 'role'::text, r.${q(config.customRole!)}, ${kind}, ${scope}, r.image FROM (${events}) r WHERE r.${q(config.customRole!)} IS NOT NULL`,
        ]
      : []),
    // Ключ `holders` — від будь-якої зміни старого прямого рядка архетипу з
    // `fullAccess`, а не лише полів форми носія: надмножина не пропускає
    // випадків. Новий образ носія не прибирає — він не потрібен.
    ...(config.kind === "assignment" && before
      ? [
          `SELECT 'holders'::text, ${scope}, ${kind}, ${scope}, 1 FROM old_rows r WHERE r.${q(config.customRole!)} IS NULL AND EXISTS (SELECT 1 FROM ${ref(RIGHTS_FUNCTIONS.fullAccessRoles)}() f WHERE f.role_id = r.${q(config.archetype!)} AND f.storage_id IS NOT DISTINCT FROM ${config.catalog.level.level === "scope" ? kind : "NULL::uuid"})`,
        ]
      : []),
    ...(config.kind === "assignment" && after
      ? maxHoldersPending(config, style, before, kind, scope)
      : []),
    actorPending(),
  ]
  return pendingInsert(rows, "v_maintenance")
}

/**
 * Звуження рядків таблиці прав: колонка таблиці (з фізичного знімка) дорівнює
 * виразу. Стоїть до `to_jsonb`, бо умова над `doc` індексом не читається —
 * кожна перевірка на COMMIT перебирала б усю таблицю всіх тенантів.
 */
interface RowMatch {
  column: string
  value: string
  /** `value` — масив (`uuid[]`): рядки з колонкою в ньому, `= ANY`. */
  any?: true
}

/**
 * Перший образ командної частини транзакції, а для незміненого рядка — живий
 * стан; лише рядки `match`. Дві гілки замість FULL JOIN живих рядків із
 * журналом: живі рядки звужуються до `to_jsonb` (індекс), а рядок, змінений
 * транзакцією, береться з журналу — звуження за неключовою колонкою
 * (`parent` дельти) до з'єднання загубило б рядок, у якого вона змінилась.
 * Гілка журналу — лише ця транзакція (індекс за `xid`); для неключової
 * колонки остаточний фільтр над `doc` робить викликач.
 */
function stateRows(
  table: PhysicalTable,
  state: "before" | "after",
  match: RowMatch,
  style: AttributeCase
): string {
  const name = ref(tableName(table))
  const equals =
    match.any === true ? `= ANY (${match.value})` : `= ${match.value}`
  const live = `l.${q(match.column)} ${equals}`
  if (state === "after")
    return `SELECT to_jsonb(l) AS doc FROM ${name} l WHERE ${live}`
  const key = column(table, KEY, style)
  const journal = [
    // Перший образ вставки творця — `NULL`: призначення функції
    // гранту не стає «наявним на початку».
    `${ref(platform("rights_journal"))} j WHERE j.xid = v_pending.xid AND j.reason IN ('command', ${sqlLiteral(ROOT_CREATOR_REASON)})`,
    `AND j.relation = ${sqlLiteral(journalRelation(table))}`,
  ].join(" ")
  const journalMatch = match.column === key ? ` AND j.row_id ${equals}` : ""
  return [
    `(SELECT DISTINCT ON (j.row_id) j.before AS doc FROM ${journal}${journalMatch} ORDER BY j.row_id, j.seq)`,
    "UNION ALL",
    `SELECT to_jsonb(l) FROM ${name} l WHERE ${live}`,
    `  AND NOT EXISTS (SELECT 1 FROM ${journal} AND j.row_id = l.${q(key)})`,
  ].join("\n")
}

/** Звуження за ключем рядка: перевірка судить один рядок черги. */
const byKey = (
  table: PhysicalTable,
  value: string,
  style: AttributeCase
): RowMatch => ({
  column: column(table, KEY, style),
  value,
})

/** Скоуп рядка черги — типовий вираз скоупу наборів прав. */
const PENDING_SCOPE = "v_pending.scope"

function scopedDoc(
  table: PhysicalTable,
  alias: string,
  scope: string = PENDING_SCOPE
): string {
  const column = scopeColumn(table)
  return column === undefined
    ? "TRUE"
    : `(${alias}.doc ->> ${sqlLiteral(column)})::uuid = ${scope}`
}

function deltaArray(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  state: "before" | "after",
  roleId: string,
  style: AttributeCase,
  scope: string = PENDING_SCOPE
): string {
  const table = tableOf(physical, catalog.roles.delta)
  const field = (def: StandardColumnDef) =>
    `d.doc ->> ${sqlLiteral(column(table, def, style))}`
  return [
    `SELECT coalesce(jsonb_agg(jsonb_build_object('object', ${field(R.object)}, 'action', ${field(R.action)}, 'extent', ${field(R.extent)}, 'dimension', ${field(R.dimension)}, 'effect', ${field(R.effect)})), '[]'::jsonb)`,
    `FROM (${stateRows(table, state, { column: column(table, PARENT, style), value: roleId }, style)}) d WHERE d.doc IS NOT NULL AND (${field(PARENT)})::uuid = ${roleId} AND ${scopedDoc(table, "d", scope)}`,
  ].join("\n")
}

function roleGrantSet(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  state: "before" | "after",
  style: AttributeCase
): string {
  const table = tableOf(physical, catalog.roles.table)
  const archetype = `r.doc ->> ${sqlLiteral(column(table, R.archetype, style))}`
  const id = `(r.doc ->> ${sqlLiteral(column(table, KEY, style))})::uuid`
  return [
    `SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, ${catalog.level.level === "scope" ? "v_pending.scope" : "NULL::uuid"} AS scope, NULL::uuid AS container FROM (${stateRows(table, state, byKey(table, "v_pending.key", style), style)}) r`,
    `JOIN ${ref(RIGHTS_FUNCTIONS.roles)}() m ON m.role_id = (${archetype})::uuid`,
    `CROSS JOIN LATERAL ${ref(RIGHTS_FUNCTIONS.roleGrants)}(m.level, m.level_id, m.role_id, (${deltaArray(catalog, physical, state, id, style)})) g`,
    `WHERE r.doc IS NOT NULL AND ${id} = v_pending.key AND ${scopedDoc(table, "r")}`,
    `  AND NOT (r.doc ->> ${sqlLiteral(column(table, DELETION, style))})::boolean`,
  ].join("\n")
}

/**
 * Ключі набору призначень: ключ рядка черги (`assignment`) чи масив id
 * (`uuid[]`) набору видачі запрошення — одна форма суду для обох.
 */
export type AssignmentKeys = { key: string } | { ids: string }

/**
 * Права набору призначень довідника `catalog` рядками `GRANT_COLUMNS`.
 * `scope` — SQL-вираз скоупу, до якого належать призначення, кастомні ролі й
 * дельти (типово скоуп рядка черги); функція прийняття запрошення судить
 * набір видачі зі скоупом запису (спека запрошень §5). Стан «до» читає журнал
 * транзакції рядка черги (`v_pending.xid`), тож поза перевіркою черги — лише
 * «після».
 */
export function assignmentGrantSet(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  state: "before" | "after",
  style: AttributeCase,
  keys: AssignmentKeys = { key: "v_pending.key" },
  scope: string = PENDING_SCOPE
): string {
  const table = tableOf(physical, catalog.assignments.table)
  const roles = tableOf(physical, catalog.roles.table)
  const refColumn = sqlLiteral(column(table, KEY, style))
  const match: RowMatch =
    "ids" in keys
      ? { column: column(table, KEY, style), value: keys.ids, any: true }
      : byKey(table, keys.key, style)
  const ofKeys = "ids" in keys ? `= ANY (${keys.ids})` : `= ${keys.key}`
  const custom = `(a.doc ->> ${sqlLiteral(column(table, R.customRole, style))})::uuid`
  const direct = `(a.doc ->> ${sqlLiteral(column(table, R.archetype, style))})::uuid`
  const archetype = `coalesce((r.doc ->> ${sqlLiteral(column(roles, R.archetype, style))})::uuid, ${direct})`
  const delta = `CASE WHEN ${custom} IS NULL THEN '[]'::jsonb ELSE (${deltaArray(catalog, physical, state, custom, style, scope)}) END`
  return [
    `SELECT g.object, g.action, g.extent, g.dimension_id, m.level, m.level_id, ${catalog.level.level === "scope" ? `(${`a.doc ->> ${sqlLiteral(scopeColumn(table)!)}`})::uuid` : "NULL::uuid"} AS scope, (a.doc ->> ${sqlLiteral(column(table, R.container, style))})::uuid AS container FROM (${stateRows(table, state, match, style)}) a`,
    `LEFT JOIN LATERAL (${stateRows(roles, state, byKey(roles, custom, style), style)}) r ON ${custom} IS NOT NULL AND (r.doc ->> ${sqlLiteral(column(roles, KEY, style))})::uuid = ${custom} AND ${scopedDoc(roles, "r", scope)}`,
    `JOIN ${ref(RIGHTS_FUNCTIONS.roles)}() m ON m.role_id = ${archetype}`,
    `CROSS JOIN LATERAL ${ref(RIGHTS_FUNCTIONS.roleGrants)}(m.level, m.level_id, m.role_id, ${delta}) g`,
    `WHERE a.doc IS NOT NULL AND (a.doc ->> ${refColumn})::uuid ${ofKeys} AND ${scopedDoc(table, "a", scope)}`,
    `  AND NOT (a.doc ->> ${sqlLiteral(column(table, DELETION, style))})::boolean`,
    `  AND (${custom} IS NULL OR (r.doc IS NOT NULL AND NOT (r.doc ->> ${sqlLiteral(column(roles, DELETION, style))})::boolean))`,
  ].join("\n")
}

/**
 * Holder candidates `rows` (`SELECT scope, actor, archetype`) whose archetype
 * is a `fullAccess` role of the level, as `SELECT scope, actor`.
 */
function fullAccessOf(catalog: RightsCatalogContract, rows: string): string {
  return `SELECT h.scope, h.actor FROM (${rows}) h JOIN ${ref(RIGHTS_FUNCTIONS.fullAccessRoles)}() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM ${catalog.level.level === "scope" ? `${sqlLiteral(catalog.level.scopeKindId)}::uuid` : "NULL::uuid"}`
}

/**
 * Effective `fullAccess` holders of a rights level as `SELECT scope, actor`:
 * the one source of this SQL for the guards and the maintenance tool.
 */
export function fullAccessHolderRows(
  catalog: RightsCatalogContract,
  contracts: Pick<Contracts, "membership" | "membershipSources" | "users">,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  return fullAccessOf(
    catalog,
    effectiveHolderRows(catalog, contracts, physical, style)
  )
}

/**
 * Effective non-service `fullAccess` holders of a rights level as
 * `SELECT scope, actor` (spec M9 §5.2): the `fullAccess` roles over
 * `nonServiceHolderRows`, the one kind filter that the deploy plan check
 * (rights spec Рх20) shares. The one source of this SQL for
 * `last-full-access` and the maintenance `holder-exists` checks;
 * `fullAccessHolderRows` itself stays a fact without exceptions.
 */
export function nonServiceFullAccessHolderRows(
  catalog: RightsCatalogContract,
  contracts: Pick<Contracts, "membership" | "membershipSources" | "users">,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  return fullAccessOf(
    catalog,
    nonServiceHolderRows(catalog, contracts, physical, style)
  )
}

/**
 * Існування кореня скоупу для ключа `holders`. Перевірка на COMMIT, а не на
 * операторі: скоуп, видалений цією ж транзакцією (призначення знято раніше
 * за корінь, `onRootDelete: "restrict"`), носія вже не потребує. Замок —
 * рядок версії скоупу, узятий першим кроком оператора, а не корінь: він
 * однаковий і для глобального рівня й не блокує FK-вставки тенанта (спека прав §7).
 * Без FK скоупу на корінь винятку немає — перевірка безумовна.
 */
function rootExists(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot
): string | undefined {
  if (catalog.level.level !== "scope") return undefined
  const table = tableOf(physical, catalog.assignments.table)
  const scope = scopeColumn(table)
  if (scope === undefined) return undefined
  const fk = fieldForeignKey(table, scope)
  if (fk === undefined) return undefined
  const index = fk.columns.indexOf(scope)
  return `EXISTS (SELECT 1 FROM ${ref({ schema: fk.references.schema, name: fk.references.table })} root WHERE root.${q(fk.references.columns[index]!)} = v_pending.scope)`
}

function assignmentBeforeSet(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const table = tableOf(physical, catalog.assignments.table)
  const id = sqlLiteral(column(table, KEY, style))
  const same = [R.subject, R.container].map((def) => {
    const field = sqlLiteral(column(table, def, style))
    return `(b.doc ->> ${field}) IS NOT DISTINCT FROM (a.doc ->> ${field})`
  })
  const scope = scopeColumn(table)
  if (scope !== undefined)
    same.push(
      `(b.doc ->> ${sqlLiteral(scope)}) IS NOT DISTINCT FROM (a.doc ->> ${sqlLiteral(scope)})`
    )
  return [
    `SELECT g.* FROM (${assignmentGrantSet(catalog, physical, "before", style)}) g`,
    `WHERE EXISTS (SELECT 1 FROM (${stateRows(table, "before", byKey(table, "v_pending.key", style), style)}) b JOIN (${stateRows(table, "after", byKey(table, "v_pending.key", style), style)}) a`,
    `  ON (b.doc ->> ${id}) = (a.doc ->> ${id}) WHERE (a.doc ->> ${id})::uuid = v_pending.key AND ${same.join(" AND ")})`,
  ].join("\n")
}

/** Вид скоупу, носій рівня скоупу якого покриває контейнерний грант довідника. */
export function catalogStorageKind(catalog: RightsCatalogContract): string {
  return catalog.level.level === "scope"
    ? `${sqlLiteral(catalog.level.scopeKindId)}::uuid`
    : "NULL::uuid"
}

/**
 * Чиїми правами й з якою відповіддю судить `escalationSql`. `coverage` —
 * FROM-елемент рядків покриття з псевдонімом `s` і колонками
 * `rights_tx_start` (`level, level_id, scope, container, object, action,
 * extent, dimension_id, full_access`) та необов'язкова умова над ними;
 * `when` — умова, за якої суд діє (без неї — завжди); `refuse` — оператор
 * PL/pgSQL на непокритий приріст.
 */
export interface EscalationJudgement {
  coverage: { from: string; where?: string }
  when?: string
  refuse: string
}

/**
 * Типовий суд черги COMMIT: кеш прав початку транзакції рядка черги; режим
 * обслуговування суд знімає; відмова — `escalation`.
 */
const START_JUDGEMENT: EscalationJudgement = {
  coverage: {
    from: `${ref(SNAPSHOT_TABLES.start)} s`,
    where: "s.xid = v_pending.xid",
  },
  when: "NOT v_pending.maintenance",
  refuse: refusal(COMMAND_CORE_ERRORS.forbidden.escalation),
}

/**
 * Єдина форма покриття приросту знімком актора. `storageKind` — вираз над
 * рядком приросту `g`: вид скоупу, носій рівня скоупу якого покриває
 * контейнерний грант. Для довідника він сталий, а для всіх прав актора
 * залежить від контейнера, тож передається виразом, а не довідником.
 *
 * Покриття — `CASE` за рівнем рядка приросту з `EXISTS` у кожній гілці, а не
 * `NOT EXISTS` у `WHERE`: планувальник розгортає `NOT EXISTS` верхнього рівня
 * в anti join, а кеш транзакції за статистикою порожній (рядки живуть лише
 * до кінця транзакції), тож план матеріалізує всі рядки кешу рівня й перебирає
 * їх фільтром з'єднання для кожного рядка приросту (у найбільшого актора —
 * ~90 тис. рядків, десятки мс на ключ). Підзапит у `CASE` не розгортається:
 * він виконується на рядок приросту, і `g.level_id`/`g.scope` стають
 * параметрами — ключами індексу `rights_tx_start`. Семантика та сама: рядок
 * покритий, якщо є рядок кешу його рівня, а рядок з невідомим чи порожнім
 * рівнем (`ELSE`) не покритий.
 *
 * `judgement` — чиїми правами й з якою відповіддю судити; типово — кеш прав
 * початку актора транзакції рядка черги (`START_JUDGEMENT`).
 */
export function escalationSql(
  after: string,
  before: string,
  storageKind: string,
  judgement: EscalationJudgement = START_JUDGEMENT
): string {
  const { coverage, when, refuse } = judgement
  const grant =
    "(s.full_access OR (s.object = g.object AND s.action = g.action AND (s.extent = 'any' OR (s.extent = g.extent AND s.dimension_id IS NOT DISTINCT FROM g.dimension_id))))"
  const covered = (level: string) =>
    `EXISTS (SELECT 1 FROM ${coverage.from} WHERE ${coverage.where === undefined ? "" : `${coverage.where} AND `}${level} AND ${grant})`
  return [
    `IF ${when === undefined ? "" : `${when} AND `}EXISTS (`,
    `  SELECT 1 FROM ((${after}) EXCEPT (${before})) g`,
    "  WHERE NOT CASE g.level",
    `    WHEN 'global' THEN ${covered("s.level = 'global'")}`,
    `    WHEN 'scope' THEN ${covered("s.level = 'scope' AND s.level_id = g.level_id AND s.scope = g.scope")}`,
    `    WHEN 'container' THEN ${covered(`((s.level = 'scope' AND s.level_id = ${storageKind} AND s.scope = g.scope) OR (s.level = 'container' AND s.level_id = g.level_id AND s.container = g.container))`)}`,
    "    ELSE false END)",
    `THEN ${refuse} END IF;`,
  ].join("\n")
}

/**
 * Дельта кастомної ролі лише з домену рівня її архетипу (спека прав §7).
 * Функції прав беруть дельту лише через `JOIN rights_domain()`, тож рядок
 * поза доменом мовчки не діє — для `deny` це більше прав, ніж задумано.
 * Домен — дані генератора, а не форма рядка, тож CHECK його не тримає.
 * На COMMIT, а не на операторі: команда пише шапку раніше за ТЧ, і новий
 * архетип з новими дельтами одним викликом інакше відмовив би. Судиться лише
 * змінене в транзакції — записані дельти, а при зміні архетипу всі дельти
 * ролі: сирота від зміни коду не блокує непов'язаних операцій з роллю.
 * Журнал — без `reason`: режим обслуговування пише інший і винятку не дає.
 * Зміну архетипу визначає перший образ ролі в транзакції, тож A→B→A — не
 * зміна; ролі без запису в журналі транзакції архетип не міняли. Позначка
 * видалення винятку не дає: інакше зміна архетипу під позначкою з наступним
 * її зняттям лишила б дельти поза доменом. `rights_roles()` — усередині
 * `NOT EXISTS`, щоб невідомий архетип давав відмову, а не порожній збіг.
 */
function deltaDomainSql(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const roles = tableOf(physical, catalog.roles.table)
  const delta = tableOf(physical, catalog.roles.delta)
  const r = (def: StandardColumnDef) => `r.${q(column(roles, def, style))}`
  const l = (def: StandardColumnDef) => `l.${q(column(delta, def, style))}`
  const roleScope = scopeColumn(roles)
  const deltaScope = scopeColumn(delta)
  const journal = (table: PhysicalTable) =>
    `${ref(platform("rights_journal"))} j WHERE j.xid = v_pending.xid AND j.relation = ${sqlLiteral(journalRelation(table))}`
  const storage =
    catalog.level.level === "scope"
      ? `m.storage = 'scope' AND m.storage_id = ${sqlLiteral(catalog.level.scopeKindId)}::uuid`
      : "m.storage = 'global'"
  return [
    `IF EXISTS (SELECT 1 FROM ${ref(catalog.roles.table)} r JOIN ${ref(catalog.roles.delta)} l ON ${l(PARENT)} = ${r(KEY)}${deltaScope === undefined ? "" : ` AND l.${q(deltaScope)} = v_pending.scope`}`,
    `  WHERE ${r(KEY)} = v_pending.key${roleScope === undefined ? "" : ` AND r.${q(roleScope)} = v_pending.scope`}`,
    `    AND (EXISTS (SELECT 1 FROM ${journal(delta)} AND j.row_id = ${l(KEY)} AND j.after IS NOT NULL)`,
    `      OR EXISTS (SELECT 1 FROM (SELECT DISTINCT ON (j.row_id) j.before FROM ${journal(roles)} AND j.row_id = v_pending.key ORDER BY j.row_id, j.seq) f WHERE (f.before ->> ${sqlLiteral(column(roles, R.archetype, style))})::uuid IS DISTINCT FROM ${r(R.archetype)}))`,
    `    AND NOT EXISTS (SELECT 1 FROM ${ref(RIGHTS_FUNCTIONS.roles)}() m JOIN ${ref(RIGHTS_FUNCTIONS.domain)}() d ON d.level = m.level AND d.level_id IS NOT DISTINCT FROM m.level_id`,
    `      WHERE m.role_id = ${r(R.archetype)} AND ${storage} AND d.object = ${l(R.object)} AND d.action = ${l(R.action)} AND d.extent = ${l(R.extent)} AND d.dimension_id IS NOT DISTINCT FROM ${l(R.dimension)}))`,
    `THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.deltaDomain)} END IF;`,
  ].join("\n")
}

function catalogCheck(
  catalog: RightsCatalogContract,
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const roles = tableOf(physical, catalog.roles.table)
  const assignments = tableOf(physical, catalog.assignments.table)
  const scope =
    catalog.level.level === "scope"
      ? `${sqlLiteral(catalog.level.scopeKindId)}::uuid`
      : `${sqlLiteral(ZERO_UUID)}::uuid`
  const roleId = `r.${q(column(roles, KEY, style))}`
  const assignmentScope = scopeColumn(assignments)
  const roleScope = scopeColumn(roles)
  const sameRole =
    roleScope === undefined ? "TRUE" : `r.${q(roleScope)} = v_pending.scope`
  const sameAssignment =
    assignmentScope === undefined
      ? "TRUE"
      : `a.${q(assignmentScope)} = v_pending.scope`
  const root = rootExists(catalog, physical)
  const capped = cappedRoles(catalog, contracts)
  return [
    `IF v_pending.scope_kind_id = ${scope} THEN`,
    "  IF v_pending.kind = 'role' THEN",
    `    IF EXISTS (SELECT 1 FROM ${ref(catalog.roles.table)} r WHERE ${roleId} = v_pending.key AND ${sameRole} AND r.${q(column(roles, DELETION, style))})`,
    `       AND EXISTS (SELECT 1 FROM ${ref(catalog.assignments.table)} a WHERE a.${q(column(assignments, R.customRole, style))} = v_pending.key AND ${sameAssignment} AND NOT a.${q(column(assignments, DELETION, style))})`,
    `    THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.roleInUse)} END IF;`,
    `    ${deltaDomainSql(catalog, physical, style)}`,
    `    ${escalationSql(roleGrantSet(catalog, physical, "after", style), roleGrantSet(catalog, physical, "before", style), catalogStorageKind(catalog))}`,
    "  ELSIF v_pending.kind = 'assignment' THEN",
    `    ${escalationSql(assignmentGrantSet(catalog, physical, "after", style), assignmentBeforeSet(catalog, physical, style), catalogStorageKind(catalog))}`,
    "  ELSIF v_pending.kind = 'holders' THEN",
    ...(root === undefined ? [] : [`    IF ${root} THEN`]),
    `    IF NOT EXISTS (SELECT 1 FROM (${nonServiceFullAccessHolderRows(catalog, contracts, physical, style)}) h WHERE h.scope = v_pending.scope) THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.lastFullAccess)} END IF;`,
    ...(root === undefined ? [] : ["    END IF;"]),
    ...(capped.length === 0
      ? []
      : [
          "  ELSIF v_pending.kind = 'max-holders' THEN",
          `    ${maxHoldersSql(catalog, contracts, physical, style, capped)}`,
        ]),
    "  END IF;",
    "END IF;",
  ].join("\n")
}

/**
 * Межа `maxHolders` (спека прав §7): різних дієвих носіїв ролі ключа на
 * значенні рівня ключа — скоуп, а для контейнерної ролі ще й контейнер — не
 * більше за межу. Значення рівня вибирає сам перерахований ключ носія, тож
 * групування за контейнером не потрібне. Контейнер рядка ролі рівня скоупу
 * значення рівня не ділить: інакше носій з контейнером обійшов би межу
 * скоупу. Судить лише роль і значення рівня ключа: інша роль чи інший
 * контейнер понад межу (межу знижено в метаданих) не блокує нових носіїв
 * цього. Звуження до скоупу — до агрегації, а не перебором тенантів. Режим обслуговування перевірку не знімає: межу не обходить жоден
 * шлях запису.
 */
function maxHoldersSql(
  catalog: RightsCatalogContract,
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  capped: readonly CappedRole[]
): string {
  const limits = capped
    .map(
      (role) =>
        `(${sqlLiteral(role.roleId)}::uuid, ${String(role.maxHolders)}, ${String(role.byContainer)})`
    )
    .join(", ")
  return [
    `IF EXISTS (SELECT 1 FROM (${effectiveHolderRows(catalog, contracts, physical, style, { container: true })}) h`,
    `  JOIN (VALUES ${limits}) l(role_id, max_holders, by_container) ON l.role_id = h.archetype`,
    `  WHERE h.scope = v_pending.scope AND ${maxHoldersKey("l.role_id", "v_pending.scope", capped.some((role) => role.byContainer) ? "CASE WHEN l.by_container THEN coalesce(h.container::text, '') ELSE '' END" : undefined)} = v_pending.key`,
    "  GROUP BY l.max_holders",
    "  HAVING count(DISTINCT h.actor) > l.max_holders)",
    `THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.maxHolders)} END IF;`,
  ].join("\n")
}

/** Колонки рядка прав — один порядок для обох боків `EXCEPT`: він позиційний. */
const GRANT_COLUMNS =
  "object, action, extent, dimension_id, level, level_id, scope, container"

/**
 * Порожній набір прав — стан «до» набору видачі запрошення: позиційно в
 * порядку `GRANT_COLUMNS`.
 */
export const NO_GRANTS =
  "SELECT NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, NULL::uuid WHERE false"

/**
 * Вид скоупу контейнерного рядка `rights_mine()` — за контейнером: `held`
 * зіставляє вид скоупу контейнера з видом скоупу призначення, тож це той
 * самий вид, що сталий вид довідника в перевірці призначення. Контейнер без
 * виду скоупу носієм рівня скоупу не покривається (`NULL`).
 */
function containerStorageKind(contracts: GuardContracts): string {
  const arms = contracts.rights
    .filter((c) => c.container === true && c.scopeKindId !== undefined)
    .map(
      (c) =>
        `WHEN ${sqlLiteral(c.objectId)}::uuid THEN ${sqlLiteral(c.scopeKindId!)}::uuid`
    )
  return arms.length === 0
    ? "NULL::uuid"
    : `CASE g.level_id ${arms.join(" ")} ELSE NULL::uuid END`
}

/**
 * Ключ `actor` (спека прав §7): права актора на COMMIT мінус знімок — той самий ⊆,
 * що для ролі й призначення. Права ростуть і без зміни ролі чи призначення:
 * самоприйняття запрошеного рядка членства з призначеннями ключа
 * `assignment` не ставить. Знімок живе до кінця транзакції. «Після» —
 * `rights_mine_live()`: приріст судиться проти живого кінцевого стану, а
 * публічна функція повернула б сам знімок. Живий варіант рахує права за
 * поточними claims: інший актор на COMMIT дав би чужі права, тож відмова,
 * як у знімку (fail-closed).
 */
function actorCheck(contracts: GuardContracts): string {
  const after = `SELECT ${GRANT_COLUMNS} FROM ${ref(RIGHTS_FUNCTIONS.mineLive)}()`
  // Маркер кешу рівня не має: рядком прав він не є.
  const before = `SELECT ${GRANT_COLUMNS} FROM ${ref(SNAPSHOT_TABLES.start)} WHERE xid = v_pending.xid AND NOT full_access AND level IS NOT NULL`
  return [
    "IF v_pending.kind = 'actor' THEN",
    `  IF NOT v_pending.maintenance AND EXISTS (SELECT 1 FROM ${HEADER} WHERE xid = v_pending.xid AND actor IS DISTINCT FROM ${ref(platform(CURRENT_USER_FUNCTION_NAME))}()) THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)} END IF;`,
    `  ${escalationSql(after, before, containerStorageKind(contracts))}`,
    "END IF;",
  ].join("\n")
}

/**
 * Ключ `invitation` (спека запрошень §4, крок 4): видавець поручається за
 * набір видачі — права його призначень (за id з запису запрошення) мусять
 * бути ⊆ прав актора на початок транзакції. Суд — той самий, що ключа
 * `assignment` (`assignmentGrantSet`), а не `rights_mine` над входами набору:
 * фільтр існування контейнера живого шляху пропустив би контейнерне
 * призначення на ще не створений контейнер, а набір видачі існування
 * контейнера не несе — створений пізніше контейнер дав би прийнятому права,
 * за які видавець не поручався. Стан «до» — порожній, а не перший образ
 * журналу прав: видача рядків призначень не змінює, тож «до = після»
 * пропустило б будь-яку роль. Запису вже немає (учасника видалено пізніше в
 * транзакції) — набір порожній, судити нічого.
 */
function invitationCheck(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const ids = `ARRAY(SELECT (e.value ->> 'id')::uuid FROM ${ref(INVITATIONS_TABLE)} i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key AND i.scope_kind_id = v_pending.scope_kind_id)`
  const after = assignmentGrantSet(catalog, physical, "after", style, { ids })
  return [
    `IF v_pending.kind = 'invitation' AND v_pending.scope_kind_id = ${catalogStorageKind(catalog)} THEN`,
    `  ${escalationSql(after, NO_GRANTS, catalogStorageKind(catalog))}`,
    "END IF;",
  ].join("\n")
}

/**
 * Ключ `principal-provision` (спека М9 §5.2, крок 3): провізія вмикає права
 * живих призначень учасника, тож той, хто провізує, поручається за них —
 * права цих призначень мусять бути ⊆ прав актора на початок транзакції. Суд
 * — той самий, що ключа `assignment` (`assignmentGrantSet`); набір — живі
 * призначення учасника в скоупі рядка черги на `COMMIT` (`liveAssignments`,
 * та сама умова, що набір видачі запрошення). Стан «до» — порожній, як у
 * видачі запрошення: провізія рядків призначень не змінює, тож «до = після»
 * пропустило б будь-яку роль.
 */
function principalProvisionCheck(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const assignments = tableOf(physical, catalog.assignments.table)
  const ids = `ARRAY(SELECT a.${q(column(assignments, KEY, style))} FROM ${ref(catalog.assignments.table)} a WHERE ${liveAssignments(assignments, style, "v_pending.key", PENDING_SCOPE)})`
  const after = assignmentGrantSet(catalog, physical, "after", style, { ids })
  return [
    `IF v_pending.kind = ${sqlLiteral(PRINCIPAL_PENDING_KIND)} AND v_pending.scope_kind_id = ${catalogStorageKind(catalog)} THEN`,
    `  ${escalationSql(after, NO_GRANTS, catalogStorageKind(catalog))}`,
    "END IF;",
  ].join("\n")
}

/**
 * Перевірка на COMMIT судить результат транзакції, а не оператор: команда
 * створює роль і її `deny`-рядки окремими операторами, і проміжний стан дав
 * би хибну ескалацію. `SET CONSTRAINTS … IMMEDIATE` лише переносить перевірку
 * на кінець оператора (строгіше), а не вимикає її. Злиття `ON CONFLICT` нової
 * події не ставить, а подія несе першу версію рядка черги, тож рядок
 * перечитується за первинним ключем.
 */
function checkBody(
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  invitations: readonly RightsCatalogContract[],
  principals: readonly RightsCatalogContract[]
): string {
  const cached = [
    "actor",
    "role",
    "assignment",
    ...(invitations.length === 0 ? [] : ["invitation"]),
    ...(principals.length === 0 ? [] : [PRINCIPAL_PENDING_KIND]),
  ]
  return [
    "DECLARE",
    `  v_pending ${ref(platform("rights_tx_pending"))}%ROWTYPE;`,
    "BEGIN",
    `  SELECT * INTO v_pending FROM ${ref(platform("rights_tx_pending"))} p`,
    "  WHERE p.xid = NEW.xid AND p.kind = NEW.kind AND p.scope_kind_id = NEW.scope_kind_id AND p.key = NEW.key FOR UPDATE;",
    "  IF NOT FOUND THEN RETURN NULL; END IF;",
    // Кеш — до гілок, що читають права початку; режим обслуговування ⊆ не
    // судить, тож кешу не потребує.
    `  IF v_pending.kind IN (${cached.map(sqlLiteral).join(", ")}) AND NOT v_pending.maintenance THEN`,
    ...startCache("v_pending.xid", contracts.users).map(
      (line) => `    ${line}`
    ),
    "  END IF;",
    ...contracts.rightsCatalogs.map((catalog) =>
      catalogCheck(catalog, contracts, physical, style)
    ),
    actorCheck(contracts),
    ...invitations.map((catalog) => invitationCheck(catalog, physical, style)),
    ...principals.map((catalog) =>
      principalProvisionCheck(catalog, physical, style)
    ),
    `  DELETE FROM ${ref(platform("rights_tx_pending"))} p WHERE p.xid = v_pending.xid AND p.kind = v_pending.kind AND p.scope_kind_id = v_pending.scope_kind_id AND p.key = v_pending.key;`,
    // Знімок не прибирається: пройдена `SET CONSTRAINTS ALL
    // IMMEDIATE` інакше відкрила б зміни, яких ⊆ не судить (виміри,
    // членство без призначень), до COMMIT.
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

/**
 * Маркер кореня на COMMIT: функція гранту споживає маркер, тож
 * рядок, що лежить, — корінь виду з `rootCreator` без творця (вставка повз
 * ядро кореня). Подія несе вставлений рядок, а споживання його видаляє, тож
 * рядок перечитується за ключем, як у `rights_tx_check`.
 */
function rootMarkerBody(): string {
  return [
    "BEGIN",
    `  IF EXISTS (SELECT 1 FROM ${ref(ROOT_MARKER_TABLE)} m WHERE m.xid = NEW.xid AND m.scope_kind_id = NEW.scope_kind_id AND m.root = NEW.root) THEN`,
    `    ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)}`,
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

function eventRows(
  operation: "INSERT" | "UPDATE" | "DELETE",
  alias: string,
  source: "old" | "new"
): string[] {
  if (source === "old" && operation === "INSERT") return []
  if (source === "new" && operation === "DELETE") return []
  return [`SELECT ${alias}.* FROM ${source}_rows ${alias}`]
}

function bumpRows(
  operation: "INSERT" | "UPDATE" | "DELETE",
  scopeKindId: string,
  scope?: string
): string {
  const rows = [
    ...eventRows(operation, "r", "old"),
    ...eventRows(operation, "r", "new"),
  ].join(" UNION ALL ")
  const value =
    scope === undefined ? `${sqlLiteral(ZERO_UUID)}::uuid` : `r.${q(scope)}`
  return `PERFORM ${ref(RIGHTS_FUNCTIONS.bump)}(${sqlLiteral(scopeKindId)}::uuid, s.scope) FROM (SELECT DISTINCT ${value} AS scope FROM (${rows}) r) s;`
}

/**
 * Тригер оператора довідника членства. Повторна вставка під id, на який уже
 * посилаються призначення, — відмова завжди, і в режимі обслуговування: FK
 * `NO ACTION` перевіряється в кінці оператора, тож `DELETE … RETURNING` +
 * `INSERT` переписав би власника призначень без ключа `holders` (спека прав §7).
 * Зміна користувача без контексту команди — та сама незмінність, що для
 * команд (спека прав §7): боргова функція власника йде повз RLS; дозволено лише
 * самоприйняття порожнього рядка й режим обслуговування. Порівняння — за
 * ключем рядка: зміну самого ключа тримає row-level тригер `_id`.
 */
function memberEventBody(
  member: Contracts["membership"][number],
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  operation: "INSERT" | "UPDATE" | "DELETE",
  provider: DatabaseProvider,
  style: AttributeCase
): string {
  const key = q(member.keyColumn)
  const scope = q(member.scopeColumn)
  const user = q(member.userColumn)
  const assignments = contracts.rightsCatalogs
    .filter(
      (catalog) =>
        catalog.level.level === "scope" &&
        catalog.level.scopeKindId === member.scopeKindId
    )
    .map((catalog) => {
      const table = catalog.assignments.table
      const actual = tableOf(physical, table)
      return `EXISTS (SELECT 1 FROM ${ref(table)} a WHERE a.${q(column(actual, R.subject, style))} = n.${key} AND a.${q(scopeColumn(actual)!)} = n.${scope})`
    })
  const repeated =
    operation === "INSERT" && assignments.length > 0
      ? `IF EXISTS (SELECT 1 FROM new_rows n WHERE ${assignments.join(" OR ")}) THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)} END IF;`
      : ""
  // Самоприйняття порівнюється NULL-безпечно: поза командою власник часто
  // без claims (`current_user_id()` — NULL), і `=` дав би NULL замість
  // «не самоприйняття» — запрошений рядок заповнювався б ким завгодно.
  const changed =
    operation === "UPDATE"
      ? [
          `IF v_action IS NULL AND NOT v_maintenance AND EXISTS (SELECT 1 FROM old_rows o JOIN new_rows n ON n.${key} = o.${key}`,
          `  WHERE o.${user} IS DISTINCT FROM n.${user} AND NOT (o.${user} IS NULL AND n.${user} IS NOT DISTINCT FROM ${ref(platform(CURRENT_USER_FUNCTION_NAME))}()`,
          `    AND NOT EXISTS (SELECT 1 FROM ${ref(member.table)} other WHERE other.${scope} = n.${scope} AND other.${user} = n.${user} AND other.${key} <> n.${key})))`,
          `THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)} END IF;`,
        ].join("\n")
      : ""
  // Непорожній користувач змінився — носій міг зникнути; ключ ставиться в
  // будь-якому режимі: поза командою зміну вже відхилено вище, тож на
  // практиці це режим обслуговування (спека прав §7).
  const holder =
    operation === "UPDATE"
      ? [
          `SELECT 'holders'::text AS kind, o.${scope} AS key, ${sqlLiteral(member.scopeKindId)}::uuid AS scope_kind_id, o.${scope} AS scope, 1 AS image`,
          `FROM old_rows o JOIN new_rows n ON n.${key} = o.${key} WHERE o.${user} IS NOT NULL AND o.${user} IS DISTINCT FROM n.${user}`,
        ].join("\n")
      : undefined
  // Користувач з'явився чи змінився (прийняття запрошення пише лише його,
  // рядків призначень не пише) — носіїв могло побільшати лише в обмежених
  // ролей, які член має прямим дієвим призначенням у новому скоупі: ключ
  // `max-holders` кожної такої ролі на значенні рівня призначення (скоуп, для
  // контейнерної ролі — і контейнер; спека прав §7). Член без обмеженої ролі
  // ключа не ставить — чужа роль понад межу його не блокує.
  const grown =
    operation === "UPDATE"
      ? contracts.rightsCatalogs.flatMap((catalog) => {
          if (
            catalog.level.level !== "scope" ||
            catalog.level.scopeKindId !== member.scopeKindId
          )
            return []
          const capped = cappedRoles(catalog, contracts)
          if (capped.length === 0) return []
          const table = tableOf(physical, catalog.assignments.table)
          const archetype = `a.${q(column(table, R.archetype, style))}`
          return [
            [
              `SELECT 'max-holders'::text AS kind, ${maxHoldersKey(archetype, `n.${scope}`, containerPart(capped, archetype, `a.${q(column(table, R.container, style))}`))} AS key, ${sqlLiteral(member.scopeKindId)}::uuid AS scope_kind_id, n.${scope} AS scope, 0 AS image`,
              `FROM old_rows o JOIN new_rows n ON n.${key} = o.${key}`,
              `JOIN ${ref(catalog.assignments.table)} a ON a.${q(column(table, R.subject, style))} = n.${key} AND a.${q(scopeColumn(table)!)} = n.${scope} AND a.${q(column(table, R.customRole, style))} IS NULL AND NOT a.${q(column(table, DELETION, style))} AND ${archetype} IN (${cappedIds(capped)})`,
              `WHERE n.${user} IS NOT NULL AND (o.${user} IS DISTINCT FROM n.${user} OR o.${scope} IS DISTINCT FROM n.${scope})`,
            ].join("\n"),
          ]
        })
      : []
  return [
    "DECLARE v_action text; v_maintenance boolean;",
    "BEGIN",
    `  v_maintenance := (${maintenanceSql(provider)});`,
    `  SELECT c.action INTO v_action FROM ${ref(COMMAND_FUNCTIONS.current)}() c;`,
    repeated,
    changed,
    `  ${bumpRows(operation, member.scopeKindId, member.scopeColumn)}`,
    pendingInsert(
      [...(holder === undefined ? [] : [holder]), ...grown, actorPending()],
      "v_maintenance"
    ),
    "  RETURN NULL; END",
  ]
    .filter(Boolean)
    .join("\n")
}

/**
 * Тригер оператора «Користувачів» (спека прав §7): повторна вставка
 * під id з членством чи глобальним призначенням — відмова завжди; без
 * контексту команди дозволено лише `invalid` `false → true` (платформне
 * видалення облікового запису) і режим обслуговування.
 */
function usersEventBody(
  users: NonNullable<Contracts["users"]>,
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  operation: "INSERT" | "UPDATE",
  attributeCase: AttributeCase,
  provider: DatabaseProvider
): string {
  const key = q(users.keyColumn)
  const invalid = q(users.invalidColumn)
  const table = tableOf(physical, users.table)
  // `origin.standard` несе ім'я в стилі проєкту: `user_kind` у snake_case.
  const kind = q(column(table, USER_PLATFORM_COLUMNS.userKind, attributeCase))
  const repeated =
    operation === "INSERT"
      ? [
          ...contracts.membership.map(
            (member) =>
              `EXISTS (SELECT 1 FROM ${ref(member.table)} m WHERE m.${q(member.userColumn)} = n.${key})`
          ),
          ...contracts.rightsCatalogs
            .filter((catalog) => catalog.level.level === "global")
            .map((catalog) => {
              const assignment = tableOf(physical, catalog.assignments.table)
              return `EXISTS (SELECT 1 FROM ${ref(catalog.assignments.table)} a WHERE a.${q(column(assignment, R.subject, attributeCase))} = n.${key})`
            }),
        ]
      : []
  const update =
    operation === "UPDATE"
      ? [
          `IF v_action IS NULL AND NOT v_maintenance AND EXISTS (SELECT 1 FROM old_rows o JOIN new_rows n ON n.${key} = o.${key}`,
          ` WHERE o.${kind} IS DISTINCT FROM n.${kind} OR (o.${invalid} IS DISTINCT FROM n.${invalid} AND NOT (o.${invalid} = false AND n.${invalid} = true)))`,
          `THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)} END IF;`,
        ].join("\n")
      : ""
  // Недійсність і вид користувача змінюють дієвих носіїв глобально, тож
  // кеш прав застаріває: версія підвищується раз на оператор і лише за
  // справжньої зміни. Нова вставка прав не дає — версії не чіпає.
  const bump =
    operation === "UPDATE"
      ? `IF EXISTS (SELECT 1 FROM old_rows o JOIN new_rows n ON n.${key} = o.${key} WHERE o.${invalid} IS DISTINCT FROM n.${invalid} OR o.${kind} IS DISTINCT FROM n.${kind}) THEN PERFORM ${ref(RIGHTS_FUNCTIONS.bump)}(${sqlLiteral(ZERO_UUID)}::uuid, ${sqlLiteral(ZERO_UUID)}::uuid); END IF;`
      : ""
  return [
    "DECLARE v_action text; v_maintenance boolean;",
    "BEGIN",
    `  v_maintenance := (${maintenanceSql(provider)});`,
    `  SELECT c.action INTO v_action FROM ${ref(COMMAND_FUNCTIONS.current)}() c;`,
    repeated.length === 0
      ? ""
      : `  IF EXISTS (SELECT 1 FROM new_rows n WHERE ${repeated.join(" OR ")}) THEN ${refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)} END IF;`,
    update,
    bump,
    "  RETURN NULL; END",
  ]
    .filter(Boolean)
    .join("\n")
}

/**
 * Запобіжники стоять на таблицях прав і на джерелах, з яких права виводяться
 * (членство, користувачі, виміри): зміна будь-якого з них змінює права так
 * само, як запис у довідник.
 */
export function buildRightsGuardUnits(
  contracts: GuardContracts,
  physical: PhysicalSnapshot,
  objects: readonly Pick<ParsedObject, "id" | "kind">[],
  attributeCase: AttributeCase,
  provider: DatabaseProvider,
  module: string,
  parse: SqlParser,
  sources: SnapshotSources,
  scopeKinds: readonly Pick<CompiledScopeKind, "invitations" | "principals">[]
): SqlUnit[] {
  if (!hasActorSnapshot(contracts, provider)) return []
  // «Призначення ролей» кожного виду з запрошеннями: ключ `invitation`
  // судиться набором видачі їхніх призначень (спека запрошень §4).
  const invitations = scopeKinds.flatMap((kind) => {
    if (kind.invitations === undefined) return []
    const { assignments } = kind.invitations
    const catalog = contracts.rightsCatalogs.find(
      (c) => c.assignments.objectId === assignments
    )
    if (catalog === undefined)
      throw new Error(
        `internal: invitation assignments ${assignments} have no rights catalog`
      )
    return [catalog]
  })
  // «Призначення ролей» кожного виду з провізією рівня скоупу: ключ
  // `principal-provision` судиться живими призначеннями учасника (спека М9
  // §5.2). Глобальний рівень ключа не ставить (Р-ПМ1-5).
  const principals = scopeKinds.flatMap((kind) => {
    if (kind.principals === undefined) return []
    const { assignments } = kind.principals
    const catalog = contracts.rightsCatalogs.find(
      (c) => c.assignments.objectId === assignments
    )
    if (catalog === undefined)
      throw new Error(
        `internal: principal assignments ${assignments} have no rights catalog`
      )
    return [catalog]
  })
  const units: SqlUnit[] = []
  const add = (
    sql: string,
    ownerObjectId?: string,
    requires?: readonly CreationNode[]
  ) => {
    units.push({
      ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
      module,
      generator: "rightsGuards",
      ...(ownerObjectId === undefined ? {} : { ownerObjectId }),
      ...(requires === undefined ? {} : { requires }),
    })
  }
  const addFunction = (
    name: QualifiedName,
    body: string,
    ownerObjectId?: string,
    requires?: readonly CreationNode[]
  ) => {
    add(definer(name, "trigger", body), ownerObjectId, requires)
    for (const sql of executeGrants(`${ref(name)}()`, [], provider))
      add(sql, ownerObjectId)
  }
  const addTruncate = (table: ObjectTable) => {
    const name = tableName(table)
    const fn = functionName(name, labels.truncate)
    addFunction(fn, truncateBody(table), table.origin.objectId)
    add(
      `CREATE TRIGGER ${q(triggerName(name, labels.truncate))} BEFORE TRUNCATE ON ${ref(name)} FOR EACH STATEMENT EXECUTE FUNCTION ${ref(fn)}();`,
      table.origin.objectId
    )
  }
  // Тригер знімка — на кожному джерелі фактів: функція на
  // таблицю, бо джерела живлять різні факти.
  for (const { table, facts } of sources.sources) {
    const name = tableName(table)
    const owner = table.origin.objectId
    const snapshot = functionName(name, labels.snapshot)
    addFunction(
      snapshot,
      snapshotBody(provider, facts, contracts, physical, attributeCase),
      owner,
      [
        unitNode(COMMAND_FUNCTIONS.current),
        ...[...new Set(facts.flatMap((fact) => FACT_CALLS[fact]))].map(
          (fn) => ({
            type: "unit" as const,
            identity: keyIdentity("function", fn),
          })
        ),
        ...[SNAPSHOT_TABLES.header, ...facts.flatMap((f) => FACT_TABLE[f])].map(
          (t) => ({ type: "table" as const, ...t })
        ),
      ]
    )
    add(
      `CREATE TRIGGER ${q(triggerName(name, labels.snapshot))} BEFORE INSERT OR UPDATE OR DELETE ON ${ref(name)} FOR EACH STATEMENT EXECUTE FUNCTION ${ref(snapshot)}();`,
      owner
    )
  }
  for (const config of catalogTables(contracts, physical, attributeCase)) {
    const table = tableName(config.table)
    const owner = config.table.origin.objectId
    const fn = functionName(table, labels.rights)
    addFunction(fn, catalogBody(config, provider, attributeCase), owner, [
      unitNode(COMMAND_FUNCTIONS.current),
      BUMP_NODE,
      { type: "table", schema: PLATFORM_SCHEMA, name: "rights_journal" },
      ...(config.kind === "assignment"
        ? [{ type: "table" as const, ...SNAPSHOT_TABLES.typed }]
        : []),
    ])
    for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
      const transition =
        operation === "INSERT"
          ? "REFERENCING NEW TABLE AS new_rows"
          : operation === "DELETE"
            ? "REFERENCING OLD TABLE AS old_rows"
            : "REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows"
      add(
        `CREATE TRIGGER ${q(triggerName(table, `${labels.rights}_${operation.toLowerCase()}`))} AFTER ${operation} ON ${ref(table)} ${transition} FOR EACH STATEMENT EXECUTE FUNCTION ${ref(fn)}();`,
        owner
      )
    }
    addTruncate(config.table)
  }
  for (const member of contracts.membership.filter((value) =>
    contracts.rightsCatalogs.some(
      (catalog) =>
        catalog.level.level === "scope" &&
        catalog.level.scopeKindId === value.scopeKindId
    )
  )) {
    const table = tableOf(physical, member.table)
    const name = tableName(table)
    const owner = table.origin.objectId
    for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
      const label = `simetra_rights_members_${operation.toLowerCase()}`
      const fn = functionName(name, label)
      const transition =
        operation === "INSERT"
          ? "REFERENCING NEW TABLE AS new_rows"
          : operation === "DELETE"
            ? "REFERENCING OLD TABLE AS old_rows"
            : "REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows"
      addFunction(
        fn,
        memberEventBody(
          member,
          contracts,
          physical,
          operation,
          provider,
          attributeCase
        ),
        owner,
        [unitNode(COMMAND_FUNCTIONS.current), BUMP_NODE]
      )
      add(
        `CREATE TRIGGER ${q(triggerName(name, label))} AFTER ${operation} ON ${ref(name)} ${transition} FOR EACH STATEMENT EXECUTE FUNCTION ${ref(fn)}();`,
        owner
      )
    }
    addTruncate(table)
  }
  if (contracts.users !== undefined) {
    const users = contracts.users
    const table = tableOf(physical, users.table)
    const name = tableName(table)
    const owner = table.origin.objectId
    for (const operation of ["INSERT", "UPDATE"] as const) {
      const label = `simetra_rights_users_${operation.toLowerCase()}`
      const fn = functionName(name, label)
      const transition =
        operation === "INSERT"
          ? "REFERENCING NEW TABLE AS new_rows"
          : "REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows"
      addFunction(
        fn,
        usersEventBody(
          users,
          contracts,
          physical,
          operation,
          attributeCase,
          provider
        ),
        owner,
        [
          unitNode(COMMAND_FUNCTIONS.current),
          ...(operation === "UPDATE" ? [BUMP_NODE] : []),
        ]
      )
      add(
        `CREATE TRIGGER ${q(triggerName(name, label))} AFTER ${operation} ON ${ref(name)} ${transition} FOR EACH STATEMENT EXECUTE FUNCTION ${ref(fn)}();`,
        owner
      )
    }
    addTruncate(table)
  }
  const relations = new Set<string>()
  for (const dimension of contracts.accessDimensions) {
    if (!("relation" in dimension.values)) continue
    const relation = dimension.values.relation
    const key = `${relation.table.schema}.${relation.table.name}`
    if (relations.has(key)) continue
    relations.add(key)
    const table = triggeredRelationTable(relation, physical, objects)
    if (table === undefined) continue
    const scope = table.columns.find(
      (entry) => entry.origin.scopeKindId !== undefined
    )
    const kind = scope?.origin.scopeKindId ?? ZERO_UUID
    const name = tableName(table)
    const fn = functionName(name, "simetra_rights_relation")
    const body = [
      "BEGIN",
      ...(["INSERT", "UPDATE", "DELETE"] as const).map(
        (operation, index) =>
          `  ${index === 0 ? "IF" : "ELSIF"} TG_OP = '${operation}' THEN\n    ${bumpRows(operation, kind, scope?.name)}`
      ),
      "  END IF;",
      "  RETURN NULL; END",
    ].join("\n")
    addFunction(fn, body, table.origin.objectId, [BUMP_NODE])
    for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
      const label = `simetra_rights_relation_${operation.toLowerCase()}`
      const transition =
        operation === "INSERT"
          ? "REFERENCING NEW TABLE AS new_rows"
          : operation === "DELETE"
            ? "REFERENCING OLD TABLE AS old_rows"
            : "REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows"
      add(
        `CREATE TRIGGER ${q(triggerName(name, label))} AFTER ${operation} ON ${ref(name)} ${transition} FOR EACH STATEMENT EXECUTE FUNCTION ${ref(fn)}();`,
        table.origin.objectId
      )
    }
    addTruncate(table)
  }
  const check = platform("rights_tx_check")
  addFunction(
    check,
    checkBody(contracts, physical, attributeCase, invitations, principals),
    undefined,
    [
      unitNode(RIGHTS_FUNCTIONS.mineLive),
      unitNode(RIGHTS_FUNCTIONS.roles),
      unitNode(RIGHTS_FUNCTIONS.domain),
      unitNode(RIGHTS_FUNCTIONS.projection),
      unitNode(RIGHTS_FUNCTIONS.requires),
      { type: "table", schema: PLATFORM_SCHEMA, name: "rights_tx_pending" },
      ...[
        SNAPSHOT_TABLES.header,
        ...FACT_TABLE.rights,
        SNAPSHOT_TABLES.start,
      ].map((t) => ({ type: "table" as const, ...t })),
      { type: "table", schema: PLATFORM_SCHEMA, name: "rights_journal" },
      ...(invitations.length === 0
        ? []
        : [
            unitNode(RIGHTS_FUNCTIONS.fullAccessRoles),
            { type: "table" as const, ...INVITATIONS_TABLE },
          ]),
    ]
  )
  add(
    `CREATE CONSTRAINT TRIGGER ${q("rights_tx_pending_check")} AFTER INSERT ON ${ref(platform("rights_tx_pending"))} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${ref(check)}();`
  )
  const markerCheck = platform("rights_tx_root_marker_check")
  addFunction(markerCheck, rootMarkerBody(), undefined, [
    { type: "table", ...ROOT_MARKER_TABLE },
  ])
  add(
    `CREATE CONSTRAINT TRIGGER ${q(markerCheck.name)} AFTER INSERT ON ${ref(ROOT_MARKER_TABLE)} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${ref(markerCheck)}();`
  )
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}
