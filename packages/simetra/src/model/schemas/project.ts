import { z } from "zod"
import { appSchemaNameSchema } from "./pg-schema"
import { localizedStringSchema } from "./localized-string"
import { LANGUAGE_CODE_PATTERN } from "./language-code"
import type { SchemaRule } from "./rules"
import { ATTRIBUTE_CASES, codeNameSchema, elementNameSchema } from "./identity"
import { metadataRefSchema } from "./metadata-ref"
import { NO_SCOPE, scopeKindSchema } from "./scope"
import {
  accessDimensionSchema,
  extentSchema,
  assignmentSourceSchema,
  membershipSourceSchema,
} from "./rights"

/**
 * Пресети провайдера бази (платформна спека §6.9). Проєкт вибирає пресет
 * ключем, а його вміст — факти образу провайдера — лишається кодом платформи.
 */
export const DATABASE_PROVIDERS = ["supabase", "postgres"] as const
export type DatabaseProvider = (typeof DATABASE_PROVIDERS)[number]

/** Таблиця провайдера, на яку можна підписатися подією, з її колонками. */
export interface ProviderEventSource {
  schema: string
  table: string
  /** У порядку `ordinal_position` образу; `whenChanged` називає їх як є. */
  columns: readonly string[]
}

/**
 * Таблиці провайдера, які застосунок може слухати підпискою (спека промоції
 * §9.3): запис у них команд платформи не проходить (реєстрація користувача,
 * завантаження файлу). Колонки — факт образу провайдера; розходження з
 * локальним стеком ловить DB-тест, а лежання на поверхні тригерів пресету
 * схеми — тест T2 (T0 його не імпортує).
 */
export const PROVIDER_EVENT_SOURCES: Readonly<
  Record<DatabaseProvider, readonly ProviderEventSource[]>
> = {
  supabase: [
    {
      schema: "auth",
      table: "users",
      columns: [
        "instance_id",
        "id",
        "aud",
        "role",
        "email",
        "encrypted_password",
        "email_confirmed_at",
        "invited_at",
        "confirmation_token",
        "confirmation_sent_at",
        "recovery_token",
        "recovery_sent_at",
        "email_change_token_new",
        "email_change",
        "email_change_sent_at",
        "last_sign_in_at",
        "raw_app_meta_data",
        "raw_user_meta_data",
        "is_super_admin",
        "created_at",
        "updated_at",
        "phone",
        "phone_confirmed_at",
        "phone_change",
        "phone_change_token",
        "phone_change_sent_at",
        "confirmed_at",
        "email_change_token_current",
        "email_change_confirm_status",
        "banned_until",
        "reauthentication_token",
        "reauthentication_sent_at",
        "is_sso_user",
        "deleted_at",
        "is_anonymous",
      ],
    },
    {
      schema: "storage",
      table: "objects",
      columns: [
        "id",
        "bucket_id",
        "name",
        "owner",
        "created_at",
        "updated_at",
        "last_accessed_at",
        "metadata",
        "path_tokens",
        "version",
        "owner_id",
        "user_metadata",
        "archived_at",
        "is_delete_marker",
        "is_versioned",
      ],
    },
  ],
  // Колонки — справжня міграція Better Auth закріпленої версії у порядку
  // `ordinal_position`; імена в camelCase, бо вбудований адаптер створює
  // колонки з іменами полів. Джерела `storage.objects` у профілю немає.
  postgres: [
    {
      schema: "better_auth",
      table: "user",
      columns: [
        "id",
        "name",
        "email",
        "emailVerified",
        "image",
        "createdAt",
        "updatedAt",
        "isAnonymous",
      ],
    },
  ],
}

/**
 * Ролі API провайдера за призначенням (платформна спека §6.7, спека
 * користувачів §3): від них виконуються запити API — із сесією користувача,
 * без сесії й із сервісним ключем. Імена ролей генератори беруть лише звідси,
 * за `project.database.provider`, і обирають роль за призначенням: гранти
 * таблиць застосунку — лише ролям запиту (`RequestRolePurpose`), увесь запис
 * перебирає тільки відкликання від кожної неназваної ролі. Типовими
 * привілеями своїх схем провайдер дає
 * кожній із них `EXECUTE` на кожну нову функцію (на Supabase — `ALTER DEFAULT
 * PRIVILEGES … IN SCHEMA public`); `REVOKE … FROM PUBLIC` такий грант не
 * знімає, тож функція з обмеженим `EXECUTE` відкликає його в кожної
 * неназваної ролі поштучно. Збіг зі стеком перевіряє DB-тест членства.
 */
export interface ProviderApiRoles {
  /** Запит із сесією користувача. */
  user: string
  /** Запит без сесії. */
  anonymous: string
  /**
   * Сервісний ключ: сесії немає, RLS обходиться. `null` — профіль без
   * сервісної ролі (її просто немає в кластері, відкликати нічого).
   */
  service: string | null
}
export type ApiRolePurpose = keyof ProviderApiRoles
/**
 * Призначення ролей запиту: лише їм відкриваються таблиці й віртуальні
 * таблиці застосунку. Сервісний ключ обходить RLS, тож грант таблиці йому
 * означав би доступ повз модель прав.
 */
export type RequestRolePurpose = Exclude<ApiRolePurpose, "service">

export const PROVIDER_API_ROLES: Readonly<
  Record<DatabaseProvider, ProviderApiRoles>
> = {
  supabase: {
    user: "authenticated",
    anonymous: "anon",
    service: "service_role",
  },
  // Сервісної ролі в чистому Postgres немає: ключа в обхід RLS профіль не має.
  postgres: {
    user: "simetra_user",
    anonymous: "simetra_anon",
    service: null,
  },
}

/**
 * Login roles of the provider other than its owner role: rights maintenance
 * mode is never enabled for them, even when one owns the rights functions,
 * and plan and apply refuse to run under them. Every session of Auth,
 * Storage and Realtime connects as one of them (Realtime as
 * `supabase_admin`); PostgREST connects as `authenticator`. The pooler
 * (Supavisor) and the migrator share the owner role `postgres`, which is not
 * listed (postgres profile spec §3.3). The list is exhaustive for the pinned
 * image: a test fails on any other LOGIN role of the stack that is neither
 * listed nor excluded with a reason.
 */
export const PROVIDER_LOGIN_ROLES: Readonly<
  Record<DatabaseProvider, readonly string[]>
> = {
  supabase: [
    "authenticator",
    "pgbouncer",
    "supabase_admin",
    "supabase_auth_admin",
    "supabase_etl_admin",
    "supabase_functions_admin",
    "supabase_read_only_user",
    "supabase_replication_admin",
    "supabase_storage_admin",
  ],
  postgres: ["simetra_auth"],
}

/**
 * Роль, від якої застосовується схема на цілі (спека профілю postgres §3.1):
 * очікувана роль застосування профілю. Рантайм host-а її DSN не має.
 */
export const PROVIDER_OWNER_ROLES: Readonly<Record<DatabaseProvider, string>> =
  {
    supabase: "postgres",
    postgres: "simetra_owner",
  }

/**
 * Схеми, які створює й наповнює провайдер (платформна спека §6.9): застосунок
 * має в них лише поверхню пресету. Факт T0, бо його потребує і компілятор (T1:
 * доступність недосудного SQL, `SECURITY DEFINER` над RLS), і схема (T2) та
 * designer — один перелік замість копії по ярусах. Порядок зберігається:
 * його читає й `PROVIDER_SURFACES`.
 */
export const PROVIDER_SCHEMAS: Readonly<
  Record<DatabaseProvider, readonly string[]>
> = {
  supabase: [
    "_analytics",
    "_realtime",
    "_supavisor",
    "auth",
    "cron",
    "etl",
    "extensions",
    "graphql",
    "graphql_public",
    "information_schema",
    "net",
    "pgbouncer",
    "pgmq",
    "pgmq_public",
    "pgsodium",
    "pgsodium_masks",
    "pgtle",
    "realtime",
    "storage",
    "supabase_functions",
    "supabase_migrations",
    "vault",
  ],
  postgres: ["agent_oauth", "better_auth", "extensions", "information_schema"],
}

// Довіри до цілої схеми провайдера немає (спека прав §5.3): голова кличе лише
// поіменні функції, що читають; нова — поповнення переліку з рев'ю. Виклик
// будь-якої іншої функції схеми провайдера судиться як виконання тексту SQL.
/**
 * Provider functions that application SQL running inside a command (kind
 * module functions, subscription handlers, set and dimension functions,
 * movement query blocks) may call, as `schema.name`.
 */
export const PROVIDER_FUNCTIONS: Readonly<
  Record<DatabaseProvider, readonly string[]>
> = {
  supabase: ["auth.uid", "auth.jwt", "auth.role"],
  postgres: [],
}

// Вирази прийнятих таблиць, подання й політики кличуть функції провайдера
// поіменно (спека прав §5.3): цей перелік доповнює `PROVIDER_FUNCTIONS` лише для них,
// тож голова нових довірених функцій не дістає. Поповнення — з рев'ю.
/**
 * Provider functions that expression units (metadata expressions of adopted
 * tables, views, verbatim policy expressions) may call in addition to
 * `PROVIDER_FUNCTIONS`: `name` is `schema.name`, `extension` is the extension
 * that owns the function (the engine boundary counts a function as a member
 * only when that very extension is declared).
 */
export interface ProviderExpressionFunction {
  readonly name: string
  readonly extension: string
}

export const PROVIDER_EXPRESSION_FUNCTIONS: Readonly<
  Record<DatabaseProvider, readonly ProviderExpressionFunction[]>
> = {
  supabase: [
    { name: "extensions.gen_random_bytes", extension: "pgcrypto" },
    { name: "extensions.uuid_generate_v4", extension: "uuid-ossp" },
    // Чисті функції розширень, які кличуть тригери й умови `WHEN` прийнятого
    // SQL: рядок змінюють лише через `NEW`, побічної дії поза ним немає.
    // `triggered_change_notification` (tcn) сюди не входить: вона шле
    // `NOTIFY` поза рядком.
    { name: "extensions.moddatetime", extension: "moddatetime" },
    { name: "extensions.soundex", extension: "fuzzystrmatch" },
  ],
  // `gen_random_uuid()` — ядро Postgres, поіменного дозволу не потребує.
  postgres: [
    { name: "extensions.moddatetime", extension: "moddatetime" },
    { name: "extensions.soundex", extension: "fuzzystrmatch" },
  ],
}

/**
 * Ролі платформи за призначенням (платформна спека §6.7, спека прав §5.1):
 * на відміну від ролей API їх не дає провайдер — на базі споживача їх
 * створює designer (`simetra roles`), тож ім'я одне для всіх провайдерів.
 * Роль кластерна: її немає в бажаному SQL, і згенерований SQL нею не
 * керує — лише дає їй `EXECUTE` функцій і `USAGE` схеми.
 */
export const PLATFORM_ROLES = {
  command: "simetra_command",
  signalConsumer: "simetra_signal_consumer",
  files: "simetra_files",
} as const

/**
 * Ролі входу платформи (спека П4 §6.2): на відміну від `PLATFORM_ROLES` у
 * них входять, а права вони беруть лише через `SET ROLE` — членства
 * `INHERIT FALSE, SET TRUE`. Гранту згенерованого SQL вони не отримують
 * (`GrantPurpose` їх не знає), а режим обслуговування прав для них не
 * вмикається: рантайм не власник функцій прав (спека прав §7).
 */
export const PLATFORM_LOGIN_ROLES = {
  runtime: "simetra_runtime",
  signals: "simetra_signals",
} as const

/**
 * Ролі запиту, членом яких стає роль входу рантайму, за провайдером: профіль
 * вирішує членство даними, а не гілкою за іменем провайдера. Новий провайдер
 * додає свій рядок разом зі своїми ролями запиту.
 */
export const LOGIN_ROLE_REQUEST_PURPOSES: Readonly<
  Record<DatabaseProvider, readonly RequestRolePurpose[]>
> = { supabase: ["user", "anonymous"], postgres: ["user", "anonymous"] }

// Ім'я одне для всіх провайдерів, тож літерала поза T0 немає (спека прав §5.3).
/**
 * The session setting through which `runCommand` passes the command context;
 * its value is a JSON `CommandContext`.
 */
export const COMMAND_SETTING = "simetra.command"

/**
 * The session setting through which T3 passes the number prefix of the root
 * row of a phase; the numbering trigger reads it.
 */
export const NUMBER_PREFIX_SETTING = "simetra.number_prefix"

/**
 * The transaction setting where the totals trigger records the key codes its
 * movements touched, per register and recorder: the text of a JSON object
 * `{"<registerId>:<recorder_type>:<recorder_id>": [<key code>, …]}`.
 */
export const TOUCHED_KEYS_SETTING = "simetra.touched_keys"

/** The session setting for platform rights maintenance. */
export const RIGHTS_MAINTENANCE_SETTING = "simetra.rights_maintenance"

/**
 * The session setting that carries the request claims: the platform layer
 * reads the current user's subject (`sub`) from it.
 */
export const SESSION_CLAIMS_SETTING = "request.jwt.claims"

// `session_replication_role = replica` вимикає тригери платформи (носії,
// ефекти, механіка, RI), а в сесії пулу — і для чужих команд (спека прав §5.3).
// Підміна будь-якого з них посеред оператора команди змінила б, кого й що
// бачать політики запису (спека прав §5.3): claims визначають користувача,
// а `RESET ROLE` вийшов би з ролі команд. Простори імен, а не окремі імена:
// наступне налаштування платформи чи стара форма `request.jwt.claim.*` не
// стають новою дірою.
/**
 * The namespace of the platform's own session settings: the command context
 * and every later platform setting.
 */
export const PLATFORM_SETTING_PREFIX = "simetra."

// `search_path`: definer-функція застосунку з порожнім шляхом пошуку, що змінила
// його в тілі, кликала б функцію платформи без схеми повз `checkPlatformCalls`,
// який судить лише кваліфікований `simetra.*` (спека прав §5.3). Опція оболонки
// `CREATE … SET search_path = ''` — не запис: її судить `closed-forms`.
/**
 * Session settings that application SQL must never change: name prefixes
 * (case-insensitive) and exact names.
 */
export const PROTECTED_SESSION_SETTINGS = {
  prefixes: [PLATFORM_SETTING_PREFIX, "request.jwt."],
  names: [
    "role",
    "session_authorization",
    "session_replication_role",
    "search_path",
  ],
} as const

// Голова читає налаштування сесії лише за точною назвою (ADR-0094 п. 2):
// префікс `request.jwt.` пропустив би `request.jwt.claim.sub` старої форми
// PostgREST чи будь-яке ім'я, яке поставив клієнт. Назв `simetra.*` тут
// немає, доки їх не читає функція ідентичності платформи: контекст команди
// (`COMMAND_SETTING`) голові не призначений.
/**
 * Session settings that the SQL of a head may read with `current_setting`:
 * exact, case-sensitive names, not prefixes.
 */
export const HEAD_READABLE_SETTINGS: readonly string[] = [
  SESSION_CLAIMS_SETTING,
]

// Одне джерело для двох споживачів: оболонка кореня голови (T1, спека
// декларацій функцій §5.8) і закріплені налаштування кроків даних промоції
// (T2 `DATA_SETTINGS`, спека промоції §7.2). Обидва мусять читати й писати
// значення однаково незалежно від сесії клієнта, тож і набір, і значення
// спільні; повноту проти `pg_settings` тримає DB-тест
// обох профілів поруч із `packages/simetra/test/db/head-settings.support.ts`.
// Налаштувань-заглушок модулів (`plpgsql.*`) тут немає: у `SET` функції їх
// приймає лише суперкористувач, поки модуль не завантажено. `search_path` сюди не
// входить: його кожен споживач ставить своїм правилом.
/**
 * Session settings that change how values are parsed, computed or rendered
 * as text, with the neutral value the platform pins them to wherever a
 * result must not depend on the client's session.
 */
export const PINNED_SESSION_SETTINGS: readonly {
  name: string
  value: string
}[] = [
  // Приведення `timestamptz` до дати, часу й тексту.
  { name: "TimeZone", value: "UTC" },
  // Порядок полів при розборі дати з тексту й форма дати в тексті.
  { name: "DateStyle", value: "ISO, MDY" },
  // Текстова форма інтервалу.
  { name: "IntervalStyle", value: "postgres" },
  // Текстова форма `real` і `double precision`.
  { name: "extra_float_digits", value: "1" },
  // Текстова форма `bytea`.
  { name: "bytea_output", value: "hex" },
  // Розбір і текстова форма `money`.
  { name: "lc_monetary", value: "C" },
  // Роздільники чисел у `to_char`/`to_number`.
  { name: "lc_numeric", value: "C" },
  // Назви місяців і днів у `to_char`.
  { name: "lc_time", value: "C" },
  // Які скорочення поясів розпізнає розбір часу.
  { name: "timezone_abbreviations", value: "Default" },
  // Зміст зворотної скісної риски в рядкових літералах.
  { name: "standard_conforming_strings", value: "on" },
  // Чи `NULL` без лапок у тексті масиву є порожнім значенням.
  { name: "array_nulls", value: "on" },
  // `x = NULL` лишається `NULL`, а не стає `x IS NULL`.
  { name: "transform_null_equals", value: "off" },
  // Лапки в іменах `quote_ident`, `format('%I')` і тексту `regclass`.
  { name: "quote_all_identifiers", value: "off" },
  // Розбір тексту в `xml`.
  { name: "xmloption", value: "content" },
  // Кодування двійкових значень у функціях XML.
  { name: "xmlbinary", value: "base64" },
  // Конфігурація текстового пошуку без явного аргументу.
  { name: "default_text_search_config", value: "pg_catalog.simple" },
  // Межа кількості рядків пошуку за індексом GIN: інакше результат неповний.
  { name: "gin_fuzzy_search_limit", value: "0" },
]

/** The command context: the action, the root object's label and the root row's UUID. */
export interface CommandContext {
  /** A word of the action vocabulary or the UUID of a custom action. */
  action: string
  object: string
  root: string
}
/**
 * Ключі `PLATFORM_ROLES`, що не є призначеннями гранту: права `signalConsumer`
 * (outbox) і `files` (функції сховища файлів) пише власний генератор явним
 * `GRANT`, тож декларація застосунку їх не адресує. Одна стала для типу
 * `PlatformRolePurpose` і фільтра `callersOfRole`.
 */
export const PLATFORM_ROLES_NOT_PURPOSES = ["signalConsumer", "files"] as const

/**
 * Призначення гранту згенерованого SQL серед ролей платформи — лише роль
 * команд: вона виконує функції прав і команди, DML таблиць виду не має. Група
 * споживача сигналів (`signalConsumer`) призначенням не є: її права — лише на
 * outbox, і дає їх власний блок грантів outbox, а не `executeGrants`.
 */
export type PlatformRolePurpose = Exclude<
  keyof typeof PLATFORM_ROLES,
  (typeof PLATFORM_ROLES_NOT_PURPOSES)[number]
>
/** Отримувач гранту згенерованого SQL: роль API провайдера чи платформи. */
export type GrantPurpose = ApiRolePurpose | PlatformRolePurpose

/**
 * Звідки береться відображуване ім'я нового користувача: колонка таблиці
 * облікових записів або ключ JSON-колонки метаданих.
 */
export type IdentityNameSource =
  { column: string } | { json: string; key: string }

/**
 * Таблиця облікових записів провайдера ідентичності для тригерної провізії
 * (спека користувачів §5): SQL провізії й недійсності платформа генерує один
 * загальний над цими фактами, тож новий провайдер — новий запис даних, а не
 * новий SQL. Ключ облікового запису — uuid: він і `subject` (як текст), і
 * `id` рядка «Користувачі» (С8).
 */
export interface IdentitySource {
  table: { schema: string; name: string }
  keyColumn: string
  /** Джерела найменування за пріоритетом; порожні значення пропускаються. */
  nameSources: readonly IdentityNameSource[]
  /** Ознака анонімного входу: такі облікові записи не провізуються. */
  anonymousColumn?: string
  /** М'яке видалення облікового запису: ненульове значення — недійсність. */
  deletedAtColumn?: string
  /** Значення `simetra.identities.provider` для цього провайдера. */
  providerKey: string
  /**
   * Чи `sub` сесії — і є id користувача (С8): лише тоді права без
   * «Користувачів» можливі з прийнятим джерелом членства (спека прав §4.6),
   * бо колонка користувача джерела зіставляється з `sub` напряму.
   */
  subjectIsUserId: boolean
  /**
   * Claim анонімної сесії провайдера (значення `true`); `null` — анонімних
   * сесій у провайдера немає. Без «Користувачів» провізії, що відкидає
   * анонімний вхід за `anonymousColumn`, немає, тож такий вхід відкидає сама
   * функція поточного користувача за цим claim. Факт обов'язковий: пропущений
   * claim тихо дав би анонімній сесії права `everyUser` (fail-open), тож новий
   * провайдер мусить відповісти на це явно.
   */
  anonymousClaim: string | null
}

/**
 * Факти провайдера ідентичності за пресетом бази. Колонки — факт образу
 * провайдера: їх наявність на стеку перевіряє DB-тест, а лежання таблиці на
 * поверхні тригерів пресету — тест T2 (T0 його не імпортує).
 *
 * Чого `IdentitySource` не виражає — межа, яку другий провайдер перевіряє
 * першою, бо платформний шар вважає це спільним для всіх:
 * - контракт сесії: `current_setting(SESSION_CLAIMS_SETTING)` і claim `sub`
 *   у ньому (функція поточного користувача);
 * - правило С8: ключ облікового запису — uuid, він же `id` користувача, а
 *   `subject` — цей ключ як `::text`;
 * - імена ролей API — окремий факт T0, `PROVIDER_API_ROLES` вище;
 * - фіксовані імена функцій і тригерів шару (`simetra.current_user_id`,
 *   `simetra.provision_user`, `simetra_provision_user` тощо) — у генераторі
 *   T1, не в даних провайдера.
 */
export const PROVIDER_IDENTITY_SOURCES: Readonly<
  Record<DatabaseProvider, IdentitySource>
> = {
  supabase: {
    table: { schema: "auth", name: "users" },
    keyColumn: "id",
    nameSources: [
      { json: "raw_user_meta_data", key: "full_name" },
      { json: "raw_user_meta_data", key: "name" },
      { column: "email" },
    ],
    anonymousColumn: "is_anonymous",
    deletedAtColumn: "deleted_at",
    providerKey: "supabase",
    subjectIsUserId: true,
    anonymousClaim: "is_anonymous",
  },
  // Better Auth видаляє обліковий запис фізично, тож `deletedAtColumn` немає;
  // колонка `isAnonymous` — від плагіна `anonymous` (спека профілю §4.1).
  postgres: {
    table: { schema: "better_auth", name: "user" },
    keyColumn: "id",
    nameSources: [{ column: "name" }, { column: "email" }],
    anonymousColumn: "isAnonymous",
    providerKey: "better-auth",
    subjectIsUserId: true,
    anonymousClaim: "is_anonymous",
  },
}

/** Призначення ролі входу платформи (ключ `PLATFORM_LOGIN_ROLES`). */
export type PlatformLoginPurpose = keyof typeof PLATFORM_LOGIN_ROLES

/**
 * Дозволені батьки кожної ролі входу платформи (спека профілю postgres §3.1):
 * `command` — роль команд, `request` — ролі запиту профілю за
 * `LOGIN_ROLE_REQUEST_PURPOSES`, `signalConsumer` — група споживача сигналів,
 * `files` — роль сховища файлів (`file_attach`).
 * Гейт ролей звіряє кожну роль входу за її рядком, а не за спільною
 * множиною: інакше роль входу сигналів з членством у ролі команд пройшла б
 * гейт, і витік DSN споживача дав би роль команд.
 */
export const LOGIN_ROLE_PARENTS: Readonly<
  Record<
    PlatformLoginPurpose,
    readonly ("command" | "request" | "signalConsumer" | "files")[]
  >
> = { runtime: ["command", "files", "request"], signals: ["signalConsumer"] }

/**
 * Налаштування ролі входу (`ALTER ROLE … SET`): Centrifugo не вміє `SET ROLE`,
 * тож групу споживача ставить налаштування `role` — воно діє з першого
 * оператора сесії (спека профілю postgres §3.1). Ролі без рядка налаштувань
 * не мають.
 */
export const LOGIN_ROLE_SETTINGS: Readonly<
  Partial<Record<PlatformLoginPurpose, Readonly<{ role: string }>>>
> = { signals: { role: PLATFORM_ROLES.signalConsumer } }

/** Імена ролей-батьків ролі входу для профілю: за `LOGIN_ROLE_PARENTS`. */
export function loginRoleParentNames(
  purpose: PlatformLoginPurpose,
  provider: DatabaseProvider
): readonly string[] {
  return LOGIN_ROLE_PARENTS[purpose].flatMap((parent) => {
    if (parent === "command") return [PLATFORM_ROLES.command]
    if (parent === "signalConsumer") return [PLATFORM_ROLES.signalConsumer]
    if (parent === "files") return [PLATFORM_ROLES.files]
    return LOGIN_ROLE_REQUEST_PURPOSES[provider].map(
      (request) => PROVIDER_API_ROLES[provider][request]
    )
  })
}

/** Вид списку, який є завжди й не оголошується (спека UI-1 §5.1). */
export const BUILT_IN_LIST_VIEW = "table"

const interfaceSchema = z.strictObject({
  handlers: z.array(codeNameSchema).default([]).meta({
    description: "Client handlers that interface commands may name.",
  }),
  listViews: z
    .array(codeNameSchema)
    .default([])
    .meta({
      description: `List views of the application; the built-in "${BUILT_IN_LIST_VIEW}" view is always allowed and is not declared.`,
    }),
  pages: z.array(codeNameSchema).default([]).meta({
    description: "Pages that subsystems may name.",
  }),
})

/** Повтор імені в масиві й оголошений вбудований вид `table` — одне правило. */
function refineInterfaceNames(
  declared: z.infer<typeof interfaceSchema> | undefined,
  ctx: z.RefinementCtx
): void {
  if (declared === undefined) return
  for (const key of ["handlers", "listViews", "pages"] as const) {
    const seen = new Set<string>()
    declared[key].forEach((name, index) => {
      const builtIn = key === "listViews" && name === BUILT_IN_LIST_VIEW
      if (!builtIn && !seen.has(name)) {
        seen.add(name)
        return
      }
      ctx.addIssue({
        code: "custom",
        message: builtIn
          ? `List view "${name}" is built in and is not declared`
          : `Name "${name}" is declared twice in interface.${key}`,
        path: ["interface", key, index],
        params: {
          rule: "interface.name-duplicate" satisfies SchemaRule,
          name,
          expected: builtIn ? "built-in" : "unique",
        },
      })
    })
  }
}

/** Файл проєкту: ідентичність, правила іменування й часовий пояс застосунку. */
export const projectSchema = z
  .strictObject({
    $schema: z.string().optional().meta({
      description: "Editor hint: path to the JSON Schema of this file.",
    }),
    name: z.string().meta({ description: "Application name." }),
    title: localizedStringSchema.optional().meta({
      description: "Human-readable title of the application.",
    }),
    defaultLocale: z
      .enum(["uk", "en"])
      .default("uk")
      .meta({ description: "Locale used when none is requested." }),
    /**
     * Основна мова даних (Р-B2-6): код довідника «Мови» з основним рядком.
     * Окрема від `defaultLocale` (мова інтерфейсу, ADR-0113); призначається
     * раз (`ASSIGNED_ONCE`).
     */
    primaryDataLanguage: z
      .string()
      .regex(new RegExp(LANGUAGE_CODE_PATTERN))
      .optional()
      .meta({
        description:
          "Primary data language: code of the primary row of the languages catalog. Assigned once.",
      }),
    defaultSchema: appSchemaNameSchema.default("public").meta({
      description: "PostgreSQL schema for objects that declare none.",
    }),
    // Без дефолту Zod: тихий дефолт сховав би від застосунку рішення, на якому
    // стоїть межа керування базою. Дефолт існує лише на межі `introspect`.
    database: z
      .strictObject({
        provider: z.enum(DATABASE_PROVIDERS).meta({
          description:
            "Database provider preset that defines the management boundary.",
        }),
      })
      .meta({ description: "Database of the application." }),
    naming: z
      .strictObject({
        attributeCase: z.enum(ATTRIBUTE_CASES).default("camelCase").meta({
          description: "Casing style of logical attribute names.",
        }),
      })
      .default({ attributeCase: "camelCase" })
      .meta({ description: "Naming rules of the application." }),
    /**
     * IANA-пояс, у якому платформа визначає день, місяць, квартал і рік
     * моменту (спека П2 §3). Існування імені перевіряє компілятор
     * (`project.timezone-unknown`) за переліком поясів рушія.
     */
    timezone: z.string().min(1).default("UTC").meta({
      description:
        "IANA time zone in which the platform determines day, month, quarter and year.",
    }),
    // Самореєстрація — рішення застосунку (D5, Р-D5-8): host при відкритій
    // реєстрації перевіряє цей прапорець у каталозі рантайму. Без дефолту:
    // дефолт потрапив би в канонічний знімок і змінив хеш кожного проєкту;
    // відсутнє значення означає false.
    selfSignUp: z.boolean().optional().meta({
      description:
        "Whether users may register themselves; enables the self sign-up warning and host start check.",
    }),
    // Без дефолту, як `selfSignUp`: дефолт ліг би в канонічний знімок і змінив
    // хеш кожного проєкту без запрошень (спека запрошень §1). Строк компілятор
    // кладе літералом у тіло функції видачі.
    invitations: z
      .strictObject({
        expiresInHours: z.number().int().min(1).max(8760).meta({
          description:
            "Hours an invitation secret stays valid after it is issued, 1 to 8760.",
        }),
      })
      .optional()
      .meta({
        description:
          "Invitations to scope kinds with a membership catalog and system role assignments; absent — no invitations.",
      }),
    // Без дефолту, як `invitations`: дефолт ліг би в канонічний знімок і змінив
    // хеш кожного проєкту. Налаштування лише валідується тут; строки ключів
    // читають функції ключів (спека ключів §5.3).
    principals: z
      .strictObject({
        keyExpiresInDays: z.number().int().min(1).max(3650).meta({
          description:
            "Days a permanent principal key stays valid after it is issued, 1 to 3650.",
        }),
        entryKeyExpiresInHours: z.number().int().min(1).max(168).meta({
          description:
            "Hours an entry key stays valid after it is issued, 1 to 168.",
        }),
      })
      .optional()
      .meta({
        description:
          "Service users (machine principals and system executors) with provisioning and keys; absent — none.",
      }),
    // Прийняття попередження самореєстрації (спека публічної частини §5.5):
    // автор перелічує те, що свідомо відкрив будь-кому, і попередження
    // називає лише решту. Посилання — іменами, як усюди у файлах; компілятор
    // резолвить їх в id, тож `rename` їх переписує. Без дефолту: поле
    // необов'язкове, а «не приймали» — інша поведінка попередження, ніж
    // «порожній перелік». У знімок моделі воно не входить (`canonical.ts`).
    selfSignUpAccepted: z
      .strictObject({
        objects: z
          .array(
            z.strictObject({
              object: metadataRefSchema.meta({
                description:
                  "Object with publicRead authenticated accepted as open to anyone.",
              }),
              // Форма — частина відкритості: умовна відкриває лише
              // опубліковані рядки, і зняття умови — нова відкритість.
              published: z.literal(true).optional().meta({
                description:
                  "Accept only the published rows (the conditional publicRead); without it every row is accepted.",
              }),
            })
          )
          .default([])
          .meta({
            description:
              "Objects accepted as open to every signed-in user (publicRead authenticated).",
          }),
        grants: z
          .array(
            z.strictObject({
              role: metadataRefSchema.meta({
                description: "Role of the everyUser level.",
              }),
              object: metadataRefSchema.meta({
                description: "Object of the grant.",
              }),
              actions: z.array(elementNameSchema).min(1).meta({
                description:
                  "Accepted actions: standard words or custom action names.",
              }),
              // Обсяг — частина відкритості: `own` → `any` відкриває більше,
              // тож прийняття одного обсягу іншого не покриває.
              extent: extentSchema,
            })
          )
          .default([])
          .meta({
            description:
              "Grants of everyUser roles accepted as open to anyone.",
          }),
      })
      .optional()
      .meta({
        description:
          "What the self sign-up warning no longer reports: it names only objects and grants open to anyone that are not listed here.",
      }),
    // Без дефолту, як `invitations`: дефолт ліг би в канонічний знімок і змінив
    // хеш кожного проєкту без оголошень інтерфейсу.
    interface: interfaceSchema.optional().meta({
      description:
        "Names of the client code the application declares: handlers, list views and pages.",
    }),
    scopeKinds: z.array(scopeKindSchema).default([]).meta({
      description:
        "Scope kinds of the application; leave empty for a single-tenant application.",
    }),
    accessDimensions: z.array(accessDimensionSchema).default([]).meta({
      description:
        "Access dimensions of the application: value catalogs that grants may restrict rows by.",
    }),
    // Джерела припускають С8 (id користувача = sub): провайдер поки один — Supabase; другий провайдер введе факт пресету й перевірку.
    membershipSources: z.array(membershipSourceSchema).default([]).meta({
      description:
        "Adopted tables that hold the membership of a scope kind instead of a membership catalog.",
    }),
    assignmentSources: z.array(assignmentSourceSchema).default([]).meta({
      description: "Adopted tables that hold role assignments of one level.",
    }),
    // Бакет — ключ політик сховища провайдера; сам бакет створює провайдер,
    // а тут лише декларація, за якою П3 генерує політики за скоупом.
    storageBuckets: z
      .array(
        z.strictObject({
          bucket: z.string().min(1).meta({
            description: "Name of the provider storage bucket.",
          }),
          scopeKind: elementNameSchema.meta({
            description:
              "Name of the project scope kind that scopes access to the bucket.",
          }),
        })
      )
      .default([])
      .meta({
        description:
          "Provider storage buckets whose access policies follow a scope kind.",
      }),
  })
  .superRefine((project, ctx) => {
    refineInterfaceNames(project.interface, ctx)
    project.scopeKinds.forEach((kind, index) => {
      // `none` — значення `scope` об'єкта «поза скоупом»; вид з таким іменем
      // зробив би його неоднозначним.
      if (kind.name === NO_SCOPE) {
        ctx.addIssue({
          code: "custom",
          message: `Scope kind name "${NO_SCOPE}" is reserved`,
          path: ["scopeKinds", index, "name"],
          params: { rule: "scope.name-reserved" satisfies SchemaRule },
        })
      }
    })
  })

export type Project = z.infer<typeof projectSchema>
