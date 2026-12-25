import {
  COMMAND_CORE_ERRORS,
  PLATFORM_SCHEMA,
  quoteIdent,
  type AttributeCase,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import {
  qualified,
  type QualifiedName,
  type TableRightsContract,
  type UsersContract,
} from "../contracts"
import { rightsCheck } from "../catalog-command/rights-check"
import { CURRENT_USER } from "../membership-functions"
import { dollarTag } from "../movement-functions"
import { sqlLiteral } from "../stages/model"
import { SNAPSHOT_TABLES } from "./actor-snapshot"
import { COMMAND_FUNCTIONS } from "./command-units"
import {
  globalAdministerRights,
  scopeAdministerRights,
  uuidLiteral,
} from "./functions"
import {
  refusal,
  rightsSnapshotLines,
  type RightsFactContracts,
} from "./guard-units"
import { ACT_CLAIM_SQL } from "./invitation-put-units"
import {
  PRINCIPAL_PENDING_KIND,
  PRINCIPAL_PROVISION_FUNCTION,
} from "./principal-names"
import { SERVICE_USERS_TABLE, serviceKindsSql } from "./service-users"
import { LOCALS, local } from "../plpgsql-text"

const q = quoteIdent

/**
 * Черга перевірок прав на `COMMIT`
 * (`docs/architecture/rights-administration.md` «Запобіжники на COMMIT»).
 */
const PENDING_TABLE = {
  schema: PLATFORM_SCHEMA,
  name: "rights_tx_pending",
} as const satisfies QualifiedName

/**
 * Вид скоупу з провізією рівня скоупу: довідник членства (об'єкт контексту),
 * «Призначення ролей» рівня (гейт `administerRights`) і право `update` рядка
 * учасника — права, дія й основна таблиця контракту команди, тією самою
 * формою, що в ядра (`rightsCheck`).
 */
export interface PrincipalProvisionKind {
  kindId: string
  /** Мітка довідника членства — об'єкт контексту провізії. */
  kindLabel: string
  /** Мітка «Призначень ролей» рівня виду — об'єкт гейта `administerRights`. */
  assignmentsLabel: string
  membership: {
    table: QualifiedName
    key: string
    scope: string
    user: string
    version: string
    deletion?: string
  }
  member: {
    rights: TableRightsContract
    main: ObjectTable
    updateAction: string
  }
}

/** Глобальний рівень: мітки «Користувачів» і глобальних «Призначень ролей». */
export interface PrincipalProvisionGlobal {
  usersLabel: string
  assignmentsLabel: string
}

/**
 * `simetra.principal_provision(p_member, p_user, p_kind, p_description)`
 * (спека М9 §5.2) — єдиний писар службового користувача й факту його рівня.
 * `SECURITY DEFINER`, бо факт рівня закритий для ролей застосунку й ролі
 * команд (правило членства пропускає заповнення лише з ним), а вставку в
 * «Користувачі» робить актор, що не має права її читати. Суд INVOKER-ядра
 * функція повторює сама — захист у глибину від сирого SQL під
 * `simetra_command`: claim `act`, дія й корінь контексту, учасник існує, право
 * `update` актора на рядку (`rightsCheck` — та сама форма предиката, що в
 * ядра) і `administerRights` рівня функціями фактів — розбіжність
 * `rights-context`; учасник заповнений чи позначений — `principal.not-pending`,
 * як у ядра. Замок рядка учасника `FOR NO KEY UPDATE` і вирішальний суд після
 * нього — у функції (відхилення від спеки, §5.2 ядро рівня скоупу, крок 2):
 * під контекстом провізії політика `UPDATE` кореня судить дію контексту, якої
 * не дає жоден грант, тож ядро рядка під RLS не замкне. Скоуп — з рядка учасника, не з аргументу. Порядок — спеки:
 * знімок прав початку (тим самим тілом, що тригер знімка), ключ черги
 * `principal-provision` (лише рівень скоупу, Р-ПМ1-5), рядок «Користувачів»,
 * факт рівня, і лише тоді заповнення учасника — правило членства вимагає
 * факт. Рядка `simetra.identities` функція не пише (І14). Повертає версію
 * рядка учасника під СВОЇМ замком, до заповнення: ядро читає рядок без замка,
 * тож його версія могла б бути старшою за чужу зміну, яку провізія вже
 * застала. Глобальний рівень рядка учасника не має — `NULL`.
 */
export function principalProvisionFunction(
  kinds: readonly PrincipalProvisionKind[],
  global: PrincipalProvisionGlobal | undefined,
  users: UsersContract,
  contracts: RightsFactContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const E = COMMAND_CORE_ERRORS
  const context = refusal(E.forbidden.rightsContext)
  const notPending = `RAISE EXCEPTION USING ERRCODE = '${E.principalNotPending.errcode}', MESSAGE = '${E.principalNotPending.message}';`
  const ifRefuse = (condition: string, then = context) => [
    `IF ${condition} THEN`,
    `  ${then}`,
    "END IF;",
  ]
  const indent = (lines: readonly string[]) => lines.map((l) => `  ${l}`)
  const snapshot = rightsSnapshotLines(contracts, physical, style)
  const u = (column: string) => `u.${q(column)}`
  const exists = `PERFORM 1 FROM ${qualified(users.table)} u WHERE ${u(users.keyColumn)} = $2;`
  const conflict = `RAISE EXCEPTION USING ERRCODE = '${E.conflict.errcode}', MESSAGE = '${E.conflict.message}', DETAIL = '${E.conflict.exists}';`
  // Наявний `id` — `exists`, як у гілці створення ядра. Окремої перевірки до
  // вставки немає: `23505` ловить і наявний рядок, і паралельну вставку того
  // самого `id` (новий оператор у `READ COMMITTED` бачить її коміт), а
  // порушення іншого ключа виходить далі.
  const insertUser = [
    "BEGIN",
    `  INSERT INTO ${qualified(users.table)} (${[users.keyColumn, users.descriptionColumn, users.kindColumn].map(q).join(", ")}) VALUES ($2, $4, $3);`,
    "EXCEPTION WHEN unique_violation THEN",
    `  ${exists}`,
    `  IF FOUND THEN ${conflict} END IF;`,
    "  RAISE;",
    "END;",
  ]
  const fact = (level: string) =>
    `INSERT INTO ${qualified(SERVICE_USERS_TABLE)} (user_id, kind${level === "" ? "" : ", scope_kind_id, scope, member"}) VALUES ($2, $3${level});`
  const branches = kinds.flatMap((kind) => {
    const m = kind.membership
    const id = uuidLiteral(kind.kindId)
    const filled = [
      `v_old.${q(m.user)} IS NOT NULL`,
      ...(m.deletion === undefined ? [] : [`v_old.${q(m.deletion)}`]),
    ].join(" OR ")
    return [
      `IF v_object = ${sqlLiteral(kind.kindLabel)} THEN`,
      ...indent([
        // Вирішальний суд — після замка (як прийняття запрошення, ADR-0149):
        // ядро лише відсіює, а зміна, закомічена між ядром і замком, видна
        // кожному наступному оператору (`READ COMMITTED`). Функції фактів до
        // знімка транзакції читають живий стан; знімок пишеться нижче.
        `SELECT * INTO v_old FROM ${qualified(m.table)} m WHERE m.${q(m.key)} = $1 FOR NO KEY UPDATE;`,
        ...ifRefuse("NOT FOUND"),
        ...ifRefuse(
          `(${rightsCheck(kind.member.rights, kind.member.updateAction, kind.member.main, "v_old", "update")}) IS NOT TRUE`
        ),
        ...ifRefuse(
          `NOT ${scopeAdministerRights(kind.assignmentsLabel, kind.kindId, `v_old.${q(m.scope)}`)}`
        ),
        // Після прав: стан рядка відкривається лише тому, хто має на ньому
        // право. Паралельне заповнення між ядром і замком — той самий код,
        // що дало б ядро.
        ...ifRefuse(filled, notPending),
        ...snapshot,
        // Режиму обслуговування для провізії немає: ⊆ судиться завжди.
        `INSERT INTO ${qualified(PENDING_TABLE)} (xid, kind, key, scope_kind_id, scope, maintenance)`,
        `VALUES (txid_current(), ${sqlLiteral(PRINCIPAL_PENDING_KIND)}, $1, ${id}, v_old.${q(m.scope)}, false)`,
        "ON CONFLICT (xid, kind, scope_kind_id, key) DO NOTHING;",
        ...insertUser,
        fact(`, ${id}, v_old.${q(m.scope)}, $1`),
        `UPDATE ${qualified(m.table)} m SET ${q(m.user)} = $2 WHERE m.${q(m.key)} = $1;`,
        `RETURN v_old.${q(m.version)};`,
      ]),
      "END IF;",
    ]
  })
  const globalBranch =
    global === undefined
      ? []
      : [
          ...ifRefuse(
            `v_object IS DISTINCT FROM ${sqlLiteral(global.usersLabel)} OR v_root IS DISTINCT FROM $2`
          ),
          ...ifRefuse(`NOT ${globalAdministerRights(global.assignmentsLabel)}`),
          ...snapshot,
          ...insertUser,
          fact(""),
          "RETURN NULL;",
        ]
  const lines = [
    ...ifRefuse(ACT_CLAIM_SQL),
    `SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM ${qualified(COMMAND_FUNCTIONS.current)}() c;`,
    `v_actor := ${CURRENT_USER};`,
    ...ifRefuse(
      `${local("v_actor")} IS NULL OR v_action IS DISTINCT FROM 'provisionPrincipal' OR $2 IS NULL OR $3 IS NULL OR $3 NOT IN (${serviceKindsSql()})`
    ),
    // Знімок іншого актора в транзакції — та сама відмова, що в тригера знімка.
    ...ifRefuse(
      `EXISTS (SELECT 1 FROM ${qualified(SNAPSHOT_TABLES.header)} h WHERE h.xid = txid_current() AND h.actor IS DISTINCT FROM ${local("v_actor")})`
    ),
    "IF $1 IS NULL THEN",
    ...indent([...globalBranch, context]),
    "END IF;",
    ...ifRefuse("v_root IS DISTINCT FROM $1"),
    ...branches,
    context,
  ]
  const body = [
    `<<${LOCALS}>>`,
    "DECLARE",
    "  v_action text;",
    "  v_object text;",
    "  v_root uuid;",
    "  v_actor uuid;",
    "  v_old record;",
    "BEGIN",
    ...indent(lines),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(PRINCIPAL_PROVISION_FUNCTION)}(p_member uuid, p_user uuid, p_kind text, p_description text)\n` +
    `RETURNS bigint\n` +
    `LANGUAGE plpgsql VOLATILE SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}
