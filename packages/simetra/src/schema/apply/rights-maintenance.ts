import {
  APPLIED_SNAPSHOT_HASH_FUNCTION_NAME,
  COMMAND_CORE_ERRORS,
  PLATFORM_SCHEMA,
  RIGHTS_COLUMNS,
  RIGHTS_MAINTENANCE_SETTING,
  SERVICE_USER_KINDS,
  deletionMarkColumn,
  encodeAttributes,
  keyColumn,
  quoteIdent,
  type PhysicalTable,
  type RuntimeObject,
} from "simetra/model"
import {
  buildRuntimeCatalog,
  holderRows,
  isServiceUserSql,
  mainTableOf,
  memberCheckFunctionName,
  qualified,
  sourceConditions,
  standardColumn,
  type CompiledModel,
  type CompiledScopeKind,
  type Contracts,
  type DiagnosticParams,
  type QualifiedName,
  type RuleCode,
} from "simetra/compiler"
import type { DbConnection, EngineDiagnostic } from "../engine"
import { DEVELOPMENT_DATABASE_SQL } from "./development-database"
import { applyDiagnostic } from "./diagnostic"
import { APPLY_ADVISORY_LOCK } from "./execute"
import {
  ApplyConnectionLost,
  ApplyDbError,
  type ApplyDatabase,
  type ApplyTransaction,
} from "./port"

/**
 * One maintenance action of the `rights-maintenance` tool
 * (`docs/architecture/rights-administration.md` «Інструмент
 * `rights-maintenance`»).
 */
export type RightsMaintenanceRequest =
  | { action: "firstGlobalAssignment"; user: string; role: string }
  | { action: "restoreGlobalFullAccess"; user: string; role?: string }
  | {
      action: "tenantFullAccess"
      scopeKind: string
      scope: string
      user: string
      role: string
      member?: Record<string, unknown>
    }
  /**
   * A new member of one scope with the named roles of that scope kind — only
   * for the designer `testing` entry, never exposed by the CLI tool; refused
   * outside a development database (`maintenance.not-development`).
   */
  | {
      action: "member"
      scopeKind: string
      scope: string
      user: string
      roles: readonly string[]
      member?: Record<string, unknown>
    }

/**
 * What the tool wrote: the new assignment and, on the scope level, the member
 * row the assignment addresses (new or existing). The action `member` also
 * lists every assignment it wrote, in the order of `roles`.
 */
export interface RightsMaintenanceDone {
  assignment: string
  assignments?: string[]
  member?: string
}

type RoleContract = Contracts["roles"][number]
type RightsCatalog = Contracts["rightsCatalogs"][number]

/** Рядок членства виду скоупу: генерований довідник чи прийняте джерело. */
interface Membership {
  table: QualifiedName
  key: string
  scope: string
  user: string
  /** Умови активного рядка джерела: учасника обираємо дієвого. */
  conditions: string[]
  /** Об'єкт каталогу рантайму; немає — нового учасника не вставити. */
  object?: RuntimeObject
}

interface Prepared {
  user: string
  /** Ролі призначень; одна в кожної дії, крім `member`. */
  roles: RoleContract[]
  catalog: RightsCatalog
  assignments: PhysicalTable
  scope?: {
    id: string
    root: { table: QualifiedName; column: string }
    membership: Membership
    /** Закодований `member`; `undefined` — не задано чи немає каталогу. */
    member?: { columns: Record<string, unknown> }
    /** `member` задано: наявний учасник з ним — відмова, а не тихий пропуск. */
    memberGiven: boolean
  }
}

/** Відмова з діагностикою: летить з транзакції, щоб порт відкотив її. */
class Refusal extends Error {
  constructor(readonly diagnostic: EngineDiagnostic) {
    super(diagnostic.code)
    this.name = "Refusal"
  }
}

const refusal = (code: RuleCode, params: DiagnosticParams = {}) =>
  applyDiagnostic(code, "error", params)

const q = quoteIdent
const R = RIGHTS_COLUMNS

// База до функції хеша (`42883`) чи без схеми платформи (`3F000`) — модель
// не застосована, а не збій (як `NO_APPLIED_STATE` рантайму).
const NO_APPLIED_STATE = new Set(["42883", "3F000"])

// Білий список пар (`message`, `detail`) — як `mapDatabaseError` T3: SQL
// застосунку може кинути той самий `DETAIL` з іншим повідомленням, і такий
// текст назовні не йде.
const reasonsOf = (entry: Record<string, string>): readonly string[] =>
  Object.entries(entry)
    .filter(([key]) => key !== "errcode" && key !== "message")
    .map(([, value]) => value)
const ALLOWED_DETAILS = new Map<string, readonly string[]>([
  [
    COMMAND_CORE_ERRORS.forbidden.message,
    reasonsOf(COMMAND_CORE_ERRORS.forbidden),
  ],
  [COMMAND_CORE_ERRORS.context.message, reasonsOf(COMMAND_CORE_ERRORS.context)],
])

const LOCK = `SELECT pg_try_advisory_xact_lock(${APPLY_ADVISORY_LOCK}) AS locked`
const APPLIED_HASH = `SELECT ${q(PLATFORM_SCHEMA)}.${q(APPLIED_SNAPSHOT_HASH_FUNCTION_NAME)}() AS hash`
// Читання стану не повинне тихо бачити нуль рядків під RLS, яку вхід не
// обходить: з `row_security = off` це гучне `42501`.
const ROW_SECURITY_OFF = "SELECT set_config('row_security', 'off', true)"
const MAINTENANCE_ON = "SELECT set_config($1, 'on', true)"
const NEW_ID = "SELECT gen_random_uuid() AS id"

const levelName = (model: CompiledModel, catalog: RightsCatalog): string => {
  const { level } = catalog
  if (level.level === "global") return "global"
  const kind = model.scopeKinds.find((k) => k.id === level.scopeKindId)
  return `scope:${kind?.name ?? level.scopeKindId}`
}

function tableOf(model: CompiledModel, name: QualifiedName): PhysicalTable {
  const found = model.physical.tables.find(
    (table) => table.schema === name.schema && table.name === name.name
  )
  if (found === undefined)
    throw new Error(`internal: missing table ${qualified(name)}`)
  return found
}

const column = (
  model: CompiledModel,
  table: PhysicalTable,
  def: { logicalName: string }
) => standardColumn(table, def, model.project.naming.attributeCase).name

function rootOf(
  model: CompiledModel,
  kind: CompiledScopeKind
): { table: QualifiedName; column: string } {
  if ("external" in kind.root) {
    const { schema, table, column } = kind.root.external
    return { table: { schema, name: table }, column }
  }
  const main = mainTableOf(model.physical, kind.root.objectId)
  if (main === undefined)
    throw new Error(`internal: missing root table of scope kind ${kind.name}`)
  return {
    table: { schema: main.schema, name: main.name },
    column: column(model, main, keyColumn(false)),
  }
}

function membershipOf(
  model: CompiledModel,
  kind: CompiledScopeKind
): Membership | undefined {
  const contract = model.contracts.membership.find(
    (m) => m.scopeKindId === kind.id
  )
  if (contract !== undefined)
    return {
      table: contract.table,
      key: contract.keyColumn,
      scope: contract.scopeColumn,
      user: contract.userColumn,
      conditions: [],
      object: buildRuntimeCatalog(model).objects.find(
        (o) => o.id === contract.objectId
      ),
    }
  const source = model.contracts.membershipSources.find(
    (s) => s.scopeKindId === kind.id
  )
  if (source === undefined) return undefined
  return {
    table: source.table,
    key: source.member,
    scope: source.scope,
    user: source.user,
    conditions: [
      ...(source.active === undefined ? [] : [`m.${q(source.active)} IS TRUE`]),
      ...sourceConditions("m", source.where),
    ],
  }
}

/**
 * Підготовка до транзакції: роль, рівень, довідники й `member` — без
 * звернення до бази. Відмова членства «немає каталогу» тут не стоїть: вона
 * лише на гілці вставки нового учасника, після читання стану.
 */
function prepare(
  model: CompiledModel,
  request: RightsMaintenanceRequest
): Prepared | EngineDiagnostic {
  const roles = model.contracts.roles
  const fits = (role: RoleContract): boolean => {
    if (!role.assignable) return false
    switch (request.action) {
      case "firstGlobalAssignment":
        return role.assignedOn.level === "global"
      case "restoreGlobalFullAccess":
        return role.assignedOn.level === "global" && role.fullAccess
      case "tenantFullAccess":
      case "member":
        return (
          role.assignedOn.level === "scope" &&
          (request.action === "member" || role.fullAccess) &&
          model.scopeKinds.find((k) => k.name === request.scopeKind)?.id ===
            role.assignedOn.scopeKindId
        )
    }
  }
  const expected =
    request.action === "firstGlobalAssignment"
      ? "assignable on the global level"
      : request.action === "restoreGlobalFullAccess"
        ? "assignable on the global level with fullAccess"
        : request.action === "member"
          ? `assignable on scope:${request.scopeKind}`
          : `assignable on scope:${request.scopeKind} with fullAccess`
  const scoped =
    request.action === "tenantFullAccess" || request.action === "member"
  const kind = scoped
    ? model.scopeKinds.find((k) => k.name === request.scopeKind)
    : undefined
  if (scoped && kind === undefined)
    return refusal("maintenance.unknown-scope-kind", {
      scopeKind: request.scopeKind,
    })
  const named = (name: string): RoleContract | EngineDiagnostic => {
    const role = roles.find((r) => r.name === name)
    if (role === undefined)
      return refusal("maintenance.unknown-role", { role: name })
    if (!fits(role))
      return refusal("maintenance.role-level", { role: role.name, expected })
    return role
  }
  const picked: RoleContract[] = []
  if (request.action === "member") {
    // Учасник без ролі нічого не отримує: це помилка виклику, а не дія
    if (request.roles.length === 0)
      return refusal("maintenance.role-level", { role: "(none)", expected })
    for (const name of request.roles) {
      const role = named(name)
      if (!("roleId" in role)) return role
      picked.push(role)
    }
  } else if (request.role === undefined) {
    // Лише `restoreGlobalFullAccess` дозволяє не називати роль: вибір за
    // людину робиться, лише коли він єдиний
    const candidates = roles.filter(fits)
    if (candidates.length > 1)
      return refusal("maintenance.role-ambiguous", {
        roles: candidates
          .map((r) => r.name)
          .sort()
          .join(", "),
      })
    if (candidates.length === 0)
      return refusal("maintenance.role-level", { role: "(none)", expected })
    picked.push(candidates[0]!)
  } else {
    const role = named(request.role)
    if (!("roleId" in role)) return role
    picked.push(role)
  }
  const level =
    kind === undefined
      ? { level: "global" as const }
      : { level: "scope" as const, scopeKindId: kind.id }
  const catalog = model.contracts.rightsCatalogs.find(
    (c) =>
      c.level.level === level.level &&
      (level.level === "global" ||
        (c.level.level === "scope" &&
          c.level.scopeKindId === level.scopeKindId))
  )
  if (catalog === undefined)
    return refusal("maintenance.no-catalog", {
      level: kind === undefined ? "global" : `scope:${kind.name}`,
    })
  const prepared: Prepared = {
    user: request.user,
    roles: picked,
    catalog,
    assignments: tableOf(model, catalog.assignments.table),
  }
  if (!scoped || kind === undefined) return prepared
  const membership = membershipOf(model, kind)
  // Без членства виду учасника немає ні наявного, ні нового
  if (membership === undefined)
    return refusal("maintenance.no-catalog", { level: `scope:${kind.name}` })
  let member: { columns: Record<string, unknown> } | undefined
  if (request.member !== undefined && membership.object !== undefined) {
    const object = membership.object
    const nameOf = (physical: string) =>
      object.attributes.find((a) => a.column === physical)?.name
    // Ключ, скоуп і користувача задає інструмент
    const forced = [
      object.keyName,
      nameOf(membership.scope),
      nameOf(membership.user),
    ].filter((name) => name !== undefined)
    const encoded = encodeAttributes(object.attributes, request.member, {
      allowed: (a) => a.insert,
      forced,
      path: "member",
      // Шлях відмови інструмента — без `creatorMember.`: імена членства.
      pathKind: "attribute",
      prefix: "",
    })
    if ("error" in encoded)
      return refusal("maintenance.invalid-member", {
        path: encoded.error.path ?? "member",
      })
    member = encoded
  }
  return {
    ...prepared,
    scope: {
      id: request.scope,
      root: rootOf(model, kind),
      membership,
      ...(member === undefined ? {} : { member }),
      memberGiven: request.member !== undefined,
    },
  }
}

const found = async (
  tx: ApplyTransaction,
  sql: string,
  params: readonly unknown[] = []
): Promise<boolean> => (await tx.query(sql, params)).length > 0

/**
 * Одна транзакція запису, порядок кроків
 * (`docs/architecture/rights-administration.md` «Інструмент
 * `rights-maintenance`»).
 */
async function maintain(
  tx: ApplyTransaction,
  model: CompiledModel,
  request: RightsMaintenanceRequest,
  p: Prepared
): Promise<RightsMaintenanceDone> {
  const contracts = model.contracts
  const style = model.project.naming.attributeCase
  // `runRightsMaintenance` — публічний експорт: обхід запрошення діє лише в
  // базі розробника, і ознаку судить сама база першим оператором — до замка
  // й режиму обслуговування (`docs/architecture/rights-administration.md`
  // «Інструмент `rights-maintenance`»)
  if (request.action === "member") {
    const [flag] = await tx.query<{ development: boolean }>(
      DEVELOPMENT_DATABASE_SQL,
      [null]
    )
    if (flag?.development !== true)
      throw new Refusal(refusal("maintenance.not-development"))
  }
  const [lock] = await tx.query<{ locked: boolean }>(LOCK)
  if (lock?.locked !== true) throw new Refusal(refusal("maintenance.busy"))
  let applied: string | null = null
  try {
    const [row] = await tx.query<{ hash: string | null }>(APPLIED_HASH)
    applied = row?.hash ?? null
  } catch (error) {
    if (
      !(error instanceof ApplyDbError) ||
      error.sqlstate === undefined ||
      !NO_APPLIED_STATE.has(error.sqlstate)
    )
      throw error
  }
  if (applied !== model.hash)
    throw new Refusal(
      refusal("maintenance.model-mismatch", {
        applied: applied ?? "none",
        compiled: model.hash,
      })
    )
  await tx.query(ROW_SECURITY_OFF)
  // Без «Користувачів» у проєкті передперевірки немає: лишається пост-перевірка
  if (contracts.users !== undefined) {
    const users = contracts.users
    const [user] = await tx.query<{ invalid: boolean; service: boolean }>(
      `SELECT u.${q(users.invalidColumn)} AS invalid, ${isServiceUserSql(users, "$1", "$2::text[]")} AS service FROM ${qualified(users.table)} u WHERE u.${q(users.keyColumn)} = $1`,
      [p.user, [...SERVICE_USER_KINDS]]
    )
    if (user === undefined)
      throw new Refusal(refusal("maintenance.unknown-user", { user: p.user }))
    // Режим обслуговування службам недоступний
    // (`docs/architecture/rights-administration.md` «Інструмент
    // `rights-maintenance`»): одна передперевірка перед гілками дій, бо кожна
    // дія пише права `p.user`, а правила членства й рівня режим обслуговування
    // знімає. Раніше за `not-effective`: недійсному службовому підказка
    // «виправте рядок» хибна
    if (user.service)
      throw new Refusal(refusal("maintenance.service-user", { user: p.user }))
    if (user.invalid)
      throw new Refusal(refusal("maintenance.not-effective", { user: p.user }))
  }
  const level = levelName(model, p.catalog)
  // Не службові носії (Р-ПМ1-3): службовий носій рівня не рятує, тож і
  // відновлення не блокує; той самий предикат судить і дієвість записаного
  const holders = holderRows(
    "nonService",
    { fullAccess: true },
    p.catalog,
    contracts,
    model.physical,
    style
  )
  const assignments = qualified(p.catalog.assignments.table)
  let subject = p.user
  let member: string | undefined
  let insertMember = false
  switch (request.action) {
    case "firstGlobalAssignment":
      if (
        await found(
          tx,
          `SELECT 1 AS assigned FROM ${assignments} a WHERE NOT a.${q(column(model, p.assignments, deletionMarkColumn()))} LIMIT 1`
        )
      )
        throw new Refusal(refusal("maintenance.not-first"))
      break
    case "restoreGlobalFullAccess":
      if (await found(tx, `SELECT 1 AS holder FROM (${holders}) h LIMIT 1`))
        throw new Refusal(refusal("maintenance.holder-exists", { level }))
      break
    case "tenantFullAccess":
    case "member": {
      const scope = p.scope!
      const { root, membership: m } = scope
      if (
        !(await found(
          tx,
          `SELECT 1 AS root FROM ${qualified(root.table)} r WHERE r.${q(root.column)} = $1`,
          [scope.id]
        ))
      )
        throw new Refusal(
          refusal("maintenance.scope-missing", { scope: scope.id })
        )
      // Дія `member` додає учасника, а не відновлює доступ: носій їй не завада
      if (
        request.action === "tenantFullAccess" &&
        (await found(
          tx,
          `SELECT 1 AS holder FROM (${holders}) h WHERE h.scope = $1 LIMIT 1`,
          [scope.id]
        ))
      )
        throw new Refusal(refusal("maintenance.holder-exists", { level }))
      const [existing] = await tx.query<{ member: string }>(
        [
          `SELECT m.${q(m.key)} AS member FROM ${qualified(m.table)} m`,
          `WHERE m.${q(m.scope)} = $1 AND m.${q(m.user)} = $2`,
          ...m.conditions.map((condition) => `AND ${condition}`),
          `ORDER BY m.${q(m.key)} LIMIT 1`,
        ].join(" "),
        [scope.id, p.user]
      )
      if (existing !== undefined && request.action === "member")
        throw new Refusal(
          refusal("maintenance.member-exists", { user: p.user })
        )
      if (existing !== undefined) {
        // Наявному учаснику нові значення рядка не застосовуються: мовчки
        // відкинутий `member` приховав би помилку виклику
        if (scope.memberGiven)
          throw new Refusal(
            refusal("maintenance.invalid-member", { path: "member" })
          )
        member = existing.member
      } else {
        if (m.object === undefined)
          throw new Refusal(refusal("maintenance.no-catalog", { level }))
        await checkMember(tx, m.table, m.object, scope)
        insertMember = true
      }
      break
    }
  }
  await tx.query(MAINTENANCE_ON, [RIGHTS_MAINTENANCE_SETTING])
  if (insertMember) {
    const scope = p.scope!
    const m = scope.membership
    const [row] = await tx.query<{ id: string }>(NEW_ID)
    member = row!.id
    const values: Record<string, unknown> = {
      ...scope.member?.columns,
      [m.key]: member,
      [m.scope]: scope.id,
      [m.user]: p.user,
    }
    const columns = Object.keys(values).map(q).join(", ")
    const table = qualified(m.table)
    await tx.query(
      `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`,
      [JSON.stringify(values)]
    )
  }
  if (member !== undefined) subject = member
  const scopeColumn = p.assignments.columns.find(
    (c) => c.origin.scopeKindId !== undefined
  )?.name
  const written: string[] = []
  for (const role of p.roles) {
    const [row] = await tx.query<{ id: string }>(NEW_ID)
    const id = row!.id
    written.push(id)
    const insert: [string, unknown][] = [
      [column(model, p.assignments, keyColumn(false)), id],
      ...(p.scope === undefined || scopeColumn === undefined
        ? []
        : [[scopeColumn, p.scope.id] as [string, unknown]]),
      [column(model, p.assignments, R.subject), subject],
      [column(model, p.assignments, R.archetype), role.roleId],
    ]
    await tx.query(
      `INSERT INTO ${assignments} (${insert.map(([name]) => q(name)).join(", ")}) VALUES (${insert.map((_, i) => `$${i + 1}`).join(", ")})`,
      insert.map(([, value]) => value)
    )
  }
  const assignment = written[0]!
  // Дія `member` не відновлює носія: її ролі не мусять мати `fullAccess`, а
  // дієвість учасника доводить читання від його імені
  if (request.action === "member")
    return { assignment, assignments: written, member: member! }
  // Дієвість (`actor` — завжди користувач): інакше записане не відновило б
  // доступу, а відкат лишає базу як була
  const effective =
    request.action === "firstGlobalAssignment"
      ? await found(
          tx,
          `SELECT 1 AS effective FROM (${holderRows("all", {}, p.catalog, contracts, model.physical, style)}) h WHERE h.actor = $1 AND h.archetype = $2 LIMIT 1`,
          [p.user, p.roles[0]!.roleId]
        )
      : p.scope === undefined
        ? await found(
            tx,
            `SELECT 1 AS effective FROM (${holders}) h WHERE h.actor = $1 LIMIT 1`,
            [p.user]
          )
        : await found(
            tx,
            `SELECT 1 AS effective FROM (${holders}) h WHERE h.scope = $1 AND h.actor = $2 LIMIT 1`,
            [p.scope.id, p.user]
          )
  if (!effective)
    throw new Refusal(refusal("maintenance.not-effective", { user: p.user }))
  return { assignment, ...(member === undefined ? {} : { member }) }
}

/**
 * Посилання нового рядка членства: та сама згенерована функція
 * перевірки, що кличе ядро кореня, окремим оператором. Від власника з
 * `row_security = off` вона судить «ціль існує й у тому самому скоупі», а не
 * видимість; повертає колонку першого порушення.
 */
async function checkMember(
  tx: ApplyTransaction,
  table: QualifiedName,
  object: RuntimeObject,
  scope: NonNullable<Prepared["scope"]>
): Promise<void> {
  const [row] = await tx.query<{ violation: string | null }>(
    `SELECT ${qualified(memberCheckFunctionName(table))}($1::jsonb, $2::uuid) AS violation`,
    [JSON.stringify(scope.member?.columns ?? {}), scope.id]
  )
  const violation = row?.violation ?? null
  if (violation === null) return
  // Не колонка реквізиту (форма аргументу) — шлях самого `member`.
  const path =
    object.attributes.find(
      (a) => a.column === violation || a.pair?.typeColumn === violation
    )?.name ?? "member"
  throw new Refusal(refusal("maintenance.invalid-member", { path }))
}

/** Відмова бази, яку інструмент називає сам. */
function databaseRefusal(
  error: ApplyDbError,
  p: Prepared
): EngineDiagnostic | undefined {
  if (error.sqlstate === "42501") {
    const allowed = ALLOWED_DETAILS.get(error.message)
    const reason =
      error.detail !== undefined && allowed?.includes(error.detail) === true
        ? error.detail
        : "denied"
    return refusal("maintenance.refused", { reason })
  }
  const membership = p.scope?.membership
  if (
    error.sqlstate === "23502" &&
    membership !== undefined &&
    error.table === membership.table.name &&
    error.column !== undefined
  ) {
    const attribute =
      membership.object?.attributes.find((a) => a.column === error.column)
        ?.name ?? error.column
    return refusal("maintenance.member-required", { attribute })
  }
  return undefined
}

/**
 * Runs one rights-maintenance action on the target in a single write
 * transaction under the apply advisory lock
 * (`docs/architecture/rights-administration.md` «Інструмент
 * `rights-maintenance`»). Every refusal is decided before the first write or
 * rolls the transaction back; only a connection lost after the transaction body
 * finished reports `maintenance.outcome-unknown`. Other database errors
 * propagate.
 */
export async function runRightsMaintenance(
  dbs: ApplyDatabase,
  target: DbConnection,
  model: CompiledModel,
  request: RightsMaintenanceRequest
): Promise<
  | { ok: true; done: RightsMaintenanceDone }
  | { ok: false; diagnostic: EngineDiagnostic }
> {
  const prepared = prepare(model, request)
  if (!("catalog" in prepared)) return { ok: false, diagnostic: prepared }
  // Тіло завершилось — порт уже надсилає `COMMIT`: обрив після цього не
  // каже, чи запис закомічено
  let finished = false
  try {
    const done = await dbs.transaction(target, "commit", async (tx) => {
      const result = await maintain(tx, model, request, prepared)
      finished = true
      return result
    })
    return { ok: true, done }
  } catch (error) {
    if (error instanceof Refusal)
      return { ok: false, diagnostic: error.diagnostic }
    if (error instanceof ApplyConnectionLost && finished)
      return {
        ok: false,
        diagnostic: refusal("maintenance.outcome-unknown"),
      }
    if (error instanceof ApplyDbError) {
      const diagnostic = databaseRefusal(error, prepared)
      if (diagnostic !== undefined) return { ok: false, diagnostic }
    }
    throw error
  }
}
