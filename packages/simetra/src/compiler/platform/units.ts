import {
  COMMAND_CORE_ERRORS,
  PLATFORM_SCHEMA,
  quoteIdent,
  RICH_TEXT_PROFILE,
  RICH_TEXT_WHITESPACE,
  SESSION_CLAIMS_SETTING,
  isObjectOrigin,
  PRINCIPAL_KEY_HASH_PATTERN,
  type DatabaseProvider,
  type GrantPurpose,
  type IdentityNameSource,
  type IdentitySource,
  type PhysicalSnapshot,
  type Project,
  type ServiceUserKind,
} from "simetra/model"
import {
  qualified,
  type Contracts,
  type QualifiedName,
  type UsersContract,
} from "../contracts"
import { compareStrings } from "../diagnostics"
import { dollarTag } from "../movement-functions"
import { hasSessionUser } from "../rights/functions"
import {
  PRINCIPAL_KEYS_TABLE,
  humanKindsSql,
  isServiceUserSql,
  machineKeyUserLines,
} from "../rights/service-users"
import type { CreationNode } from "../sql/dependencies"
import type { SqlParser } from "../sql/parse"
import { executeGrants, grantRole } from "../sql/execute-grants"
import { generatedUnit, type SqlUnit } from "../sql/units"
import type { ParsedObject } from "../stages/files"
import { kindLabelOf, sqlLiteral } from "../stages/model"
import { IDENTITIES_TABLE } from "./identities"
import { outboxUnits } from "./outbox"
import {
  CURRENT_PIN_FUNCTION,
  CURRENT_USER_FUNCTION,
  RICH_TEXT_IS_EMPTY_FUNCTION,
  SCOPE_PIN_ERROR,
} from "./names"

/**
 * Призначення ролей, що кличуть функцію сесії: у політиці її виконує роль
 * запиту, тож їм потрібні `USAGE` схеми й `EXECUTE` функції поточного
 * користувача (спека користувачів §3). Сервісна роль сесії не має й отримує
 * `NULL`, а не помилку доступу. Роль команд кличе функції прав схеми
 * `simetra`, а ті — функцію поточного користувача (спека прав §5.1). Схему
 * від PostgREST ховає конфіг провайдера, а не відсутність `USAGE`; таблиці
 * схеми закриті відсутністю грантів.
 */
const SESSION_ROLES: readonly GrantPurpose[] = [
  "user",
  "anonymous",
  "service",
  "command",
]

const IDENTITIES: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: IDENTITIES_TABLE,
}

const fn = (name: string): QualifiedName => ({ schema: PLATFORM_SCHEMA, name })
const CURRENT_USER = CURRENT_USER_FUNCTION
const PROVISION = fn("provision_user")
const ON_CREATED = fn("on_auth_user_created")
const ON_REMOVED = fn("on_auth_user_removed")

/** Тригери шару на таблиці облікових записів провайдера. */
const TRIGGERS = {
  provision: "simetra_provision_user",
  provisionConverted: "simetra_provision_converted_user",
  invalidate: "simetra_invalidate_user",
  invalidateSoftDelete: "simetra_invalidate_user_soft_delete",
} as const

/**
 * Names of the platform triggers on the identity table of the provider; the
 * map `TRIGGERS` stays their source.
 */
export const IDENTITY_TRIGGERS: readonly string[] = Object.values(TRIGGERS)

/** Name of the provision trigger (`provision_user`) on the identity table. */
export const PROVISION_TRIGGER: string = TRIGGERS.provision

/** Name of the invalidation trigger (`on_auth_user_removed`) on the identity table. */
export const INVALIDATE_TRIGGER: string = TRIGGERS.invalidate

const KIND_LABELS = fn("kind_labels")
const KIND_LABEL_COLUMNS = [
  "label",
  "kind",
  "object_id",
  "name",
  "schema",
  "table_name",
] as const

/** Вхід генератора: модель без помилок (стадії 1–5). */
export interface PlatformLayerInput {
  objects: readonly ParsedObject[]
  physical: PhysicalSnapshot
  contracts: Pick<Contracts, "users" | "membershipSources">
  project: Pick<Project, "name" | "database" | "scopeKinds" | "principals">
}

/**
 * Платформний шар схеми `simetra` (спека користувачів §3–§5, спека П2 §8.3):
 * гранти схеми, функції сесії й провізії, тригери на таблиці облікових
 * записів провайдера й в'юха міток виду — згенеровані одиниці без файлу з
 * власником «Користувачі». Без довідника з роллю «користувачі» шар — лише
 * функція поточного користувача з `sub`, коли вона є (`hasSessionUser`,
 * спека користувачів §7). Об'єкти outbox сигналів (`outboxUnits`) — у
 * кожному проєкті.
 *
 * Кожна функція користувачів — `SECURITY DEFINER` з порожнім `search_path` і повністю
 * кваліфікованими іменами: тригер провайдера спрацьовує від ролі сервісу
 * автентифікації без прав на `simetra` і схеми застосунку, а функцію сесії
 * кличе роль запиту. `EXECUTE` від `PUBLIC` і ролей провайдера відкликано на
 * кожній; явно його має лише функція поточного користувача — кожна роль API
 * й роль команд. Функції — plpgsql: тіла Postgres при створенні не
 * перевіряє, а порядок дають явні ребра `requires`.
 *
 * SQL провізії й недійсності один загальний над фактами `source`: новий
 * провайдер — новий запис `PROVIDER_IDENTITY_SOURCES`, а не новий SQL.
 */
export function buildPlatformUnits(
  input: PlatformLayerInput,
  parse: SqlParser,
  source: IdentitySource
): SqlUnit[] {
  const { users } = input.contracts
  const { provider } = input.project.database
  // Outbox сигналів і порожність `RichText` — у кожному проєкті, незалежно
  // від «Користувачів».
  const outbox = outboxUnits(input.project.name, provider, parse)
  const richText = richTextEmptinessUnits(input.project.name, provider, parse)
  // Читач закріплення — лише з видами скоупу (Р-F1-2), але незалежно від
  // «Користувачів» і функції сесії: обгортка дослівного виду кличе його й у
  // проєкті без них.
  const pin = hasPinReader(input.project)
    ? currentPinUnits(input.project.name, provider, parse)
    : []
  if (users === undefined) {
    const subject = hasSessionUser(input.contracts, provider)
      ? subjectUserUnits(input.project.name, provider, parse, source)
      : []
    return [...subject, ...pin, ...richText, ...outbox].sort((a, b) =>
      compareStrings(a.identity, b.identity)
    )
  }
  const tables: CreationNode[] = [
    { type: "table", ...users.table },
    { type: "table", ...IDENTITIES },
  ]
  // Службові гілки поточного користувача — лише з `principals` (спека ключів
  // §5.4).
  const principals = input.project.principals !== undefined
  const unit = (sql: string, requires?: readonly CreationNode[]): SqlUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    ownerObjectId: users.objectId,
    module: input.project.name,
    generator: "platformLayer",
    ...(requires === undefined ? {} : { requires }),
  })
  // Тригерна функція реєстрації кличе провізію з тіла plpgsql: ребро до неї
  // бере ідентичність самої одиниці, а не другий запис сигнатури.
  const provision = unit(provisionFunction(users), tables)
  const functions = [
    {
      signature: `${qualified(CURRENT_USER)}()`,
      fn: unit(
        currentUserFunction(users, source, principals),
        principals
          ? [...tables, { type: "table", ...PRINCIPAL_KEYS_TABLE }]
          : tables
      ),
      roles: SESSION_ROLES,
    },
    {
      signature: `${qualified(PROVISION)}(text, text, uuid, text)`,
      fn: provision,
      roles: [],
    },
    {
      signature: `${qualified(ON_CREATED)}()`,
      fn: unit(onCreatedFunction(source), [
        { type: "unit", identity: provision.identity },
      ]),
      roles: [],
    },
    {
      signature: `${qualified(ON_REMOVED)}()`,
      fn: unit(onRemovedFunction(users, source), tables),
      roles: [],
    },
  ]
  const units: SqlUnit[] = [
    ...platformSchemaGrants(provider).map((sql) => unit(sql)),
    ...functions.flatMap(({ signature, fn, roles }) => [
      fn,
      ...executeGrants(signature, roles, provider).map((grant) => unit(grant)),
    ]),
    ...triggers(source).map((sql) => unit(sql)),
    unit(kindLabelsView(input.objects, input.physical)),
    ...pin,
    ...richText,
    ...outbox,
  ]
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Шар без «Користувачів»: лише функція поточного користувача і її `EXECUTE`
 * тим самим ролям сесії. Власника-об'єкта немає — функція спільна для
 * проєкту, як функції прав. Гранти схеми `simetra` дає стан застосування
 * (`renderApplyState` T2), тож шар їх не повторює — інакше дубль.
 */
function subjectUserUnits(
  module: string,
  provider: DatabaseProvider,
  parse: SqlParser,
  source: IdentitySource
): SqlUnit[] {
  const unit = (sql: string): SqlUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    module,
    generator: "platformLayer",
  })
  return [
    unit(subjectUserFunction(source)),
    ...executeGrants(
      `${qualified(CURRENT_USER)}()`,
      SESSION_ROLES,
      provider
    ).map(unit),
  ].sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Чи генерується читач закріплення (Р-F1-2): лише в проєкті з видами скоупу.
 * Одна умова для читача й для тих, хто його кличе поза тілами членства.
 */
export function hasPinReader(project: Pick<Project, "scopeKinds">): boolean {
  return project.scopeKinds.length > 0
}

/**
 * Читач закріплення і його `EXECUTE` тим самим ролям сесії, що й функція
 * поточного користувача: його кличуть тіла множин і членства від ролі запиту
 * й ролі команд. Одиниця проєкту без власника-об'єкта, як `rich_text_is_empty`:
 * читач не залежить від «Користувачів».
 */
function currentPinUnits(
  module: string,
  provider: DatabaseProvider,
  parse: SqlParser
): SqlUnit[] {
  const unit = (sql: string): SqlUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    module,
    generator: "platformLayer",
  })
  return [
    unit(currentPinFunction()),
    ...executeGrants(
      `${qualified(CURRENT_PIN_FUNCTION)}()`,
      SESSION_ROLES,
      provider
    ).map(unit),
  ].sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Читач закріплення (Р-F1-2): ключа `pin` у claims немає (чи claims немає
 * взагалі) — `NULL`, закріплення немає. Значення — лише JSON-рядок формату
 * uuid, тієї самої форми, що claim T0: приведення `::uuid` прийняло б і
 * дужки, і форму без дефісів. Окремої перевірки типу немає: текст `->>`
 * числа, булевого, об'єкта чи масиву ніколи не збігається з повним зразком
 * uuid. Будь-що інше — відмова, а не `NULL`: `NULL`
 * означав би «без закріплення» (fail-open). Відмова — останній оператор, тож
 * перевірка, що дала `NULL`, теж падає в неї. Наявність ключа — через `?`, а
 * не `->> 'pin' IS NULL`: JSON `null` інакше читався б як «ключа немає».
 */
function currentPinFunction(): string {
  return plpgsqlFunction(
    `${qualified(CURRENT_PIN_FUNCTION)}()`,
    "uuid",
    "STABLE",
    [
      "DECLARE",
      `  v_claims jsonb := nullif(current_setting(${sqlLiteral(SESSION_CLAIMS_SETTING)}, true), '')::jsonb;`,
      "BEGIN",
      "  IF v_claims IS NULL OR NOT v_claims ? 'pin' THEN",
      "    RETURN NULL;",
      "  END IF;",
      `  IF (v_claims ->> 'pin') ~ ${sqlLiteral(UUID_PATTERN)} THEN`,
      "    RETURN (v_claims ->> 'pin')::uuid;",
      "  END IF;",
      `  RAISE EXCEPTION USING ERRCODE = '${SCOPE_PIN_ERROR.errcode}', MESSAGE = '${SCOPE_PIN_ERROR.message}';`,
      "END",
    ]
  )
}

/**
 * `simetra.rich_text_is_empty(jsonb)` (Р-B7-7, Р-B7-8) і її `EXECUTE` кожній
 * ролі сесії: CHECK таблиці перекладів (B3) обчислює роль, що пише, а писати
 * може кожна роль із грантом запису. Одиниця проєкту без власника-об'єкта, як
 * outbox: CHECK потрібен і без «Користувачів». `USAGE` схеми дає не вона, а
 * `platformSchemaGrants` чи стан застосування.
 */
function richTextEmptinessUnits(
  module: string,
  provider: DatabaseProvider,
  parse: SqlParser
): SqlUnit[] {
  const unit = (sql: string): SqlUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    module,
    generator: "platformLayer",
  })
  return [
    unit(richTextIsEmptyFunction()),
    ...executeGrants(
      `${qualified(RICH_TEXT_IS_EMPTY_FUNCTION)}(jsonb)`,
      SESSION_ROLES,
      provider
    ).map(unit),
  ].sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Текст функції порожності — зі сталих T0, тож відповідь та сама, що в
 * `isRichTextEmpty`. Режим jsonpath — `strict`: `lax` розгорнув би масив, і
 * `type: ["text"]` став би текстовим вузлом; помилка доступу в фільтрі
 * (`.type` не об'єкта, `like_regex` не рядка) у `strict` — `unknown`, тобто
 * «не той вузол», а не помилка. Пробільні символи — явним класом із
 * `RICH_TEXT_WHITESPACE`: `\s` Postgres залежить від локалі. Кожен символ
 * класу — escape `\uXXXX` рядка jsonpath, тож SQL лишається ASCII без
 * невидимих символів. Порядок опцій — той, у якому їх друкує каталог
 * (`pg_get_functiondef`): розпізнавач порівнює їх переліком. Порожній
 * `search_path` — інваріант кожної згенерованої функції
 * (`assertPinnedSearchPath`), хоч виклик і кваліфіковано.
 */
function richTextIsEmptyFunction(): string {
  const escape = (code: number) =>
    `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`
  const nonWhitespace = `[^${RICH_TEXT_WHITESPACE.map(escape).join("")}]`
  const filters = [
    `(@.type == "text" && @.text like_regex "${nonWhitespace}")`,
    ...RICH_TEXT_PROFILE.attachments.map(
      (type) => `@.type == ${JSON.stringify(type)}`
    ),
  ]
  const path = `strict $.** ? (${filters.join(" || ")})`
  const body = `SELECT NOT pg_catalog.jsonb_path_exists(p_value, ${sqlLiteral(path)}::pg_catalog.jsonpath)`
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(RICH_TEXT_IS_EMPTY_FUNCTION)}(p_value jsonb)\n` +
    `RETURNS boolean\n` +
    `LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/**
 * Безпека самої схеми `simetra` (спека користувачів §3): `REVOKE ALL` від
 * `PUBLIC` і `USAGE` ролям API й ролі команд. Одна функція на два
 * споживачі — платформний шар і стан застосування T2 без шару, — щоб
 * правило безпеки схеми не роздвоїлося. Гранти поштучно на отримувача — та
 * сама форма, в якій їх читає extract, тож зворотна генерація впізнає їх як
 * описані.
 */
export function platformSchemaGrants(provider: DatabaseProvider): string[] {
  const schema = quoteIdent(PLATFORM_SCHEMA)
  return [
    `REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC;`,
    ...SESSION_ROLES.flatMap((purpose) => {
      const role = grantRole(purpose, provider)
      return role === null
        ? []
        : [`GRANT USAGE ON SCHEMA ${schema} TO ${quoteIdent(role)};`]
    }),
  ]
}

/**
 * Поточний користувач (спека користувачів §7, спека ключів §5.4). Гілку
 * обирає наявність службового ключа claims (форма `?`, як у `current_pin`):
 * `principal_key` — принципал-машина за живим постійним ключем, `system` —
 * системний виконавець, жодного — людська гілка (ідентичність провайдера,
 * `sub` і вид `human` чи `agent`). Лише дійсний користувач; інакше `NULL`.
 * `sub` порівнюється як текст чи приводиться лише після перевірки форми, тож
 * `sub`, що не є uuid, дає `NULL` без помилки. Без `principals` службових гілок немає, а claims із
 * службовим ключем дають `NULL`, а не людину.
 */
function currentUserFunction(
  users: UsersContract,
  source: IdentitySource,
  principals: boolean
): string {
  return plpgsqlFunction(`${qualified(CURRENT_USER)}()`, "uuid", "STABLE", [
    "DECLARE",
    `  v_claims jsonb := nullif(current_setting(${sqlLiteral(SESSION_CLAIMS_SETTING)}, true), '')::jsonb;`,
    "  v_subject text := v_claims ->> 'sub';",
    "BEGIN",
    ...(principals ? serviceBranches(users, source) : SERVICE_CLAIMS_GUARD),
    "  RETURN (",
    "    SELECT i.user_id",
    `    FROM ${qualified(IDENTITIES)} i`,
    `    JOIN ${qualified(users.table)} u ON u.${quoteIdent(users.keyColumn)} = i.user_id`,
    `    WHERE i.provider = ${sqlLiteral(source.providerKey)}`,
    "      AND i.subject = v_subject",
    `      AND NOT u.${quoteIdent(users.invalidColumn)}`,
    // Службовий рядок людською гілкою не входить навіть з ідентичністю
    // (спека ключів §5.4): лише своїми гілками, з `principals` чи без.
    `      AND u.${quoteIdent(users.kindColumn)} IN (${humanKindsSql()})`,
    "  );",
    "END",
  ])
}

/**
 * Охорона наявності службових ключів (спека ключів §5.4): без службових гілок
 * claims з `principal_key` чи `system` дають `NULL`, а не йдуть далі — людська
 * гілка чи `sub` без «Користувачів» інакше видали б їх за людину.
 */
const SERVICE_CLAIMS_GUARD: readonly string[] = [
  "  IF v_claims ? 'principal_key' OR v_claims ? 'system' THEN",
  "    RETURN NULL;",
  "  END IF;",
]

/**
 * Службові гілки (спека ключів §5.4). Обидва ключі разом —
 * `NULL`. Кожна гілка сама відмовляє claims, яких службова сесія не несе:
 * `act`, `pin` (`current_pin()` читає `pin` будь-якого актора) і анонімність
 * провайдера `true` — схема T0 відмовляє їм теж, але база не покладається на
 * один вхід. Значення не тієї форми — `NULL`: хеш — лише JSON-рядок із 64
 * малих hex (число з 64 цифр `->>` дав би тим самим текстом), і форма
 * перевіряється окремим оператором до `decode`, бо `decode` не-hex кидає
 * помилку, а не дає `NULL`; `system` — лише JSON `true`, не рядок. Ключ шукає
 * унікальний `secret_hash`; гілка не пропускає ключ входу, відкликаний чи
 * прострочений, чужий `sub` і вид, що не збігається з гілкою.
 */
function serviceBranches(
  users: UsersContract,
  source: IdentitySource
): string[] {
  const user = (column: string) => `u.${quoteIdent(column)}`
  const anonymous =
    source.anonymousClaim === null
      ? ""
      : ` OR v_claims ->> ${sqlLiteral(source.anonymousClaim)} = 'true'`
  const system: ServiceUserKind = "system"
  return [
    "  IF v_claims ? 'principal_key' AND v_claims ? 'system' THEN",
    "    RETURN NULL;",
    "  END IF;",
    "  IF v_claims ? 'principal_key' THEN",
    `    IF v_claims ? 'act' OR v_claims ? 'pin'${anonymous}`,
    "      OR jsonb_typeof(v_claims -> 'principal_key') IS DISTINCT FROM 'string'",
    `      OR NOT ((v_claims ->> 'principal_key') ~ ${sqlLiteral(PRINCIPAL_KEY_HASH_PATTERN)}) THEN`,
    "      RETURN NULL;",
    "    END IF;",
    "    RETURN (",
    ...machineKeyUserLines(
      users,
      "decode(v_claims ->> 'principal_key', 'hex')",
      ["k.user_id::text = v_subject"]
    ).map((line) => `      ${line}`),
    "    );",
    "  END IF;",
    "  IF v_claims ? 'system' THEN",
    `    IF v_claims ? 'act' OR v_claims ? 'pin'${anonymous}`,
    "      OR v_claims -> 'system' IS DISTINCT FROM 'true'::jsonb",
    `      OR NOT coalesce(v_subject ~ ${sqlLiteral(UUID_PATTERN)}, false) THEN`,
    "      RETURN NULL;",
    "    END IF;",
    "    RETURN (",
    `      SELECT ${user(users.keyColumn)}`,
    `      FROM ${qualified(users.table)} u`,
    `      WHERE ${user(users.keyColumn)} = v_subject::uuid`,
    `        AND ${user(users.kindColumn)} = ${sqlLiteral(system)}`,
    `        AND NOT ${user(users.invalidColumn)}`,
    "    );",
    "  END IF;",
  ]
}

/**
 * Поточний користувач без «Користувачів» (спека користувачів §7):
 * на провайдері, де id користувача і є `sub` (С8), функція повертає `sub` як
 * uuid. До uuid приводиться лише рядок формату uuid: `sub` стороннього
 * провайдера, що не є uuid, дає `NULL`, а не помилку приведення, яка звалила б
 * увесь запит (спека користувачів §7.1). Анонімна сесія — `NULL`: з
 * «Користувачами» її відкидає провізія, тут — сама функція, інакше анонімний
 * вхід отримав би права `everyUser`. Службових гілок без «Користувачів»
 * немає: claims зі службовим ключем — `NULL`, інакше `sub` пройшов би як є
 * (спека ключів §5.4).
 */
function subjectUserFunction(source: IdentitySource): string {
  return plpgsqlFunction(`${qualified(CURRENT_USER)}()`, "uuid", "STABLE", [
    "DECLARE",
    `  v_claims jsonb := nullif(current_setting(${sqlLiteral(SESSION_CLAIMS_SETTING)}, true), '')::jsonb;`,
    "  v_subject text := v_claims ->> 'sub';",
    "BEGIN",
    ...SERVICE_CLAIMS_GUARD,
    ...(source.anonymousClaim === null
      ? []
      : [
          `  IF v_claims ->> ${sqlLiteral(source.anonymousClaim)} = 'true' THEN`,
          "    RETURN NULL;",
          "  END IF;",
        ]),
    `  IF v_subject ~ ${sqlLiteral(UUID_PATTERN)} THEN`,
    "    RETURN v_subject::uuid;",
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ])
}

/** Текстова форма uuid: лише такий `sub` приводиться до `uuid` без помилки. */
const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"

/**
 * Провізія (спека користувачів §5): ідентичність вставляється першою (FK
 * відкладений), наявна ідентичність повертає наявного користувача, а друга
 * паралельна вставка чекає першу й отримує `DO NOTHING`. Найменування
 * обрізається до довжини колонки — довге ім'я не валить реєстрацію. Логіки
 * застосунку функція не кличе. Наявний рядок службового виду ідентичності не
 * отримує (спека М9 §5.2, І14): службовий користувач входить лише гілками
 * принципалів. Нова ідентичність не прив'язується й до наявного недійсного
 * користувача (спека користувачів §5): власний SQLSTATE платформи; наявна
 * ідентичність цієї перевірки не проходить. Перевірки — після вставки
 * «Користувачів», тож паралельну вставку вона бачить, а відмова відкочує й
 * вставку ідентичності.
 */
function provisionFunction(users: UsersContract): string {
  const key = quoteIdent(users.keyColumn)
  return plpgsqlFunction(
    `${qualified(PROVISION)}(p_provider text, p_subject text, p_user_id uuid, p_display_name text)`,
    "uuid",
    undefined,
    [
      "DECLARE",
      "  v_user_id uuid;",
      "BEGIN",
      `  INSERT INTO ${qualified(IDENTITIES)} (provider, subject, user_id)`,
      "  VALUES (p_provider, p_subject, p_user_id)",
      "  ON CONFLICT DO NOTHING",
      "  RETURNING user_id INTO v_user_id;",
      "  IF v_user_id IS NULL THEN",
      "    SELECT i.user_id INTO v_user_id",
      `    FROM ${qualified(IDENTITIES)} i`,
      "    WHERE i.provider = p_provider AND i.subject = p_subject;",
      "    RETURN v_user_id;",
      "  END IF;",
      `  INSERT INTO ${qualified(users.table)} (${key}, ${quoteIdent(users.descriptionColumn)})`,
      `  VALUES (p_user_id, left(p_display_name, ${users.descriptionLength}))`,
      `  ON CONFLICT (${key}) DO NOTHING;`,
      `  IF ${isServiceUserSql(users, "p_user_id")} THEN`,
      `    RAISE EXCEPTION USING ERRCODE = '${COMMAND_CORE_ERRORS.forbidden.errcode}', MESSAGE = '${COMMAND_CORE_ERRORS.forbidden.message}', DETAIL = '${COMMAND_CORE_ERRORS.forbidden.effect}', TABLE = ${sqlLiteral(users.table.name)};`,
      "  END IF;",
      "  IF EXISTS (",
      `    SELECT 1 FROM ${qualified(users.table)} u`,
      `    WHERE u.${key} = p_user_id AND u.${quoteIdent(users.invalidColumn)}`,
      "  ) THEN",
      `    RAISE EXCEPTION USING ERRCODE = '${COMMAND_CORE_ERRORS.userInvalid.errcode}', MESSAGE = '${COMMAND_CORE_ERRORS.userInvalid.message}', DETAIL = '${COMMAND_CORE_ERRORS.userInvalid.provision}', TABLE = ${sqlLiteral(users.table.name)};`,
      "  END IF;",
      "  RETURN p_user_id;",
      "END",
    ]
  )
}

/**
 * Тригерна функція реєстрації й конвертації: анонімний вхід не провізується, а
 * найменування — перше непорожнє джерело провайдера або нейтральне
 * `user <початок ключа>`, тож ніколи не `NULL` і не порожнє.
 */
function onCreatedFunction(source: IdentitySource): string {
  const key = `NEW.${quoteIdent(source.keyColumn)}`
  return plpgsqlFunction(`${qualified(ON_CREATED)}()`, "trigger", undefined, [
    "BEGIN",
    ...(source.anonymousColumn === undefined
      ? []
      : [
          `  IF NEW.${quoteIdent(source.anonymousColumn)} IS TRUE THEN`,
          "    RETURN NULL;",
          "  END IF;",
        ]),
    `  PERFORM ${qualified(PROVISION)}(`,
    `    ${sqlLiteral(source.providerKey)},`,
    `    ${key}::text,`,
    `    ${key},`,
    "    coalesce(",
    ...source.nameSources.map(
      (name) => `      nullif(btrim(${nameExpression(name)}), ''),`
    ),
    `      'user ' || left(${key}::text, 8)`,
    "    )",
    "  );",
    "  RETURN NULL;",
    "END",
  ])
}

/**
 * Недійсність (спека користувачів §6): обліковий запис видалено фізично чи
 * м'яко — ідентичність зникає, користувач стає недійсним, але рядок лишається:
 * на нього посилаються авторство й дані застосунку.
 */
function onRemovedFunction(
  users: UsersContract,
  source: IdentitySource
): string {
  return plpgsqlFunction(`${qualified(ON_REMOVED)}()`, "trigger", undefined, [
    "DECLARE",
    "  v_user_id uuid;",
    "BEGIN",
    `  DELETE FROM ${qualified(IDENTITIES)} i`,
    `  WHERE i.provider = ${sqlLiteral(source.providerKey)}`,
    `    AND i.subject = OLD.${quoteIdent(source.keyColumn)}::text`,
    "  RETURNING i.user_id INTO v_user_id;",
    "  IF v_user_id IS NOT NULL THEN",
    `    UPDATE ${qualified(users.table)} SET ${quoteIdent(users.invalidColumn)} = true`,
    `    WHERE ${quoteIdent(users.keyColumn)} = v_user_id;`,
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ])
}

/**
 * Реєстрація, конвертація анонімного входу, видалення й м'яке видалення
 * облікового запису. Конвертація — UPDATE того самого рядка, тож провізує її
 * окремий тригер тією самою ідемпотентною функцією: джерела найменування
 * читаються на момент конвертації.
 */
function triggers(source: IdentitySource): string[] {
  const table = qualified(source.table)
  const execute = (name: QualifiedName) =>
    `FOR EACH ROW EXECUTE FUNCTION ${qualified(name)}();`
  const anonymous =
    source.anonymousColumn === undefined
      ? undefined
      : quoteIdent(source.anonymousColumn)
  const deletedAt =
    source.deletedAtColumn === undefined
      ? undefined
      : quoteIdent(source.deletedAtColumn)
  return [
    `CREATE TRIGGER ${TRIGGERS.provision} AFTER INSERT ON ${table} ${execute(ON_CREATED)}`,
    ...(anonymous === undefined
      ? []
      : [
          `CREATE TRIGGER ${TRIGGERS.provisionConverted} AFTER UPDATE OF ${anonymous} ON ${table} ` +
            `FOR EACH ROW WHEN (OLD.${anonymous} IS TRUE AND NEW.${anonymous} IS NOT TRUE) ` +
            `EXECUTE FUNCTION ${qualified(ON_CREATED)}();`,
        ]),
    `CREATE TRIGGER ${TRIGGERS.invalidate} AFTER DELETE ON ${table} ${execute(ON_REMOVED)}`,
    ...(deletedAt === undefined
      ? []
      : [
          `CREATE TRIGGER ${TRIGGERS.invalidateSoftDelete} AFTER UPDATE OF ${deletedAt} ON ${table} ` +
            `FOR EACH ROW WHEN (OLD.${deletedAt} IS NULL AND NEW.${deletedAt} IS NOT NULL) ` +
            `EXECUTE FUNCTION ${qualified(ON_REMOVED)}();`,
        ]),
  ]
}

/**
 * Довідник міток виду (спека промоції §9.11): ручний SQL робить `JOIN`, а не
 * `CASE`. Мітка — у `COLLATE "C"`, як колонки `_type`: порядок не залежить
 * від колляції ОС. Без об'єктів із міткою в'юха порожня, але з тими самими
 * типізованими колонками.
 */
function kindLabelsView(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot
): string {
  const rows = objects
    .flatMap((object) => {
      const label = kindLabelOf(object)
      const table = physical.tables.find(
        (t) =>
          isObjectOrigin(t.origin) &&
          t.origin.objectId === object.id &&
          t.origin.tabularSectionId === undefined &&
          t.origin.part === undefined
      )
      if (label === undefined || table === undefined) return []
      return [
        {
          label,
          values: [
            sqlLiteral(label),
            sqlLiteral(object.kind),
            `${sqlLiteral(object.id ?? "")}::uuid`,
            sqlLiteral(object.name),
            sqlLiteral(table.schema),
            sqlLiteral(table.name),
          ],
        },
      ]
    })
    .sort((a, b) => compareStrings(a.label, b.label))
  const columns = KIND_LABEL_COLUMNS.map(quoteIdent)
  const head = `CREATE OR REPLACE VIEW ${qualified(KIND_LABELS)} (${columns.join(", ")}) AS`
  if (rows.length === 0) {
    return [
      head,
      'SELECT NULL::text COLLATE "C", NULL::text, NULL::uuid, NULL::text, NULL::text, NULL::text',
      "WHERE false;",
    ].join("\n")
  }
  const v = (column: string) => `v.${column}`
  return [
    head,
    `SELECT ${v(columns[0]!)} COLLATE "C", ${columns.slice(1).map(v).join(", ")}`,
    "FROM (VALUES",
    rows.map((row) => `  (${row.values.join(", ")})`).join(",\n"),
    `) AS v (${columns.join(", ")});`,
  ].join("\n")
}

function nameExpression(source: IdentityNameSource): string {
  return "column" in source
    ? `NEW.${quoteIdent(source.column)}::text`
    : `NEW.${quoteIdent(source.json)} ->> ${sqlLiteral(source.key)}`
}

function plpgsqlFunction(
  signature: string,
  returns: string,
  volatility: "STABLE" | undefined,
  body: readonly string[]
): string {
  const text = body.join("\n")
  const tag = dollarTag(text)
  return (
    `CREATE OR REPLACE FUNCTION ${signature}\n` +
    `RETURNS ${returns}\n` +
    `LANGUAGE plpgsql${volatility === undefined ? "" : ` ${volatility}`} SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${text}\n${tag};`
  )
}
