/**
 * Відмови ядра (`docs/architecture/server-command.md` «Помилки»): `MESSAGE` —
 * код, `DETAIL` — причина чи ключ; даних рядка відмова не несе. Єдине джерело
 * для генераторів SQL (T1) і рантайму команд (T3): T3 не імпортує T1.
 */
export const COMMAND_CORE_ERRORS = {
  // Решта `DETAIL` `22023` — фізична колонка, яку T3 перекладає в шлях
  // каталогу; ці причини називають аргумент чи гілку ядра замість колонки.
  invalid: {
    errcode: "22023",
    message: "command.invalid",
    create: "create",
    item: "p_item",
    // Водночас префікс протоколу `tabular.<таблиця>[.<колонка>]`: ТЧ і її
    // колонку `DETAIL` називає під ним.
    tabular: "tabular",
    expectedVersion: "p_expected_version",
    expectedValues: "p_expected_values",
    mark: "p_mark",
    // `<t>_lock`: дія, якої об'єкт не має, і зміна без переліку колонок входу.
    action: "p_action",
    keys: "p_keys",
    predefined: "predefined",
    // `publish` позначеного рядка (Р-D1-10): позначений не публікується.
    marked: "marked",
    // Рядок членства творця кореня
    // (`docs/architecture/rights-administration.md` «Id кореня й
    // `creatorMember`»): сам аргумент і префікс протоколу
    // `creatorMember.<колонка>`.
    creatorMember: "creatorMember",
    // Тригер стану мови (Р-B2-4): незмінні колонки, переходи стану, видалення.
    languageState: "language-state",
    // Тригер формату тіла (#1405): `format` нижчий за збережений чи його немає.
    formatOlder: "format-older",
    // Перелік цілей позначки: їх більше, ніж лишилося фаз транзакції.
    subordinatesTooMany: "subordinates-too-many",
    // Ядро набору записів: сам аргумент і префікс протоколу
    // `filter.<колонка>`, `records.<i>[.<колонка>]`, `expected.<i>[.<колонка>]`
    // (`i` — з нуля, у порядку входу).
    filter: "filter",
    records: "records",
    expected: "expected",
    mode: "mode",
  },
  // Провізія нової ідентичності до наявного недійсного користувача (спека
  // користувачів §5): `errcode` класу платформи, який визнає `sqlstateOf`.
  userInvalid: {
    errcode: "SF002",
    message: "user.invalid",
    provision: "provision",
  },
  context: {
    errcode: "42501",
    message: "command.context",
    detail: "phase",
    missing: "missing",
    malformed: "malformed",
    unknownAction: "unknown-action",
  },
  forbidden: {
    errcode: "42501",
    message: "command.forbidden",
    noRight: "no-right",
    newCarrier: "new-carrier",
    effect: "effect",
    // Причини запобіжників прав (`docs/architecture/rights-administration.md`
    // «Запобіжники на COMMIT»): відмови на `COMMIT`.
    rightsContext: "rights-context",
    escalation: "escalation",
    deltaDomain: "delta-domain",
    roleInUse: "role-in-use",
    lastFullAccess: "last-full-access",
    maxHolders: "max-holders",
    // Підлеглий рядок позначки невидимий чи без права. Окремо від `no-right`:
    // право на корінь є, а про ціль відмова каже лише, що вона існує.
    subordinate: "subordinate",
    // Відмова запобіжника агента (`docs/architecture/application-sql.md`
    // «Голови»): обробник об'єкта читає прийняту таблицю, якої сесія з `act` не
    // бачить. Єдина причина, що називає об'єкт: його дає `TABLE` помилки.
    handlerReadsAdopted: "handler-reads-adopted",
    // Ядро набору записів: право звірено, а DML запису не торкнувся — його
    // пропустив обробник підписки, або мить тому запис замінили чи право на
    // нього відкликали. Хто кличе, має перечитати запис і повторити.
    skipped: "skipped",
  },
  // Паралельна зміна запису регістра між читанням і `DML` ядра: оболонка
  // команди повторює всю транзакцію за кодом, `MESSAGE` лише називає місце.
  recordSetRace: {
    errcode: "40001",
    message: "register-write.race",
  },
  // Видача запрошення (спека запрошень §4): рядок учасника вже не очікує —
  // користувач заповнений чи рядок позначено. Свій `MESSAGE` під `P0001`:
  // T3 мапить його окремою гілкою, а доти він — `command.internal`.
  invitationNotPending: {
    errcode: "P0001",
    message: "invitation.not-pending",
  },
  // Провізія службового користувача (спека М9 §5.2, крок 2 ядра): та сама
  // форма, що в запрошення, — свій `MESSAGE` під `P0001`.
  principalNotPending: {
    errcode: "P0001",
    message: "principal.not-pending",
  },
  // Функції ключів принципала (спека ключів §5.3): та сама форма. Невдалий
  // вхід і сесія відмов не кидають — повертають `NULL`, і T3 дає
  // `principal.invalid-key` без коду бази.
  principalNotMachine: {
    errcode: "P0001",
    message: "principal.not-machine",
  },
  principalKeyLimit: {
    errcode: "P0001",
    message: "principal.key-limit",
  },
  principalOwnSessionKey: {
    errcode: "P0001",
    message: "principal.own-session-key",
  },
  // Сесія без дійсного користувача посеред транзакції (спека ключів §5.3):
  // ключ сесії помер, поки функція ключів чекала на замку принципала. Та
  // сама форма, що в `principal.*`; T3 мапить її в `command.unauthenticated`.
  unauthenticated: {
    errcode: "P0001",
    message: "command.unauthenticated",
  },
  // Відмова проведеного документа (`docs/architecture/posting.md` «Незмінність
  // проведеного», «Ядро документа»): `mark_deletion` на рядку зі станом
  // «проведено»; оболонка проведення ділить пару з `post` і тригером
  // незмінності. `P0001` — той самий `errcode`, що й `command.conflict`, тож T3
  // мапить пару окремою гілкою до `switch` за кодом і повідомленням разом.
  posted: {
    errcode: "P0001",
    message: "document.posted",
    reason: "posted",
  },
  // Відмови станів ядер `post` і `unpost` (проведення «Ядра проведення»): та
  // сама форма й `errcode`, що в `posted`; T3 мапить їх у `command.invalid`
  // з `reason`.
  notPosted: {
    errcode: "P0001",
    message: "document.not-posted",
    reason: "not-posted",
  },
  deletionMarked: {
    errcode: "P0001",
    message: "document.deletion-marked",
    reason: "deletion-marked",
  },
  // Правила групи довідника (`docs/architecture/write-core.md` «Ієрархія»):
  // тригери й ядро кидають пару з `TABLE` і `COLUMN`, а T3 мапить її в
  // `command.invalid` з `reason` і шляхом. Значення власного реквізиту, яке
  // поставив SQL застосунку, ловить `CHECK`, а не ця пара.
  folderFixed: {
    errcode: "P0001",
    message: "folder.fixed",
  },
  folderParent: {
    errcode: "P0001",
    message: "folder.parent",
  },
  folderLines: {
    errcode: "P0001",
    message: "folder.lines",
  },
  folderAttribute: {
    errcode: "P0001",
    message: "folder.attribute",
  },
  // Обов'язковий реквізит елемента довідника з групами: справжній `23502` з
  // `TABLE` і `COLUMN`, хоч колонка nullable, — та сама відмова, що й у
  // довідника без груп.
  requiredForItem: {
    errcode: "23502",
    message: "folder.item-required",
  },
  // Обов'язковий при проведенні реквізит шапки чи рядка ТЧ (проведення «Ядра проведення»): справжній
  // `23502` з `TABLE` і `COLUMN`, як у відмови сховища, тож наявна гілка
  // мапінгу `23502` бачить таблицю й колонку; `DETAIL` — номер рядка ТЧ, у шапки його немає.
  requiredOnPost: {
    errcode: "23502",
    message: "document.required-on-post",
  },
  // Посилання не відповідає `choice` реквізиту (§5.6 спеки серверного
  // життєвого циклу): `TABLE` і `COLUMN` дають реквізит, `DETAIL` — номер рядка ТЧ.
  choiceMismatch: {
    errcode: "P0001",
    message: "choice.mismatch",
  },
  conflict: {
    errcode: "P0001",
    message: "command.conflict",
    version: "version",
    exists: "exists",
    // CAS за полями (`docs/architecture/write-core.md` «Зміна шапки»): `HINT` —
    // поточна версія, перелік полів відмова не несе.
    fields: "fields",
  },
} as const

/**
 * Відмови нумерації (`docs/architecture/numbering.md` «Тригери нумерації»):
 * тригер призначення номера кидає `errcode` з `MESSAGE`, а T3 мапить його в
 * `command.invalid` з `reason`. Одна константа для генератора тригера (T1) і
 * мапінгу (T3).
 */
export const NUMBERING_ERRORS = {
  errcode: "22023",
  overflow: { message: "numbering.overflow", reason: "number-overflow" },
  prefix: { message: "numbering.prefix", reason: "number-prefix" },
} as const

/**
 * Відмова функцій запобіжника `simetra.rights_require` і
 * `simetra.rights_require_scope` (спека декларацій функцій §5.2): одна для
 * невідомої пари, відсутнього права, відсутнього рядка і `NULL`.
 */
export const RIGHTS_REQUIRE_ERROR = {
  errcode: "42501",
  message: "rights.forbidden",
  noRight: "no-right",
} as const

/**
 * The invitation acceptance function in the `simetra` schema (invitations
 * spec §5): T1 generates it, T3 calls it from `acceptInvitation`.
 */
export const INVITATION_ACCEPT_FUNCTION_NAME = "invitation_accept"

/**
 * The principal key functions in the `simetra` schema that T3 calls by name
 * (principal keys spec §5.3, §5.4): T1 generates them only with
 * `principals`; the issue and revoke functions come from the runtime catalog.
 */
export const PRINCIPAL_ENROLL_FUNCTION_NAME = "principal_enroll"
export const PRINCIPAL_SESSION_FUNCTION_NAME = "principal_session"
export const PRINCIPAL_KEYS_OF_FUNCTION_NAME = "principal_keys_of"

/**
 * Тригер ієрархії відмовляє поза `READ COMMITTED`
 * (`docs/architecture/write-core.md` «Ієрархія»).
 */
export const HIERARCHY_ISOLATION_ERROR = {
  errcode: "0A000",
  message: "hierarchy.isolation",
} as const

/**
 * Перелік цілей позначки (`<t>_mark_targets`) відмовляє поза
 * `READ COMMITTED`: другий обхід після замка мусить бачити закомічене.
 */
export const MARK_TARGETS_ISOLATION_ERROR = {
  errcode: "0A000",
  message: "mark-targets.isolation",
} as const

/**
 * Функції ключів принципала, що пишуть ключі (`principal_key_put`,
 * `principal_key_revoke`, `principal_enroll`), відмовляють поза
 * `READ COMMITTED` (спека ключів §5.3): замок принципала серіалізує їх лише
 * тоді, коли оператор після замка бачить закомічене відкликання чи
 * перев'язку.
 */
export const PRINCIPAL_KEY_ISOLATION_ERROR = {
  errcode: "0A000",
  message: "principal-key.isolation",
} as const

/**
 * Читання для контролю залишку відмовляє поза `READ COMMITTED` (проведення
 * «Події й читання для контролю»): знімок транзакції не бачив би закоміченого
 * до замка.
 */
export const BALANCE_CHECK_ISOLATION_ERROR = {
  errcode: "0A000",
  message: "balance-check.isolation",
} as const

/**
 * Тригер моменту документа відмовляє поза `READ COMMITTED`, коли час обирає за
 * іншими документами дня: останній з них мусить бути закомічений і видний
 * після замка, інакше два документи дістали б однаковий час.
 */
export const DOCUMENT_MOMENT_ISOLATION_ERROR = {
  errcode: "0A000",
  message: "document-moment.isolation",
} as const

/**
 * Ядро набору записів регістра відмовляє поза `READ COMMITTED`: заміна після
 * замка набору мусить бачити закомічене попередньою.
 */
export const REGISTER_WRITE_ISOLATION_ERROR = {
  errcode: "0A000",
  message: "register-write.isolation",
} as const

/**
 * Типи, які ядро віддає текстом, щоб `jsonb` не округлив їх
 * (`docs/architecture/write-core.md` «Зміна шапки»): `numeric` і `bigint`, у
 * тому числі з модифікатором та масивом.
 */
const TEXT_ENCODED_TYPE = /^(bigint|numeric)(\(.*\))?(\[\])?$/

export function isTextEncodedType(pgType: string): boolean {
  return TEXT_ENCODED_TYPE.test(pgType)
}

/** Функція поточного користувача схеми платформи. */
export const CURRENT_USER_FUNCTION_NAME = "current_user_id"

/** Функція хеша застосованого знімка (схема — `PLATFORM_SCHEMA`). */
export const APPLIED_SNAPSHOT_HASH_FUNCTION_NAME = "applied_snapshot_hash"

/**
 * Функція застосованого каталогу рантайму (схема — `PLATFORM_SCHEMA`): `jsonb`
 * `{"catalog": …}` з рядка marker, `NULL` без рядка.
 */
export const APPLIED_RUNTIME_CATALOG_FUNCTION_NAME = "applied_runtime_catalog"

/** Функція епохи версій рядків бази (схема — `PLATFORM_SCHEMA`). */
export const ROW_VERSION_EPOCH_FUNCTION_NAME = "row_version_epoch"

/** UUID without a scope: the channel and the holder key of an unscoped object. */
export const ZERO_UUID = "00000000-0000-0000-0000-000000000000"
