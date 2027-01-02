import {
  BATCH_MAX,
  FILTER_OPERATORS,
  ORDER_BY_MAX,
  REPORT_COMPUTED_FIELDS_MAX,
  REPORT_COMPUTED_OF_MAX,
  REPORT_CROSSINGS_MAX,
  REPORT_DEPTH_MAX,
  REPORT_LEAVES_MAX,
  REPORT_PARTS_MAX,
  REPORT_PATH_MAX,
  REPORT_PERIOD_STEPS,
  REPORT_SCALE_MAX,
  SUM_MAX,
  OPERATOR_REASONS,
  PLATFORM_SCHEMA,
  PROVIDER_IDENTITY_SOURCES,
  quoteIdent,
} from "simetra/model"
import type {
  Diagnostic,
  DiagnosticParams,
  FillProblem,
  RuleCode,
} from "./diagnostics"
import type { CommandContextWrite } from "./sql/command-context"
import type { DefinerReadsForm } from "./sql/definer-reads"
import type { PolicyFunctionReason } from "./sql/policy-functions"
import { outlivesAdvice } from "./sql/builtin-exclusions"
import type { HeadConstruct } from "./sql/query-shape"

/**
 * Виходи `plan.foreign-function-executable` за параметром групи, у порядку
 * порад; після тексту йде значення параметра — готові команди чи назви.
 */
const FOREIGN_EXECUTE_EXITS: readonly {
  param: string
  text: string
}[] = [
  {
    param: "public",
    text: "For a right through PUBLIC, first grant it to the role of the program that needs the function, then revoke it",
  },
  {
    param: "grants",
    text: "For a right through a grant, revoke that grant. If Postgres answers that dependent privileges exist, the role passed the right on: first grant EXECUTE, as the owner of the function, to every role that got the right from it, also through another role, but not to a role listed above; then run the REVOKE with CASCADE",
  },
  {
    param: "memberships",
    text: "For a right through a membership, revoke its INHERIT option, as its grantor or a superuser; the membership itself stays",
  },
  {
    param: "owners",
    text: "Where the role owns the function, a superuser gives it another owner: not a role listed above, without SUPERUSER and BYPASSRLS; do not make a listed role a member of it. Do not revoke EXECUTE from the owner, or it can no longer replace its function",
  },
  {
    param: "definers",
    text: "These functions are SECURITY DEFINER: with a new owner they run with the rights of that owner",
  },
  {
    param: "superusers",
    text: "A superuser can execute everything, and REVOKE does not change that. Apply as a role without SUPERUSER and make it the owner of the objects of the folder instead of",
  },
  {
    param: "underived",
    text: "The platform could not tell where the right comes from. Move the functions the compiler accepts into the folder and report it, this is a defect of the platform",
  },
  {
    param: "ranges",
    text: "Recreate these ranges without SUBTYPE_DIFF and CANONICAL, or with built-in functions there",
  },
  {
    param: "operators",
    text: "Remove the estimators of these operators, as the owner of the operator or a superuser",
  },
  {
    param: "casts",
    text: "Drop these casts, as the owner of one of the two types or a superuser, without CASCADE: it would drop objects of other programs. A program or an object that uses the cast must first call the function by name; the function stays. Where both types are outside the folder and a conversion through text is enough, create the cast again WITH INOUT in the same transaction. To move the function into the folder is not enough: the platform does not manage casts, so plan refuses one with a type or a function of the folder",
  },
  {
    param: "manual",
    text: "A name above has a control character, shown as \\uXXXX, so no command is printed for these objects. Write it by hand, with the real name: revoke EXECUTE (for PUBLIC, first grant it to the role of the program that needs the function) or the INHERIT option of the membership, give the function another owner, set RESTRICT and JOIN of the operator to NONE, or drop the cast",
  },
]

const foreignExecuteExits = (p: DiagnosticParams) =>
  FOREIGN_EXECUTE_EXITS.filter((exit) => p[exit.param] !== "").map(
    (exit) => `${exit.text}:\n${p[exit.param]}`
  )

/**
 * Підказка `sql.provider-function-foreign` за функцією — правило її рядка в
 * таблиці поверхонь Supabase (спека маршруту §5.1); функція, якої таблиця не
 * називає, бере запасну підказку.
 */
const FOREIGN_FUNCTION_HINT: Readonly<Record<string, string>> = {
  "auth.uid":
    "Write (select simetra.current_user_id()) instead of auth.uid(); in the DEFAULT of a function parameter write the bare simetra.current_user_id(), because Postgres does not allow a subquery there.",
  "auth.role":
    "Test the role by value: 'authenticated' becomes (select simetra.current_user_id()) IS NOT NULL, 'anon' becomes (select simetra.current_user_id()) IS NULL; 'service_role' has no equivalent, so remove that branch (the server client of the operator bypasses RLS with a BYPASSRLS login). Never replace a 'service_role' check with current_user_id() IS NULL: it is true for a guest, an anonymous session and the operator login too.",
  "auth.jwt":
    "auth.jwt() has no equivalent: the session claims are only sub and is_anonymous. Move custom claims (tenant, capabilities) into application data and remove the branches that read them.",
}

const FOREIGN_FUNCTION_HINT_FALLBACK =
  "Remove the call or replace it with the equivalent the platform gives (simetra.current_user_id() reads the current user)."

/** Яку ціль вимагає роль посилання інтерфейсу — для `interface.target-kind`. */
function interfaceTargetOf(role: string | number | undefined): string {
  switch (role) {
    case "subsystem.nested":
      return "an object of kind Subsystem"
    case "presentation.relatedObject":
      return "a catalog, a document or a register (a related list shows only what a person can open)"
    case "presentation.report":
      return "an object of kind Report"
    case "subsystem.object":
      return "a catalog, a document, a report or a register (a subsystem shows only what a person can open)"
    default:
      return "an object with storage (a table)"
  }
}

/**
 * Другий шлях до SQL для записів незалежного регістра — операція `write` коду
 * застосунку. SQL лишається завжди: операція йде під правами людини й лише в
 * застосованій базі, яка вже має ядро запису.
 */
const REGISTER_WRITE_LIMITS =
  "The operation runs with the rights of its user, in each tenant separately, and only when the applied metadata already gives the register operations.write; otherwise use SQL."

/** Вихід для рядків, які не пускає обмеження ключа запису регістра. */
const registerPeriodFix = (p: DiagnosticParams) =>
  p.show === undefined
    ? `Before the change, set the period of each record to the start of its period in time zone ${p.timezone} and leave one record per key; then plan again.`
    : p.detail === "subordinate"
      ? `In this order: 1) keep the periodicity and the time zone as they are and cancel the posting of the documents that wrote these records; 2) plan and apply the change; 3) post the documents again. The records: ${p.show}.`
      : `In this order: 1) before the change, leave one record per key in each new period and set its period to the start of that period; the records to change: ${p.show}; 2) plan and apply the change. Do step 1 with SQL as the owner of the database, or with the operation write (runtime.run) in one batch: mode "replace" with the whole key in filter, period included, and empty records for each record to remove, then mode "merge" with the period at the start of the new period and with every field to keep. A batch holds up to ${BATCH_MAX} operations: send more records in several batches, name the whole key of each record and keep all operations on one key in one batch. ${REGISTER_WRITE_LIMITS} Records written before the table had this rule are changed only with SQL: the operation does not find a period that is not cut. If the time zone changes, also together with the periodicity, first apply periodicity "Second", then do step 1, then apply the time zone together with the periodicity you need.`

/** Перехід групи файлу запису не має: він судить лише свої таблиці. */
const driftSubject = (p: DiagnosticParams) =>
  p.file === undefined
    ? "This plan moves a group of adopted tables, which must be"
    : `The promotion ${p.file} needs a target`

const registerKeyFix = (p: DiagnosticParams) =>
  p.show === undefined
    ? `The default of a new field, or of a field that becomes required, writes the key. Make it give one record per key, fill the empty values before the change, or keep the former field in the key.`
    : p.detail === "subordinate"
      ? `Cancel the posting of the documents until one record per key is left, or keep the field in the key. The repeated keys: ${p.show}.`
      : `Leave one record per key, or keep the field in the key. The repeated keys: ${p.show}. Remove the extra records with SQL as the owner of the database, or with the operation write (runtime.run): mode "replace" with empty records and the whole present key in filter, period included if the register has one; without the period the operation deletes the whole history of the key. ${REGISTER_WRITE_LIMITS}`

/** Чому рядки знайшов лише раннер. */
const registerLate = (p: DiagnosticParams) =>
  p.show === undefined
    ? "Nothing was written."
    : "Nothing was written. The records appeared after the plan."

/** Виходи з місця, що торкається відкладеної колонки: спільні для обох правил. */
const WHOLE_ROW_EXIT =
  'In a place marked "whole row" name the columns of the model instead of * or the row value'
const DEFERRED_EXITS = [
  'In a place marked "old column" read the attribute that took the value, or drop the reference.',
  'A place marked "not proven" may read anything: write plain SQL instead of EXECUTE, qualify the table with its schema, put the body in dollar quotes, and fill a variable of type record, not %ROWTYPE, from named columns.',
]

type Text = (params: DiagnosticParams) => string
/** Функція, коли підказка залежить від параметрів (наприклад, від ролі посилання). */
type Hint = string | Text

export interface MessageEntry {
  message: Text
  hint?: Hint
}

/**
 * Поради правил прийнятих джерел за причиною (`docs/architecture/rights.md`
 * «Джерела членства й призначень»): невідома причина бере запасну — каталог не
 * падає на параметрах.
 */
function hintOf<K extends string>(
  hints: Record<K, string>,
  params: DiagnosticParams,
  fallback: K
): string {
  const reason = String(params.reason)
  return Object.hasOwn(hints, reason) ? hints[reason as K] : hints[fallback]
}

/**
 * Поради `introspect.execute-narrowed` за причиною: роль без сесії definer-
 * функції не кличе (OQ-1), а роль поза призначеннями отримує `EXECUTE` лише
 * з того, що виводить платформа (декларація чи форма).
 */
const EXECUTE_NARROWED_HINTS: Record<
  "anonymous" | "outside-assignments",
  string
> = {
  anonymous:
    "A SECURITY DEFINER function without a session has no user to check, so the plan revokes this EXECUTE. Make the function SECURITY INVOKER first if anonymous access is intended. A set function of a scope kind and a values function of an access dimension stay SECURITY DEFINER, and only their owner executes them: give anonymous access another function.",
  "outside-assignments":
    "The platform derives the EXECUTE of this function from its declaration or its platform form, and this role is not among them, so the plan revokes it. To keep the access of a declared function, name the role in the callers of the declaration; of a policy function, add a caller policy with the role and SELECT on its table. Do not name the role for a set function of a scope kind: only its owner executes it, so call simetra.rights_scope_set('<scope kind id>'::uuid) instead. A values function of an access dimension has no wrapper: the extent of a role grant sets the access by the dimension.",
}

/**
 * Тексти `apply.drift-partial` за причиною: кожна причина гейта має власну
 * гілку. Запасної гілки з текстом іншої причини немає — невідома причина
 * (дефект гейта) називає себе, а не видає себе за обмеження моделлю.
 */
const DRIFT_PARTIAL: Record<
  "fingerprint" | "units",
  { message: Text; hint: string }
> = {
  fingerprint: {
    message: (p) =>
      `The catalog fingerprint algorithm changed since the last apply (${p.fingerprintFrom} → ${p.fingerprintTo}), so the drift check is limited to the catalog model`,
    hint: "The catalog model does not carry owners, partitions, inheritance or sequence settings; check those by hand if the database may have been changed outside the platform.",
  },
  units: {
    message: (p) =>
      `${p.count} SQL units recorded at the last apply do not read back as units of this platform version, so the drift check is limited to the catalog fingerprint`,
    hint: "The fingerprint still sees every change, but without readable paths. Review the plan steps; the next apply records the units again.",
  },
}

const UNKNOWN_DRIFT_PARTIAL = {
  message: (p: DiagnosticParams) =>
    `The drift check is partial for an unknown reason ${p.reason}`,
  hint: "This is a defect of the drift gate; report it.",
}

function driftPartial(
  params: DiagnosticParams
): (typeof DRIFT_PARTIAL)[keyof typeof DRIFT_PARTIAL] {
  const reason = String(params.reason)
  return reason === "fingerprint" || reason === "units"
    ? DRIFT_PARTIAL[reason]
    : UNKNOWN_DRIFT_PARTIAL
}

/**
 * Поради відмови таблиці ідентичності за причиною: таблиці немає —
 * її створює міграція провайдера, а гранти на неї дає повторний `roles`;
 * немає `USAGE` чи `TRIGGER` — гранти дає `roles` від суперкористувача.
 */
const IDENTITY_TABLE_HINTS: Record<"table" | "privilege", string> = {
  table:
    "Nothing was planned or written. Run the Better Auth migration as the provider login role, then `simetra roles` again, and plan again.",
  privilege:
    "Nothing was planned or written. Run `simetra roles` again as superuser, and plan again.",
}

/**
 * Поради цілі FK прийнятої таблиці (`docs/architecture/rights.md` «Обсяг:
 * власність, контейнер, вимір») за причиною: ціль-вид називає ключ (`key`),
 * ціль `CustomTable` — колонки.
 */
const FK_TARGET_HINTS: Record<
  "columns" | "keyOnCustomTable" | "noKey" | "noScope" | "arity",
  string
> = {
  columns:
    'A foreign key to a table of a kind references its key, not columns: use key: "ref" or key: "scopedRef". The command role updates any unique attribute, so a foreign key on it would block the command through child rows, and a foreign key check bypasses row level security, so a key on a guessable value would reveal rows of another tenant; the key never changes.',
  keyOnCustomTable:
    "A CustomTable describes its keys itself: name the referenced columns in columns instead of key.",
  noKey: "The object has no single uuid key to reference.",
  noScope:
    'key: "scopedRef" references the pair (scope column, key) of a scoped object that is not the root of its scope; this object has no own scope column. Use key: "ref".',
  arity:
    'key: "ref" takes one local column; key: "scopedRef" takes two — the scope column, then the key.',
}

const SOURCE_WHERE_HINTS: Record<"shared" | "type" | "literal", string> = {
  shared:
    "Rows of one source would also count as rows of the other. Give each source a where condition on one discriminator column that the other excludes: different literals (not on a column with its own collation), a literal against isNull: true, or isNull: true against isNull: false — or use separate tables.",
  type: "equals compares a text, uuid, boolean or integer column that is not an array; use isNull for other columns.",
  literal:
    "Use a string for a text column, a uuid with dashes for a uuid column, true or false for a boolean column and an integer for an integer column.",
}

const SOURCE_ROLE_KEY_HINTS: Record<"primaryKey" | "ambiguous", string> = {
  primaryKey:
    "The role column of the source refers to the role table by its key: declare a primary key of one UUID column in the CustomTable metadata.",
  ambiguous:
    "A custom role with the key of a system role would turn the system role on. Add a where condition to columns.role that keeps only the roles of the source, or make the key column unique on its own (a unique constraint or a unique index over the column, without a predicate, operator class or collation).",
}

/**
 * Скоуп джерела — скоуп-колонка таблиці: для членства її тримає в межах
 * тенанта FK власника, для призначень скоуп рядка мусить дорівнювати скоупу
 * учасника. Код один на обидва види джерел, тож порада називає обидві
 * причини.
 */
const SCOPE_COLUMN_HINT =
  "Scope the table by the source's scope kind and map columns.scope to its scopeColumn. For a membership source the composite foreign key of an owner keeps exactly that column within the tenant; for an assignment source the scope of the row must equal the scope of its member, or a row written in one tenant would grant a role in another."

const SOURCE_SCOPE_HINTS: Record<
  "scope" | "column" | "level" | "missing" | "rootForeignKey" | "rootKey",
  string
> = {
  scope: SCOPE_COLUMN_HINT,
  column: SCOPE_COLUMN_HINT,
  level:
    "columns.scope, a column or null, belongs to the scope level only: drop the field.",
  missing:
    "The scope of an assignment is the scope of its member, and the own scope column of the row must match it: name that column in columns.scope, or set columns.scope to null when the row carries no scope.",
  rootForeignKey:
    "Add to the table a single-column foreign key from this column to the key of the scope kind root: without it the column may carry any uuid, and a row would grant a role in another tenant. When the column also holds container ids, carry the tenant in its own column with that foreign key, or set columns.scope to null when the member alone fixes the scope.",
  rootKey:
    "The table is the root of the scope kind: the key of a row is its scope value. Name the root key in columns.scope, or set columns.scope to null when the member alone fixes the scope.",
}

/**
 * Порада відмов власників — одна для плану (`plan.owner-mismatch`) і звірки
 * (`engine.owner-not-member`): виправлення те саме, різниться лише наслідок.
 */
const OWNER_RECIPE =
  "Restore the owner with `ALTER … OWNER TO <role>` for each named object (indexes, row types and column sequences follow their table), or connect as the owning role when it is an application role; if the owner is a provider service role, the object belongs to the provider: remove it from the managed scope"

/**
 * Причина `cause: "owners"` відмов репетиції (спека промоції §8):
 * копію відновлено під іншими власниками. Порада одна для фази 6
 * (`apply.target-changed`) і фази 18 (`apply.rehearsal-proof-failed`).
 */
const COPY_OWNERS = "the owners of the copy differ from the target"
const COPY_OWNERS_HINT =
  "Nothing was written. Restore the copy with the plan's role and `pg_restore --no-owner`, so its objects are owned by the plan's role as on the target, then rehearse again."

/**
 * Що тримають рядки довідника, на якому `publicRead` заборонено
 * (`docs/architecture/rights.md` «Політики читання»).
 */
const PEOPLE_ROWS: Record<string, string> = {
  users: "the users",
  membership: "the members",
  rightsRoles: "the roles",
  roleAssignments: "the role assignments",
}
const peopleRows = (holds: string | number | undefined) =>
  PEOPLE_ROWS[String(holds)] ?? String(holds)

/**
 * Перевірки ідентичності цілі фази 4e (спека промоції §8): це не секції
 * відбитка каталогу, тож відмова `apply.target-changed` називає їх окремо.
 */
const IDENTITY_CHECK: Readonly<Record<string, string>> = {
  server: "identity check: server facts (version, encoding, collation)",
  ledger: "identity check: ledger head (the last apply)",
}

/**
 * Причина `cause: "copy"` (спека промоції §8): репетиція на базі, що не
 * є копією цілі плану. «Сплануйте знову» тут марне — план на цілі дасть ті
 * самі факти й голову, — тож порада переробити копію.
 */
const COPY_REMAKE_HINT =
  "Nothing was written. Make the copy from the target after the plan was built, on a server with the same major version, encoding and collation, ctype and locale, then rehearse again."
const COPY_LEDGER_HINT =
  "A database that received the same plans by separate applies is not a copy: every apply records a random id, so its ledger head differs."

/**
 * Вихід кожної відмови тимчасової копії (спека промоції §8.4): машина
 * розробника не мусить мати docker, а власна копія докеру не потребує.
 */
const OWN_COPY_HINT =
  ", or give the address of your own copy with `--copy-url-env <VAR>` (`copyUrlEnv` in MCP)."

/**
 * Порада розбіжності копії з ціллю (спека промоції §8.4). Тимчасову копію
 * робить платформа, тож команда на ній нікому не допоможе.
 */
const copyFix =
  (fix: (p: DiagnosticParams) => string) =>
  (p: DiagnosticParams): string =>
    p.made === "temporary"
      ? `Nothing was written, and the temporary copy is removed. Rehearse again, because the target can change while its copy is made; if the difference stays, make a copy yourself and give its address with \`--copy-url-env <VAR>\` (\`copyUrlEnv\` in MCP).`
      : `Nothing was written. ${fix(p)} Then rehearse again.`

/** Етапи `apply.default-privileges` (спека промоції §7.2). */
const DEFAULT_PRIVILEGES_STAGE: Readonly<Record<string, string>> = {
  lock: "Another session changed the global default privileges of the applying role while the apply was taking its lock on them",
  neutralize:
    "The applying role still has global default privileges after the apply set them to the built-in ones",
  restore:
    "The global default privileges of the applying role after the steps are not the ones the apply read before them",
}

/** Причини `apply.rehearsal-stale`: чим звіт не відповідає плану чи цілі. */
const REHEARSAL_STALE: Readonly<Record<string, string>> = {
  plan: "it is the report of another plan (the plan was rebuilt after the rehearsal)",
  format: "it has a format this platform does not read",
  server:
    "it was made on another server (version, encoding or collation differ from the plan's)",
  ledger: "it was made on a database with another apply history (ledger head)",
  tables:
    "it does not hold exactly one row count for every table of the promotion or group",
}

/**
 * Причини `users.provision-unsafe` і `languages.seed-unsafe`: що саме порушила
 * б платформна вставка рядка.
 */
const PROVISION_HAZARD: Readonly<Record<string, string>> = {
  requiredWithoutDefault: "it is required and has no defaultValue",
  uniqueWithDefault:
    "it is unique and its defaultValue can be the same for different rows, so the second row would duplicate it",
  defaultViolatesCheck: "its defaultValue fails the attribute's own check",
  rowRule:
    "a row rule cannot be proven statically to accept the row the platform inserts",
}

/** Слова для виду елемента в `promote.property-not-equivalent`. */
const KIND_WORD: Record<string, string> = {
  unique: "unique constraint",
  check: "check constraint",
  index: "index",
  constraint: "constraint",
}

/** Причини `promote.expression-invalid`: чому вираз не стає кроком даних. */
const FILL_PROBLEM: Readonly<Record<FillProblem, string>> = {
  noKey:
    "its table has no single-column primary key, so the step cannot address rows",
  syntax:
    "it is not one plain scalar expression: it does not parse, names its output, takes a parameter or uses a form the step does not run",
  subquery: "it contains a subquery, a set operation or a CTE",
  aggregate: "it calls an aggregate without OVER",
  foreignTable: "it reads a table other than its own",
  multipleTargets: "it has more than one value",
  multipleStatements: "it contains more than one statement",
  setReturning: "it calls a function that returns a set of rows",
  volatile:
    "it calls a function whose result changes from call to call, or reads transaction time in a repair of existing values",
  unknownFunction: "it calls a function that is not proven deterministic",
  unqualifiedFunction:
    "it calls a model function without its schema, and the step runs with search_path = pg_catalog, pg_temp",
  castToTime:
    "a repair of existing values casts a computed value to a date or time type, which may read transaction time",
  specialTimeLiteral:
    "a repair of existing values contains a string such as 'now' or 'today', which reads transaction time once it becomes a date or time",
  nondeterministicWindow:
    "its window is not ordered by the table key, so the order of rows is not deterministic",
  unknownColumn: "it names a column its table does not have",
}

const fillProblem = (reason: unknown): string =>
  Object.hasOwn(FILL_PROBLEM, String(reason))
    ? FILL_PROBLEM[reason as FillProblem]
    : String(reason)

const FIX_IDS = "Run simetra fix to assign ids."
const FIX_PHYSICAL_NAMES = "Run simetra fix to assign physical names."

/**
 * Властивість, що заміщує клас дослівного SQL у модулі виду 1С (спека
 * промоції §9.4): підказка веде до рамки, а не до обходу через спільний файл.
 */
const KIND_MODULE_REPLACEMENT: Readonly<Record<string, string>> = {
  trigger:
    "The service date and the row version are kept by the platform's row mechanics; for any other reaction declare an EventSubscription for the table's event and keep its handler as a function in the closed shell.",
  policy:
    "Row access is declared, not written: a scoped table gets the tenant boundary policies <table>_scope_read, <table>_scope_insert, <table>_scope_update and <table>_scope_delete derived from the kind, roles give the read policies <table>_read_*, and publicRead on the object opens every row for reading, or with published only the rows marked published.",
  grant:
    "Privileges are derived, not written: on a kind's tables they come from the kind, EXECUTE on a scope set function and a subscription handler comes from the metadata, and EXECUTE on any other function comes from its TypeScript declaration (P4).",
  defaultPrivileges: "Privileges on a kind's tables are derived from the kind.",
  comment: "Use the description of the object or its attribute.",
  view: "Read models are virtual tables or read RPC functions in the closed shell.",
  materializedView:
    "Read models are virtual tables or read RPC functions in the closed shell.",
  sequence: "Use the numbering of the kind (number or code).",
  extension: "Extensions belong to the database provider.",
  domain: "Use the logical types of attributes and their properties.",
}
const KIND_MODULE_GENERAL =
  "The .sql module of a kind object holds only closed forms: functions in the closed shell, row rules (ALTER TABLE <own table> ADD CONSTRAINT <name> CHECK (…)) and movement query blocks. Describe the rest with metadata properties of the object."

/** Тексти проблем закритої оболонки функції (`sql.closed-shell`). */
const CLOSED_SHELL_PROBLEM: Readonly<Record<string, string>> = {
  language: "its language is not sql or plpgsql",
  volatility: "its volatility is not explicit",
  searchPath: "it is SECURITY DEFINER without SET search_path = ''",
  dynamicSql:
    "its body runs dynamic SQL (EXECUTE, a dynamic cursor or RETURN QUERY EXECUTE)",
  body: "its plpgsql body does not parse",
}
/**
 * Форми зміни захищеного налаштування сесії (`sql.command-context-write`):
 * мапа повна за типом форм, тож нова форма без тексту — помилка `tsc`.
 */
const COMMAND_CONTEXT_FORM: Readonly<Record<CommandContextWrite, string>> = {
  setConfig: "set_config on a protected session setting",
  setStatement: "SET or RESET of a protected session setting or of the role",
  functionOption: "a SET function option on a protected session setting",
  nonLiteral:
    "set_config with a name that is not a literal, an aggregate over set_config included",
  settingsTable: "a write to pg_settings or a view over it",
  dynamicText:
    "a call of a function that executes SQL text (query_to_xml, ts_stat, dblink, cron.schedule and the like)",
}
const commandContextForm = (form: unknown) =>
  COMMAND_CONTEXT_FORM[String(form) as CommandContextWrite] as
    string | undefined
/**
 * Що прибрати з боргової одиниці (`docs/architecture/application-sql.md`
 * «`search_path` і динамічний текст»): на прийомі реальної бази це перша
 * зустріч споживача з правилом, тож текст називає оператор чи ім'я
 * налаштування, коли воно відоме, а не лише форму.
 */
function debtRemoval(p: DiagnosticParams): string {
  const setting = p.setting === undefined ? undefined : String(p.setting)
  if (p.form === "settingsTable") {
    return "the write to pg_settings or to a view over it"
  }
  if (setting === "*") {
    return "the RESET ALL statement"
  }
  if (setting !== undefined) {
    if (p.form === "setConfig") return `set_config('${setting}', …)`
    if (p.form === "setStatement") {
      return `SET or RESET of ${setting}`
    }
    if (p.form === "functionOption") {
      return `the SET ${setting} function option`
    }
  }
  return commandContextForm(p.form) ?? String(p.form)
}
const COMMAND_CONTEXT_HINT =
  "Only the platform sets the command context (simetra.*), the request claims (request.jwt.*), the role and session_replication_role. Application SQL runs in the middle of a command statement, so a changed setting would leak into the policies of the following rows: do not change them with set_config, SET or RESET (SET ROLE and SET SESSION AUTHORIZATION included), a SET function option (ALTER FUNCTION included), a write to pg_settings or a view over it, an aggregate over set_config or a literal EXECUTE, and do not call a function that executes SQL text, since what it runs is not known statically. This holds for every application SQL unit: functions, views, domains, policies and aggregates."
const DEBT_PLATFORM_WRITE_HINT =
  "Verbatim SQL debt (of an adopted table or of a shared sql/ file) may stay, but it must not write the platform settings (simetra.*): they carry the command context and the rights maintenance mode, which only the platform sets, and the RESET ALL statement and a write to pg_settings reset them too. Nor may it set session_replication_role: replica disables the platform triggers, in a pooled session for other commands too. Remove the named statement from the debt unit; if the behaviour is needed, convert the unit: express it through metadata (a kind property, an EventSubscription) or as a function in the closed shell."
/**
 * `set_config` з обчисленою назвою в боргу: вихід — літерал, а не прибраний
 * оператор, тож у цієї форми свій текст.
 */
const debtNonLiteral = (p: DiagnosticParams) =>
  p.unit === "debt" && p.form === "nonLiteral"
const DEBT_NON_LITERAL_HINT =
  "The compiler cannot see which setting a computed name changes, and debt SQL must not write the platform settings (simetra.*). Replace the name with a literal: set_config('<setting>', <value>, true); if the name is chosen from several, write one call with a literal per setting."
/**
 * Конструкція SQL голови поза межею (`sql.head-not-allowed`): мапа повна за
 * типом, тож нова конструкція без тексту — помилка `tsc`.
 */
const HEAD_CONSTRUCT: Readonly<Record<HeadConstruct, string>> = {
  language: "a function in a language other than LANGUAGE sql",
  searchPath: "a function without SET search_path = ''",
  setting:
    "session state: a SET option of a function other than search_path, current_setting of a name other than an exact allowed literal (request.jwt.claims), or the session time zone (current_date, localtime, localtimestamp, a conversion to date, time or timestamp without AT TIME ZONE '<zone>')",
  sqlBody:
    "a SQL-standard body (BEGIN ATOMIC, RETURN), which binds names with the search_path of the creating session",
  query:
    "a body that is not one SELECT, or a SELECT with INTO, FOR UPDATE or a data-modifying WITH",
  statement: "a statement outside the list a subscription handler may run",
  call: "a call of a function outside the allowlist",
  relation:
    "a relation that is not a table of a kind, an adopted table or a view of the model",
  unqualified:
    "a name without a schema where it binds by the session search_path",
  operator: "an operator qualified by a schema other than pg_catalog",
  unread: "a part of the body the compiler could not read",
}
const headConstruct = (construct: unknown) =>
  HEAD_CONSTRUCT[String(construct) as HeadConstruct] as string | undefined
/**
 * Форми `sql.definer-reads-rls` (платформна спека §6.7): чим одиниця читає від
 * імені власника, хто може її викликати чи читати і як це виправити.
 * Тип за формою робить перелік вичерпним.
 */
const DEFINER_READS: Readonly<
  Record<
    DefinerReadsForm,
    {
      subject: Text
      hint: string
    }
  >
> = {
  function: {
    subject: (p) =>
      `Function ${p.object} at line ${p.line} runs as its owner (SECURITY DEFINER), ${p.roles} may have EXECUTE on it`,
    hint: "A function that runs as its owner reads rows the caller's rights do not open (an RPC past RLS): check the caller's membership or rights inside the function, make it SECURITY INVOKER so the policies apply, or revoke EXECUTE from PUBLIC and from each API role when no API caller needs it. The compiler does not see the owner of the function, so a function whose owner is subject to row-level security is flagged too.",
  },
  view: {
    subject: (p) =>
      `View ${p.object} at line ${p.line} runs as its owner (no security_invoker), ${p.roles} may have SELECT on it`,
    hint: "A view without security_invoker reads its tables as its owner, so the caller's policies do not apply: add WITH (security_invoker = true) to CREATE VIEW, filter the rows by the rights functions inside the view, or revoke SELECT from PUBLIC and from each API role. Only CREATE VIEW sets the option: a separate ALTER VIEW is not accepted in .sql files.",
  },
  materializedView: {
    subject: (p) =>
      `Materialized view ${p.object} at line ${p.line} stores the rows its owner read, ${p.roles} may have SELECT on it`,
    hint: "A materialized view keeps the rows its owner read at REFRESH, and row-level security does not apply when it is read: revoke SELECT from PUBLIC and from each API role, or replace it with a view WITH (security_invoker = true).",
  },
}
const definerReads = (form: unknown) =>
  DEFINER_READS[String(form) as DefinerReadsForm] ?? DEFINER_READS.function

/** Що читає одиниця `sql.definer-reads-rls`: таблиці під RLS. */
function definerReadsWhat(p: DiagnosticParams): string {
  return `and it reads tables under row-level security past the caller's rights: ${p.tables}`
}

/** Причини виходу функції множини скоупу за закриту форму. */
const SET_FUNCTION_REASON: Readonly<Record<string, string>> = {
  language: "its language is not sql",
  security: "it is not SECURITY DEFINER",
  searchPath: "it has no SET search_path = ''",
}
/**
 * Причини `sql.policy-helper-correlated` (спека декларацій функцій §5.8):
 * порушена умова — перше речення повідомлення, виправлення — підказка, і
 * підказка несе лише виправлення названих причин.
 */
const POLICY_FUNCTION_REASON: Readonly<Record<PolicyFunctionReason, string>> = {
  parameters: "it takes parameters",
  language: "its language is not sql",
  volatility: "it is not STABLE",
  returns: "it does not return SETOF uuid",
  openSchema:
    "its schema is not closed, so a role could reach the function past row level security",
  checkOwnKey:
    "a calling policy checks a new row (its WITH CHECK, or USING of FOR ALL or FOR UPDATE without WITH CHECK) with the function over a column that identifies the row of its own table (the primary key, or a column of a composite or missing primary key or a unique column, when it is in no foreign key) or in a form the compiler does not recognize, but the set holds no key of a new row and for UPDATE sees only the old row",
  policyRoles:
    "a calling policy names in TO PUBLIC, CURRENT_USER, a role without a session or a platform, provider or predefined role outside the purposes",
}

/** Одна форма на причини `parameters`, `language`, `volatility` і `returns`. */
const POLICY_FUNCTION_SHAPE = `A policy function is one set of keys that the query computes once, not a test of a row: it takes no parameters and is RETURNS SETOF uuid, LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '', in a closed schema. Call it as <column> IN (SELECT <schema>.f()).`

const POLICY_FUNCTION_FIX: Readonly<Record<PolicyFunctionReason, string>> = {
  parameters: POLICY_FUNCTION_SHAPE,
  language: POLICY_FUNCTION_SHAPE,
  volatility: POLICY_FUNCTION_SHAPE,
  returns: POLICY_FUNCTION_SHAPE,
  openSchema:
    "Move the function to a closed schema: not public, no role but the owner has USAGE on it or needs it, and it holds no function named in the metadata. A schema is opened by a grant of USAGE on it, also through ALTER DEFAULT PRIVILEGES ... ON SCHEMAS, by a grant to another role on a table, view, sequence, type or function in it, by a table of a kind, by a function declared with callers and by a function named in the metadata (the set function of a scope kind, the values function of a dimension, the handler of a subscription). To move the function: put its CREATE FUNCTION <schema>.f() into sql/<schema>/, call it as <column> IN (SELECT <schema>.f()) in every policy and by the new name in every other policy function, remove its verbatim GRANT and REVOKE (the platform derives EXECUTE from TO of the policies) and drop its old identity from sql-debt.json with simetra fix. Grant nobody USAGE on the new schema.",
  checkOwnKey:
    "If such a column names the tenant and is not the whole primary key, declare a foreign key on it; in an explicit WITH CHECK call the function only as an atom over another column of the policy table, <reference column> IN (SELECT <schema>.g()), or, in a table without a reference column, write a check without a policy function that binds the row to the actor, such as <owner column> = <actor function>, never a constant.",
  policyRoles:
    "Name in TO only roles of the user or command purposes or named external roles (a Supabase name such as authenticated is not external: rename the role).",
}

const POLICY_FUNCTION_ALTERNATIVE =
  "When the function answers with the scopes of the actor (tenants, teams), it can instead become the set function of a scope kind. Only the platform calls a set function, so the policies then call simetra.rights_scope_set('<id>'::uuid) with the id of the kind. While they still call the function directly, adding the scope kind is refused, and the refusal prints the id and the replacements."

/** Виправлення кожної причини функції по разу, далі — інший вихід. */
function policyFunctionHint(p: DiagnosticParams): string {
  const fixes = [String(p.reason), ...String(p.also ?? "").split(",")].flatMap(
    (r) =>
      Object.hasOwn(POLICY_FUNCTION_FIX, r)
        ? [POLICY_FUNCTION_FIX[r as PolicyFunctionReason]]
        : []
  )
  return [...new Set(fixes), POLICY_FUNCTION_ALTERNATIVE].join(" ")
}

/** Вихід, коли функцію збігло голе ім'я, а автор мав на увазі інше. */
const BARE_NAME = {
  builtin: (name: unknown) =>
    `This name has no schema: write pg_catalog.${name} if you mean the builtin. `,
}

/**
 * Функцію множини впізнають за схемою та іменем, без аргументів: виклик її
 * перевантаження відмовлено так само, а заміна з підказки змінила б його зміст
 * (спека декларацій функцій §5.8).
 */
const SET_FUNCTION_OVERLOAD = (call: unknown) =>
  `If this call passes arguments, it means an overload of ${call}, not the function itself: give the overload another name and call it by that name. Otherwise: `

const ROW_RULE_GRAMMAR =
  "A row rule combines with AND, OR, NOT and parentheses the atoms <column> IS [NOT] NULL, <column> = or <> <literal>, <column> [NOT] IN (<literals>), <column> <op> <column> of the same type and num_nonnulls(<columns>) <op> <integer>, where <op> is =, <>, <, <=, > or >=; columns are unqualified columns of the table, without casts, other functions or subqueries; emptiness is checked with IS [NOT] NULL, never with a NULL literal."

const CLOSED_SHELL_HINT =
  "A function in the closed shell is LANGUAGE sql or plpgsql, states IMMUTABLE, STABLE or VOLATILE, and a SECURITY DEFINER function sets search_path = '' and qualifies names with their schema. A plpgsql body parses and runs no dynamic SQL."

/** Каталог Postgres простору імен `sql.namespace-conflict`. */
function catalogOf(space: string | number | undefined): string {
  return space === "proc" ? "pg_proc" : space === "rel" ? "pg_class" : "pg_type"
}

/**
 * Текст `sql.kind-table-verbatim` за формою шляху запису (Правило 1,
 * `docs/architecture/application-sql.md` «Шляхи запису»).
 */
function kindTableVerbatim(p: Record<string, unknown>): string {
  const platform = String(p.table).startsWith(`${PLATFORM_SCHEMA}.`)
  // Політика й тригер стоять і на джерелі ідентичностей провайдера, яке не є
  // таблицею виду: текст називає його.
  const identity =
    `${PROVIDER_IDENTITY_SOURCES.table.schema}.${PROVIDER_IDENTITY_SOURCES.table.name}` ===
    p.table
  const noun = platform
    ? "a table of the platform schema"
    : identity
      ? "the identity source of the database provider"
      : "a table of a kind"
  switch (p.form) {
    case "functionBody":
      return `Function ${p.function} at line ${p.line} runs ${p.statement} on ${p.table}, ${noun}`
    case "sequence": {
      const subject =
        p.function === undefined
          ? `Unit ${p.identity}`
          : `Function ${p.function}`
      // Ім'я без схеми може бути й власною послідовністю: текст не каже
      // «платформи», причину й виправлення дає примітка `UNQUALIFIED_NOTE`.
      return p.table === "*"
        ? `${subject} at line ${p.line} calls ${p.statement} with an argument that is not a literal, so the sequence it changes is unknown`
        : p.unqualified === "yes"
          ? `${subject} at line ${p.line} calls ${p.statement} on the sequence ${p.table}`
          : `${subject} at line ${p.line} calls ${p.statement} on ${p.table}, a sequence of the platform`
    }
    case "view":
      return `View ${p.identity} at line ${p.line} writes ${p.table}, a table of a kind or of the platform, for ${p.roles}`
    case "grant":
      return `Grant ${p.identity} at line ${p.line} gives ${p.roles} write access to ${p.table}`
    case "defaultPrivileges":
      return `Default privileges ${p.identity} at line ${p.line} grant privileges on objects the platform creates (${p.table}) to ${p.roles}`
    default:
      return `Verbatim ${p.form === "trigger" ? "trigger" : "policy"} ${p.identity} at line ${p.line} is on ${p.table}, ${noun}`
  }
}

/**
 * Ціль з імені без схеми: рендер не задає `search_path`, тож ім'я судиться за
 * всіма схемами (fail-closed), а кваліфікація власною схемою знімає відмову.
 */
const UNQUALIFIED_NOTE = {
  message: " (the name has no schema, so it is resolved fail-closed)",
  hint: " If you meant an object of your own schema, qualify the name with that schema and the refusal goes away.",
}

function kindTableVerbatimHint(p: Record<string, unknown>): string {
  switch (p.form) {
    case "functionBody":
      return "Only the platform writes a table of a kind: the command core, the posting shell and the platform's triggers. INSERT, UPDATE, DELETE or MERGE by application SQL, also through a view of the model or in the text of a literal EXECUTE, would change its rows past the rights, the movements and the checks of a command, so such a function is never SQL debt and sql-debt.json cannot list it. The same holds for the identity table of the database provider and for every table of the platform schema simetra: its apply state, receipts and signal queue change only through the platform. Reading and locking the rows (SELECT, SELECT … FOR UPDATE, LOCK) stays allowed. Run the change as a command of the object, or write it in a TypeScript hook."
    case "sequence":
      return "setval and nextval change a sequence even from a read-only looking body, and a SECURITY DEFINER function does it as the owner. Sequences of the platform change only through the platform, and a sequence name without a schema, in setval, nextval or currval, may resolve into the platform schema by the search path of the session. Name only the sequences of your own, with a literal qualified by their schema."
    case "view":
      return "Postgres rewrites a write into an updatable view onto its base table with the privileges of the view owner, so the roles that can write the view write the table past the rights of a command. Add security_invoker = true to the view, or revoke INSERT, UPDATE and DELETE on it from the roles of the API."
    case "grant":
      return "Roles other than the owner get privileges on objects of the platform only from the generator. Remove the grant: the platform writes the table through the command core."
    case "defaultPrivileges":
      return "Default privileges reach objects the platform creates later, and the platform owns their ACL. Remove the statement; only the roles of the API may be named in a schema-wide statement without a grant option, and a global one is never allowed. A REVOKE form is allowed."
    default:
      return `Only the platform attaches policies and triggers to a table of a kind, in any .sql file: a hand-written one would open rows past the rights or act inside every command. On the identity source of the provider only an AFTER trigger is allowed. Such a statement is never SQL debt, so sql-debt.json cannot list it. ${KIND_MODULE_REPLACEMENT[String(p.form)] ?? KIND_MODULE_GENERAL}`
  }
}

/** Що перевищило межу звіту, за ключем місця (`report.limits`). */
const LIMITED_MEMBERS: Readonly<Readonly<Record<string, string>>> = {
  parts: "parts",
  rows: "branches of rows",
  cols: "branches of columns",
  field: "fields one inside another",
  measures: "measures",
  order: "order members",
  aggregates: "different aggregates",
}

/**
 * Каталог текстів за кодом правила (спека П2 §8.4), англійською. Тип
 * `Record<RuleCode, …>` робить каталог вичерпним: нове правило без тексту не
 * пройде typecheck.
 */
export const MESSAGES: Readonly<Record<RuleCode, MessageEntry>> = {
  // --- Перевірки схем T0 (issue з `params.rule`) ---
  "type.length-required": { message: () => "String type requires length" },
  "type.length-not-allowed": {
    message: () => "Only String type accepts length",
  },
  "type.precision-not-allowed": {
    message: () => "Only Numeric type accepts precision",
  },
  "type.scale-requires-precision": {
    message: () => "Scale requires precision",
  },
  "type.ref-target-required": {
    message: () => "Ref type requires either ref or allowedTypes",
  },
  "type.ref-exclusive": {
    message: () => "ref and allowedTypes are mutually exclusive",
  },
  "type.ref-not-allowed": {
    message: (p) => `Only Ref type accepts ${p.field}`,
  },
  "type.unique-ignore-case-type": {
    message: () =>
      'unique "ignoreCase" applies only to a scalar String or Text',
    hint: "Use unique: true for other types, or change the type.",
  },
  "attribute.unique-within-requires-unique": {
    message: () => "uniqueWithin requires unique",
    hint: 'Set unique to true or "ignoreCase", or remove uniqueWithin.',
  },
  "attribute.personal-data-required": {
    message: () => "A personalData attribute cannot be required",
    hint: "Anonymization sets the column to NULL: remove required or personalData.",
  },
  "attribute.load-not-allowed": {
    message: () => "A register attribute cannot set load",
    hint: "Remove load: a register row is always read whole, so the field would have no effect.",
  },
  "attribute.max-bytes-not-allowed": {
    message: () =>
      "An attribute of a register that posting writes cannot set maxBytes",
    hint: "Remove maxBytes: it limits a command input, and only posting writes the rows of an accumulation register or a register with writeMode RecorderSubordinate. An independent information register may set it.",
  },
  "attribute.choice-not-allowed": {
    message: () => "A register attribute cannot set choice",
    hint: "Remove choice: it narrows the field of a card, and a register has none; set choice on the attribute of the catalog or document that gives the value.",
  },
  // Сама форма реквізиту (схема), вид його цілі або реквізит пари (стадія 4).
  "choice.attribute-type": {
    message: (p) =>
      p.target !== undefined
        ? `choice cannot narrow a reference to ${p.target}`
        : p.name !== undefined
          ? `choice compares "${p.name}" of ${p.object}, which is not a single Ref to one object`
          : "choice applies only to a single Ref",
    hint: (p) =>
      p.name === undefined
        ? "choice narrows the list a person chooses from, so the attribute is a Ref with one ref to a Catalog or a Document, without allowedTypes or array: change the attribute, or remove choice."
        : "choice compares two references to the same object: name an attribute that is a Ref with one ref, without allowedTypes or array, or a standard reference with one target (owner, parent), or remove the pair.",
  },
  "catalog.folders-incompatible": {
    message: (p) =>
      `A catalog with hierarchyType "FoldersAndItems" cannot use ${p.field}`,
    hint: 'A group holds only standard attributes, while role and membership need values that a group does not have. Set hierarchyType to "ItemsOnly" or "None", or remove role or membership.',
  },
  "storage.incompatible": {
    message: (p) => `A catalog with storage cannot use ${p.field}`,
    hint: "A file row is written only by the attach trigger; remove storage, or remove the conflicting setting (a scope kind root, role, membership, rightsContainer, containerBinding, predefinedItems, hierarchyType FoldersAndItems).",
  },
  "storage.media-type": {
    message: () =>
      "storage.mediaTypes must be a non-empty list of unique lowercase type/subtype strings without parameters",
    hint: 'Write each type as "image/png": lowercase, one slash, no ";charset=…" parameters, no duplicates.',
  },
  "numbering.exclusive": {
    message: () => "An object sets either numerator or numbering, not both",
    hint: "Keep numerator to share a numerator, or numbering for the settings of the own one.",
  },
  "numbering.number-length": {
    message: () =>
      "A Number numberLength is at most 18: the counter is a bigint and the number must fit it",
    hint: "Use at most 18 digits, or the String number type.",
  },
  "attribute.lazy-not-allowed": {
    message: () =>
      "A polymorphic Ref or a tabular section attribute cannot be lazy",
    hint: 'Remove load: "lazy": a polymorphic pair is read as a whole, and a tabular section array without a lazy field would erase its values.',
  },
  "attribute.total-type": {
    message: () =>
      "total applies only to a scalar Integer, SmallInt, BigInt or Numeric",
    hint: "Remove total: only a column of numbers has a sum under the lines. To show one, set total on a scalar numeric attribute of the tabular section.",
  },
  "type.rich-text-array": {
    message: () => "A RichText value cannot be an array",
    hint: "Remove array: a RichText attribute holds one document.",
  },
  "type.rich-text-unique": {
    message: () => "A RichText value cannot be unique",
    hint: "Remove unique and uniqueWithin: a document has no equality an index could use.",
  },
  "type.rich-text-indexed": {
    message: () => "A RichText value cannot be indexed",
    hint: "Remove indexed: a document has no order an index could use.",
  },
  "type.rich-text-place": {
    message: () =>
      "RichText is allowed only for an attribute of a header or a tabular section",
    hint: "A register field, a constant and a custom table column have no command core that checks the RichText profile; use Json or move the value to an attribute.",
  },
  "index.attribute-rich-text": {
    message: (p) =>
      `Attribute "${p.name}" is RichText and cannot be in an index`,
    hint: "A document has no order or equality an index could use; remove the attribute from the index.",
  },
  "search.field-rich-text": {
    message: (p) => `Search field "${p.name}" is RichText`,
    hint: "Only String and Text attributes can be searched.",
  },
  "saveMode.reopen-autosave": {
    message: (p) =>
      `${p.kind} "${p.object}" posts movements and has saveMode "autosave"`,
    hint: 'An update of a posted document posts it again, and autosave sends each field as its own update: every field would run the whole posting. Set saveMode: "explicit" on the object.',
  },
  "events.module-missing": {
    message: (p) =>
      `${p.kind} "${p.object}" declares events and has no module file`,
    hint: (p) =>
      `A declared event is handled by the object module: nothing would run without it. Add ${p.file} with "export default defineObjectModule<…>({ … })", or remove events.`,
  },
  "module.object-without-hooks": {
    message: (p) =>
      `${p.kind} "${p.object}" has a module file, but the server runs no hooks on this object`,
    hint: "Only a catalog or a document that commands write has hooks, so this module would never run. Move the rule to the module of such an object, or delete the file.",
  },
  "based-on.source-kind": {
    message: (p) =>
      `basedOn of ${p.kind} "${p.object}" names ${p.sourceKind} "${p.source}", which has no card to create from`,
    hint: "The source of a new object is a row of a catalog or a document. Name one of them, or remove the entry.",
  },
  "based-on.duplicate": {
    message: (p) =>
      `basedOn of ${p.kind} "${p.object}" names ${p.sourceKind} "${p.source}" twice`,
    hint: "One source gives one command on its card. Remove the repeated entry.",
  },
  "based-on.filling-missing": {
    message: (p) =>
      `${p.kind} "${p.object}" declares basedOn, but not the event filling`,
    hint: 'The hook filling copies the values from the source: without it the form opens empty. Add { "event": "filling" } to events and the hook to the object module, or remove basedOn.',
  },
  "events.duplicate": {
    message: (p) => `${p.kind} "${p.object}" declares event "${p.event}" twice`,
    hint: "An event is declared at most once: the module has one hook for it. Keep one entry and merge its whenChanged lists.",
  },
  "events.when-changed": {
    message: (p) =>
      `whenChanged of ${p.kind} "${p.object}" names "${p.path}", which a person does not change`,
    hint: "whenChanged lists what a person writes on the card: a header attribute that is not lazy, a written standard attribute such as date, or <tabularSection>.<attribute>. Use one of these names.",
  },
  "events.when-changed-autosave": {
    message: (p) =>
      `${p.kind} "${p.object}" saves by autosave and declares whenChanged`,
    hint: 'Autosave writes each field on its own, so dependent values are computed by beforeWrite. Remove whenChanged, or set saveMode: "explicit" on the object.',
  },
  "type.max-bytes-type": {
    message: () =>
      "maxBytes applies only to Text, Json, RichText, Bytes or an array",
    hint: "Remove maxBytes: a String is limited by length, other types have a fixed size.",
  },
  "type.bound-type": {
    message: () =>
      "Numeric bounds apply only to a scalar Integer, SmallInt, BigInt or Numeric",
    hint: "Remove the bound or change the type.",
  },
  "type.bound-conflict": {
    message: () => "positive and nonNegative are mutually exclusive",
    hint: "Keep positive (> 0) or nonNegative (>= 0), not both.",
  },
  "type.bound-order": { message: () => "minValue must not exceed maxValue" },
  "type.bound-invalid": {
    message: () => "The bound is not a value of the attribute type",
    hint: "Use a number (Integer, SmallInt) or a number or decimal-fraction string (BigInt, Numeric) within the type's range and scale.",
  },
  "type.format-type": {
    message: () =>
      "pattern and minLength apply only to a scalar String or Text",
    hint: "Remove the property or change the type.",
  },
  "type.pattern-invalid": {
    message: () =>
      "pattern is not a valid expression for both JavaScript and Postgres",
    hint: 'It must compile with new RegExp(pattern, "u") and avoid named groups, \\p{...}, \\k<...>, \\b and \\B, which Postgres reads differently or not at all.',
  },
  "condition.value-invalid": {
    message: () =>
      "A condition leaf has a value its operator does not accept: isNull takes none, in takes a list of 1 to 200 scalars, every other operator takes one scalar, and null is written only with isNull",
    hint: 'Write { "attribute": "x", "op": "isNull" } for null, a list for in, one string, number or boolean for the other operators.',
  },
  "condition.operator-unknown": {
    message: () =>
      "A condition leaf names an operator the platform does not have",
    hint: `Write "op" as one of ${FILTER_OPERATORS.join(", ")}.`,
  },
  "condition.limits": {
    message: () =>
      "A condition tree exceeds 8 levels or 64 nodes (combinators included)",
    hint: "Flatten nested and/or/not or drop redundant conditions; the filters of a report variant are counted together, as one tree, and those of a part together with the shared ones.",
  },
  "report.name-unknown": {
    message: (p) =>
      p.declaredIn === undefined
        ? `${p.owner} has no "${p.name}" in ${p.expected}`
        : `"${p.name}" is declared in ${p.declaredIn} of ${p.owner}, and this place takes a name from ${p.expected}`,
    hint: (p) =>
      `Every name in a report is a declared one of the right sort: ${p.known === undefined ? "" : `write one of ${p.known}, or `}${p.declaredIn === undefined ? `declare "${p.name}" in ${p.expected} of ${p.owner}` : `declare another name in ${p.expected} of ${p.owner} and write it here`}.`,
  },
  "report.field-unknown": {
    // `step` — рід кроку; `target` — крок, чиєї цілі каталог не має; `outside` —
    // сама ця ціль, коли на неї посилається останнє ім'я.
    message: (p) =>
      p.source !== undefined
        ? `The field takes nothing from source "${p.source}"`
        : p.outside !== undefined
          ? `The field takes "${p.name}", which refers to ${p.outside}, and the runtime catalog does not have it`
          : p.target !== undefined
            ? `The field takes "${p.name}" of the target of "${p.target}", which the runtime catalog does not have`
            : p.step === "attribute"
              ? `The field takes "${p.name}", which is not an attribute of ${p.owner}`
              : p.step === "dimension"
                ? `The path of the field starts with "${p.name}", which is not a dimension of ${p.owner}`
                : `The field takes "${p.name}", which is neither a dimension nor the scope carrier of ${p.owner}`,
    hint: (p) =>
      p.outside !== undefined
        ? `A report groups by a reference only to objects the platform reads with rights and can name: take a field that refers to such an object, or describe ${p.outside} as a catalog.`
        : p.target !== undefined
          ? `A path reads an object the platform reads with rights: take "${p.target}" itself, or another field.`
          : p.step !== undefined
            ? `A path is a dimension of the register and attributes of the targets after it, by their names: ${p.known === undefined ? "declare it first" : `write one of ${p.known}`}.`
            : p.source !== undefined
              ? `A field takes a dimension or the scope carrier of every source: add "${p.source}": "<dimension>" to from.`
              : `A field takes only a dimension or the scope carrier (named by its scope kind) of the source: ${p.known === undefined ? "declare a dimension in the register first" : `write one of ${p.known} in from`}.`,
  },
  "report.source-kind": {
    message: (p) => `A report cannot read ${p.kind} "${p.name}"`,
    hint: 'The source of a report is an accumulation register: set sources[].object to { "kind": "AccumulationRegister", "name": "<register>" }.',
  },
  "report.source-scope": {
    message: (p) =>
      `The report has scope "${p.scope}" and its source ${p.name} has scope "${p.sourceScope}"`,
    hint: (p) =>
      `A scoped report reads a source of the same scope kind or an unscoped one: set "scope" of the report to "${p.sourceScope}" or to "none", or name another register.`,
  },
  "report.field-type": {
    message: (p) =>
      `The field takes "${p.name}" of type ${p.type}, which cannot be grouped by`,
    hint: (p) =>
      `A field is what a report groups and filters by, so ${p.unbounded !== undefined ? 'code gives it a text of a limited length: write { "type": "String", "length": 50 }' : p.lazy === undefined ? 'its value takes "eq": no Bytes, Json, RichText, arrays or keys' : "it is not a lazy attribute (load: lazy)"}. Take another dimension, attribute or type, or remove the field.`,
  },
  "report.measure-value": {
    message: (p) => `Register "${p.name}" has no value "${p.value}"`,
    hint: (p) => `Set "value" to one of ${p.values}.`,
  },
  "report.name-reserved": {
    // `standard` дає лише ім'я стандартного поля, `words` — слово формул.
    message: (p) =>
      p.standard === undefined
        ? `A measure cannot be named "${p.name}": it is a word of formulas`
        : `"${p.name}" is a standard field of every report`,
    hint: (p) =>
      p.standard === undefined
        ? `A formula reads ${p.words} as its own words, without regard to case: rename the measure.`
        : `The register gives ${p.standard}, a report does not declare them: rename this element, or remove it and use the standard field.`,
  },
  "report.formula-syntax": {
    message: (p) =>
      `Invalid formula at offset ${p.offset}: ${p.detail ?? "syntax error"}`,
    hint: 'A formula is arithmetic over the names of measures of this report: +, -, *, /, parentheses, a unary minus and numbers, for example "(closing - opening) / opening".',
  },
  "report.formula-operation": {
    message: (p) =>
      `The formula has an operation a report does not take, at offset ${p.offset}`,
    hint: "A formula takes +, -, *, /, parentheses, a unary minus, numbers and names of measures; one side of * is a number, and the divisor is not a literal zero. Count anything else in the SQL of the application.",
  },
  "report.formula-cycle": {
    message: (p) => `Measure "${p.name}" depends on itself`,
    hint: "A formula is computed from measures that are already computed: remove the name that leads back to this measure.",
  },
  "report.replaces": {
    // `reason`: `live` і `repeated` — у самому файлі, решта — проти бази.
    message: (p) =>
      p.reason === "live"
        ? `"replaces" names ${p.id}, and "${p.name}" of this report still has that id`
        : p.reason === "repeated"
          ? `"replaces" names ${p.id}, and "${p.name}" already replaces it`
          : p.reason === "collection"
            ? `"replaces" of an element of ${p.now} names ${p.id}, which stands for "${p.name}" of ${p.was}`
            : p.reason === "value"
              ? `"replaces" names ${p.id}, which stands for "${p.name}" with values of ${p.was}, and this field has values of ${p.now}`
              : `No element replaces ${p.id} any more; it was in "replaces" of "${p.name}" or of the element "${p.name}" replaced`,
    hint: (p) =>
      p.reason === "live"
        ? `An element replaces only a removed one: remove ${p.id} from "replaces", or remove "${p.name}".`
        : p.reason === "repeated"
          ? `One element takes the place of a removed one, and names it once: keep ${p.id} in "replaces" of one element, a field for a field with the same values and a measure for a measure.`
          : p.reason === "collection"
            ? `A field replaces a field, a measure replaces a measure: remove ${p.id} from "replaces".`
            : p.reason === "value"
              ? `A field replaces a field with the same values: a saved filter would keep a value of the old ones and filter nothing. Remove ${p.id} from "replaces": the saved variant then stops and asks the person.`
              : `A variant a person saved may still name the oldest id, so an element keeps every id it replaced and passes them to its successor: add "${p.id}" to "replaces" of "${p.name}".`,
  },
  "report.content-changed": {
    // Однакові тексти — та сама назва тепер належить іншому елементові.
    message: (p) =>
      p.component !== undefined
        ? `"${p.name}" changed under the same id: its ${p.property} names "${p.component}", which has a new id`
        : p.after === undefined
          ? `"${p.name}" changed under the same id: ${p.property} no longer has "${p.before}"`
          : p.after === p.before
            ? `"${p.name}" changed under the same id: "${p.before}" in ${p.property} is now another element`
            : `"${p.name}" changed under the same id: ${p.property} was "${p.before}" and is now "${p.after}"`,
    hint: (p) =>
      `A saved variant names elements by id and would show another number under the old title, so other content needs a new id: ${p.component === undefined ? "restore the content" : `restore the id of "${p.component}"`}, or remove "id" of "${p.name}"${p.replaces === undefined ? "" : `, write "replaces": ${p.replaces} in it`} and run \`simetra fix\`.`,
  },
  "report.formula-scale": {
    // `field` дає лише схема T0 (межа), `component` — лише складник.
    message: (p) =>
      p.field !== undefined
        ? `The scale of a measure is over ${REPORT_SCALE_MAX}`
        : p.component === undefined
          ? "A formula with a division has no scale"
          : `The formula has no scale, and the resource of its measure "${p.component}" declares none`,
    hint: (p) =>
      p.field !== undefined
        ? `A measure shows at most ${REPORT_SCALE_MAX} decimal places: set "scale" to ${REPORT_SCALE_MAX} or less.`
        : p.component === undefined
          ? 'A quotient has no decimal places of its own: add "scale" to the measure, for example "scale": 4.'
          : 'Without "scale" a formula takes the largest scale of its measures, so each must have one: add "scale" to this measure, for example "scale": 4, or "precision" and "scale" to the resource.',
  },
  "report.source-count": {
    message: () => "A report must have exactly one source",
    hint: "Leave one entry in sources; declare a second report for another register.",
  },
  "report.part-empty": {
    message: (p) => `"${p.field ?? "parts"}" of a variant is empty`,
    hint: 'A variant has at least one part: write parts as [{ "rows": [{ "field": "...", "rows": [{ "field": "..." }] }] }]. An empty rows of a part gives the total only; a field without fields inside has no rows, one alone in its row has no with, and a part without columns has no cols: remove the empty list.',
  },
  "report.period-step": {
    message: () => 'Only a group by "period" has a step, and it must have one',
    hint: `Write { "field": "period", "step": "month" }; a step is one of ${REPORT_PERIOD_STEPS.join(", ")}. Remove "step" from a group by any other field.`,
  },
  "report.pair-field": {
    message: (p) =>
      p.name === "recorder"
        ? '"recorder" is not the first field of its row'
        : '"period" shares a row with other fields',
    hint: 'Fields of one row are { "field": "<field>", "with": [{ "field": "<field>" }] }. Time cannot follow another field: "period" is always a field of its own, { "field": "period", "step": "month", "rows": [ … ] }, and "recorder" stands in "field", never in "with" [report-pair-field].',
  },
  "report.filter-period": {
    message: () => 'Filters and the quick settings do not name "period"',
    hint: 'A report has one period, and it is always on the screen: narrow "period" of the variant instead.',
  },
  "report.recorder-unavailable": {
    message: () => 'A report over this register cannot name "recorder"',
    hint: 'Every document that names the register in "registerMovements" must be in the runtime catalog: declare the rights to write the missing document, or remove "recorder" from the variant.',
  },
  "report.recorder-balance": {
    message: () =>
      'A balance needs a filter by "recorder" that holds one document for the whole report or part',
    hint: 'The balance is taken at the moment of one document: write { "attribute": "recorder", "op": "eq", "value": … }, not under "or" or "not", in "filters" of the variant or of the part, not of a field in "rows" or "cols", or remove the measures with "opening" and "closing" and the formulas, order and filters over them.',
  },
  "report.blocks-balance": {
    message: () =>
      "A balance by periods of rows does not stand across several branches of columns",
    hint: 'A row of a period is there where something moved, and each branch of columns has its own movements: keep one branch in "cols" of this part, or remove the measures with "opening" and "closing" and the formulas, order and filters over them, or move the field "period" to "cols".',
  },
  "report.filter-mixed": {
    message: () => "One filter names both fields and measures",
    hint: "A filter by fields holds before the numbers are counted, a filter by measures after: write two members of filters, one with the conditions on fields and one with those on measures. The members are joined by and; an or between a field and a measure is not possible.",
  },
  "report.columns-measure": {
    message: () => "A field of columns is filtered or ordered by a measure",
    hint: 'A column has a number of its own in every row, so a measure neither hides nor orders columns: name a field here, or move the filter or the order to a field of "rows" or to the part.',
  },
  "report.variant-empty": {
    message: (p) =>
      p.field === "measures"
        ? "A variant shows no measures"
        : "A report has no variants",
    hint: "A report needs at least one variant with at least one measure: add it to variants[].measures.",
  },
  "report.path-length": {
    // `reason` — чому шлях не йде далі за названий крок; без нього не та довжина.
    message: (p) =>
      p.reason === "carrier"
        ? `The path of the field starts with "${p.name}", which is the scope carrier, not a dimension`
        : p.reason === "pair"
          ? `The path of the field goes on after "${p.name}", which refers to objects of several kinds`
          : p.reason === "value"
            ? `The path of the field goes on after "${p.name}", which refers to no object`
            : p.field === "of"
              ? `The path of the field to its object is not 1 to ${REPORT_COMPUTED_OF_MAX} names`
              : `The path of the field from source "${p.field ?? "?"}" is not 2 to ${REPORT_PATH_MAX} names`,
    hint: `The first name of a path is a dimension of the register, each next one is an attribute of the object the name before it refers to; only the last may refer to several kinds or to none. Write "from": { "<source>": ["<dimension>", "<attribute>", …] } with 2 to ${REPORT_PATH_MAX} names, or the dimension alone as "<dimension>". "of" of a field computed by code is a path to an object: 1 to ${REPORT_COMPUTED_OF_MAX} names, and each of them, the last too, refers to one object.`,
  },
  "report.field-value": {
    message: () => "A field has either from or computed, exactly one of them",
    hint: 'A field takes its value from the register, "from": { "<source>": "<dimension>" }, or from the code of the application, "computed": { "of": ["<dimension>"], "type": { "type": "String", "length": 50 } }. Keep one of the two.',
  },
  "report.computed-fields": {
    message: (p) =>
      `The variant names more than ${REPORT_COMPUTED_FIELDS_MAX} different fields computed by code: "${p.name}" is over`,
    hint: `Each such field runs code of the application, so a report takes at most ${REPORT_COMPUTED_FIELDS_MAX} of them in the groups, filters and orders of all its parts together. Remove "computed" fields from the variant, or move a part to a variant of its own.`,
  },
  "report.module-missing": {
    message: (p) =>
      `Field "${p.name}" of report "${p.report}" is computed by code, and the report has no module file`,
    hint: (p) =>
      `Each field with computed has a function of the same name in the module of the report. Add ${p.file} with "export default defineReportModule({ fields: { ${p.name}({ ctx, ids }) { … } } })", or give the field a from.`,
  },
  "report.module-unused": {
    message: (p) =>
      `Report "${p.report}" has a module file, but no field of it is computed by code`,
    hint: 'The module of a report holds only the functions of its fields with computed, so this file would never run. Declare such a field, { "name": "<field>", "computed": { "of": ["<dimension>"], "type": { … } } }, or delete the file.',
  },
  "report.limits": {
    message: (p) =>
      `A variant has too many ${LIMITED_MEMBERS[String(p.field)] ?? "members"}${p.with === undefined ? "" : `, together with ${p.with}`}`,
    hint: `A variant takes at most ${REPORT_PARTS_MAX} parts; a part ${REPORT_LEAVES_MAX} branches of rows and ${REPORT_LEAVES_MAX} of columns, each up to a field without others inside, ${REPORT_DEPTH_MAX} fields one inside another in rows and columns together, each field of "with" among them, ${SUM_MAX} measures (and as many different aggregates, those of its formulas included) and ${ORDER_BY_MAX} order members: remove the extra ones.`,
  },
  "report.crossings": {
    message: () =>
      `A variant has more than ${REPORT_CROSSINGS_MAX} pairs of a branch of rows and a branch of columns`,
    hint: "Each pair reads the register once more, so all parts are counted together: in a part, branches of rows by branches of columns, where no rows and no cols count as one. Remove a field that stands beside others, a branch of cols, or a part, or move the part to a variant of its own.",
  },
  "report.duplicate": {
    message: (p) =>
      p.first === undefined
        ? `"${p.name ?? "?"}" is repeated in ${p.with ?? "the variant"}`
        : `Field "${p.name}" takes the same from as field "${p.first}"`,
    hint: (p) =>
      p.parent === "screen"
        ? "A field of screen starts from one filter: join the two conditions with and in one filter, or remove the field from screen."
        : p.first === undefined
          ? "Measures, fields of screen and order members are each listed once. A field with its step stands once on a path from the root and not in rows and columns of one part at once; two branches may repeat it. Remove the repeated entry."
          : `Each field of a report has its own from: keep one field, "${p.first}", remove "${p.name}" and name "${p.first}" wherever it was used.`,
  },
  "form.nesting": {
    message: (p) =>
      `A form element of type "${p.child ?? "?"}" is not allowed inside ${p.parent ?? "its parent"}`,
    hint: (p) =>
      `Allowed children of ${p.parent ?? "this parent"}: ${p.expected ?? "see the nesting table"}. A tab goes only into tabs, a column only into table.`,
  },
  "form.limits": {
    message: () => "A form exceeds 8 levels or 200 elements",
    hint: "Flatten nested groups or move part of the elements into a component.",
  },
  "formLayer.limits": {
    message: () =>
      "A form layer exceeds 200 operations, 50 keys in values or 1000 characters in a string",
    hint: "Keep only the operations that differ from the base form; merge repeated settings into one operation and shorten long strings.",
  },
  "formLayer.add-source": {
    message: () =>
      "A form layer operation add must name exactly one source, and it names none or several",
    hint: "Keep exactly one of attribute (the id of a model element), relatedList ({ object, attribute }: the object UUID and the id of its reference attribute) or component (the UUID of an InterfaceComponent object).",
  },
  "interfaceCommand.target": {
    message: () =>
      "An interface command has a wrong set of keys: it names exactly one of action, handler and standard",
    hint: "Use action for a custom action (customActions), handler (with optional requires and writes) for a client handler, standard (with mark or removed) to show a standard action as a command, move or remove it; placement and title are required unless the command is removed. A command carries no rights of its own.",
  },
  "interfaceCommand.standard-id": {
    message: () =>
      "A standard command entry of presentation.commands has an id",
    hint: 'A standard command has only a derived id (<objectUUID>#command:<action>): remove the "id" key.',
  },
  "interfaceCommand.mark": {
    message: (p) =>
      p.expected === "required"
        ? `A standard command "${p.action ?? "?"}" goes both ways and needs mark`
        : `A standard command "${p.action ?? "?"}" has one direction and takes no mark`,
    hint: (p) =>
      p.expected === "required"
        ? 'Declare two commands: "mark": true sets the mark, "mark": false clears it.'
        : 'Remove the "mark" key: the direction of this action is fixed.',
  },
  "interface.name-duplicate": {
    message: (p) =>
      p.expected === "built-in"
        ? `List view "${p.name ?? "table"}" is built in and cannot be declared`
        : `Name "${p.name ?? "?"}" is declared twice in the interface part of the project`,
    hint: (p) =>
      p.expected === "built-in"
        ? 'Remove "table" from interface.listViews: the table view is built in and always allowed.'
        : "Names in handlers, listViews and pages are unique within their array: remove the repeated entry.",
  },
  "customTable.column-type": {
    message: (p) =>
      `Field "${p.field}" does not fit the column type form (logical type, PgEnum or Raw)`,
  },
  "customTable.identity-type": {
    message: () => "identity requires SmallInt, Integer or BigInt type",
  },
  "posting.parse": {
    message: (p) => `Invalid expression: ${p.detail ?? "syntax error"}`,
  },
  "pgEnum.value-duplicate": {
    message: () => "Enum label is already declared earlier in values",
  },
  "debt.not-canonical": {
    message: () =>
      "sql-debt.json lists its units sorted by code units and without duplicates",
    hint: "Run simetra fix once the metadata files are valid and every .sql parses: it sorts the list and removes duplicates and entries that are no longer debt.",
  },
  "declarations.not-canonical": {
    message: () =>
      "A .functions.json file lists its declarations sorted by function (entries without schema first, then by schema and name) and declares each function once",
  },
  "scope.name-reserved": {
    message: () => 'Scope kind name "none" is reserved',
  },
  "schema.reserved": {
    message: () => "Schema simetra belongs to the platform",
    hint: "Choose another schema; the platform keeps its own objects in simetra.",
  },
  "project.database-removed": {
    message: () => 'project.meta.json declares "database", which is not a key',
    hint: 'The platform runs only on postgres, so a project does not choose a database provider. Delete the whole "database" object from project.meta.json.',
  },
  "project.sort-language-invalid": {
    message: () =>
      "sortLanguage is not a canonical language code with a known sort order",
    hint: (p) =>
      `sortLanguage is a BCP 47 code "language[-Script][-REGION]" by which the database and the client sort text. ${
        p.expected === undefined
          ? 'Write a code such as "uk" or "en-US", or remove the field to use "en-US".'
          : `Write "${p.expected}" instead.`
      }`,
  },
  "scope.not-allowed": {
    message: () => 'Enumeration scope can only be "none"',
  },
  "type.cross-scope-not-allowed": {
    message: () => "Only Ref type accepts crossScope",
  },
  "type.default-not-allowed": {
    message: () =>
      "defaultValue is not allowed for an array, allowedTypes, Bytes, Json or RichText value",
    hint: "Such a value has no scalar literal that would make a valid column DEFAULT.",
  },
  "type.default-mismatch": {
    message: () => "defaultValue does not match the logical type",
    hint: "Boolean takes a boolean; SmallInt and Integer take a number; BigInt and Numeric take a number or a string; UUID, String, Text, Date, DateTime and a Ref to an enumeration take a string.",
  },
  "type.default-fill-mismatch": {
    message: () => "defaultValue fill does not match the logical type",
    hint: (p) =>
      p.expected
        ? `Use ${p.expected} for this type.`
        : "fill applies only to a scalar DateTime (now), Date (today) or UUID (newUuid).",
  },
  "type.default-empty-mismatch": {
    message: () => "defaultValue empty does not match the logical type",
    hint: (p) =>
      p.expected
        ? `Use ${p.expected} for this type.`
        : "empty applies only to an array (true) or a scalar Json (object or array).",
  },
  "type.default-invalid": {
    message: () => "defaultValue is outside the type",
    hint: "SmallInt and Integer take an integer in range; BigInt takes a safe integer or an int8 integer string; Numeric fits precision and scale, a string being a plain decimal; String fits length; Date is YYYY-MM-DD; DateTime is ISO 8601 with a zone; UUID is a UUID string.",
  },

  // --- Стадія 1: файли ---
  "project.missing": {
    message: () => "project.meta.json is missing",
    hint: "Every command that reads the metadata directory needs this file: it names the project. Nothing changed. Create project.meta.json at the root of metadata/, or run the command in the metadata directory.",
  },
  "project.timezone-unknown": {
    message: (p) =>
      `Time zone "${p.timezone}" is not a known region name "Area/City" or "UTC"`,
    hint: 'The project "timezone" is an IANA region name or "UTC": the database and the client read short names (EET, IST, CST) and offsets differently. Set "timezone" in project.meta.json to a name such as "Europe/Kyiv", or to "UTC".',
  },
  "file.unknown-path": {
    message: () => "File is not part of the metadata layout",
    hint: "Objects live in <kind folder>/<Name>/<Name>.meta.json with optional <Name>.module.ts, <Name>.form.ts and <Name>.sql; shared SQL lives in sql/<schema>/<file>.sql.",
  },
  "file.movements-block": {
    message: (p) =>
      p.line === undefined
        ? `Invalid movement query block: ${p.detail}`
        : `Invalid movement query block at line ${p.line}: ${p.detail}`,
    hint: "Movement queries live in <Document>.sql between '-- @movements <Register>' and '-- @end'.",
  },
  "file.movements-marker-indented": {
    message: (p) =>
      `Marker at line ${p.line} is indented and is not recognized as a movement query marker`,
    hint: "Markers '-- @movements' and '-- @end' must start at the beginning of the line; an indented one is treated as a plain comment.",
  },
  "sql.parse": {
    message: (p) =>
      `SQL syntax error at line ${p.line}, column ${p.column}: ${p.detail}`,
  },
  "sql.statement-not-allowed": {
    message: (p) =>
      p.detail === "kindModule"
        ? `${p.statement} (${p.class}) at line ${p.line} is not allowed in the .sql module of a kind object`
        : p.detail === "rowRuleName"
          ? `CHECK at line ${p.line} has no constraint name`
          : p.detail === "clusterObject"
            ? `${p.statement} at line ${p.line} targets a cluster-level object, which the application database does not own`
            : p.detail === "unknownObjectType"
              ? `${p.statement} at line ${p.line} targets an object type the compiler does not know`
              : p.detail === undefined || p.detail === "allInSchema"
                ? `${p.statement} at line ${p.line} is not allowed in a .sql file`
                : `${p.statement} at line ${p.line} is not allowed in a .sql file: ${p.detail}`,
    hint: (p) =>
      p.detail === "kindModule"
        ? (KIND_MODULE_REPLACEMENT[String(p.class)] ?? KIND_MODULE_GENERAL)
        : p.detail === "rowRuleName"
          ? "Name the row rule: ALTER TABLE <table> ADD CONSTRAINT <name> CHECK (…). The name identifies the constraint in the database and in explain."
          : p.detail === "clusterObject"
            ? p.feature === "database"
              ? "CONNECT and logins are an operator operation, not desired state; see docs/external-writer.md of the application."
              : "A cluster-level object is outside the desired state of the application database."
            : p.detail === "unknownObjectType"
              ? "Use a GRANT/REVOKE or COMMENT form on an object of the application database."
              : p.detail === "allInSchema"
                ? "Grant on each object: ON ALL … IN SCHEMA is a one-off action, not a catalog state."
                : p.feature === "rowLevelSecurity"
                  ? "Row-level security is a property of the table: set rowLevelSecurity on the table in metadata instead of ALTER TABLE."
                  : p.feature === "publication"
                    ? "The provider creates publications; a .sql file manages only their membership: use ALTER PUBLICATION … ADD/DROP/SET TABLE."
                    : ".sql files hold objects the model does not own: functions, procedures, aggregates, triggers, views, materialized views, policies, grants, default privileges, comments, extensions, sequences, domains, publication membership (ALTER PUBLICATION), REPLICA IDENTITY and function settings. Tables, indexes and enum types are metadata objects; DROP and data changes are not desired state.",
  },
  "sql.unit-duplicate": {
    message: (p) =>
      `${p.identity} at line ${p.line} is already defined by ${p.first}`,
    hint: "A function is identified by schema, name and argument types; a trigger or policy by its table and name; a grant by its object, grantees and privileges.",
  },
  "sql.grant-target-unqualified": {
    message: (p) =>
      p.reason === "typeReference"
        ? `${p.statement} at line ${p.line} has a %TYPE reference in the signature of ${p.target}`
        : p.reason === "argumentType"
          ? `${p.statement} at line ${p.line} has an argument type without a schema in ${p.target}`
          : `${p.statement} at line ${p.line} has a target without a schema: ${p.target}`,
    hint: "The target of a verbatim GRANT/REVOKE must be schema-qualified and free of %TYPE, and each argument type must be schema-qualified or a built-in catalog type: the compiler keys the grant by the file schema, while Postgres resolves an unqualified name, type or %TYPE by the session, so the key could name another object. Write schema.name (for a function schema.name(argument types)), spell each argument type out and qualify a non-built-in one, e.g. public.citext.",
  },
  "sql.generated-grant": {
    message: (p) =>
      `Privileges on ${p.object} are generated from the metadata; this statement contradicts them`,
    hint: "Remove the statement; simetra fix removes it when every target belongs to the platform — a statement that also names other objects is split by hand. An external role gets EXECUTE on a policy function from TO of the calling policy, and may be granted a declared function only when its declaration has the caller user and a check.",
  },
  // Форма — політика, тригер чи DML тіла функції (Правило 1); заміна
  // політики й тригера — та сама, що підказує модуль виду, а тілу підказка
  // називає, хто пише таблицю виду.
  "sql.kind-table-verbatim": {
    message: (p) =>
      kindTableVerbatim(p) +
      (p.unqualified === "yes" ? UNQUALIFIED_NOTE.message : ""),
    hint: (p) =>
      kindTableVerbatimHint(p) +
      (p.unqualified === "yes" ? UNQUALIFIED_NOTE.hint : ""),
  },
  "sql.function-body-statement": {
    message: (p) =>
      p.statement === "nonLiteralExecute"
        ? `Function ${p.function} at line ${p.line} runs EXECUTE of a non-literal text`
        : p.statement === "dynamicText"
          ? `Function ${p.function} at line ${p.line} calls a function that executes SQL text`
          : p.statement === "language"
            ? `Function ${p.function} at line ${p.line} is written in a language other than sql and plpgsql`
            : p.statement === "unread"
              ? `Function ${p.function} at line ${p.line} has a part the compiler could not read`
              : p.statement === "longText"
                ? `Function ${p.function} at line ${p.line} has a string, comment or quoted text too long for the compiler to read; the function itself may be correct`
                : `Function ${p.function} at line ${p.line} runs ${p.statement}, which a function body may not run`,
    hint: "The body of a function or procedure, in any .sql file and in SQL debt too, runs only allowlisted statements: SELECT, INSERT, UPDATE, DELETE, MERGE, LOCK, SET LOCAL, CALL, NOTIFY, REFRESH MATERIALIZED VIEW of a view of the model, DO, and temporary tables of the body itself (CREATE TEMP TABLE … ON COMMIT DROP and their DROP). The text of a literal EXECUTE and a DO block follow the same list. A non-literal EXECUTE, a call of a function that executes SQL text (query_to_xml, ts_stat, dblink, cron.schedule and the like), another language or a part the compiler cannot read cannot be judged, so they are refused too. A plain '…' string may have any length when it is one literal (join parts with ||, not with a line break between quotes); split any other text longer than about 300 characters (a comment, $…$, E'…', a quoted name) into shorter parts. Otherwise rewrite the function without the statement or move the change into metadata or a migration.",
  },
  "sql.function-body-session-setting": {
    message: (p) =>
      p.form === "reset"
        ? `Function ${p.function} at line ${p.line} runs RESET${p.setting === undefined ? " ALL" : ` ${p.setting}`}, which changes the session past the transaction`
        : p.form === "setConfig"
          ? `Function ${p.function} at line ${p.line} calls set_config(${p.setting === undefined ? "…" : `'${p.setting}'`}, …) without the literal true as its third argument, so the setting outlives the transaction`
          : `Function ${p.function} at line ${p.line} runs SET${p.setting === undefined ? "" : ` ${p.setting}`} without LOCAL, so the setting outlives the transaction`,
    hint: "A connection of the command pool serves the next command of another user, so a function body changes a session setting only for its own transaction: SET LOCAL <setting> = <value>, or set_config('<setting>', <value>, true) with the literal true. SET without LOCAL and RESET change the session past the transaction (a statement_timeout or lock_timeout left behind would break the commands of other users), so they are refused in every .sql file, SQL debt included. A setting the whole call needs can also be a SET option of CREATE FUNCTION: Postgres restores it when the function returns.",
  },
  "sql.function-body-temp-type": {
    message: (p) =>
      `Function ${p.function} at line ${p.line} creates temporary table ${p.table}, named after a type of pg_catalog`,
    hint: "A temporary table also creates a row type of the same name in pg_temp, and Postgres looks up type names in pg_temp before pg_catalog. Until the end of the transaction such a table would replace the builtin type (uuid, text, int4 and the like) for every unqualified cast and declaration of the command. Give the temporary table of the body a name that is not a type of pg_catalog.",
  },
  "sql.function-body-session-builtin": {
    message: (p) =>
      `Function ${p.function} at line ${p.line} calls ${p.call}, which changes session state beyond the transaction`,
    hint: (p) =>
      outlivesAdvice(String(p.call)) ??
      "This builtin leaves state that outlives the transaction in a pooled connection; do not call it in a function body.",
  },
  "sql.platform-function-call": {
    message: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.function}, a platform or generated function application SQL may not call`,
    hint: (p) =>
      p.grouped !== undefined
        ? `${p.function} returns the ungrouped rows of a virtual table, for reports of the platform only: a measure in its row is one term of a sum, not a balance or a turnover. Application SQL reads the grouped function: call ${p.grouped} instead, with the same arguments; it returns the same columns, one row per key.`
        : `Application SQL calls only the platform functions that read, such as simetra.current_user_id(), and only the generated functions that read: lookups of predefined items, virtual tables of registers and membership functions. The other platform functions write the platform's tables and identities, and the other generated functions (save, post and unpost of a document, totals recalculation, movement wrappers, trigger functions) write tables of kinds: called from application SQL they would act past the commands and the rights.`,
  },
  "sql.expression-call-not-allowed": {
    message: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.call}, a function an expression may not call`,
    hint: `Postgres evaluates a view, a policy expression and the default, generated, CHECK and index expressions of an adopted table on every read or write, also by the API role, so they call only allowlisted builtins (unqualified or pg_catalog.<name>), functions of the model by schema and name, and listed provider functions (a Supabase session function, such as auth.uid(), is sql.provider-function-foreign). A column default may also call nextval('<schema>.<sequence>') of a sequence of the model. set_config, functions that execute SQL text and other functions are refused in every file, debt included. Move the logic into a function of the model and call it by its qualified name, or into a command of the object.`,
  },
  "sql.provider-function-foreign": {
    message: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.function}(), a Supabase session function that the database of the project does not have${p.chain === undefined ? "" : `: ${p.chain}`}`,
    hint: (p) =>
      `${FOREIGN_FUNCTION_HINT[String(p.function)] ?? FOREIGN_FUNCTION_HINT_FALLBACK} The same applies to every expression, function head and function body of application SQL.`,
  },
  "sql.scope-set-direct-call": {
    message: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.call} directly, the set function of ${p.kind === "" ? "a scope kind without an id" : `scope kind ${p.kind}`}; only the platform may call it`,
    hint: (p) =>
      `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.(p.name) ?? ""}${SET_FUNCTION_OVERLOAD(p.call)}${p.kind === "" ? `${FIX_IDS} Then compile again: the replacement carries the id of the kind.` : `Call ${p.wrapper} instead: the scope pin and the actor snapshot narrow only that call. An external role cannot execute it: a policy with such a role in TO calls a policy function in a closed schema, and that function calls ${p.wrapper}. If adding the scope kind was refused with this error, nothing was written: write the kind into project.meta.json yourself with "id": "${p.kind}", remove the record of ${p.call} from its .functions.json, if there is one, and make the replacements.`}`,
  },
  "sql.dimension-values-direct-call": {
    message: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.call} directly, the values function of access dimension "${p.dimension}"; only the platform may call it`,
    hint: (p) =>
      `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.(p.name) ?? ""}${SET_FUNCTION_OVERLOAD(p.call)}Remove the call: a direct call reads the values past the actor snapshot. To limit rows by the dimension, give the grant of a role "extent": { "dimension": "${p.dimension}" }. For any other need write your own function with its own query; a policy calls it as a policy function in a closed schema.`,
  },
  "sql.namespace-conflict": {
    message: (p) =>
      `${p.identity} at line ${p.line} takes ${p.key} in ${catalogOf(p.space)}, already taken by ${p.other}`,
    hint: "Postgres keeps functions, procedures and aggregates in one catalog (pg_proc, by name and argument types); tables, views, materialized views, sequences and indexes in another (pg_class); enum types, domains and the row types of tables and views in a third (pg_type). Objects of different classes cannot share a name there: rename one of them or put it in another schema.",
  },
  // Для `dynamicSql` рядок — це оператор у тілі, а не початок функції, тож
  // текст ставить його до самого оператора; решта проблем — про функцію цілком.
  "sql.closed-shell": {
    message: (p) => {
      const problem = CLOSED_SHELL_PROBLEM[String(p.problem)] ?? p.problem
      return p.problem === "dynamicSql"
        ? `Function ${p.function} is outside the closed shell: ${problem} at line ${p.line}`
        : `Function ${p.function} at line ${p.line} is outside the closed shell: ${problem}`
    },
    hint: CLOSED_SHELL_HINT,
  },
  // Одиниця боргу (`unit: "debt"`, `docs/architecture/application-sql.md`
  // «`search_path` і динамічний текст») — модуля прийнятої таблиці чи
  // спільного файлу — судиться лише платформним префіксом: текст називає, що
  // прибрати, і підказує конверсію.
  "sql.command-context-write": {
    message: (p) =>
      debtNonLiteral(p)
        ? `Debt SQL unit ${p.name} calls set_config with a setting name that is not a literal, so it can write a platform setting (simetra.*): write the name as a literal`
        : p.unit === "debt"
          ? `Debt SQL unit ${p.name} changes a platform session setting: remove ${debtRemoval(p)}`
          : `SQL unit ${p.name} changes a platform session setting (${commandContextForm(p.form) ?? p.form})`,
    hint: (p) =>
      debtNonLiteral(p)
        ? DEBT_NON_LITERAL_HINT
        : p.unit === "debt"
          ? DEBT_PLATFORM_WRITE_HINT
          : COMMAND_CONTEXT_HINT,
  },
  "sql.head-not-allowed": {
    message: (p) =>
      `${p.head} at line ${p.line} runs ${headConstruct(p.construct) ?? p.construct}${p.detail === undefined ? "" : ` (${p.detail})`}: ${p.chain}`,
    hint: `Functions of kind modules, subscription handlers, scope set functions, access dimension value functions and movement query blocks run in the middle of a command or of a policy, so the compiler accepts only what its allowlist names. A handler only checks: it reads with SELECT … INTO, assigns NEW and raises errors; it writes no table, runs no EXECUTE, CALL, SET or cursor, and no ASSERT (a session setting can switch ASSERT off: use IF … THEN RAISE). Every other head and every function it calls is a query function: LANGUAGE sql, a string body of exactly one SELECT, SET search_path = '' and no other SET option except a fixed value of a date, number or text format setting, such as "TimeZone". They read only qualified tables of kinds, adopted tables and views of the model, and call only query functions of the model, simetra.current_user_id(), generated functions that read, the listed provider functions (a Supabase session function, such as auth.uid(), is sql.provider-function-foreign) and builtins of the head allowlist: pure functions without session, connection or request state. Of the session they read only current_setting('request.jwt.claims', …) with the name as a plain literal. In a view or a policy a builtin is written as pg_catalog.<name>. Move a write into a command of the object or a TypeScript hook.`,
  },
  "sql.domain-check-not-allowed": {
    message: (p) =>
      `CHECK of domain ${p.domain} at line ${p.line} runs ${headConstruct(p.construct) ?? p.construct}${p.detail === undefined ? "" : ` (${p.detail})`}: ${p.chain}`,
    hint: `Postgres runs the CHECK of a domain whenever a value is cast to it, also in the middle of a command or of a policy, so the CHECK follows the rules of a query function: it calls only allowlisted builtins written as pg_catalog.<name> and query functions of the model, and reads only qualified tables of kinds, adopted tables and views of the model. Move other logic into a command of the object or a TypeScript hook.`,
  },
  "sql.head-settings": {
    message: (p) =>
      `Function ${p.function} at line ${p.line} computes a day or a time${p.through === undefined ? "" : ` through ${p.through}`}, and does not set TimeZone`,
    hint: `A scope set function, an access dimension value function and a policy function answer in the time zone of the session. The platform sets UTC in its own transactions, but an external login sets its own zone, so the same person could get other rows there. Add SET "TimeZone" = 'UTC' (or the zone the day is counted in) to the CREATE FUNCTION statement, and SET "DateStyle" = 'ISO, MDY' if the function compares a date as text; or compute with now() AT TIME ZONE '<zone>'.`,
  },
  "sql.function-settings-shell": {
    message: (p) =>
      p.target === "notModel"
        ? `ALTER FUNCTION ${p.function} changes ${p.setting === "*" ? "every setting (RESET ALL)" : p.setting} of a function the application did not create`
        : `ALTER FUNCTION ${p.function} changes ${p.setting === "*" ? "every setting (RESET ALL)" : p.setting} of a function whose shell only its CREATE sets`,
    hint: (p) =>
      p.target === "notModel"
        ? "The form of a generated function, a platform function or a function of the database provider is held by the platform (or the provider); ALTER FUNCTION on it would change it past the generator. Remove the ALTER FUNCTION statement."
        : "The platform checks the shell (volatility, SECURITY, search_path, SET options) of kind module functions, subscription handlers, scope set functions, access dimension value functions and every function they call in the CREATE FUNCTION statement; a separate ALTER FUNCTION would change it past that check. Move the option into CREATE FUNCTION and remove the ALTER FUNCTION statement.",
  },
  "sql.function-overload": {
    message: (p) =>
      `${p.identity} at line ${p.line} overloads ${p.function}: a function of a kind module has one signature`,
    hint: "Give each function of a kind module its own name in the schema: an overload makes a call resolve by argument types, which the frame cannot check.",
  },
  "sql.row-rule-grammar": {
    message: (p) =>
      `Row rule on ${p.table} at line ${p.line} is outside the row rule grammar: ${p.construct}`,
    hint: ROW_RULE_GRAMMAR,
  },
  "sql.row-rule-foreign-table": {
    message: (p) =>
      `Row rule at line ${p.line} targets ${p.table}, which is not a table of this object`,
    hint: "A row rule of a kind module constrains only the tables of its own object: move it to the module of the object that owns the table.",
  },
  "sql.row-rule-outside-module": {
    message: (p) =>
      `Row rule on ${p.table} at line ${p.line} is outside the .sql module of a kind object`,
    hint: "A row rule belongs to the .sql module of the kind object that owns the table; an adopted table describes its checks in its metadata (checks).",
  },
  "sql.row-rule-name-taken": {
    message: (p) =>
      `Row rule ${p.name} at line ${p.line} reuses the name of another constraint of ${p.table}`,
    hint: "Postgres keeps the constraint names of a table in one namespace, including the checks the kind derives: give the row rule its own name.",
  },
  "sql.bare-current-user": {
    message: (p) =>
      `${p.clause} of ${p.policy} at line ${p.line} calls simetra.current_user_id() outside the uncorrelated subquery (select simetra.current_user_id())`,
    hint: "Write the call exactly as (select simetra.current_user_id()): a bare call runs once per row, while the uncorrelated subquery is evaluated once per statement as an init plan.",
  },
  "sql.debt-grows": {
    message: (p) =>
      `${p.identity} at line ${p.line} is verbatim SQL debt that sql-debt.json does not list`,
    hint: "Debt only shrinks: introspect alone writes sql-debt.json, fix only removes entries. Express the statement through metadata (a kind property, an EventSubscription) or as a function in the closed shell (LANGUAGE sql or plpgsql, explicit volatility, SECURITY DEFINER only with SET search_path = ''); moving it from a kind module to sql/ does not make it acceptable. A grant to an external role is a declaration, not debt, only when it names the role and schema-qualified application objects: ON TABLE schema.table (a CustomTable or a view), EXECUTE ON FUNCTION schema.name(types), USAGE or SELECT ON SEQUENCE of a CustomTable column, USAGE ON SCHEMA; not ALL … IN SCHEMA, WITH GRANT OPTION or PUBLIC. A role with a name of the platform, the provider or Supabase (anon, authenticated, service_role, simetra_user, …; any pg_*) is never external: give the login another name.",
  },
  "sql.debt-session-write": {
    message: (p) =>
      `Debt SQL unit ${p.name} changes a protected session setting: remove ${debtRemoval(p)}`,
    hint: "Debt SQL (of an adopted table or of a shared sql/ file, listed in sql-debt.json) may change the role or the request claims (request.jwt.*) while it stays debt, but in the middle of a command such a change would swap the user the rights policies see: code that runs inside a command (kind module functions, subscription handlers, scope set functions) calls only query functions, which have no such write (sql.head-not-allowed). A function in the closed shell is not debt, and there the same write is an error. Remove the named statement when you convert the unit. A call of a function that executes SQL text counts as such a change.",
  },
  "sql.debt-extension-schema": {
    message: (p) =>
      `Extension ${p.extension} is created ${p.schema === undefined ? "without SCHEMA" : `in schema ${p.schema}`}, outside the schemas of the database provider`,
    hint: "Postgres picks an overload by the argument types, so a function of an extension in a schema of the application can be reached by a call that looks like a call of a model function with the same name; the compiler does not resolve signatures. An extension without SCHEMA lands in a schema of the session's search_path. Move the extension into a schema of the database provider: ALTER EXTENSION <name> SET SCHEMA extensions in the database, and write SCHEMA extensions in CREATE EXTENSION.",
  },
  "sql.definer-reads-rls": {
    message: (p) =>
      `${definerReads(p.form).subject(p)}, ${definerReadsWhat(p)}`,
    hint: (p) => definerReads(p.form).hint,
  },
  "sql.definer-caller-unchecked": {
    message: (p) =>
      `Function ${p.function} at line ${p.line} is SECURITY DEFINER and ${p.roles} can execute it, but nothing names the check of its caller`,
    hint: "A SECURITY DEFINER function runs as its owner, who bypasses row level security, so a role of the API that can execute it acts past the rights. Such a function is refused in any .sql file, SQL debt included, until it takes a platform form or names the check of its caller: link it to a scope kind as its set function (or to an access dimension as its values function), or declare its signature in the .functions.json next to its .sql, with the caller user and a check. A check names an object with a rights contract, and a CustomTable has none: make a function over adopted tables SECURITY INVOKER where the grants and policies of the caller are enough, or promote the table first. Otherwise make it SECURITY INVOKER, revoke EXECUTE from PUBLIC, from each API role, from the command role and from any other platform, provider or predefined role the grant names (a named grant to an external role alone is allowed, with a warning), or write the operation as a command or a TypeScript hook.",
  },
  "sql.policy-helper-correlated": {
    message: (p) =>
      `Function ${p.function} cannot serve the policy that calls it: ${POLICY_FUNCTION_REASON[p.reason as PolicyFunctionReason] ?? p.reason}. A function that a verbatim policy calls must be a policy function; this one is at line ${p.line}${p.detail === undefined ? "" : ` (${p.reason === "openSchema" ? "opened by" : "also"}: ${p.detail})`}`,
    hint: (p) => policyFunctionHint(p),
  },
  "sql.closed-function-call": {
    message: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.function}; only verbatim policies and functions of the same schema may call a policy function or any other function of a closed schema that holds a policy function`,
    hint: (p) =>
      `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.(p.name) ?? ""}This caller would run the function for a role that must not name it. If a policy calls the function itself, move the logic this caller needs to another function that no policy calls, in a schema without policy functions, and call that one; moving the policy function does not help. If the function itself calls a policy function, first move the shared logic out in the same way. Otherwise move the function to a schema without policy functions, or move the policy functions to a schema of their own. Declare a moved SECURITY DEFINER function in the .functions.json next to its .sql, with callers: [] when only a trigger or the owner runs it; a procedure or an aggregate cannot be declared.`,
  },
  "sql.declaration-target-missing": {
    message: (p) =>
      `Declaration of ${p.function} names a function that ${p.sqlFile} does not create`,
    hint: "A .functions.json file declares only functions of its sibling .sql file. Fix the schema or the name of the entry, move the entry beside the file that creates the function, or remove it.",
  },
  "sql.declaration-overload": {
    message: (p) =>
      `Declaration of ${p.function} is ambiguous: ${p.count} routines share this name`,
    hint: "A declaration tells a function by its schema and name only. Give the declared function its own name in the schema.",
  },
  "sql.declaration-duplicate": {
    message: (p) => `${p.function} is already declared at ${p.first}`,
    hint: "A function has one declaration. Keep one entry and remove the other; an entry without schema takes the defaultSchema of the project.",
  },
  "sql.function-argument-type-reference": {
    message: (p) =>
      `EXECUTE of ${p.function} cannot be generated: the argument type ${p.argument} is a column type reference`,
    hint: "The function keeps the column type from the time of CREATE, while a grant resolves %type anew, so after a change of the column type the grant would hit another overload, and without the grant the function would keep EXECUTE from PUBLIC. Write the argument type explicitly.",
  },
  "sql.declaration-platform-form": {
    message: (p) =>
      `${p.function} is a platform form (${p.form}): its EXECUTE comes from the metadata, not from a declaration`,
    hint: "Only the owner has EXECUTE on the set function of a scope kind and on the values function of an access dimension: the platform alone calls them. Subscription handlers and policy functions get their grants from the platform. Remove the declaration of this function.",
  },
  "sql.declaration-platform-form-widens": {
    message: (p) =>
      p.declined === undefined
        ? `${p.function} became a platform form (${p.form}): its declaration is removed, and the form also grants EXECUTE to ${p.roles}`
        : `${p.function} became a platform form (${p.form}), but its declaration is not removed: the form would also grant EXECUTE to ${p.roles}; if these roles may call it, remove its record from the .functions.json by hand, otherwise stop calling it from those policies`,
    hint: "The platform derives EXECUTE of a policy function from TO of the policies that call it, and these roles are wider than the callers the declaration named. Check that these roles may call the function, or keep it out of those policies.",
  },
  "sql.declaration-execute-widened": {
    message: (p) =>
      `The declaration of ${p.function} now grants EXECUTE to ${p.roles}, which the previous declaration did not`,
    hint: "Check that these roles may call the function. A function that acts as its owner (SECURITY DEFINER) must also apply a rights check for them.",
  },
  "sql.declaration-check-missing": {
    message: (p) =>
      `${p.function} is SECURITY DEFINER and acts for a user (callers user or command), but its declaration names no check`,
    hint: "A SECURITY DEFINER function runs as its owner, who bypasses row level security, and the command role acts for the user, so a command hook with an id from the client would read past the rights. Name the check in the declaration (check: action, object, row or scope), make the function SECURITY INVOKER, or declare it without callers.",
  },
  "sql.declaration-check-form": {
    message: (p) =>
      `The check of ${p.function} does not fit its object or signature (${p.reason})`,
    hint: "Name an object with rights, one of its actions and at most one target: row or scope, the name of a uuid IN parameter of the function. The target is required when the action reads the row carrier (scope, ownership, dimension, container) and forbidden otherwise; row only for an object whose key is one uuid column (a register has no such key: use scope); create takes scope or no target, and not on the root of a scope kind. The check is for SECURITY DEFINER functions only.",
  },
  "sql.declaration-check-not-applied": {
    message: (p) =>
      `${p.function} is SECURITY DEFINER, and its body does not prove the named check (${p.reason})`,
    hint: "The named check counts only once the body applies it through the call guard: the first statement of the outer block (no DECLARE or EXCEPTION section) is PERFORM simetra.rights_require('<action>', '<kind label>', <row parameter or NULL>) — rights_require_scope for a scope target — with exactly the declared action, kind label and target parameter. Otherwise remove the check from the declaration or make the function SECURITY INVOKER.",
  },
  "sql.declaration-anonymous-definer": {
    message: (p) =>
      `${p.function} is SECURITY DEFINER and declares the anonymous caller`,
    hint: "A role without a session has no user to check, so a SECURITY DEFINER function would read past the rights for anyone. Remove anonymous from the callers or make the function SECURITY INVOKER.",
  },
  "sql.default-privileges-execute": {
    message: (p) =>
      `ALTER DEFAULT PRIVILEGES at line ${p.line} grants privileges on functions created later`,
    hint: "Default privileges would give EXECUTE to future functions past the grants the platform derives, and only the platform derives EXECUTE. Remove the statement and declare the callers of each function in its .functions.json; a REVOKE of default privileges stays allowed.",
  },
  "sql.debt-stale": {
    message: (p) =>
      `sql-debt.json lists ${p.identity}, which is no longer verbatim SQL debt`,
    hint: "The unit is gone or now has a closed form. Run simetra fix: it removes exactly such entries. Debt only shrinks: a removed entry comes back only through introspect.",
  },
  "rewrite.ambiguous-name": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a name cannot be resolved for the rename: ${p.detail}`,
    hint: 'Qualify the column with its table alias (c.name), give the promoted table an alias, rename the PL/pgSQL variable or schema-qualify the table, then promote again. "capture" means the name would lead to another source after the promotion; "search-path" means a schema outside the model precedes the table in search_path.',
  },
  "rewrite.unqualified-table": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: an unqualified table name depends on the caller's search_path: ${p.detail}`,
    hint: "Qualify the table with its schema or give the function SET search_path.",
  },
  "rewrite.unsupported": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: this reference cannot be rewritten in place: ${p.detail}`,
    hint: "Rewrite the construct by hand so that each renamed name is written out (an ON clause instead of USING, an explicit column list, an alias for an output column), then promote again.",
  },
  "rewrite.trigger-binding": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a NEW/OLD field cannot be rewritten: ${p.detail}`,
    hint: "One function body serves every table it is bound to: split the function per table or promote the tables together so they rename the column the same way.",
  },
  "rewrite.label-literal": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a string literal equals a consumer label that the promotion replaces: ${p.detail}`,
    hint: "After the promotion the data carries the kind label: compare with the kind label instead of the old value.",
  },
  "rewrite.dynamic-sql": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: dynamic SQL cannot be rewritten statically: ${p.detail}`,
    hint: "Replace EXECUTE with static SQL, or rewrite the function by hand before the promotion.",
  },
  "rewrite.unresolved-type": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a %TYPE reference does not resolve: ${p.detail}`,
    hint: "Write the type as schema.table.column%TYPE of a table of the model, or use the column's type directly.",
  },
  "rewrite.body-quoting": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: the body is not in dollar quotes, so positions in it cannot be mapped: ${p.detail}`,
    hint: "Put the function body in dollar quotes ($fn$ … $fn$).",
  },
  "rewrite.verification-failed": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: the rewritten body does not match the expected statements: ${p.detail}`,
    hint: "The rewriter refused instead of guessing; put the statements on separate lines or rewrite the function by hand.",
  },
  "rewrite.contract-change": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: the promotion changes the shape of a result: ${p.detail}`,
    hint: "A star, a whole row or a table row type follows the new columns of the kind; list the columns explicitly where callers depend on the old shape. An INSERT without a column list breaks because the promotion adds and removes columns: list the columns.",
  },
  "rewrite.dynamic-sql-unscoped": {
    message: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: dynamic SQL may reach the promoted table, and static analysis cannot see it: ${p.detail}`,
  },
  "sql.dependency-cycle": {
    message: (p) =>
      p.line === undefined
        ? `${p.identity} is part of a dependency cycle: ${p.cycle}`
        : `${p.identity} at line ${p.line} is part of a dependency cycle: ${p.cycle}`,
    hint: "Each object in the cycle needs the next one to exist first, so no creation order exists. Unqualified names match objects of every schema, because the search_path is not known when compiling: qualify names with their schema so that a reference reaches only the object it means. A real cycle has to be broken by changing one of the objects.",
  },

  "file.orphan": { message: (p) => `No ${p.expected} next to this file` },
  "file.invalid-json": { message: (p) => `Invalid JSON: ${p.detail}` },
  "file.schema": { message: (p) => String(p.detail) },
  "file.unknown-key": {
    message: (p) =>
      p.kind === undefined
        ? `Unknown key "${p.key}"`
        : `Unknown key "${p.key}" in ${/^[AEIOU]/.test(String(p.kind)) ? "an" : "a"} ${p.kind} file`,
    hint: "Metadata files are strict at every depth: only keys the JSON Schema of the kind declares are allowed, and a key valid on one object is unknown on another. Fix the spelling against the schema, move the key to the object that declares it, or remove it.",
  },
  "file.kind-mismatch": {
    message: (p) =>
      `Folder ${p.dir}/ holds ${p.expected} objects, but kind is ${p.actual}`,
  },
  "file.name-mismatch": {
    message: (p) =>
      `Folder and file name must equal the logical name "${p.name}"`,
  },

  // --- Стадія 2: ідентичність, імена, посилання ---
  "identity.id-missing": {
    message: () => "id is missing",
    hint: FIX_IDS,
  },
  "identity.id-duplicate": {
    message: (p) => `id ${p.id} is already used in ${p.firstFile}`,
    hint: "Ids are never reused; assign a new id to one of the elements.",
  },
  "identity.physical-name-missing": {
    message: () => "physicalName is missing",
    hint: FIX_PHYSICAL_NAMES,
  },
  "identity.kind-label-missing": {
    message: () => "kindLabel is missing",
    hint: FIX_PHYSICAL_NAMES,
  },
  "identity.kind-label-retained": {
    message: () =>
      "Without a single-column uuid key this object can no longer be a target of polymorphic references; kindLabel is kept because it is assigned once",
  },
  "identity.kind-label-duplicate": {
    message: (p) => `kindLabel "${p.label}" is already used in ${p.firstFile}`,
    hint: "Kind labels are unique across the project and assigned once; give one of the objects a new label.",
  },
  "identity.assigned-once-changed": {
    // `objectFile` є лише тоді, коли схема об'єкта успадкована з обох боків:
    // діагностика стоїть на проєкті, і текст мусить назвати об'єкт.
    message: (p) =>
      p.objectFile === undefined
        ? `${p.field} is assigned once and cannot change: "${p.before}" became "${p.after}"`
        : `Schema of ${p.objectFile} changed from "${p.before}" to "${p.after}": it inherits defaultSchema, and the schema is assigned once`,
    hint: (p) =>
      p.objectFile === undefined
        ? "Restore the previous value. A rename keeps physical names; a different table or column is a new element with a new id."
        : `Restore defaultSchema, or give ${p.objectFile} an explicit schema "${p.before}".`,
  },
  "identity.name-duplicate": {
    message: (p) => `Name "${p.name}" is already declared in ${p.scope}`,
  },
  "identity.name-case": {
    message: (p) =>
      `Name "${p.name}" does not follow the project naming style ${p.style}`,
  },
  "identity.name-reserved": {
    message: (p) =>
      p.sectionsKey !== undefined
        ? `Name "${p.name}" is taken: rows of the kind ${p.kind} hold their tabular sections under this key`
        : `Name "${p.name}" is taken by a standard element of the kind ${p.kind}`,
    hint: "A name of the platform cannot name an element of the object: rename the element.",
  },
  "reference.unresolved": {
    message: (p) => `${p.kind} "${p.name}" does not exist`,
    hint: "References name the declared element by its logical name (a standard attribute in the project naming style): fix the spelling or declare the element.",
  },
  "interface.command-action-unknown": {
    message: (p) =>
      `The action "${p.name}" of an interface command is not a custom action of ${p.kind} "${p.object}"`,
    hint: (p) =>
      p.replacement === undefined
        ? `action names only an entry of customActions of the object (declared: ${p.actions || "none"}). Fix the name or declare the action there.`
        : p.replacement === "none"
          ? `"${p.name}" is a standard action of the kind that has no command: remove this command or name a custom action (declared: ${p.actions || "none"}).`
          : `"${p.name}" is a standard action of the kind: replace "action": "${p.name}" with "standard": "${p.name}"${p.replacement === "two-way" ? `, add "mark": true (sets the mark) or "mark": false (clears it)` : ""} and remove the "id" key. If the object has no standard command for it, remove this command.`,
  },
  "interface.command-requires-unknown": {
    message: (p) =>
      `requires names "${p.name}", which is not an action of ${p.kind} "${p.object}"`,
    hint: (p) =>
      `requires names a standard action of the kind or a custom action of the same object (${p.actions}). Use one of them, declare "${p.name}" in customActions, or remove "requires".`,
  },
  "interface.standard-command-unknown": {
    message: (p) =>
      `${p.kind} "${p.object}" has no standard command ${p.command}`,
    hint: (p) =>
      p.commands
        ? `A standard entry only moves or removes a command the platform derives. Remove this entry or name one of: ${p.commands}.`
        : "A standard entry only moves or removes a command the platform derives, and this object has none: remove this entry.",
  },
  "interface.standard-command-duplicate": {
    message: (p) =>
      `The standard command ${p.command} of ${p.kind} "${p.object}" is declared twice`,
    hint: (p) =>
      `One entry per standard command: move the keys you need into ${p.first} and remove this entry.`,
  },
  "interface.subsystem-cycle": {
    message: (p) => `Subsystems nest into each other in a cycle: ${p.cycle}`,
    hint: "Nesting of subsystems has no cycles, self-nesting included. Remove one item of type subsystem from the items of a subsystem of the cycle.",
  },
  "interface.subsystem-command-unknown": {
    message: (p) =>
      p.reason === "removed"
        ? `The command "${p.command}" of ${p.kind} "${p.object}" is removed, so the subsystem item would show nothing`
        : `${p.kind} "${p.object}" has no command "${p.command}"`,
    hint: (p) =>
      `${p.reason === "removed" ? `Delete the standard entry with "removed" from presentation.commands of the object, or remove the item` : "Name a command of the object or remove the item"}. ${p.commands ? `Commands of the object: ${p.commands}.` : "The object has no commands: remove the item."}`,
  },
  "interface.subsystem-register-unread": {
    message: (p) =>
      `${p.kind} "${p.name}" is not in the client catalog: no document that writes it is there, so the subsystem item would open nothing`,
    hint: "A subsystem names only a register the client catalog carries. Name the register in registerMovements of a document of the client catalog (a project without roles has none there: declare a role), or remove the item.",
  },
  "interface.not-shown-yet": {
    message: (p) => {
      const [path, type] = String(p.key).split(/\[|\]/)
      const owner =
        p.kind === undefined ? "The project" : `${p.kind} "${p.name}"`
      return p.key === undefined
        ? `${owner} is declared, but no screen shows an object of this kind yet`
        : `${owner} declares ${type === undefined ? path : `an element of type "${type}" in ${path}`}, but no screen shows it yet: the value has no effect`
    },
    hint: (p) =>
      `The compiler checks the value, and it starts to act when Simetra issue #${p.issue} is done. Remove ${p.key === undefined ? "the object" : "it from the file"}, or leave it until then.`,
  },
  "interface.code-name-undeclared": {
    message: (p) =>
      `"${p.name}" is not declared in project.interface.${p.list}`,
    hint: (p) =>
      `Code of the application is named only by declared names (declared: ${p.declared || "none"}). Add "${p.name}" to interface.${p.list} in project.meta.json or use a declared name.`,
  },
  "interface.condition-operator": {
    message: (p) =>
      `The condition of ${p.kind} "${p.object}" applies "${p.op}" to attribute "${p.attribute}" (${p.type}), which does not take it`,
    hint: (p) =>
      `${p.reason === OPERATOR_REASONS.onlyIsNull ? `A ${p.type} value is only checked for presence: "isNull" takes no "value", wrap it in "not" for a filled one.` : p.reason === OPERATOR_REASONS.textOnly ? `"contains" and "startsWith" apply only to String and Text.` : `A ${p.type} value has no order.`} Use one of: ${p.operators}; or name another attribute.`,
  },
  "interface.condition-lazy": {
    message: (p) =>
      `The condition of ${p.kind} "${p.object}" reads the lazy attribute "${p.attribute}", which a list and a form do not load`,
    hint: (p) =>
      `A condition reads only eagerly loaded attributes: set "load": "eager" on "${p.attribute}" (a Bytes or RichText value then takes only "isNull"), name another attribute, or remove the condition.`,
  },
  "interface.condition-value": {
    message: (p) =>
      `The condition of ${p.kind} "${p.object}" compares attribute "${p.attribute}" (${p.type}) with a value that is not of its type`,
    hint: (p) =>
      p.form === "pair"
        ? `A polymorphic reference compares with no literal: use "op": "isNull" without "value" (wrap it in "not" for a filled one).`
        : p.form === "enum"
          ? `Write the logical name of a value of the enumeration (${p.values}).`
          : `Write a ${p.type} value within the limits of the attribute: Numeric and BigInt as a string, a UUID as a string, a Date as "YYYY-MM-DD", a DateTime as ISO 8601 with a zone.`,
  },
  "interface.sort-field": {
    message: (p) =>
      p.reason === "too-many"
        ? `The sort of ${p.kind} "${p.object}" names more than ${p.max} attributes besides the key`
        : p.reason === "key-not-last"
          ? `The sort of ${p.kind} "${p.object}" names the key "${p.attribute}" before other attributes`
          : `The sort of ${p.kind} "${p.object}" names attribute "${p.attribute}" (${p.type}), which ${p.reason === "lazy" ? "is lazy" : "has no order"}`,
    hint: (p) =>
      p.reason === "too-many"
        ? `A read orders by at most ${p.max} attributes and the key: remove the extra entries from "sort".`
        : p.reason === "key-not-last"
          ? `The key ends an order: move "${p.attribute}" to the end of "sort" or remove it.`
          : `A list is sorted only by eagerly loaded attributes with an order: remove this entry from "sort" or name another attribute.`,
  },
  "interface.group-field": {
    message: (p) =>
      `The list of ${p.kind} "${p.object}" cannot be grouped by "${p.attribute}" (${p.type})`,
    hint: `A list is grouped only by an eagerly loaded attribute that a condition compares with "eq"; the key and the version do not group. Remove "groupBy" or name another attribute.`,
  },
  "interface.query-key-attribute": {
    message: (p) =>
      `The read query of the component puts the key of the current record into "${p.attribute}" (${p.type}) of ${p.kind} "${p.object}", which holds no record key`,
    hint: (p) =>
      `keyAttribute names a reference to one object: a single Ref attribute, a standard reference field (owner, parent) or, in a custom table, a uuid column. ${p.attributes ? `Name one of: ${p.attributes}.` : `${p.kind} "${p.object}" has none: remove the query or add such an attribute.`}`,
  },
  "form.element-duplicate": {
    message: (p) =>
      p.element === "table"
        ? `Tabular section "${p.attribute}" already has a table in this form (first at ${p.first}, repeated at ${p.at})`
        : p.element === "column"
          ? `Attribute "${p.attribute}" already has a column in this table (first at ${p.first}, repeated at ${p.at})`
          : `Attribute "${p.attribute}" already has a field in this form (first at ${p.first}, repeated at ${p.at})`,
    hint: (p) =>
      `An element of the form layer addresses a ${p.element} by the id of the model element, so one ${p.element === "table" ? "tabular section" : "attribute"} has one ${p.element}: remove the repeated element.`,
  },
  "form.standard-section-column": {
    message: (p) =>
      `Column "${p.name}" is placed under table "${p.section}", a standard tabular section`,
    hint: (p) =>
      `Columns of a standard tabular section are not addressed: the table shows them in the standard order. Remove the column element from table "${p.section}".`,
  },
  "form.required-missing": {
    message: (p) =>
      p.autotime === "yes"
        ? `The form of ${p.kind} "${p.object}" has no field for the attribute "${p.attribute}": every form of a document carries its date, because the server fills only a date a command leaves out, and a person could not give or change the day`
        : `${p.section === undefined ? `The form of ${p.kind} "${p.object}" has no field for the required attribute "${p.attribute}"` : `The table of tabular section "${p.section}" in the form of ${p.kind} "${p.object}" has no column for the required attribute "${p.attribute}"`} (required ${p.requiredOn === "posting" ? "on posting" : "on create"}), so a person cannot ${p.requiredOn === "posting" ? "post" : "create"} a record`,
    hint: (p) =>
      `Add ${p.section === undefined ? `{ "type": "field", "attribute": "${p.attribute}" } to presentation.form.elements` : `{ "type": "column", "attribute": "${p.attribute}" } to the children of the table "${p.section}"`}${p.setting !== undefined ? `, or set "${p.setting}": false on the object if a beforeWrite hook or a SQL handler composes the value, and refuse an empty one: in fillCheck after the hook, in the handler itself` : p.builtIn === "yes" ? "" : `, or set "filledByCode": true on the attribute if a command, a hook or the form code fills it`}.`,
  },
  "form.read-only-unfilled": {
    message: (p) =>
      p.autotime === "yes"
        ? `The field of the attribute "${p.attribute}" in the form of ${p.kind} "${p.object}" is read-only: the server fills only a date a command leaves out, and a person could not give or change the day`
        : `The ${p.section === undefined ? "field" : `column of tabular section "${p.section}"`} for the required attribute "${p.attribute}" in the form of ${p.kind} "${p.object}" is read-only, and nothing fills the attribute (required ${p.requiredOn === "posting" ? "on posting" : "on create"}), so a person cannot ${p.requiredOn === "posting" ? "post" : "create"} a record`,
    hint: (p) =>
      p.setting !== undefined
        ? `Remove "readOnly" from this element, or set "${p.setting}": false on the object if a beforeWrite hook or a SQL handler composes the value, and refuse an empty one: in fillCheck after the hook, in the handler itself.`
        : p.builtIn === "yes"
          ? 'Remove "readOnly" from this element.'
          : `Set "filledByCode": true on the attribute if a command, a hook or the form code fills it${p.literal === "none" ? "" : ', or give the attribute a "defaultValue"'}; otherwise remove "readOnly" from this element.`,
  },
  "form.module-unused": {
    message: (p) =>
      `${p.kind} "${p.object}" has a form code file, but objects of this kind have no card`,
    hint: "Form code runs on the card of a Catalog or a Document. Delete the file.",
  },
  "form.change-autosave": {
    message: (p) =>
      `${p.kind} "${p.object}" has form code (${p.file}), but its save mode is autosave`,
    hint: 'Autosave writes each field on its own, so dependent values cannot come from the form. Set "saveMode": "explicit" on the object or remove the key, or delete the file and compute the values in the beforeWrite hook.',
  },
  "form.related-list-target": {
    message: (p) =>
      p.register
        ? `The related list names field "${p.attribute}" of ${p.sourceKind} "${p.source}", which is not a dimension that references ${p.kind} "${p.object}"`
        : `The related list names attribute "${p.attribute}" of ${p.sourceKind} "${p.source}", which is not a single reference to ${p.kind} "${p.object}"`,
    hint: (p) =>
      `${p.register ? "The card shows the records of a register by one of its dimensions: a Ref to the object of the form, alone or among several allowedTypes. A resource, an attribute and the recorder do not fit." : "A related list goes through one header attribute that references the object of the form: a single Ref (not an array) or a standard reference field (owner, parent, author)."} ${p.attributes ? `Name one of: ${p.attributes}; or remove the element.` : `${p.sourceKind} "${p.source}" has none: remove the element.`}`,
  },
  "form.related-list-register-unread": {
    message: (p) =>
      `The related list names ${p.kind} "${p.name}", which is not in the client catalog: no document that writes it is there`,
    hint: "A form shows only a register the client catalog carries. Name the register in registerMovements of a document of the client catalog (a project without roles has none there: declare a role), or remove the element.",
  },
  "form.report-field-target": {
    message: (p) =>
      `The report on the form names field "${p.field}" of Report "${p.report}", which does not reference ${p.kind} "${p.object}" and nothing else`,
    hint: (p) =>
      `A report on a form shows the numbers of one record, so its field takes a single Ref to the object of the form in every source. ${p.fields ? `Name one of: ${p.fields}; or remove the element.` : `Report "${p.report}" has none: declare such a field in the report or remove the element.`}`,
  },
  "form.slot-duplicate": {
    message: (p) =>
      `Slot key "${p.key}" repeats in the form (first at ${p.first})`,
    hint: "A slot key is unique within a form: rename the key of this slot or remove the element.",
  },
  "form.contribution-slot-unknown": {
    message: (p) =>
      `The contribution targets slot "${p.slot}", which the form of ${p.kind} "${p.object}" does not declare`,
    hint: (p) =>
      p.declared === "no-form"
        ? `A contribution fills a slot of a declared form, and this object has none: declare presentation.form with { "type": "slot", "key": "${p.slot}" } (simetra fix assigns its id) and a field for every required attribute, or remove the contribution.`
        : `Name a slot of the form (${p.slots || "none"}), add { "type": "slot", "key": "${p.slot}" } to presentation.form.elements (simetra fix assigns its id), or remove the contribution.`,
  },
  "form.pinned-conditional": {
    message: () => "An element has both pinned: true and visibleWhen",
    hint: 'A pinned element is always shown: remove "pinned" or "visibleWhen" from this element.',
  },
  "form.component-param-unknown": {
    message: (p) =>
      `Component "${p.component}" declares no parameter "${p.param}"`,
    hint: (p) =>
      `params takes only parameters of the component (declared: ${p.declared || "none"}): remove "${p.param}", or declare it in parameters of the component.`,
  },
  "form.component-param-missing": {
    message: (p) =>
      `The element of component "${p.component}" gives no value to the required parameter "${p.param}"`,
    hint: (p) =>
      p.literal === "none"
        ? `A ${p.type} parameter takes no literal value: set "required": false on parameter "${p.param}" of the component, or remove the element.`
        : `Add "${p.param}": a ${p.type} value to params of this element (null means no value), or set "defaultValue" or "required": false on the parameter in the component.`,
  },
  "form.component-param-invalid": {
    message: (p) =>
      `The value of parameter "${p.param}" of component "${p.component}" does not fit its type ${p.type}`,
    hint: (p) =>
      p.literal === "none"
        ? `A ${p.type} parameter takes no literal value: remove "${p.param}" from params.`
        : p.values
          ? `Use the logical name of a value of the enumeration (${p.values}).`
          : `Use a value of type ${p.type} within its limits (length, precision, scale).`,
  },
  "interface.target-kind": {
    message: (p) =>
      `${p.role} names ${p.kind} "${p.name}", but the target must be ${interfaceTargetOf(p.role)}`,
    hint: (p) => `Name ${interfaceTargetOf(p.role)}.`,
  },
  "reference.ambiguous": {
    message: (p) => `Name "${p.name}" is ambiguous between ${p.candidates}`,
    hint: (p) =>
      `Qualify the marker as <Kind>.<Name>, for example ${String(p.candidates).split(", ")[0]}.`,
  },
  "posting.field-unknown": {
    message: (p) => `${p.scope} has no field "${p.name}"`,
    hint: "Standard attributes are written by their logical name in the project naming style.",
  },
  "posting.register-field-unknown": {
    message: (p) =>
      `Register has no dimension, resource or attribute "${p.name}"`,
    hint: "Keys of a movement's fields are logical names of the register's own fields.",
  },
  "posting.tabular-section-unknown": {
    message: (p) => `Document has no tabular section "${p.name}"`,
  },
  "scope.declaration-missing": {
    message: (p) => `${p.kind} "${p.name}" does not declare its scope`,
    hint: (p) =>
      p.choice === "readers"
        ? `Set "scope" to choose who reads the report: a report for the employees of a scope names its kind, even over unscoped data; "none" leaves it to global roles.`
        : `Once the project declares a scope kind, every scoped object sets "scope" to a kind name or "none".${p.kind === "CustomTable" ? ' With a kind name a CustomTable that is not the root also needs "scopeColumn": a uuid column that is the single column of a foreign key to the root key of the kind.' : ""}`,
  },
  "scope.unknown-kind": {
    message: (p) => `Scope kind "${p.name}" is not declared in the project`,
    hint: 'Scope kinds are declared in project.meta.json under "scopeKinds"; "none" opts the object out of scope.',
  },
  "scope.attribute-name-collision": {
    message: (p) =>
      `Name "${p.name}" collides with the scope column of this ${p.kind}`,
    hint: "The scope column takes the scope kind's logical name in the object's table.",
  },
  "scope.root-duplicate": {
    message: () => "Another scope kind already uses this root",
    hint: "Every scope kind has its own root.",
  },
  "scope.root-hierarchy": {
    message: (p) =>
      `Root ${p.kind} "${p.name}" of scope kind "${p.scope}" cannot be hierarchical`,
    hint: 'Scope hierarchy is not supported; set hierarchyType to "None" and express a holding with an attribute that sets "crossScope".',
  },
  "scope.root-key": {
    message: (p) =>
      `Root of scope kind "${p.scope}" (${p.kind} "${p.name}") has no single-column uuid key`,
    hint: "A scope root is a table object with a single-column uuid primary key; its key is the scope value.",
  },
  "scope.root-declaration": {
    message: (p) =>
      `${p.kind} "${p.name}" is the root of scope kind "${p.scope}" but does not declare it`,
    hint: 'Set "scope" of the root to its own scope kind.',
  },
  "scope.root-cascade-not-kind": {
    message: (p) =>
      `Scope kind "${p.kind}" deletes scoped rows in cascade from root ${p.root}, which is not an object of a kind`,
    hint: 'Only the platform deletes the rows of tables of kinds. A root that stays CustomTable or an external table is deleted by application SQL, and a cascade from it would delete those rows past the commands, the rights and the movements. Set "onRootDelete": "restrict", or promote the root into a kind: then a command deletes it.',
  },
  "scope.root-self-reference": {
    message: (p) =>
      `Reference to ${p.kind} "${p.name}", the root of the same scope kind "${p.scope}"`,
    hint: (p) =>
      p.via === "owner"
        ? "An owner cannot be the root of its own scope kind; a cross-scope owner is not supported."
        : 'The root key is already the scope value of the object; drop the reference, or set "crossScope" if it deliberately points to another tenant.',
  },
  "scope.global-to-scoped": {
    message: (p) =>
      `Unscoped object references ${p.kind} "${p.name}" of scope kind "${p.scope}"`,
    hint: (p) =>
      p.via === "owner"
        ? "An owner must share the scope kind; a cross-scope owner is not supported."
        : 'Set "crossScope": true on the Ref if the link is intentional.',
  },
  "scope.cross-kind": {
    message: (p) =>
      `Object of scope kind "${p.from}" references ${p.kind} "${p.name}" of scope kind "${p.scope}"`,
    hint: (p) =>
      p.via === "owner"
        ? "An owner must share the scope kind; a cross-scope owner is not supported."
        : 'Set "crossScope": true on the Ref if the link is intentional.',
  },
  "scope.recorder-mismatch": {
    message: (p) =>
      `Document "${p.document}" of scope "${p.recorderScope}" writes register "${p.name}" of scope "${p.scope}"`,
    hint: 'A register and every document that writes it share one scope kind. Set the same "scope" in both files, or remove the register from registerMovements and from the movements of the document.',
  },
  "scope.custom-table-column": {
    message: (p) =>
      p.unscoped !== undefined
        ? `scopeColumn "${p.column}" is set, but the table has no scope kind`
        : p.root !== undefined
          ? `scopeColumn "${p.column}" is set on the root of its scope kind: the root key is the scope value`
          : p.column === undefined
            ? `The table of scope kind "${p.scope}" does not name its scope column in scopeColumn${p.candidates === "" ? ", and no uuid column of the table has a single-column foreign key to the root key" : ` (columns that fit: ${p.candidates})`}`
            : `scopeColumn "${p.column}" cannot carry scope kind "${p.scope}": ${[
                ...(p.notUuid === undefined ? [] : ["it is not a uuid column"]),
                ...(p.noRootForeignKey === undefined
                  ? []
                  : [
                      "it is not the single column of a foreign key to the root key",
                    ]),
              ].join(", and ")}`,
    hint: (p) =>
      p.unscoped !== undefined
        ? "Set scope to a scope kind of the project, or remove scopeColumn."
        : p.root !== undefined
          ? "Remove scopeColumn: the root of a scope kind has none."
          : `A scoped CustomTable needs all of this: "scope": "${p.scope}"; "scopeColumn": "<column>"; that column is uuid; and in foreignKeys an entry with a "name", "columns": ["<column>"] and "references": ${p.references}.`,
  },
  "scope.cross-scope-redundant": {
    message: () =>
      "crossScope has no effect: the reference is allowed without it",
    hint: "Remove crossScope.",
  },
  "scope.custom-table-cross-tenant": {
    message: (p) =>
      `The reference to the scoped CustomTable ${p.table} cannot be a composite key: the foreign key does not hold the tenant`,
    hint: "Add a unique constraint over the scope column and the key to the metadata of the adopted table, or mark the reference crossScope.",
  },

  "scope.set-function-missing": {
    message: (p) =>
      `Scope set function ${p.function}() is not defined in any .sql file`,
    hint: `Add 'CREATE FUNCTION <schema>.<name>() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ...' to a .sql file.`,
  },
  "scope.membership-missing": {
    message: (p) =>
      `Scope kind "${p.kind}" takes its set function from membership, but no catalog of this scope kind has membership`,
    hint: "Add membership to a catalog scoped by this kind, or name a set function from a .sql file.",
  },
  "scope.set-function-signature": {
    message: (p) =>
      p.reason === undefined
        ? `Scope set function ${p.function}() has the wrong signature: ${p.problem}`
        : `Scope set function ${p.function}() is outside the closed form: ${SET_FUNCTION_REASON[String(p.reason)] ?? p.reason}`,
    hint: `A set function takes no arguments, returns SETOF uuid and is LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''; its body is judged as a query function (sql.head-not-allowed).`,
  },

  "subscription.source-not-table": {
    message: (p) =>
      `${p.kind} "${p.name}" has no table, so an event subscription cannot listen to it`,
    hint: "A subscription source is an object with a table (catalog, document, register, constant, custom table) or a provider table from the preset.",
  },
  "subscription.source-movements": {
    message: (p) =>
      `A ${p.event} subscription listens to ${p.source}, a register with a recorder; only the movement query of the document computes its movements, a handler neither changes them nor cancels their write or removal`,
    hint: "Remove the source. Compute the value in the movement query of the document (-- @movements); put a rule several documents share into an SQL function their queries call. To check a movement, use an onWrite or onDelete subscription instead of beforeWrite or beforeDelete, and RAISE.",
  },
  "subscription.provider-table-unknown": {
    message: (p) => `Provider table ${p.table} is not an event source`,
    hint: (p) => `Event sources of the preset: ${p.known}.`,
  },
  "subscription.when-changed-unknown": {
    message: (p) =>
      `whenChanged names "${p.name}", which ${p.source} does not have`,
    hint: "Every name must be an attribute or standard attribute of each object source, or a preset column of each provider table.",
  },
  "subscription.when-changed-duplicate": {
    message: (p) => `whenChanged names "${p.name}" more than once`,
  },
  "subscription.source-duplicate": {
    message: (p) => `Subscription source ${p.source} is listed more than once`,
    hint: "One source gets one trigger per subscription; list it once.",
  },
  "subscription.name-duplicate": {
    message: (p) =>
      `Subscription physical name "${p.name}" is already used in ${p.firstFile}`,
    hint: "The physical name is the base of the trigger name; two equal ones would give same-named triggers on a shared table.",
  },
  "subscription.when-changed-on-delete": {
    message: (p) => `whenChanged is not allowed with the ${p.event} event`,
    hint: "A deleted row changes no columns; remove whenChanged or choose a write event.",
  },
  "subscription.handler-missing": {
    message: (p) =>
      `Subscription handler ${p.function}() is not declared in .sql files`,
    hint: "Declare the handler with CREATE FUNCTION in an object .sql file or under sql/<schema>/.",
  },
  "subscription.handler-signature": {
    message: (p) =>
      `Subscription handler ${p.function}() has the wrong signature: ${p.problem}`,
    hint: "A handler takes no arguments and returns trigger.",
  },
  "subscription.handler-not-closed": {
    message: (p) =>
      `Subscription handler ${p.function}() is outside the closed shell: ${CLOSED_SHELL_PROBLEM[String(p.problem)] ?? p.problem}`,
    hint: `A handler is never debt, wherever its file is. ${CLOSED_SHELL_HINT}`,
  },
  "subscription.handler-assigns-mechanics": {
    message: (p) =>
      `Handler ${p.function} assigns a column the platform writes or replaces the row (${p.problem}); the platform maintains updated_at, version, the author columns created_by_id, updated_by_id and the columns of transitions (posted, posted_at, posted_by_id, deletion_mark, published)`,
    hint: "Change other columns of NEW and return NEW, or NULL to skip the write. A column of a transition changes only by its action: post, unpost, markDeletion, publish, unpublish.",
  },
  "subscription.handler-assigns-carrier": {
    message: (p) =>
      `A beforeWrite handler assigns ${p.column}, a rights carrier column: the platform derives carrier copies from the row the first step of a path points to`,
    hint: "Assign it in the command hook (P4): a BEFORE trigger runs before or after the carrier trigger depending on its name, so a copy or a path step written there drifts from its source.",
  },
  "subscription.handler-assigns-record-key": {
    message: (p) =>
      `Handler ${p.function} assigns a column of the record key or replaces the row (${p.problem}); the scope, the dimensions and the period of an independent information register record never change`,
    hint: "Change only resources and attributes of NEW and return NEW, or NULL to skip the write. Set the key in the record that is written: the database checks column rights against the SET list, not against what a trigger assigns, so the handler would move the record to another key. If the handler also serves another object, give the register its own subscription and handler.",
  },
  "subscription.handler-assigns-scope": {
    message: (p) =>
      `Handler ${p.function} assigns the scope column or replaces the row (${p.problem}); the command names the scope of a row, a handler never changes it`,
    hint: "Remove the assignment and return NEW, or NULL to skip the write. For a catalog or a document, pass the scope in the values of create: whoever calls the command chooses it. To refuse a wrong scope, compare it and RAISE.",
  },
  "subscription.handler-reads-carrier": {
    message: (p) =>
      `A beforeWrite handler reads the rights carrier copy NEW.${p.column}: on INSERT it may still hold the value from the request, not the derived one`,
    hint: "Look the carrier up in the row the first step of the path points to, or pass the whole record (to_jsonb(NEW)) without relying on the copy.",
  },
  "subscription.trigger-name-taken": {
    message: (p) =>
      `Trigger ${p.name} of this subscription on ${p.table} is already generated by ${p.holder}`,
    hint: "Give the subscription another physicalName.",
  },
  "subscription.when-changed-mechanics": {
    message: (p) =>
      `whenChanged lists ${p.column}, which the platform maintains (row mechanics or authorship); the trigger condition would depend on trigger order`,
    hint: "List business attributes only.",
  },

  // --- Стадія 4: цілісність ---
  "users.scope-not-none": {
    message: (p) => `Users catalog "${p.name}" must have scope "none"`,
    hint: "A user exists before and across tenants; membership in a tenant is a separate scoped catalog.",
  },
  "users.description-required": {
    message: (p) => `Users catalog "${p.name}" must have a description`,
    hint: "The description is the user's display name, filled from the account at provisioning: set descriptionLength above 0.",
  },
  "users.provision-unsafe": {
    message: (p) =>
      `${p.reason === "rowRule" ? `Row rule "${p.element}"` : `Attribute "${p.element}"`} of users catalog "${p.name}" would break provisioning: ${PROVISION_HAZARD[String(p.reason)] ?? p.reason}`,
    hint: "Provisioning inserts a user row with only the key and the description, and a failure there aborts sign-up: every other column must accept that row.",
  },
  "users.catalog-missing": {
    message: (p) =>
      `${p.kind} "${p.name}" has ${p.feature}, which references the users catalog, but no catalog has role users`,
    hint: (p) =>
      `Add a catalog with role users, or remove ${p.role === undefined ? "the field" : "this catalog or its role"}.`,
  },

  "catalog.role-duplicate": {
    message: (p) =>
      `Catalog "${p.name}" is a second catalog with role ${p.role}: "${p.firstFile}" already has it`,
    hint: "A project has at most one catalog with this role: the platform works with one. Delete this catalog, or remove its role.",
  },
  "catalog.role-file-key": {
    message: (p) =>
      p.expected !== undefined
        ? `Catalog "${p.name}" with role ${p.role} must have ${p.key} "${p.expected}"`
        : `Catalog "${p.name}" with role ${p.role} cannot have "${p.key}"`,
    hint: (p) =>
      `The role itself fixes the columns, the owner and the rights of the rows, so its file allows only the keys ${p.allowed}. ${p.expected !== undefined ? `Set ${p.key} to "${p.expected}"` : `Remove "${p.key}", even with an empty value`}; keep application data in a separate catalog.`,
  },
  "catalog.role-reference": {
    message: (p) =>
      `${p.pointer} refers to catalog "${p.name}" with role ${p.role} (${p.reference}), which other metadata cannot use`,
    hint: "Rows of this catalog are visible to their owner only, so only grants of roles and rights sets, selfSignUpAccepted and items of a subsystem may name it. Remove the reference; to link application data, refer to a catalog of the application.",
  },

  "languages.scope-not-none": {
    message: (p) => `Languages catalog "${p.name}" must have scope "none"`,
    hint: "Data languages are a property of the project, not of a tenant.",
  },
  "languages.code-form": {
    message: (p) =>
      `Languages catalog "${p.name}" must have ${p.field} ${p.expected}`,
    hint: "The role fixes the form of the code (a BCP 47 language tag): the platform does not override it silently.",
  },
  "languages.description-required": {
    message: (p) => `Languages catalog "${p.name}" must have a description`,
    hint: "The description is part of the guest grant on published languages: set descriptionLength above 0.",
  },
  "languages.public-read": {
    message: (p) =>
      `Languages catalog "${p.name}" must not have publicRead: the role already lets a guest read published rows`,
    hint: "publicRead would open rows in the draft state to a guest: remove it.",
  },
  "languages.predefined-items": {
    message: (p) =>
      `Languages catalog "${p.name}" must not declare predefinedItems: the role derives the primary language row`,
    hint: "Add other languages as data, not as predefined items.",
  },
  "languages.seed-unsafe": {
    message: (p) =>
      `${p.reason === "rowRule" ? `Row rule "${p.element}"` : `Attribute "${p.element}"`} of languages catalog "${p.name}" would break the seed of the primary language: ${PROVISION_HAZARD[String(p.reason)] ?? p.reason}`,
    hint: "Apply seeds the primary language row with only the role columns, the code and the description: every other column must accept that row.",
  },
  "languages.primary-missing": {
    message: (p) =>
      `Languages catalog "${p.name}" has no primary language: the project declares no primaryDataLanguage`,
    hint: "Set primaryDataLanguage in project.meta.json to a language code.",
  },
  "languages.primary-without-catalog": {
    message: (p) =>
      `The project declares primaryDataLanguage "${p.language}", but no catalog has role languages`,
    hint: "Add a catalog with role languages, or remove primaryDataLanguage.",
  },
  "numerator.target-kind": {
    message: (p) => `numerator names ${p.kind} "${p.name}", not a Numerator`,
    hint: "Name an object of kind Numerator.",
  },
  "numerator.catalog-periodicity": {
    message: (p) =>
      `"${p.name}" has a numerator with periodicity ${p.periodicity}, but a catalog has no date`,
    hint: "Use numberPeriodicity None for a numerator assigned to a catalog.",
  },
  "numerator.scope-kind": {
    message: (p) =>
      `"${p.name}" shares a numerator with "${p.first}", but their scope kinds differ`,
    hint: "The counter key holds the value of one scope kind: give the objects of one numerator the same scope kind.",
  },
  "numerator.role-shared": {
    message: (p) =>
      `Catalog "${p.name}" has a system role and cannot share a numerator`,
    hint: "The role fixes the form of the code: use numbering for its own numerator.",
  },

  "membership.not-scoped": {
    message: (p) =>
      `Catalog "${p.name}" has membership but no scope column of its own: it is unscoped or the root of its scope kind`,
    hint: "Membership belongs to a catalog scoped by a scope kind it is not the root of; set its scope or remove membership.",
  },
  "membership.user-not-users-ref": {
    message: (p) =>
      `membership.user of catalog "${p.name}" names "${p.attribute}", which is not a scalar Ref attribute to the users catalog`,
    hint: "Name an own attribute of type Ref with ref to the catalog with role users, without array or allowedTypes.",
  },
  "membership.duplicate": {
    message: (p) =>
      `Catalog "${p.name}" is a second membership catalog of scope kind "${p.scopeKind}"; the first is in ${p.firstFile}`,
    hint: "A scope kind has at most one membership catalog; remove membership from one of them.",
  },

  "rights.action-unknown": {
    message: (p) => `Action "${p.action}" is not an action of ${p.object}`,
    hint: "Name a standard action of the kind or a custom action of the same object.",
  },
  "rights.custom-action-reserved": {
    message: (p) =>
      p.reason === "platform"
        ? `Custom action "${p.action}" repeats a reserved platform action`
        : `Custom action "${p.action}" repeats a standard action of ${p.kind}`,
    hint: (p) =>
      p.reason === "platform"
        ? "Rename the custom action: the platform reserves this name for its own action on every object."
        : "Rename the custom action: the standard action already exists.",
  },
  "rights.custom-action-effects": {
    message: (p) =>
      p.reason === "noWrite"
        ? `Custom action "${p.action}" declares effects, but no standard action of the kind writes its rows`
        : p.reason === "transitionColumn"
          ? `Custom action "${p.action}" names a transition column in its header effects`
          : p.reason === "immutableColumn"
            ? `Custom action "${p.action}" names an immutable column in its header effects`
            : `Custom action "${p.action}" writes tabular sections, but the kind has none`,
    hint: (p) =>
      p.reason === "noWrite"
        ? "Rows of this kind are written only by posting movements: declare no effects, or move the action to a kind that writes."
        : p.reason === "transitionColumn"
          ? "Transition columns (posted, deletion mark) change only through their standard actions: drop the column from the header."
          : p.reason === "immutableColumn"
            ? "On a catalog or a document the header never names the key (ref), the scope column, row mechanics, authorship, predefinedName or the platform fields of users; on an independent information register it names only resources and attributes, not the scope column, a dimension or the period; on other kinds the key (ref) and authorship never change: drop the column from the header."
            : "Drop tabularSections: true or declare the action on a kind with tabular sections.",
  },
  "rights.requires-cycle": {
    message: (p) => `Custom action requirements form a cycle: ${p.actions}`,
    hint: "Remove one requirement of the chain.",
  },
  "rights.attribute-unknown": {
    message: (p) =>
      p.target === undefined
        ? `${p.field} names "${p.attribute}", which is not an attribute of the object`
        : `${p.field} names "${p.attribute}", which is not an attribute of ${p.target}, the target of the path`,
    hint: "Name an own attribute or a standard attribute of the object.",
  },
  "rights.carrier-not-ref": {
    message: (p) =>
      `Rights carrier "${p.attribute}" is not a single reference or the key`,
    hint: "A carrier names a Ref attribute with one target; the first step of a path must be such a reference too, not a polymorphic one.",
  },
  "rights.carrier-cross-tenant": {
    message: (p) =>
      p.host === "unscoped"
        ? `Rights carrier "${p.attribute}" is not a reference within the scope: its object is not scoped`
        : `Rights carrier "${p.attribute}" leaves the tenant`,
    hint: (p) =>
      p.host === "unscoped"
        ? "A carrier stays within the scope through a composite foreign key, which only a scoped object has: scope the object or drop the declaration."
        : "The reference must stay within the scope (a composite foreign key): drop crossScope or name another attribute.",
  },
  "rights.carrier-column-taken": {
    message: (p) =>
      `Column "${p.column}" of table "${p.table}" is taken: a rights carrier copies its value there`,
    hint: "The platform keeps a copy of every rights carrier in each tabular section and of a path carrier in the object row under this name; rename the attribute that takes it.",
  },
  "rights.check-not-row": {
    message: (p) =>
      `The check of ${p.function} names action "${p.action}" of ${p.kind} "${p.object}", which has no rows to judge`,
    hint: "The check of an SQL function judges a row of a table; the right to open a report is judged by the server when the report runs. Name in check the object whose rows the function touches and an action of that object, or remove check and make the function SECURITY INVOKER.",
  },
  "rights.carrier-path-adopted": {
    message: (p) =>
      `Rights carrier path "${p.attribute}" goes through an adopted table`,
    hint: "The step of a path must point to an object of a kind: the platform propagates the carrier copy with a trigger on the target table, and an adopted table carries no platform triggers.",
  },
  "rights.carrier-lazy": {
    message: (p) =>
      `Rights carrier "${p.attribute}" (${p.field}) cannot be lazy`,
    hint: 'The client rights evaluator reads the carrier from list rows, and a list read omits a lazy attribute: remove load: "lazy".',
  },
  "rights.register-access-dimension": {
    message: (p) =>
      `Access mapping "${p.attribute}" of a register is not a register dimension`,
    hint: "A register is read by its dimensions in the movements and the totals alike, so an access mapping names a dimension of the register itself, not a resource, an attribute or a path.",
  },
  "rights.dimension-name-reserved": {
    message: (p) => `Access dimension name "${p.name}" is reserved`,
    hint: "A rights read policy is named after the dimension next to the extent forms any, own and in_<container>; choose a name that is not any or own and does not start with own or in.",
  },
  "rights.container-target": {
    message: (p) =>
      p.role !== undefined
        ? `Role "${p.role}" is assigned on "${p.name}", which is not a rights container`
        : p.source === undefined
          ? `Container binding "${p.attribute}" references "${p.name}", which is neither a rights container nor bound to one`
          : `Assignment source "${p.source}" is assigned on "${p.name}", which is not a rights container`,
    hint: (p) =>
      p.attribute !== undefined
        ? "Set rightsContainer: true on the target catalog, give the target its own containerBinding, or name another attribute."
        : "Set rightsContainer: true on the target catalog or name another catalog.",
  },
  "rights.container-self": {
    message: (p) =>
      `Container "${p.name}" is bound to itself through "${p.attribute}"`,
    hint: "A container is the top of its own level: bind it to nothing, or to another container.",
  },
  "rights.container-binding-cycle": {
    message: (p) =>
      `The binding chain of "${p.name}" through container binding "${p.attribute}" returns to "${p.name}" itself`,
    hint: "Break the cycle: remove or redirect one binding of the chain, including a binding of a rights container, so that no object is bound back into it. A hierarchy parent is not a binding.",
  },
  "rights.dimension-unknown": {
    message: (p) =>
      `Access dimension "${p.dimension}" is not declared in the project`,
    hint: "Declare the dimension in accessDimensions of project.meta.json or name a declared one.",
  },
  "rights.dimension-target": {
    message: (p) =>
      p.reason === "kind"
        ? `Target of access dimension "${p.dimension}" is not a catalog`
        : `Target of access dimension "${p.dimension}" is not scoped, but the project has scope kinds`,
    hint: "The values of a dimension are rows of a catalog; in a project with scope kinds the catalog is scoped, so values of one tenant never open rows of another.",
  },
  "rights.dimension-relation": {
    message: (p) =>
      p.reason === "unknown"
        ? `Relation object of access dimension "${p.dimension}" has no field "${p.name}" (${p.field})`
        : p.reason === "table"
          ? `Relation object of access dimension "${p.dimension}" has no table`
          : p.reason === "scope"
            ? `Relation object of access dimension "${p.dimension}" is not in the scope kind of the dimension target`
            : p.field === "subject"
              ? `Subject of access dimension "${p.dimension}" references neither the users catalog nor the membership catalog of the target's scope kind`
              : `Value of access dimension "${p.dimension}" does not reference the dimension target`,
    hint: "A relation row links a user (or a member) to a value: subject is a single Ref to users or to the membership catalog, value is a single Ref to the target, both in the target's scope kind.",
  },
  "rights.access-target": {
    message: (p) =>
      `Access carrier "${p.attribute}" does not reference the target of dimension "${p.dimension}"`,
    hint: "Name an attribute (or a path) whose last reference is to the value catalog of the dimension.",
  },
  "rights.access-duplicate": {
    message: (p) =>
      `Access dimension "${p.dimension}" is mapped more than once`,
    hint: "A grant restricts a row by one carrier per dimension; keep one mapping.",
  },
  "rights.dimension-function-missing": {
    message: (p) =>
      `Values function ${p.function}() of access dimension "${p.dimension}" is not defined in any .sql file`,
    hint: `Add 'CREATE FUNCTION <schema>.<name>() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ...' to a .sql file.`,
  },
  "rights.dimension-function-signature": {
    message: (p) =>
      p.reason === undefined
        ? `Values function ${p.function}() of access dimension "${p.dimension}" has the wrong signature: ${p.problem}`
        : `${p.function} in the values of access dimension "${p.dimension}" is outside the closed form: ${SET_FUNCTION_REASON[String(p.reason)] ?? p.reason}`,
    hint: `The values function takes no arguments, returns SETOF uuid and is LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''; its body and every function it calls are judged as query functions (sql.head-not-allowed).`,
  },
  "rights.dimension-function-reads-rights": {
    message: (p) =>
      `Values of access dimension "${p.dimension}" read the rights table ${p.object}: ${p.chain}`,
    hint: "Rights checks call the values function, so it must not read rights itself: the set of dimension values cannot depend on a grant. Read the tables of the application instead of the system rights catalogs.",
  },
  "rights.source-table": {
    message: (p) => `Table of source "${p.source}" is not an adopted table`,
    hint: "A source names a CustomTable; a membership catalog declares membership itself.",
  },
  "rights.source-forced-rls": {
    message: (p) =>
      `Table ${p.table} of source "${p.source}" forces row level security`,
    hint: "Rights functions are SECURITY DEFINER and would pass through the table policies: drop rowLevelSecurity: forced.",
  },
  "rights.source-member-key": {
    message: (p) =>
      `Table ${p.table} of membership source "${p.source}" has no single-column uuid key`,
    hint: "The member of a membership source is the table key: declare a primary key of one UUID column in the CustomTable metadata.",
  },
  "rights.source-member-unique": {
    message: (p) =>
      `Table ${p.table} of membership source "${p.source}" has no UNIQUE (scope, id) for the subject of the rights catalogs`,
    hint: "The subject of the rights catalogs of the scope kind refers to the table by a composite foreign key within the scope: add a unique constraint over the scope column and the key to the CustomTable metadata (uniques).",
  },
  "rights.source-column-type": {
    message: (p) =>
      `Column ${p.column} of source "${p.source}" must be of type ${p.expected}`,
    hint: "Rights functions compare scope, user, member and container columns as uuid, read the active column as boolean, the role key column as text and a role reference column as uuid: map a column of that type.",
  },
  "rights.source-where": {
    message: (p) =>
      p.reason === "shared"
        ? `Assignment source "${p.source}" shares its table with another assignment source, and their where conditions do not exclude each other`
        : p.reason === "type"
          ? `Condition on column ${p.column} of source "${p.source}" compares a column that is not text, uuid, boolean or integer`
          : `Condition on column ${p.column} of source "${p.source}" has a literal that does not fit the column type`,
    hint: (p) => hintOf(SOURCE_WHERE_HINTS, p, "literal"),
  },
  "rights.source-role-key": {
    message: (p) =>
      p.reason === "primaryKey"
        ? `Role table ${p.table} of assignment source "${p.source}" has no single-column uuid key`
        : `Role key of assignment source "${p.source}" is not unique in role table ${p.table}, and the role has no where condition`,
    hint: (p) => hintOf(SOURCE_ROLE_KEY_HINTS, p, "ambiguous"),
  },
  "rights.source-scope-column": {
    message: (p) => {
      switch (p.reason) {
        case "scope":
          return `Table of source "${p.source}" is not scoped by the scope kind of the source`
        case "level":
          return `Assignment source "${p.source}" sets columns.scope, but its level is not a scope kind`
        case "missing":
          return `Assignment source "${p.source}" on a scope level names no row scope column, and its table has no scopeColumn`
        case "rootForeignKey":
          return `Scope column "${p.column}" of source "${p.source}" must be the single column of a foreign key to the root key of scope kind "${p.scope}"`
        case "rootKey":
          return `Scope column "${p.column}" of source "${p.source}" must be the key of its table, the root of scope kind "${p.scope}"`
        default:
          return `Scope column of source "${p.source}" is not the scope column of its table`
      }
    },
    hint: (p) => hintOf(SOURCE_SCOPE_HINTS, p, "column"),
  },
  "rights.membership-source-duplicate": {
    message: (p) => `Scope kind "${p.scopeKind}" already has a membership`,
    hint: "A scope kind has one membership: a membership catalog or one membership source.",
  },
  "rights.source-container-column": {
    message: (p) =>
      p.reason === "missing"
        ? `Assignment source "${p.source}" is assigned on a container but names no container column`
        : `Assignment source "${p.source}" names a container column, but its level is not a container`,
    hint: "columns.container is required on the container level and only there.",
  },
  "rights.scope-kind-unknown": {
    message: (p) =>
      `Scope kind "${p.scopeKind}" is not declared in the project`,
    hint: "Name a scope kind from scopeKinds of project.meta.json.",
  },
  "rights.users-missing": {
    message: () =>
      "The project declares rights but has neither the users catalog nor a membership source",
    hint: "Declare a catalog with role: users, or an adopted membership source on a provider where the user id is the session subject.",
  },
  "rights.public-read-forbidden": {
    message: (p) =>
      `publicRead on "${p.object}" would open ${peopleRows(p.holds)} of every tenant to guests and every user`,
    hint: "Drop publicRead: rows of people and their rights are read through roles. For public profiles declare a separate catalog with the public fields and a reference to the users catalog.",
  },
  "rights.public-read-published-kind": {
    message: (p) =>
      `publicRead with published on "${p.object}" needs a kind whose rows are written by commands: the publish and unpublish actions are commands`,
    hint: "Use the string form of publicRead, or move the published rows to a catalog.",
  },
  "rights.public-read-published-immutable": {
    message: (p) =>
      `publicRead with published on "${p.object}" is not allowed for this kind: the publish and unpublish actions would change the header of an immutable (posted) object`,
    hint: "Use the string form of publicRead, or move the published rows to a catalog.",
  },
  "rights.public-read-published-rights": {
    message: (p) =>
      `publicRead with published on "${p.object}" needs the rights functions of the project: a draft row is shown by the rights, not by the condition`,
    hint: "Declare a role and the users catalog (or a membership source), or use the string form of publicRead.",
  },
  "rights.public-read-published-read": {
    message: (p) =>
      `publicRead with published on "${p.object}" needs the object to have a rights contract with the read action`,
    hint: "Use the string form of publicRead.",
  },
  "rights.include-target": {
    message: (p) =>
      `include names ${p.kind} "${p.name}", but only a rights set can be included`,
    hint: "Move the shared grants into a RightsSet and include it in both roles.",
  },
  "rights.include-cycle": {
    message: (p) => `Rights sets include each other in a cycle: ${p.chain}`,
    hint: "Remove one include of the chain.",
  },
  "rights.scope-without-membership": {
    message: (p) =>
      p.container === undefined
        ? `The role is assigned on scope kind "${p.scopeKind}", which has no membership`
        : `Container ${p.container} lives in scope kind "${p.scopeKind}", which has no membership`,
    hint: "Declare a membership catalog of the scope kind or an adopted membership source; a scope role is assigned to members.",
  },
  "rights.full-access-level": {
    message: (p) =>
      p.level === "container"
        ? "fullAccess is not allowed on a container role"
        : "fullAccess is not allowed on a role of every user",
    hint: "Full access belongs to a global or a scope role; list the grants of this role instead.",
  },
  "rights.full-access-deny": {
    message: (p) =>
      `Role ${p.role} has fullAccess, so its deny cannot narrow it: full access is expanded after the denials`,
    hint: "Remove fullAccess and list the grants of the role, or remove the deny if the role should keep the right; a denied right that comes from an included set (create of a scope root) goes away only with that set or its grant. To narrow full access for some users only, assign them a custom role of this archetype whose delta denies the right.",
  },
  "rights.root-creator-level": {
    message: (p) =>
      p.level === "global"
        ? "rootCreator is allowed on a scope role only, not on a global role"
        : p.level === "container"
          ? "rootCreator is allowed on a scope role only, not on a container role"
          : "rootCreator is allowed on a scope role only, not on a role of every user",
    hint: "The creator of a scope root gets a role of that scope kind; assign other levels explicitly.",
  },
  "rights.root-creator-duplicate": {
    message: (p) =>
      `Scope kind "${p.scopeKind}" already has a root creator role in ${p.firstFile}`,
    hint: "Keep rootCreator on one role of the scope kind.",
  },
  "rights.root-creator-membership": {
    message: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role but no membership catalog: the creator's member row is written to a catalog with membership, not to an adopted table`,
    hint: "Declare a membership catalog of the scope kind, or remove rootCreator and create roots as an operator.",
  },
  "rights.root-creator-set-function": {
    message: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role but a verbatim set function: the creator would not see the new tenant until the function returns it`,
    hint: 'Use setFunction "membership" on the scope kind, or remove rootCreator and create roots as an operator.',
  },
  "rights.root-creator-assignments": {
    message: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role but no role assignments catalog of its level: the creator's role is assigned in that catalog, not in an adopted source`,
    hint: "Declare the role assignments catalog of the scope kind, or remove rootCreator.",
  },
  "rights.root-creator-assignment-required": {
    message: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role, but attribute ${p.attribute} of ${p.catalog} is required and has no default: the creator's assignment is inserted with the key, scope, subject and archetype only`,
    hint: "Make the attribute optional or give it a defaultValue.",
  },
  "rights.root-creator-subscription": {
    message: (p) =>
      `A write subscription on ${p.source} of scope kind "${p.scopeKind}" fires when a root creator gets the member row and the role, which the platform writes as the owner`,
    hint: "Move the logic into a command hook of the catalog: it sees the creator's member row before the write.",
  },
  "rights.platform-action": {
    message: (p) =>
      `Action ${p.action} is a platform action: only a platform function performs it, so no grant, deny or selector may name it`,
    hint: "Remove the action from the entry; a platform action needs no grant.",
  },
  "rights.invitations-unused": {
    message: () =>
      "Invitations are declared, but no scope kind has a membership catalog and system role assignments of its level without adopted sources: no catalog can issue them",
    hint: "Remove invitations from the project, or give a scope kind a membership catalog and system role assignments.",
  },
  "rights.invitation-set-function": {
    message: (p) =>
      `Scope kind "${p.scopeKind}" carries invitations but has a verbatim set function: acceptance re-judges the issuer, and an application set function computes only the current user's tenants, so it cannot be evaluated for the issuer`,
    hint: 'Use setFunction "membership" on the scope kind, or remove invitations from the project.',
  },
  "rights.invitation-issuer-dimension": {
    message: (p) =>
      `Role ${p.role} has update on ${p.catalog} through access dimension "${p.dimension}", whose values come from a function: acceptance re-judges the issuer and cannot evaluate that function for another user, so it refuses an invitation whose issuer has update only through this dimension`,
    hint: "Issue invitations from a role with update on the any extent, or take the dimension values from a relation catalog.",
  },
  "rights.invitation-subscription": {
    message: (p) =>
      `A write subscription on ${p.source} of scope kind "${p.scopeKind}" fires on the update that accepts an invitation, which the platform writes as the owner`,
    hint: "Move the logic into a command hook of the catalog.",
  },
  "principals.users-required": {
    message: () =>
      "Principals are declared, but the project has no Users catalog: a service user is a row of Users",
    hint: 'Add a catalog with role "users", or remove principals from the project.',
  },
  "principals.rights-required": {
    message: () =>
      "Principals are declared, but the project has no role assignments: a service user gets its rights only from role assignments",
    hint: "Declare roles with system role assignments catalogs, or remove principals from the project.",
  },
  "rights.root-create-author": {
    message: (p) =>
      `Create on scope root ${p.object} with the own extent needs createdBy ownership: the new root has no other owner yet`,
    hint: 'Set trackAuthor on the root and list "createdBy" in its ownership, or grant create on the any extent.',
  },
  "rights.root-creator-no-admin": {
    message: (p) =>
      `Root creator role ${p.role} of scope kind "${p.scopeKind}" has neither fullAccess nor administerRights on the rights catalogs of its level: the creator cannot assign roles in the new tenant`,
    hint: "Give the role fullAccess or administerRights on the role assignments of its scope kind.",
  },
  "rights.root-creator-unreachable": {
    message: (p) =>
      `Root creator role ${p.role} of scope kind "${p.scopeKind}" is unreachable: no command creates the root ${p.root}, so no tenant creation assigns the role`,
    hint: "Remove rootCreator and assign the first role with the operator tool, or make another catalog the root of the scope kind.",
  },
  "rights.source-unknown": {
    message: (p) =>
      `Assignment source "${p.source}" is not declared in the project`,
    hint: "Name a source from assignmentSources of project.meta.json.",
  },
  "rights.source-key-level": {
    message: (p) =>
      `Assignment source "${p.source}" assigns on another level than the role`,
    hint: "Key the role in a source of its own level; a role of every user needs no source.",
  },
  "rights.source-key-duplicate": {
    message: (p) =>
      `Key "${p.key}" of assignment source "${p.source}" already names a role in ${p.firstFile}`,
    hint: "Give each role its own key in the source.",
  },
  "rights.grant-level": {
    message: (p) =>
      p.extent !== undefined
        ? `Role ${p.role} of every user cannot grant with the ${p.extent} extent: it covers unscoped objects with the own or a dimension extent only`
        : p.root !== undefined
          ? `Role ${p.role} cannot grant "${p.action}" on scope root ${p.object}: only an explicit grant of a global or every-user role on the any or own extent gives create of a scope root, and a role of its scope kind gives the other actions`
          : p.level === "scope"
            ? `Scope role ${p.role} cannot grant "${p.action}" on ${p.object}: it covers the objects of its scope kind and only reads unscoped ones`
            : p.level === "global"
              ? `Global role ${p.role} cannot grant "${p.action}" on ${p.object}: in a project with scope kinds it covers unscoped objects only`
              : p.level === "container"
                ? `Container role ${p.role} cannot grant "${p.action}" on ${p.object}: the object is not bound to the role container`
                : `Role ${p.role} of every user cannot grant "${p.action}" on ${p.object}: it covers unscoped objects only`,
    hint: "Grant the action on a role of the level that covers the object, or use the own or a dimension extent for every user.",
  },
  "rights.extent-unsupported": {
    message: (p) =>
      p.roleExtents !== undefined
        ? `${p.object} has no extent "${p.extent}": its catalog role fixes the extents to ${p.roleExtents}`
        : p.extent === "own"
          ? `${p.object} has no ownership, so it has no own extent`
          : `${p.object} has no mapping to access dimension "${p.extent}"`,
    hint: (p) =>
      p.roleExtents !== undefined
        ? `Set extent of the entry to ${p.roleExtents}.`
        : "Declare ownership or an access mapping on the object, or grant another extent.",
  },
  "rights.role-grant-missing": {
    message: (p) =>
      `Roles of the everyUser level do not grant ${p.actions} with extent ${p.extent} on ${p.object}, so users cannot work with their own rows`,
    hint: (p) =>
      `A catalog with role ${p.role} needs this grant after deny is applied: the platform gives no rights by itself. Remove a deny of these actions, and add to grants of a Role with assignedOn everyUser: ${p.entry}`,
  },
  "rights.requires-missing": {
    message: (p) =>
      `"${p.action}" on ${p.object} with extent ${p.extent} requires "${p.requires}", which role ${p.role} does not grant with that extent or any`,
    hint: (p) =>
      `Grant the required action too, or deny the action that requires it. If the role itself denies the required action, a grant does not bring it back: remove that deny instead.${p.kernel === "recordSet" ? " A deny of read or write also removes append unless the role grants append itself in a grant that lists the objects." : ""}`,
  },
  "rights.custom-table-no-contract": {
    message: (p) =>
      `Adopted table ${p.object} has no rights contract yet and cannot be granted`,
    hint: "Rights of adopted tables are not designed yet; promote the table into a kind to grant it.",
  },
  "rights.object-without-rights": {
    message: (p) => `${p.object} is a ${p.kind}, which has no rights to grant`,
    hint: "Grant objects of kinds with a rights contract: catalogs, documents, registers.",
  },
  "rights.custom-action-multi-object": {
    message: (p) =>
      `Custom action "${p.action}" is granted on several objects or through withAction`,
    hint: "One name in different objects is a different custom action; grant it on one object at a time.",
  },
  "rights.system-catalog-missing": {
    message: (p) =>
      `Roles of the ${p.level} level have no catalog with role ${p.missing}`,
    hint: (p) =>
      `Declare one catalog with role ${p.missing} on this level, for example simetra create '{"kind":"Catalog","name":"<Name>","data":{"role":"${p.missing}","scope":"${p.level === "global" ? "none" : p.level}"}}', or adopt an assignment source for the level.`,
  },
  "rights.system-catalog-duplicate": {
    message: (p) =>
      `The ${p.level} level already has a catalog with role ${p.role} in ${p.firstFile}`,
    hint: "Keep one catalog per role and level; extend it with your own attributes instead.",
  },
  "rights.system-catalog-scope": {
    message: (p) =>
      `${p.name} is scoped by "${p.scopeKind}", which has no membership`,
    hint: "The assignment subject is a member of the scope kind: declare a membership catalog of the kind or an adopted source in membershipSources of the project.",
  },
  "rights.system-catalog-description": {
    message: (p) =>
      `${p.name} keeps custom role names in its description, but descriptionLength is 0`,
    hint: "Give the catalog a positive descriptionLength.",
  },
  "rights.system-catalog-parallel": {
    message: (p) =>
      `The ${p.level} level gets its assignments from the adopted source "${p.source}", so its rights catalog would be a parallel system`,
    hint: "Keep either the adopted source or the rights catalogs on a level: remove the catalog, or promote the source table.",
  },
  "rights.system-catalog-custom-action": {
    message: (p) =>
      `${p.name} is a rights catalog, so it cannot declare the custom action "${p.action}"`,
    hint: "Rights catalogs are written only by the rights administration action; remove the custom action.",
  },
  "rights.adopted-source-writes": {
    message: (p) =>
      `The platform only reads the adopted source "${p.source}": the paths that write it belong to the application, and the rights safeguards do not apply to them until the rights tables are promoted`,
  },
  "rights.scope-kind-unread": {
    message: (p) =>
      `No role reads the objects of scope kind "${p.scopeKind}": nobody will see their rows`,
    hint: "Grant read on these objects to a role, or declare a role with fullAccess.",
  },
  "project.self-sign-up": {
    message: (p) =>
      `Open self sign-up lets anyone from the Internet become a signed-in user: objects open to every signed-in user (${p.objects || "none"}) and the grants of everyUser roles (${p.roles || "none"}) are exposed to them`,
    hint: "Check that these objects and grants are meant for anyone and list them in selfSignUpAccepted, or set selfSignUp to false.",
  },
  "project.self-sign-up-role": {
    message: (p) =>
      `selfSignUpAccepted names ${p.kind} "${p.name}" as the role of a grant, but only a role of the everyUser level gives grants to anyone`,
    hint: "Name a Role with assignedOn everyUser, or remove the entry.",
  },
  "project.self-sign-up-stale": {
    message: (p) =>
      `selfSignUpAccepted accepts ${p.entry}, but nothing open to every signed-in user matches it: the entry would silently accept such openness when it appears`,
    hint: "Remove the entry (or the actions it no longer matches); accept the openness again when it returns.",
  },
  "rights.ownership-target": {
    message: (p) =>
      p.reason === "visibility"
        ? `Owner "${p.attribute}" is not allowed on the users catalog: where the project limits who sees which users (roles and a membership), only ref owns its rows`
        : p.reason === "key"
          ? `Owner "${p.attribute}" is the key, but only the users catalog owns its own rows`
          : `Owner "${p.attribute}" references neither a membership catalog or adopted membership source of the object's scope kind nor the users catalog`,
    hint: (p) =>
      p.reason === "visibility"
        ? 'Use "ref" as the owner, or remove this carrier and grant the role that needs these rows read on the users catalog at extent "any".'
        : "Name a reference to a member of the same scope kind or to the users catalog; ref is an owner only on the users catalog.",
  },

  "reference.not-referenceable": {
    message: (p) => `${p.kind} "${p.name}" cannot be referenced here`,
    hint: "The kind registry decides which kinds a Ref may target; a PgEnum is referenced only by a CustomTable column, and a foreign key needs a target that has a table.",
  },
  "reference.default-to-table": {
    message: (p) => `A Ref to ${p.kind} "${p.name}" cannot have a defaultValue`,
    hint: "There is no default reference to a data row; only a Ref to an enumeration takes a default value.",
  },
  "reference.default-unknown-value": {
    message: (p) => `${p.kind} "${p.name}" has no value "${p.value}"`,
    hint: "A default of a Ref to an enumeration names the logical name of one of its values, not the physical label.",
  },
  "reference.custom-table-key": {
    message: (p) =>
      `${p.kind} "${p.name}" has no single-column uuid primary key to reference`,
    hint: "A Ref to a CustomTable, single or polymorphic, stores the value of its single uuid primary key column.",
  },
  "reference.custom-table-deferrable-key": {
    message: (p) =>
      `The primary key of ${p.kind} "${p.name}" is deferrable and cannot be the target of a foreign key`,
    hint: "Postgres rejects a foreign key to a DEFERRABLE primary key or unique constraint; make the key not deferrable or add a non-deferrable unique constraint on the same column.",
  },
  "reference.polymorphic-target-kind": {
    message: (p) =>
      `${p.kind} "${p.name}" cannot be a target of a polymorphic reference`,
    hint: "The pair stores a uuid key, so only a Catalog, a Document or a CustomTable with a single uuid primary key fits. Enumeration values are text labels and cannot share the uuid column of a polymorphic pair; use a separate attribute.",
  },
  "attribute.unique-within-place": {
    message: (p) =>
      `${p.kind} "${p.name}" has no standard ${p.within} for uniqueWithin`,
    hint: "owner needs catalog owners, parent needs a hierarchy.",
  },
  "choice.target-mismatch": {
    message: (p) =>
      `choice compares "${p.name}" of ${p.object}, a reference to ${p.target}, with "${p.from}", a reference to ${p.fromTarget}`,
    hint: (p) =>
      `Both attributes must refer to the same object, or no record ever matches: name an own attribute that refers to ${p.target}, or an attribute of ${p.object} that refers to ${p.fromTarget}.`,
  },
  "choice.attribute-lazy": {
    message: (p) =>
      `choice compares the lazy attribute "${p.name}" of ${p.object}`,
    hint: (p) =>
      `The rows of the list a person chooses from do not carry a lazy attribute, so none would match: remove load: "lazy" from "${p.name}" of ${p.object}, or remove the pair.`,
  },
  "attribute.row-over-budget": {
    message: (p) =>
      `A row of ${p.row} may take ${p.bytes} bytes, over the response budget of ${p.budget}`,
    hint: "A list row or a tabular section row past the budget never reaches the client: lower maxBytes or length of its attributes, or make header attributes lazy.",
  },
  "attribute.lazy-over-budget": {
    message: (p) =>
      `Lazy attributes of ${p.object} may take ${p.bytes} bytes together, over the response budget of ${p.budget}`,
    hint: "A card read past the budget is refused, not cut: lower maxBytes of the lazy attributes if real values can reach it.",
  },
  "index.attribute-unknown": {
    message: (p) =>
      p.section === undefined
        ? `${p.kind} "${p.object}" has no attribute "${p.name}" for an index`
        : `Tabular section "${p.section}" of ${p.kind} "${p.object}" has no attribute "${p.name}" for an index`,
    hint: "An index names attributes and standard attributes of its own table (the object, or the section rows).",
  },
  "index.attribute-duplicate": {
    message: (p) => `Attribute "${p.name}" is repeated in one index`,
    hint: "List each attribute once per index; a second occurrence adds nothing to the key.",
  },
  "search.field-unknown": {
    message: (p) =>
      `${p.kind} "${p.object}" has no header attribute "${p.name}" to search by`,
    hint: "search.fields names header attributes and standard attributes of the object.",
  },
  "search.field-duplicate": {
    message: (p) => `Search field "${p.name}" is repeated`,
    hint: "List each field once in search.fields.",
  },
  "search.field-tabular": {
    message: (p) =>
      `Search field "${p.name}" of ${p.kind} "${p.object}" belongs to a tabular section`,
    hint: "An object is searched by its header; tabular section attributes are not search fields.",
  },
  "search.field-ref": {
    message: (p) => `Search field "${p.name}" is a reference`,
    hint: "A reference is found by the target's own search fields; name a scalar attribute instead.",
  },
  "search.field-generated": {
    message: (p) => `Search field "${p.name}" is a generated column`,
    hint: "The normalized search column is itself generated, and PostgreSQL does not let a generation expression reference a generated column (42P17); search by the source column instead.",
  },
  "catalog.owner-kind": {
    message: (p) => `${p.kind} "${p.name}" cannot own a catalog`,
    hint: "The owner of a catalog must be a catalog.",
  },
  "catalog.owner-cycle": {
    message: (p) =>
      `Catalog owners form a cycle: ${p.cycle} (each owns the next)`,
    hint: "Ownership between catalogs has no cycles, self-ownership included. Remove one owners entry of the cycle; for nesting inside one catalog use hierarchyType.",
  },
  "catalog.subordinate-unmarkable": {
    message: (p) =>
      p.reason === "rights"
        ? `Rights catalog "${p.name}" has owners or a hierarchy`
        : p.reason === "not-marked"
          ? `Catalog "${p.name}" is subordinate, but its role forbids the deletion mark`
          : `Catalog "${p.name}" is subordinate, but has no markDeletion operation`,
    hint: (p) =>
      p.reason === "rights"
        ? "The deletion mark spreads to subordinate rows and in a rights catalog revokes access, so unmarking an owner or parent would silently restore it. Remove owners and set hierarchyType None."
        : "The deletion mark spreads from an owner to its subordinate rows, so they must be markable. Remove owners, or keep these rows in a catalog without this role.",
  },
  "register.dimension-json": {
    message: (p) =>
      `Dimension "${p.name}" of an accumulation register cannot be Json`,
    hint: "A dimension is part of the totals key: jsonb under UNIQUE merges 1.0 and 1.00, while its text keeps them apart, so the key code of the touched keys would split one key. Use a scalar type or a reference.",
  },
  "register.no-resources": {
    message: (p) => `Accumulation register "${p.name}" has no resources`,
    hint: "An accumulation register accumulates its resources: without one it has nothing to sum, and its totals and turnovers have no values. Add a resource of type Integer or Numeric.",
  },
  "register.no-fields": {
    message: (p) => `Register "${p.name}" has no fields`,
    hint: "A register record needs at least one data column: a period, a dimension, a resource or an attribute. The recorder columns do not count, and the scope counts only for an independent register, because a movement returns neither the recorder nor the scope. Add a dimension, a resource or an attribute.",
  },
  "register.field-unique": {
    message: (p) =>
      `Field "${p.name}" of independent information register "${p.register}" cannot be unique`,
    hint: "Only the record key (scope, dimensions, period) makes a record unique: adding a record under the append right is defined to skip any uniqueness conflict, so a unique field would drop records silently. Remove unique; if the value identifies the record and is not a dimension yet, declare it as a dimension.",
  },
  "register.measure-name-clash": {
    message: (p) =>
      `"${p.name}" gives a virtual table of the register two fields named "${p.measure}"`,
    hint: "The balanceAndTurnovers virtual table names a measure <resource><Measure> (quantityOpening, quantity_opening in snake_case projects); the turnoversByPeriod table has a column recorderMoment (recorder_moment in the database). A field with such a name would be shadowed in the result. Rename the field or the resource; if physicalName is recorder_moment, change physicalName.",
  },
  "posting.register-kind": {
    message: (p) => `${p.kind} "${p.name}" is not a register`,
    hint: "registerMovements and movements of a document target only accumulation and information registers.",
  },
  "posting.register-independent": {
    message: (p) =>
      `Register "${p.name}" is independent and takes no movements from documents`,
    hint: "Set writeMode: RecorderSubordinate on the register: posting rewrites movements by their recorder, and an independent register has none.",
  },
  "posting.register-undeclared": {
    message: (p) =>
      `Register "${p.name}" is not listed in the document's registerMovements`,
    hint: "Add the register to registerMovements.",
  },
  "posting.source-missing": {
    message: (p) =>
      `Register "${p.name}" has no movement source: neither a constructor movement nor a query block`,
    hint: "Add a movement for this register to posting, or a '-- @movements' block to the document's .sql file.",
  },
  "posting.source-ambiguous": {
    message: (p) =>
      `Register "${p.name}" has more than one movement source: ${p.sources}`,
    hint: "Keep exactly one source: the constructor or a single query block.",
  },
  "posting.query-not-select": {
    message: (p) =>
      `The movement query block at line ${p.line} must be exactly one SELECT statement${p.detail === undefined ? "" : `: ${p.detail}`}`,
    hint: "WITH ... SELECT and SELECT ... UNION ALL ... are allowed; other statements, several statements, data-modifying WITH, SELECT INTO and FOR UPDATE/FOR SHARE are not.",
  },
  "posting.query-order-missing": {
    message: (p) =>
      `The movement query block at line ${p.line} has no ORDER BY`,
    hint: "Add ORDER BY so that the movement rows are produced in a deterministic order.",
  },
  "posting.movements-reads-register": {
    message: (p) =>
      `The movement query block at line ${p.line} reads accumulation register "${p.register}" (${p.relation}), directly or through a view or function`,
    hint: "A movement query runs once before the key locks, so its rows must not depend on register balances: read documents and catalogs only, or use a constructor movement. Every overload of a called function counts: if only another overload reads the register, give the function you call its own name.",
  },
  "register.recorder-types-empty": {
    message: (p) => `No document writes ${p.kind} "${p.name}"`,
    hint: (p) =>
      `Movements belong to the document that wrote them, so a register without such a document cannot hold a record. Add { "kind": "${p.kind}", "name": "${p.name}" } to registerMovements of a document and declare its movements${p.kind === "InformationRegister" ? ', or set writeMode: "Independent" when the application writes the records itself' : ""}.`,
  },
  "register.recorder-periodicity": {
    message: (p) =>
      `Independent register "${p.name}" has periodicity "Recorder": its records have no document to order them`,
    hint: 'Periodicity "Recorder" keeps one record per document at its moment, so documents must write the register. Set writeMode: "RecorderSubordinate" and name the register in registerMovements of the documents, or set periodicity: "Second" on a register that the application writes itself.',
  },
  "posting.fields-incomplete": {
    message: (p) => `Movement does not set register fields: ${p.missing}`,
    hint: "An accumulation register movement sets every dimension and resource; an information register movement sets every dimension and required resource.",
  },
  "posting.row-in-document-source": {
    message: () => "row. fields need a tabular section source",
    hint: 'With source "document" the movement reads the document header: use doc. fields or sum()/count().',
  },
  "posting.aggregate-in-section-source": {
    message: () =>
      "sum() and count() are allowed only with the document source",
    hint: "A tabular section source gives one movement per row; aggregate with the document source.",
  },
  "posting.movement-type": {
    message: (p) =>
      p.problem === "missing"
        ? `Balance register "${p.register}" needs movementType`
        : p.problem === "forbidden"
          ? `Register "${p.register}" has no movement type`
          : p.problem === "value"
            ? `movementType '${p.value}' is neither 'Receipt' nor 'Expense'`
            : `movementType expression gives ${p.actual}, not text`,
    hint: 'Use the literal "Receipt" or "Expense", or an expression that gives one of them.',
  },
  "posting.period-not-allowed": {
    message: (p) =>
      `Register "${p.register}" is not periodic and has no period`,
    hint: "Remove period from the movement, or make the register periodic.",
  },
  "posting.type-mismatch": {
    message: (p) =>
      `Expression gives ${p.actual}, but ${p.expected} is expected`,
    hint: "An integer field does not take a fractional number, a reference field takes only its own targets, and null goes only into a column that may be empty.",
  },
  "physical.table-duplicate": {
    message: (p) =>
      `Physical name ${p.name} is already used by a table or enum type in ${p.firstFile}`,
  },
  "physical.relation-duplicate": {
    message: (p) =>
      `Index or key name ${p.name} is already taken by ${p.other} in ${p.firstFile}`,
    hint: "Tables, indexes and the indexes of primary keys and UNIQUE constraints share one Postgres namespace (pg_class) per schema; rename the index or key.",
  },
  "physical.column-duplicate": {
    message: (p) => `Column ${p.name} is already declared in table ${p.table}`,
    hint: "Standard columns of the kind, polymorphic <name>_type/<name>_id pairs and, in recorder-keyed registers, recorder_posted and rec_<kind label> of each recorder take column names too.",
  },
  "physical.function-duplicate": {
    message: (p) =>
      `Function ${p.name} (${p.description}) collides with ${p.other} in schema ${p.schema}`,
    hint: "Function names are derived from physical names of catalogs, documents and registers by the Postgres naming algorithm; change a physicalName or rename the function in .sql so the names differ. Platform functions are called by name, so argument types do not tell them apart.",
  },
  "physical.reserved-word": {
    message: (p) =>
      `Physical name ${p.name} is a PostgreSQL keyword; some positions need it quoted`,
    hint: "It works when quoted, but new elements should not take reserved words.",
  },
  "physical.reserved-prefix": {
    message: (p) =>
      `Column ${p.name} of table ${p.table} starts with ${p.prefix}, a prefix the platform reserves`,
    hint: (p) =>
      `Promotion gives the prefix ${p.prefix} to the old columns it sets aside, so an attribute with such a column would silently take their old values. Set another "physicalName" for this element. To derive one from the name, rename the element, remove "physicalName" and run simetra fix.`,
  },
  "physical.constraint-name-required": {
    message: () =>
      "Postgres names this constraint or index from its expression, so the name cannot be derived",
    hint: "Give the index/constraint an explicit name; the reverse generator always writes names.",
  },
  "customTable.index-derived-column": {
    message: (p) =>
      `Index or unique constraint ${p.name} of ${p.table} uses "${p.column}", the derived search column of field "${p.field}"`,
    hint: (p) =>
      `The platform derives this column from search and owns it, so the plan is blocked until the index or constraint is fixed. Build it over the source column "${p.field}", or remove it and rely on the prefix index that search derives for the field.`,
  },
  "customTable.rls-off-reachable": {
    message: (p) =>
      `Table ${p.table} has rowLevelSecurity "off", and ${p.roles} can reach it`,
    hint: (p) =>
      `An agent session never reaches an adopted table, and the policy that closes it to agents works only with row-level security on. Fix every such table in the database, in one of two ways. To keep the access of everyone who has it now, run this transaction: ${p.fix} Policies already on the table start to act as well. Never enable row-level security without a policy: people lose every row of the table. If these roles do not need the table, revoke their privileges instead: ${p.revoke} Then run simetra introspect, simetra plan and simetra apply. Only after that apply can simetra promote turn the table into a kind, one table at a time.`,
  },
  "customTable.reference-unreadable": {
    message: (p) =>
      `Commands cannot see any row of ${p.table}, so every new value of ${p.references} is refused with command.invalid`,
    hint: (p) =>
      `A command checks a reference as the role simetra_command, and no permissive SELECT policy of the table applies to that role. The platform grants SELECT itself; the application decides which rows are visible. ${p.policies === "" ? `Add a policy with the condition that people read the table by: ${p.create}` : `Add simetra_command to the TO list of the policy people read the table by: ${p.policies}. Or add a separate one: ${p.create}`} If the condition reads another table, put that query into a policy function: simetra_command has no SELECT on the other table.`,
  },
  "customTable.sql-form": {
    message: (p) =>
      p.expected === "type"
        ? `The pgType text of ${p.schema}.${p.name} is not exactly one type name`
        : `The SQL text of ${p.schema}.${p.name} is not exactly one expression`,
    hint: (p) =>
      p.expected === "type"
        ? 'The platform puts this text into DDL as it is, so it holds one type name with an optional modifier and array bounds, such as numeric(12,2), extensions.vector(3) or text[]. Write NOT NULL, the default and the collation in the fields "notNull", "default" and "collation" of the column. Instead of serial use an integer type with nextval of a declared sequence in "default". End a -- comment with a line break or remove it, and use constants or names in the modifier.'
        : "The platform puts this text into DDL as it is, so it holds one expression: no second element after a comma, no alias, no FROM or other clause, no semicolon, balanced parentheses, and a -- comment ends with a line break. Remove the extra part, or split the text into separate checks, index keys or columns. In a column default put an expression with COLLATE, AT TIME ZONE, IS, IN, LIKE, BETWEEN, NOT, AND or OR in parentheses: (now() AT TIME ZONE 'utc').",
  },
  "customTable.column-unknown": {
    message: (p) => `${p.table} has no column "${p.column}"`,
    hint: "Constraints, indexes and foreign keys refer to columns by logical name.",
  },
  "customTable.foreign-key-arity": {
    message: (p) =>
      `Foreign key has ${p.local} column(s) but references ${p.referenced}`,
  },
  "customTable.foreign-key-deferrable-target": {
    message: (p) =>
      `Foreign key references a deferrable key of ${p.kind} "${p.name}"`,
    hint: "Postgres rejects a foreign key to a DEFERRABLE primary key or unique constraint; reference a non-deferrable key on the same columns.",
  },
  "customTable.fk-action-on-kind-table": {
    message: (p) =>
      `Foreign key ${p.foreignKey} of ${p.table} references a table of a kind with action ${p.action}`,
    hint: "A cascade from a table of a kind would run the defaults, checks, index expressions and debt triggers of the adopted table in the middle of a platform command. Use restrict or noAction; remove the child rows in a TypeScript hook of the command or promote the adopted table.",
  },
  "customTable.fk-target-not-key": {
    message: (p) =>
      p.reason === "keyOnCustomTable"
        ? `Foreign key to ${p.kind} "${p.name}" must name its columns, not a key`
        : `Foreign key to ${p.kind} "${p.name}" must reference its key`,
    hint: (p) => hintOf(FK_TARGET_HINTS, p, "columns"),
  },
  "customTable.generated-conflict": {
    message: (p) => `Generated column cannot also have ${p.field}`,
    hint: "The value of a stored generated column comes from its expression.",
  },
  "customTable.key-column-nullable": {
    message: (p) =>
      `${p.role === "identity" ? "Identity" : "Primary key"} column "${p.column}" must declare notNull: true`,
    hint: "Set notNull: true (Postgres makes primary key and identity columns NOT NULL).",
  },
  "presentation.unknown-standard-attribute": {
    message: (p) =>
      p.section === undefined
        ? `${p.kind} has no standard attribute "${p.name}" to override`
        : `Tabular section "${p.section}" of ${p.kind} has no standard attribute "${p.name}" to override`,
    hint: "Keys of standardAttributeOverrides name standard attributes derived from the kind and its settings, in camelCase or in the project attribute case.",
  },
  "physical.name-too-long": {
    message: (p) =>
      `Physical name ${p.name} is longer than 63 bytes and would be truncated by Postgres`,
  },
  "operation.physical-name-too-long": {
    message: (p) =>
      `simetra fix did not assign physical name ${p.name}: the derived name ${p.longest} would exceed 63 bytes`,
    hint: "Set a shorter physicalName yourself; it is assigned once and never changes.",
  },
  // Причини одного коду: зламаний вхідний каталог, `id` у вхідних даних
  // операції (`at` — pointer у вході) або хибний `scopes` мутації `add`
  // (`scopes` — причина, `at` — pointer, `table` — ключ). Усі — «вхід непридатний».
  "operation.input-invalid": {
    message: (p) =>
      p.objects !== undefined
        ? `The objects input is allowed only with the scopeKinds collection of Project (at ${p.at}); nothing was changed`
        : p.scopes !== undefined
          ? `The scopes input ${
              p.scopes === "target"
                ? "is allowed only with the scopeKinds collection of Project"
                : p.scopes === "table-unknown"
                  ? `names ${p.table}, which is not a CustomTable of the project`
                  : `names ${p.table}, which already declares its scope: changing a scope is another operation`
            } (at ${p.at}); nothing was changed`
          : p.at === undefined
            ? "The operation needs metadata that compiles without errors; nothing was changed"
            : `The operation input must not carry "id" (at ${p.at}): ids are assigned by the operation; nothing was changed`,
    hint: (p) =>
      p.objects !== undefined
        ? "Use objects only when adding a scope kind to Project; create other objects with create."
        : p.scopes !== undefined
          ? "Use scopes only when adding a scope kind to Project, and name only CustomTables that have no scope yet."
          : p.at === undefined
            ? "Fix the errors reported with this diagnostic (simetra fix handles missing ids and physical names), then repeat the operation."
            : "Remove the id from the input; a new element gets a fresh id that is never reused.",
  },
  "operation.target-not-found": {
    message: (p) =>
      `Target ${p.target} not found: no element named "${p.name}"`,
    hint: "Address the target as kind and object name plus a chain of logical element names from the object; Project is only a search root for scope kinds.",
  },
  "operation.object-exists": {
    message: (p) => `${p.kind} ${p.name} already exists`,
    hint: "Choose another name or change the existing object.",
  },
  "operation.collection-unknown": {
    message: (p) =>
      `${p.target} has no collection of named elements "${p.collection}"; available: ${p.collections}`,
    hint: "A collection is the key of an array of named elements in the schema of the target.",
  },
  "operation.delete-referenced": {
    message: (p) =>
      `${p.target} cannot be deleted: it is referenced here (${p.role})`,
    hint: "Remove or repoint every reference listed, then repeat the deletion.",
  },
  // Промоція (спека промоції §4, §7.1): вхід — повний мапінг, тож кожна
  // відмова називає місце входу (`at`) чи елемент прийнятої таблиці.
  "promote.column-unplaced": {
    message: (p) =>
      `Column ${p.column} of ${p.table} has no place in the promotion mapping`,
    hint: "Map every column of the adopted table: to a standard attribute of the kind, to an attribute, to the scope, or retire it explicitly.",
  },
  "promote.mapping-unknown": {
    message: (p) =>
      p.reason === "implied"
        ? `The promotion input at ${p.at} classifies a subject that promote records itself with class ${p.class}`
        : `The promotion input at ${p.at} does not fit the model: ${p.detail}`,
    hint: (p) =>
      p.reason === "implied"
        ? "Remove the key: a comment carried over verbatim into a description is recorded by promote itself; the input classifies only what needs a decision."
        : p.reason === "scopeColumn"
          ? "Declare `scope` and `scopeColumn` on the CustomTable, naming this column, before the promotion; only the scope column of a table can map to the scope."
          : "Name columns of the adopted table, standard attributes that the target kind has with its settings (canonical camelCase names), each target once, and conversion keys that name a SQL unit or a structural element of the promoted tables.",
  },
  "promote.unit-unsupported": {
    message: (p) =>
      `${p.kind} ${p.name} cannot be a promotion target: ${p.detail}`,
    hint: "Promotion takes a catalog, a document without posting or an independent information register, together with their tabular sections; a posting document and its registers are promoted by the registers plan.",
  },
  "promote.reference-not-promoted": {
    message: (p) =>
      `${p.table} references ${p.target}, an adopted table outside the promotion unit`,
    hint: "Promote the referenced table first, promote it in the same unit, or retire the referencing column.",
  },
  "promote.retired-referenced": {
    message: (p) =>
      `Column ${p.column} of ${p.table} is referenced here (${p.role}), but the promotion leaves no attribute for it`,
    hint: "A retired column and the scope carrier are not attributes of the kind: repoint or remove the reference, or map the column to an attribute or a standard attribute.",
  },
  "promote.unclassified": {
    message: (p) =>
      p.allowed !== undefined
        ? `${p.subject} has conversion class ${p.class}, and only ${p.allowed} is allowed for it`
        : p.line === undefined
          ? `${p.subject} has no conversion class in the promotion input`
          : `${p.subject} at line ${p.line} has no conversion class in the promotion input`,
    hint: "Name it in conversions with a class: platform, property, rowRule, metadata, applicationCode or removed. The promotion removes it from the files and records the class. A comment that the kind has no place for is only removed: the kind describes its standard attributes itself.",
  },
  "rights.snapshot-source-unknown": {
    message: (p) =>
      `The actor facts "${p.fact}" read ${p.relation} (through ${p.via}), which is neither a table of a kind nor a known exemption, so the actor snapshot cannot watch its changes`,
    hint: "A command takes the rights of its actor at the start of its transaction: the platform snapshots the facts before the first change of a table they read. Read only tables of kinds, adopted tables (CustomTable) and model views over them in the functions that give dimension values and scope sets.",
  },
  "rights.signal-source-unknown": {
    message: (p) =>
      `The actor facts "${p.facts}" read ${p.table}, which is neither a rights catalog, a membership catalog, Users, a dimension relation nor a rights container, so the platform cannot tell whose rights its changes touch`,
    hint: "A change of a table the rights facts read sends a rights signal to the users it affects. Read such a table only from the functions that give dimension values and scope sets (they refresh on the interval), or model the fact with a rights catalog, a membership catalog or a dimension relation.",
  },
  "promote.write-path": {
    message: (p) =>
      `${p.writers} can write ${p.table} directly (${p.detail}; ${p.identity} at line ${p.line}), and the promotion would take that away`,
    hint: "Only commands write a table of a kind. Move the writer to commands of the object first, then remove the privilege from the named statement and promote (for ALTER DEFAULT PRIVILEGES remove the statement or narrow it to SELECT, whatever role FOR ROLE names); or keep the table a CustomTable while something writes it directly. Reading does not stop the promotion.",
  },
  "promote.debt-writes-table": {
    message: (p) =>
      `${p.identity} at line ${p.line} runs ${p.statement} on ${p.table}, which the promotion turns into a table of a kind`,
    hint: "Only the platform writes a table of a kind, so the promotion does not carry over code that writes the promoted table. Remove the write from each listed unit before promoting: run it as a command of the object after the promotion or write it in a TypeScript hook.",
  },
  "promote.cascade-to-restrict": {
    message: (p) =>
      `The promotion turns foreign key ${p.foreignKey} of ${p.table} (${p.columns}) from ${p.event === "update" ? "on update " : ""}${p.action} into restrict: ${p.event === "update" ? "changing the referenced key of a row of the promoted object that has child rows" : "deleting a row of the promoted object that has child rows"} is refused, and the child rows are removed by a TypeScript hook (P4) or by promoting the child table`,
    hint: "Only the platform writes a table of a kind, and a cascade from it would run the code of the adopted table in the middle of a command. The apply plan lists this change as a delete: item (on delete) or an update: item (on update) that needs explicit permission.",
  },
  "promote.provider-user-reference": {
    message: (p) =>
      `Column ${p.column} of ${p.table} references the users table of the database provider`,
    hint: 'Such a column is promoted only as { "to": "scope" } of a scope kind whose root is that table.',
  },
  "promote.enum-labels": {
    message: (p) =>
      `Column ${p.column} of ${p.table} has enum type ${p.enum}: it maps only to a Ref to an Enumeration whose value labels include ${p.labels}`,
    hint: "Create the Enumeration with these value labels (physicalName of the values) or map the column to a Ref to an existing one.",
  },
  "promote.type-unsupported": {
    message: (p) =>
      p.reason === "nullable-scope"
        ? `Column ${p.column} of ${p.table} allows NULL, and the scope column of the kind is NOT NULL`
        : `Column ${p.column} of ${p.table} cannot become an attribute of the kind: ${p.detail}`,
    hint: (p) =>
      p.reason === "nullable-scope"
        ? "A fill step does not assign tenants: mark the column notNull in the CustomTable, apply it through the normal pipeline (it fails on existing NULLs, so fix that data first), then promote."
        : "Retire the column or change it in the adopted table first: a raw type, a generated or identity column and an explicit collation have no attribute counterpart, and a foreign key becomes a Ref only as a single column referencing the key of a metadata object.",
  },
  "promote.default-unplaced": {
    message: (p) =>
      `Column ${p.column} of ${p.table} has a default, and the attribute it maps to has none`,
    hint: (p) =>
      `Give the element a defaultValue, or classify the default in conversions as "${p.subject}".`,
  },
  "promote.fill-missing": {
    message: (p) =>
      p.reason === "nullable-source"
        ? `${p.column} of ${p.kind} ${p.name} is NOT NULL, its source column ${p.source} allows NULL, and nothing fills it`
        : p.reason === "new-attribute"
          ? `Attribute ${p.column} of ${p.kind} ${p.name} is required without a defaultValue, no column carries it, and nothing fills it`
          : `Standard attribute ${p.column} of ${p.kind} ${p.name} is NOT NULL without a default, and nothing fills it`,
    hint: "Map a column of the adopted table to it, give a new attribute a defaultValue, or add a fill step that computes it. A default does not fill existing NULLs, so a nullable source needs a fill step even when the kind gives the column a default. The key is never filled: it carries the row's identity, so map the table's key column to it.",
  },
  "promote.expression-invalid": {
    message: (p) =>
      `Fill expression ${p.expression} is not allowed: ${fillProblem(p.reason)}`,
    hint: "A fill expression is one deterministic scalar expression over the columns of its own table, in old names: no subqueries, aggregates without OVER, or other tables, and a window ordered by the table key; the table needs a single-column key. It calls only IMMUTABLE functions of pg_catalog and functions of the model declared IMMUTABLE, the latter qualified with their schema: the step runs with search_path = pg_catalog, pg_temp. Transaction time (now(), current_timestamp, 'now'::timestamptz) is allowed except in a repair, that is, a mapped target written other than coalesce(<its column>, <value>), and a repair casts to a date or time type only a plain string literal.",
  },
  "promote.owner-value-derived": {
    message: (p) =>
      `The group description gives a value to column ${p.column} of the table that replaces ${p.table}, and the platform derives that value itself: ${
        p.value === "scope"
          ? "a row takes its scope from the new row of its owner"
          : p.value === "owner"
            ? "the table has exactly one foreign key to the primary key of the owner's table, and that key names the owner"
            : p.value === "lineNumber"
              ? "it numbers the rows of each owner"
              : "the column belongs to no attribute, the platform adds and fills it"
      }`,
    hint: (p) =>
      p.value === "lineNumber"
        ? "A derived value has one source. Remove the value from the description and name the order of the rows instead: the old columns with a direction."
        : "A derived value has one source. Remove the value from the description.",
  },
  "promote.debt-text-reference": {
    message: (p) =>
      `${p.identity} at line ${p.line} is verbatim SQL that reads a promoted table, and its text does not follow the promotion`,
    hint: "Only functions are rewritten: rewrite or drop this unit by hand before promoting.",
  },
  "promote.text-conflict": {
    message: (p) =>
      `The SQL units of ${p.file} cannot be cut or rewritten one by one: ${p.detail}`,
    hint: "Put each statement of the file on its own line and promote again.",
  },
  "promote.property-not-equivalent": {
    message: (p) =>
      `The adopted ${KIND_WORD[String(p.kind)] ?? p.kind} ${p.name} is classified \`property\`, but the kind recreates it differently: ${p.detail}`,
    hint: "Classify it removed (the plan then needs permission to drop it) or keep the table a CustomTable. The metamodel does not express a DEFERRABLE attribute, so such an element cannot be property.",
  },
  "engine.diagnostic": {
    message: (p) => `Schema engine reported ${p.engineCode}: ${p.detail}`,
    hint: "The engine code is in the diagnostic's engineCode field; check the named object in the schema engine's documentation.",
  },
  "engine.unmodeled-drift": {
    message: (p) =>
      `Desired state has an object the schema engine does not model, so the plan cannot create it on the target: ${p.detail}`,
    hint: "A planned statement that depends on this object will fail on the target; create the object on the target first or remove it from the desired state.",
  },
  "engine.shadow-load-failed": {
    message: (p) =>
      `Desired state did not load into the shadow database: ${p.detail}`,
    hint: "Fix the SQL statement named in the message; the shadow is a fresh database seeded with the provider's base state.",
  },
  "engine.shadow-drop-failed": {
    message: (p) =>
      `The shadow database ${p.shadow} could not be dropped${p.sqlstate === undefined ? "" : ` (SQLSTATE ${p.sqlstate})`}; it is left on the cluster.`,
    hint: "The run's result stands; drop the named database as a role that may drop it (for example a superuser).",
  },
  "engine.desired-rejected": {
    message: (p) => `Desired state was rejected: ${p.detail}`,
    hint: "The schema engine refused the desired SQL before planning (empty input, cluster DDL such as roles, an extension the shadow cannot run, or a failed provider seed); fix the cause named in the message.",
  },
  "engine.clone-failed": {
    message: (p) =>
      `The current target state could not be reproduced in a copy: ${p.detail}`,
    hint: "The copy is a fresh shadow seeded with the provider's base state, so the cause is in the target or the environment, not in the metadata: an extension the shadow cannot install, the provider seed, or the shadow connection mode (use a direct or session connection). Fix the cause named in the message.",
  },
  "engine.environment-failed": {
    message: (p) =>
      `The environment of the target could not be reproduced in the shadow before seeding: ${p.detail}`,
    hint: "The shadow receives, verbatim, the functions of the target's external triggers on provider tables. The target and its triggers are untouched. Move the function named in the message to a schema the applying role can create objects in, or fix what its definition needs at creation time, and plan again.",
  },
  "engine.preamble-unknown": {
    message: (p) =>
      `The schema engine's plan preamble sets ${p.name} = ${p.value}, which is not on the allowed list`,
    hint: "The executor sets only the allowed session settings, so this plan was not applied as written. The installed schema engine emits a setting this platform version does not know; update the platform or pin the engine version.",
  },
  "engine.unrepresentable": {
    message: (p) =>
      `${p.object}: property ${p.property} cannot be represented in the catalog model: ${p.detail}`,
    hint: "The database holds a form the model has no field or SQL unit for; bring the object to a form the metadata can declare, or extend the model first.",
  },
  "engine.unmodeled-class": {
    message: (p) =>
      `${p.count} object(s) of class ${p.class} in the managed boundary have no fact in the schema engine, so the catalog model cannot see them`,
    hint: "The schema engine does not model this class, so neither the comparison nor a plan would ever mention these objects; remove them from the managed schemas or keep them outside the managed boundary.",
  },
  "engine.census-mismatch": {
    message: (p) =>
      `Class ${p.class} has ${p.census} object(s) in the managed boundary, but the schema engine extracted ${p.engine}`,
    hint: "The engine skipped or added objects of a class it models, so the catalog model would silently differ from the database; find the objects the engine policy or extraction treats differently.",
  },
  "engine.unmodeled-property": {
    message: (p) =>
      `${p.count} object(s) in the managed boundary have a non-default ${p.property}, which the schema engine does not read, so the catalog model cannot see it`,
    hint: "The catalog model does not express physical storage parameters (storage, compression, statistics target, column options, access method, CLUSTER); reset them to the default or keep the object outside the managed boundary.",
  },
  "engine.owner-not-member": {
    message: (p) =>
      `${p.count} object(s) in the managed boundary are owned by a role the connecting role is not a member of, so the schema engine cannot read the database: ${p.objects}`,
    hint: `Nothing was compared. ${OWNER_RECIPE}, and compare again.`,
  },
  "engine.out-of-scope": {
    message: (p) =>
      `${p.object} lies outside the boundary the schema engine compares, so a comparison would never see it: ${outOfScopeReason(p)?.(p) ?? p.reason}`,
    hint: "In a provider schema the application owns only policies and triggers on the provider's surface tables, with a trigger function in a schema of the application, from an extension or built in; move the object into a schema of the application, scope default privileges with IN SCHEMA, and leave provider extensions to the provider.",
  },
  "apply.state-format": {
    message: (p) =>
      `The apply state in schema simetra has format ${p.found}, which this platform version cannot read`,
    hint: "The state was written by another platform version; apply with the version that wrote it. The format is never guessed, so nothing is planned or applied over it.",
  },
  "apply.ledger-without-marker": {
    message: () =>
      "The apply ledger in schema simetra has records but the marker row is missing: the apply state is damaged, this is not a first apply",
    hint: "Restore the marker from a backup of the database before applying; a first apply would treat a database with history as new.",
  },
  "apply.cascade": {
    message: (p) =>
      `Plan step ${p.step} runs ${p.verb} with CASCADE, which extends it to dependent objects that the plan does not name`,
    hint: "The platform never runs DROP, TRUNCATE or REVOKE with CASCADE, and no permission allows it. Every affected object must be a step of its own; report the plan as an engine defect.",
  },
  "apply.non-transactional": {
    message: (p) =>
      `Plan step ${p.step} cannot run inside a transaction, and a plan is applied in one transaction`,
    hint: "Running such steps separately is not supported yet; change the metadata so that the plan does not need this step.",
  },
  "apply.commit-boundary": {
    message: (p) =>
      `Plan step ${p.step} uses the result of an earlier step that must be committed first (such as a new enum value), so the plan cannot run in one transaction`,
    hint: "Split the metadata change into two applies: first the change the step depends on, then the rest.",
  },
  "apply.permission-required": {
    message: (p) =>
      `Plan items ${p.items} need explicit permission: a step that drops data or relaxes a guarantee, drift (a change made to the database outside the platform), a right wider than the database gives now, a scope left without a holder of fullAccess, a promotion's access change, delete or update semantics, removal or repair of existing values, or values a moved group loses${
        p.access === undefined
          ? ""
          : `. The plan changes access: ${p.access}. Rule: a change that gives a role or PUBLIC a right it does not have on an existing object, any access change of a promoted table, and a rights change that leaves a scope without a holder of fullAccess are applied only with their access: item allowed`
      }`,
    hint: (p) =>
      `Review these items in the plan and allow each one: a step by its id, drift by the word drift, any other item by its token, as the plan prints it.${
        p.allowList !== undefined
          ? ` A name here has a comma, and the command line splits its allow value on commas: call the apply tool over MCP and add these items to its allow list: ${p.allowList}.`
          : p.allow === undefined
            ? ""
            : ` For the access change add --allow '${p.allow}' (the allow list of the apply tool over MCP).`
      }${
        p.access === undefined
          ? ""
          : " If the access must stay as it is, narrow the grant in the metadata or sql/, keep a fullAccess role assigned in each scope the plan names, and plan again."
      }`,
  },
  "apply.permission-unknown": {
    message: (p) =>
      `Allowed items ${p.items} are not in the plan or need no permission`,
    hint: "Allow only the ids of destructive and relaxation steps of this plan, drift only when the plan reports drift, and only the items the plan lists, each by its token as the plan prints it, and loss: items only when you apply and as the rehearsal report lists them; a stale item means the permission was given for another plan.",
  },
  "apply.first-apply": {
    message: () =>
      "The database has no apply state: this is the first apply, so there is no recorded state to check for drift",
  },
  "apply.drift": {
    message: (p) =>
      `The database differs from the state recorded at the last apply${p.sections === "" ? "" : `; catalog fingerprint sections: ${p.sections}`}${p.count === 0 ? "" : `; catalog model differences (${p.count}): ${p.paths}`}`,
    hint: "Someone changed the database outside the platform. The plan starts from the live database, so its steps show what happens to the drifted objects; review them and allow drift to apply, or bring the database back and plan again.",
  },
  "apply.drift-partial": {
    message: (p) => driftPartial(p).message(p),
    hint: (p) => driftPartial(p).hint,
  },
  "apply.drift-unverifiable": {
    message: (p) =>
      `The catalog fingerprint algorithm changed since the last apply (${p.fingerprintFrom} → ${p.fingerprintTo}) and ${p.count} SQL units recorded then do not read back as units of this platform version, so drift cannot be checked and the plan carries it as drift to accept`,
    hint: "Make sure nobody changed the database outside the platform since the last apply, review the plan steps, and allow drift to apply; the next apply records the state again.",
  },
  "apply.versions-changed": {
    message: (p) =>
      `Both the schema engine (${p.engineFrom} → ${p.engineTo}) and the catalog fingerprint (${p.fingerprintFrom} → ${p.fingerprintTo}) changed since the last apply, so drift cannot be checked and the plan carries it as drift to accept`,
    hint: "Make sure nobody changed the database outside the platform since the last apply, review the plan steps, and allow drift to apply.",
  },
  "apply.primary-language-changed": {
    message: (p) =>
      `The languages table ${p.table} on the target does not match the primary language "${p.language}" of the configuration: the primary language is assigned once, and the seed would not change it`,
    hint: "Restore primaryDataLanguage in project.meta.json to the code of the primary language in the database; a row with the primary code or the primary flag must be the seeded primary row.",
  },
  "apply.plan-versions": {
    message: (p) =>
      `The plan was built with ${p.field} ${p.plan}, but the current one is ${p.current}`,
    hint: "Plan again with the current platform: a plan applies only with the versions that built and proved it.",
  },
  "apply.plan-format": {
    message: (p) =>
      `The plan format ${p.found} is not supported (this platform reads plan format ${p.supported}), so rebuild the plan`,
    hint: "Nothing was written. Plan again with the current platform and review the new plan before applying it.",
  },
  "apply.plan-hash": {
    message: (p) =>
      `The plan file ${p.file} does not carry the confirmed plan hash ${p.planHash}: it is another plan, or it was edited after planning`,
    hint: "Nothing was written. Apply only the plan that was reviewed: plan again, review the plan and pass its planHash.",
  },
  "apply.plan-stale": {
    message: (p) =>
      `The plan leads to snapshot ${p.plan}, but the metadata now compiles to ${p.current}`,
    hint: "Nothing was written. The metadata changed after planning; plan again and review the new plan.",
  },
  "apply.busy": {
    message: () =>
      "Another apply is running on this database: the apply lock is taken",
    hint: "Nothing was written. Wait until the other apply finishes and plan again: it may have changed the database.",
  },
  "apply.api-role": {
    message: (p) =>
      `The apply runs as ${p.role}, a role the provider serves API requests with; the schema is never changed under such a role`,
    hint: "Nothing was written. Connect as the role that owns the application schema, not as an API role.",
  },
  "apply.role-mismatch": {
    message: (p) =>
      `The plan was built for role ${p.plan}, but the apply runs as ${p.current}: the locks, owners and write path of the plan hold for its role only`,
    hint: (p) =>
      `Nothing was written. Apply as ${p.plan}, or plan again as the role that will apply.`,
  },
  "apply.chain": {
    message: (p) =>
      `The plan starts from snapshot ${p.expected}, but the database is at ${p.found}`,
    hint: "Nothing was written. A plan applies only to the state it was built from; plan again against this database.",
  },
  "apply.server-unsupported": {
    message: (p) =>
      `Simetra requires PostgreSQL 17 or newer; this server is ${p.version}`,
    hint: "Nothing was written. Upgrade the database server to PostgreSQL 17 or newer, then plan again.",
  },
  "apply.target-changed": {
    message: (p) =>
      p.cause === "copy"
        ? `This database is not a copy of the plan's target; ${p.sections === "server" ? `the server facts differ: ${p.facts}` : "the ledger head differs"}`
        : `The database changed after the plan was built; ${IDENTITY_CHECK[String(p.sections)] ?? `catalog fingerprint sections: ${p.sections}`}${p.cause === "owners" ? `; ${COPY_OWNERS}` : ""}`,
    hint: (p) =>
      p.cause === "owners"
        ? COPY_OWNERS_HINT
        : p.cause === "copy"
          ? `${COPY_REMAKE_HINT}${p.sections === "ledger" ? ` ${COPY_LEDGER_HINT}` : ""}`
          : "Nothing was written. Plan again; permissions of the old plan no longer apply.",
  },
  "apply.verify-failed": {
    message: (p) =>
      `After the plan steps the database does not match the desired state; catalog fingerprint sections: ${p.sections}${p.paths === undefined ? "" : `; differing catalog paths: ${p.paths}`}. The transaction was rolled back`,
    hint: "Nothing was written. The proof of the plan did not hold on this database; plan again, and report the plan if the mismatch repeats.",
  },
  "apply.step-failed": {
    message: (p) =>
      `Plan step ${p.step} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    hint: "Nothing was written. Fix what the database reports, such as rows that break a new constraint, and apply again.",
  },
  "apply.lock-timeout": {
    message: (p) =>
      `The apply could not take its locks in ${p.attempts} attempts: other sessions hold the tables it changes, or the transaction kept ending in a deadlock`,
    hint: "Nothing was written. Apply again when the load is lower, or raise the lock timeout.",
  },
  "apply.lock-privilege": {
    message: (p) =>
      `The apply role may not lock ${p.tables} in ${p.mode} mode up front (${p.error}); the right was there when the plan was built`,
    hint: "Nothing was written. An explicit LOCK stronger than ROW EXCLUSIVE needs MAINTAIN, UPDATE, DELETE or TRUNCATE on the table, or membership in its owner role; restore the right, or plan again so the table becomes an implicit lock of its step.",
  },
  "apply.lock-footprint-exceeded": {
    message: (p) =>
      `A step locked ${p.table} in ${p.mode} mode, but the plan expected ${p.planned === "none" ? "no lock" : `at most ${p.planned}`} on it: the lock was taken in the middle of the steps, not up front`,
    hint: "The plan is still valid. The lock footprint model of the platform missed this lock; report the plan, because on the live database the wait for this lock comes outside the single up-front lock point.",
  },
  "apply.connection-lost": {
    message: (p) =>
      p.outcome === "applied"
        ? `The connection was lost at the end of the apply, but the apply ledger records it (apply id ${p.applyId}): it was committed`
        : p.outcome === "not-applied"
          ? `The connection was lost during the apply, and the apply ledger has no record of it (apply id ${p.applyId}): it was rolled back`
          : `The connection was lost during the apply, and the apply ledger could not be read to tell whether it was committed (apply id ${p.applyId})`,
    hint: (p) =>
      p.outcome === "unknown"
        ? "Before applying again, look for this apply id in the apply_id column of simetra.ledger: a row means the apply was committed."
        : p.outcome === "applied"
          ? "Nothing to repeat: the database is at the new state."
          : "Nothing was written; apply again.",
  },
  "apply.type-narrowing": {
    message: (p) =>
      p.lost !== undefined
        ? `Plan step ${p.step} would change the type of column ${p.column} of ${p.table} and lose ${p.lost} value(s): converting them to the new type and back does not give the same value. The transaction was rolled back`
        : `Plan step ${p.step} would change the type of column ${p.column} of ${p.table}, but a value does not convert to the new type (SQLSTATE ${p.sqlstate}). The transaction was rolled back`,
    hint: "Nothing was written. A permission for a destructive step allows it to fail on the data, not to truncate or round values silently. If the change is intended, record it as a fill step of the promotion (a repair such as left(<column>, <n>) or <column>::jsonb): the step writes the converted values before the type change. Otherwise fix the data or the target type; then plan again.",
  },
  "apply.type-guard-failed": {
    message: (p) =>
      `The check before plan step ${p.step} for column ${p.column} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    hint: "Nothing was written. The check compares each value with itself after converting it to the new type and back; a type without equality (such as json) cannot be compared, so change such a column through a data step.",
  },
  "apply.promotion-rows": {
    message: (p) =>
      `Rows of the moved group do not fit the desired state: ${p.items}. Rule: the group moves only when every row fits, and a lost value (loss) or a join without a row (missingJoin) needs a loss:<schema>.<table>.<column> item. The transaction was rolled back`,
    hint: "Nothing was written. Rehearse the plan: the result of the rehearsal names the rows. Correct them or the expression of the description, then plan and rehearse again. To accept a loss instead, allow its loss: item when you apply; only the items the rehearsal report lists are valid.",
  },
  "apply.promotion-check-failed": {
    message: (p) =>
      `The row check ${p.kind}${p.rule === undefined ? "" : ` ${p.rule}`} of ${p.table} (${p.columns}) failed with SQLSTATE ${p.sqlstate}, so the rows are not checked. Rule: the group moves only when every check ran; the text of the database is not shown because it may hold row values. The transaction was rolled back`,
    hint: (p) =>
      `Nothing was written. ${
        p.sqlstate === "57014"
          ? "The check ran out of time: set a longer statementTimeoutMs, then run the same command again."
          : p.sqlstate === "42501"
            ? "The applying role lacks a privilege the check needs: give it the right to read the tables of the group and of its joins and to call the functions of its rules, then run the same command again."
            : /^(40|53|55|57|58|XX)/.test(String(p.sqlstate))
              ? "The database failed, not a row: look up the code in the PostgreSQL documentation, fix the cause on the server, then run the same command again."
              : "Run the query that plan shows for this check to see the failing value, then correct the row or the expression of the description (an explicit cast to the type of the attribute avoids a comparison the type cannot do), plan and rehearse again."
      }`,
  },
  "apply.preservation-failed": {
    message: (p) =>
      p.lost !== undefined
        ? `The plan changed the rows of ${p.table} (${p.rows}; ${p.lost} old key(s) are gone, ${p.added} key(s) are new). The transaction was rolled back`
        : p.rows !== undefined
          ? `The plan changed the number of rows of ${p.table} (${p.rows}). The transaction was rolled back`
          : `The plan changed values of column ${p.column} of ${p.table}: the column no longer holds the same value in the same row. The transaction was rolled back`,
    hint: "Nothing was written. A promotion renames and retypes the tables of the object but keeps every row and every mapped value; a step that changes them is a defect of the plan, so report it to the platform maintainers.",
  },
  "apply.preservation-measure-failed": {
    message: (p) =>
      `The data measurement of ${p.table} ${p.side === "before" ? "before" : "after"} the plan's steps failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    hint: "Nothing was written. Without the measurement the apply cannot prove that rows and mapped values survive the steps; fix what the error names (a missing table, a privilege) and apply again, or report the plan if it repeats.",
  },
  "apply.function-check-failed": {
    message: (p) =>
      p.cut !== undefined
        ? `The function check cannot compare the function errors ${p.cut === "baseline" ? "before" : "after"} the plan's steps: there are at least ${p.count}, more than the ${p.limit} it compares. The transaction was rolled back`
        : `After the plan's steps ${p.count} function(s) have errors they did not have before: ${p.functions}. The transaction was rolled back`,
    hint: "Nothing was written. Fix the function body in the same plan, or split the change so the function is changed together with what it reads; with too many errors to compare, fix the existing function errors first.",
  },
  "apply.function-check-blind": {
    message: (p) =>
      `${p.count} function(s) cannot be checked after the steps (another procedural language, no EXECUTE for the applying role, or plpgsql_check skips them): ${p.functions}`,
    hint: "The check does not see these function bodies: review them by hand against the plan's changes. Do not grant EXECUTE on a function outside the folder for the sake of this check: plan would refuse it with plan.foreign-function-executable.",
  },
  "apply.deferred-constraint-failed": {
    message: (p) =>
      `A deferred trigger or constraint failed when the transaction checked it ${p.after === "data" ? "right after the data steps wrote their values" : p.after === "backfill" ? "right after a backfill step filled NULL values with the default" : "after the plan's steps"} (SQLSTATE ${p.sqlstate}): ${p.error}. The transaction was rolled back`,
    hint: (p) =>
      p.after === "data"
        ? "Nothing was written. The values the data steps wrote violate a DEFERRABLE constraint or a deferred trigger rejects them: fix the expression of the step or the data it reads."
        : "Nothing was written. A step leaves rows that violate a DEFERRABLE constraint or a deferred trigger rejects them: fix the step or the data it works on.",
  },
  "apply.default-privileges": {
    message: (p) =>
      `${DEFAULT_PRIVILEGES_STAGE[String(p.stage)] ?? `The global default privileges of the applying role failed at stage ${p.stage}`}. The transaction was rolled back`,
    hint: "Nothing was written. The apply sets the role's global default privileges to the built-in ones while its steps create objects and restores them before the commit, so nobody else may change them meanwhile. Let the session that runs ALTER DEFAULT PRIVILEGES for this role finish and apply again; the plan is still valid. If it repeats without such a session, report it with the rows of pg_default_acl for the role.",
  },
  "apply.function-reissue-failed": {
    message: (p) =>
      `Re-issuing function ${p.function} with its own text after the plan's steps failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    hint: "Nothing was written. Apply re-issues every plpgsql and sql function of the plan's schemas that the apply role can replace, so that pooled sessions recompile them; the others only get a warning. A failure here comes from the function itself, for example an attribute only a superuser may set. Fix what the database reports and apply again.",
  },
  "apply.function-reissue-skipped": {
    message: (p) =>
      `${p.count} function(s) of the plan's schemas were not re-issued after the steps, because the applying role cannot replace them (owner: it lacks the privileges of the function's owner; schema-create: it has no CREATE on the schema): ${p.functions}`,
    hint: "Pooled sessions may keep plans of these functions compiled before the steps until they reconnect: their owner re-issues them or restarts the sessions. In a normal deployment the applying role owns the schemas and this does not happen.",
  },
  "apply.not-null-violation": {
    message: (p) =>
      p.detail === "rows"
        ? `Before plan step ${p.step}, which adds column ${p.column} to ${p.table} as NOT NULL without a value, the table has ${p.rows} row(s) that the plan did not count. The transaction was rolled back`
        : p.detail === "expression"
          ? `Before plan step ${p.step}, which adds generated column ${p.column} to ${p.table} as NOT NULL, its expression gives NULL for ${p.rows} row(s) that the plan did not count. The transaction was rolled back`
          : `Before plan step ${p.step}, which makes column ${p.column} of ${p.table} NOT NULL, the column has ${p.rows} row(s) with NULL that the plan did not count. The transaction was rolled back`,
    hint: "Nothing was written. The rows or NULL values appeared after the plan, or an earlier step of the plan wrote them (a type change with USING). Plan again: the plan counts them and fills them with the default, or refuses.",
  },
  "apply.folder-violation": {
    message: (p) =>
      `Plan step ${p.step} sets a folder rule on ${p.table}, and ${p.rows} row(s) break it (first keys: ${p.keys}): ${
        p.detail === "folderValues"
          ? `a folder has a value in ${p.column}`
          : p.detail === "itemEmpty"
            ? `an item has no value in required ${p.column}`
            : p.detail === "itemParent"
              ? `the parent in ${p.column} is an item, not a folder`
              : "a line of a tabular section belongs to a folder"
      }. The transaction was rolled back`,
    hint: "Nothing was written. The rows appeared after the plan, or an earlier step of the plan wrote them (a type change with USING, a data step of a promotion: it must give NULL in a folder and a value in an item). Plan again: the plan counts these rows, fills what it may and names the steps for the rest. If the plan also changes the type of this column, plan and apply that change alone first.",
  },
  "apply.register-period-untruncated": {
    message: (p) =>
      `Before plan step ${p.step}, ${p.rows} record(s) of register table ${p.table} have a period that is not the start of a period of periodicity ${p.periodicity} in time zone ${p.timezone}, and the plan did not count them. The transaction was rolled back`,
    hint: (p) => `${registerLate(p)} ${registerPeriodFix(p)}`,
  },
  "apply.register-key-duplicates": {
    message: (p) =>
      `Before plan step ${p.step}, the new record key of register table ${p.table} repeats in ${p.rows} record(s), and the plan did not count them. The transaction was rolled back`,
    hint: (p) => `${registerLate(p)} ${registerKeyFix(p)} Then plan again.`,
  },
  "apply.backfill-rows-changed": {
    message: (p) =>
      `Backfill step ${p.step} filled ${p.rows} row(s) of column ${p.column} of ${p.table} with the default, but the plan showed ${p.planned}. The transaction was rolled back`,
    hint: "Nothing was written. The permission for this step covers the rows the plan showed, and a NULL replaced with the default cannot be told apart afterwards. Plan again and review the new count before allowing the step.",
  },
  "apply.backfill-triggers-changed": {
    message: (p) =>
      p.reason === "platform"
        ? `Before backfill step ${p.step} on ${p.table} these platform triggers are missing or disabled: ${p.triggers}. The fill would skip what they maintain. The transaction was rolled back`
        : `Before backfill step ${p.step} on ${p.table} these triggers are enabled, and the plan did not show them among the triggers disabled during the fill: ${p.triggers}. The transaction was rolled back`,
    hint: (p) =>
      p.reason === "platform"
        ? "Nothing was written. Enable the platform triggers of the table (or let a plan restore them) before the fill; then plan again."
        : "Nothing was written. The triggers of the table differ from those the plan showed; plan again and review the triggers the fill disables.",
  },
  "apply.constraint-invalid": {
    message: (p) =>
      `After the plan's steps these constraints or indexes are invalid, and the desired state has them valid: ${p.objects}. The transaction was rolled back`,
    hint: "Nothing was written. A NOT VALID constraint or an index left invalid is not what the desired state describes: validate it in the same plan or drop it.",
  },
  "apply.rehearsal-proof-failed": {
    message: (p) =>
      `After the plan's steps the engine still finds ${p.count} action(s) to the desired state, the first: ${p.first}${p.cause === "owners" ? `; ${COPY_OWNERS}` : ""}. The rehearsal was rolled back`,
    hint: (p) =>
      p.cause === "owners"
        ? COPY_OWNERS_HINT
        : "Nothing was written. The plan does not reach the desired state on this database; plan again, and report the plan if the difference repeats.",
  },
  "apply.rehearsal-required": {
    message: () =>
      "The plan moves tables into kinds (a promotion or a group), and such a plan is applied with COMMIT only with a valid rehearsal report, but this plan has none",
    hint: "Nothing was written. Rehearse the plan first on a copy of the target with data: for a table group `apply --rehearse` makes the copy itself, for a promotion run it against your copy. A successful rehearsal writes its report next to the plan; then apply again.",
  },
  "apply.rehearsal-stale": {
    message: (p) =>
      `The rehearsal report is stale: ${REHEARSAL_STALE[String(p.reason)] ?? String(p.reason)}`,
    hint: "Nothing was written. Rehearse this plan again on a copy of the target with data, then apply.",
  },
  "apply.rehearsal-copy-empty": {
    message: (p) =>
      `Table ${p.table} has rows on the target but none on the rehearsal copy, so the rehearsal proved nothing about its data. The transaction was rolled back`,
    hint: "Nothing was written. Rehearse on a copy that holds the target's data (for example, a restored recent backup), then apply.",
  },
  "apply.rehearsal-fewer-rows": {
    message: (p) =>
      `Table ${p.table} has ${p.target} rows on the target but ${p.copy} on the rehearsal copy: the rehearsal's durations understate this apply`,
    hint: "A copy closer to the target's size gives a more faithful rehearsal. Without an explicit statementTimeoutMs, the statement timeout taken from the report is scaled by the table ratio.",
  },
  "apply.rehearsal-timeout-unbounded": {
    message: (p) =>
      `The statement timeout computed from the rehearsal report (${p.computed} ms) exceeds what Postgres accepts, so it was capped at ${p.limit} ms: no statement of this apply is effectively limited in time`,
    hint: "Set the statement timeout explicitly with statementTimeoutMs, or rehearse on a copy closer to the target's size.",
  },
  "apply.copy-docker-unavailable": {
    message: () =>
      "The rehearsal makes a copy of the target in a temporary Docker container, but the docker command is missing or its daemon does not answer",
    hint: `Nothing was written. Install or start Docker (\`docker version\` must name a server), then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-docker-remote": {
    message: (p) =>
      `Docker is connected to a ${p.scheme} endpoint, not to a socket of this machine: the copy of the target holds people's data and may lie only on the machine that runs the rehearsal`,
    hint: `Nothing was written and nothing was sent to that endpoint. Unset DOCKER_HOST or select the local engine with \`docker context use\`, then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-image-unavailable": {
    message: (p) =>
      `The image of the temporary Postgres server, ${p.image}, is not on this machine and could not be pulled`,
    hint: (p) =>
      `Nothing was written. Run \`docker pull ${p.image}\` to see the reason (network, registry access or disk space), fix it, then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-server-failed": {
    message: (p) =>
      `The temporary Postgres server for the copy of the target did not start: ${p.exitCode === undefined ? `it accepted no connection in ${p.seconds} s` : `its container ended with exit code ${p.exitCode}`}`,
    hint: `Nothing was written, and the container is removed. The usual cause is a lack of disk space or memory for Docker: check them with \`docker system df\` and \`docker info\`, free some, then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-address-invalid": {
    message: (p) =>
      `The address of the target cannot be read${p.reason === undefined ? "" : ` (${p.reason})`}. It must be a connection URL that the other commands accept, without line breaks in any part; its text is withheld, because it can hold the password`,
    hint: `Nothing was written. Percent-encode special characters of the user and the password (\`/\` is \`%2F\`, \`@\` is \`%40\`), check that the certificate files it names exist, then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-target-unreachable": {
    message: (p) =>
      `The snapshot for the copy could not connect to the target${p.seconds === undefined ? "" : `: it was silent for ${p.seconds} s`}${p.reason === undefined ? "" : ` (${p.reason})`}. A copy starts only after one plain connection works`,
    hint: `Nothing was written, and no copy was started. Check that the host, the port, the user, the password and the TLS settings of the address let in an ordinary client from this machine, then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-address-parameter": {
    message: (p) =>
      `The address of the target has ${p.parameter === undefined ? "an unknown parameter" : `the parameter ${p.parameter}`}, which the snapshot for the copy cannot pass on: it takes only parameters whose effect on pg_dump is known`,
    hint: (p) =>
      `Nothing was written and no connection was opened. ${p.parameter === undefined ? "Percent-encode special characters of the password (`?` is `%3F`, `&` is `%26`), or remove the parameter for the rehearsal" : `Remove ${p.parameter} from the address for the rehearsal`}${OWN_COPY_HINT}`,
  },
  "apply.copy-pooler": {
    message: () =>
      "The address of the target leads to a transaction-mode pooler: statements of one connection ran in different server processes. The snapshot for the copy needs a direct or session-mode connection, because the session settings of pg_dump would stay on a server connection that the working application takes next",
    hint: `Nothing was written and pg_dump did not run. Use the direct address of the database, or the session-mode port of the pooler, then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-target-unsupported": {
    message: (p) =>
      `The temporary Postgres server cannot stand in for the target: ${p.extension === undefined ? `it differs in ${p.facts}` : `its image has no extension ${p.extension} of version ${p.version}`}. A copy must have the same server facts and extensions, or the rehearsal proves nothing about the target`,
    hint: "Nothing was written, and the temporary server is removed. Make a copy yourself on a server like the target and give its address with `--copy-url-env <VAR>` (`copyUrlEnv` in MCP).",
  },
  "apply.copy-foreign-options": {
    message: (p) =>
      `The copy cannot create the foreign object ${p.object} without its options${p.sqlstate === undefined ? "" : ` (SQLSTATE ${p.sqlstate})`}. The snapshot never copies values of OPTIONS, because keys of external systems live there, and this foreign-data wrapper requires them`,
    hint: "Nothing was written to the target, and the copy is removed. Make a copy yourself and give its address with `--copy-url-env <VAR>` (`copyUrlEnv` in MCP).",
  },
  "apply.copy-key-omitted": {
    message: (p) =>
      `The copy has no foreign key ${p.key} of the partitioned table ${p.table}: it leads to rows that the snapshot does not copy, and Postgres cannot add such a key unverified`,
    hint: "The rehearsal goes on without this key. To rehearse with it, make a copy yourself and give its address with `--copy-url-env <VAR>` (`copyUrlEnv` in MCP).",
  },
  "apply.copy-view-not-refreshed": {
    message: (p) =>
      `The materialized view ${p.view} is empty on the copy: its query failed there (SQLSTATE ${p.sqlstate}). A query may read only what the snapshot copies, and people are only keys there`,
    hint: "A step of the plan that reads this view fails on the copy. To rehearse it, make a copy yourself and give its address with `--copy-url-env <VAR>` (`copyUrlEnv` in MCP).",
  },
  "apply.copy-snapshot-failed": {
    message: (p) =>
      `The copy of the target failed at the step "${p.step}"${p.seconds === undefined ? "" : `: the target sent no data for ${p.seconds} s`}${p.sqlstate === undefined ? "" : `, SQLSTATE ${p.sqlstate}`}${p.object === undefined ? "" : `, object ${p.object}`}. The text of the tool is withheld, because it can hold values of rows`,
    hint: `Nothing was written to the target, and the copy is removed. Check that the role of the plan may read the named object and every table of the database, and that no object of the application depends on a table of the identity provider other than its user table, then rehearse again${OWN_COPY_HINT}`,
  },
  "apply.copy-is-target": {
    message: () =>
      "The address of the copy leads to the target itself: a lock held on the target is taken there too. A table group is rehearsed only on a copy, because the rehearsal takes the locks of the plan and would stop the working application",
    hint: "Nothing was written. Name a variable with the address of another database in `--copy-url-env <VAR>` (`copyUrlEnv` in MCP), or leave it out: the rehearsal then makes a temporary copy itself.",
  },
  "apply.copy-server-differs": {
    message: (p) =>
      `The copy is on another kind of server: ${p.fact} is ${p.copy}, and on the target it is ${p.target}. A copy must have the server facts of the target, or the same rows sort and compare differently`,
    hint: copyFix(
      (p) =>
        `No command changes this in the database: restore the copy on a server with ${p.fact} ${p.target} (the same Postgres version and system image as the target).`
    ),
  },
  "apply.copy-database-differs": {
    message: (p) =>
      `The database of the copy was created with other properties: ${p.facts} is ${p.copy}, and on the target it is ${p.target}. A copy must have the server facts of the target, or the same rows sort and compare differently`,
    hint: copyFix(
      (p) =>
        `Postgres sets them only when it creates a database: run \`CREATE DATABASE <copy> TEMPLATE template0 ${p.options};\` and restore the target into it.${p.collationVersion === undefined ? "" : ` The command cannot set the version of the collation: if it is not ${p.collationVersion} in the new database, take a server with the same system image as the target.`}`
    ),
  },
  "apply.copy-extension-missing": {
    message: (p) =>
      `The copy has no extension ${p.extension}, which the target has. A copy must have every extension of the target, or the plan and the checks of function bodies run without it`,
    hint: copyFix((p) => {
      const schema = quoteIdent(String(p.schema))
      // Схему `pg_catalog` Postgres не створює навіть з IF NOT EXISTS
      const create =
        p.schema === "pg_catalog"
          ? ""
          : `CREATE SCHEMA IF NOT EXISTS ${schema}; `
      return `Run on the copy as a superuser: \`${create}CREATE EXTENSION ${quoteIdent(String(p.extension))} SCHEMA ${schema} VERSION '${p.version}';\`. If the server does not offer the extension (pg_available_extensions), install its package first.`
    }),
  },
  "apply.copy-extension-differs": {
    message: (p) =>
      `The extension ${p.extension} is ${p.copyVersion} in the schema ${p.copySchema} on the copy, and ${p.version} in the schema ${p.schema} on the target. Its functions must be the same ones under the same names, or the rehearsal runs other code than the apply`,
    hint: copyFix((p) =>
      p.commands === undefined
        ? `pg_dump does not write the version of an extension, so the copy got the default one of its server, and that server does not offer ${p.version}. Make the copy on a server with the same set of extensions as the target.`
        : `pg_dump does not write the version of an extension, so the copy got the default one of its server. Run on the copy as a superuser: \`${p.commands}\`. DROP EXTENSION also removes the rows in the extension's own tables. If the extension keeps data, or DROP EXTENSION refuses because of objects that use it, make the copy again and create the extension at this version and in this schema before the restore.`
    ),
  },
  "apply.copy-schema-usage": {
    message: (p) =>
      `The role of the plan, ${p.role}, may not use the schema ${p.schema} on the copy, and on the target it may. The plan calls functions of the extensions in that schema, so the copy must give the same right`,
    hint: copyFix(
      (p) =>
        `Run on the copy as the owner of the schema or a superuser: \`GRANT USAGE ON SCHEMA ${quoteIdent(String(p.schema))} TO ${quoteIdent(String(p.role))};\`.`
    ),
  },
  "apply.copy-role": {
    message: (p) =>
      `The address of the copy leads in as ${p.current}, but the plan was built for role ${p.plan}: its locks, owners and write path hold for that role only`,
    hint: copyFix(
      (p) =>
        `Use an address of the copy that logs in as ${p.plan}, or let the login act as it: \`ALTER ROLE ${quoteIdent(String(p.current))} IN DATABASE <copy> SET role TO ${quoteIdent(String(p.plan))};\`. If the server of the copy has no such role, restore the roles of the target first (\`pg_dumpall --roles-only\`).`
    ),
  },
  "apply.copy-role-attributes": {
    message: (p) =>
      `The role of the plan, ${p.role}, is ${p.copy} on the copy and ${p.target} on the target. With other powers the rehearsal can pass where the apply is refused a right, or the other way round`,
    hint: copyFix(
      (p) =>
        `Run on the copy's server as another superuser: \`ALTER ROLE ${quoteIdent(String(p.role))} ${p.target};\`. Postgres refuses to take SUPERUSER from the role that created the server: then make the copy on a server created with a superuser of another name.`
    ),
  },
  "apply.copy-stale": {
    message: (p) =>
      `The copy is not the target of this plan: ${p.part === "ledger" ? "the head of its apply ledger differs" : `its catalog differs in ${p.sections}`}. A rehearsal proves a plan only on the state the plan was built from`,
    hint: copyFix(
      (p) =>
        `Make the copy from the target again, after the plan was built: restore the roles first (\`pg_dumpall --roles-only\`), then one \`pg_dump\` of the whole database with its rights.${p.part === "ledger" ? ` ${COPY_LEDGER_HINT}` : ""}`
    ),
  },
  "apply.copy-owners": {
    message: (p) =>
      `The objects of the copy have other owners than on the target, so their rights differ too. On the copy they must belong to the same roles, and the plan acts as ${p.role}`,
    hint: copyFix(
      (p) =>
        `Restore the copy as ${p.role} with \`pg_restore --no-owner\`, or give the objects back with \`ALTER … OWNER TO\`.`
    ),
  },
  "apply.copy-lock-limits": {
    message: (p) =>
      `The lock table of the copy's server holds ${p.copy} locks, and the one of the target ${p.target}. The plan locks every table it changes at once, so a smaller server can run out of locks where the target does not`,
    hint: copyFix(
      (p) =>
        `Run on the copy's server as a superuser: \`ALTER SYSTEM SET max_locks_per_transaction = ${p.value};\`, and restart it.`
    ),
  },
  "apply.temp-name-taken": {
    message: (p) =>
      `The name ${p.name} the apply needs inside its transaction is already taken. Nothing was written`,
    hint: "Remove or rename the object with this name, then apply again.",
  },
  "apply.plpgsql-check-unavailable": {
    message: (p) =>
      `The plan checks function bodies with plpgsql_check, but the apply could not take the extension in its transaction (SQLSTATE ${p.sqlstate}: ${p.error}). The transaction was rolled back`,
    hint: "Nothing was written. Give the applying role back what the plan found (the right to install plpgsql_check, or USAGE on the schema of the installed extension), or plan again.",
  },
  "apply.extension-unavailable": {
    message: (p) =>
      `The plan checks function bodies with ${p.extension}, but the server has no such extension: it is neither installed in the database nor listed in pg_available_extensions. Nothing was written`,
    hint: (p) =>
      `Install the package of the extension ${p.extension} on the database server (for a Debian-based Postgres image from the PGDG repository it is postgresql-<major>-${String(p.extension).replaceAll("_", "-")}), then apply again. A rehearsal copy on another server needs the package there too. When the plan found the extension installed, put it back into the database as well (\`simetra roles\`), or plan again.`,
  },
  "apply.replication-role": {
    message: (p) =>
      `The apply transaction runs with session_replication_role = ${p.value}, and the plan's data steps need origin: otherwise foreign key triggers do not fire and the written values bypass the reference checks. Nothing was written`,
    hint: "Remove the session_replication_role setting of the database or the role (ALTER DATABASE … RESET / ALTER ROLE … RESET), then apply again.",
  },
  "apply.data-step-failed": {
    message: (p) =>
      p.phase === "measure-before"
        ? `The expression of data step ${p.step} for column ${p.column} of ${p.table} fails on the existing rows (SQLSTATE ${p.sqlstate}). The transaction was rolled back`
        : p.phase === "cast-guard"
          ? `The check of data step ${p.step} that the value converts to the type of column ${p.column} of ${p.table} failed (SQLSTATE ${p.sqlstate}). The transaction was rolled back`
          : p.statement === "trigger-disable"
            ? `Disabling the user triggers of ${p.table} before writing the values of data steps ${p.steps} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`
            : p.statement === "trigger-enable"
              ? `Enabling the user triggers of ${p.table} again after writing the values of data steps ${p.steps} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`
              : `${p.phase === "compute" ? "Computing" : "Writing"} the values of data steps ${p.steps} of ${p.table} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    // Збій `ALTER TABLE` на тригері — не проблема даних чи виразу (спека промоції §7.2);
    // запис іде під закріпленим `search_path`, тож функція обмеження,
    // індексу чи згенерованої колонки без схеми в іменах падає саме тут
    hint: (p) =>
      p.statement === "trigger-disable" || p.statement === "trigger-enable"
        ? "Nothing was written. Switching the user triggers of the table is an ALTER TABLE, not a data problem: make sure the applying role owns the table and that nothing else in the transaction left pending trigger events on it, then apply again; if it repeats, report it to the platform maintainers."
        : p.statement === "update"
          ? "Nothing was written. Fix the data the step reads, or its expression in the promotion record, then plan again. Check constraints, index expressions and generated columns of the table are evaluated under the pinned search_path (pg_catalog, pg_temp), so a function they call must qualify the names it uses."
          : "Nothing was written. Fix the data the step reads, or its expression in the promotion record, then plan again.",
  },
  "apply.data-step-narrowing": {
    message: (p) =>
      `Data step ${p.step} would change ${p.lost} value(s) of its expression when it writes them as column ${p.column} of ${p.table}: the conversion to the column type truncates or rounds them. The transaction was rolled back`,
    hint: "Nothing was written. Write the conversion explicitly in the expression (for example left(code, 20), round(x, 2) or payload::jsonb), then plan again.",
  },
  "apply.data-write-mismatch": {
    message: (p) =>
      `The data steps of ${p.table} computed values for ${p.computed} row(s) but wrote ${p.written}. The transaction was rolled back`,
    hint: "Nothing was written. Every computed row is written once by its key; a different count is a defect of the plan, so report it to the platform maintainers.",
  },
  "plan.temp-name-taken": {
    message: (p) =>
      `The promotion renames through temporary names simetra_tmp_<n> and simetra_retired_<n>, and these objects already carry such a name: ${p.names}. No plan was written`,
    hint: "Rename these objects on the target so that no name matches simetra_tmp_<n> or simetra_retired_<n>, then plan again.",
  },
  "plan.data-step-volatile": {
    message: (p) =>
      `Data step ${p.step} of the promotion calls ${p.function}, which on the target is not IMMUTABLE in every overload, returns a set or does not exist, so the computed values would not be deterministic`,
    hint: "No plan was written. Rewrite the fill expression with functions that are IMMUTABLE on the target, or make the model function IMMUTABLE there first; only the transaction time functions are allowed outside a repair.",
  },
  "plan.data-step-function-changed": {
    message: (p) =>
      p.write === "backfill"
        ? `The default that backfill step ${p.step} writes calls the model function ${p.function}, and plan step ${p.by} ${p.detail === "unproven" ? "uses it in a statement whose object the plan cannot determine" : "creates, changes or drops it"}, so the backfill could compute with another body`
        : p.detail === "unproven"
          ? `Data step ${p.step} of the promotion calls the model function ${p.function}, and plan step ${p.by} uses it in a statement whose object the plan cannot determine, so it cannot prove the function stays unchanged before the data steps compute with it`
          : `Data step ${p.step} of the promotion calls the model function ${p.function}, which this plan creates, changes or drops${p.by === undefined ? "" : ` (step ${p.by})`}, while the data steps run before the engine steps and would compute with the old body`,
    hint: (p) =>
      p.write === "backfill"
        ? "No plan was written. Apply the change of the function first, then plan the change of the column."
        : "No plan was written. Apply the change of the function first, then plan the promotion.",
  },
  "plan.temp-privilege": {
    message: (p) =>
      `The promotion's data steps compute values in temporary tables, and role ${p.role} has no TEMP privilege on the target database`,
    hint: "No plan was written. Grant TEMP on the database to the applying role, then plan again.",
  },
  "plan.replication-role": {
    message: (p) =>
      p.write === "backfill"
        ? `The target session runs with session_replication_role = ${p.value}, and the backfill steps need origin: otherwise the platform triggers do not fire and the filled rows miss their version and carrier copies`
        : `The target session runs with session_replication_role = ${p.value}, and the promotion's data steps need origin: otherwise foreign key triggers do not fire and the written values bypass the reference checks`,
    hint: "No plan was written. Remove the session_replication_role setting of the database or the role (ALTER DATABASE … RESET / ALTER ROLE … RESET), then plan again.",
  },
  "plan.preservation-type": {
    message: (p) =>
      `The preservation measure casts ${p.column} to its new type ${p.type} before any step, and ${p.detail === "missing" ? "that type does not exist on the target before the plan" : p.detail === "unparsed" ? "the plan cannot name that type as a schema and a type to check it on the target" : p.detail === "changed" ? `step ${p.by} of the plan creates, changes or drops that type` : `step ${p.by} of the plan uses that type in a statement whose object the plan cannot determine, so the plan cannot prove it unchanged`}`,
    hint: "No plan was written. Create or change the type in a separate, earlier apply, then plan the promotion.",
  },
  "plan.unparsable-step": {
    message: (p) =>
      `The schema engine produced plan step ${p.step} that the SQL parser cannot read: ${p.message}`,
    hint: "No plan was written. Without a parse tree the step cannot be classified or checked for CASCADE; report the step to the platform maintainers.",
  },
  "plan.clone-mismatch": {
    message: (p) =>
      `The copy of the database for the proof does not match the database (${p.how}): ${p.detail}`,
    hint: "No plan was written. The schema engine cannot reproduce part of the current database, so the plan cannot be proved; bring the named objects to a form the engine models, or fix the drift by hand and plan again. An expression with a cast over an array of only columns or calls, `(ARRAY[a, f(b)])::text[]`, is such a form: write the cast on each element, `ARRAY[a::text, f(b)::text]`, in the database and in the metadata; for a double cast that only adds a length, `ARRAY['a']::varchar[]::varchar(1)[]`, keep the last cast alone.",
  },
  "plan.proof-not-empty": {
    message: (p) =>
      `After the proof run the copy still differs from the desired state: ${p.count} engine action(s) remain, the first is \`${p.first}\``,
    hint: "No plan was written. The plan does not bring the database to the desired state; if the database drifted, fix the drift by hand and plan again, otherwise report the plan.",
  },
  "plan.fingerprint-disagrees": {
    message: (p) =>
      `After the proof run the catalog fingerprint of the copy differs from the desired state; sections: ${p.sections}`,
    hint: "No plan was written. The plan steps do not reach what the fingerprint sees; if the database drifted in these sections, fix the drift by hand and plan again, otherwise report the plan.",
  },
  "plan.schema-only-proof": {
    message: () =>
      "The proof ran on a copy without data: it shows the schema converges, not that existing rows satisfy new constraints. Rehearse with `apply --rehearse` or rely on the atomic rollback of apply.",
  },
  "plan.owner-mismatch": {
    message: (p) =>
      `${p.count} object(s) are owned by a role other than the one that applies, so the plan cannot manage them: ${p.objects}`,
    hint: `No plan was written. Managed objects belong to the role that applies: another owner can bypass row level security, and an object the plan drops or alters needs an owner whose privileges the applying role has (membership WITH INHERIT TRUE). ${OWNER_RECIPE}, and plan again.`,
  },
  "plan.database-locale": {
    message: (p) =>
      `The database ${p.database} has the collation ${p.actual}, but the project sorts by ${p.expected}: rows would sort differently in the database and in the client`,
    hint: (p) =>
      `Nothing was planned. The collation of a database cannot be altered. ${
        p.databaseLanguage === undefined
          ? "Move the data"
          : `Set sortLanguage in project.meta.json to "${p.databaseLanguage}", or move the data`
      }: as a superuser dump the database (\`pg_dump\`) and drop it, drop the template too (\`ALTER DATABASE simetra_template IS_TEMPLATE false\`, then \`DROP DATABASE simetra_template WITH (FORCE)\`), run \`simetra roles\` (it creates both with the language of the project) and restore the dump.`,
  },
  "plan.platform-role-missing": {
    message: (p) =>
      `The platform role ${p.role} that the generated SQL grants to does not exist on the ${p.server} server`,
    hint: "Nothing was planned or created. Platform roles live in the cluster, not in the database, so plan and apply do not create them: run `simetra roles` once as a superuser, and run the command again.",
  },
  "plan.role-missing": {
    message: (p) =>
      `The role(s) ${p.roles} that the desired SQL names do not exist on the ${p.server} server`,
    // Походження ролі читається з даних T0 (`providerRoles` — ролі запиту API
    // провайдера проєкту), а не з імені: їх створює `roles`, решту — оператор
    hint: (p) =>
      [
        "Nothing was planned or created. Roles live in the cluster, not in the database, so plan and apply do not create them.",
        p.providerRoles === ""
          ? undefined
          : `Run \`simetra roles\` once as a superuser to create ${p.providerRoles}, and run the command again.`,
        p.operatorRoles === ""
          ? undefined
          : `The operator creates the login and CONNECT for ${p.operatorRoles}; see docs/external-writer.md of the app.`,
      ]
        .filter((part) => part !== undefined)
        .join(" "),
  },
  "plan.policy-function-reachable": {
    message: (p) =>
      `The role ${p.role} on the target can call the policy function(s) ${p.functions} directly, past row level security: through membership it reaches EXECUTE (${p.executeRoles}) and USAGE on every schema (${p.usageRoles})`,
    hint: (p) =>
      `Nothing was planned or created. No role but a superuser, the owner and roles with the rights of the owner may reach both a role with EXECUTE on a policy function and pg_read_all_data or pg_write_all_data; every membership counts, also one without INHERIT, because one session can switch between its roles. As a superuser, or as a role with ADMIN on the revoked role for the grants it made itself, run ${p.revoke} If Postgres answers "dependent privileges exist", the role losing the membership has granted it on: revoke those grants first, or add CASCADE, which also takes the right from everyone it granted it to.${p.groups === undefined ? "" : ` The REVOKE takes the right from every member of ${p.groups}; the other way out is to take ${p.role} out of ${p.groups}, also when it is a member only through another role; if ${p.role} also has the right by a direct grant, revoke that grant too.`} Then run the command again. Grant the role SELECT on the tables it needs instead.`,
  },
  "plan.platform-role-shape": {
    message: (p) =>
      `The platform role ${p.role} on the ${p.server} server has an unsafe shape (${p.violation}): a grant role must be NOLOGIN NOINHERIT with no other attribute and belong to no role; a login role must have LOGIN and no other attribute and belong only to its parents, each with INHERIT FALSE, SET TRUE and no ADMIN; members of either may only administer it, and no API request role may be a member of either`,
    hint: "Nothing was planned or created. `simetra roles` does not change an existing role: fix it by hand with `ALTER ROLE <role> NO<attribute>` for an attribute, `REVOKE <role> FROM <member>` (or revoke the role it belongs to) for a membership, or `GRANT <parent> TO <login role> WITH INHERIT FALSE, SET TRUE` for a missing or wrong membership of a login role, and run the command again.",
  },
  "plan.owner-not-bypassrls": {
    message: () =>
      "The connected role has neither BYPASSRLS nor superuser: it would see only the rows row-level security allows, so the plan, the apply and the rehearsal cannot be trusted",
    hint: "Nothing was planned or written. As a superuser run ALTER ROLE <role> BYPASSRLS, or connect as a role that has it.",
  },
  "plan.owner-provider-login": {
    message: (p) =>
      `The connected role ${p.role} is a shared login of the database provider's services: the application's objects would be owned by the role those services run under`,
    hint: "Nothing was planned or written. Connect as your own migrator login: a role of the application with BYPASSRLS that no provider service uses.",
  },
  "plan.foreign-function-executable": {
    message: (p) =>
      `SQL of the folder can reach ${p.count} object(s) of the database that are not in the folder:\n${p.objects}`,
    hint: (p) =>
      [
        "No role that runs SQL of the folder, except an external one, may execute a function outside it, and no range, operator or cast may call one unchecked. Another program may depend on these objects, so the platform changed nothing: pick a way out for each and run the command again. A function that the compiler accepts (LANGUAGE sql or plpgsql, only allowed statements in the body) can be moved into the folder. A function nobody needs is removed by its owner, the owner of its schema or a superuser. Run a command on a function as its owner, or as a superuser where it has SET ROLE or the owner is another role.",
        ...foreignExecuteExits(p),
      ].join("\n"),
  },
  "plan.identity-table-missing": {
    message: (p) =>
      p.reason === "privilege"
        ? `The connected role cannot place the provision triggers on the identity table ${p.table}: it needs USAGE on its schema and TRIGGER on the table`
        : `The identity table ${p.table} does not exist, so the provision triggers of the model have no table to be placed on`,
    hint: (p) => hintOf(IDENTITY_TABLE_HINTS, p, "table"),
  },
  "plan.identity-trigger-locked": {
    message: (p) =>
      p.reason === "disabled"
        ? `The plan changes the enabled state of the provision trigger ${p.trigger} on the identity table ${p.table} (it is not in its normal enabled state); only the owner of the table, ${p.login}, can do that`
        : `The plan removes the provision trigger ${p.trigger} from the identity table ${p.table}, which only the owner of the table, ${p.login}, can do`,
    hint: (p) =>
      p.reason === "disabled"
        ? `Nothing was planned or written. Set the trigger on ${p.table} back to its enabled state as ${p.login}, and plan again. If the trigger was changed outside Simetra, treat it as a sign of tampering and check it with the owner of the table.`
        : `Nothing was planned or written. Run this removal as ${p.login}. If the live trigger was changed outside Simetra, treat it as a sign of tampering and check it with the owner of the table.`,
  },
  "plan.storage-added": {
    message: (p) =>
      `The plan adds the file storage property to the live table ${p.table}: its existing rows would have no file size and no byte record`,
    hint: (p) =>
      `Nothing was planned or written. Put the files in a new object that has storage from the start, and move the rows there; a catalog with a live table cannot gain storage in place (table ${p.table}).`,
  },
  "plan.storage-removed": {
    message: (p) =>
      `The plan removes the file storage property from the live table ${p.table}: the bytes of its rows would stay in the bucket with no row to own them`,
    hint: (p) =>
      `Nothing was planned or written. Delete the rows of ${p.table} through commands first so the runtime removes their bytes, then drop the whole object; storage cannot be removed from a live table in place.`,
  },
  "plan.type-guard-unsupported": {
    message: (p) =>
      p.reason === "equality"
        ? `Plan step ${p.step} changes the type of a column whose old type has no equality operator, so the platform cannot compare the values before and after the change`
        : `Plan step ${p.step} changes a column type in a way the platform cannot check for lost values (${p.reason})`,
    hint: (p) =>
      p.reason === "equality"
        ? "No plan was written. A type such as json has no equality, so the check cannot tell whether values survive; move the column to a comparable type (for example jsonb or text) through a data step first, then change the type."
        : "No plan was written. The check needs a plain `<column>::<new type>` conversion, an old type the plan can see and a cast both ways between the types; make the change through a data step instead.",
  },
  "plan.type-change-dependent": {
    message: (p) =>
      `The plan changes the type of a column that these objects depend on, and the schema engine does not rebuild them: ${p.objects}`,
    hint: "No plan was written. A trigger WHEN condition or UPDATE OF list and a BEGIN ATOMIC function block a column type change; drop them in one metadata change and create them again after the type change in the next.",
  },
  "plan.promotion-record-missing": {
    message: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) was a CustomTable when the target was last applied: the plan is a promotion, and its record plans/${p.objectId}.promotion.json is missing`,
    hint: "No plan was written. The record carries what the database cannot derive (which adopted column becomes which attribute, the conversion classes); restore the file written by promote from version control, or check out the commit of the promotion.",
  },
  "plan.promotion-record-invalid": {
    message: (p) => `The promotion record ${p.file} is not valid: ${p.detail}`,
    hint: "No plan was written. A record is never repaired by guessing; restore the file written by promote. A record of an older format: when that promotion is already applied on every target, delete the file, because the database keeps the applied promotions; otherwise promote again on the state before the promotion.",
  },
  "plan.promotion-base": {
    message: (p) =>
      `The promotion record ${p.file} was written for model ${p.base}, but the target was last applied with model ${p.marker}`,
    hint: "No plan was written. A promotion is applied exactly on the state it was made from: apply the commit before the promotion first, then plan the promotion.",
  },
  "plan.promotion-drift": {
    message: (p) =>
      p.cause === "unverified"
        ? `${driftSubject(p)} equal to the state recorded at the last apply, and this platform version cannot compare the two catalog fingerprints`
        : `${driftSubject(p)} equal to the state recorded at the last apply, and the target differs${p.objects === "" ? "" : `: ${p.objects}${Number(p.omitted) > 0 ? ` and ${p.omitted} more (grants are listed first)` : ""}`}${p.sections === "" ? "" : `; catalog fingerprint sections: ${p.sections}`}${p.roles === "" ? "" : `; the differing grants name ${p.roles}`}${p.elsewhere === "yes" ? "; none of these objects belongs to the promoted tables: the whole database must match, not only them" : ""}`,
    hint: (p) =>
      p.cause === "unverified"
        ? "No plan was written. Apply the commit before the promotion with this platform version first, then plan the promotion."
        : p.file === undefined
          ? "No plan was written, and no permission opens a difference of a table the group moves. Plan and apply the metadata from before the move first: that apply puts these tables back and REVOKES every grant the files do not declare. To keep a change, declare it in the metadata and apply that. Then plan the move."
          : "No plan was written. The promotion judges who writes a table from the files, so the database must equal them; no permission opens it. Apply the commit before the promotion first. That apply REVOKES every grant the files do not declare, so move its writer to commands before it. To keep a grant, declare it in sql/ and apply that; a write grant on a promoted table then stops promote with the role, the file and the line.",
  },
  "plan.promotion-record-mismatch": {
    message: (p) =>
      p.detail === "dataSteps"
        ? `The promotion record ${p.file} has data step ${p.step} that does not match the record and the desired state: ${p.reason}`
        : `The promotion record ${p.file} does not match what the models before and after the promotion show: ${p.detail}`,
    hint: "No plan was written. Either the record was edited, or a later commit changed the promoted object; apply the promotion on its own commit, then plan the later changes.",
  },
  "plan.promotion-record-stale": {
    message: (p) =>
      `The promotion record ${p.file} does not fit the state of object ${p.objectId} in the target and in the metadata`,
    hint: "No plan was written. The promotion it describes was reverted or never reached this state; remove the record if the promotion is abandoned, or restore the metadata of the promotion.",
  },
  "plan.promotion-needs-marker": {
    message: (p) =>
      `The target has no apply state, but table ${p.table} that the promotion record ${p.file} adopts already exists`,
    hint: "No plan was written. Without the state before the promotion the plan cannot prove the live table is the adopted one; apply the state before the promotion first, then plan the promotion.",
  },
  "plan.promotion-multiple": {
    message: (p) =>
      `One plan cannot carry more than one promotion: ${p.objects}`,
    hint: "No plan was written. Apply the promotions one at a time, each on its own commit.",
  },
  "plan.promotion-unsupported": {
    message: (p) =>
      p.write === "backfill"
        ? p.reason === "dataStepTable"
          ? p.detail === "rule"
            ? `Table ${p.table} of backfill step ${p.step} has an UPDATE rewrite rule, which would run other statements beside or instead of the backfill, so the count of filled rows would prove nothing`
            : `Table ${p.table} of backfill step ${p.step} has inheritance children or is partitioned, so the backfill would run triggers the plan does not show`
          : `Backfill step ${p.step} fills ${p.column} of ${p.table}, which a foreign key references with ON UPDATE CASCADE, SET NULL or SET DEFAULT, so rows of other tables could change outside the plan`
        : p.reason === "labelTranslation"
          ? `The promotion record ${p.file} translates kind labels, which plans do not support yet`
          : p.reason === "sequenceSchema"
            ? `Column ${p.column} of ${p.table} in the promotion ${p.file} depends on the sequence ${p.sequence} outside the table's schema, so the plan would recreate the sequence and reset its counter`
            : p.reason === "domainReader"
              ? `${p.object} reads ${p.columns} of the moved group, of a domain type: the move keeps an old column without its domain, and Postgres changes no type of a column that a view, a policy, a BEGIN ATOMIC function or a publication reads`
              : p.reason === "domainArray"
                ? `Column ${p.column} of ${p.table} in the moved group is an array of the domain ${p.domain}: the move keeps an old column without its domain, and it cannot take the domain off an array`
                : p.reason === "outsideKey"
                  ? `Foreign key ${p.key} of ${p.table} stands on ${p.references} (${p.columns}), and the move removes the ${p.held === "primaryKey" ? "primary key" : "unique rule"} under it: a plan changes no table outside its own schemas, and ${p.table} is outside them`
                  : p.reason === "descendants"
                    ? `Table ${p.table} of the ${p.file === undefined ? "moved group" : `promotion ${p.file}`} ${p.children === "" ? "is partitioned" : `has inheritance children or partitions (${p.children})`}, so reading the table of the kind would return rows that commands do not write`
                    : p.reason === "dataStepTable"
                      ? p.detail === "rule"
                        ? `Table ${p.table} of data step ${p.step} in the promotion ${p.file} has an UPDATE rewrite rule, which would run other statements beside or instead of the update of the data steps, so the write could not prove the rows it wrote`
                        : `Table ${p.table} of data step ${p.step} in the promotion ${p.file} has inheritance children or is partitioned, so one update and its preservation measure would cover different rows`
                      : p.reason === "dataStepType"
                        ? p.detail === "oldType"
                          ? `Data step ${p.step} in the promotion ${p.file} fills ${p.column} of ${p.table}, whose type also changes, and the old type ${p.type} is not an unbounded string type, so the value written before the change could be rounded silently`
                          : p.detail === "cast"
                            ? `The value of data step ${p.step} in the promotion ${p.file} cannot be cast to ${p.type}, the type of ${p.column} of ${p.table} at the write`
                            : p.detail === "unparsed"
                              ? `Data step ${p.step} in the promotion ${p.file} writes ${p.column} of ${p.table} in type ${p.type}, which the plan cannot name as a schema and a type, so it cannot check that the type exists on the target`
                              : `Data step ${p.step} in the promotion ${p.file} writes ${p.column} of ${p.table} in type ${p.type}, which ${p.detail === "changed" ? `step ${p.by} of the plan creates, changes or drops` : p.detail === "unproven" ? `step ${p.by} of the plan uses in a statement whose object the plan cannot determine, so the plan cannot prove it unchanged` : "does not exist on the target before the plan"}, while the data steps run before the engine steps`
                        : p.reason === "dataStepKey"
                          ? `Data step ${p.step} in the promotion ${p.file} addresses rows of ${p.table} by ${p.key}, which ${p.detail === "notPrimaryKey" ? "is not the single-column primary key of the table" : p.detail === "retired" ? "is retired" : p.detail === "fillTarget" ? "is itself a fill target" : "changes its type"}`
                          : p.reason === "dataStepReferenced"
                            ? `Data step ${p.step} in the promotion ${p.file} changes ${p.column} of ${p.table}, which a foreign key references with ON UPDATE CASCADE, SET NULL or SET DEFAULT, so rows of other tables would change outside the preservation proof`
                            : `Table ${p.table} of the ${p.file === undefined ? "moved group" : `promotion ${p.file}`} has no primary key, so the plan cannot prove that rows keep their values`,
    hint: (p) =>
      p.write === "backfill"
        ? p.reason === "dataStepTable"
          ? p.detail === "rule"
            ? "No plan was written. Drop the UPDATE rule of the table, or fill the NULL values before applying."
            : "No plan was written. Fill the NULL values of the column before applying."
          : "No plan was written. Drop the cascading update of the referencing foreign key, or fill the NULL values before applying."
        : p.reason === "sequenceSchema"
          ? "No plan was written. Move the sequence into the schema of the table or remove the dependency before promoting."
          : p.reason === "domainReader"
            ? `No plan was written. Remove the object with a separate apply, run the move, then put it back with the new names: delete its file and apply, or, if it is not in the files, run ${p.sql}`
            : p.reason === "domainArray"
              ? `No plan was written. Before the move make the column a plain array: set its pgType to ${JSON.stringify(String(p.type))} in the CustomTable and apply that, which runs ${p.sql} The rules of ${p.domain} stop holding for its elements; then plan the move again.`
              : p.reason === "outsideKey"
                ? `No plan was written. Two ways out. Describe ${p.table} in the metadata as a CustomTable: its schema joins the plan, and the plan then removes the key itself and lists it. Or remove the key as the owner of ${p.table}, and plan again: ${p.sql}`
                : p.reason === "descendants"
                  ? "No plan was written. A table of a kind stands alone. As the owner of each child run ALTER TABLE <child> NO INHERIT <table> (ALTER TABLE <table> DETACH PARTITION <child> for a partition), or keep the table a CustomTable; a partitioned table cannot be promoted."
                  : p.reason === "dataStepTable"
                    ? p.detail === "rule"
                      ? "No plan was written. Drop the UPDATE rule of the table before promoting, or promote this table without data steps."
                      : "No plan was written. Promote this table without data steps."
                    : p.reason === "dataStepType"
                      ? p.detail === "cast"
                        ? "No plan was written. Cast the fill expression explicitly to the type of the column."
                        : p.detail === "unparsed"
                          ? "No plan was written. Give the column a type the plan can name: a type name, optionally qualified with its schema, with modifiers or array bounds if needed; or promote without a data step on this column."
                          : "No plan was written. Apply the change of the type first (a plan of its own), then promote."
                      : p.reason === "dataStepKey"
                        ? "No plan was written. A data step addresses rows by the single-column primary key of the table, which keeps its name meaning and type through the promotion."
                        : p.reason === "dataStepReferenced"
                          ? "No plan was written. Drop the cascading update of the referencing foreign key, or promote without a step on this column."
                          : "No plan was written. Promote without this part, or wait for the platform version that supports it; a table needs a primary key before it is promoted.",
  },
  "plan.promotion-applied": {
    message: (p) =>
      `The promotion record ${p.file} is already applied to this target and is ignored`,
    hint: "The file stays in plans/ until every instance has applied it.",
  },
  "plan.promotion-not-applicable": {
    message: (p) =>
      `The promotion record ${p.file} does not apply to this target: object ${p.objectId} was never an adopted table here, and it is ignored`,
    hint: "A new environment gets the promoted object directly; the record matters only to instances that hold the adopted table.",
  },
  "plan.rename-not-realized": {
    message: (p) =>
      `The schema engine plan would drop or lose data of tables or columns that the ${p.group === "yes" ? "moved group keeps" : "promotion renames"}: ${p.objects}`,
    hint: (p) =>
      p.group === "yes"
        ? "No plan was written. The move keeps the table, the columns that become attributes in place and the old columns set aside, so the engine must not drop them; the group and the desired state disagree. Plan the group again with the metadata it was described for, or report the plan output as a platform defect."
        : "No plan was written. The promotion renames these objects before the engine compares the states, so the engine should keep them; the record and the desired state disagree. Promote again on the state before the promotion, or report the plan output as a platform defect.",
  },
  "plan.removal-unclassified": {
    message: (p) =>
      `The promotion removes or redefines objects of the adopted tables that no conversion class covers: ${p.paths}`,
    hint: "No plan was written. Every adopted constraint, index, default, comment, policy or grant that disappears needs a conversion class in promote; give it one, or keep the object. An adopted primary key must match the kind's key, and the identity, generated expression or collation of a column cannot change in a promotion.",
  },
  "plan.platform-replacement-missing": {
    message: (p) =>
      `The promotion gives the class platform to adopted objects that the desired state has no replacement for: ${p.objects}`,
    hint: "No plan was written. The class platform means the kind replaces the adopted object: an equivalent index or constraint on the same table, a foreign key with the same columns, target, MATCH and deferrability (only RESTRICT and NO ACTION may swap), a Ref to an enumeration for a CHECK value list, or a unit of the same class on the same table. Generated grants and read policies replace only equal grants and permissive policies of the same command; triggers are replaced only by a subscription trigger with the same handler, timing, level, events and condition columns, or by the row mechanics for moddatetime; register keys are not generated yet. Give such an object the class removed (it then needs the remove: permission) or keep the table adopted.",
  },
  "plan.property-not-reproduced": {
    message: (p) =>
      `The promotion gives the class property to the adopted ${p.object} of ${p.subject}, but the desired state does not recreate it equivalently: ${p.detail}`,
    hint: "No plan was written. The class property means the kind recreates the adopted element equivalently on the same table: the same columns, expression, predicate, NULLS NOT DISTINCT and deferrability. The record, a later metadata change or a hand edit broke that. Give the element the class removed in promote (it then needs the remove: permission) or make the kind recreate it equivalently.",
  },
  "plan.provider-trigger-taken": {
    message: (p) =>
      `Trigger ${p.trigger} on ${p.table} already exists and was not created by Simetra; the generated trigger would silently replace it`,
    hint: "No plan was written. Rename the existing trigger (ALTER TRIGGER … RENAME TO …): it keeps working under the new name. For a subscription, another physicalName also works.",
  },
  "plan.provider-trigger-undeclared": {
    message: (p) =>
      `Step ${p.step} drops trigger ${p.trigger} on ${p.table}: the application does not declare it and it is not in the last applied state`,
    hint: "To keep the trigger, declare it as a verbatim SQL unit (its CREATE TRIGGER in a file under sql/) and plan again: the plan then leaves it in place. Allow the relaxation only if the trigger must go.",
  },
  "plan.trigger-function-unseedable": {
    message: (p) =>
      `Function ${p.function} of a trigger on a provider table lies outside the managed schemas and is written in ${p.language}; the shadow and the proof copy can only reproduce such a function in sql or plpgsql`,
    hint: "No plan was written. The trigger stays outside Simetra and keeps working; to plan this database, make its function a plpgsql wrapper that calls the current one.",
  },
  "plan.row-version-first": {
    message: (p) =>
      `The plan writes data into table(s) ${p.tables} that already have row mechanics, but the database has no sequence simetra.row_version yet; the data steps would run before the engine steps that create it`,
    hint: "No plan was written. Apply the platform update (the sequence) first, then plan the promotion again.",
  },
  "plan.rights-source-access": {
    message: (p) =>
      `The applying role cannot read every row of the adopted rights source table(s) ${p.tables}: it lacks USAGE on the schema or SELECT on the table, or row level security is enabled and the role neither owns the table nor has BYPASSRLS`,
    hint: "No plan was written. The rights functions run as their owner, the applying role (SECURITY DEFINER), and read these tables. The applying role always needs USAGE on the schema and SELECT on the table; when the table has row level security enabled, it must also own the table (`ALTER TABLE … OWNER TO <role>`, in a step that has the permission) or have BYPASSRLS, because row level security shows every row only to the owner or a BYPASSRLS role. Fix this and plan again.",
  },
  "plan.rights-source-unknown-keys": {
    message: (p) =>
      `Rows of the adopted assignment source "${p.source}" carry role keys no role declares in sourceKeys: ${p.keys}${Number(p.more) > 0 ? ` and ${p.more} more` : ""}; these rows grant nothing`,
    hint: "Add the key to sourceKeys of the archetype it stands for, or fix the rows; until then a row with an unknown key gives no rights.",
  },
  "plan.rights-orphans": {
    message: (p) =>
      `Rights rows no longer grant rights: custom roles ${p.customRoles}; assignments ${p.assignments}${Number(p.more) > 0 ? `; ${p.more} more` : ""}`,
    hint: "Review these row IDs and remove or update them through rights administration commands.",
  },
  "plan.rights-catalog-entry": {
    message: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) becomes a membership or role-assignments catalog, but it already exists on the target: its existing rows were never judged by the service-user write rule`,
    hint: "No plan was written. Turning an existing object into a membership or role-assignments catalog is not supported yet; declare a new catalog instead.",
  },
  "plan.kind-label-reused": {
    message: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) takes the kind label "${p.label}", which belonged to another object, ${p.previousKind} ${p.previousName} (${p.previousId}), in the applied history of the target`,
    hint: "No plan was written. A kind label is never reused: grants, role deltas, number counters and `_type` values stay in the data under the label, and the new object would take them over. For a new object set a different `kindLabel` in its file, and if the file is already committed, a new `id` too: the label of a committed object never changes. To bring the previous object back, give the file its former `id`.",
  },
  "plan.deferred-exposed": {
    message: (p) =>
      `${p.object} (${p.file}:${p.line}) is open to ${p.roles}, reads with the rights of its owner and reaches old columns that the plan keeps closed:\n${p.places}`,
    hint: (p) =>
      [
        "No plan was written. An object that reads with the rights of its owner never takes a whole row of a moved table, also into a record variable, and never names an old column: neither the grants nor the platform would hide the old value from the roles above. Fix every place in the list, then plan again.",
        ...(p.columns === "" ? [] : [`${WHOLE_ROW_EXIT}:\n${p.columns}`]),
        ...DEFERRED_EXITS,
        "If these roles do not need the object, revoke it from them instead (a function without grants is open to PUBLIC).",
      ].join("\n"),
  },
  "plan.deferred-read": {
    message: (p) =>
      `${p.count} object(s) of the application touch old columns that the plan keeps closed:\n${p.places}`,
    hint: (p) =>
      [
        "No role outside the platform reads the old values through them, so the plan goes on. A whole row still carries an old value further (a log, a queue, another table), and a caller without the right to the old column gets a refusal of the database.",
        ...(p.columns === "" ? [] : [`${WHOLE_ROW_EXIT}:\n${p.columns}`]),
        ...DEFERRED_EXITS,
      ].join("\n"),
  },
  "plan.not-null-violation": {
    message: (p) =>
      p.detail === "promotion"
        ? `Column ${p.column} of ${p.table} becomes NOT NULL and has ${p.rows} row(s) with NULL, and the table belongs to the promotion of this plan, so the plan does not fill it with the default: the preservation proof checks its values`
        : String(p.detail).startsWith("registerPeriod")
          ? `The register becomes periodic, and its table ${p.table} has ${p.rows} record(s) without a period. A record of a periodic register always has one`
          : p.detail === "addColumn"
            ? `Column ${p.column} is added to ${p.table} as NOT NULL without a default, and the table has ${p.rows} row(s), which would get NULL`
            : p.detail === "generated"
              ? `Generated column ${p.column} is added to ${p.table} as NOT NULL, and its expression gives NULL for ${p.rows} row(s)`
              : `Column ${p.column} of ${p.table} becomes NOT NULL and has ${p.rows} row(s) with NULL, and the desired column has no default to fill them with${p.detail === "formerFolders" ? ". The catalog stops having folders, and a folder keeps this attribute empty" : ""}`,
    hint: (p) =>
      p.detail === "promotion"
        ? "No plan was written. Declare a data step or a repair of the promotion for this column, or fill the NULL values before applying."
        : p.detail === "registerPeriodSubordinate"
          ? "No plan was written and no row was changed. In this order: 1) cancel the posting of the documents that write to the register; 2) plan and apply the change; 3) post the documents again."
          : p.detail === "registerPeriod"
            ? `No plan was written and no row was changed. In this order: 1) as the owner of the database, save the records: SELECT * FROM ${p.table}, and delete them from the table; 2) plan and apply the change; 3) write them back with a period: with SQL as the owner of the database, or with the operation write (runtime.run), mode "merge". ${REGISTER_WRITE_LIMITS}`
            : p.detail === "generated"
              ? "No plan was written. Change the expression so it gives a value for every row, drop notNull, or fix the data it reads before applying."
              : p.detail === "formerFolders"
                ? "No plan was written and no row was changed. The database still keeps the attribute empty in a folder, so the folders cannot be filled yet. Either give the attribute a defaultValue: the plan writes it to the former folders. Or, in this order: 1) remove required from the attribute, plan and apply the change of hierarchyType; 2) fill the attribute in the former folders; 3) put required back, plan and apply."
                : "No plan was written. Give the attribute a defaultValue, or fill the NULL values before applying.",
  },
  "plan.folder-values": {
    message: (p) =>
      `Attribute column(s) ${p.column} of ${p.table} have a value in ${p.rows} folder(s) (first keys: ${p.keys}). A folder has only standard attributes, and the plan never erases a value`,
    hint: (p) =>
      p.detail === "promotionNotNull"
        ? `No plan was written and no row was changed. The column is NOT NULL in the adopted table, so the folders cannot be cleared there. In this order: 1) declare a data step (fill) of the promotion for this attribute with the expression: ${p.expression}. It erases the values: to keep them, copy them first: ${p.show}; 2) plan again and apply: the plan asks for a permission to drop NOT NULL.`
        : p.detail === "promotion"
          ? `No plan was written and no row was changed. In this order: 1) clear the attribute in the folders of the adopted table: ${p.clear}. It erases the values: to keep them, copy them first: ${p.show}; if the attribute is filled by a data step of the promotion, make the step give NULL for a folder; 2) plan again.`
          : p.detail === "notNull"
            ? `No plan was written and no row was changed. The column is still NOT NULL, so a folder cannot be cleared yet. In this order: 1) stay on the previous platform version, or put it back; 2) remove required from the attribute, plan and apply: the plan asks for a permission to drop NOT NULL; 3) clear the attribute in the folders: ${p.clear}. It erases the values: to keep them, copy them first: ${p.show}; 4) put required back in the metadata file, but do not apply it on the previous version; 5) update the platform, plan and apply: the new version requires the attribute of items only.`
            : `No plan was written and no row was changed. In this order: 1) keep the application on the previous platform version, or put it back; 2) clear the attribute in the folders: ${p.clear}. It erases the values: to keep them, copy them first: ${p.show}; 3) update the platform, plan and apply.`,
  },
  "plan.folder-item-empty": {
    message: (p) =>
      p.detail === "added"
        ? `Required attribute column(s) ${p.column} are added to ${p.table} without a default, and the table has ${p.rows} item(s), which would have no value (first keys: ${p.keys})`
        : `Attribute column(s) ${p.column} of ${p.table} are required, and ${p.rows} item(s) have no value (first keys: ${p.keys})`,
    hint: (p) =>
      p.detail === "promotion"
        ? "No plan was written and no row was changed. Declare a data step of the promotion that gives the attribute a value in every item and NULL in a folder, or fill these items before the promotion; then plan again."
        : p.detail === "added"
          ? "No plan was written and no row was changed. Either give the attribute a defaultValue: the plan writes it to the items only. Or, in this order: 1) remove required from the new attribute, plan and apply; 2) fill it in every item; 3) put required back, plan and apply."
          : "No plan was written and no row was changed. In this order: 1) keep the attribute without required; 2) fill it in these items (a text of spaces only counts as empty); 3) set required, plan and apply. Or give the attribute a defaultValue: the plan writes it to the items that have NULL.",
  },
  "plan.folder-item-parent": {
    message: (p) =>
      `${p.rows} row(s) of ${p.table} have an item as the parent in ${p.column} (first keys: ${p.keys}). In a catalog with hierarchyType "FoldersAndItems" only a folder can be a parent`,
    hint: (p) =>
      p.folder === undefined
        ? `No plan was written and no row was changed. The database has no folders yet. In this order: 1) save the current tree if you need it, then clear all parents: UPDATE ${p.table} SET ${p.column} = NULL; 2) plan and apply the change to "FoldersAndItems"; 3) create the folders; 4) move the items into them.`
        : `No plan was written and no row was changed. In this order: 1) keep the application on the previous platform version, or put it back; 2) in each of these rows choose a folder as the parent, or clear the parent; all the rows: ${p.show}; 3) update the platform, plan and apply.`,
  },
  "plan.folder-lines": {
    message: (p) =>
      `Tabular section ${p.table} has ${p.rows} line(s) that belong to a folder (first folders: ${p.keys}). A folder has only standard attributes and no lines`,
    hint: (p) =>
      `No plan was written and no row was changed. In this order: 1) keep the application on the previous platform version, or put it back; 2) delete the lines of these folders, or move them to an item; all the lines: ${p.show}; 3) update the platform, plan and apply.`,
  },
  "plan.register-period-untruncated": {
    message: (p) =>
      `${p.rows} record(s) of register table ${p.table} have a period that is not the start of a period of periodicity ${p.periodicity} in time zone ${p.timezone}. A periodic register keeps the start of the period, so a new record of the same period would stand beside the old one instead of replacing it`,
    hint: (p) =>
      `No plan was written and no row was changed. The periodicity became coarser, the time zone of the project changed, or the records were written before the table had this rule. ${registerPeriodFix(p)}`,
  },
  "plan.register-key-duplicates": {
    message: (p) =>
      `The new record key of register table ${p.table} repeats in ${p.rows} record(s)${p.column === "" ? "" : ` (key columns that exist now: ${p.column})`}. A register keeps one record per key`,
    hint: (p) =>
      `No plan was written and no row was changed. The change takes the period or a dimension out of the key. ${registerKeyFix(p)} Then plan again.`,
  },
  "plan.register-count-failed": {
    message: (p) =>
      `The plan could not count the records of register table ${p.table} against its new constraint: ${p.error} (SQLSTATE ${p.sqlstate})`,
    hint: "No plan was written. The count reads every record of the table. SQLSTATE 42501: plan with a role that sees all rows (the owner of the table without FORCE ROW LEVEL SECURITY, or a role with BYPASSRLS). 57014: the statement timeout is too short for the table; raise it for the planning connection and plan again.",
  },
  "plan.backfill-order": {
    message: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its NULL values are filled with the default, but the engine plan does not set the desired default before the step that makes the column NOT NULL`,
    hint: "No plan was written. This is a defect of the engine adapter's order, so report it to the platform maintainers; until then fill the NULL values before applying.",
  },
  "plan.backfill-unique": {
    message: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its ${p.rows} NULL values would be filled with one default value, while a unique key or index covers the column`,
    hint: "No plan was written. Fill the NULL values with distinct values before applying, or give a UUID attribute the newUuid default.",
  },
  "plan.backfill-check": {
    message: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its NULL values would be filled with the default, but check constraint ${p.check} rejects that value in ${p.rows} row(s)`,
    hint: "No plan was written. Give the attribute a default the constraint accepts, or fill the NULL values before applying.",
  },
  "plan.backfill-carrier-source": {
    message: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its NULL values would be filled with the default, but the rights carrier copy ${p.copy} reads this column, and the plan does not prove the copies follow the filled value`,
    hint: "No plan was written. Fill the NULL values before applying.",
  },
  "plan.backfill-rights-guard": {
    message: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and step ${p.step} would fill its NULL values with the default, but step ${p.by} drops the rights guard trigger ${p.trigger} of the table before the fill: the guard also keeps the rights version, so the clients' rights snapshot would not follow the filled value`,
    hint: "No plan was written. Fill the NULL values before applying.",
  },
  "plan.backfill-count-failed": {
    message: (p) =>
      `The plan could not count the NULL values of column ${p.column} of ${p.table} with row security off: ${p.error} (SQLSTATE ${p.sqlstate})`,
    hint: "No plan was written. The count must see every row: plan with a role that bypasses row security on this table (its owner without FORCE ROW LEVEL SECURITY, or a role with BYPASSRLS).",
  },
  // Попередження, не відмова: заміна законна (спека промоції §8), але
  // тригер звужується, і автор має це побачити
  "plan.update-of-narrowed": {
    message: (p) =>
      `Trigger ${p.trigger} on ${p.table} fired on UPDATE OF ${p.columns}; the subscription fires only when a value actually changes`,
    hint: "Review the handler: an UPDATE that writes the current values into these columns no longer runs it.",
  },
  "plan.foreign-exclusive-lock": {
    message: (p) =>
      `Step ${p.step} takes ACCESS EXCLUSIVE on ${p.table}, a table outside the managed schemas: every read of it is blocked until the apply transaction ends`,
    hint: "Apply when the services that read this table can wait, or split the change so that this step goes alone.",
  },
  "plan.plpgsql-check-unavailable": {
    message: (p) =>
      p.on === "copy"
        ? `plpgsql_check could not be taken on the copy of the database for the proof (SQLSTATE ${p.sqlstate}: ${p.error}), so the proof did not check plpgsql function bodies with it`
        : "plpgsql_check is not available on the database: it is not installed for the applying role, and the role cannot install it, so function bodies are checked by the language validators only",
    hint: (p) =>
      p.on === "copy"
        ? "A promotion requires plpgsql_check and is refused without it; another plan only warns. The copy lives on the server of the proof copies: make plpgsql_check available there for the applying role, or use a server that has it, then plan again."
        : "A promotion requires plpgsql_check and is refused without it; another plan only warns. Install plpgsql_check on the database (or let the applying role install it), then plan again.",
  },
  "database.failed": {
    message: (p) =>
      `The ${p.tool} call to the database at ${p.database} failed (${p.error}${p.sqlstate === undefined ? "" : `, SQLSTATE ${p.sqlstate}`}). Nothing was written.`,
    hint: "The connection itself worked; the failure happened during the database work. The text of the driver error is withheld because it may carry credentials; look up the SQLSTATE, or rerun after fixing the database.",
  },
  "data.scope-unspecified": {
    message: (p) =>
      `The create of ${p.object} names no ${p.attribute}, and the user is a member of ${p.scopes} scopes of kind "${p.scopeKind}": the scope of the new row is not specified. Nothing was written.`,
    hint: (p) =>
      `Pass values.${p.attribute} with the scope of the new row; it is taken by itself only when the user is a member of exactly one scope of the kind.`,
  },
  "roles.create-role-denied": {
    message: (p) =>
      `The connecting role cannot create the platform role ${p.role} on the ${p.server} server: it has neither CREATEROLE nor SUPERUSER`,
    hint: "Nothing was created on any server. Run `simetra roles` with a connection whose role has CREATEROLE, or ask the database administrator to create the role as NOLOGIN NOINHERIT.",
  },
  "roles.admin-option-missing": {
    message: (p) =>
      `The connecting role cannot make the platform login role a member of ${p.role} on the ${p.server} server: it lacks ADMIN OPTION on that role, or the role does not exist`,
    hint: "The grant roles were created or checked; the login role was not created, because a login role without its memberships would silently change how the runtime reads. Run `simetra roles` with a role that has ADMIN OPTION on every parent of the login role, or ask the database administrator to create it.",
  },
  "roles.membership-grant-denied": {
    message: (p) =>
      `The connecting role cannot add the missing membership of the platform login role ${p.role} in ${p.parent} on the ${p.server} server: it lacks ADMIN OPTION on ${p.parent}, or ${p.parent} does not exist`,
    hint: (p) =>
      `The grant roles were created or checked; the login role was left as it was, and the command runtime needs this membership. Run \`simetra roles\` with a role that has ADMIN OPTION on ${p.parent}, or ask the database administrator to run \`${p.statement}\`, then run \`simetra roles\` again.`,
  },
  "roles.superuser-required": {
    message: (p) =>
      `The connecting role is not a superuser on ${p.database}: the command prepares the cluster only as a superuser that logs in as itself`,
    hint: "This step was refused before it ran; roles or the database created earlier stay. Run `simetra roles` with a superuser DSN of the server through `--database-url-env`, naming a variable other than the owner's.",
  },
  "roles.unsafe-schema": {
    message: (p) =>
      `The schema ${p.schema} in ${p.database} is not safe for a superuser session (${p.reason}): its owner or content can run code with superuser rights`,
    hint: "This step was refused before it ran; roles or the database created earlier stay. The database owner can create objects there, so `simetra roles` refuses instead of installing an extension or running a grant next to them. Make the schema extensions belong to a superuser with no CREATE for anyone else and no objects of other owners, keep plpgsql_check in the schema extensions, make better_auth and agent_oauth belong to the auth login role, take CREATE on the database and on public away from the auth login role, drop its objects outside better_auth and agent_oauth, and remove any search_path of that role for this database other than better_auth. Then run the command again.",
  },
  "roles.unsafe-template": {
    message: (p) =>
      `The template database ${p.database} is not safe (${p.reason}): a template that a non-superuser owns or that accepts connections could carry code into every shadow`,
    hint: "Nothing was changed. Drop the template as a superuser (`ALTER DATABASE … IS_TEMPLATE false`, then `DROP DATABASE … WITH (FORCE)`) and run `simetra roles` again: it recreates the template from template0.",
  },
  "roles.database-owner": {
    message: (p) =>
      `The database ${p.database} belongs to ${p.actual}, not to the application owner ${p.expected}`,
    hint: "Nothing was changed. The owner creates the application schemas through CREATE on the database, so another owner would break the plan. As a superuser run `ALTER DATABASE … OWNER TO <owner>` after checking what the current owner changed, or point the command at a database that `simetra roles` creates.",
  },
  "roles.database-locale": {
    message: (p) =>
      `The database ${p.database} has the collation ${p.actual}, not ${p.expected}: sortLanguage of project.meta.json sets the collation, and the client compares text by it, so rows would sort differently in the database and in the client`,
    hint: (p) =>
      p.kind === "template"
        ? "Nothing was changed. The collation of a database cannot be altered, and `simetra roles` never drops a database. If the cluster belongs to another project, use a separate cluster: one cluster serves one application. Otherwise, as a superuser drop the template (`ALTER DATABASE … IS_TEMPLATE false`, then `DROP DATABASE … WITH (FORCE)`) and run `simetra roles` again: it recreates the template from template0 with the expected collation."
        : `Nothing was changed. The collation of a database cannot be altered, and \`simetra roles\` never drops a database. ${p.databaseLanguage === undefined ? "As" : `Set sortLanguage to "${p.databaseLanguage}", or as`} a superuser dump the database (\`pg_dump\`), drop it, run \`simetra roles\` again (it creates the database from template0 with the expected collation), then restore the dump into it.`,
  },
  "roles.sort-language-unavailable": {
    message: (p) =>
      `The server has no ICU collation for the sort language ${p.language}: a database created with it would sort by another language`,
    hint: "Nothing was written. sortLanguage in project.meta.json must be a language the server knows exactly: pick one from `SELECT colllocale FROM pg_collation WHERE collprovider = 'i'` (often the code without its region) that `Intl.Collator.supportedLocalesOf` of Node returns too, then run `simetra roles` again.",
  },
  "roles.shared-cluster": {
    message: (p) =>
      `A Simetra login role has an explicit CONNECT on other databases of this cluster (${p.databases}): one cluster serves one Simetra application`,
    hint: "Nothing was created. Login roles are cluster-wide with fixed names, so the same login would get its rights in the other application's database. Use a separate cluster for each application, or revoke the explicit CONNECT on those databases if they are not Simetra applications.",
  },
  "roles.extension-unavailable": {
    message: (p) =>
      `The server has no extension ${p.extension}: it is not listed in pg_available_extensions, so \`simetra roles\` cannot install it into the database or the template`,
    hint: (p) =>
      `Nothing was written. Install the package of the extension on the database server (for a Debian-based Postgres image from the PGDG repository it is postgresql-<major>-${String(p.extension).replaceAll("_", "-")}), then run \`simetra roles\` again.`,
  },
  "roles.dev-password-missing": {
    message: (p) =>
      `devPasswords reads the password of a login role from the environment variable ${p.variable}, and it is not set or empty`,
    hint: "Nothing was written. Set every SIMETRA_*_DEV_PASSWORD variable the diagnostics name in the environment of the command, then run it again.",
  },
  "roles.dev-passwords-remote": {
    message: (p) =>
      `devPasswords sets known passwords only on a database of this machine, and the database host is ${p.host}`,
    hint: "Nothing was written. Use devPasswords only with localhost, a 127.0.0.0/8 or ::1 address, or a unix socket; on any other server set the passwords of the login roles yourself.",
  },
  // Режим обслуговування прав (інструмент `rights-maintenance`): усі відмови
  // стоять до запису, окрім `outcome-unknown`, де результат транзакції невідомий
  "maintenance.model-mismatch": {
    message: (p) =>
      `The applied model (${p.applied}) is not the compiled one (${p.compiled}): rights maintenance works only on the database state the project describes`,
    hint: "Nothing was written. Apply the project first (`simetra apply`), or point the tool at the metadata that was applied.",
  },
  "maintenance.unknown-role": {
    message: (p) => `The project has no rights role ${p.role}`,
    hint: "Use the logical name of a role declared in the project metadata.",
  },
  "maintenance.role-level": {
    message: (p) =>
      `The role ${p.role} does not fit this action: it must be ${p.expected}`,
    hint: "Nothing was written. Pick a role of the required level that carries fullAccess where the action restores an owner.",
  },
  "maintenance.role-ambiguous": {
    message: (p) =>
      `More than one role fits this action (${p.roles}); the choice is not made for you`,
    hint: "Name the role in the input.",
  },
  "maintenance.unknown-scope-kind": {
    message: (p) => `The project has no scope kind ${p.scopeKind}`,
    hint: "Use the name of a scope kind declared in the project metadata.",
  },
  "maintenance.no-catalog": {
    message: (p) =>
      `The project has no ${p.level} rights catalog the tool can write to`,
    hint: "A membership catalog that the platform generates is required to add a new member; a source adopted from the application is written by the application.",
  },
  "maintenance.scope-missing": {
    message: (p) => `The scope row ${p.scope} does not exist`,
    hint: "Nothing was written. Pass the id of an existing scope row.",
  },
  "maintenance.unknown-user": {
    message: (p) => `The user ${p.user} is not in the users catalog`,
    hint: "Nothing was written. The user must sign up first; use the id the platform assigned.",
  },
  "maintenance.busy": {
    message: () => "Another apply or maintenance run holds the lock",
    hint: "Nothing was written. Wait for the other run to finish and run the tool again.",
  },
  "maintenance.not-first": {
    message: () => "The database already has a global role assignment",
    hint: "Nothing was written. The first assignment is made only once; later ones go through the rights administration commands.",
  },
  "maintenance.holder-exists": {
    message: (p) =>
      `The ${p.level} level already has an effective fullAccess holder`,
    hint: "Nothing was written. The tool restores only a level that has no effective holder.",
  },
  "maintenance.not-effective": {
    message: (p) => `The user ${p.user} would not hold an effective assignment`,
    hint: "The user or the membership row is invalid for rights; fix the row and run the tool again. If this appeared after the write, the transaction was rolled back.",
  },
  "maintenance.invalid-member": {
    message: (p) => `The member row is invalid at ${p.path}`,
    hint: "Nothing was written. Pass only attributes the membership catalog accepts on create; key, scope and user are set by the tool.",
  },
  "maintenance.member-required": {
    message: (p) =>
      `The membership catalog requires the attribute ${p.attribute}`,
    hint: "Nothing was written. Pass the attribute in member.",
  },
  "maintenance.refused": {
    message: (p) => `The database refused the maintenance write (${p.reason})`,
    hint: "Nothing was written. Connect with the role that applied the plan (SIMETRA_DATABASE_URL): only that login may enable the maintenance mode.",
  },
  "maintenance.outcome-unknown": {
    message: () =>
      "The connection was lost after the write was sent: the outcome is unknown",
    hint: "Run the tool again: it reports the current state and refuses what is already done.",
  },
  "maintenance.not-development": {
    message: () =>
      "The database does not carry the development flag simetra.environment = 'development'",
    hint: "Nothing was written. Adding a member past the invitation is allowed only in a development database.",
  },
  "maintenance.member-exists": {
    message: (p) => `The user ${p.user} is already a member of this scope`,
    hint: "Nothing was written. Assign roles to an existing member through the rights administration commands.",
  },
  "maintenance.service-user": {
    message: (p) =>
      `The user ${p.user} is a service user: rights maintenance is not available to services`,
    hint: "Nothing was written. A service user gets its level by provisioning and its roles through the rights administration commands.",
  },
  "introspect.unrepresentable": {
    message: (p) =>
      `${p.object}: ${p.property} cannot be represented in metadata files: ${p.detail}`,
    hint: "Reverse generation writes nothing while any object is unrepresentable; bring the object to a form CustomTable, PgEnum or a verbatim SQL unit can declare, or extend the model first.",
  },
  "introspect.identity-conflict": {
    message: (p) =>
      `${p.key} is described by more than one element of the metadata folder; the other one is at ${p.other}`,
    hint: "Identity is kept by schema and physical name, so each database object must have one description; remove the duplicate before introspecting again.",
  },
  "introspect.project-mismatch": {
    message: (p) =>
      `project.meta.json declares ${p.field} ${p.project}, but introspection was asked for ${p.requested}`,
    hint: "An existing project file is never rewritten; introspect with the values it declares, or change the project file first.",
  },
  "introspect.path-collision": {
    message: (p) =>
      `${p.first} and ${p.second} would be written to the same file ${p.path}`,
    hint: "File names are derived from unit identities; rename one of the database objects so their file names differ.",
  },
  "introspect.definer-check-unknown": {
    message: (p) =>
      `${p.function} is SECURITY DEFINER and the check could not be recovered from its body (${p.reason})`,
    hint: "The declaration is written without check, so the compiler reports sql.declaration-check-missing. Add a check (declare-function) and let simetra fix insert the call guard as the first statement, or remove user and command from the callers.",
  },
  "introspect.execute-narrowed": {
    message: (p) =>
      `${p.function}: EXECUTE of ${p.role} is not carried over (${p.reason === "anonymous" ? "a role without a session" : "outside the derived assignments"}), the plan revokes it`,
    hint: (p) => hintOf(EXECUTE_NARROWED_HINTS, p, "outside-assignments"),
  },
  "introspect.definer-platform-form-candidate": {
    message: (p) =>
      `${p.function} takes no arguments and returns SETOF uuid: it may be a platform form`,
    hint: "Declare a scope kind with setFunction (or an access dimension with a values function) that names this function with the create or add mutation; the declaration is then removed and only the owner keeps EXECUTE, because the platform alone calls the function. Otherwise keep it as a SECURITY DEFINER RPC with a check.",
  },
  "introspect.definer-foreign-grant": {
    message: (p) =>
      `${p.function}: the folder does not reproduce EXECUTE of ${p.role} (${p.reason})`,
    hint: "Introspection writes nothing while the folder would silently take a privilege away. If the privilege comes from ALTER DEFAULT PRIVILEGES, revoke that default as the role that set it and introspect again: existing functions keep their EXECUTE, and the folder then names it with a GRANT. If the grant has WITH GRANT OPTION or another grantor, revoke it and grant EXECUTE as the owner without the option. If the role does not need the function, REVOKE EXECUTE ON FUNCTION … FROM the role.",
  },
  "introspect.definer-callers-drift": {
    message: (p) =>
      `The callers declared in the folder differ from EXECUTE in the database. Function [declared] / [database]: ${p.functions}`,
    hint: "A declaration belongs to the author, so introspection never rewrites it, and nothing was written. If the folder has changes that the database does not have yet, run plan and apply first, then introspect again. If the database is right, set callers of each named function to the database list (declare-function), then introspect again.",
  },
  "introspect.definer-acl-changed": {
    message: () =>
      "ACL or role membership changed during introspect; run it again",
    hint: "Either the rights fingerprint of the snapshot (functions and schemas in scope, request and platform roles and their membership) differs from a fresh read of the catalog (check: fingerprint), or the EXECUTE facts derived from the snapshot disagree with the database's own privilege check for one of these roles (check: privilege; params function, role, privilege), or a SECURITY DEFINER function of the folder has no EXECUTE fact in the snapshot (check: fact; param function). Nothing was written.",
  },
  "introspect.simetra-managed": {
    message: (p) =>
      `The database is managed by Simetra, and the metadata folder does not describe its kind objects: ${p.objects}; kind tables: ${p.tables}`,
    hint: "Introspection adopts a Simetra database only over the metadata folder it was applied from. Restore the metadata folder from git and introspect again; recovering the folder from the marker snapshot is tracked in issue #170. Nothing was written.",
  },
}

/** Причини `engine.out-of-scope`: параметр `reason` межі моделі (T2). */
export type OutOfScopeReason =
  | "provider-schema"
  | "provider-surface"
  | "provider-trigger-function"
  | "global-default-privileges"
  | "provider-extension"

/**
 * Тексти причин: тип за `OutOfScopeReason` робить каталог вичерпним — причина
 * без тексту не пройде typecheck.
 */
const OUT_OF_SCOPE_REASONS: Readonly<Record<OutOfScopeReason, Text>> = {
  "provider-schema": (p) => `schema ${p.schema} belongs to the provider`,
  "provider-surface": (p) =>
    `the provider lets the application own ${p.class === "trigger" ? "triggers" : "policies"} only on its surface tables, and ${p.table} is not one of them`,
  "provider-trigger-function": (p) =>
    `the trigger calls a function in the provider schema ${p.schema}, so it is an external trigger outside the boundary`,
  "global-default-privileges": () =>
    "default privileges without IN SCHEMA belong to no managed schema",
  "provider-extension": () => "the provider installs this extension itself",
}

/** Параметр приходить як `unknown`: невідома причина — без тексту, не виняток. */
function outOfScopeReason(p: DiagnosticParams): Text | undefined {
  const reason = String(p.reason)
  return Object.hasOwn(OUT_OF_SCOPE_REASONS, reason)
    ? OUT_OF_SCOPE_REASONS[reason as OutOfScopeReason]
    : undefined
}

/** Текст діагностики з каталогу за кодом і параметрами. */
export function renderMessage(d: Pick<Diagnostic, "code" | "params">): {
  message: string
  hint?: string
} {
  const { message, hint } = MESSAGES[d.code]
  const params = d.params ?? {}
  return {
    message: message(params),
    ...(hint === undefined
      ? {}
      : { hint: typeof hint === "string" ? hint : hint(params) }),
  }
}
