import {
  COMMAND_CORE_ERRORS,
  COMMAND_SETTING,
  INVITATION_ACCEPT_FUNCTION_NAME,
  PLATFORM_SCHEMA,
  acceptInvitationAction,
  quoteIdent,
  type AttributeCase,
  type PhysicalSnapshot,
} from "simetra/model"
import { qualified, type QualifiedName } from "../contracts"
import { CURRENT_USER } from "../membership-functions"
import { dollarTag } from "../movement-functions"
import { sqlLiteral } from "../stages/model"
import { SNAPSHOT_TABLES, inputColumns } from "./actor-snapshot"
import { INVITATION_JOURNAL_TABLE, INVITATIONS_TABLE } from "./admin-tables"
import { issueInputs, uuidLiteral, type MineInputContracts } from "./functions"
import { refusal } from "./guard-units"
import {
  ACT_CLAIM_SQL,
  issueSetLocks,
  issueSetSql,
  type InvitationPutKind,
} from "./invitation-put-units"

const q = quoteIdent

/** Функція прийняття запрошення (спека запрошень §5) — одна на проєкт. */
export const INVITATION_ACCEPT_FUNCTION = {
  schema: PLATFORM_SCHEMA,
  name: INVITATION_ACCEPT_FUNCTION_NAME,
} as const satisfies QualifiedName

/**
 * Ліміт невдалих спроб прийняття одного користувача за ковзну годину (спека
 * запрошень §6, Р-З1-4): стала платформи, літерал у тілі функції.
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
 * Відмови кроків 1–6 — значення, а не виняток: T3 фіксує транзакцію, і рядок
 * `failed` лишається (ліміт спроб рахує саме їх); `rate-limited` рядка не
 * пише, тож запити понад ліміт журнал не ростять. Виняток — лише
 * `rights-context`: транзакція з чужим чи наявним знімком не може дописати
 * входи знімка, і її треба відкотити.
 */
export function invitationAcceptFunction(
  kinds: readonly InvitationPutKind[],
  contracts: Pick<MineInputContracts, "rights">,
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
    `INSERT INTO ${qualified(INVITATION_JOURNAL_TABLE)} (event, reason, scope_kind_id, scope, member, actor) VALUES (${sqlLiteral(event)}, ${reason === null ? "NULL" : sqlLiteral(reason)}, ${where === null ? "NULL, NULL, NULL" : `${where.kind}, ${where.scope}, ${where.member}`}, v_actor);`
  const answer = (outcome: string, reason: string) =>
    `RETURN jsonb_build_object('outcome', ${sqlLiteral(outcome)}, 'reason', ${sqlLiteral(reason)});`
  const failed = (
    reason: string,
    where: { kind: string; scope: string; member: string } | null
  ) => [journal("failed", reason, where), answer("failed", reason)]
  const record = { kind: "v_kind", scope: "v_scope", member: "v_member" }
  const header = (fact: string) =>
    `NOT EXISTS (SELECT 1 FROM ${qualified(T.header)} h WHERE h.xid = txid_current() AND h.fact = ${sqlLiteral(fact)} AND h.actor = v_actor)`
  const provenance = `t.xid = txid_current() AND t.provenance = ${sqlLiteral(INVITATION_PROVENANCE)}`
  const branches = kinds.flatMap((kind) => {
    const m = kind.membership
    const id = uuidLiteral(kind.kindId)
    const pending = [
      `m.${q(m.key)} = v_member`,
      `m.${q(m.scope)} = v_scope`,
      `m.${q(m.user)} IS NULL`,
      ...(m.deletion === undefined ? [] : [`NOT m.${q(m.deletion)}`]),
    ].join(" AND ")
    const gone = `DELETE FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.member = v_member AND i.scope_kind_id = ${id};`
    const changed = `(${issueSetSql(kind.catalog, physical, style, "v_member", "v_scope")}) IS DISTINCT FROM v_assignments`
    const inputs = issueInputs(
      contracts,
      kind.catalog,
      physical,
      style,
      "ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e)"
    )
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
        `PERFORM 1 FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.secret_hash = p_hash FOR UPDATE;`,
        "IF NOT FOUND THEN",
        ...failed("unknown", null).map((l) => `  ${l}`),
        "END IF;",
        // (5) Замки, потім звірка з набором видачі тією самою формою.
        ...issueSetLocks(kind.catalog, physical, style, "v_member", "v_scope"),
        `IF ${changed} THEN`,
        `  ${gone}`,
        ...failed("changed", record).map((l) => `  ${l}`),
        "END IF;",
        // (6) Актор уже учасник скоупу: секрет дійсний, запис лишається.
        `IF EXISTS (SELECT 1 FROM ${qualified(m.table)} m WHERE m.${q(m.scope)} = v_scope AND m.${q(m.user)} = v_actor) THEN`,
        ...failed("already-member", record).map((l) => `  ${l}`),
        "END IF;",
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
          `PERFORM set_config(${sqlLiteral(COMMAND_SETTING)}, jsonb_build_object('action', ${sqlLiteral(acceptInvitationAction.name)}, 'object', ${sqlLiteral(kind.kindLabel)}, 'root', v_member)::text, true);`,
          // (8) Заповнення користувача: тригер знімка бере обидва факти до зміни.
          `UPDATE ${qualified(m.table)} m SET ${q(m.user)} = v_actor WHERE m.${q(m.key)} = v_member;`,
          ...ifRefuse(`${header("rights")} OR ${header("scopes")}`),
          `IF ${changed} THEN`,
          `  RAISE EXCEPTION USING ERRCODE = '${CHANGED_STATE}';`,
          "END IF;",
        ].map((line) => `  ${line}`),
        `EXCEPTION WHEN SQLSTATE '${CHANGED_STATE}' THEN`,
        `  ${gone}`,
        ...failed("changed", record).map((l) => `  ${l}`),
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
        `INSERT INTO ${qualified(T.scopes)} (xid, scope_kind_id, scope, member, catalog) VALUES (txid_current(), ${id}, v_scope, v_member, true);`,
        // (10) Одноразовість: запис зникає разом із прийняттям.
        gone,
        journal("accepted", null, record),
        `PERFORM set_config(${sqlLiteral(COMMAND_SETTING)}, v_context, true);`,
        "RETURN jsonb_build_object('outcome', 'accepted', 'scopeKind', v_kind, 'scope', v_scope, 'member', v_member);",
      ].map((line) => `  ${line}`),
      "END IF;",
    ]
  })
  const lines = [
    // (1) Актор: користувач без claim `act`.
    `v_actor := ${CURRENT_USER};`,
    `IF v_actor IS NULL OR ${ACT_CLAIM_SQL} THEN`,
    ...failed("actor", null).map((l) => `  ${l}`),
    "END IF;",
    // Знімок чи кеш прав початку вже є — дописані входи змішалися б із
    // правами іншої частини транзакції.
    ...ifRefuse(
      `EXISTS (SELECT 1 FROM ${qualified(T.header)} h WHERE h.xid = txid_current()) OR EXISTS (SELECT 1 FROM ${qualified(T.start)} s WHERE s.xid = txid_current())`
    ),
    // (2) Спроби одного актора — по черзі; ліміт — до пошуку секрету.
    `PERFORM pg_advisory_xact_lock(${INVITATION_LOCK_SPACE}, hashtext(v_actor::text));`,
    `IF (SELECT count(*) FROM ${qualified(INVITATION_JOURNAL_TABLE)} j WHERE j.actor = v_actor AND j.event = 'failed' AND j.at > now() - interval '1 hour') >= ${INVITATION_FAILED_LIMIT} THEN`,
    `  ${answer("rate-limited", "rate-limited")}`,
    "END IF;",
    // (3) Запис за хешем — без замка: замок запису береться після замка
    // учасника (крок 4), у порядку решти шляхів.
    `SELECT i.member, i.scope_kind_id, i.scope, i.assignments, i.expires_at INTO v_member, v_kind, v_scope, v_assignments, v_expires FROM ${qualified(INVITATIONS_TABLE)} i WHERE i.secret_hash = p_hash;`,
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
    "DECLARE",
    "  v_actor uuid;",
    "  v_member uuid;",
    "  v_kind uuid;",
    "  v_scope uuid;",
    "  v_assignments jsonb;",
    "  v_expires timestamp with time zone;",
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
