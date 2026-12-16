import {
  COMMAND_CORE_ERRORS,
  PRINCIPAL_KEY_ISOLATION_ERROR,
  ZERO_UUID,
  type AttributeCase,
  type PhysicalSnapshot,
  type PRINCIPAL_KEY_KINDS,
  type Project,
} from "simetra/model"
import {
  qualified,
  type RightsCatalogContract,
  type UsersContract,
} from "../contracts"
import { CURRENT_USER } from "../membership-functions"
import { dollarTag } from "../movement-functions"
import { sqlLiteral } from "../stages/model"
import { SNAPSHOT_TABLES } from "./actor-snapshot"
import {
  globalAdministerRights,
  scopeAdministerRights,
  uuidLiteral,
} from "./functions"
import {
  catalogStorageKind,
  refusal,
  rightsSnapshotLines,
  userHolders,
  type RightsFactContracts,
} from "./guard-units"
import { holderPolicyAdmits } from "./holders"
import { ACT_CLAIM_SQL, SESSION_KEY_HASH_SQL } from "./invitation-put-units"
import {
  PRINCIPAL_ENROLL_FUNCTION,
  PRINCIPAL_KEY_PUT_FUNCTION,
  PRINCIPAL_KEY_REVOKE_FUNCTION,
  PRINCIPAL_KEYS_OF_FUNCTION,
  PRINCIPAL_SESSION_FUNCTION,
} from "./principal-names"
import {
  PRINCIPAL_KEYS_TABLE,
  GLOBAL_SERVICE_LEVEL,
  SERVICE_USERS_TABLE,
  isLiveMachineUserSql,
  liveKeyConditions,
  machineKeyUserLines,
  serviceLevelFilter,
} from "./service-users"

const E = COMMAND_CORE_ERRORS

/** Рівень прав, на якому живе принципал: довідник рівня й мітка його «Призначень ролей». */
export interface PrincipalKeyLevel {
  catalog: RightsCatalogContract
  /** Мітка «Призначень ролей» рівня — об'єкт гейта `administerRights`. */
  assignmentsLabel: string
}

/** Строки ключів — налаштування `principals` проєкту (спека ключів §5.3). */
export type PrincipalKeyExpiry = NonNullable<Project["principals"]>

export interface PrincipalKeyInput {
  levels: readonly PrincipalKeyLevel[]
  users: UsersContract
  contracts: RightsFactContracts
  physical: PhysicalSnapshot
  style: AttributeCase
  expiry: PrincipalKeyExpiry
}

const ENTRY: (typeof PRINCIPAL_KEY_KINDS)[number] = "entry"
const PERMANENT: (typeof PRINCIPAL_KEY_KINDS)[number] = "permanent"

const raise = (error: { errcode: string; message: string }) =>
  `RAISE EXCEPTION USING ERRCODE = '${error.errcode}', MESSAGE = '${error.message}';`
const noRight = refusal(E.forbidden.noRight)
const unauthenticated = raise(E.unauthenticated)
const keys = qualified(PRINCIPAL_KEYS_TABLE)

const ifThen = (condition: string, then: string) => [
  `IF ${condition} THEN`,
  `  ${then}`,
  "END IF;",
]

/**
 * Лише `READ COMMITTED` (І-ПМ2-14): у `REPEATABLE READ` знімок фіксований, і
 * актор чи ключ входу після замка не бачили б закоміченого відкликання чи
 * перев'язки, на яку замок чекав. Перевірка — до замка: відмова не чекає на
 * чужу транзакцію. Команди T3 завжди йдуть у `READ COMMITTED`; це захист від
 * сирого SQL під роллю команд.
 */
const READ_COMMITTED_ONLY = ifThen(
  "current_setting('transaction_isolation') <> 'read committed'",
  raise(PRINCIPAL_KEY_ISOLATION_ERROR)
)

/**
 * Замок принципала (спека ключів §5.3) — перший оператор кожної функції, що
 * пише його ключі: видачі, вхід і відкликання одного принципала йдуть одна
 * за одною. Рівень принципала — з того самого рядка, не з аргументу.
 */
const LOCK = `SELECT f.scope_kind_id, f.scope INTO v_kind, v_scope FROM ${qualified(SERVICE_USERS_TABLE)} f WHERE f.user_id = p_user FOR NO KEY UPDATE;`

/**
 * Актор — окремим оператором після замка (І-ПМ2-14): у `READ COMMITTED` він
 * бачить відкликання чи перев'язку, на коміт якої чекав замок, тож сесія
 * мертвого ключа дає `NULL`, а не самовидачу. `NULL` — ключ сесії помер,
 * поки транзакція йшла: `command.unauthenticated`, як на її початку.
 */
const ACTOR = [
  `v_actor := ${CURRENT_USER};`,
  ...ifThen("v_actor IS NULL", unauthenticated),
]

/** Рядок ключа `k` — живий постійний принципала `user`. */
const livePermanent = (user: string) =>
  [
    `k.user_id = ${user}`,
    `k.kind = ${sqlLiteral(PERMANENT)}`,
    ...liveKeyConditions("k"),
  ].join(" AND ")

/**
 * Значення рівня принципала: умова над `v_kind` і скоуп рядка носія.
 * Глобальний рівень носія має скоуп `ZERO_UUID` (`holderRows`).
 */
function levelOf(catalog: RightsCatalogContract): {
  when: string
  scope: string
} {
  return catalog.level.level === "global"
    ? { when: "v_kind IS NULL", scope: uuidLiteral(ZERO_UUID) }
    : {
        when: `v_kind = ${uuidLiteral(catalog.level.scopeKindId)}`,
        scope: "v_scope",
      }
}

const anyOf = (arms: readonly string[]) =>
  arms.length === 0 ? "false" : `(${arms.join("\n  OR ")})`

/**
 * `administerRights` рівня принципала (спека ключів §5.3, відкликання й
 * читання) правами актора на початок транзакції: рука рівня з рядка
 * `simetra.service_users`, а не будь-якого рівня.
 */
function administerAtLevel(levels: readonly PrincipalKeyLevel[]): string {
  return anyOf(
    levels.map(({ catalog, assignmentsLabel }) => {
      const level = levelOf(catalog)
      const rights =
        catalog.level.level === "global"
          ? globalAdministerRights(assignmentsLabel)
          : scopeAdministerRights(
              assignmentsLabel,
              catalog.level.scopeKindId,
              level.scope
            )
      return `(${level.when} AND ${rights})`
    })
  )
}

/**
 * Службовий видавець дієвий лише з рядком `simetra.service_users` рівня
 * принципала (рішення розвилки задачі 5 ПМ2): рядки носіїв довідника
 * членства фільтра факту не мають, а службовий учасник без факту досяжний
 * в обхід тригерів. Людину умова пропускає. Одна умова для видачі й входу.
 */
function serviceIssuerAtLevel(
  users: UsersContract,
  catalog: RightsCatalogContract,
  issuer: string
): string {
  const level =
    catalog.level.level === "global"
      ? GLOBAL_SERVICE_LEVEL
      : {
          scopeKindId: uuidLiteral(catalog.level.scopeKindId),
          scope: "v_scope",
        }
  return serviceLevelFilter(users, true, issuer, level)!
}

/**
 * Суддя видавця ключа входу (спека ключів §5.3, Р-ПМ2-1): `issuer` (SQL-вираз)
 * — дієвий носій `fullAccess` рівня принципала (`kind`, `scope` — SQL-вирази
 * рядка `simetra.service_users`) за політикою `keyIssuer`, живими рядками
 * призначень і членства. Один суддя для входу й для ключа черги `issuer` ПМ3.
 */
export function entryKeyIssuerJudge(
  input: Pick<
    PrincipalKeyInput,
    "levels" | "users" | "contracts" | "physical" | "style"
  >,
  issuer: string
): string {
  return anyOf(
    input.levels.map(({ catalog }) => {
      const level = levelOf(catalog)
      const holders = userHolders(
        catalog,
        input.contracts,
        input.physical,
        input.style,
        issuer,
        "keyIssuer"
      )
      return `(${level.when} AND EXISTS (SELECT 1 ${holders.rows} AND h.scope = ${level.scope}) AND ${serviceIssuerAtLevel(input.users, catalog, issuer)})`
    })
  )
}

/**
 * Носій `fullAccess` рівня принципала серед носіїв знімка актора
 * (`rights_tx_holders`, права початку транзакції) і предикат політики
 * `keyIssuer` на акторі: вид незмінний, тож предикат рівний живому й знімку.
 */
function snapshotIssuer(input: PrincipalKeyInput): string {
  const holders = qualified(SNAPSHOT_TABLES.holders)
  const arms = input.levels.map(({ catalog }) => {
    const level = levelOf(catalog)
    // Сталі рівня — ті самі, що пише знімок у `rights_tx_holders`.
    return `(${level.when} AND EXISTS (SELECT 1 FROM ${holders} h WHERE h.xid = txid_current() AND h.level = ${sqlLiteral(catalog.level.level)} AND h.level_id IS NOT DISTINCT FROM ${catalogStorageKind(catalog)} AND h.scope = ${level.scope}) AND ${serviceIssuerAtLevel(input.users, catalog, "v_actor")})`
  })
  return `${holderPolicyAdmits("keyIssuer", input.users, "v_actor")} AND ${anyOf(arms)}`
}

/** Вставка ключа: id і строк — від бази, з часом бази. */
function insertKey(key: {
  user: string
  hash: string
  kind: string
  issuedBy: string
  entryKey: string
  interval: string
}): string[] {
  return [
    `INSERT INTO ${keys} (id, user_id, kind, secret_hash, issued_by, entry_key_id, issued_at, expires_at)`,
    `VALUES (gen_random_uuid(), ${key.user}, ${sqlLiteral(key.kind)}, ${key.hash}, ${key.issuedBy}, ${key.entryKey}, now(), now() + interval ${sqlLiteral(key.interval)})`,
    "RETURNING id, expires_at INTO v_id, v_expires;",
  ]
}

function definer(
  signature: string,
  returns: string,
  volatility: "VOLATILE" | "STABLE",
  declare: readonly string[],
  lines: readonly string[]
): string {
  const body = [
    ...(declare.length === 0
      ? []
      : ["DECLARE", ...declare.map((l) => `  ${l}`)]),
    "BEGIN",
    ...lines.map((line) => `  ${line}`),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${signature}\n` +
    `RETURNS ${returns}\n` +
    `LANGUAGE plpgsql ${volatility} SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/**
 * `simetra.principal_key_put(p_user, p_hash)` (спека ключів §5.3): єдиний
 * писар виданих ключів. Після замка: сесія з `act` — `no-right` (ключ ліг би
 * в контекст агента); без рядка `simetra.service_users` — `no-right`; інший
 * актор, ніж сам принципал, — носій `fullAccess` рівня принципала правами
 * початку транзакції (як `invitation_put`: знімок факту `rights` тим самим
 * тілом, що тригер знімка, кеш `rights_tx_start` не заповнюється) і предикат
 * `keyIssuer`, інакше `no-right`. Лише після суду — принципал не `machine` чи
 * недійсний: `principal.not-machine`. Самовидача — постійний ключ у межі
 * двох живих; інакше попередній живий ключ входу відкликається, а новий
 * вставляється.
 * Повертає `{ keyId, kind, expiresAt }` — ключа база не бачить.
 */
export function principalKeyPutFunction(input: PrincipalKeyInput): string {
  const result = (kind: string) =>
    `RETURN jsonb_build_object('keyId', v_id, 'kind', ${sqlLiteral(kind)}, 'expiresAt', v_expires);`
  const lines = [
    ...READ_COMMITTED_ONLY,
    LOCK,
    "v_fact := FOUND;",
    ...ifThen(ACT_CLAIM_SQL, noRight),
    ...ACTOR,
    ...ifThen("NOT v_fact", noRight),
    // Суд актора — до виду принципала (як `principal.not-pending` провізії):
    // інакше актор без права дізнавався б, чи uuid — дійсна машина.
    "IF v_actor IS DISTINCT FROM p_user THEN",
    ...[
      // Знімок іншого актора в транзакції — та сама відмова, що в тригера
      // знімка.
      ...ifThen(
        `EXISTS (SELECT 1 FROM ${qualified(SNAPSHOT_TABLES.header)} h WHERE h.xid = txid_current() AND h.actor IS DISTINCT FROM v_actor)`,
        refusal(E.forbidden.rightsContext)
      ),
      ...rightsSnapshotLines(input.contracts, input.physical, input.style),
      ...ifThen(`NOT (${snapshotIssuer(input)})`, noRight),
    ].map((line) => `  ${line}`),
    "END IF;",
    ...ifThen(
      `NOT ${isLiveMachineUserSql(input.users, "p_user")}`,
      raise(E.principalNotMachine)
    ),
    "IF v_actor = p_user THEN",
    ...[
      ...ifThen(
        `(SELECT count(*) FROM ${keys} k WHERE ${livePermanent("p_user")}) >= 2`,
        raise(E.principalKeyLimit)
      ),
      ...insertKey({
        user: "p_user",
        hash: "p_hash",
        kind: PERMANENT,
        issuedBy: "v_actor",
        entryKey: "NULL",
        interval: `${input.expiry.keyExpiresInDays} days`,
      }),
      result(PERMANENT),
    ].map((line) => `  ${line}`),
    "END IF;",
    `UPDATE ${keys} k SET revoked_at = now(), revoked_by = v_actor WHERE k.user_id = p_user AND k.kind = ${sqlLiteral(ENTRY)} AND ${liveKeyConditions("k").join(" AND ")};`,
    ...insertKey({
      user: "p_user",
      hash: "p_hash",
      kind: ENTRY,
      issuedBy: "v_actor",
      entryKey: "NULL",
      interval: `${input.expiry.entryKeyExpiresInHours} hours`,
    }),
    result(ENTRY),
  ]
  return definer(
    `${qualified(PRINCIPAL_KEY_PUT_FUNCTION)}(p_user uuid, p_hash bytea)`,
    "jsonb",
    "VOLATILE",
    [
      "v_kind uuid;",
      "v_scope uuid;",
      "v_fact boolean;",
      "v_actor uuid;",
      "v_id uuid;",
      "v_expires timestamp with time zone;",
    ],
    lines
  )
}

/**
 * `simetra.principal_key_revoke(p_user, p_key)` (спека ключів §5.3): після
 * замка сесія з `act` — `no-right`; рядок ключа — за `id = p_key AND user_id
 * = p_user`, чужий `keyId` — `no-right`. Сам принципал — лише свій інший
 * постійний ключ: ключ своєї сесії й «усі» — `principal.own-session-key`
 * (знімок актора на `COMMIT` відхилив би його ж транзакцію); інший актор —
 * `administerRights` рівня принципала. Без `p_key` — усі живі ключі обох
 * видів.
 */
export function principalKeyRevokeFunction(input: PrincipalKeyInput): string {
  const key = "k.id = p_key AND k.user_id = p_user"
  const lines = [
    ...READ_COMMITTED_ONLY,
    LOCK,
    "v_fact := FOUND;",
    ...ifThen(ACT_CLAIM_SQL, noRight),
    ...ACTOR,
    ...ifThen("NOT v_fact", noRight),
    ...ifThen(
      `p_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${keys} k WHERE ${key})`,
      noRight
    ),
    "IF v_actor = p_user THEN",
    ...[
      ...ifThen(
        `p_key IS NULL OR EXISTS (SELECT 1 FROM ${keys} k WHERE ${key} AND encode(k.secret_hash, 'hex') = ${SESSION_KEY_HASH_SQL})`,
        raise(E.principalOwnSessionKey)
      ),
      ...ifThen(
        `NOT EXISTS (SELECT 1 FROM ${keys} k WHERE ${key} AND k.kind = ${sqlLiteral(PERMANENT)})`,
        noRight
      ),
    ].map((line) => `  ${line}`),
    `ELSIF NOT ${administerAtLevel(input.levels)} THEN`,
    `  ${noRight}`,
    "END IF;",
    `UPDATE ${keys} k SET revoked_at = now(), revoked_by = v_actor WHERE k.user_id = p_user AND (p_key IS NULL OR k.id = p_key) AND ${liveKeyConditions("k").join(" AND ")};`,
  ]
  return definer(
    `${qualified(PRINCIPAL_KEY_REVOKE_FUNCTION)}(p_user uuid, p_key uuid)`,
    "void",
    "VOLATILE",
    ["v_kind uuid;", "v_scope uuid;", "v_fact boolean;", "v_actor uuid;"],
    lines
  )
}

/**
 * `simetra.principal_keys_of(p_user)` (спека ключів §5.3): журнал ключів
 * принципала без хешу. Суд — як у відкликанні: сам принципал або
 * `administerRights` рівня; сесія з `act` і сторонній актор — `no-right`.
 * Ключів не пише, тож замка не бере (`STABLE` його й не дозволив би).
 */
export function principalKeysOfFunction(input: PrincipalKeyInput): string {
  const lines = [
    ...ifThen(ACT_CLAIM_SQL, noRight),
    ...ACTOR,
    `SELECT f.scope_kind_id, f.scope INTO v_kind, v_scope FROM ${qualified(SERVICE_USERS_TABLE)} f WHERE f.user_id = p_user;`,
    ...ifThen("NOT FOUND", noRight),
    ...ifThen(
      `v_actor IS DISTINCT FROM p_user AND NOT ${administerAtLevel(input.levels)}`,
      noRight
    ),
    "RETURN QUERY",
    `SELECT k.id, k.kind, k.issued_by, k.entry_key_id, k.issued_at, k.expires_at, k.revoked_by, k.revoked_at FROM ${keys} k WHERE k.user_id = p_user ORDER BY k.issued_at, k.id;`,
  ]
  return definer(
    `${qualified(PRINCIPAL_KEYS_OF_FUNCTION)}(p_user uuid)`,
    "TABLE (id uuid, kind text, issued_by uuid, entry_key_id uuid, issued_at timestamp with time zone, expires_at timestamp with time zone, revoked_by uuid, revoked_at timestamp with time zone)",
    "STABLE",
    ["v_kind uuid;", "v_scope uuid;", "v_actor uuid;"],
    lines
  )
}

/**
 * `simetra.principal_session(p_hash)` (спека ключів §5.4): id принципала-
 * машини з живим постійним ключем цього хешу або `NULL` — той самий рядок
 * ключа, що машинна гілка `current_user_id()`.
 */
export function principalSessionFunction(
  input: Pick<PrincipalKeyInput, "users">
): string {
  return definer(
    `${qualified(PRINCIPAL_SESSION_FUNCTION)}(p_hash bytea)`,
    "uuid",
    "STABLE",
    [],
    [
      "RETURN (",
      ...machineKeyUserLines(input.users, "p_hash", []).map((l) => `  ${l}`),
      ");",
    ]
  )
}

/**
 * `simetra.principal_enroll(p_entry_hash, p_new_hash)` (спека ключів §5.3,
 * «Вхід»): кличе T3 без claims. Замок принципала ключа входу першим
 * оператором; ключ входу споживає атомарний `UPDATE` живого рядка, тож два
 * паралельні входи дають один постійний ключ, а вхід після відкликання чи
 * нової видачі — `NULL`. Видавця судить знову живим станом (`keyIssuer`,
 * той самий суддя, що бере ПМ3), принципал — `machine` і дійсний. Вхід
 * перев'язує: живі постійні ключі відкликано, новий несе видавця й ключ
 * входу. Повертає `{ userId, keyId, expiresAt }`; `NULL` — без оракула
 * причини.
 */
export function principalEnrollFunction(input: PrincipalKeyInput): string {
  const lines = [
    ...READ_COMMITTED_ONLY,
    `SELECT f.user_id, f.scope_kind_id, f.scope INTO v_user, v_kind, v_scope FROM ${qualified(SERVICE_USERS_TABLE)} f JOIN ${keys} k ON k.user_id = f.user_id WHERE k.secret_hash = p_entry_hash FOR NO KEY UPDATE OF f;`,
    ...ifThen("NOT FOUND", "RETURN NULL;"),
    `UPDATE ${keys} k SET revoked_at = now(), revoked_by = v_user WHERE k.secret_hash = p_entry_hash AND k.kind = ${sqlLiteral(ENTRY)} AND ${liveKeyConditions("k").join(" AND ")}`,
    "RETURNING k.id, k.issued_by INTO v_entry, v_issuer;",
    ...ifThen("NOT FOUND", "RETURN NULL;"),
    ...ifThen(
      `NOT ${isLiveMachineUserSql(input.users, "v_user")} OR NOT ${entryKeyIssuerJudge(input, "v_issuer")}`,
      "RETURN NULL;"
    ),
    `UPDATE ${keys} k SET revoked_at = now(), revoked_by = v_user WHERE ${livePermanent("v_user")};`,
    ...insertKey({
      user: "v_user",
      hash: "p_new_hash",
      kind: PERMANENT,
      issuedBy: "v_issuer",
      entryKey: "v_entry",
      interval: `${input.expiry.keyExpiresInDays} days`,
    }),
    "RETURN jsonb_build_object('userId', v_user, 'keyId', v_id, 'expiresAt', v_expires);",
  ]
  return definer(
    `${qualified(PRINCIPAL_ENROLL_FUNCTION)}(p_entry_hash bytea, p_new_hash bytea)`,
    "jsonb",
    "VOLATILE",
    [
      "v_user uuid;",
      "v_kind uuid;",
      "v_scope uuid;",
      "v_entry uuid;",
      "v_issuer uuid;",
      "v_id uuid;",
      "v_expires timestamp with time zone;",
    ],
    lines
  )
}
