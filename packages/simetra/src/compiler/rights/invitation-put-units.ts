import {
  COMMAND_CORE_ERRORS,
  PLATFORM_SCHEMA,
  RIGHTS_COLUMNS,
  SESSION_CLAIMS_SETTING,
  deletionMarkColumn,
  keyColumn,
  quoteIdent,
  tabularParentColumn,
  versionColumn,
  type AttributeCase,
  type PhysicalSnapshot,
  type PhysicalTable,
  type StandardColumnDef,
} from "simetra/model"
import {
  qualified,
  type QualifiedName,
  type RightsCatalogContract,
} from "../contracts"
import { CURRENT_USER } from "../membership-functions"
import { dollarTag } from "../movement-functions"
import { sqlLiteral } from "../stages/model"
import { standardColumn } from "../standard-column"
import { SNAPSHOT_TABLES } from "./actor-snapshot"
import { INVITATION_JOURNAL_TABLE, INVITATIONS_TABLE } from "./admin-tables"
import { COMMAND_FUNCTIONS } from "./command-units"
import { scopeAdministerRights, uuidLiteral } from "./functions"
import {
  refusal,
  rightsSnapshotLines,
  type RightsFactContracts,
} from "./guard-units"

const q = quoteIdent

/** Функція запису запрошення (спека запрошень §4, крок 3) — одна на проєкт. */
export const INVITATION_PUT_FUNCTION = {
  schema: PLATFORM_SCHEMA,
  name: "invitation_put",
} as const satisfies QualifiedName

/** Черга перевірок прав на `COMMIT` (спека прав §7). */
const PENDING_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "rights_tx_pending",
} as const satisfies QualifiedName

/**
 * Сесія з claim `act` — агент від імені користувача (спека запрошень §4,
 * §5): одна умова для видачі й прийняття.
 */
export const ACT_CLAIM_SQL = `coalesce(nullif(current_setting(${sqlLiteral(SESSION_CLAIMS_SETTING)}, true), '')::jsonb ? 'act', false)`

/** Вид ключа черги перевірок прав видачі (спека запрошень §4, крок 4). */
const INVITATION_PENDING_KIND = "invitation"

/** Вид скоупу з запрошеннями: довідник членства, призначення й строк. */
export interface InvitationPutKind {
  kindId: string
  /** Мітка довідника членства — об'єкт контексту видачі. */
  kindLabel: string
  /** Мітка «Призначень ролей» рівня виду — об'єкт гейта `administerRights`. */
  assignmentsLabel: string
  membership: {
    table: QualifiedName
    key: string
    scope: string
    user: string
    deletion?: string
  }
  catalog: RightsCatalogContract
  expiresInHours: number
}

function tableOf(
  physical: PhysicalSnapshot,
  name: QualifiedName
): PhysicalTable {
  const found = physical.tables.find(
    (t) => t.schema === name.schema && t.name === name.name
  )
  if (found === undefined)
    throw new Error(`internal: missing invitation table ${qualified(name)}`)
  return found
}

function scopeOf(table: PhysicalTable): string {
  const found = table.columns.find((c) => c.origin.scopeKindId !== undefined)
  if (found === undefined)
    throw new Error(`internal: ${table.name} has no scope column`)
  return found.name
}

/**
 * Живі призначення учасника `member` у скоупі `scope` (псевдонім `a`): одна
 * умова для набору видачі й замків кроку 5 прийняття — замок мусить тримати
 * рівно ті рядки, які читає звірка.
 */
function liveAssignments(
  assignments: PhysicalTable,
  style: AttributeCase,
  member: string,
  scope: string
): string {
  const a = (def: StandardColumnDef) =>
    `a.${q(standardColumn(assignments, def, style).name)}`
  return `${a(RIGHTS_COLUMNS.subject)} = ${member} AND a.${q(scopeOf(assignments))} = ${scope} AND NOT ${a(deletionMarkColumn())}`
}

/**
 * Набір видачі (спека запрошень §4, крок 3): відсортований за id перелік
 * живих призначень учасника `member` у скоупі `scope` — `{ id, version,
 * customRole?: { id, version, deltas } }`. `deltas` — `sha256` канонічної
 * форми рядків дельти ролі (`jsonb` рядків, відсортованих за ключем): версія
 * ролі росте лише від зміни командою, а відбиток ловить і зміну дельти поза
 * командою (режим обслуговування). Одне джерело для видачі й прийняття
 * (крок 5 §5): дві реалізації порівнювали б різні форми.
 */
export function issueSetSql(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  member: string,
  scope: string
): string {
  const assignments = tableOf(physical, catalog.assignments.table)
  const roles = tableOf(physical, catalog.roles.table)
  const delta = tableOf(physical, catalog.roles.delta)
  const col = (table: PhysicalTable, def: StandardColumnDef) =>
    q(standardColumn(table, def, style).name)
  const a = (def: StandardColumnDef) => `a.${col(assignments, def)}`
  const c = (def: StandardColumnDef) => `c.${col(roles, def)}`
  const d = (def: StandardColumnDef) => `d.${col(delta, def)}`
  const R = RIGHTS_COLUMNS
  const KEY = keyColumn(false)
  const VERSION = versionColumn()
  const assignmentScope = `a.${q(scopeOf(assignments))}`
  const deltas = [
    `SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(d) ORDER BY ${d(KEY)}), '[]'::jsonb)::text, 'UTF8')), 'hex')`,
    `FROM ${qualified(catalog.roles.delta)} d`,
    `WHERE ${d(tabularParentColumn())} = ${a(R.customRole)} AND d.${q(scopeOf(delta))} = ${assignmentScope}`,
  ].join(" ")
  return [
    `SELECT coalesce(jsonb_agg(jsonb_build_object('id', ${a(KEY)}, 'version', ${a(VERSION)}) || CASE WHEN ${a(R.customRole)} IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('customRole', jsonb_build_object('id', ${c(KEY)}, 'version', ${c(VERSION)}, 'deltas', (${deltas}))) END ORDER BY ${a(KEY)}), '[]'::jsonb)`,
    `FROM ${qualified(catalog.assignments.table)} a`,
    `LEFT JOIN ${qualified(catalog.roles.table)} c ON ${c(KEY)} = ${a(R.customRole)} AND c.${q(scopeOf(roles))} = ${assignmentScope}`,
    `WHERE ${liveAssignments(assignments, style, member, scope)}`,
  ].join("\n")
}

/**
 * Замки кроку 5 прийняття (спека запрошень §5): живі призначення учасника
 * `member` у скоупі `scope` і рядки їхніх кастомних ролей `FOR SHARE` — та
 * сама множина, що в `issueSetSql`. Зміна призначення чи ролі командою (вона
 * бере рядок ролі `FOR NO KEY UPDATE`) чекає на COMMIT прийняття, тож набір,
 * звірений після замків, не зміниться до перевірки ⊆. Окремими операторами
 * до звірки: у `READ COMMITTED` новий оператор бачить рядок, на який чекав.
 */
export function issueSetLocks(
  catalog: RightsCatalogContract,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  member: string,
  scope: string
): string[] {
  const assignments = tableOf(physical, catalog.assignments.table)
  const roles = tableOf(physical, catalog.roles.table)
  const col = (table: PhysicalTable, def: StandardColumnDef) =>
    q(standardColumn(table, def, style).name)
  const a = (def: StandardColumnDef) => `a.${col(assignments, def)}`
  const R = RIGHTS_COLUMNS
  const live = liveAssignments(assignments, style, member, scope)
  return [
    `PERFORM 1 FROM ${qualified(catalog.assignments.table)} a WHERE ${live} FOR SHARE;`,
    `PERFORM 1 FROM ${qualified(catalog.roles.table)} c WHERE c.${q(scopeOf(roles))} = ${scope} AND c.${col(roles, keyColumn(false))} IN (SELECT ${a(R.customRole)} FROM ${qualified(catalog.assignments.table)} a WHERE ${live}) FOR SHARE;`,
  ]
}

/**
 * `simetra.invitation_put(p_member, p_hash)` (спека запрошень §4, кроки 2–4):
 * єдиний писар записів запрошень на шляху видачі. `SECURITY DEFINER`, бо
 * таблиці запрошень закриті для ролей застосунку; гілка на кожен вид — за
 * міткою об'єкта контексту, без динамічного SQL. Право видачі вже судило
 * INVOKER-ядро; тут — захист у глибину для прямого виклику сирим SQL під
 * `simetra_command`: claim `act` (секрет ліг би в контекст агента), чужий
 * контекст, учасник не того скоупу чи не той, що очікує, актор без
 * `administerRights` у скоупі учасника (та сама рука гейта, що в ядра) —
 * відмова. Без власного гейта учасник без призначень (набір порожній, ⊆
 * судити нічого) отримав би запрошення від будь-кого з контекстом `update`
 * (критерій рев'ю Р14, як функція гранту творцю). Скоуп береться з рядка
 * учасника, а не з аргументу. Запис чужого виду з тим самим
 * id учасника не замінюється: id задає клієнт. Знімок факту `rights` — тим
 * самим тілом, що тригер знімка: видача джерел фактів не змінює, а без знімка
 * права початку транзакції, проти яких ключ `invitation` судить ⊆, були б
 * порожні. Повертає строк дії запису.
 */
export function invitationPutFunction(
  kinds: readonly InvitationPutKind[],
  contracts: RightsFactContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const E = COMMAND_CORE_ERRORS.forbidden
  const context = refusal(E.rightsContext)
  const ifRefuse = (condition: string, then = context) => [
    `IF ${condition} THEN`,
    `  ${then}`,
    "END IF;",
  ]
  const branches = kinds.flatMap((kind) => {
    const m = kind.membership
    const id = uuidLiteral(kind.kindId)
    const pending = [
      `m.${q(m.key)} = p_member`,
      `m.${q(m.user)} IS NULL`,
      ...(m.deletion === undefined ? [] : [`NOT m.${q(m.deletion)}`]),
    ].join(" AND ")
    return [
      `IF v_object = ${sqlLiteral(kind.kindLabel)} THEN`,
      ...[
        `SELECT m.${q(m.scope)} INTO v_scope FROM ${qualified(m.table)} m WHERE ${pending};`,
        ...ifRefuse("NOT FOUND"),
        ...ifRefuse(
          `NOT ${scopeAdministerRights(kind.assignmentsLabel, kind.kindId, "v_scope")}`
        ),
        ...ifRefuse(
          `EXISTS (SELECT 1 FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.member = p_member AND i.scope_kind_id <> ${id})`
        ),
        ...rightsSnapshotLines(contracts, physical, style),
        `DELETE FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.member = p_member AND i.scope_kind_id = ${id};`,
        "GET DIAGNOSTICS v_count = ROW_COUNT;",
        `v_expires := now() + interval ${sqlLiteral(`${kind.expiresInHours} hours`)};`,
        `INSERT INTO ${qualified(INVITATIONS_TABLE)} (member, scope_kind_id, scope, secret_hash, assignments, issued_by, expires_at)`,
        `VALUES (p_member, ${id}, v_scope, p_hash, (${issueSetSql(kind.catalog, physical, style, "p_member", "v_scope")}), v_actor, v_expires);`,
        `INSERT INTO ${qualified(INVITATION_JOURNAL_TABLE)} (event, scope_kind_id, scope, member, actor)`,
        `VALUES (CASE WHEN v_count = 0 THEN 'issued' ELSE 'reissued' END, ${id}, v_scope, p_member, v_actor);`,
        // Режиму обслуговування для видачі немає: ⊆ судиться завжди.
        `INSERT INTO ${qualified(PENDING_TABLE)} (xid, kind, key, scope_kind_id, scope, maintenance)`,
        `VALUES (txid_current(), ${sqlLiteral(INVITATION_PENDING_KIND)}, p_member, ${id}, v_scope, false)`,
        "ON CONFLICT (xid, kind, scope_kind_id, key) DO NOTHING;",
        "RETURN v_expires;",
      ].map((line) => `  ${line}`),
      "END IF;",
    ]
  })
  const lines = [
    ...ifRefuse(ACT_CLAIM_SQL, refusal(E.noRight)),
    `SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM ${qualified(COMMAND_FUNCTIONS.current)}() c;`,
    `v_actor := ${CURRENT_USER};`,
    ...ifRefuse(
      `v_actor IS NULL OR v_action IS DISTINCT FROM 'update' OR v_root IS DISTINCT FROM p_member`
    ),
    // Знімок іншого актора в транзакції — та сама відмова, що в тригера знімка.
    ...ifRefuse(
      `EXISTS (SELECT 1 FROM ${qualified(SNAPSHOT_TABLES.header)} h WHERE h.xid = txid_current() AND h.actor IS DISTINCT FROM v_actor)`
    ),
    ...branches,
    context,
  ]
  const body = [
    "DECLARE",
    "  v_action text;",
    "  v_object text;",
    "  v_root uuid;",
    "  v_actor uuid;",
    "  v_scope uuid;",
    "  v_count bigint;",
    "  v_expires timestamp with time zone;",
    "BEGIN",
    ...lines.map((line) => `  ${line}`),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(INVITATION_PUT_FUNCTION)}(p_member uuid, p_hash bytea)\n` +
    `RETURNS timestamp with time zone\n` +
    `LANGUAGE plpgsql VOLATILE SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}
