import {
  COMMAND_CORE_ERRORS,
  COMMAND_SETTING,
  INVITATION_ACCEPT_FUNCTION_NAME,
  PLATFORM_SCHEMA,
  acceptInvitationAction,
  quoteIdent,
  type AttributeCase,
  type ObjectTable,
  type PhysicalSnapshot,
} from "simetra/model"
import {
  qualified,
  type AccessContract,
  type Contracts,
  type QualifiedName,
  type TableRightsContract,
} from "../contracts"
import { CURRENT_USER } from "../membership-functions"
import { CURRENT_PIN } from "../platform/names"
import { dollarTag } from "../movement-functions"
import { sqlLiteral } from "../stages/model"
import { SNAPSHOT_TABLES, inputColumns } from "./actor-snapshot"
import { INVITATION_JOURNAL_TABLE, INVITATIONS_TABLE } from "./admin-tables"
import { subjectUpdatesRow } from "./explain-units"
import { issueInputs, scopeAdministerRights, uuidLiteral } from "./functions"
import {
  NO_GRANTS,
  assignmentGrantSet,
  catalogStorageKind,
  escalationSql,
  refusal,
  userCoverageRows,
} from "./guard-units"
import {
  ACT_CLAIM_SQL,
  issueSetLocks,
  issueSetSql,
  type InvitationPutKind,
} from "./invitation-put-units"
import { LOCALS, local } from "../plpgsql-text"

const q = quoteIdent

/** Функція прийняття запрошення (спека запрошень §5) — одна на проєкт. */
export const INVITATION_ACCEPT_FUNCTION = {
  schema: PLATFORM_SCHEMA,
  name: INVITATION_ACCEPT_FUNCTION_NAME,
} as const satisfies QualifiedName

/**
 * Ліміт невдалих спроб прийняття одного користувача за ковзну годину (спека
 * запрошень §6): стала платформи, літерал у тілі функції.
 */
export const INVITATION_FAILED_LIMIT = 10

/**
 * Простір ключів advisory-замка спроб прийняття (`SIMI`): поруч із простором
 * ієрархії (`SIMH`) і замка застосування схеми (`SIME`), не перетинаючись
 * із ними, — інакше спроба прийняття чекала б на чуже.
 */
export const INVITATION_LOCK_SPACE = 0x53494d49

/**
 * Внутрішній SQLSTATE повторної звірки після кроку 8: лише ним точка
 * збереження відкочує заповнення учасника; будь-яка інша помилка (зокрема
 * `rights-context`) виходить далі. Клас `SI` Postgres не вживає.
 */
const CHANGED_STATE = "SIACH"

/**
 * Внутрішній SQLSTATE другої точки суду видавця (спека запрошень §5): свій,
 * щоб точка збереження відрізняла відмову видавця (`issuer`) від повторної
 * звірки набору (`changed`).
 */
const ISSUER_STATE = "SIAIS"

/** Причина журналу й відповіді, коли видавець уже не покриває прийняття. */
const ISSUER_REASON = "issuer"

/**
 * Вид скоупу з запрошеннями для прийняття: вид видачі плюс рядок учасника,
 * на якому судиться `update` видавця (третя частина суду, спека запрошень §5), — RLS
 * основної таблиці довідника членства, його права й дія `update` контракту
 * команди (та сама, з якою ядро видачі судить `rightsCheck`).
 */
export interface InvitationAcceptKind extends InvitationPutKind {
  member: {
    access: AccessContract
    rights: TableRightsContract
    main: ObjectTable
    updateAction: string
  }
}

/** Контракти функції прийняття: входи знімка й суд видавця. */
export type InvitationAcceptContracts = Pick<
  Contracts,
  | "rights"
  | "rightsCatalogs"
  | "membership"
  | "membershipSources"
  | "users"
  | "accessDimensions"
>

/** Походження рядка входу знімка, дописаного прийняттям (крок 9). */
export const INVITATION_PROVENANCE = "invitation"

/**
 * `simetra.invitation_accept(p_hash bytea) RETURNS jsonb` (спека запрошень §5,
 * кроки 1–10) — названий виняток із ⊆ за зразком функції гранту творцю
 * (`root-creator-units.ts`). `SECURITY DEFINER`: таблиці запрошень закриті
 * для ролей застосунку, а запрошений ще не має прав у скоупі. `row_security =
 * off`: власник RLS обходить, а якби ні — пошук і звірка мовчки не побачили б
 * рядків; так вони падають гучно (fail-closed). Гілка на кожен вид — за видом
 * запису, без динамічного SQL.
 *
 * Відмови кроків 1–6 і суду видавця — значення, а не виняток: T3 фіксує
 * транзакцію, і рядок `failed` лишається (ліміт спроб рахує саме їх);
 * `rate-limited` рядка не пише, тож запити понад ліміт журнал не ростять.
 * Виняток — лише
 * `rights-context`: транзакція з чужим чи наявним знімком не може дописати
 * входи знімка, і її треба відкотити.
 */
export function invitationAcceptFunction(
  kinds: readonly InvitationAcceptKind[],
  contracts: InvitationAcceptContracts,
  physical: PhysicalSnapshot,
  style: AttributeCase
): string {
  const context = refusal(COMMAND_CORE_ERRORS.forbidden.rightsContext)
  const ifRefuse = (condition: string) => [
    `IF ${condition} THEN`,
    `  ${context}`,
    "END IF;",
  ]
  const T = SNAPSHOT_TABLES
  const journal = (
    event: string,
    reason: string | null,
    where: { kind: string; scope: string; member: string } | null
  ) =>
    `INSERT INTO ${qualified(INVITATION_JOURNAL_TABLE)} (event, reason, scope_kind_id, scope, member, actor) VALUES (${sqlLiteral(event)}, ${reason === null ? "NULL" : sqlLiteral(reason)}, ${where === null ? "NULL, NULL, NULL" : `${where.kind}, ${where.scope}, ${where.member}`}, ${local("v_actor")});`
  const answer = (outcome: string, reason: string) =>
    `RETURN jsonb_build_object('outcome', ${sqlLiteral(outcome)}, 'reason', ${sqlLiteral(reason)});`
  const failed = (
    reason: string,
    where: { kind: string; scope: string; member: string } | null
  ) => [journal("failed", reason, where), answer("failed", reason)]
  const record = {
    kind: "v_kind",
    scope: local("v_scope"),
    member: local("v_member"),
  }
  const header = (fact: string) =>
    `NOT EXISTS (SELECT 1 FROM ${qualified(T.header)} h WHERE h.xid = txid_current() AND h.fact = ${sqlLiteral(fact)} AND h.actor = ${local("v_actor")})`
  const provenance = `t.xid = txid_current() AND t.provenance = ${sqlLiteral(INVITATION_PROVENANCE)}`
  const branches = kinds.flatMap((kind) => {
    const m = kind.membership
    const id = uuidLiteral(kind.kindId)
    const pending = [
      `m.${q(m.key)} = ${local("v_member")}`,
      `m.${q(m.scope)} = ${local("v_scope")}`,
      `m.${q(m.user)} IS NULL`,
      ...(m.deletion === undefined ? [] : [`NOT m.${q(m.deletion)}`]),
    ].join(" AND ")
    const gone = `DELETE FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.member = ${local("v_member")} AND i.scope_kind_id = ${id};`
    const changed = `(${issueSetSql(kind.catalog, physical, style, local("v_member"), local("v_scope"))}) IS DISTINCT FROM ${local("v_assignments")}`
    const ids = `ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(${local("v_assignments")}) e)`
    const inputs = issueInputs(contracts, kind.catalog, physical, style, ids)
    // Суд видавця (спека запрошень §5, «Суд видавця»): суд видачі над `issued_by`
    // запису — `update` на рядку учасника, `administerRights` у скоупі й
    // набір видачі ⊆ живих прав видавця з носіями `fullAccess`. Ті самі
    // генератори, що в ядра видачі й черги COMMIT, лише з суб'єктом-видавцем.
    // `refuse` — що робить кожна частина, що не покриває.
    const issuer = (refuse: string) => [
      `IF NOT ${scopeAdministerRights(kind.assignmentsLabel, kind.kindId, local("v_scope"), { subject: local("v_issuer") })} THEN ${refuse} END IF;`,
      `IF NOT ${subjectUpdatesRow(contracts, kind.member.access, kind.member.rights, kind.member.main, kind.member.updateAction, local("v_issuer"), local("v_member"))} THEN ${refuse} END IF;`,
      escalationSql(
        assignmentGrantSet(
          kind.catalog,
          physical,
          "after",
          style,
          { ids },
          local("v_scope")
        ),
        NO_GRANTS,
        catalogStorageKind(kind.catalog),
        {
          coverage: {
            from: `(${userCoverageRows(contracts, physical, style, local("v_issuer"))}) s`,
          },
          refuse,
        }
      ),
    ]
    const issuerRefused = [gone, ...failed(ISSUER_REASON, record)].join(" ")
    return [
      `IF v_kind = ${id} THEN`,
      ...[
        // (4) Учасник, що очікує, у скоупі запису.
        `PERFORM 1 FROM ${qualified(m.table)} m WHERE ${pending} FOR UPDATE;`,
        "IF NOT FOUND THEN",
        `  ${gone}`,
        ...failed("member-gone", record).map((l) => `  ${l}`),
        "END IF;",
        // Запис — лише після учасника: перевидача й видалення учасника беруть
        // учасника, потім запис (ядро, тригер існування); зворотний порядок
        // тут дав би взаємне блокування. Перевидача, що чекала на учасника,
        // запис уже замінила — старий секрет тепер невідомий.
        `PERFORM 1 FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.secret_hash = $1 FOR UPDATE;`,
        "IF NOT FOUND THEN",
        ...failed("unknown", null).map((l) => `  ${l}`),
        "END IF;",
        // (5) Замки, потім звірка з набором видачі тією самою формою.
        ...issueSetLocks(
          kind.catalog,
          physical,
          style,
          local("v_member"),
          local("v_scope")
        ),
        `IF ${changed} THEN`,
        `  ${gone}`,
        ...failed("changed", record).map((l) => `  ${l}`),
        "END IF;",
        // (6) Актор уже учасник скоупу: секрет дійсний, запис лишається.
        `IF EXISTS (SELECT 1 FROM ${qualified(m.table)} m WHERE m.${q(m.scope)} = ${local("v_scope")} AND m.${q(m.user)} = ${local("v_actor")}) THEN`,
        ...failed("already-member", record).map((l) => `  ${l}`),
        "END IF;",
        // Перша точка суду видавця — до заповнення: видалений видавець, що
        // приймає власне запрошення, інакше покрив би набір власним
        // прийняттям (спека запрошень §5, перша точка). Відмова — як `changed`: запис видаляється.
        ...issuer(issuerRefused),
        `v_context := current_setting(${sqlLiteral(COMMAND_SETTING)}, true);`,
        // Кроки 7–8 і повторна звірка — у точці збереження. Замки кроку 5 не
        // тримають дельт ролі (FK ТЧ бере `FOR KEY SHARE`), а транзакція, що
        // вже змінює права скоупу, тримає рядок версії прав: `UPDATE` кроку 8
        // чекає на її COMMIT, і крок 9 прочитав би нову дельту, якої видавець
        // не судив. Та сама звірка після очікування бачить зміну — заповнення
        // відкочується, відповідь та сама, що на кроці 5.
        "BEGIN",
        ...[
          // (7) Контекст платформної дії саме цього учасника.
          `PERFORM set_config(${sqlLiteral(COMMAND_SETTING)}, jsonb_build_object('action', ${sqlLiteral(acceptInvitationAction.name)}, 'object', ${sqlLiteral(kind.kindLabel)}, 'root', ${local("v_member")})::text, true);`,
          // (8) Заповнення користувача: тригер знімка бере обидва факти до зміни.
          `UPDATE ${qualified(m.table)} m SET ${q(m.user)} = ${local("v_actor")} WHERE m.${q(m.key)} = ${local("v_member")};`,
          ...ifRefuse(`${header("rights")} OR ${header("scopes")}`),
          `IF ${changed} THEN`,
          `  RAISE EXCEPTION USING ERRCODE = '${CHANGED_STATE}';`,
          "END IF;",
          // Друга точка суду видавця (спека запрошень §5): `UPDATE` вище чекав на рядок
          // версії прав скоупу, тож відкрите пониження видавця в скоупі вже
          // зафіксоване й видне новому оператору. Зміну прав видавця
          // глобального рівня рядок скоупу не серіалізує — відоме обмеження
          // (спека запрошень §10). Видавець = актор: після заповнення суд
          // тривіальний, а перша точка вже вирішила.
          `IF ${local("v_issuer")} IS DISTINCT FROM ${local("v_actor")} THEN`,
          ...issuer(`RAISE EXCEPTION USING ERRCODE = '${ISSUER_STATE}';`).map(
            (line) => `  ${line}`
          ),
          "END IF;",
        ].map((line) => `  ${line}`),
        `EXCEPTION WHEN SQLSTATE '${CHANGED_STATE}' THEN`,
        `  ${gone}`,
        ...failed("changed", record).map((l) => `  ${l}`),
        `WHEN SQLSTATE '${ISSUER_STATE}' THEN`,
        `  ${gone}`,
        ...failed(ISSUER_REASON, record).map((l) => `  ${l}`),
        "END;",
        // (9) Входи знімка — рівно набір видачі за id із запису.
        `INSERT INTO ${qualified(T.typed)} (xid, ${inputColumns("typed")}, provenance, assignment)`,
        `SELECT txid_current(), ${inputColumns("typed", "t")}, ${sqlLiteral(INVITATION_PROVENANCE)}, t.assignment FROM (${inputs.typed}) t;`,
        `INSERT INTO ${qualified(T.containers)} (xid, ${inputColumns("containers")})`,
        `SELECT txid_current(), ${inputColumns("containers", "k")} FROM (${inputs.containers}) k`,
        `WHERE EXISTS (SELECT 1 FROM ${qualified(T.typed)} t WHERE ${provenance} AND t.level = 'container' AND t.level_id = k.level_id AND t.container = k.container);`,
        `INSERT INTO ${qualified(T.deltas)} (xid, ${inputColumns("deltas")})`,
        `SELECT txid_current(), ${inputColumns("deltas", "d")} FROM (${inputs.deltas}) d`,
        `WHERE EXISTS (SELECT 1 FROM ${qualified(T.typed)} t WHERE ${provenance} AND t.storage = d.storage AND t.storage_id IS NOT DISTINCT FROM d.storage_id AND t.custom_role = d.custom_role);`,
        `INSERT INTO ${qualified(T.holders)} (xid, level, level_id, scope)`,
        `SELECT txid_current(), h.level, h.level_id, h.scope FROM (${inputs.holders}) h;`,
        `INSERT INTO ${qualified(T.scopes)} (xid, scope_kind_id, scope, member, catalog) VALUES (txid_current(), ${id}, ${local("v_scope")}, ${local("v_member")}, true);`,
        // (10) Одноразовість: запис зникає разом із прийняттям.
        gone,
        journal("accepted", null, record),
        `PERFORM set_config(${sqlLiteral(COMMAND_SETTING)}, v_context, true);`,
        `RETURN jsonb_build_object('outcome', 'accepted', 'scopeKind', v_kind, 'scope', ${local("v_scope")}, 'member', ${local("v_member")});`,
      ].map((line) => `  ${line}`),
      "END IF;",
    ]
  })
  const lines = [
    // (1) Актор: користувач без claim `act` і без закріплення (Р-F1-6):
    // прийняття пише скоуп у знімок напряму, повз закріплені тіла множин, а
    // скоуп запрошення закріпленням не звужений. Хибне значення claim —
    // помилка читача.
    `v_actor := ${CURRENT_USER};`,
    `IF ${local("v_actor")} IS NULL OR ${ACT_CLAIM_SQL} OR ${CURRENT_PIN} IS NOT NULL THEN`,
    ...failed("actor", null).map((l) => `  ${l}`),
    "END IF;",
    // Знімок чи кеш прав початку вже є — дописані входи змішалися б із
    // правами іншої частини транзакції.
    ...ifRefuse(
      `EXISTS (SELECT 1 FROM ${qualified(T.header)} h WHERE h.xid = txid_current()) OR EXISTS (SELECT 1 FROM ${qualified(T.start)} s WHERE s.xid = txid_current())`
    ),
    // (2) Спроби одного актора — по черзі; ліміт — до пошуку секрету.
    `PERFORM pg_advisory_xact_lock(${INVITATION_LOCK_SPACE}, hashtext(${local("v_actor")}::text));`,
    `IF (SELECT count(*) FROM ${qualified(INVITATION_JOURNAL_TABLE)} j WHERE j.actor = ${local("v_actor")} AND j.event = 'failed' AND j.at > now() - interval '1 hour') >= ${INVITATION_FAILED_LIMIT} THEN`,
    `  ${answer("rate-limited", "rate-limited")}`,
    "END IF;",
    // (3) Запис за хешем — без замка: замок запису береться після замка
    // учасника (крок 4), у порядку решти шляхів.
    `SELECT i.member, i.scope_kind_id, i.scope, i.assignments, i.expires_at, i.issued_by INTO v_member, v_kind, v_scope, v_assignments, v_expires, v_issuer FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.secret_hash = $1;`,
    "IF NOT FOUND THEN",
    ...failed("unknown", null).map((l) => `  ${l}`),
    "END IF;",
    "IF v_expires <= now() THEN",
    ...failed("expired", record).map((l) => `  ${l}`),
    "END IF;",
    ...branches,
    // Запис виду без запрошень — дефект, не відповідь.
    context,
  ]
  const body = [
    `<<${LOCALS}>>`,
    "DECLARE",
    "  v_actor uuid;",
    "  v_member uuid;",
    "  v_kind uuid;",
    "  v_scope uuid;",
    "  v_assignments jsonb;",
    "  v_expires timestamp with time zone;",
    "  v_issuer uuid;",
    "  v_context text;",
    "BEGIN",
    ...lines.map((line) => `  ${line}`),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(INVITATION_ACCEPT_FUNCTION)}(p_hash bytea)\n` +
    `RETURNS jsonb\n` +
    `LANGUAGE plpgsql VOLATILE SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `SET row_security = off\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}
