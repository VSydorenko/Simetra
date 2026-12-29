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
import { pinnedSettingsClause } from "./sql/head-settings"
import type { HeadConstruct } from "./sql/query-shape"

/**
 * Виходи `plan.foreign-function-executable` за параметром групи, у порядку
 * порад; після тексту йде значення параметра — готові команди чи назви.
 */
const FOREIGN_EXECUTE_EXITS: readonly {
  param: string
  en: string
  uk: string
}[] = [
  {
    param: "public",
    en: "For a right through PUBLIC, first grant it to the role of the program that needs the function, then revoke it",
    uk: "Право через PUBLIC: спершу дайте його ролі програми, якій функція потрібна, потім відкличте",
  },
  {
    param: "grants",
    en: "For a right through a grant, revoke that grant. If Postgres answers that dependent privileges exist, the role passed the right on: first grant EXECUTE, as the owner of the function, to every role that got the right from it, also through another role, but not to a role listed above; then run the REVOKE with CASCADE",
    uk: "Право через грант: відкличте саме його. Якщо Postgres відповідає dependent privileges exist, роль передала право далі: спершу від власника функції дайте EXECUTE кожній ролі, що дістала право від неї, також через іншу роль, крім ролей із переліку вище; потім виконайте REVOKE з CASCADE",
  },
  {
    param: "memberships",
    en: "For a right through a membership, revoke its INHERIT option, as its grantor or a superuser; the membership itself stays",
    uk: "Право через членство: зніміть з нього успадкування (INHERIT), від того, хто його дав, або від суперкористувача; саме членство лишається",
  },
  {
    param: "owners",
    en: "Where the role owns the function, a superuser gives it another owner: not a role listed above, without SUPERUSER and BYPASSRLS; do not make a listed role a member of it. Do not revoke EXECUTE from the owner, or it can no longer replace its function",
    uk: "Роль володіє функцією: суперкористувач передає її іншому власнику — не ролі з переліку вище, без SUPERUSER і BYPASSRLS; членства в ньому ролям із переліку не давайте. У власника EXECUTE не відкликайте, бо він не зможе замінити свою функцію",
  },
  {
    param: "definers",
    en: "These functions are SECURITY DEFINER: with a new owner they run with the rights of that owner",
    uk: "Ці функції — SECURITY DEFINER: з новим власником вони йдуть із його правами",
  },
  {
    param: "superusers",
    en: "A superuser can execute everything, and REVOKE does not change that. Apply as a role without SUPERUSER and make it the owner of the objects of the folder instead of",
    uk: "Суперкористувач виконує все, і REVOKE цього не змінює. Застосовуйте роллю без SUPERUSER і зробіть її власником об'єктів теки замість",
  },
  {
    param: "underived",
    en: "The platform could not tell where the right comes from. Move the functions the compiler accepts into the folder and report it, this is a defect of the platform",
    uk: "Платформа не вивела, звідки взялося право. Перенесіть у теку функції, які приймає компілятор, і повідомте про це, це вада платформи",
  },
  {
    param: "ranges",
    en: "Recreate these ranges without SUBTYPE_DIFF and CANONICAL, or with built-in functions there",
    uk: "Створіть ці діапазони заново без SUBTYPE_DIFF і CANONICAL або зі вбудованими функціями",
  },
  {
    param: "operators",
    en: "Remove the estimators of these operators, as the owner of the operator or a superuser",
    uk: "Зніміть в операторів функції оцінки, від власника оператора чи суперкористувача",
  },
  {
    param: "casts",
    en: "Drop these casts, as the owner of one of the two types or a superuser, without CASCADE: it would drop objects of other programs. A program or an object that uses the cast must first call the function by name; the function stays. Where both types are outside the folder and a conversion through text is enough, create the cast again WITH INOUT in the same transaction. To move the function into the folder is not enough: the platform does not manage casts, so plan refuses one with a type or a function of the folder",
    uk: "Видаліть ці приведення, від власника одного з двох типів або суперкористувача, без CASCADE: воно видалило б об'єкти інших програм. Програму чи об'єкт, що використовує приведення, спершу переведіть на виклик функції за назвою; сама функція лишається. Де обидва типи поза текою й досить перетворення через текст, створіть приведення знову WITH INOUT у тій самій транзакції. Перенести функцію в теку не досить: приведень платформа не веде, тож plan відмовляє приведенню з типом чи функцією теки",
  },
  {
    param: "manual",
    en: "A name above has a control character, shown as \\uXXXX, so no command is printed for these objects. Write it by hand, with the real name: revoke EXECUTE (for PUBLIC, first grant it to the role of the program that needs the function) or the INHERIT option of the membership, give the function another owner, set RESTRICT and JOIN of the operator to NONE, or drop the cast",
    uk: "Назва вище має керівний символ, показаний як \\uXXXX, тож готової команди для цих об'єктів немає. Складіть її вручну зі справжньою назвою: відкличте EXECUTE (для PUBLIC спершу дайте його ролі програми, якій функція потрібна) чи успадкування членства, передайте функцію іншому власнику, поставте RESTRICT і JOIN оператора в NONE або видаліть приведення",
  },
]

const foreignExecuteExits = (p: DiagnosticParams, locale: "en" | "uk") =>
  FOREIGN_EXECUTE_EXITS.filter((exit) => p[exit.param] !== "").map(
    (exit) => `${exit[locale]}:\n${p[exit.param]}`
  )

/** Опції `SET` налаштувань сесії, які фіксує корінь голови, — з одного джерела. */
const PINNED_SETTINGS = pinnedSettingsClause()

/**
 * Підказка `sql.provider-function-foreign` за функцією — правило її рядка в
 * таблиці поверхонь Supabase (спека маршруту §5.1); функція, якої таблиця не
 * називає, бере запасну підказку.
 */
const FOREIGN_FUNCTION_HINT: Readonly<
  Record<string, { en: string; uk: string }>
> = {
  "auth.uid": {
    en: "Write (select simetra.current_user_id()) instead of auth.uid(); in the DEFAULT of a function parameter write the bare simetra.current_user_id(), because Postgres does not allow a subquery there.",
    uk: "Пишіть (select simetra.current_user_id()) замість auth.uid(); у DEFAULT параметра функції — голий simetra.current_user_id(), бо Postgres не пускає туди підзапит.",
  },
  "auth.role": {
    en: "Test the role by value: 'authenticated' becomes (select simetra.current_user_id()) IS NOT NULL, 'anon' becomes (select simetra.current_user_id()) IS NULL; 'service_role' has no equivalent, so remove that branch (the server client of the operator bypasses RLS with a BYPASSRLS login). Never replace a 'service_role' check with current_user_id() IS NULL: it is true for a guest, an anonymous session and the operator login too.",
    uk: "Розбирайте роль за значенням: 'authenticated' стає (select simetra.current_user_id()) IS NOT NULL, 'anon' — (select simetra.current_user_id()) IS NULL; 'service_role' відповідника не має, тож приберіть цю гілку (серверний клієнт оператора обходить RLS логіном з BYPASSRLS). Перевірку 'service_role' ніколи не заміняйте на current_user_id() IS NULL: він істинний і для гостя, анонімної сесії й логіна оператора.",
  },
  "auth.jwt": {
    en: "auth.jwt() has no equivalent: the session claims are only sub and is_anonymous. Move custom claims (tenant, capabilities) into application data and remove the branches that read them.",
    uk: "Відповідника auth.jwt() немає: claims сесії — лише sub і is_anonymous. Власні claims (тенант, можливості) перенесіть у дані застосунку й приберіть гілки, що їх читають.",
  },
}

const FOREIGN_FUNCTION_HINT_FALLBACK = {
  en: "Remove the call or replace it with the equivalent the platform gives (simetra.current_user_id() reads the current user).",
  uk: "Приберіть виклик чи замініть його відповідником платформи (simetra.current_user_id() читає поточного користувача).",
}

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

/** Те саме українською: текст uk не змішує мови. */
function interfaceTargetOfUk(role: string | number | undefined): string {
  switch (role) {
    case "subsystem.nested":
      return "об'єкт виду Subsystem"
    case "presentation.relatedObject":
      return "довідник, документ або регістр (пов'язаний список показує лише те, що людина може відкрити)"
    case "presentation.report":
      return "об'єкт виду Report"
    case "subsystem.object":
      return "довідник, документ, звіт або регістр (підсистема показує лише те, що людина може відкрити)"
    default:
      return "об'єкт зі сховищем (таблицею)"
  }
}

export type Locale = "en" | "uk"

/**
 * Другий шлях до SQL для записів незалежного регістра — операція `write` коду
 * застосунку. SQL лишається завжди: операція йде під правами людини й лише в
 * застосованій базі, яка вже має ядро запису.
 */
const REGISTER_WRITE_LIMITS = {
  en: "The operation runs with the rights of its user, in each tenant separately, and only when the applied metadata already gives the register operations.write; otherwise use SQL.",
  uk: "Операція йде під правами свого користувача, у кожному тенанті окремо, і лише коли застосовані метадані вже дають регістру operations.write; інакше — SQL.",
}

/** Вихід для рядків, які не пускає обмеження ключа запису регістра. */
const registerPeriodFix = (p: DiagnosticParams, locale: "en" | "uk") =>
  p.show === undefined
    ? {
        en: `Before the change, set the period of each record to the start of its period in time zone ${p.timezone} and leave one record per key; then plan again.`,
        uk: `До зміни поставте кожному запису period — початок його періоду в поясі ${p.timezone} — і лишіть один запис на ключ; далі сплануйте знову.`,
      }[locale]
    : p.detail === "subordinate"
      ? {
          en: `In this order: 1) keep the periodicity and the time zone as they are and cancel the posting of the documents that wrote these records; 2) plan and apply the change; 3) post the documents again. The records: ${p.show}.`,
          uk: `По порядку: 1) лишіть періодичність і пояс як є та скасуйте проведення документів, що записали ці рядки; 2) сплануйте й застосуйте зміну; 3) проведіть документи знову. Рядки: ${p.show}.`,
        }[locale]
      : {
          en: `In this order: 1) before the change, leave one record per key in each new period and set its period to the start of that period; the records to change: ${p.show}; 2) plan and apply the change. Do step 1 with SQL as the owner of the database, or with the operation write (runtime.run) in one batch: mode "replace" with the whole key in filter, period included, and empty records for each record to remove, then mode "merge" with the period at the start of the new period and with every field to keep. A batch holds up to ${BATCH_MAX} operations: send more records in several batches, name the whole key of each record and keep all operations on one key in one batch. ${REGISTER_WRITE_LIMITS.en} Records written before the table had this rule are changed only with SQL: the operation does not find a period that is not cut. If the time zone changes, also together with the periodicity, first apply periodicity "Second", then do step 1, then apply the time zone together with the periodicity you need.`,
          uk: `По порядку: 1) до зміни лишіть на кожен ключ один запис у кожному новому періоді й поставте йому period — початок цього періоду; рядки, які треба змінити: ${p.show}; 2) сплануйте й застосуйте зміну. Крок 1 робіть SQL від власника бази або операцією write (runtime.run) одним пакетом: mode "replace" з усім ключем у filter, разом із period, і порожніми records на кожен запис, який треба прибрати, тоді mode "merge" з period на початку нового періоду й з усіма полями, які треба зберегти. Пакет вміщує до ${BATCH_MAX} операцій: більше записів надсилайте кількома пакетами, у кожного запису називайте весь ключ, а всі операції над одним ключем лишайте в одному пакеті. ${REGISTER_WRITE_LIMITS.uk} Записи, зроблені до того, як таблиця дістала це правило, змінює лише SQL: необрізаного періоду операція не знаходить. Якщо міняється пояс, також разом із періодичністю, спершу застосуйте periodicity "Second", тоді зробіть крок 1, тоді застосуйте пояс разом із потрібною періодичністю.`,
        }[locale]

const registerKeyFix = (p: DiagnosticParams, locale: "en" | "uk") =>
  p.show === undefined
    ? {
        en: `The default of a new field, or of a field that becomes required, writes the key. Make it give one record per key, fill the empty values before the change, or keep the former field in the key.`,
        uk: `Поле ключа пише типове значення нового поля чи поля, що стає обов'язковим. Нехай воно дає один запис на ключ, заповніть порожні значення до зміни або залиште в ключі попереднє поле.`,
      }[locale]
    : p.detail === "subordinate"
      ? {
          en: `Cancel the posting of the documents until one record per key is left, or keep the field in the key. The repeated keys: ${p.show}.`,
          uk: `Скасуйте проведення документів, доки на ключ лишиться один запис, або залиште поле в ключі. Повторені ключі: ${p.show}.`,
        }[locale]
      : {
          en: `Leave one record per key, or keep the field in the key. The repeated keys: ${p.show}. Remove the extra records with SQL as the owner of the database, or with the operation write (runtime.run): mode "replace" with empty records and the whole present key in filter, period included if the register has one; without the period the operation deletes the whole history of the key. ${REGISTER_WRITE_LIMITS.en}`,
          uk: `Лишіть на кожен ключ один запис або залиште поле в ключі. Повторені ключі: ${p.show}. Зайві записи приберіть SQL від власника бази або операцією write (runtime.run): mode "replace" з порожніми records і всім теперішнім ключем у filter, разом із period, якщо регістр його має; без періоду операція видалить усю історію ключа. ${REGISTER_WRITE_LIMITS.uk}`,
        }[locale]

/** Чому рядки знайшов лише раннер. */
const registerLate = (p: DiagnosticParams, locale: "en" | "uk") =>
  p.show === undefined
    ? { en: "Nothing was written.", uk: "Нічого не записано." }[locale]
    : {
        en: "Nothing was written. The records appeared after the plan.",
        uk: "Нічого не записано. Записи з'явилися після плану.",
      }[locale]

type Text = (params: DiagnosticParams) => string
/** Функція, коли підказка залежить від параметрів (наприклад, від ролі посилання). */
type Hint = string | Text

export interface MessageEntry {
  en: Text
  uk: Text
  hint?: { en: Hint; uk: Hint }
}

/**
 * Поради правил прийнятих джерел за причиною (`docs/architecture/rights.md`
 * «Джерела членства й призначень»): невідома причина бере запасну — каталог не
 * падає на параметрах.
 */
function hintOf<K extends string>(
  hints: Record<K, { en: string; uk: string }>,
  params: DiagnosticParams,
  fallback: K
): { en: string; uk: string } {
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
  { en: string; uk: string }
> = {
  anonymous: {
    en: "A SECURITY DEFINER function without a session has no user to check, so the plan revokes this EXECUTE. Make the function SECURITY INVOKER first if anonymous access is intended. A set function of a scope kind and a values function of an access dimension stay SECURITY DEFINER, and only their owner executes them: give anonymous access another function.",
    uk: "Функція SECURITY DEFINER без сесії не має користувача для перевірки, тож план відкличе цей EXECUTE. Якщо потрібен анонімний доступ, спершу зробіть функцію SECURITY INVOKER. Функція множини виду скоупу й функція значень виміру доступу лишаються SECURITY DEFINER, і виконує їх лише власник: для анонімного доступу дайте іншу функцію.",
  },
  "outside-assignments": {
    en: "The platform derives the EXECUTE of this function from its declaration or its platform form, and this role is not among them, so the plan revokes it. To keep the access of a declared function, name the role in the callers of the declaration; of a policy function, add a caller policy with the role and SELECT on its table. Do not name the role for a set function of a scope kind: only its owner executes it, so call simetra.rights_scope_set('<scope kind id>'::uuid) instead. A values function of an access dimension has no wrapper: the extent of a role grant sets the access by the dimension.",
    uk: "EXECUTE цієї функції платформа виводить з її декларації чи форми платформи, і цієї ролі серед них немає, тож план його відкличе. Щоб зберегти доступ до задекларованої функції, назвіть роль у викликачах декларації; до функції політики — додайте політику-викликача з цією роллю і SELECT на її таблиці. Для функції множини виду скоупу роль не називайте: її виконує лише власник, тож кличте simetra.rights_scope_set('<id виду скоупу>'::uuid). Функція значень виміру доступу обгортки не має: доступ за виміром задає обсяг (extent) гранту ролі.",
  },
}

/**
 * Тексти `apply.drift-partial` за причиною: кожна причина гейта має власну
 * гілку. Запасної гілки з текстом іншої причини немає — невідома причина
 * (дефект гейта) називає себе, а не видає себе за обмеження моделлю.
 */
const DRIFT_PARTIAL: Record<
  "fingerprint" | "units",
  { en: Text; uk: Text; hint: { en: string; uk: string } }
> = {
  fingerprint: {
    en: (p) =>
      `The catalog fingerprint algorithm changed since the last apply (${p.fingerprintFrom} → ${p.fingerprintTo}), so the drift check is limited to the catalog model`,
    uk: (p) =>
      `Від останнього застосування змінився алгоритм відбитка каталогу (${p.fingerprintFrom} → ${p.fingerprintTo}), тож перевірка дрейфу обмежена моделлю каталогу`,
    hint: {
      en: "The catalog model does not carry owners, partitions, inheritance or sequence settings; check those by hand if the database may have been changed outside the platform.",
      uk: "Модель каталогу не несе власників, партицій, успадкування й налаштувань послідовностей; перевірте їх вручну, якщо базу могли змінити повз платформу.",
    },
  },
  units: {
    en: (p) =>
      `${p.count} SQL units recorded at the last apply do not read back as units of this platform version, so the drift check is limited to the catalog fingerprint`,
    uk: (p) =>
      `${p.count} SQL-одиниць, записаних при останньому застосуванні, не читаються як одиниці цієї версії платформи, тож перевірка дрейфу обмежена відбитком каталогу`,
    hint: {
      en: "The fingerprint still sees every change, but without readable paths. Review the plan steps; the next apply records the units again.",
      uk: "Відбиток і далі бачить кожну зміну, але без читабельних шляхів. Перегляньте кроки плану; наступне застосування запише одиниці знову.",
    },
  },
}

const UNKNOWN_DRIFT_PARTIAL = {
  en: (p: DiagnosticParams) =>
    `The drift check is partial for an unknown reason ${p.reason}`,
  uk: (p: DiagnosticParams) =>
    `Перевірка дрейфу часткова з невідомої причини ${p.reason}`,
  hint: {
    en: "This is a defect of the drift gate; report it.",
    uk: "Це дефект гейта дрейфу; повідомте про нього.",
  },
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
const IDENTITY_TABLE_HINTS: Record<
  "table" | "privilege",
  { en: string; uk: string }
> = {
  table: {
    en: "Nothing was planned or written. Run the Better Auth migration as the provider login role, then `simetra roles` again, and plan again.",
    uk: "Нічого не сплановано й не записано. Запустіть міграцію Better Auth від ролі входу провайдера, потім знову `simetra roles`, і сплануйте знову.",
  },
  privilege: {
    en: "Nothing was planned or written. Run `simetra roles` again as superuser, and plan again.",
    uk: "Нічого не сплановано й не записано. Запустіть `simetra roles` знову від суперкористувача й сплануйте знову.",
  },
}

/**
 * Поради цілі FK прийнятої таблиці (`docs/architecture/rights.md` «Обсяг:
 * власність, контейнер, вимір») за причиною: ціль-вид називає ключ (`key`),
 * ціль `CustomTable` — колонки.
 */
const FK_TARGET_HINTS: Record<
  "columns" | "keyOnCustomTable" | "noKey" | "noScope" | "arity",
  { en: string; uk: string }
> = {
  columns: {
    en: 'A foreign key to a table of a kind references its key, not columns: use key: "ref" or key: "scopedRef". The command role updates any unique attribute, so a foreign key on it would block the command through child rows, and a foreign key check bypasses row level security, so a key on a guessable value would reveal rows of another tenant; the key never changes.',
    uk: 'Зовнішній ключ на таблицю виду посилається на ключ, а не на колонки: вкажіть key: "ref" або key: "scopedRef". Роль команд змінює будь-який унікальний реквізит, тож зовнішній ключ на нього блокував би команду дочірніми рядками, а перевірка зовнішнього ключа йде повз RLS, тож ключ на вгадуване значення видавав би рядки чужого тенанта; ключ не змінюється.',
  },
  keyOnCustomTable: {
    en: "A CustomTable describes its keys itself: name the referenced columns in columns instead of key.",
    uk: "CustomTable описує свої ключі сама: назвіть колонки цілі в columns замість key.",
  },
  noKey: {
    en: "The object has no single uuid key to reference.",
    uk: "Об'єкт не має єдиного uuid-ключа, на який можна посилатися.",
  },
  noScope: {
    en: 'key: "scopedRef" references the pair (scope column, key) of a scoped object that is not the root of its scope; this object has no own scope column. Use key: "ref".',
    uk: 'key: "scopedRef" посилається на пару (колонка скоупу, ключ) скоупленого об\'єкта, що не є коренем свого скоупу; цей об\'єкт власної колонки скоупу не має. Вкажіть key: "ref".',
  },
  arity: {
    en: 'key: "ref" takes one local column; key: "scopedRef" takes two — the scope column, then the key.',
    uk: 'key: "ref" бере одну локальну колонку; key: "scopedRef" — дві: колонку скоупу, потім ключ.',
  },
}

const SOURCE_WHERE_HINTS: Record<
  "shared" | "type" | "literal",
  { en: string; uk: string }
> = {
  shared: {
    en: "Rows of one source would also count as rows of the other. Give each source a where condition on one discriminator column that the other excludes: different literals (not on a column with its own collation), a literal against isNull: true, or isNull: true against isNull: false — or use separate tables.",
    uk: "Рядки одного джерела рахувалися б і рядками іншого. Дайте кожному джерелу умову where на одну колонку-дискримінатор, яку інше виключає: різні літерали (не на колонці з власною колацією), літерал проти isNull: true чи isNull: true проти isNull: false, — або візьміть окремі таблиці.",
  },
  type: {
    en: "equals compares a text, uuid, boolean or integer column that is not an array; use isNull for other columns.",
    uk: "equals порівнює колонку тексту, uuid, логічну чи цілу, не масив; для інших колонок — isNull.",
  },
  literal: {
    en: "Use a string for a text column, a uuid with dashes for a uuid column, true or false for a boolean column and an integer for an integer column.",
    uk: "Для текстової колонки — рядок, для uuid — uuid з дефісами, для логічної — true чи false, для цілої — ціле число.",
  },
}

const SOURCE_ROLE_KEY_HINTS: Record<
  "primaryKey" | "ambiguous",
  { en: string; uk: string }
> = {
  primaryKey: {
    en: "The role column of the source refers to the role table by its key: declare a primary key of one UUID column in the CustomTable metadata.",
    uk: "Колонка ролі джерела посилається на таблицю ролей за її ключем: оголосіть у метаданих CustomTable первинний ключ з однієї колонки UUID.",
  },
  ambiguous: {
    en: "A custom role with the key of a system role would turn the system role on. Add a where condition to columns.role that keeps only the roles of the source, or make the key column unique on its own (a unique constraint or a unique index over the column, without a predicate, operator class or collation).",
    uk: "Кастомна роль із ключем системної вмикала б системну роль. Додайте до columns.role умову where, що лишає лише ролі джерела, або зробіть колонку ключа унікальною самою (унікальне обмеження чи унікальний індекс над колонкою, без предиката, класу операторів і колації).",
  },
}

/**
 * Скоуп джерела — скоуп-колонка таблиці: для членства її тримає в межах
 * тенанта FK власника, для призначень скоуп рядка мусить дорівнювати скоупу
 * учасника. Код один на обидва види джерел, тож порада називає обидві
 * причини.
 */
const SCOPE_COLUMN_HINT = {
  en: "Scope the table by the source's scope kind and map columns.scope to its scopeColumn. For a membership source the composite foreign key of an owner keeps exactly that column within the tenant; for an assignment source the scope of the row must equal the scope of its member, or a row written in one tenant would grant a role in another.",
  uk: "Скоупте таблицю видом скоупу джерела й зіставте columns.scope з її scopeColumn. Для джерела членства складений зовнішній ключ власника тримає в межах тенанта саме цю колонку; для джерела призначень скоуп рядка мусить дорівнювати скоупу учасника, інакше рядок, записаний в одному тенанті, давав би роль в іншому.",
}

const SOURCE_SCOPE_HINTS: Record<
  "scope" | "column" | "level" | "missing" | "rootForeignKey" | "rootKey",
  { en: string; uk: string }
> = {
  scope: SCOPE_COLUMN_HINT,
  column: SCOPE_COLUMN_HINT,
  level: {
    en: "columns.scope, a column or null, belongs to the scope level only: drop the field.",
    uk: "columns.scope — колонка чи null — буває лише на рівні скоупу: приберіть поле.",
  },
  missing: {
    en: "The scope of an assignment is the scope of its member, and the own scope column of the row must match it: name that column in columns.scope, or set columns.scope to null when the row carries no scope.",
    uk: "Скоуп призначення — скоуп учасника, і власна колонка скоупу рядка мусить із ним збігатися: назвіть цю колонку в columns.scope або задайте columns.scope: null, коли рядок скоупу не несе.",
  },
  rootForeignKey: {
    en: "Add to the table a single-column foreign key from this column to the key of the scope kind root: without it the column may carry any uuid, and a row would grant a role in another tenant. When the column also holds container ids, carry the tenant in its own column with that foreign key, or set columns.scope to null when the member alone fixes the scope.",
    uk: "Додайте таблиці одноколонковий зовнішній ключ із цієї колонки на ключ кореня виду скоупу: без нього колонка може нести будь-який uuid, і рядок давав би роль в іншому тенанті. Коли колонка несе й id контейнерів, винесіть тенант в окрему колонку з таким ключем або задайте columns.scope: null, коли скоуп визначає сам учасник.",
  },
  rootKey: {
    en: "The table is the root of the scope kind: the key of a row is its scope value. Name the root key in columns.scope, or set columns.scope to null when the member alone fixes the scope.",
    uk: "Таблиця — корінь виду скоупу: ключ рядка і є значенням скоупу. Назвіть ключ кореня в columns.scope або задайте columns.scope: null, коли скоуп визначає сам учасник.",
  },
}

/**
 * Порада відмов власників — одна для плану (`plan.owner-mismatch`) і звірки
 * (`engine.owner-not-member`): виправлення те саме, різниться лише наслідок.
 */
const OWNER_RECIPE = {
  en: "Restore the owner with `ALTER … OWNER TO <role>` for each named object (indexes, row types and column sequences follow their table), or connect as the owning role when it is an application role; if the owner is a provider service role, the object belongs to the provider: remove it from the managed scope",
  uk: "Відновіть власника через `ALTER … OWNER TO <роль>` для кожного названого об'єкта (індекси, рядкові типи й послідовності колонок ідуть за своєю таблицею) або підключайтеся від ролі-власника, якщо вона прикладна; якщо власник — службова роль провайдера, об'єкт належить провайдеру: приберіть його з межі керування",
}

/**
 * Причина `cause: "owners"` відмов репетиції (спека промоції §8):
 * копію відновлено під іншими власниками. Порада одна для фази 6
 * (`apply.target-changed`) і фази 18 (`apply.rehearsal-proof-failed`).
 */
const COPY_OWNERS = {
  en: "the owners of the copy differ from the target",
  uk: "власники об'єктів копії відрізняються від цілі",
}
const COPY_OWNERS_HINT = {
  en: "Nothing was written. Restore the copy with the plan's role and `pg_restore --no-owner`, so its objects are owned by the plan's role as on the target, then rehearse again.",
  uk: "Нічого не записано. Відновіть копію роллю плану з `pg_restore --no-owner`, щоб її об'єктами, як і на цілі, володіла роль плану, і повторіть репетицію.",
}

/**
 * Що тримають рядки довідника, на якому `publicRead` заборонено
 * (`docs/architecture/rights.md` «Політики читання»).
 */
const PEOPLE_ROWS: Record<string, { en: string; uk: string }> = {
  users: { en: "the users", uk: "користувачів" },
  membership: { en: "the members", uk: "учасників" },
  rightsRoles: { en: "the roles", uk: "ролі" },
  roleAssignments: { en: "the role assignments", uk: "призначення ролей" },
}
const peopleRows = (holds: string | number | undefined, locale: Locale) =>
  PEOPLE_ROWS[String(holds)]?.[locale] ?? String(holds)

/**
 * Перевірки ідентичності цілі фази 4e (спека промоції §8): це не секції
 * відбитка каталогу, тож відмова `apply.target-changed` називає їх окремо.
 */
const IDENTITY_CHECK: Readonly<Record<string, { en: string; uk: string }>> = {
  server: {
    en: "identity check: server facts (version, encoding, collation)",
    uk: "перевірка ідентичності: факти сервера (версія, кодування, упорядкування)",
  },
  ledger: {
    en: "identity check: ledger head (the last apply)",
    uk: "перевірка ідентичності: голова ledger (останнє застосування)",
  },
}

/**
 * Причина `cause: "copy"` (спека промоції §8): репетиція на базі, що не
 * є копією цілі плану. «Сплануйте знову» тут марне — план на цілі дасть ті
 * самі факти й голову, — тож порада переробити копію.
 */
const COPY_REMAKE_HINT = {
  en: "Nothing was written. Make the copy from the target after the plan was built, on a server with the same major version, encoding and collation, ctype and locale, then rehearse again.",
  uk: "Нічого не записано. Зробіть копію з цілі після побудови плану, на сервері з тією самою мажорною версією, кодуванням, упорядкуванням, ctype і локаллю, і повторіть репетицію.",
}
const COPY_LEDGER_HINT = {
  en: "A database that received the same plans by separate applies is not a copy: every apply records a random id, so its ledger head differs.",
  uk: "База, що отримала ті самі плани окремими застосуваннями, — не копія: кожне застосування записує випадковий ідентифікатор, тож голова її ledger інша.",
}

/** Етапи `apply.default-privileges` (спека промоції §7.2). */
const DEFAULT_PRIVILEGES_STAGE: Readonly<
  Record<string, { en: string; uk: string }>
> = {
  lock: {
    en: "Another session changed the global default privileges of the applying role while the apply was taking its lock on them",
    uk: "Інша сесія змінила глобальні типові привілеї ролі застосування, поки застосування брало на них замок",
  },
  neutralize: {
    en: "The applying role still has global default privileges after the apply set them to the built-in ones",
    uk: "Роль застосування досі має глобальні типові привілеї після того, як застосування повернуло їх до вбудованих",
  },
  restore: {
    en: "The global default privileges of the applying role after the steps are not the ones the apply read before them",
    uk: "Глобальні типові привілеї ролі застосування після кроків не ті, які застосування прочитало до них",
  },
}

/** Причини `apply.rehearsal-stale`: чим звіт не відповідає плану чи цілі. */
const REHEARSAL_STALE: Readonly<Record<string, { en: string; uk: string }>> = {
  plan: {
    en: "it is the report of another plan (the plan was rebuilt after the rehearsal)",
    uk: "це звіт іншого плану (план перебудовано після репетиції)",
  },
  format: {
    en: "it has a format this platform does not read",
    uk: "його формат ця платформа не читає",
  },
  server: {
    en: "it was made on another server (version, encoding or collation differ from the plan's)",
    uk: "його зроблено на іншому сервері (версія, кодування чи упорядкування відрізняються від плану)",
  },
  ledger: {
    en: "it was made on a database with another apply history (ledger head)",
    uk: "його зроблено на базі з іншою історією застосувань (голова ledger)",
  },
  tables: {
    en: "it does not hold exactly one row count for every table of the promotion",
    uk: "він не має рівно одного лічильника рядків на кожну таблицю промоції",
  },
}

/**
 * Причини `users.provision-unsafe` і `languages.seed-unsafe`: що саме порушила
 * б платформна вставка рядка.
 */
const PROVISION_HAZARD: Readonly<Record<string, { en: string; uk: string }>> = {
  requiredWithoutDefault: {
    en: "it is required and has no defaultValue",
    uk: "він обов'язковий і не має defaultValue",
  },
  uniqueWithDefault: {
    en: "it is unique and its defaultValue can be the same for different rows, so the second row would duplicate it",
    uk: "він унікальний, а його defaultValue може бути однаковим для різних рядків, тож другий рядок дав би дубль",
  },
  defaultViolatesCheck: {
    en: "its defaultValue fails the attribute's own check",
    uk: "його defaultValue не проходить власну перевірку реквізиту",
  },
  rowRule: {
    en: "a row rule cannot be proven statically to accept the row the platform inserts",
    uk: "правило рядка статично не доводить, що прийме рядок, який вставляє платформа",
  },
}

/** Слова для виду елемента в `promote.property-not-equivalent`. */
const KIND_WORD: Record<"en" | "uk", Record<string, string>> = {
  en: {
    unique: "unique constraint",
    check: "check constraint",
    index: "index",
    constraint: "constraint",
  },
  uk: {
    unique: "унікальний ключ",
    check: "CHECK-обмеження",
    index: "індекс",
    constraint: "обмеження",
  },
}

/** Причини `promote.expression-invalid`: чому вираз не стає кроком даних. */
const FILL_PROBLEM: Readonly<Record<FillProblem, { en: string; uk: string }>> =
  {
    noKey: {
      en: "its table has no single-column primary key, so the step cannot address rows",
      uk: "його таблиця не має одноколонкового первинного ключа, тож крок не адресує рядки",
    },
    syntax: {
      en: "it is not one plain scalar expression: it does not parse, names its output, takes a parameter or uses a form the step does not run",
      uk: "це не один простий скалярний вираз: він не розбирається, називає свій вивід, бере параметр чи має форму, якої крок не виконує",
    },
    subquery: {
      en: "it contains a subquery, a set operation or a CTE",
      uk: "він містить підзапит, операцію над множинами чи CTE",
    },
    aggregate: {
      en: "it calls an aggregate without OVER",
      uk: "він викликає агрегат без OVER",
    },
    foreignTable: {
      en: "it reads a table other than its own",
      uk: "він читає іншу таблицю, ніж свою",
    },
    multipleTargets: {
      en: "it has more than one value",
      uk: "він має більше одного значення",
    },
    multipleStatements: {
      en: "it contains more than one statement",
      uk: "він містить більше одного оператора",
    },
    setReturning: {
      en: "it calls a function that returns a set of rows",
      uk: "він викликає функцію, що повертає множину рядків",
    },
    volatile: {
      en: "it calls a function whose result changes from call to call, or reads transaction time in a repair of existing values",
      uk: "він викликає функцію, результат якої змінюється від виклику до виклику, або читає час транзакції в ремонті наявних значень",
    },
    unknownFunction: {
      en: "it calls a function that is not proven deterministic",
      uk: "він викликає функцію, детермінованість якої не доведено",
    },
    unqualifiedFunction: {
      en: "it calls a model function without its schema, and the step runs with search_path = pg_catalog, pg_temp",
      uk: "він викликає функцію моделі без схеми, а крок виконується з search_path = pg_catalog, pg_temp",
    },
    castToTime: {
      en: "a repair of existing values casts a computed value to a date or time type, which may read transaction time",
      uk: "ремонт наявних значень приводить обчислене значення до типу дати чи часу, а це може прочитати час транзакції",
    },
    specialTimeLiteral: {
      en: "a repair of existing values contains a string such as 'now' or 'today', which reads transaction time once it becomes a date or time",
      uk: "ремонт наявних значень містить рядок на кшталт 'now' чи 'today', який читає час транзакції, щойно стає датою чи часом",
    },
    nondeterministicWindow: {
      en: "its window is not ordered by the table key, so the order of rows is not deterministic",
      uk: "його вікно не впорядковане ключем таблиці, тож порядок рядків не детермінований",
    },
    unknownColumn: {
      en: "it names a column its table does not have",
      uk: "він називає колонку, якої в таблиці немає",
    },
  }

const fillProblem = (reason: unknown, locale: "en" | "uk"): string =>
  Object.hasOwn(FILL_PROBLEM, String(reason))
    ? FILL_PROBLEM[reason as FillProblem][locale]
    : String(reason)

const FIX_IDS = {
  en: "Run simetra fix to assign ids.",
  uk: "Виконайте simetra fix, щоб призначити id.",
}
const FIX_PHYSICAL_NAMES = {
  en: "Run simetra fix to assign physical names.",
  uk: "Виконайте simetra fix, щоб призначити фізичні імена.",
}

/**
 * Властивість, що заміщує клас дослівного SQL у модулі виду 1С (спека
 * промоції §9.4): підказка веде до рамки, а не до обходу через спільний файл.
 */
const KIND_MODULE_REPLACEMENT: Readonly<
  Record<string, { en: string; uk: string }>
> = {
  trigger: {
    en: "The service date and the row version are kept by the platform's row mechanics; for any other reaction declare an EventSubscription for the table's event and keep its handler as a function in the closed shell.",
    uk: "Службову дату й версію рядка тримає механіка платформи; для решти реакцій оголосіть EventSubscription на подію таблиці, а обробник залиште функцією в закритій оболонці.",
  },
  policy: {
    en: "Row access is declared, not written: a scoped table gets the tenant boundary policies <table>_scope_read, <table>_scope_insert, <table>_scope_update and <table>_scope_delete derived from the kind, roles give the read policies <table>_read_*, and publicRead on the object opens every row for reading, or with published only the rows marked published.",
    uk: "Доступ до рядків оголошується, а не пишеться: скоуплена таблиця отримує політики межі тенанта <table>_scope_read, <table>_scope_insert, <table>_scope_update і <table>_scope_delete, виведені з виду, ролі дають політики читання <table>_read_*, а publicRead об'єкта відкриває на читання всі рядки або, з published, лише опубліковані.",
  },
  grant: {
    en: "Privileges are derived, not written: on a kind's tables they come from the kind, EXECUTE on a scope set function and a subscription handler comes from the metadata, and EXECUTE on any other function comes from its TypeScript declaration (P4).",
    uk: "Привілеї виводяться, а не пишуться: на таблиці виду — з виду, EXECUTE на функцію множини скоупу й обробник підписки — з метаданих, а EXECUTE на решту функцій — з їхнього оголошення в TypeScript (П4).",
  },
  defaultPrivileges: {
    en: "Privileges on a kind's tables are derived from the kind.",
    uk: "Привілеї на таблиці виду виводяться з виду.",
  },
  comment: {
    en: "Use the description of the object or its attribute.",
    uk: "Використайте description об'єкта чи його реквізиту.",
  },
  view: {
    en: "Read models are virtual tables or read RPC functions in the closed shell.",
    uk: "Моделі читання — віртуальні таблиці або функції читання (RPC) у закритій оболонці.",
  },
  materializedView: {
    en: "Read models are virtual tables or read RPC functions in the closed shell.",
    uk: "Моделі читання — віртуальні таблиці або функції читання (RPC) у закритій оболонці.",
  },
  sequence: {
    en: "Use the numbering of the kind (number or code).",
    uk: "Використайте нумерацію виду (номер чи код).",
  },
  extension: {
    en: "Extensions belong to the database provider.",
    uk: "Розширення належать провайдеру бази.",
  },
  domain: {
    en: "Use the logical types of attributes and their properties.",
    uk: "Використайте логічні типи реквізитів та їхні властивості.",
  },
}
const KIND_MODULE_GENERAL = {
  en: "The .sql module of a kind object holds only closed forms: functions in the closed shell, row rules (ALTER TABLE <own table> ADD CONSTRAINT <name> CHECK (…)) and movement query blocks. Describe the rest with metadata properties of the object.",
  uk: "Модуль .sql об'єкта виду містить лише закриті форми: функції в закритій оболонці, правила рядка (ALTER TABLE <своя таблиця> ADD CONSTRAINT <ім'я> CHECK (…)) і блоки запиту рухів. Решту опишіть властивостями метаданих об'єкта.",
}

/** Тексти проблем закритої оболонки функції (`sql.closed-shell`). */
const CLOSED_SHELL_PROBLEM: Readonly<
  Record<string, { en: string; uk: string }>
> = {
  language: {
    en: "its language is not sql or plpgsql",
    uk: "її мова не sql і не plpgsql",
  },
  volatility: {
    en: "its volatility is not explicit",
    uk: "її волатильність не явна",
  },
  searchPath: {
    en: "it is SECURITY DEFINER without SET search_path = ''",
    uk: "вона SECURITY DEFINER без SET search_path = ''",
  },
  dynamicSql: {
    en: "its body runs dynamic SQL (EXECUTE, a dynamic cursor or RETURN QUERY EXECUTE)",
    uk: "її тіло виконує динамічний SQL (EXECUTE, динамічний курсор чи RETURN QUERY EXECUTE)",
  },
  body: {
    en: "its plpgsql body does not parse",
    uk: "її тіло plpgsql не розбирається",
  },
}
/**
 * Форми зміни захищеного налаштування сесії (`sql.command-context-write`):
 * мапа повна за типом форм, тож нова форма без тексту — помилка `tsc`.
 */
const COMMAND_CONTEXT_FORM: Readonly<
  Record<CommandContextWrite, { en: string; uk: string }>
> = {
  setConfig: {
    en: "set_config on a protected session setting",
    uk: "set_config на захищеному налаштуванні сесії",
  },
  setStatement: {
    en: "SET or RESET of a protected session setting or of the role",
    uk: "SET чи RESET захищеного налаштування сесії чи ролі",
  },
  functionOption: {
    en: "a SET function option on a protected session setting",
    uk: "опція функції SET на захищеному налаштуванні сесії",
  },
  nonLiteral: {
    en: "set_config with a name that is not a literal, an aggregate over set_config included",
    uk: "set_config з ім'ям, що не є літералом, зокрема агрегат над set_config",
  },
  settingsTable: {
    en: "a write to pg_settings or a view over it",
    uk: "запис у pg_settings чи подання над ним",
  },
  dynamicText: {
    en: "a call of a function that executes SQL text (query_to_xml, ts_stat, dblink, cron.schedule and the like)",
    uk: "виклик функції, що виконує текст SQL (query_to_xml, ts_stat, dblink, cron.schedule тощо)",
  },
}
const commandContextForm = (form: unknown) =>
  COMMAND_CONTEXT_FORM[String(form) as CommandContextWrite] as
    { en: string; uk: string } | undefined
/**
 * Що прибрати з боргової одиниці (`docs/architecture/application-sql.md`
 * «`search_path` і динамічний текст»): на прийомі реальної бази це перша
 * зустріч споживача з правилом, тож текст називає оператор чи ім'я
 * налаштування, коли воно відоме, а не лише форму.
 */
function debtRemoval(p: DiagnosticParams, locale: Locale): string {
  const setting = p.setting === undefined ? undefined : String(p.setting)
  if (p.form === "settingsTable") {
    return {
      en: "the write to pg_settings or to a view over it",
      uk: "запис у pg_settings чи в подання над ним",
    }[locale]
  }
  if (setting === "*") {
    return { en: "the RESET ALL statement", uk: "оператор RESET ALL" }[locale]
  }
  if (setting !== undefined) {
    if (p.form === "setConfig") return `set_config('${setting}', …)`
    if (p.form === "setStatement") {
      return {
        en: `SET or RESET of ${setting}`,
        uk: `SET чи RESET ${setting}`,
      }[locale]
    }
    if (p.form === "functionOption") {
      return {
        en: `the SET ${setting} function option`,
        uk: `опцію функції SET ${setting}`,
      }[locale]
    }
  }
  return commandContextForm(p.form)?.[locale] ?? String(p.form)
}
const COMMAND_CONTEXT_HINT = {
  en: "Only the platform sets the command context (simetra.*), the request claims (request.jwt.*), the role and session_replication_role. Application SQL runs in the middle of a command statement, so a changed setting would leak into the policies of the following rows: do not change them with set_config, SET or RESET (SET ROLE and SET SESSION AUTHORIZATION included), a SET function option (ALTER FUNCTION included), a write to pg_settings or a view over it, an aggregate over set_config or a literal EXECUTE, and do not call a function that executes SQL text, since what it runs is not known statically. This holds for every application SQL unit: functions, views, domains, policies and aggregates.",
  uk: "Контекст команди (simetra.*), claims запиту (request.jwt.*), роль і session_replication_role ставить лише платформа. SQL застосунку виконується посеред оператора команди, тож змінене налаштування потрапило б у політики наступних рядків: не змінюйте їх через set_config, SET чи RESET (зокрема SET ROLE і SET SESSION AUTHORIZATION), опцію функції SET (зокрема ALTER FUNCTION), запис у pg_settings чи подання над ним, агрегат над set_config чи літеральний EXECUTE і не кличте функцію, що виконує текст SQL: що вона виконає, статично не відомо. Це стосується кожної одиниці SQL застосунку: функцій, подань, доменів, політик і агрегатів.",
}
const DEBT_PLATFORM_WRITE_HINT = {
  en: "Verbatim SQL debt (of an adopted table or of a shared sql/ file) may stay, but it must not write the platform settings (simetra.*): they carry the command context and the rights maintenance mode, which only the platform sets, and the RESET ALL statement and a write to pg_settings reset them too. Nor may it set session_replication_role: replica disables the platform triggers, in a pooled session for other commands too. Remove the named statement from the debt unit; if the behaviour is needed, convert the unit: express it through metadata (a kind property, an EventSubscription) or as a function in the closed shell.",
  uk: "Борг дослівного SQL (прийнятої таблиці чи спільного файлу sql/) може лишатися, але не пише налаштувань платформи (simetra.*): вони несуть контекст команди й режим обслуговування прав, які ставить лише платформа, а оператор RESET ALL і запис у pg_settings скидають і їх. Не ставить він і session_replication_role: replica вимикає тригери платформи, у сесії пулу — і для чужих команд. Приберіть названий оператор з боргової одиниці; якщо поведінка потрібна, конвертуйте одиницю: виразіть її метаданими (властивість виду, EventSubscription) або функцією в закритій оболонці.",
}
/**
 * `set_config` з обчисленою назвою в боргу: вихід — літерал, а не прибраний
 * оператор, тож у цієї форми свій текст.
 */
const debtNonLiteral = (p: DiagnosticParams) =>
  p.unit === "debt" && p.form === "nonLiteral"
const DEBT_NON_LITERAL_HINT = {
  en: "The compiler cannot see which setting a computed name changes, and debt SQL must not write the platform settings (simetra.*). Replace the name with a literal: set_config('<setting>', <value>, true); if the name is chosen from several, write one call with a literal per setting.",
  uk: "Компілятор не бачить, яке налаштування змінює обчислена назва, а борговий SQL не пише налаштувань платформи (simetra.*). Замініть назву літералом: set_config('<налаштування>', <значення>, true); коли назву обирають з кількох, напишіть окремий виклик із літералом на кожне налаштування.",
}
/**
 * Конструкція SQL голови поза межею (`sql.head-not-allowed`): мапа повна за
 * типом, тож нова конструкція без тексту — помилка `tsc`.
 */
const HEAD_CONSTRUCT: Readonly<
  Record<HeadConstruct, { en: string; uk: string }>
> = {
  language: {
    en: "a function in a language other than LANGUAGE sql",
    uk: "функція мовою, іншою за LANGUAGE sql",
  },
  searchPath: {
    en: "a function without SET search_path = ''",
    uk: "функція без SET search_path = ''",
  },
  setting: {
    en: "session state: a SET option of a function other than search_path, current_setting of a name other than an exact allowed literal (request.jwt.claims), or the session time zone (current_date, localtime, localtimestamp, a conversion to date, time or timestamp without AT TIME ZONE '<zone>')",
    uk: "стан сесії: опція SET функції, інша за search_path, current_setting з назвою, іншою за точний дозволений літерал (request.jwt.claims), чи часова зона сесії (current_date, localtime, localtimestamp, перетворення в date, time чи timestamp без AT TIME ZONE '<зона>')",
  },
  sqlBody: {
    en: "a SQL-standard body (BEGIN ATOMIC, RETURN), which binds names with the search_path of the creating session",
    uk: "тіло стандарту SQL (BEGIN ATOMIC, RETURN), що зв'язує імена з search_path сесії, яка його створює",
  },
  query: {
    en: "a body that is not one SELECT, or a SELECT with INTO, FOR UPDATE or a data-modifying WITH",
    uk: "тіло, що не є одним SELECT, чи SELECT з INTO, FOR UPDATE або WITH, що змінює дані",
  },
  statement: {
    en: "a statement outside the list a subscription handler may run",
    uk: "оператор поза переліком, який може виконувати обробник підписки",
  },
  call: {
    en: "a call of a function outside the allowlist",
    uk: "виклик функції поза дозвільним переліком",
  },
  relation: {
    en: "a relation that is not a table of a kind, an adopted table or a view of the model",
    uk: "відношення, що не є таблицею виду, прийнятою таблицею чи поданням моделі",
  },
  unqualified: {
    en: "a name without a schema where it binds by the session search_path",
    uk: "ім'я без схеми там, де воно зв'язується за search_path сесії",
  },
  operator: {
    en: "an operator qualified by a schema other than pg_catalog",
    uk: "оператор, кваліфікований схемою, іншою за pg_catalog",
  },
  unread: {
    en: "a part of the body the compiler could not read",
    uk: "частина тіла, яку компілятор не прочитав",
  },
}
const headConstruct = (construct: unknown) =>
  HEAD_CONSTRUCT[String(construct) as HeadConstruct] as
    { en: string; uk: string } | undefined
/**
 * Форми `sql.definer-reads-rls` (платформна спека §6.7): чим одиниця читає від
 * імені власника, хто може її викликати чи читати і як це виправити.
 * Тип за формою робить перелік вичерпним.
 */
const DEFINER_READS: Readonly<
  Record<
    DefinerReadsForm,
    {
      subject: { en: Text; uk: Text }
      /** Займенник підмета в українському тексті: рід одиниці. */
      pronoun: string
      hint: { en: string; uk: string }
    }
  >
> = {
  function: {
    subject: {
      en: (p) =>
        `Function ${p.object} at line ${p.line} runs as its owner (SECURITY DEFINER), ${p.roles} may have EXECUTE on it`,
      uk: (p) =>
        `Функція ${p.object} у рядку ${p.line} виконується від імені власника (SECURITY DEFINER), EXECUTE на неї можуть мати ${p.roles}`,
    },
    pronoun: "вона",
    hint: {
      en: "A function that runs as its owner reads rows the caller's rights do not open (an RPC past RLS): check the caller's membership or rights inside the function, make it SECURITY INVOKER so the policies apply, or revoke EXECUTE from PUBLIC and from each API role when no API caller needs it. The compiler does not see the owner of the function, so a function whose owner is subject to row-level security is flagged too.",
      uk: "Функція, що виконується від імені власника, читає рядки, яких права викликача не відкривають (RPC читання повз RLS): перевірте членство чи права викликача в самій функції, зробіть її SECURITY INVOKER, щоб діяли політики, або відкличте EXECUTE від PUBLIC і від кожної ролі API, якщо жодному викликачеві через API вона не потрібна. Власника функції компілятор не бачить, тож позначено й функцію, власник якої підлягає RLS.",
    },
  },
  view: {
    subject: {
      en: (p) =>
        `View ${p.object} at line ${p.line} runs as its owner (no security_invoker), ${p.roles} may have SELECT on it`,
      uk: (p) =>
        `Подання ${p.object} у рядку ${p.line} виконується від імені власника (без security_invoker), SELECT на нього можуть мати ${p.roles}`,
    },
    pronoun: "воно",
    hint: {
      en: "A view without security_invoker reads its tables as its owner, so the caller's policies do not apply: add WITH (security_invoker = true) to CREATE VIEW, filter the rows by the rights functions inside the view, or revoke SELECT from PUBLIC and from each API role. Only CREATE VIEW sets the option: a separate ALTER VIEW is not accepted in .sql files.",
      uk: "Подання без security_invoker читає свої таблиці від імені власника, тож політики викликача не діють: додайте WITH (security_invoker = true) до CREATE VIEW, фільтруйте рядки функціями прав у самому поданні або відкличте SELECT від PUBLIC і від кожної ролі API. Опцію задає лише CREATE VIEW: окремий ALTER VIEW у файлах .sql не приймається.",
    },
  },
  materializedView: {
    subject: {
      en: (p) =>
        `Materialized view ${p.object} at line ${p.line} stores the rows its owner read, ${p.roles} may have SELECT on it`,
      uk: (p) =>
        `Матеріалізоване подання ${p.object} у рядку ${p.line} зберігає рядки, прочитані власником, SELECT на нього можуть мати ${p.roles}`,
    },
    pronoun: "воно",
    hint: {
      en: "A materialized view keeps the rows its owner read at REFRESH, and row-level security does not apply when it is read: revoke SELECT from PUBLIC and from each API role, or replace it with a view WITH (security_invoker = true).",
      uk: "Матеріалізоване подання зберігає рядки, які власник прочитав під час REFRESH, і RLS під час читання з нього не діє: відкличте SELECT від PUBLIC і від кожної ролі API або замініть його поданням WITH (security_invoker = true).",
    },
  },
}
const definerReads = (form: unknown) =>
  DEFINER_READS[String(form) as DefinerReadsForm] ?? DEFINER_READS.function

/** Що читає одиниця `sql.definer-reads-rls`: таблиці під RLS. */
function definerReadsWhat(p: DiagnosticParams, locale: Locale): string {
  const it = definerReads(p.form).pronoun
  return {
    en: `and it reads tables under row-level security past the caller's rights: ${p.tables}`,
    uk: `і ${it} читає таблиці під RLS повз права викликача: ${p.tables}`,
  }[locale]
}

/** Причини виходу функції множини скоупу за закриту форму. */
const SET_FUNCTION_REASON: Readonly<
  Record<string, { en: string; uk: string }>
> = {
  language: { en: "its language is not sql", uk: "її мова не sql" },
  security: {
    en: "it is not SECURITY DEFINER",
    uk: "вона не SECURITY DEFINER",
  },
  searchPath: {
    en: "it has no SET search_path = ''",
    uk: "вона без SET search_path = ''",
  },
}
/**
 * Причини `sql.policy-helper-correlated` (спека декларацій функцій §5.8):
 * порушена умова — перше речення повідомлення, виправлення — підказка, і
 * підказка несе лише виправлення названих причин.
 */
const POLICY_FUNCTION_REASON: Readonly<
  Record<PolicyFunctionReason, { en: string; uk: string }>
> = {
  parameters: { en: "it takes parameters", uk: "вона приймає параметри" },
  language: { en: "its language is not sql", uk: "її мова не sql" },
  volatility: { en: "it is not STABLE", uk: "вона не STABLE" },
  returns: {
    en: "it does not return SETOF uuid",
    uk: "вона не повертає SETOF uuid",
  },
  openSchema: {
    en: "its schema is not closed, so a role could reach the function past row level security",
    uk: "її схема не закрита, тож роль могла б дістатися функції повз захист рядків",
  },
  checkOwnKey: {
    en: "a calling policy checks a new row (its WITH CHECK, or USING of FOR ALL or FOR UPDATE without WITH CHECK) with the function over a column that identifies the row of its own table (the primary key, or a column of a composite or missing primary key or a unique column, when it is in no foreign key) or in a form the compiler does not recognize, but the set holds no key of a new row and for UPDATE sees only the old row",
    uk: "політика-викликач перевіряє новий рядок (її WITH CHECK чи USING у FOR ALL або FOR UPDATE без WITH CHECK) функцією над колонкою, що називає рядок власної таблиці (первинний ключ, а також колонка складеного чи відсутнього первинного ключа або унікальна колонка, якщо вона не входить у зовнішній ключ), або у формі, якої компілятор не розпізнав, але в множині немає ключа нового рядка, а для UPDATE вона бачить лише старий рядок",
  },
  policyRoles: {
    en: "a calling policy names in TO PUBLIC, CURRENT_USER, a role without a session or a platform, provider or predefined role outside the purposes",
    uk: "політика-викликач називає в TO PUBLIC, CURRENT_USER, роль без сесії або роль платформи, провайдера чи передвизначену роль поза призначеннями",
  },
}

/** Одна форма на причини `parameters`, `language`, `volatility` і `returns`. */
const POLICY_FUNCTION_SHAPE = {
  en: `A policy function is one set of keys that the query computes once, not a test of a row: it takes no parameters and is RETURNS SETOF uuid, LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS}, in a closed schema. Call it as <column> IN (SELECT <schema>.f()).`,
  uk: `Функція політики — одна множина ключів, яку запит обчислює один раз, а не перевірка рядка: вона не має параметрів і є RETURNS SETOF uuid, LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS}, у закритій схемі. Кличте її як <колонка> IN (SELECT <схема>.f()).`,
}

const POLICY_FUNCTION_FIX: Readonly<
  Record<PolicyFunctionReason, { en: string; uk: string }>
> = {
  parameters: POLICY_FUNCTION_SHAPE,
  language: POLICY_FUNCTION_SHAPE,
  volatility: POLICY_FUNCTION_SHAPE,
  returns: POLICY_FUNCTION_SHAPE,
  openSchema: {
    en: "Move the function to a closed schema: not public, no role but the owner has USAGE on it or needs it, and it holds no function named in the metadata. A schema is opened by a grant of USAGE on it, also through ALTER DEFAULT PRIVILEGES ... ON SCHEMAS, by a grant to another role on a table, view, sequence, type or function in it, by a table of a kind, by a function declared with callers and by a function named in the metadata (the set function of a scope kind, the values function of a dimension, the handler of a subscription). To move the function: put its CREATE FUNCTION <schema>.f() into sql/<schema>/, call it as <column> IN (SELECT <schema>.f()) in every policy and by the new name in every other policy function, remove its verbatim GRANT and REVOKE (the platform derives EXECUTE from TO of the policies) and drop its old identity from sql-debt.json with simetra fix. Grant nobody USAGE on the new schema.",
    uk: "Перенесіть функцію в закриту схему: не public, жодна роль, крім власника, не має на неї USAGE і не потребує його, і в ній немає функцій, названих у метаданих. Схему відкриває грант USAGE на неї, зокрема через ALTER DEFAULT PRIVILEGES ... ON SCHEMAS, грант іншій ролі на таблицю, подання, послідовність, тип чи функцію в ній, таблиця виду, функція, задекларована з викликачами, і функція, названа в метаданих (функція множини виду скоупу, функція значень виміру, обробник підписки). Щоб перенести функцію: покладіть її CREATE FUNCTION <схема>.f() у sql/<схема>/, кличте її як <колонка> IN (SELECT <схема>.f()) у кожній політиці й за новим ім'ям у кожній іншій функції політики, приберіть її дослівні GRANT і REVOKE (EXECUTE платформа виводить з TO політик) і вилучіть стару ідентичність із sql-debt.json через simetra fix. USAGE на нову схему не давайте нікому.",
  },
  checkOwnKey: {
    en: "If such a column names the tenant and is not the whole primary key, declare a foreign key on it; in an explicit WITH CHECK call the function only as an atom over another column of the policy table, <reference column> IN (SELECT <schema>.g()), or, in a table without a reference column, write a check without a policy function that binds the row to the actor, such as <owner column> = <actor function>, never a constant.",
    uk: "Якщо така колонка називає тенанта й не є всім первинним ключем, оголосіть на ній зовнішній ключ; у явному WITH CHECK кличте функцію лише атомом над іншою колонкою таблиці політики, <носій посилання> IN (SELECT <схема>.g()), а в таблиці без носія посилання пишіть перевірку без функції політики, що прив'язує рядок до актора, наприклад <колонка власника> = <функція актора>, ніколи не константою.",
  },
  policyRoles: {
    en: "Name in TO only roles of the user or command purposes or named external roles (a Supabase name such as authenticated is not external: rename the role).",
    uk: "Називайте в TO лише ролі призначень user чи command або іменовані зовнішні ролі (ім'я Supabase на зразок authenticated зовнішнім не є: перейменуйте роль).",
  },
}

const POLICY_FUNCTION_ALTERNATIVE = {
  en: "When the function answers with the scopes of the actor (tenants, teams), it can instead become the set function of a scope kind. Only the platform calls a set function, so the policies then call simetra.rights_scope_set('<id>'::uuid) with the id of the kind. While they still call the function directly, adding the scope kind is refused, and the refusal prints the id and the replacements.",
  uk: "Коли функція відповідає скоупами актора (тенанти, команди), вона може натомість стати функцією множини виду скоупу. Функцію множини кличе лише платформа, тож політики тоді кличуть simetra.rights_scope_set('<id>'::uuid) з id виду. Поки вони кличуть функцію напряму, додати вид скоупу буде відмовлено, і відмова надрукує id та заміни.",
}

/** Виправлення кожної причини функції по разу, далі — інший вихід. */
function policyFunctionHint(p: DiagnosticParams, locale: Locale): string {
  const fixes = [String(p.reason), ...String(p.also ?? "").split(",")].flatMap(
    (r) =>
      Object.hasOwn(POLICY_FUNCTION_FIX, r)
        ? [POLICY_FUNCTION_FIX[r as PolicyFunctionReason][locale]]
        : []
  )
  return [...new Set(fixes), POLICY_FUNCTION_ALTERNATIVE[locale]].join(" ")
}

/** Вихід, коли функцію збігло голе ім'я, а автор мав на увазі інше. */
const BARE_NAME = {
  builtin: {
    en: (name: unknown) =>
      `This name has no schema: write pg_catalog.${name} if you mean the builtin. `,
    uk: (name: unknown) =>
      `Ім'я тут без схеми: напишіть pg_catalog.${name}, якщо йдеться про вбудовану. `,
  },
  attribute: {
    en: (name: unknown) =>
      `Postgres reads x.${name} as a column and also as the call ${name}(x). If you mean the column, rename the function, or give a caller that is a function with a text body SET search_path = ''. `,
    uk: (name: unknown) =>
      `Postgres читає x.${name} і як колонку, і як виклик ${name}(x). Якщо йдеться про колонку, перейменуйте функцію або дайте викликачеві, коли він функція з рядковим тілом, SET search_path = ''. `,
  },
}

/** Вихід для хибного збігу запису `x.f` з функцією. */
const calledAttribute = {
  en: (name: unknown) =>
    name === undefined
      ? ""
      : `Postgres reads x.${name} as a column and also as the call ${name}(x). If you mean the column, rename it or its alias. If you mean the call: `,
  uk: (name: unknown) =>
    name === undefined
      ? ""
      : `Postgres читає x.${name} і як колонку, і як виклик ${name}(x). Якщо йдеться про колонку, перейменуйте її або її псевдонім. Якщо йдеться про виклик: `,
}

/**
 * Функцію множини впізнають за схемою та іменем, без аргументів: виклик її
 * перевантаження відмовлено так само, а заміна з підказки змінила б його зміст
 * (спека декларацій функцій §5.8).
 */
const SET_FUNCTION_OVERLOAD = {
  en: (call: unknown) =>
    `If this call passes arguments, it means an overload of ${call}, not the function itself: give the overload another name and call it by that name. Otherwise: `,
  uk: (call: unknown) =>
    `Якщо цей виклик передає аргументи, він кличе перевантаження ${call}, а не саму функцію: дайте перевантаженню інше ім'я і кличте за ним. Інакше: `,
}

const ROW_RULE_GRAMMAR = {
  en: "A row rule combines with AND, OR, NOT and parentheses the atoms <column> IS [NOT] NULL, <column> = or <> <literal>, <column> [NOT] IN (<literals>), <column> <op> <column> of the same type and num_nonnulls(<columns>) <op> <integer>, where <op> is =, <>, <, <=, > or >=; columns are unqualified columns of the table, without casts, other functions or subqueries; emptiness is checked with IS [NOT] NULL, never with a NULL literal.",
  uk: "Правило рядка поєднує через AND, OR, NOT і дужки атоми <колонка> IS [NOT] NULL, <колонка> = чи <> <літерал>, <колонка> [NOT] IN (<літерали>), <колонка> <оп> <колонка> одного типу й num_nonnulls(<колонки>) <оп> <ціле>, де <оп> — =, <>, <, <=, > чи >=; колонки — некваліфіковані колонки таблиці, без приведень, інших функцій і підзапитів; порожнечу перевіряє IS [NOT] NULL, а не літерал NULL.",
}

const CLOSED_SHELL_HINT = {
  en: "A function in the closed shell is LANGUAGE sql or plpgsql, states IMMUTABLE, STABLE or VOLATILE, and a SECURITY DEFINER function sets search_path = '' and qualifies names with their schema. A plpgsql body parses and runs no dynamic SQL.",
  uk: "Функція в закритій оболонці — LANGUAGE sql чи plpgsql, явно вказує IMMUTABLE, STABLE чи VOLATILE, а функція SECURITY DEFINER задає search_path = '' і кваліфікує імена схемою. Тіло plpgsql розбирається і не виконує динамічний SQL.",
}

/** Каталог Postgres простору імен `sql.namespace-conflict`. */
function catalogOf(space: string | number | undefined): string {
  return space === "proc" ? "pg_proc" : space === "rel" ? "pg_class" : "pg_type"
}

/**
 * Що відкриває запис у таблицю-виняток знімка (`rights.snapshot-exempt-writer`):
 * грант, подання чи функція `SECURITY DEFINER`.
 */
function exemptWriter(p: DiagnosticParams): { en: string; uk: string } {
  switch (p.form) {
    case "grant":
      return {
        en: `The grant at line ${p.line} (${p.detail})`,
        uk: `Грант у рядку ${p.line} (${p.detail})`,
      }
    case "view":
      return {
        en: `A write grant on view ${p.object} without security_invoker at line ${p.line}`,
        uk: `Грант запису на подання ${p.object} без security_invoker у рядку ${p.line}`,
      }
    case "trigger":
      return {
        en: `SECURITY DEFINER trigger function ${p.object} attached to a table`,
        uk: `Тригерна функція SECURITY DEFINER ${p.object}, причеплена до таблиці,`,
      }
    default:
      return {
        en: `SECURITY DEFINER function ${p.object} executable by the command role`,
        uk: `Функція SECURITY DEFINER ${p.object}, яку може виконати роль команд,`,
      }
  }
}

function exemptWriterHint(p: DiagnosticParams): { en: string; uk: string } {
  const why = {
    en: "A command takes the rights of its actor at the start of its transaction, and an adopted table gets no platform trigger.",
    uk: "Команда бере права свого актора на початок транзакції, а на прийняту таблицю платформа тригерів не ставить.",
  }
  switch (p.form) {
    case "grant":
      return {
        en: `${why.en} Remove this grant of ${p.table} to PUBLIC or simetra_command.`,
        uk: `${why.uk} Приберіть цей грант на ${p.table} для PUBLIC чи simetra_command.`,
      }
    case "view":
      return {
        en: `${why.en} Remove the write grant on ${p.object} or create the view WITH (security_invoker = true).`,
        uk: `${why.uk} Приберіть грант запису на ${p.object} або створіть подання WITH (security_invoker = true).`,
      }
    case "trigger":
      return {
        en: `${why.en} Remove the trigger that runs ${p.object} or drop SECURITY DEFINER from it.`,
        uk: `${why.uk} Приберіть тригер, що запускає ${p.object}, або зніміть з неї SECURITY DEFINER.`,
      }
    default:
      return {
        en: `${why.en} Add REVOKE EXECUTE ON FUNCTION ${p.object}(…) FROM PUBLIC, grant it to no command role, or drop SECURITY DEFINER.`,
        uk: `${why.uk} Додайте REVOKE EXECUTE ON FUNCTION ${p.object}(…) FROM PUBLIC, не давайте її ролі команд або зніміть SECURITY DEFINER.`,
      }
  }
}

/**
 * Текст `sql.kind-table-verbatim` за формою шляху запису (Правило 1,
 * `docs/architecture/application-sql.md` «Шляхи запису»).
 */
function kindTableVerbatim(p: Record<string, unknown>): {
  en: string
  uk: string
} {
  const platform = String(p.table).startsWith(`${PLATFORM_SCHEMA}.`)
  // Політика й тригер стоять і на джерелі ідентичностей провайдера, яке не є
  // таблицею виду: текст називає його.
  const identity =
    `${PROVIDER_IDENTITY_SOURCES.table.schema}.${PROVIDER_IDENTITY_SOURCES.table.name}` ===
    p.table
  const noun = platform
    ? {
        en: "a table of the platform schema",
        uk: "таблицею схеми платформи",
        ukOn: "таблиці схеми платформи",
      }
    : identity
      ? {
          en: "the identity source of the database provider",
          uk: "джерелом ідентичностей провайдера бази",
          ukOn: "джерелі ідентичностей провайдера бази",
        }
      : {
          en: "a table of a kind",
          uk: "таблицею виду",
          ukOn: "таблиці виду",
        }
  switch (p.form) {
    case "functionBody":
      return {
        en: `Function ${p.function} at line ${p.line} runs ${p.statement} on ${p.table}, ${noun.en}`,
        uk: `Функція ${p.function} у рядку ${p.line} виконує ${p.statement} над ${p.table} — ${noun.uk}`,
      }
    case "sequence": {
      const subject = {
        en:
          p.function === undefined
            ? `Unit ${p.identity}`
            : `Function ${p.function}`,
        uk:
          p.function === undefined
            ? `Одиниця ${p.identity}`
            : `Функція ${p.function}`,
      }
      // Ім'я без схеми може бути й власною послідовністю: текст не каже
      // «платформи», причину й виправлення дає примітка `UNQUALIFIED_NOTE`.
      return {
        en:
          p.table === "*"
            ? `${subject.en} at line ${p.line} calls ${p.statement} with an argument that is not a literal, so the sequence it changes is unknown`
            : p.unqualified === "yes"
              ? `${subject.en} at line ${p.line} calls ${p.statement} on the sequence ${p.table}`
              : `${subject.en} at line ${p.line} calls ${p.statement} on ${p.table}, a sequence of the platform`,
        uk:
          p.table === "*"
            ? `${subject.uk} у рядку ${p.line} викликає ${p.statement} з нелітеральним аргументом, тож змінювана послідовність невідома`
            : p.unqualified === "yes"
              ? `${subject.uk} у рядку ${p.line} викликає ${p.statement} над послідовністю ${p.table}`
              : `${subject.uk} у рядку ${p.line} викликає ${p.statement} над ${p.table} — послідовністю платформи`,
      }
    }
    case "view":
      return {
        en: `View ${p.identity} at line ${p.line} writes ${p.table}, a table of a kind or of the platform, for ${p.roles}`,
        uk: `Подання ${p.identity} у рядку ${p.line} пише ${p.table} — таблицю виду чи платформи — для ${p.roles}`,
      }
    case "grant":
      return {
        en: `Grant ${p.identity} at line ${p.line} gives ${p.roles} write access to ${p.table}`,
        uk: `Грант ${p.identity} у рядку ${p.line} відкриває ${p.roles} запис у ${p.table}`,
      }
    case "defaultPrivileges":
      return {
        en: `Default privileges ${p.identity} at line ${p.line} grant privileges on objects the platform creates (${p.table}) to ${p.roles}`,
        uk: `Типові привілеї ${p.identity} у рядку ${p.line} дають привілеї на об'єкти, які створює платформа (${p.table}), ролям ${p.roles}`,
      }
    default:
      return {
        en: `Verbatim ${p.form === "trigger" ? "trigger" : "policy"} ${p.identity} at line ${p.line} is on ${p.table}, ${noun.en}`,
        uk: `${p.form === "trigger" ? "Дослівний тригер" : "Дослівна політика"} ${p.identity} у рядку ${p.line} стоїть на ${p.table} — ${noun.ukOn}`,
      }
  }
}

/**
 * Ціль з імені без схеми: рендер не задає `search_path`, тож ім'я судиться за
 * всіма схемами (fail-closed), а кваліфікація власною схемою знімає відмову.
 */
const UNQUALIFIED_NOTE = {
  message: {
    en: " (the name has no schema, so it is resolved fail-closed)",
    uk: " (ім'я без схеми, тож його розв'язано fail-closed)",
  },
  hint: {
    en: " If you meant an object of your own schema, qualify the name with that schema and the refusal goes away.",
    uk: " Якщо йдеться про об'єкт вашої схеми, кваліфікуйте ім'я цією схемою — відмова зникне.",
  },
}

function kindTableVerbatimHint(p: Record<string, unknown>): {
  en: string
  uk: string
} {
  switch (p.form) {
    case "functionBody":
      return {
        en: "Only the platform writes a table of a kind: the command core, the posting shell and the platform's triggers. INSERT, UPDATE, DELETE or MERGE by application SQL, also through a view of the model or in the text of a literal EXECUTE, would change its rows past the rights, the movements and the checks of a command, so such a function is never SQL debt and sql-debt.json cannot list it. The same holds for the identity table of the database provider and for every table of the platform schema simetra: its apply state, receipts and signal queue change only through the platform. Reading and locking the rows (SELECT, SELECT … FOR UPDATE, LOCK) stays allowed. Run the change as a command of the object, or write it in a TypeScript hook.",
        uk: "Таблицю виду пише лише платформа: ядро команд, оболонка проведення й тригери платформи. INSERT, UPDATE, DELETE чи MERGE з SQL застосунку, зокрема через подання моделі чи в тексті літерального EXECUTE, змінили б її рядки повз права, рухи й перевірки команди, тож така функція ніколи не є боргом дослівного SQL, і sql-debt.json її не перелічує. Те саме стосується таблиці ідентичностей провайдера бази й кожної таблиці схеми платформи simetra: її стан застосування, квитанції й черга сигналів змінюються лише через платформу. Читати й блокувати рядки (SELECT, SELECT … FOR UPDATE, LOCK) дозволено. Виконайте зміну командою об'єкта або запишіть її в TypeScript-хуку.",
      }
    case "sequence":
      return {
        en: "setval and nextval change a sequence even from a read-only looking body, and a SECURITY DEFINER function does it as the owner. Sequences of the platform change only through the platform, and a sequence name without a schema, in setval, nextval or currval, may resolve into the platform schema by the search path of the session. Name only the sequences of your own, with a literal qualified by their schema.",
        uk: "setval і nextval змінюють послідовність навіть із тіла, що виглядає читанням, а функція SECURITY DEFINER робить це від імені власника. Послідовності платформи змінює лише платформа, а ім'я послідовності без схеми в setval, nextval чи currval може розв'язатися в схему платформи за шляхом пошуку сесії. Називайте лише власні послідовності — літералом, кваліфікованим їхньою схемою.",
      }
    case "view":
      return {
        en: "Postgres rewrites a write into an updatable view onto its base table with the privileges of the view owner, so the roles that can write the view write the table past the rights of a command. Add security_invoker = true to the view, or revoke INSERT, UPDATE and DELETE on it from the roles of the API.",
        uk: "Postgres переписує запис в автооновлюване подання на базову таблицю з правами власника подання, тож ролі, що можуть писати в подання, пишуть таблицю повз права команди. Додайте до подання security_invoker = true або відкличте INSERT, UPDATE і DELETE на ньому в ролей API.",
      }
    case "grant":
      return {
        en: "Roles other than the owner get privileges on objects of the platform only from the generator. Remove the grant: the platform writes the table through the command core.",
        uk: "Ролі, крім власника, отримують привілеї на об'єкти платформи лише від генератора. Приберіть грант: таблицю пише платформа через ядро команд.",
      }
    case "defaultPrivileges":
      return {
        en: "Default privileges reach objects the platform creates later, and the platform owns their ACL. Remove the statement; only the roles of the API may be named in a schema-wide statement without a grant option, and a global one is never allowed. A REVOKE form is allowed.",
        uk: "Типові привілеї діють на об'єкти, які платформа створює пізніше, а їхній ACL належить платформі. Приберіть оператор; у схемному операторі без права передачі можна називати лише ролі API, глобальний не дозволено ніколи. Форма REVOKE дозволена.",
      }
    default:
      return {
        en: `Only the platform attaches policies and triggers to a table of a kind, in any .sql file: a hand-written one would open rows past the rights or act inside every command. On the identity source of the provider only an AFTER trigger is allowed. Such a statement is never SQL debt, so sql-debt.json cannot list it. ${(KIND_MODULE_REPLACEMENT[String(p.form)] ?? KIND_MODULE_GENERAL).en}`,
        uk: `Політики й тригери на таблицю виду ставить лише платформа, у будь-якому файлі .sql: написані вручну відкрили б рядки повз права чи діяли б усередині кожної команди. На джерелі ідентичностей провайдера дозволено лише тригер AFTER. Такий оператор ніколи не є боргом дослівного SQL, тож sql-debt.json його не перелічує. ${(KIND_MODULE_REPLACEMENT[String(p.form)] ?? KIND_MODULE_GENERAL).uk}`,
      }
  }
}

/** Що перевищило межу звіту, за ключем місця (`report.limits`). */
const LIMITED_MEMBERS: Readonly<
  Record<"en" | "uk", Readonly<Record<string, string>>>
> = {
  en: {
    parts: "parts",
    rows: "branches of rows",
    cols: "branches of columns",
    field: "fields one inside another",
    measures: "measures",
    order: "order members",
    aggregates: "different aggregates",
  },
  uk: {
    parts: "частин",
    rows: "гілок рядків",
    cols: "гілок колонок",
    field: "полів одне в одному",
    measures: "показників",
    order: "членів order",
    aggregates: "різних агрегатів",
  },
}

/**
 * Каталог текстів за кодом правила (спека П2 §8.4): англійські обов'язкові,
 * українські стоять поруч в одному записі. Тип `Record<RuleCode, …>` робить
 * каталог вичерпним: нове правило без обох текстів не пройде typecheck.
 */
export const MESSAGES: Readonly<Record<RuleCode, MessageEntry>> = {
  // --- Перевірки схем T0 (issue з `params.rule`) ---
  "type.length-required": {
    en: () => "String type requires length",
    uk: () => "Тип String вимагає length",
  },
  "type.length-not-allowed": {
    en: () => "Only String type accepts length",
    uk: () => "Лише тип String приймає length",
  },
  "type.precision-not-allowed": {
    en: () => "Only Numeric type accepts precision",
    uk: () => "Лише тип Numeric приймає precision",
  },
  "type.scale-requires-precision": {
    en: () => "Scale requires precision",
    uk: () => "scale вимагає precision",
  },
  "type.ref-target-required": {
    en: () => "Ref type requires either ref or allowedTypes",
    uk: () => "Тип Ref вимагає ref або allowedTypes",
  },
  "type.ref-exclusive": {
    en: () => "ref and allowedTypes are mutually exclusive",
    uk: () => "ref і allowedTypes взаємовиключні",
  },
  "type.ref-not-allowed": {
    en: (p) => `Only Ref type accepts ${p.field}`,
    uk: (p) => `Лише тип Ref приймає ${p.field}`,
  },
  "type.unique-ignore-case-type": {
    en: () => 'unique "ignoreCase" applies only to a scalar String or Text',
    uk: () =>
      'unique "ignoreCase" застосовується лише до скалярних String і Text',
    hint: {
      en: "Use unique: true for other types, or change the type.",
      uk: "Для інших типів вжийте unique: true або змініть тип.",
    },
  },
  "attribute.unique-within-requires-unique": {
    en: () => "uniqueWithin requires unique",
    uk: () => "uniqueWithin вимагає unique",
    hint: {
      en: 'Set unique to true or "ignoreCase", or remove uniqueWithin.',
      uk: 'Задайте unique: true чи "ignoreCase" або приберіть uniqueWithin.',
    },
  },
  "attribute.personal-data-required": {
    en: () => "A personalData attribute cannot be required",
    uk: () => "Атрибут personalData не може бути обов'язковим",
    hint: {
      en: "Anonymization sets the column to NULL: remove required or personalData.",
      uk: "Знеособлення ставить колонку в NULL: приберіть required або personalData.",
    },
  },
  "attribute.load-not-allowed": {
    en: () => "A register attribute cannot set load",
    uk: () => "Реквізит регістра не може задавати load",
    hint: {
      en: "Remove load: a register row is always read whole, so the field would have no effect.",
      uk: "Приберіть load: рядок регістра завжди читається повністю, тож поле нічого б не робило.",
    },
  },
  "attribute.max-bytes-not-allowed": {
    en: () =>
      "An attribute of a register that posting writes cannot set maxBytes",
    uk: () =>
      "Реквізит регістра, який пише проведення, не може задавати maxBytes",
    hint: {
      en: "Remove maxBytes: it limits a command input, and only posting writes the rows of an accumulation register or a register with writeMode RecorderSubordinate. An independent information register may set it.",
      uk: "Приберіть maxBytes: він обмежує вхід команди, а рядки регістра накопичення й регістра з writeMode RecorderSubordinate пише лише проведення. Незалежний регістр відомостей може його задавати.",
    },
  },
  "attribute.choice-not-allowed": {
    en: () => "A register attribute cannot set choice",
    uk: () => "Реквізит регістра не може задавати choice",
    hint: {
      en: "Remove choice: it narrows the field of a card, and a register has none; set choice on the attribute of the catalog or document that gives the value.",
      uk: "Приберіть choice: він звужує вибір у полі картки, а регістр її не має; задайте choice в реквізиті довідника чи документа, що дає значення.",
    },
  },
  // Сама форма реквізиту (схема), вид його цілі або реквізит пари (стадія 4).
  "choice.attribute-type": {
    en: (p) =>
      p.target !== undefined
        ? `choice cannot narrow a reference to ${p.target}`
        : p.name !== undefined
          ? `choice compares "${p.name}" of ${p.object}, which is not a single Ref to one object`
          : "choice applies only to a single Ref",
    uk: (p) =>
      p.target !== undefined
        ? `choice не може звузити посилання на ${p.target}`
        : p.name !== undefined
          ? `choice порівнює "${p.name}" об'єкта ${p.object}, а це не одиночний Ref на один об'єкт`
          : "choice можна задати лише одиночному Ref",
    hint: {
      en: (p) =>
        p.name === undefined
          ? "choice narrows the list a person chooses from, so the attribute is a Ref with one ref to a Catalog or a Document, without allowedTypes or array: change the attribute, or remove choice."
          : "choice compares two references to the same object: name an attribute that is a Ref with one ref, without allowedTypes or array, or a standard reference with one target (owner, parent), or remove the pair.",
      uk: (p) =>
        p.name === undefined
          ? "choice звужує перелік, з якого вибирає людина, тож реквізит — Ref з одним ref на Catalog чи Document, без allowedTypes і array: змініть реквізит або приберіть choice."
          : "choice порівнює два посилання на той самий об'єкт: назвіть реквізит Ref з одним ref, без allowedTypes і array, або стандартне посилання з однією ціллю (owner, parent), чи приберіть пару.",
    },
  },
  "catalog.folders-incompatible": {
    en: (p) =>
      `A catalog with hierarchyType "FoldersAndItems" cannot use ${p.field}`,
    uk: (p) =>
      `Довідник із hierarchyType "FoldersAndItems" не може мати ${p.field}`,
    hint: {
      en: 'A group holds only standard attributes, while role and membership need values that a group does not have. Set hierarchyType to "ItemsOnly" or "None", or remove role or membership.',
      uk: 'Група має лише стандартні реквізити, а role і membership вимагають значень, яких у групи немає. Задайте hierarchyType "ItemsOnly" чи "None" або приберіть role чи membership.',
    },
  },
  "storage.incompatible": {
    en: (p) => `A catalog with storage cannot use ${p.field}`,
    uk: (p) => `Довідник зі storage не може мати ${p.field}`,
    hint: {
      en: "A file row is written only by the attach trigger; remove storage, or remove the conflicting setting (a scope kind root, role, membership, rightsContainer, containerBinding, predefinedItems, hierarchyType FoldersAndItems).",
      uk: "Рядок файлу пише лише тригер вкладення; приберіть storage або конфліктне налаштування (корінь виду скоупу, role, membership, rightsContainer, containerBinding, predefinedItems, hierarchyType FoldersAndItems).",
    },
  },
  "storage.media-type": {
    en: () =>
      "storage.mediaTypes must be a non-empty list of unique lowercase type/subtype strings without parameters",
    uk: () =>
      "storage.mediaTypes має бути непорожнім переліком унікальних type/subtype малими літерами без параметрів",
    hint: {
      en: 'Write each type as "image/png": lowercase, one slash, no ";charset=…" parameters, no duplicates.',
      uk: 'Пишіть кожен тип як "image/png": малі літери, один слеш, без параметрів ";charset=…", без повторів.',
    },
  },
  "numbering.exclusive": {
    en: () => "An object sets either numerator or numbering, not both",
    uk: () => "Об'єкт задає або numerator, або numbering, не обидва",
    hint: {
      en: "Keep numerator to share a numerator, or numbering for the settings of the own one.",
      uk: "Залиште numerator для спільного нумератора або numbering для налаштувань власного.",
    },
  },
  "numbering.number-length": {
    en: () =>
      "A Number numberLength is at most 18: the counter is a bigint and the number must fit it",
    uk: () =>
      "numberLength числового номера — не більше 18: лічильник — bigint, номер мусить у нього вміщатися",
    hint: {
      en: "Use at most 18 digits, or the String number type.",
      uk: "Задайте не більше 18 цифр або тип номера String.",
    },
  },
  "attribute.lazy-not-allowed": {
    en: () => "A polymorphic Ref or a tabular section attribute cannot be lazy",
    uk: () => "Поліморфний Ref чи реквізит ТЧ не може бути лінивим",
    hint: {
      en: 'Remove load: "lazy": a polymorphic pair is read as a whole, and a tabular section array without a lazy field would erase its values.',
      uk: 'Приберіть load: "lazy": поліморфна пара читається цілком, а масив ТЧ без лінивого поля стер би його значення.',
    },
  },
  "attribute.total-type": {
    en: () =>
      "total applies only to a scalar Integer, SmallInt, BigInt or Numeric",
    uk: () =>
      "total можна задати лише скалярним Integer, SmallInt, BigInt і Numeric",
    hint: {
      en: "Remove total: only a column of numbers has a sum under the lines. To show one, set total on a scalar numeric attribute of the tabular section.",
      uk: "Приберіть total: суму під рядками має лише колонка чисел. Щоб показати її, задайте total скалярному числовому реквізиту табличної частини.",
    },
  },
  "type.rich-text-array": {
    en: () => "A RichText value cannot be an array",
    uk: () => "Значення RichText не може бути масивом",
    hint: {
      en: "Remove array: a RichText attribute holds one document.",
      uk: "Приберіть array: реквізит RichText містить один документ.",
    },
  },
  "type.rich-text-unique": {
    en: () => "A RichText value cannot be unique",
    uk: () => "Значення RichText не може бути унікальним",
    hint: {
      en: "Remove unique and uniqueWithin: a document has no equality an index could use.",
      uk: "Приберіть unique і uniqueWithin: документ не має рівності, яку міг би використати індекс.",
    },
  },
  "type.rich-text-indexed": {
    en: () => "A RichText value cannot be indexed",
    uk: () => "Значення RichText не може бути індексованим",
    hint: {
      en: "Remove indexed: a document has no order an index could use.",
      uk: "Приберіть indexed: документ не має порядку, який міг би використати індекс.",
    },
  },
  "type.rich-text-place": {
    en: () =>
      "RichText is allowed only for an attribute of a header or a tabular section",
    uk: () => "RichText дозволено лише реквізиту шапки чи табличної частини",
    hint: {
      en: "A register field, a constant and a custom table column have no command core that checks the RichText profile; use Json or move the value to an attribute.",
      uk: "Поле регістра, константа й колонка CustomTable не мають ядра команди, що перевіряє профіль RichText; використайте Json або перенесіть значення в реквізит.",
    },
  },
  "index.attribute-rich-text": {
    en: (p) => `Attribute "${p.name}" is RichText and cannot be in an index`,
    uk: (p) => `Реквізит "${p.name}" має тип RichText і не може бути в індексі`,
    hint: {
      en: "A document has no order or equality an index could use; remove the attribute from the index.",
      uk: "Документ не має порядку чи рівності, які міг би використати індекс; приберіть реквізит з індексу.",
    },
  },
  "search.field-rich-text": {
    en: (p) => `Search field "${p.name}" is RichText`,
    uk: (p) => `Поле пошуку "${p.name}" має тип RichText`,
    hint: {
      en: "Only String and Text attributes can be searched.",
      uk: "Шукати можна лише за реквізитами String і Text.",
    },
  },
  "saveMode.reopen-autosave": {
    en: (p) =>
      `${p.kind} "${p.object}" posts movements and has saveMode "autosave"`,
    uk: (p) => `${p.kind} "${p.object}" проводиться й має saveMode "autosave"`,
    hint: {
      en: 'An update of a posted document posts it again, and autosave sends each field as its own update: every field would run the whole posting. Set saveMode: "explicit" on the object.',
      uk: 'Зміна проведеного документа перепроводить його, а autosave надсилає кожне поле окремим update: кожне поле запускало б усе проведення. Задайте в об\'єкта saveMode: "explicit".',
    },
  },
  "events.module-missing": {
    en: (p) => `${p.kind} "${p.object}" declares events and has no module file`,
    uk: (p) => `${p.kind} "${p.object}" оголошує events і не має файлу модуля`,
    hint: {
      en: (p) =>
        `A declared event is handled by the object module: nothing would run without it. Add ${p.file} with "export default defineObjectModule<…>({ … })", or remove events.`,
      uk: (p) =>
        `Оголошену подію обробляє модуль об'єкта: без нього нічого не виконається. Додайте ${p.file} з "export default defineObjectModule<…>({ … })" чи приберіть events.`,
    },
  },
  "module.object-without-hooks": {
    en: (p) =>
      `${p.kind} "${p.object}" has a module file, but the server runs no hooks on this object`,
    uk: (p) =>
      `${p.kind} "${p.object}" має файл модуля, а хуків над цим об'єктом сервер не виконує`,
    hint: {
      en: "Only a catalog or a document that commands write has hooks, so this module would never run. Move the rule to the module of such an object, or delete the file.",
      uk: "Хуки має лише довідник або документ, який пишуть команди, тож цей модуль не виконався б ніколи. Перенесіть правило в модуль такого об'єкта або видаліть файл.",
    },
  },
  "based-on.source-kind": {
    en: (p) =>
      `basedOn of ${p.kind} "${p.object}" names ${p.sourceKind} "${p.source}", which has no card to create from`,
    uk: (p) =>
      `basedOn у ${p.kind} "${p.object}" називає ${p.sourceKind} "${p.source}", а картки, з якої створюють, він не має`,
    hint: {
      en: "The source of a new object is a row of a catalog or a document. Name one of them, or remove the entry.",
      uk: "Джерело нового об'єкта — рядок довідника або документа. Назвіть такий об'єкт або приберіть запис.",
    },
  },
  "based-on.duplicate": {
    en: (p) =>
      `basedOn of ${p.kind} "${p.object}" names ${p.sourceKind} "${p.source}" twice`,
    uk: (p) =>
      `basedOn у ${p.kind} "${p.object}" називає ${p.sourceKind} "${p.source}" двічі`,
    hint: {
      en: "One source gives one command on its card. Remove the repeated entry.",
      uk: "Одне джерело дає одну команду на своїй картці. Приберіть повторний запис.",
    },
  },
  "based-on.filling-missing": {
    en: (p) =>
      `${p.kind} "${p.object}" declares basedOn, but not the event filling`,
    uk: (p) => `${p.kind} "${p.object}" оголошує basedOn, а події filling — ні`,
    hint: {
      en: 'The hook filling copies the values from the source: without it the form opens empty. Add { "event": "filling" } to events and the hook to the object module, or remove basedOn.',
      uk: 'Значення з джерела переносить хук filling: без нього форма відкриється порожньою. Додайте { "event": "filling" } в events і хук у модуль об\'єкта або приберіть basedOn.',
    },
  },
  "events.duplicate": {
    en: (p) => `${p.kind} "${p.object}" declares event "${p.event}" twice`,
    uk: (p) => `${p.kind} "${p.object}" оголошує подію "${p.event}" двічі`,
    hint: {
      en: "An event is declared at most once: the module has one hook for it. Keep one entry and merge its whenChanged lists.",
      uk: "Подію оголошують не більше разу: хук у модулі один. Лишіть один запис і об'єднайте списки whenChanged.",
    },
  },
  "events.when-changed": {
    en: (p) =>
      `whenChanged of ${p.kind} "${p.object}" names "${p.path}", which a person does not change`,
    uk: (p) =>
      `whenChanged у ${p.kind} "${p.object}" називає "${p.path}", чого людина не змінює`,
    hint: {
      en: "whenChanged lists what a person writes on the card: a header attribute that is not lazy, a written standard attribute such as date, or <tabularSection>.<attribute>. Use one of these names.",
      uk: "whenChanged перелічує те, що людина пише в картці: нелінивий реквізит шапки, стандартний реквізит, який пише команда (як-от date), чи <ТЧ>.<реквізит>. Вкажіть одне з таких імен.",
    },
  },
  "events.when-changed-autosave": {
    en: (p) =>
      `${p.kind} "${p.object}" saves by autosave and declares whenChanged`,
    uk: (p) =>
      `${p.kind} "${p.object}" зберігається через autosave й оголошує whenChanged`,
    hint: {
      en: 'Autosave writes each field on its own, so dependent values are computed by beforeWrite. Remove whenChanged, or set saveMode: "explicit" on the object.',
      uk: 'Autosave пише кожне поле окремо, тож залежні значення рахує beforeWrite. Приберіть whenChanged чи задайте об\'єкту saveMode: "explicit".',
    },
  },
  "type.max-bytes-type": {
    en: () =>
      "maxBytes applies only to Text, Json, RichText, Bytes or an array",
    uk: () =>
      "maxBytes застосовується лише до Text, Json, RichText, Bytes чи масиву",
    hint: {
      en: "Remove maxBytes: a String is limited by length, other types have a fixed size.",
      uk: "Приберіть maxBytes: String обмежує length, решта типів має сталий розмір.",
    },
  },
  "type.bound-type": {
    en: () =>
      "Numeric bounds apply only to a scalar Integer, SmallInt, BigInt or Numeric",
    uk: () =>
      "Межі числа застосовуються лише до скалярних Integer, SmallInt, BigInt і Numeric",
    hint: {
      en: "Remove the bound or change the type.",
      uk: "Приберіть межу або змініть тип.",
    },
  },
  "type.bound-conflict": {
    en: () => "positive and nonNegative are mutually exclusive",
    uk: () => "positive і nonNegative взаємовиключні",
    hint: {
      en: "Keep positive (> 0) or nonNegative (>= 0), not both.",
      uk: "Залиште positive (> 0) або nonNegative (>= 0), не обидва.",
    },
  },
  "type.bound-order": {
    en: () => "minValue must not exceed maxValue",
    uk: () => "minValue не може перевищувати maxValue",
  },
  "type.bound-invalid": {
    en: () => "The bound is not a value of the attribute type",
    uk: () => "Межа не є значенням типу реквізиту",
    hint: {
      en: "Use a number (Integer, SmallInt) or a number or decimal-fraction string (BigInt, Numeric) within the type's range and scale.",
      uk: "Задайте число (Integer, SmallInt) або число чи десятковий дріб рядком (BigInt, Numeric) у межах діапазону й scale типу.",
    },
  },
  "type.format-type": {
    en: () => "pattern and minLength apply only to a scalar String or Text",
    uk: () =>
      "pattern і minLength застосовуються лише до скалярних String і Text",
    hint: {
      en: "Remove the property or change the type.",
      uk: "Приберіть властивість або змініть тип.",
    },
  },
  "type.pattern-invalid": {
    en: () =>
      "pattern is not a valid expression for both JavaScript and Postgres",
    uk: () =>
      "pattern не є коректним виразом одночасно для JavaScript і Postgres",
    hint: {
      en: 'It must compile with new RegExp(pattern, "u") and avoid named groups, \\p{...}, \\k<...>, \\b and \\B, which Postgres reads differently or not at all.',
      uk: 'Вираз мусить компілюватися через new RegExp(pattern, "u") і не містити іменованих груп, \\p{...}, \\k<...>, \\b та \\B: Postgres читає їх інакше або не знає.',
    },
  },
  "condition.value-invalid": {
    en: () =>
      "A condition leaf has a value its operator does not accept: isNull takes none, in takes a list of 1 to 200 scalars, every other operator takes one scalar, and null is written only with isNull",
    uk: () =>
      "Лист умови має значення, якого його оператор не приймає: isNull не бере значення, in бере список із 1–200 скалярів, решта операторів — один скаляр, а null пишуть лише через isNull",
    hint: {
      en: 'Write { "attribute": "x", "op": "isNull" } for null, a list for in, one string, number or boolean for the other operators.',
      uk: 'Для null пишіть { "attribute": "x", "op": "isNull" }, для in — список, для решти операторів — один рядок, число чи логічне.',
    },
  },
  "condition.operator-unknown": {
    en: () => "A condition leaf names an operator the platform does not have",
    uk: () => "Лист умови називає оператор, якого платформа не має",
    hint: {
      en: `Write "op" as one of ${FILTER_OPERATORS.join(", ")}.`,
      uk: `Напишіть "op" одним із: ${FILTER_OPERATORS.join(", ")}.`,
    },
  },
  "condition.limits": {
    en: () =>
      "A condition tree exceeds 8 levels or 64 nodes (combinators included)",
    uk: () =>
      "Дерево умови перевищує 8 рівнів або 64 вузли (разом із and/or/not)",
    hint: {
      en: "Flatten nested and/or/not or drop redundant conditions; the filters of a report variant are counted together, as one tree, and those of a part together with the shared ones.",
      uk: "Сплющіть вкладені and/or/not або приберіть зайві умови; відбори варіанта звіту рахуються разом, одним деревом, а відбори частини — разом зі спільними.",
    },
  },
  "report.name-unknown": {
    en: (p) =>
      p.declaredIn === undefined
        ? `${p.owner} has no "${p.name}" in ${p.expected}`
        : `"${p.name}" is declared in ${p.declaredIn} of ${p.owner}, and this place takes a name from ${p.expected}`,
    uk: (p) =>
      p.declaredIn === undefined
        ? `${p.owner} не має "${p.name}" у ${p.expected}`
        : `"${p.name}" оголошено в ${p.declaredIn} (${p.owner}), а це місце приймає ім'я з ${p.expected}`,
    hint: {
      // Зайняте в іншій колекції ім'я вдруге не оголосити
      // (`identity.name-duplicate`).
      en: (p) =>
        `Every name in a report is a declared one of the right sort: ${p.known === undefined ? "" : `write one of ${p.known}, or `}${p.declaredIn === undefined ? `declare "${p.name}" in ${p.expected} of ${p.owner}` : `declare another name in ${p.expected} of ${p.owner} and write it here`}.`,
      uk: (p) =>
        `Кожне ім'я у звіті оголошене й потрібного роду: ${p.known === undefined ? "" : `пишіть одне з ${p.known} або `}${p.declaredIn === undefined ? `оголосіть "${p.name}" у ${p.expected} (${p.owner})` : `оголосіть у ${p.expected} (${p.owner}) інше ім'я й напишіть тут його`}.`,
    },
  },
  "report.field-unknown": {
    // `step` — рід кроку; `target` — крок, чиєї цілі каталог не має; `outside` —
    // сама ця ціль, коли на неї посилається останнє ім'я.
    en: (p) =>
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
    uk: (p) =>
      p.source !== undefined
        ? `Поле нічого не бере з джерела "${p.source}"`
        : p.outside !== undefined
          ? `Поле бере "${p.name}", а воно посилається на ${p.outside}, якого каталог рантайму не має`
          : p.target !== undefined
            ? `Поле бере "${p.name}" цілі "${p.target}", а каталог рантайму її не має`
            : p.step === "attribute"
              ? `Поле бере "${p.name}", а це не реквізит ${p.owner}`
              : p.step === "dimension"
                ? `Шлях поля починається з "${p.name}", а це не вимір ${p.owner}`
                : `Поле бере "${p.name}", а це не вимір і не носій скоупу ${p.owner}`,
    hint: {
      en: (p) =>
        p.outside !== undefined
          ? `A report groups by a reference only to objects the platform reads with rights and can name: take a field that refers to such an object, or describe ${p.outside} as a catalog.`
          : p.target !== undefined
            ? `A path reads an object the platform reads with rights: take "${p.target}" itself, or another field.`
            : p.step !== undefined
              ? `A path is a dimension of the register and attributes of the targets after it, by their names: ${p.known === undefined ? "declare it first" : `write one of ${p.known}`}.`
              : p.source !== undefined
                ? `A field takes a dimension or the scope carrier of every source: add "${p.source}": "<dimension>" to from.`
                : `A field takes only a dimension or the scope carrier (named by its scope kind) of the source: ${p.known === undefined ? "declare a dimension in the register first" : `write one of ${p.known} in from`}.`,
      uk: (p) =>
        p.outside !== undefined
          ? `Звіт групує лише за посиланням на об'єкт, який платформа читає за правами й уміє назвати: візьміть поле з посиланням на такий об'єкт або опишіть ${p.outside} як довідник.`
          : p.target !== undefined
            ? `Шлях читає об'єкт, який платформа читає за правами: візьміть сам "${p.target}" або інше поле.`
            : p.step !== undefined
              ? `Шлях — вимір регістра й далі реквізити цілей, за іменами: ${p.known === undefined ? "спершу оголосіть його" : `пишіть одне з ${p.known}`}.`
              : p.source !== undefined
                ? `Поле бере вимір або носій скоупу кожного джерела: додайте в from "${p.source}": "<вимір>".`
                : `Поле бере лише вимір або носій скоупу джерела (його називає вид скоупу): ${p.known === undefined ? "спершу оголосіть вимір у регістрі" : `пишіть у from одне з ${p.known}`}.`,
    },
  },
  "report.source-kind": {
    en: (p) => `A report cannot read ${p.kind} "${p.name}"`,
    uk: (p) => `Звіт не читає ${p.kind} "${p.name}"`,
    hint: {
      en: 'The source of a report is an accumulation register: set sources[].object to { "kind": "AccumulationRegister", "name": "<register>" }.',
      uk: 'Джерело звіту — регістр накопичення: задайте в sources[].object { "kind": "AccumulationRegister", "name": "<регістр>" }.',
    },
  },
  "report.source-scope": {
    en: (p) =>
      `The report has scope "${p.scope}" and its source ${p.name} has scope "${p.sourceScope}"`,
    uk: (p) =>
      `Скоуп звіту "${p.scope}", а скоуп його джерела ${p.name} — "${p.sourceScope}"`,
    hint: {
      en: (p) =>
        `A scoped report reads a source of the same scope kind or an unscoped one: set "scope" of the report to "${p.sourceScope}" or to "none", or name another register.`,
      uk: (p) =>
        `Скоуплений звіт читає джерело того самого виду скоупу або нескоуплене: задайте "scope" звіту "${p.sourceScope}" чи "none" або назвіть інший регістр.`,
    },
  },
  "report.field-type": {
    en: (p) =>
      `The field takes "${p.name}" of type ${p.type}, which cannot be grouped by`,
    uk: (p) =>
      `Поле бере "${p.name}" типу ${p.type}, а за ним групувати не можна`,
    hint: {
      en: (p) =>
        `A field is what a report groups and filters by, so ${p.unbounded !== undefined ? 'code gives it a text of a limited length: write { "type": "String", "length": 50 }' : p.lazy === undefined ? 'its value takes "eq": no Bytes, Json, RichText, arrays or keys' : "it is not a lazy attribute (load: lazy)"}. Take another dimension, attribute or type, or remove the field.`,
      uk: (p) =>
        `За полем звіт групує й відбирає, тож ${p.unbounded !== undefined ? 'код дає йому текст обмеженої довжини: пишіть { "type": "String", "length": 50 }' : p.lazy === undefined ? 'його значення приймає "eq": без Bytes, Json, RichText, масивів і ключів' : "лінивим (load: lazy) воно не буває"}. Візьміть інший вимір, реквізит чи тип або приберіть поле.`,
    },
  },
  "report.measure-value": {
    en: (p) => `Register "${p.name}" has no value "${p.value}"`,
    uk: (p) => `Регістр "${p.name}" не має значення "${p.value}"`,
    hint: {
      en: (p) => `Set "value" to one of ${p.values}.`,
      uk: (p) => `Задайте "value" одним із: ${p.values}.`,
    },
  },
  "report.name-reserved": {
    // `standard` дає лише ім'я стандартного поля, `words` — слово формул.
    en: (p) =>
      p.standard === undefined
        ? `A measure cannot be named "${p.name}": it is a word of formulas`
        : `"${p.name}" is a standard field of every report`,
    uk: (p) =>
      p.standard === undefined
        ? `Показник не може зватися "${p.name}": це слово формул`
        : `"${p.name}" — стандартне поле кожного звіту`,
    hint: {
      en: (p) =>
        p.standard === undefined
          ? `A formula reads ${p.words} as its own words, without regard to case: rename the measure.`
          : `The register gives ${p.standard}, a report does not declare them: rename this element, or remove it and use the standard field.`,
      uk: (p) =>
        p.standard === undefined
          ? `Формула читає ${p.words} як власні слова, без огляду на регістр: перейменуйте показник.`
          : `Поля ${p.standard} дає регістр, звіт їх не оголошує: перейменуйте цей елемент або приберіть його й беріть стандартне поле.`,
    },
  },
  "report.formula-syntax": {
    en: (p) =>
      `Invalid formula at offset ${p.offset}: ${p.detail ?? "syntax error"}`,
    uk: (p) =>
      `Некоректна формула, зміщення ${p.offset}: ${p.detail ?? "синтаксична помилка"}`,
    hint: {
      en: 'A formula is arithmetic over the names of measures of this report: +, -, *, /, parentheses, a unary minus and numbers, for example "(closing - opening) / opening".',
      uk: 'Формула — арифметика над іменами показників цього звіту: +, -, *, /, дужки, унарний мінус і числа, наприклад "(closing - opening) / opening".',
    },
  },
  "report.formula-operation": {
    en: (p) =>
      `The formula has an operation a report does not take, at offset ${p.offset}`,
    uk: (p) => `У формулі операція, якої звіт не приймає, зміщення ${p.offset}`,
    hint: {
      en: "A formula takes +, -, *, /, parentheses, a unary minus, numbers and names of measures; one side of * is a number, and the divisor is not a literal zero. Count anything else in the SQL of the application.",
      uk: "Формула приймає +, -, *, /, дужки, унарний мінус, числа й імена показників; один бік * — число, а дільник — не літерал нуль. Решту рахуйте в SQL застосунку.",
    },
  },
  "report.formula-cycle": {
    en: (p) => `Measure "${p.name}" depends on itself`,
    uk: (p) => `Показник "${p.name}" залежить від себе`,
    hint: {
      en: "A formula is computed from measures that are already computed: remove the name that leads back to this measure.",
      uk: "Формула рахується з уже порахованих показників: приберіть ім'я, яке веде назад до цього показника.",
    },
  },
  "report.replaces": {
    // `reason`: `live` і `repeated` — у самому файлі, решта — проти бази.
    en: (p) =>
      p.reason === "live"
        ? `"replaces" names ${p.id}, and "${p.name}" of this report still has that id`
        : p.reason === "repeated"
          ? `"replaces" names ${p.id}, and "${p.name}" already replaces it`
          : p.reason === "collection"
            ? `"replaces" of an element of ${p.now} names ${p.id}, which stands for "${p.name}" of ${p.was}`
            : p.reason === "value"
              ? `"replaces" names ${p.id}, which stands for "${p.name}" with values of ${p.was}, and this field has values of ${p.now}`
              : `No element replaces ${p.id} any more; it was in "replaces" of "${p.name}" or of the element "${p.name}" replaced`,
    uk: (p) =>
      p.reason === "live"
        ? `"replaces" називає ${p.id}, а цей id досі має "${p.name}" цього звіту`
        : p.reason === "repeated"
          ? `"replaces" називає ${p.id}, а його вже замінює "${p.name}"`
          : p.reason === "collection"
            ? `"replaces" елемента з ${p.now} називає ${p.id}, а це місце "${p.name}" з ${p.was}`
            : p.reason === "value"
              ? `"replaces" називає ${p.id}, а це місце "${p.name}" зі значеннями ${p.was}; значення цього поля — ${p.now}`
              : `${p.id} більше ніхто не замінює; він стояв у "replaces" елемента "${p.name}" або того, що "${p.name}" замінив`,
    hint: {
      en: (p) =>
        p.reason === "live"
          ? `An element replaces only a removed one: remove ${p.id} from "replaces", or remove "${p.name}".`
          : p.reason === "repeated"
            ? `One element takes the place of a removed one, and names it once: keep ${p.id} in "replaces" of one element, a field for a field with the same values and a measure for a measure.`
            : p.reason === "collection"
              ? `A field replaces a field, a measure replaces a measure: remove ${p.id} from "replaces".`
              : p.reason === "value"
                ? `A field replaces a field with the same values: a saved filter would keep a value of the old ones and filter nothing. Remove ${p.id} from "replaces": the saved variant then stops and asks the person.`
                : `A variant a person saved may still name the oldest id, so an element keeps every id it replaced and passes them to its successor: add "${p.id}" to "replaces" of "${p.name}".`,
      uk: (p) =>
        p.reason === "live"
          ? `Елемент замінює лише прибраний: приберіть ${p.id} з "replaces" або приберіть "${p.name}".`
          : p.reason === "repeated"
            ? `Місце прибраного елемента бере один елемент і називає його раз: лишіть ${p.id} у "replaces" одного елемента — поля за поле з тими самими значеннями, показника за показник.`
            : p.reason === "collection"
              ? `Поле замінює поле, показник — показник: приберіть ${p.id} з "replaces".`
              : p.reason === "value"
                ? `Поле замінює поле з тими самими значеннями: збережений відбір лишився б зі старим значенням і нічого не відбирав би. Приберіть ${p.id} з "replaces": збережений варіант тоді зупиниться й спитає людину.`
                : `Збережений варіант людини може називати найперший id, тож елемент тримає кожен id, який замінив, і передає їх наступникові: додайте "${p.id}" у "replaces" елемента "${p.name}".`,
    },
  },
  "report.content-changed": {
    // Однакові тексти — та сама назва тепер належить іншому елементові.
    en: (p) =>
      p.component !== undefined
        ? `"${p.name}" changed under the same id: its ${p.property} names "${p.component}", which has a new id`
        : p.after === undefined
          ? `"${p.name}" changed under the same id: ${p.property} no longer has "${p.before}"`
          : p.after === p.before
            ? `"${p.name}" changed under the same id: "${p.before}" in ${p.property} is now another element`
            : `"${p.name}" changed under the same id: ${p.property} was "${p.before}" and is now "${p.after}"`,
    uk: (p) =>
      p.component !== undefined
        ? `"${p.name}" змінився під тим самим id: його ${p.property} називає "${p.component}", а той елемент має новий id`
        : p.after === undefined
          ? `"${p.name}" змінився під тим самим id: ${p.property} більше не має "${p.before}"`
          : p.after === p.before
            ? `"${p.name}" змінився під тим самим id: "${p.before}" у ${p.property} — тепер інший елемент`
            : `"${p.name}" змінився під тим самим id: ${p.property} було "${p.before}", стало "${p.after}"`,
    hint: {
      en: (p) =>
        `A saved variant names elements by id and would show another number under the old title, so other content needs a new id: ${p.component === undefined ? "restore the content" : `restore the id of "${p.component}"`}, or remove "id" of "${p.name}"${p.replaces === undefined ? "" : `, write "replaces": ${p.replaces} in it`} and run \`simetra fix\`.`,
      uk: (p) =>
        `Збережений варіант називає елементи за id і показав би інше число під старою назвою, тож інший зміст потребує нового id: ${p.component === undefined ? "поверніть зміст" : `поверніть id елемента "${p.component}"`} або приберіть "id" в "${p.name}"${p.replaces === undefined ? "" : `, запишіть у ньому "replaces": ${p.replaces}`} і запустіть \`simetra fix\`.`,
    },
  },
  "report.formula-scale": {
    // `field` дає лише схема T0 (межа), `component` — лише складник.
    en: (p) =>
      p.field !== undefined
        ? `The scale of a measure is over ${REPORT_SCALE_MAX}`
        : p.component === undefined
          ? "A formula with a division has no scale"
          : `The formula has no scale, and the resource of its measure "${p.component}" declares none`,
    uk: (p) =>
      p.field !== undefined
        ? `Масштаб показника більший за ${REPORT_SCALE_MAX}`
        : p.component === undefined
          ? "Формула з діленням не має scale"
          : `Формула не має scale, а ресурс її показника "${p.component}" масштабу не оголошує`,
    hint: {
      en: (p) =>
        p.field !== undefined
          ? `A measure shows at most ${REPORT_SCALE_MAX} decimal places: set "scale" to ${REPORT_SCALE_MAX} or less.`
          : p.component === undefined
            ? 'A quotient has no decimal places of its own: add "scale" to the measure, for example "scale": 4.'
            : 'Without "scale" a formula takes the largest scale of its measures, so each must have one: add "scale" to this measure, for example "scale": 4, or "precision" and "scale" to the resource.',
      uk: (p) =>
        p.field !== undefined
          ? `Показник має щонайбільше ${REPORT_SCALE_MAX} знаків після коми: задайте "scale" не більший за ${REPORT_SCALE_MAX}.`
          : p.component === undefined
            ? 'Частка не має власного числа знаків: додайте показнику "scale", наприклад "scale": 4.'
            : 'Без "scale" формула бере найбільший масштаб своїх показників, тож його мусить мати кожен: додайте "scale" цьому показнику, наприклад "scale": 4, або "precision" і "scale" ресурсу.',
    },
  },
  "report.source-count": {
    en: () => "A report must have exactly one source",
    uk: () => "Звіт має мати рівно одне джерело",
    hint: {
      en: "Leave one entry in sources; declare a second report for another register.",
      uk: "Залиште в sources один запис; для іншого регістру оголосіть другий звіт.",
    },
  },
  "report.part-empty": {
    en: (p) => `"${p.field ?? "parts"}" of a variant is empty`,
    uk: (p) => `"${p.field ?? "parts"}" варіанта порожній`,
    hint: {
      en: 'A variant has at least one part: write parts as [{ "rows": [{ "field": "...", "rows": [{ "field": "..." }] }] }]. An empty rows of a part gives the total only; a field without fields inside has no rows, one alone in its row has no with, and a part without columns has no cols: remove the empty list.',
      uk: 'Варіант має щонайменше одну частину: пишіть parts як [{ "rows": [{ "field": "...", "rows": [{ "field": "..." }] }] }]. Порожній rows частини дає лише підсумок; поле, в якому полів немає, не має rows, саме у своєму рядку — with, а частина без колонок — cols: приберіть порожній перелік.',
    },
  },
  "report.period-step": {
    en: () => 'Only a group by "period" has a step, and it must have one',
    uk: () => 'Крок має лише група за "period", і він обов\'язковий',
    hint: {
      en: `Write { "field": "period", "step": "month" }; a step is one of ${REPORT_PERIOD_STEPS.join(", ")}. Remove "step" from a group by any other field.`,
      uk: `Пишіть { "field": "period", "step": "month" }; крок — один із ${REPORT_PERIOD_STEPS.join(", ")}. З групи за іншим полем приберіть "step".`,
    },
  },
  "report.pair-field": {
    en: (p) =>
      p.name === "recorder"
        ? '"recorder" is not the first field of its row'
        : '"period" shares a row with other fields',
    uk: (p) =>
      p.name === "recorder"
        ? '"recorder" — не перше поле свого рядка'
        : '"period" стоїть в одному рядку з іншими полями',
    hint: {
      en: 'Fields of one row are { "field": "<field>", "with": [{ "field": "<field>" }] }. Time cannot follow another field: "period" is always a field of its own, { "field": "period", "step": "month", "rows": [ … ] }, and "recorder" stands in "field", never in "with" [report-pair-field].',
      uk: 'Поля одного рядка — це { "field": "<поле>", "with": [{ "field": "<поле>" }] }. Час не може стояти за іншим полем: "period" — завжди окреме поле, { "field": "period", "step": "month", "rows": [ … ] }, а "recorder" стоїть у "field", а не в "with" [report-pair-field].',
    },
  },
  "report.filter-period": {
    en: () => 'Filters and the quick settings do not name "period"',
    uk: () => 'Відбори й швидкі налаштування не називають "period"',
    hint: {
      en: 'A report has one period, and it is always on the screen: narrow "period" of the variant instead.',
      uk: 'Період у звіту один, і він завжди на екрані: звузьте "period" варіанта.',
    },
  },
  "report.recorder-unavailable": {
    en: () => 'A report over this register cannot name "recorder"',
    uk: () => 'Звіт над цим регістром не може назвати "recorder"',
    hint: {
      en: 'Every document in "recorderTypes" of the register must be in the runtime catalog: declare the rights to write the missing document, or remove "recorder" from the variant.',
      uk: 'Кожен документ із "recorderTypes" регістра мусить бути в каталозі рантайму: оголосіть права на запис документа, якого бракує, або приберіть "recorder" з варіанта.',
    },
  },
  "report.recorder-balance": {
    en: () =>
      'A balance needs a filter by "recorder" that holds one document for the whole report or part',
    uk: () =>
      'Залишок вимагає відбору за "recorder", який закріплює один документ на весь звіт або частину',
    hint: {
      en: 'The balance is taken at the moment of one document: write { "attribute": "recorder", "op": "eq", "value": … }, not under "or" or "not", in "filters" of the variant or of the part, not of a field in "rows" or "cols", or remove the measures with "opening" and "closing" and the formulas, order and filters over them.',
      uk: 'Залишок береться на момент одного документа: пишіть { "attribute": "recorder", "op": "eq", "value": … } не під "or" чи "not" і в "filters" варіанта або частини, а не поля в "rows" чи "cols", або приберіть показники з "opening" і "closing" та формули, порядок і відбори над ними.',
    },
  },
  "report.blocks-balance": {
    en: () =>
      "A balance by periods of rows does not stand across several branches of columns",
    uk: () =>
      "Залишок за періодами в рядках не стоїть у кількох гілках колонок",
    hint: {
      en: 'A row of a period is there where something moved, and each branch of columns has its own movements: keep one branch in "cols" of this part, or remove the measures with "opening" and "closing" and the formulas, order and filters over them, or move the field "period" to "cols".',
      uk: 'Рядок періоду є там, де був рух, а рухи в кожної гілки колонок свої: лишіть у "cols" цієї частини одну гілку, або приберіть показники з "opening" і "closing" та формули, порядок і відбори над ними, або перенесіть поле "period" до "cols".',
    },
  },
  "report.filter-mixed": {
    en: () => "One filter names both fields and measures",
    uk: () => "Один відбір називає і поля, і показники",
    hint: {
      en: "A filter by fields holds before the numbers are counted, a filter by measures after: write two members of filters, one with the conditions on fields and one with those on measures. The members are joined by and; an or between a field and a measure is not possible.",
      uk: "Відбір за полями діє до підрахунку чисел, а за показниками — після: пишіть два члени filters, один з умовами на поля, другий — на показники. Члени з'єднує «і»; «або» між полем і показником неможливе.",
    },
  },
  "report.columns-measure": {
    en: () => "A field of columns is filtered or ordered by a measure",
    uk: () => "Поле колонок відібрано чи впорядковано за показником",
    hint: {
      en: 'A column has a number of its own in every row, so a measure neither hides nor orders columns: name a field here, or move the filter or the order to a field of "rows" or to the part.',
      uk: 'Колонка має в кожному рядку своє число, тож показник колонок не ховає і не впорядковує: назвіть тут поле або перенесіть відбір чи порядок до поля в "rows" або до частини.',
    },
  },
  "report.variant-empty": {
    en: (p) =>
      p.field === "measures"
        ? "A variant shows no measures"
        : "A report has no variants",
    uk: (p) =>
      p.field === "measures"
        ? "Варіант не показує жодного показника"
        : "Звіт не має жодного варіанта",
    hint: {
      en: "A report needs at least one variant with at least one measure: add it to variants[].measures.",
      uk: "Звіту потрібен щонайменше один варіант зі щонайменше одним показником: додайте його в variants[].measures.",
    },
  },
  "report.path-length": {
    // `reason` — чому шлях не йде далі за названий крок; без нього не та довжина.
    en: (p) =>
      p.reason === "carrier"
        ? `The path of the field starts with "${p.name}", which is the scope carrier, not a dimension`
        : p.reason === "pair"
          ? `The path of the field goes on after "${p.name}", which refers to objects of several kinds`
          : p.reason === "value"
            ? `The path of the field goes on after "${p.name}", which refers to no object`
            : p.field === "of"
              ? `The path of the field to its object is not 1 to ${REPORT_COMPUTED_OF_MAX} names`
              : `The path of the field from source "${p.field ?? "?"}" is not 2 to ${REPORT_PATH_MAX} names`,
    uk: (p) =>
      p.reason === "carrier"
        ? `Шлях поля починається з "${p.name}", а це носій скоупу, не вимір`
        : p.reason === "pair"
          ? `Шлях поля йде далі після "${p.name}", а він посилається на об'єкти кількох видів`
          : p.reason === "value"
            ? `Шлях поля йде далі після "${p.name}", а він ні на що не посилається`
            : p.field === "of"
              ? `Шлях поля до його об'єкта — не від 1 до ${REPORT_COMPUTED_OF_MAX} імен`
              : `Шлях поля з джерела "${p.field ?? "?"}" — не від 2 до ${REPORT_PATH_MAX} імен`,
    hint: {
      en: `The first name of a path is a dimension of the register, each next one is an attribute of the object the name before it refers to; only the last may refer to several kinds or to none. Write "from": { "<source>": ["<dimension>", "<attribute>", …] } with 2 to ${REPORT_PATH_MAX} names, or the dimension alone as "<dimension>". "of" of a field computed by code is a path to an object: 1 to ${REPORT_COMPUTED_OF_MAX} names, and each of them, the last too, refers to one object.`,
      uk: `Перше ім'я шляху — вимір регістра, кожне наступне — реквізит об'єкта, на який посилається попереднє; посилатись на кілька видів чи ні на що може лише останнє. Пишіть "from": { "<джерело>": ["<вимір>", "<реквізит>", …] }, від 2 до ${REPORT_PATH_MAX} імен, або сам вимір — "<вимір>". "of" поля, яке рахує код, — шлях до об'єкта: від 1 до ${REPORT_COMPUTED_OF_MAX} імен, і кожне, також останнє, посилається на один об'єкт.`,
    },
  },
  "report.field-value": {
    en: () => "A field has either from or computed, exactly one of them",
    uk: () => "Поле має або from, або computed — рівно одне з них",
    hint: {
      en: 'A field takes its value from the register, "from": { "<source>": "<dimension>" }, or from the code of the application, "computed": { "of": ["<dimension>"], "type": { "type": "String", "length": 50 } }. Keep one of the two.',
      uk: 'Поле бере значення або з регістра, "from": { "<джерело>": "<вимір>" }, або з коду застосунку, "computed": { "of": ["<вимір>"], "type": { "type": "String", "length": 50 } }. Лишіть одне з двох.',
    },
  },
  "report.computed-fields": {
    en: (p) =>
      `The variant names more than ${REPORT_COMPUTED_FIELDS_MAX} different fields computed by code: "${p.name}" is over`,
    uk: (p) =>
      `Варіант називає понад ${REPORT_COMPUTED_FIELDS_MAX} різних полів, які рахує код: "${p.name}" зайве`,
    hint: {
      en: `Each such field runs code of the application, so a report takes at most ${REPORT_COMPUTED_FIELDS_MAX} of them in the groups, filters and orders of all its parts together. Remove "computed" fields from the variant, or move a part to a variant of its own.`,
      uk: `Кожне таке поле виконує код застосунку, тож звіт бере їх щонайбільше ${REPORT_COMPUTED_FIELDS_MAX} у групах, відборах і порядку всіх частин разом. Приберіть із варіанта поля з "computed" або перенесіть частину в окремий варіант.`,
    },
  },
  "report.module-missing": {
    en: (p) =>
      `Field "${p.name}" of report "${p.report}" is computed by code, and the report has no module file`,
    uk: (p) =>
      `Поле "${p.name}" звіту "${p.report}" рахує код, а файлу модуля звіт не має`,
    hint: {
      en: (p) =>
        `Each field with computed has a function of the same name in the module of the report. Add ${p.file} with "export default defineReportModule({ fields: { ${p.name}({ ctx, ids }) { … } } })", or give the field a from.`,
      uk: (p) =>
        `Кожне поле з computed має функцію з тим самим іменем у модулі звіту. Додайте ${p.file} з "export default defineReportModule({ fields: { ${p.name}({ ctx, ids }) { … } } })" або дайте полю from.`,
    },
  },
  "report.module-unused": {
    en: (p) =>
      `Report "${p.report}" has a module file, but no field of it is computed by code`,
    uk: (p) =>
      `Звіт "${p.report}" має файл модуля, а жодного його поля код не рахує`,
    hint: {
      en: 'The module of a report holds only the functions of its fields with computed, so this file would never run. Declare such a field, { "name": "<field>", "computed": { "of": ["<dimension>"], "type": { … } } }, or delete the file.',
      uk: 'Модуль звіту тримає лише функції його полів з computed, тож цей файл не виконався б ніколи. Оголосіть таке поле, { "name": "<поле>", "computed": { "of": ["<вимір>"], "type": { … } } }, або видаліть файл.',
    },
  },
  "report.limits": {
    en: (p) =>
      `A variant has too many ${LIMITED_MEMBERS.en[String(p.field)] ?? "members"}${p.with === undefined ? "" : `, together with ${p.with}`}`,
    uk: (p) =>
      `Варіант перевищує межу ${LIMITED_MEMBERS.uk[String(p.field)] ?? "членів"}${p.with === undefined ? "" : `, разом із ${p.with}`}`,
    hint: {
      en: `A variant takes at most ${REPORT_PARTS_MAX} parts; a part ${REPORT_LEAVES_MAX} branches of rows and ${REPORT_LEAVES_MAX} of columns, each up to a field without others inside, ${REPORT_DEPTH_MAX} fields one inside another in rows and columns together, each field of "with" among them, ${SUM_MAX} measures (and as many different aggregates, those of its formulas included) and ${ORDER_BY_MAX} order members: remove the extra ones.`,
      uk: `Варіант приймає щонайбільше частин: ${REPORT_PARTS_MAX}; частина — гілок рядків і гілок колонок, кожна до поля без інших у ньому: по ${REPORT_LEAVES_MAX}, полів одне в одному в рядках і колонках разом, кожне з "with" теж: ${REPORT_DEPTH_MAX}, показників: ${SUM_MAX} (і стільки ж різних агрегатів разом зі складниками формул), членів order: ${ORDER_BY_MAX}. Приберіть зайві.`,
    },
  },
  "report.crossings": {
    en: () =>
      `A variant has more than ${REPORT_CROSSINGS_MAX} pairs of a branch of rows and a branch of columns`,
    uk: () =>
      `Варіант має понад ${REPORT_CROSSINGS_MAX} пар із гілки рядків і гілки колонок`,
    hint: {
      en: "Each pair reads the register once more, so all parts are counted together: in a part, branches of rows by branches of columns, where no rows and no cols count as one. Remove a field that stands beside others, a branch of cols, or a part, or move the part to a variant of its own.",
      uk: "Кожна пара читає регістр ще раз, тож частини рахуються разом: у частині — гілки рядків на гілки колонок, а порожній rows чи відсутній cols — це одна гілка. Приберіть поле, що стоїть поруч з іншими, гілку cols або частину чи перенесіть частину в окремий варіант.",
    },
  },
  "report.duplicate": {
    en: (p) =>
      p.first === undefined
        ? `"${p.name ?? "?"}" is repeated in ${p.with ?? "the variant"}`
        : `Field "${p.name}" takes the same from as field "${p.first}"`,
    uk: (p) =>
      p.first === undefined
        ? `"${p.name ?? "?"}" повторюється у ${p.with ?? "варіанті"}`
        : `Поле "${p.name}" бере той самий from, що й поле "${p.first}"`,
    hint: {
      en: (p) =>
        p.parent === "screen"
          ? "A field of screen starts from one filter: join the two conditions with and in one filter, or remove the field from screen."
          : p.first === undefined
            ? "Measures, fields of screen and order members are each listed once. A field with its step stands once on a path from the root and not in rows and columns of one part at once; two branches may repeat it. Remove the repeated entry."
            : `Each field of a report has its own from: keep one field, "${p.first}", remove "${p.name}" and name "${p.first}" wherever it was used.`,
      uk: (p) =>
        p.parent === "screen"
          ? "Поле зі screen починає з одного відбору: зведіть дві умови через and в один відбір або приберіть поле зі screen."
          : p.first === undefined
            ? "Показники, поля screen і члени order називають по одному разу. Поле з його кроком стоїть раз на шляху від кореня й не в рядках і колонках однієї частини водночас; у двох гілках воно може повторитись. Приберіть повторний запис."
            : `Кожне поле звіту має власний from: лишіть одне поле, "${p.first}", приберіть "${p.name}" і називайте "${p.first}" всюди, де було воно.`,
    },
  },
  "form.nesting": {
    en: (p) =>
      `A form element of type "${p.child ?? "?"}" is not allowed inside ${p.parent ?? "its parent"}`,
    uk: (p) =>
      `Елемент форми типу "${p.child ?? "?"}" не дозволений усередині ${p.parent ?? "свого батька"}`,
    hint: {
      en: (p) =>
        `Allowed children of ${p.parent ?? "this parent"}: ${p.expected ?? "see the nesting table"}. A tab goes only into tabs, a column only into table.`,
      uk: (p) =>
        `Дозволені діти ${p.parent ?? "цього батька"}: ${p.expected ?? "див. таблицю вкладеності"}. Вкладка (tab) лише в tabs, колонка (column) лише в table.`,
    },
  },
  "form.limits": {
    en: () => "A form exceeds 8 levels or 200 elements",
    uk: () => "Форма перевищує 8 рівнів або 200 елементів",
    hint: {
      en: "Flatten nested groups or move part of the elements into a component.",
      uk: "Сплющіть вкладені групи або винесіть частину елементів у компонент.",
    },
  },
  "formLayer.limits": {
    en: () =>
      "A form layer exceeds 200 operations, 50 keys in values or 1000 characters in a string",
    uk: () =>
      "Шар налаштувань форми перевищує 200 операцій, 50 ключів у values або 1000 символів у рядку",
    hint: {
      en: "Keep only the operations that differ from the base form; merge repeated settings into one operation and shorten long strings.",
      uk: "Залиште лише операції, що відрізняються від базової форми; зведіть повторні settings в одну операцію і скоротіть довгі рядки.",
    },
  },
  "formLayer.add-source": {
    en: () =>
      "A form layer operation add must name exactly one source, and it names none or several",
    uk: () =>
      "Операція add шару налаштувань форми має називати рівно одне джерело, а називає жодного чи кілька",
    hint: {
      en: "Keep exactly one of attribute (the id of a model element), relatedList ({ object, attribute }: the object UUID and the id of its reference attribute) or component (the UUID of an InterfaceComponent object).",
      uk: "Залиште рівно один з ключів: attribute (id елемента моделі), relatedList ({ object, attribute }: UUID об'єкта й id його реквізиту-посилання) або component (UUID об'єкта InterfaceComponent).",
    },
  },
  "interfaceCommand.target": {
    en: () =>
      "An interface command has a wrong set of keys: it names exactly one of action, handler and standard",
    uk: () =>
      "Команда інтерфейсу має хибний набір ключів: вона називає рівно один з action, handler і standard",
    hint: {
      en: "Use action for a custom action (customActions), handler (with optional requires and writes) for a client handler, standard (with mark or removed) to show a standard action as a command, move or remove it; placement and title are required unless the command is removed. A command carries no rights of its own.",
      uk: "Для кастомної дії (customActions) — action, для клієнтського обробника — handler (з необов'язковими requires і writes), щоб назвати стандартну дію, перенести чи прибрати її команду — standard (з mark або removed); placement і title обов'язкові, якщо команду не прибрано. Власних прав команда не має.",
    },
  },
  "interfaceCommand.standard-id": {
    en: () => "A standard command entry of presentation.commands has an id",
    uk: () => "Запис standard у presentation.commands має id",
    hint: {
      en: 'A standard command has only a derived id (<objectUUID>#command:<action>): remove the "id" key.',
      uk: 'Стандартна команда має лише виведений id (<objectUUID>#command:<action>): приберіть ключ "id".',
    },
  },
  "interfaceCommand.mark": {
    en: (p) =>
      p.expected === "required"
        ? `A standard command "${p.action ?? "?"}" goes both ways and needs mark`
        : `A standard command "${p.action ?? "?"}" has one direction and takes no mark`,
    uk: (p) =>
      p.expected === "required"
        ? `Стандартна команда "${p.action ?? "?"}" діє в обидва боки й потребує mark`
        : `Стандартна команда "${p.action ?? "?"}" діє в один бік і не бере mark`,
    hint: {
      en: (p) =>
        p.expected === "required"
          ? 'Declare two commands: "mark": true sets the mark, "mark": false clears it.'
          : 'Remove the "mark" key: the direction of this action is fixed.',
      uk: (p) =>
        p.expected === "required"
          ? 'Оголосіть дві команди: "mark": true ставить позначку, "mark": false знімає її.'
          : 'Приберіть ключ "mark": напрямок цієї дії сталий.',
    },
  },
  "interface.name-duplicate": {
    en: (p) =>
      p.expected === "built-in"
        ? `List view "${p.name ?? "table"}" is built in and cannot be declared`
        : `Name "${p.name ?? "?"}" is declared twice in the interface part of the project`,
    uk: (p) =>
      p.expected === "built-in"
        ? `Вид списку "${p.name ?? "table"}" вбудований і не оголошується`
        : `Ім'я "${p.name ?? "?"}" оголошено двічі в частині interface проєкту`,
    hint: {
      en: (p) =>
        p.expected === "built-in"
          ? 'Remove "table" from interface.listViews: the table view is built in and always allowed.'
          : "Names in handlers, listViews and pages are unique within their array: remove the repeated entry.",
      uk: (p) =>
        p.expected === "built-in"
          ? 'Приберіть "table" з interface.listViews: вид "table" вбудований і завжди дозволений.'
          : "Імена в handlers, listViews і pages унікальні в межах свого масиву: приберіть повторний запис.",
    },
  },
  "customTable.column-type": {
    en: (p) =>
      `Field "${p.field}" does not fit the column type form (logical type, PgEnum or Raw)`,
    uk: (p) =>
      `Поле "${p.field}" не підходить до форми типу колонки (логічний тип, PgEnum або Raw)`,
  },
  "customTable.identity-type": {
    en: () => "identity requires SmallInt, Integer or BigInt type",
    uk: () => "identity вимагає тип SmallInt, Integer або BigInt",
  },
  "posting.parse": {
    en: (p) => `Invalid expression: ${p.detail ?? "syntax error"}`,
    uk: (p) => `Некоректний вираз: ${p.detail ?? "синтаксична помилка"}`,
  },
  "pgEnum.value-duplicate": {
    en: () => "Enum label is already declared earlier in values",
    uk: () => "Мітка переліку вже оголошена раніше в values",
  },
  "debt.not-canonical": {
    en: () =>
      "sql-debt.json lists its units sorted by code units and without duplicates",
    uk: () =>
      "sql-debt.json перелічує одиниці відсортованими за кодовими одиницями й без дублів",
    hint: {
      en: "Run simetra fix once the metadata files are valid and every .sql parses: it sorts the list and removes duplicates and entries that are no longer debt.",
      uk: "Виконайте simetra fix, коли файли метаданих коректні й кожен .sql розбирається: він відсортує перелік і прибере дублі та записи, що вже не є боргом.",
    },
  },
  "declarations.not-canonical": {
    en: () =>
      "A .functions.json file lists its declarations sorted by function (entries without schema first, then by schema and name) and declares each function once",
    uk: () =>
      "Файл .functions.json перелічує декларації відсортованими за функцією (записи без схеми — першими, далі за схемою й ім'ям) і декларує кожну функцію один раз",
  },
  "scope.name-reserved": {
    en: () => 'Scope kind name "none" is reserved',
    uk: () => 'Ім\'я виду скоупу "none" зарезервоване',
  },
  "schema.reserved": {
    en: () => "Schema simetra belongs to the platform",
    uk: () => "Схема simetra належить платформі",
    hint: {
      en: "Choose another schema; the platform keeps its own objects in simetra.",
      uk: "Оберіть іншу схему: платформа тримає власні об'єкти в simetra.",
    },
  },
  "project.database-removed": {
    en: () => 'project.meta.json declares "database", which is not a key',
    uk: () => 'project.meta.json описує "database", а такого ключа немає',
    hint: {
      en: 'The platform runs only on postgres, so a project does not choose a database provider. Delete the whole "database" object from project.meta.json.',
      uk: 'Платформа працює лише на postgres, тож проєкт не обирає провайдера бази. Видаліть увесь об\'єкт "database" з project.meta.json.',
    },
  },
  "project.sort-language-invalid": {
    en: () =>
      "sortLanguage is not a canonical language code with a known sort order",
    uk: () =>
      "sortLanguage — не канонічний код мови з відомим порядком сортування",
    hint: {
      en: (p) =>
        `sortLanguage is a BCP 47 code "language[-Script][-REGION]" by which the database and the client sort text. ${
          p.expected === undefined
            ? 'Write a code such as "uk" or "en-US", or remove the field to use "en-US".'
            : `Write "${p.expected}" instead.`
        }`,
      uk: (p) =>
        `sortLanguage — код BCP 47 «мова[-Script][-REGION]», за яким база й клієнт сортують текст. ${
          p.expected === undefined
            ? 'Вкажіть код на зразок "uk" чи "en-US" або приберіть поле, щоб узяти "en-US".'
            : `Вкажіть натомість "${p.expected}".`
        }`,
    },
  },
  "scope.not-allowed": {
    en: () => 'Enumeration scope can only be "none"',
    uk: () => 'Скоуп переліку може бути лише "none"',
  },
  "type.cross-scope-not-allowed": {
    en: () => "Only Ref type accepts crossScope",
    uk: () => "Лише тип Ref приймає crossScope",
  },
  "type.default-not-allowed": {
    en: () =>
      "defaultValue is not allowed for an array, allowedTypes, Bytes, Json or RichText value",
    uk: () =>
      "defaultValue не допускається для масиву, allowedTypes, Bytes, Json чи RichText",
    hint: {
      en: "Such a value has no scalar literal that would make a valid column DEFAULT.",
      uk: "Таке значення не має скалярного літерала, з якого вийшов би коректний DEFAULT колонки.",
    },
  },
  "type.default-mismatch": {
    en: () => "defaultValue does not match the logical type",
    uk: () => "defaultValue не відповідає логічному типу",
    hint: {
      en: "Boolean takes a boolean; SmallInt and Integer take a number; BigInt and Numeric take a number or a string; UUID, String, Text, Date, DateTime and a Ref to an enumeration take a string.",
      uk: "Boolean приймає булеве значення; SmallInt і Integer — число; BigInt і Numeric — число або рядок; UUID, String, Text, Date, DateTime і Ref на перерахування — рядок.",
    },
  },
  "type.default-fill-mismatch": {
    en: () => "defaultValue fill does not match the logical type",
    uk: () => "fill у defaultValue не відповідає логічному типу",
    hint: {
      en: (p) =>
        p.expected
          ? `Use ${p.expected} for this type.`
          : "fill applies only to a scalar DateTime (now), Date (today) or UUID (newUuid).",
      uk: (p) =>
        p.expected
          ? `Для цього типу вжийте ${p.expected}.`
          : "fill застосовується лише до скалярних DateTime (now), Date (today) чи UUID (newUuid).",
    },
  },
  "type.default-empty-mismatch": {
    en: () => "defaultValue empty does not match the logical type",
    uk: () => "empty у defaultValue не відповідає логічному типу",
    hint: {
      en: (p) =>
        p.expected
          ? `Use ${p.expected} for this type.`
          : "empty applies only to an array (true) or a scalar Json (object or array).",
      uk: (p) =>
        p.expected
          ? `Для цього типу вжийте ${p.expected}.`
          : "empty застосовується лише до масиву (true) чи скалярного Json (object або array).",
    },
  },
  "type.default-invalid": {
    en: () => "defaultValue is outside the type",
    uk: () => "defaultValue виходить за межі типу",
    hint: {
      en: "SmallInt and Integer take an integer in range; BigInt takes a safe integer or an int8 integer string; Numeric fits precision and scale, a string being a plain decimal; String fits length; Date is YYYY-MM-DD; DateTime is ISO 8601 with a zone; UUID is a UUID string.",
      uk: "SmallInt і Integer — ціле в межах типу; BigInt — точне ціле число або рядок цілого в межах int8; Numeric — у межах precision і scale, рядок — простий десятковий дріб; String — не довший за length; Date — YYYY-MM-DD; DateTime — ISO 8601 з поясом; UUID — рядок UUID.",
    },
  },

  // --- Стадія 1: файли ---
  "project.missing": {
    en: () => "project.meta.json is missing",
    uk: () => "Немає project.meta.json",
    hint: {
      en: "Every command that reads the metadata directory needs this file: it names the project. Nothing changed. Create project.meta.json at the root of metadata/, or run the command in the metadata directory.",
      uk: "Цей файл потрібен кожній команді, що читає теку метаданих: він називає проєкт. Нічого не змінено. Створіть project.meta.json у корені metadata/ або запустіть команду в теці метаданих.",
    },
  },
  "project.timezone-unknown": {
    en: (p) =>
      `Time zone "${p.timezone}" is not a known region name "Area/City" or "UTC"`,
    uk: (p) =>
      `Часовий пояс "${p.timezone}" — не відоме ім'я регіону "Area/City" і не "UTC"`,
    hint: {
      en: 'The project "timezone" is an IANA region name or "UTC": the database and the client read short names (EET, IST, CST) and offsets differently. Set "timezone" in project.meta.json to a name such as "Europe/Kyiv", or to "UTC".',
      uk: 'Пояс проєкту "timezone" — ім\'я регіону IANA або "UTC": короткі імена (EET, IST, CST) і зсуви база й клієнт читають по-різному. Вкажіть у "timezone" файлу project.meta.json ім\'я на кшталт "Europe/Kyiv" або "UTC".',
    },
  },
  "file.unknown-path": {
    en: () => "File is not part of the metadata layout",
    uk: () => "Файл не входить до розкладки метаданих",
    hint: {
      en: "Objects live in <kind folder>/<Name>/<Name>.meta.json with optional <Name>.module.ts, <Name>.form.ts and <Name>.sql; shared SQL lives in sql/<schema>/<file>.sql.",
      uk: "Об'єкти лежать у <тека виду>/<Name>/<Name>.meta.json з необов'язковими <Name>.module.ts, <Name>.form.ts і <Name>.sql; спільний SQL лежить у sql/<схема>/<файл>.sql.",
    },
  },
  "file.movements-block": {
    en: (p) =>
      p.line === undefined
        ? `Invalid movement query block: ${p.detail}`
        : `Invalid movement query block at line ${p.line}: ${p.detail}`,
    uk: (p) =>
      p.line === undefined
        ? `Некоректний блок запиту рухів: ${p.detail}`
        : `Некоректний блок запиту рухів у рядку ${p.line}: ${p.detail}`,
    hint: {
      en: "Movement queries live in <Document>.sql between '-- @movements <Register>' and '-- @end'.",
      uk: "Запити рухів лежать у <Document>.sql між '-- @movements <Register>' і '-- @end'.",
    },
  },
  "file.movements-marker-indented": {
    en: (p) =>
      `Marker at line ${p.line} is indented and is not recognized as a movement query marker`,
    uk: (p) =>
      `Маркер у рядку ${p.line} має відступ і не розпізнається як маркер запиту рухів`,
    hint: {
      en: "Markers '-- @movements' and '-- @end' must start at the beginning of the line; an indented one is treated as a plain comment.",
      uk: "Маркери '-- @movements' і '-- @end' мають починатися з початку рядка; маркер з відступом вважається звичайним коментарем.",
    },
  },
  "sql.parse": {
    en: (p) =>
      `SQL syntax error at line ${p.line}, column ${p.column}: ${p.detail}`,
    uk: (p) =>
      `Синтаксична помилка SQL у рядку ${p.line}, колонці ${p.column}: ${p.detail}`,
  },
  "sql.statement-not-allowed": {
    en: (p) =>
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
    uk: (p) =>
      p.detail === "kindModule"
        ? `${p.statement} (${p.class}) у рядку ${p.line} не дозволений у модулі .sql об'єкта виду`
        : p.detail === "rowRuleName"
          ? `CHECK у рядку ${p.line} не має імені обмеження`
          : p.detail === "clusterObject"
            ? `${p.statement} у рядку ${p.line} стосується об'єкта кластера, яким база застосунку не володіє`
            : p.detail === "unknownObjectType"
              ? `${p.statement} у рядку ${p.line} стосується типу об'єкта, якого компілятор не знає`
              : p.detail === undefined || p.detail === "allInSchema"
                ? `${p.statement} у рядку ${p.line} не дозволений у файлі .sql`
                : `${p.statement} у рядку ${p.line} не дозволений у файлі .sql: ${p.detail}`,
    hint: {
      en: (p) =>
        p.detail === "kindModule"
          ? (KIND_MODULE_REPLACEMENT[String(p.class)] ?? KIND_MODULE_GENERAL).en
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
      uk: (p) =>
        p.detail === "kindModule"
          ? (KIND_MODULE_REPLACEMENT[String(p.class)] ?? KIND_MODULE_GENERAL).uk
          : p.detail === "rowRuleName"
            ? "Дайте правилу рядка ім'я: ALTER TABLE <таблиця> ADD CONSTRAINT <ім'я> CHECK (…). Ім'я ідентифікує обмеження в базі й у explain."
            : p.detail === "clusterObject"
              ? p.feature === "database"
                ? "CONNECT і логіни — операція оператора, а не бажаний стан; див. docs/external-writer.md застосунку."
                : "Об'єкт кластера поза бажаним станом бази застосунку."
              : p.detail === "unknownObjectType"
                ? "Використайте GRANT/REVOKE або COMMENT на об'єкті бази застосунку."
                : p.detail === "allInSchema"
                  ? "Надавайте гранти на кожен об'єкт: ON ALL … IN SCHEMA — разова дія, а не стан каталогу."
                  : p.feature === "rowLevelSecurity"
                    ? "Row-level security — властивість таблиці: задайте rowLevelSecurity на таблиці в метаданих замість ALTER TABLE."
                    : p.feature === "publication"
                      ? "Публікації створює провайдер; файл .sql керує лише членством у них: використайте ALTER PUBLICATION … ADD/DROP/SET TABLE."
                      : "Файли .sql містять об'єкти, якими модель не володіє: функції, процедури, агрегати, тригери, представлення, матеріалізовані представлення, політики, гранти, привілеї за замовчуванням, коментарі, розширення, послідовності, домени, членство в публікаціях (ALTER PUBLICATION), REPLICA IDENTITY і налаштування функцій. Таблиці, індекси й енам-типи — об'єкти метаданих; DROP і зміни даних не є бажаним станом.",
    },
  },
  "sql.unit-duplicate": {
    en: (p) =>
      `${p.identity} at line ${p.line} is already defined by ${p.first}`,
    uk: (p) => `${p.identity} у рядку ${p.line} уже визначений у ${p.first}`,
    hint: {
      en: "A function is identified by schema, name and argument types; a trigger or policy by its table and name; a grant by its object, grantees and privileges.",
      uk: "Функцію ідентифікують схема, ім'я й типи аргументів; тригер або політику — таблиця й ім'я; грант — об'єкт, отримувачі й привілеї.",
    },
  },
  "sql.grant-target-unqualified": {
    en: (p) =>
      p.reason === "typeReference"
        ? `${p.statement} at line ${p.line} has a %TYPE reference in the signature of ${p.target}`
        : p.reason === "argumentType"
          ? `${p.statement} at line ${p.line} has an argument type without a schema in ${p.target}`
          : `${p.statement} at line ${p.line} has a target without a schema: ${p.target}`,
    uk: (p) =>
      p.reason === "typeReference"
        ? `${p.statement} у рядку ${p.line} має посилання %TYPE у сигнатурі ${p.target}`
        : p.reason === "argumentType"
          ? `${p.statement} у рядку ${p.line} має тип аргументу без схеми в ${p.target}`
          : `${p.statement} у рядку ${p.line} має ціль без схеми: ${p.target}`,
    hint: {
      en: "The target of a verbatim GRANT/REVOKE must be schema-qualified and free of %TYPE, and each argument type must be schema-qualified or a built-in catalog type: the compiler keys the grant by the file schema, while Postgres resolves an unqualified name, type or %TYPE by the session, so the key could name another object. Write schema.name (for a function schema.name(argument types)), spell each argument type out and qualify a non-built-in one, e.g. public.citext.",
      uk: "Ціль дослівного GRANT/REVOKE має бути кваліфікована схемою й без %TYPE, а кожен тип аргументу — кваліфікований або вбудований тип каталогу: компілятор ключує грант за схемою файлу, а Postgres розв'язує некваліфіковане ім'я, тип чи %TYPE за сесією, тож ключ міг би називати інший об'єкт. Запишіть схема.ім'я (для функції схема.ім'я(типи аргументів)), явно впишіть кожен тип аргументу й кваліфікуйте невбудований, напр. public.citext.",
    },
  },
  "sql.generated-grant": {
    en: (p) =>
      `Privileges on ${p.object} are generated from the metadata; this statement contradicts them`,
    uk: (p) =>
      `Права на ${p.object} генеруються з метаданих; цей оператор їм суперечить`,
    hint: {
      en: "Remove the statement; simetra fix removes it when every target belongs to the platform — a statement that also names other objects is split by hand. An external role gets EXECUTE on a policy function from TO of the calling policy, and may be granted a declared function only when its declaration has the caller user and a check.",
      uk: "Приберіть оператор; simetra fix прибирає його, коли всі цілі належать платформі, — оператор, що називає й чужі об'єкти, ділять вручну. Зовнішня роль дістає EXECUTE на функцію політики з TO політики-викликача, а грант на задекларовану функцію — лише коли декларація має викликача user і check.",
    },
  },
  // Форма — політика, тригер чи DML тіла функції (Правило 1); заміна
  // політики й тригера — та сама, що підказує модуль виду, а тілу підказка
  // називає, хто пише таблицю виду.
  "sql.kind-table-verbatim": {
    en: (p) =>
      kindTableVerbatim(p).en +
      (p.unqualified === "yes" ? UNQUALIFIED_NOTE.message.en : ""),
    uk: (p) =>
      kindTableVerbatim(p).uk +
      (p.unqualified === "yes" ? UNQUALIFIED_NOTE.message.uk : ""),
    hint: {
      en: (p) =>
        kindTableVerbatimHint(p).en +
        (p.unqualified === "yes" ? UNQUALIFIED_NOTE.hint.en : ""),
      uk: (p) =>
        kindTableVerbatimHint(p).uk +
        (p.unqualified === "yes" ? UNQUALIFIED_NOTE.hint.uk : ""),
    },
  },
  "sql.function-body-statement": {
    en: (p) =>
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
    uk: (p) =>
      p.statement === "nonLiteralExecute"
        ? `Функція ${p.function} у рядку ${p.line} виконує EXECUTE нелітерального тексту`
        : p.statement === "dynamicText"
          ? `Функція ${p.function} у рядку ${p.line} викликає функцію, що виконує текст SQL`
          : p.statement === "language"
            ? `Функція ${p.function} у рядку ${p.line} написана мовою, іншою за sql і plpgsql`
            : p.statement === "unread"
              ? `Функція ${p.function} у рядку ${p.line} має частину, яку компілятор не прочитав`
              : p.statement === "longText"
                ? `Функція ${p.function} у рядку ${p.line} має рядок, коментар чи текст у лапках, задовгий для читання компілятором; сама функція може бути справною`
                : `Функція ${p.function} у рядку ${p.line} виконує ${p.statement}, якого тілу функції виконувати не можна`,
    hint: {
      en: "The body of a function or procedure, in any .sql file and in SQL debt too, runs only allowlisted statements: SELECT, INSERT, UPDATE, DELETE, MERGE, LOCK, SET LOCAL, CALL, NOTIFY, REFRESH MATERIALIZED VIEW of a view of the model, DO, and temporary tables of the body itself (CREATE TEMP TABLE … ON COMMIT DROP and their DROP). The text of a literal EXECUTE and a DO block follow the same list. A non-literal EXECUTE, a call of a function that executes SQL text (query_to_xml, ts_stat, dblink, cron.schedule and the like), another language or a part the compiler cannot read cannot be judged, so they are refused too. A plain '…' string may have any length when it is one literal (join parts with ||, not with a line break between quotes); split any other text longer than about 300 characters (a comment, $…$, E'…', a quoted name) into shorter parts. Otherwise rewrite the function without the statement or move the change into metadata or a migration.",
      uk: "Тіло функції чи процедури, у будь-якому файлі .sql і в боргу теж, виконує лише оператори з дозвільного переліку: SELECT, INSERT, UPDATE, DELETE, MERGE, LOCK, SET LOCAL, CALL, NOTIFY, REFRESH MATERIALIZED VIEW подання моделі, DO і тимчасові таблиці самого тіла (CREATE TEMP TABLE … ON COMMIT DROP та їхній DROP). Текст літерального EXECUTE і блок DO — за тим самим переліком. Нелітеральний EXECUTE, виклик функції, що виконує текст SQL (query_to_xml, ts_stat, dblink, cron.schedule тощо), іншу мову чи частину, яку компілятор не прочитав, судити неможливо, тож вони теж заборонені. Простий рядок '…' може мати будь-яку довжину, коли це один літерал (частини з'єднуйте через ||, а не переводом рядка між лапками); інший текст, довший за приблизно 300 знаків (коментар, $…$, E'…', ім'я в лапках), поділіть на коротші частини. Інакше перепишіть функцію без цього оператора або перенесіть зміну в метадані чи міграцію.",
    },
  },
  "sql.function-body-session-setting": {
    en: (p) =>
      p.form === "reset"
        ? `Function ${p.function} at line ${p.line} runs RESET${p.setting === undefined ? " ALL" : ` ${p.setting}`}, which changes the session past the transaction`
        : p.form === "setConfig"
          ? `Function ${p.function} at line ${p.line} calls set_config(${p.setting === undefined ? "…" : `'${p.setting}'`}, …) without the literal true as its third argument, so the setting outlives the transaction`
          : `Function ${p.function} at line ${p.line} runs SET${p.setting === undefined ? "" : ` ${p.setting}`} without LOCAL, so the setting outlives the transaction`,
    uk: (p) =>
      p.form === "reset"
        ? `Функція ${p.function} у рядку ${p.line} виконує RESET${p.setting === undefined ? " ALL" : ` ${p.setting}`}, що змінює сесію поза транзакцією`
        : p.form === "setConfig"
          ? `Функція ${p.function} у рядку ${p.line} викликає set_config(${p.setting === undefined ? "…" : `'${p.setting}'`}, …) без літерала true третім аргументом, тож налаштування переживає транзакцію`
          : `Функція ${p.function} у рядку ${p.line} виконує SET${p.setting === undefined ? "" : ` ${p.setting}`} без LOCAL, тож налаштування переживає транзакцію`,
    hint: {
      en: "A connection of the command pool serves the next command of another user, so a function body changes a session setting only for its own transaction: SET LOCAL <setting> = <value>, or set_config('<setting>', <value>, true) with the literal true. SET without LOCAL and RESET change the session past the transaction (a statement_timeout or lock_timeout left behind would break the commands of other users), so they are refused in every .sql file, SQL debt included. A setting the whole call needs can also be a SET option of CREATE FUNCTION: Postgres restores it when the function returns.",
      uk: "З'єднання пулу команд обслуговує наступну команду іншого користувача, тож тіло функції змінює налаштування сесії лише для своєї транзакції: SET LOCAL <налаштування> = <значення> або set_config('<налаштування>', <значення>, true) з літералом true. SET без LOCAL і RESET змінюють сесію поза транзакцією (лишений statement_timeout чи lock_timeout ламав би команди інших користувачів), тож вони заборонені в будь-якому файлі .sql, борг включно. Налаштування на весь виклик може бути й опцією SET у CREATE FUNCTION: Postgres повертає його, коли функція завершується.",
    },
  },
  "sql.function-body-temp-type": {
    en: (p) =>
      `Function ${p.function} at line ${p.line} creates temporary table ${p.table}, named after a type of pg_catalog`,
    uk: (p) =>
      `Функція ${p.function} у рядку ${p.line} створює тимчасову таблицю ${p.table} з іменем типу pg_catalog`,
    hint: {
      en: "A temporary table also creates a row type of the same name in pg_temp, and Postgres looks up type names in pg_temp before pg_catalog. Until the end of the transaction such a table would replace the builtin type (uuid, text, int4 and the like) for every unqualified cast and declaration of the command. Give the temporary table of the body a name that is not a type of pg_catalog.",
      uk: "Тимчасова таблиця створює ще й однойменний тип рядка в pg_temp, а Postgres шукає імена типів у pg_temp раніше за pg_catalog. До кінця транзакції така таблиця підмінила б вбудований тип (uuid, text, int4 тощо) для кожного некваліфікованого приведення й оголошення команди. Дайте тимчасовій таблиці тіла ім'я, що не є типом pg_catalog.",
    },
  },
  "sql.function-body-session-builtin": {
    en: (p) =>
      `Function ${p.function} at line ${p.line} calls ${p.call}, which changes session state beyond the transaction`,
    uk: (p) =>
      `Функція ${p.function} у рядку ${p.line} викликає ${p.call}, що змінює стан сесії поза транзакцією`,
    hint: {
      // Порада — властивість запису класу (`advice`); запасний текст — для
      // імені, якого в класі немає (каталог не падає на параметрах).
      en: (p) =>
        outlivesAdvice(String(p.call))?.en ??
        "This builtin leaves state that outlives the transaction in a pooled connection; do not call it in a function body.",
      uk: (p) =>
        outlivesAdvice(String(p.call))?.uk ??
        "Ця вбудована лишає стан, що переживає транзакцію, у з'єднанні пулу; не кличте її в тілі функції.",
    },
  },
  "sql.platform-function-call": {
    en: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.function}, a platform or generated function application SQL may not call`,
    uk: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` у рядку ${p.line}`} викликає ${p.function} — функцію платформи чи згенеровану, якої SQL застосунку кликати не можна`,
    hint: {
      en: (p) =>
        p.grouped !== undefined
          ? `${p.function} returns the ungrouped rows of a virtual table, for reports of the platform only: a measure in its row is one term of a sum, not a balance or a turnover. Application SQL reads the grouped function: call ${p.grouped} instead, with the same arguments; it returns the same columns, one row per key.`
          : `${calledAttribute.en(p.attribute)}Application SQL calls only the platform functions that read, such as simetra.current_user_id(), and only the generated functions that read: lookups of predefined items, virtual tables of registers and membership functions. The other platform functions write the platform's tables and identities, and the other generated functions (save, post and unpost of a document, totals recalculation, movement wrappers, trigger functions) write tables of kinds: called from application SQL they would act past the commands and the rights.`,
      uk: (p) =>
        p.grouped !== undefined
          ? `${p.function} повертає незгорнуті рядки віртуальної таблиці, лише для звітів платформи: міра її рядка — доданок суми, а не залишок чи оборот. SQL застосунку читає функцію зі згортанням: кличте ${p.grouped} з тими самими аргументами; вона має ті самі колонки, по одному рядку на ключ.`
          : `${calledAttribute.uk(p.attribute)}SQL застосунку кличе лише функції платформи, що читають, як-от simetra.current_user_id(), і лише згенеровані функції, що читають: пошук предвизначених, віртуальні таблиці регістрів і функції членства. Решта функцій платформи пишуть її таблиці й ідентичності, а решта згенерованих (save, post і unpost документа, перерахунок підсумків, обгортки рухів, тригерні функції) пишуть таблиці видів: викликані з SQL застосунку, вони діяли б повз команди й права.`,
    },
  },
  "sql.expression-call-not-allowed": {
    en: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.call}, a function an expression may not call`,
    uk: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` у рядку ${p.line}`} викликає ${p.call} — функцію, якої вираз кликати не може`,
    hint: {
      en: (p) =>
        `${calledAttribute.en(p.attribute)}Postgres evaluates a view, a policy expression and the default, generated, CHECK and index expressions of an adopted table on every read or write, also by the API role, so they call only allowlisted builtins (unqualified or pg_catalog.<name>), functions of the model by schema and name, and listed provider functions (a Supabase session function, such as auth.uid(), is sql.provider-function-foreign). A column default may also call nextval('<schema>.<sequence>') of a sequence of the model. set_config, functions that execute SQL text and other functions are refused in every file, debt included. Move the logic into a function of the model and call it by its qualified name, or into a command of the object.`,
      uk: (p) =>
        `${calledAttribute.uk(p.attribute)}Postgres обчислює подання, вираз політики й вирази за замовчуванням, генеровані, CHECK та індексів прийнятої таблиці на кожному читанні чи записі, зокрема ролі API, тож вони кличуть лише вбудовані з переліку (некваліфіковані чи pg_catalog.<ім'я>), функції моделі за схемою й іменем і поіменні функції провайдера (функція сесії Supabase, як-от auth.uid(), — sql.provider-function-foreign). Значення колонки за замовчуванням може ще кликати nextval('<схема>.<послідовність>') послідовності моделі. set_config, функції, що виконують текст SQL, та інші функції відмовляються в будь-якому файлі, борг включно. Перенесіть логіку у функцію моделі й кличте її кваліфікованим іменем або в команду об'єкта.`,
    },
  },
  "sql.provider-function-foreign": {
    en: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.function}(), a Supabase session function that the database of the project does not have${p.chain === undefined ? "" : `: ${p.chain}`}`,
    uk: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` у рядку ${p.line}`} викликає ${p.function}() — функцію сесії Supabase, якої база проєкту не має${p.chain === undefined ? "" : `: ${p.chain}`}`,
    hint: {
      en: (p) =>
        `${(FOREIGN_FUNCTION_HINT[String(p.function)] ?? FOREIGN_FUNCTION_HINT_FALLBACK).en} The same applies to every expression, function head and function body of application SQL.`,
      uk: (p) =>
        `${(FOREIGN_FUNCTION_HINT[String(p.function)] ?? FOREIGN_FUNCTION_HINT_FALLBACK).uk} Те саме стосується кожного виразу, голови й тіла функції SQL застосунку.`,
    },
  },
  "sql.scope-set-direct-call": {
    en: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.call} directly, the set function of ${p.kind === "" ? "a scope kind without an id" : `scope kind ${p.kind}`}; only the platform may call it`,
    uk: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` у рядку ${p.line}`} викликає ${p.call} напряму — функцію множини виду скоупу ${p.kind === "" ? "без id" : p.kind}; її кличе лише платформа`,
    hint: {
      en: (p) =>
        `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.en(p.name) ?? ""}${SET_FUNCTION_OVERLOAD.en(p.call)}${p.kind === "" ? `${FIX_IDS.en} Then compile again: the replacement carries the id of the kind.` : `Call ${p.wrapper} instead: the scope pin and the actor snapshot narrow only that call. An external role cannot execute it: a policy with such a role in TO calls a policy function in a closed schema, and that function calls ${p.wrapper}. If adding the scope kind was refused with this error, nothing was written: write the kind into project.meta.json yourself with "id": "${p.kind}", remove the record of ${p.call} from its .functions.json, if there is one, and make the replacements.`}`,
      uk: (p) =>
        `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.uk(p.name) ?? ""}${SET_FUNCTION_OVERLOAD.uk(p.call)}${p.kind === "" ? `${FIX_IDS.uk} Потім скомпілюйте ще раз: заміна містить id виду.` : `Кличте ${p.wrapper}: закріплення скоупу й знімок актора звужують лише цей виклик. Зовнішня роль виконати його не може: політика з такою роллю в TO кличе функцію політики в закритій схемі, а та — ${p.wrapper}. Якщо цією помилкою відмовлено додати вид скоупу, нічого не записано: запишіть вид у project.meta.json самі з "id": "${p.kind}", приберіть запис ${p.call} з його .functions.json, якщо він є, і зробіть заміни.`}`,
    },
  },
  "sql.dimension-values-direct-call": {
    en: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.call} directly, the values function of access dimension "${p.dimension}"; only the platform may call it`,
    uk: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` у рядку ${p.line}`} викликає ${p.call} напряму — функцію значень виміру доступу "${p.dimension}"; її кличе лише платформа`,
    hint: {
      en: (p) =>
        `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.en(p.name) ?? ""}${SET_FUNCTION_OVERLOAD.en(p.call)}Remove the call: a direct call reads the values past the actor snapshot. To limit rows by the dimension, give the grant of a role "extent": { "dimension": "${p.dimension}" }. For any other need write your own function with its own query; a policy calls it as a policy function in a closed schema.`,
      uk: (p) =>
        `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.uk(p.name) ?? ""}${SET_FUNCTION_OVERLOAD.uk(p.call)}Приберіть виклик: прямий виклик читає значення повз знімок актора. Щоб обмежити рядки за виміром, дайте гранту ролі "extent": { "dimension": "${p.dimension}" }. Для іншої потреби напишіть власну функцію зі своїм запитом; політика кличе її як функцію політики в закритій схемі.`,
    },
  },
  "sql.namespace-conflict": {
    en: (p) =>
      `${p.identity} at line ${p.line} takes ${p.key} in ${catalogOf(p.space)}, already taken by ${p.other}`,
    uk: (p) =>
      `${p.identity} у рядку ${p.line} займає ${p.key} у ${catalogOf(p.space)}, яке вже займає ${p.other}`,
    hint: {
      en: "Postgres keeps functions, procedures and aggregates in one catalog (pg_proc, by name and argument types); tables, views, materialized views, sequences and indexes in another (pg_class); enum types, domains and the row types of tables and views in a third (pg_type). Objects of different classes cannot share a name there: rename one of them or put it in another schema.",
      uk: "Postgres тримає функції, процедури й агрегати в одному каталозі (pg_proc, за іменем і типами аргументів); таблиці, представлення, матеріалізовані представлення, послідовності й індекси — в іншому (pg_class); енам-типи, домени й типи рядків таблиць і представлень — у третьому (pg_type). Об'єкти різних класів не можуть ділити там ім'я: перейменуйте один із них або перенесіть в іншу схему.",
    },
  },
  // Для `dynamicSql` рядок — це оператор у тілі, а не початок функції, тож
  // текст ставить його до самого оператора; решта проблем — про функцію цілком.
  "sql.closed-shell": {
    en: (p) => {
      const problem = (
        CLOSED_SHELL_PROBLEM[String(p.problem)] ?? { en: p.problem }
      ).en
      return p.problem === "dynamicSql"
        ? `Function ${p.function} is outside the closed shell: ${problem} at line ${p.line}`
        : `Function ${p.function} at line ${p.line} is outside the closed shell: ${problem}`
    },
    uk: (p) => {
      const problem = (
        CLOSED_SHELL_PROBLEM[String(p.problem)] ?? { uk: p.problem }
      ).uk
      return p.problem === "dynamicSql"
        ? `Функція ${p.function} поза закритою оболонкою: ${problem} у рядку ${p.line}`
        : `Функція ${p.function} у рядку ${p.line} поза закритою оболонкою: ${problem}`
    },
    hint: CLOSED_SHELL_HINT,
  },
  // Одиниця боргу (`unit: "debt"`, `docs/architecture/application-sql.md`
  // «`search_path` і динамічний текст») — модуля прийнятої таблиці чи
  // спільного файлу — судиться лише платформним префіксом: текст називає, що
  // прибрати, і підказує конверсію.
  "sql.command-context-write": {
    en: (p) =>
      debtNonLiteral(p)
        ? `Debt SQL unit ${p.name} calls set_config with a setting name that is not a literal, so it can write a platform setting (simetra.*): write the name as a literal`
        : p.unit === "debt"
          ? `Debt SQL unit ${p.name} changes a platform session setting: remove ${debtRemoval(p, "en")}`
          : `SQL unit ${p.name} changes a platform session setting (${commandContextForm(p.form)?.en ?? p.form})`,
    uk: (p) =>
      debtNonLiteral(p)
        ? `Одиниця боргового SQL ${p.name} кличе set_config з назвою налаштування, що не є літералом, тож може писати налаштування платформи (simetra.*): запишіть назву літералом`
        : p.unit === "debt"
          ? `Одиниця боргового SQL ${p.name} змінює налаштування сесії платформи: приберіть ${debtRemoval(p, "uk")}`
          : `Одиниця SQL ${p.name} змінює налаштування сесії платформи (${commandContextForm(p.form)?.uk ?? p.form})`,
    hint: {
      en: (p) =>
        debtNonLiteral(p)
          ? DEBT_NON_LITERAL_HINT.en
          : p.unit === "debt"
            ? DEBT_PLATFORM_WRITE_HINT.en
            : COMMAND_CONTEXT_HINT.en,
      uk: (p) =>
        debtNonLiteral(p)
          ? DEBT_NON_LITERAL_HINT.uk
          : p.unit === "debt"
            ? DEBT_PLATFORM_WRITE_HINT.uk
            : COMMAND_CONTEXT_HINT.uk,
    },
  },
  "sql.head-not-allowed": {
    en: (p) =>
      `${p.head} at line ${p.line} runs ${headConstruct(p.construct)?.en ?? p.construct}${p.detail === undefined ? "" : ` (${p.detail})`}: ${p.chain}`,
    uk: (p) =>
      `${p.head} у рядку ${p.line} виконує ${headConstruct(p.construct)?.uk ?? p.construct}${p.detail === undefined ? "" : ` (${p.detail})`}: ${p.chain}`,
    hint: {
      en: (p) =>
        `${calledAttribute.en(p.attribute)}Functions of kind modules, subscription handlers, scope set functions, access dimension value functions and movement query blocks run in the middle of a command or of a policy, so the compiler accepts only what its allowlist names. A handler only checks: it reads with SELECT … INTO, assigns NEW and raises errors; it writes no table, runs no EXECUTE, CALL, SET or cursor, and no ASSERT (a session setting can switch ASSERT off: use IF … THEN RAISE). Every other head and every function it calls is a query function: LANGUAGE sql, a string body of exactly one SELECT, SET search_path = '' and no other SET option except the session settings a scope set function, a dimension value function or a policy function pins, at their pinned values (sql.head-settings). They read only qualified tables of kinds, adopted tables and views of the model, and call only query functions of the model, simetra.current_user_id(), generated functions that read, the listed provider functions (a Supabase session function, such as auth.uid(), is sql.provider-function-foreign) and builtins of the head allowlist: pure functions without session, connection or request state. Of the session they read only current_setting('request.jwt.claims', …) with the name as a plain literal. A verbatim policy expression has no such settings, so it never reads the session time zone: write now() AT TIME ZONE '<zone>' before a conversion to date, time, timetz or timestamp, and a date literal in ISO form. In a view or a policy a builtin is written as pg_catalog.<name>. Move a write into a command of the object or a TypeScript hook.`,
      uk: (p) =>
        `${calledAttribute.uk(p.attribute)}Функції модулів видів, обробники підписок, функції множини скоупу, функції значень вимірів доступу й блоки запиту рухів виконуються посеред команди чи політики, тож компілятор приймає лише те, що називає його дозвільний перелік. Обробник лише перевіряє: читає через SELECT … INTO, присвоює NEW і кидає помилки; він не пише таблиць, не виконує EXECUTE, CALL, SET, курсорів і ASSERT (ASSERT вимикає налаштування сесії: пишіть IF … THEN RAISE). Кожна інша голова й кожна функція, яку вона кличе, — функція-запит: LANGUAGE sql, рядкове тіло рівно з одного SELECT, SET search_path = '' і жодної іншої опції SET, крім налаштувань сесії, які фіксує функція множини, функція значень виміру чи функція політики, у їхніх зафіксованих значеннях (sql.head-settings). Вони читають лише кваліфіковані таблиці видів, прийняті таблиці й подання моделі та кличуть лише функції-запити моделі, simetra.current_user_id(), згенеровані функції, що читають, поіменні функції провайдера (функція сесії Supabase, як-от auth.uid(), — sql.provider-function-foreign) і вбудовані з переліку голови: чисті функції без стану сесії, з'єднання й запиту. Зі стану сесії вони читають лише current_setting('request.jwt.claims', …) з назвою голим літералом. Дослівний вираз політики таких налаштувань не має, тож ніколи не читає часової зони сесії: пишіть now() AT TIME ZONE '<зона>' перед перетворенням у date, time, timetz чи timestamp, а літерал дати — у формі ISO. У поданні чи політиці вбудовану пишуть як pg_catalog.<ім'я>. Перенесіть запис у команду об'єкта чи TypeScript-хук.`,
    },
  },
  "sql.domain-check-not-allowed": {
    en: (p) =>
      `CHECK of domain ${p.domain} at line ${p.line} runs ${headConstruct(p.construct)?.en ?? p.construct}${p.detail === undefined ? "" : ` (${p.detail})`}: ${p.chain}`,
    uk: (p) =>
      `CHECK домену ${p.domain} у рядку ${p.line} виконує ${headConstruct(p.construct)?.uk ?? p.construct}${p.detail === undefined ? "" : ` (${p.detail})`}: ${p.chain}`,
    hint: {
      en: (p) =>
        `${calledAttribute.en(p.attribute)}Postgres runs the CHECK of a domain whenever a value is cast to it, also in the middle of a command or of a policy, so the CHECK follows the rules of a query function: it calls only allowlisted builtins written as pg_catalog.<name> and query functions of the model, and reads only qualified tables of kinds, adopted tables and views of the model. Move other logic into a command of the object or a TypeScript hook.`,
      uk: (p) =>
        `${calledAttribute.uk(p.attribute)}Postgres виконує CHECK домену щоразу, коли значення приводять до нього, зокрема посеред команди чи політики, тож CHECK підлягає правилам функції-запиту: він кличе лише вбудовані з переліку, записані як pg_catalog.<ім'я>, і функції-запити моделі та читає лише кваліфіковані таблиці видів, прийняті таблиці й подання моделі. Перенесіть іншу логіку в команду об'єкта чи TypeScript-хук.`,
    },
  },
  "sql.head-settings": {
    en: (p) =>
      p.problem === "alter"
        ? `A separate ALTER FUNCTION changes ${p.setting} of function ${p.function} (line ${p.line}); only its CREATE FUNCTION may set it, to '${p.expected}'`
        : p.problem === "notFixed"
          ? `Function ${p.function} at line ${p.line} sets ${p.setting} without a fixed value; it must be '${p.expected}'`
          : p.problem === "value"
            ? `Function ${p.function} at line ${p.line} sets ${p.setting} to '${p.actual}' instead of '${p.expected}'`
            : `Function ${p.function} at line ${p.line} does not set ${p.setting} = '${p.expected}' in its CREATE FUNCTION`,
    uk: (p) =>
      p.problem === "alter"
        ? `Окремий ALTER FUNCTION змінює ${p.setting} функції ${p.function} (рядок ${p.line}); задавати його може лише її CREATE FUNCTION, значенням '${p.expected}'`
        : p.problem === "notFixed"
          ? `Функція ${p.function} у рядку ${p.line} задає ${p.setting} без фіксованого значення; потрібно '${p.expected}'`
          : p.problem === "value"
            ? `Функція ${p.function} у рядку ${p.line} задає ${p.setting} як '${p.actual}' замість '${p.expected}'`
            : `Функція ${p.function} у рядку ${p.line} не задає ${p.setting} = '${p.expected}' у своєму CREATE FUNCTION`,
    hint: {
      en: `A scope set function, an access dimension value function and a policy function run with the session of the client, which chooses its own time zone (PostgREST Prefer: timezone), date, interval, number, money, bytea and XML styles and text search configuration. The values the function reads and returns would then depend on the client, so the function pins these settings in its own options. Write ${PINNED_SETTINGS} in the CREATE FUNCTION statement, not in a separate ALTER FUNCTION; a function it calls sets none of them to another value.`,
      uk: `Функція множини скоупу, функція значень виміру доступу й функція політики виконуються в сесії клієнта, який сам обирає часову зону (Prefer: timezone PostgREST), стилі дат, інтервалів, чисел, грошей, bytea і XML та конфігурацію текстового пошуку. Значення, які функція читає й повертає, тоді залежали б від клієнта, тож функція фіксує ці налаштування у власних опціях. Напишіть ${PINNED_SETTINGS} в операторі CREATE FUNCTION, а не окремим ALTER FUNCTION; функція, яку вона кличе, не ставить жодному з них іншого значення.`,
    },
  },
  "sql.function-settings-shell": {
    en: (p) =>
      p.target === "notModel"
        ? `ALTER FUNCTION ${p.function} changes ${p.setting === "*" ? "every setting (RESET ALL)" : p.setting} of a function the application did not create`
        : `ALTER FUNCTION ${p.function} changes ${p.setting === "*" ? "every setting (RESET ALL)" : p.setting} of a function whose shell only its CREATE sets`,
    uk: (p) =>
      p.target === "notModel"
        ? `ALTER FUNCTION ${p.function} змінює ${p.setting === "*" ? "усі налаштування (RESET ALL)" : p.setting} функції, якої застосунок не створював`
        : `ALTER FUNCTION ${p.function} змінює ${p.setting === "*" ? "усі налаштування (RESET ALL)" : p.setting} функції, оболонку якої задає лише її CREATE`,
    hint: {
      en: (p) =>
        p.target === "notModel"
          ? "The form of a generated function, a platform function or a function of the database provider is held by the platform (or the provider); ALTER FUNCTION on it would change it past the generator. Remove the ALTER FUNCTION statement."
          : "The platform checks the shell (volatility, SECURITY, search_path, SET options) of kind module functions, subscription handlers, scope set functions, access dimension value functions and every function they call in the CREATE FUNCTION statement; a separate ALTER FUNCTION would change it past that check. Move the option into CREATE FUNCTION and remove the ALTER FUNCTION statement.",
      uk: (p) =>
        p.target === "notModel"
          ? "Форму згенерованої функції, функції платформи чи функції провайдера бази тримає платформа (чи провайдер); ALTER FUNCTION змінив би її повз генератор. Приберіть оператор ALTER FUNCTION."
          : "Оболонку (волатильність, SECURITY, search_path, опції SET) функцій модулів видів, обробників підписок, функцій множини скоупу, функцій значень вимірів доступу й кожної функції, яку вони кличуть, платформа перевіряє в операторі CREATE FUNCTION; окремий ALTER FUNCTION змінив би її повз цю перевірку. Перенесіть опцію в CREATE FUNCTION і приберіть оператор ALTER FUNCTION.",
    },
  },
  "sql.function-overload": {
    en: (p) =>
      `${p.identity} at line ${p.line} overloads ${p.function}: a function of a kind module has one signature`,
    uk: (p) =>
      `${p.identity} у рядку ${p.line} перевантажує ${p.function}: функція модуля виду має одну сигнатуру`,
    hint: {
      en: "Give each function of a kind module its own name in the schema: an overload makes a call resolve by argument types, which the frame cannot check.",
      uk: "Дайте кожній функції модуля виду власне ім'я в схемі: перевантаження робить виклик залежним від типів аргументів, чого рамка не перевіряє.",
    },
  },
  "sql.row-rule-grammar": {
    en: (p) =>
      `Row rule on ${p.table} at line ${p.line} is outside the row rule grammar: ${p.construct}`,
    uk: (p) =>
      `Правило рядка на ${p.table} у рядку ${p.line} поза граматикою правила рядка: ${p.construct}`,
    hint: ROW_RULE_GRAMMAR,
  },
  "sql.row-rule-foreign-table": {
    en: (p) =>
      `Row rule at line ${p.line} targets ${p.table}, which is not a table of this object`,
    uk: (p) =>
      `Правило рядка у рядку ${p.line} стоїть на ${p.table}, яка не є таблицею цього об'єкта`,
    hint: {
      en: "A row rule of a kind module constrains only the tables of its own object: move it to the module of the object that owns the table.",
      uk: "Правило рядка модуля виду обмежує лише таблиці свого об'єкта: перенесіть його в модуль об'єкта, якому належить таблиця.",
    },
  },
  "sql.row-rule-outside-module": {
    en: (p) =>
      `Row rule on ${p.table} at line ${p.line} is outside the .sql module of a kind object`,
    uk: (p) =>
      `Правило рядка на ${p.table} у рядку ${p.line} поза модулем .sql об'єкта виду`,
    hint: {
      en: "A row rule belongs to the .sql module of the kind object that owns the table; an adopted table describes its checks in its metadata (checks).",
      uk: "Правило рядка належить модулю .sql об'єкта виду, якому належить таблиця; прийнята таблиця описує свої перевірки в метаданих (checks).",
    },
  },
  "sql.row-rule-name-taken": {
    en: (p) =>
      `Row rule ${p.name} at line ${p.line} reuses the name of another constraint of ${p.table}`,
    uk: (p) =>
      `Правило рядка ${p.name} у рядку ${p.line} повторює ім'я іншого обмеження ${p.table}`,
    hint: {
      en: "Postgres keeps the constraint names of a table in one namespace, including the checks the kind derives: give the row rule its own name.",
      uk: "Postgres тримає імена обмежень таблиці в одному просторі, разом із перевірками, які виводить вид: дайте правилу рядка власне ім'я.",
    },
  },
  "sql.bare-current-user": {
    en: (p) =>
      `${p.clause} of ${p.policy} at line ${p.line} calls simetra.current_user_id() outside the uncorrelated subquery (select simetra.current_user_id())`,
    uk: (p) =>
      `${p.clause} у ${p.policy} у рядку ${p.line} кличе simetra.current_user_id() поза некорельованим підзапитом (select simetra.current_user_id())`,
    hint: {
      en: "Write the call exactly as (select simetra.current_user_id()): a bare call runs once per row, while the uncorrelated subquery is evaluated once per statement as an init plan.",
      uk: "Пишіть виклик рівно як (select simetra.current_user_id()): голий виклик виконується для кожного рядка, а некорельований підзапит обчислюється один раз на оператор як init plan.",
    },
  },
  "sql.debt-grows": {
    en: (p) =>
      `${p.identity} at line ${p.line} is verbatim SQL debt that sql-debt.json does not list`,
    uk: (p) =>
      `${p.identity} у рядку ${p.line} — борг дослівного SQL, якого немає в sql-debt.json`,
    hint: {
      en: "Debt only shrinks: introspect alone writes sql-debt.json, fix only removes entries. Express the statement through metadata (a kind property, an EventSubscription) or as a function in the closed shell (LANGUAGE sql or plpgsql, explicit volatility, SECURITY DEFINER only with SET search_path = ''); moving it from a kind module to sql/ does not make it acceptable. A grant to an external role is a declaration, not debt, only when it names the role and schema-qualified application objects: ON TABLE schema.table (a CustomTable or a view), EXECUTE ON FUNCTION schema.name(types), USAGE or SELECT ON SEQUENCE of a CustomTable column, USAGE ON SCHEMA; not ALL … IN SCHEMA, WITH GRANT OPTION or PUBLIC. A role with a name of the platform, the provider or Supabase (anon, authenticated, service_role, simetra_user, …; any pg_*) is never external: give the login another name.",
      uk: "Борг лише зменшується: sql-debt.json пише тільки introspect, fix лише прибирає записи. Виразіть оператор метаданими (властивість виду, EventSubscription) або функцією в закритій оболонці (LANGUAGE sql чи plpgsql, явна волатильність, SECURITY DEFINER лише з SET search_path = ''); перенесення з модуля виду в sql/ не робить його прийнятним. Грант зовнішній ролі — оголошення, а не борг, лише коли він поіменно називає роль і об'єкти застосунку зі схемою: ON TABLE схема.таблиця (CustomTable чи подання), EXECUTE ON FUNCTION схема.ім'я(типи), USAGE чи SELECT ON SEQUENCE колонки CustomTable, USAGE ON SCHEMA; не ALL … IN SCHEMA, не WITH GRANT OPTION і не PUBLIC. Роль з іменем платформи, провайдера чи Supabase (anon, authenticated, service_role, simetra_user, …; будь-яке pg_*) зовнішньою не буває: дайте логіну інше ім'я.",
    },
  },
  "sql.debt-session-write": {
    en: (p) =>
      `Debt SQL unit ${p.name} changes a protected session setting: remove ${debtRemoval(p, "en")}`,
    uk: (p) =>
      `Одиниця боргового SQL ${p.name} змінює захищене налаштування сесії: приберіть ${debtRemoval(p, "uk")}`,
    hint: {
      en: "Debt SQL (of an adopted table or of a shared sql/ file, listed in sql-debt.json) may change the role or the request claims (request.jwt.*) while it stays debt, but in the middle of a command such a change would swap the user the rights policies see: code that runs inside a command (kind module functions, subscription handlers, scope set functions) calls only query functions, which have no such write (sql.head-not-allowed). A function in the closed shell is not debt, and there the same write is an error. Remove the named statement when you convert the unit. A call of a function that executes SQL text counts as such a change.",
      uk: "Борговий SQL (прийнятої таблиці чи спільного файлу sql/, перелічений у sql-debt.json) може змінювати роль чи claims запиту (request.jwt.*), поки лишається боргом, але посеред команди така зміна підмінила б користувача, якого бачать політики прав: код, що виконується посеред команди (функції модулів видів, обробники підписок, функції множини скоупу), кличе лише функції-запити, а в них такого запису немає (sql.head-not-allowed). Функція в закритій оболонці боргом не є, і там той самий запис — помилка. Приберіть названий оператор під час конверсії одиниці. Виклик функції, що виконує текст SQL, теж вважається такою зміною.",
    },
  },
  "sql.debt-extension-schema": {
    en: (p) =>
      `Extension ${p.extension} is created ${p.schema === undefined ? "without SCHEMA" : `in schema ${p.schema}`}, outside the schemas of the database provider`,
    uk: (p) =>
      `Розширення ${p.extension} створено ${p.schema === undefined ? "без SCHEMA" : `у схемі ${p.schema}`} — поза схемами провайдера бази`,
    hint: {
      en: "Postgres picks an overload by the argument types, so a function of an extension in a schema of the application can be reached by a call that looks like a call of a model function with the same name; the compiler does not resolve signatures. An extension without SCHEMA lands in a schema of the session's search_path. Move the extension into a schema of the database provider: ALTER EXTENSION <name> SET SCHEMA extensions in the database, and write SCHEMA extensions in CREATE EXTENSION.",
      uk: "Postgres обирає перевантаження за типами аргументів, тож функції розширення в схемі застосунку може дістатися виклик, схожий на виклик функції моделі з тим самим ім'ям; сигнатур компілятор не розв'язує. Розширення без SCHEMA стає в схему з search_path сесії. Перенесіть розширення в схему провайдера бази: ALTER EXTENSION <ім'я> SET SCHEMA extensions у базі й SCHEMA extensions у CREATE EXTENSION.",
    },
  },
  "sql.definer-reads-rls": {
    en: (p) =>
      `${definerReads(p.form).subject.en(p)}, ${definerReadsWhat(p, "en")}`,
    uk: (p) =>
      `${definerReads(p.form).subject.uk(p)}, ${definerReadsWhat(p, "uk")}`,
    hint: {
      en: (p) => definerReads(p.form).hint.en,
      uk: (p) => definerReads(p.form).hint.uk,
    },
  },
  "sql.definer-caller-unchecked": {
    en: (p) =>
      `Function ${p.function} at line ${p.line} is SECURITY DEFINER and ${p.roles} can execute it, but nothing names the check of its caller`,
    uk: (p) =>
      `Функція ${p.function} у рядку ${p.line} — SECURITY DEFINER, і ${p.roles} може її виконати, але перевірки викликача ніщо не називає`,
    hint: {
      en: "A SECURITY DEFINER function runs as its owner, who bypasses row level security, so a role of the API that can execute it acts past the rights. Such a function is refused in any .sql file, SQL debt included, until it takes a platform form or names the check of its caller: link it to a scope kind as its set function (or to an access dimension as its values function), or declare its signature in the .functions.json next to its .sql, with the caller user and a check. A check names an object with a rights contract, and a CustomTable has none: make a function over adopted tables SECURITY INVOKER where the grants and policies of the caller are enough, or promote the table first. Otherwise make it SECURITY INVOKER, revoke EXECUTE from PUBLIC, from each API role, from the command role and from any other platform, provider or predefined role the grant names (a named grant to an external role alone is allowed, with a warning), or write the operation as a command or a TypeScript hook.",
      uk: "Функція SECURITY DEFINER виконується від свого власника, який обходить захист рядків, тож роль API, що може її виконати, діє повз права. Така функція відхиляється в будь-якому файлі .sql, борг включно, доки не набуде форми платформи чи не назве перевірку викликача: зв'яжіть її з видом скоупу як функцію множини (чи з виміром доступу як функцію значень) або задекларуйте її сигнатуру в .functions.json поруч із .sql, з викликачем user і check. Перевірка називає об'єкт із контрактом прав, а CustomTable його не має: функцію над прийнятими таблицями зробіть SECURITY INVOKER, де вистачає грантів і політик викликача, або спершу промотуйте таблицю. Інакше зробіть її SECURITY INVOKER, відкличте EXECUTE від PUBLIC, від кожної ролі API, від ролі команд і від кожної іншої ролі платформи, провайдера чи передвизначеної ролі, яку називає грант (поіменний грант лише зовнішній ролі дозволено, з попередженням) або запишіть операцію командою чи TypeScript-хуком.",
    },
  },
  "sql.policy-helper-correlated": {
    en: (p) =>
      `Function ${p.function} cannot serve the policy that calls it: ${POLICY_FUNCTION_REASON[p.reason as PolicyFunctionReason]?.en ?? p.reason}. A function that a verbatim policy calls must be a policy function; this one is at line ${p.line}${p.detail === undefined ? "" : ` (${p.reason === "openSchema" ? "opened by" : "also"}: ${p.detail})`}`,
    uk: (p) =>
      `Функція ${p.function} не годиться політиці, що її кличе: ${POLICY_FUNCTION_REASON[p.reason as PolicyFunctionReason]?.uk ?? p.reason}. Функція, яку кличе дослівна політика, мусить бути функцією політики; ця — у рядку ${p.line}${p.detail === undefined ? "" : ` (${p.reason === "openSchema" ? "відкриває" : "ще"}: ${p.detail})`}`,
    hint: {
      en: (p) => policyFunctionHint(p, "en"),
      uk: (p) => policyFunctionHint(p, "uk"),
    },
  },
  "sql.closed-function-call": {
    en: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` at line ${p.line}`} calls ${p.function}; only verbatim policies and functions of the same schema may call a policy function or any other function of a closed schema that holds a policy function`,
    uk: (p) =>
      `${p.unit}${p.line === undefined ? "" : ` у рядку ${p.line}`} викликає ${p.function}; функцію політики чи іншу функцію закритої схеми, в якій є функція політики, можуть кликати лише дослівні політики й функції тієї самої схеми`,
    hint: {
      en: (p) =>
        `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.en(p.name) ?? ""}This caller would run the function for a role that must not name it. If a policy calls the function itself, move the logic this caller needs to another function that no policy calls, in a schema without policy functions, and call that one; moving the policy function does not help. If the function itself calls a policy function, first move the shared logic out in the same way. Otherwise move the function to a schema without policy functions, or move the policy functions to a schema of their own. Declare a moved SECURITY DEFINER function in the .functions.json next to its .sql, with callers: [] when only a trigger or the owner runs it; a procedure or an aggregate cannot be declared.`,
      uk: (p) =>
        `${BARE_NAME[p.bare as keyof typeof BARE_NAME]?.uk(p.name) ?? ""}Цей викликач виконав би функцію для ролі, яка називати її не мусить. Якщо саму функцію кличе політика, винесіть логіку, потрібну цьому викликачеві, в іншу функцію, якої не кличе жодна політика, у схемі без функцій політик, і кличте її; перенесення функції політики не допоможе. Якщо функція сама кличе функцію політики, спершу так само винесіть спільну логіку. Інакше перенесіть функцію в схему без функцій політик або функції політик — у власну схему. Перенесену функцію SECURITY DEFINER задекларуйте в .functions.json поруч із її .sql, з callers: [], коли її виконує лише тригер чи власник; процедуру й агрегат задекларувати не можна.`,
    },
  },
  "sql.declaration-target-missing": {
    en: (p) =>
      `Declaration of ${p.function} names a function that ${p.sqlFile} does not create`,
    uk: (p) =>
      `Декларація ${p.function} називає функцію, якої ${p.sqlFile} не створює`,
    hint: {
      en: "A .functions.json file declares only functions of its sibling .sql file. Fix the schema or the name of the entry, move the entry beside the file that creates the function, or remove it.",
      uk: "Файл .functions.json декларує лише функції сусіднього файлу .sql. Виправте схему чи ім'я запису, перенесіть запис до файлу, що створює функцію, або видаліть його.",
    },
  },
  "sql.declaration-overload": {
    en: (p) =>
      `Declaration of ${p.function} is ambiguous: ${p.count} routines share this name`,
    uk: (p) =>
      `Декларація ${p.function} неоднозначна: це ім'я мають ${p.count} підпрограми`,
    hint: {
      en: "A declaration tells a function by its schema and name only. Give the declared function its own name in the schema.",
      uk: "Декларація розрізняє функцію лише схемою й ім'ям. Дайте задекларованій функції власне ім'я в схемі.",
    },
  },
  "sql.declaration-duplicate": {
    en: (p) => `${p.function} is already declared at ${p.first}`,
    uk: (p) => `${p.function} уже задекларовано в ${p.first}`,
    hint: {
      en: "A function has one declaration. Keep one entry and remove the other; an entry without schema takes the defaultSchema of the project.",
      uk: "Функція має одну декларацію. Залиште один запис і видаліть інший; запис без схеми бере defaultSchema проєкту.",
    },
  },
  "sql.function-argument-type-reference": {
    en: (p) =>
      `EXECUTE of ${p.function} cannot be generated: the argument type ${p.argument} is a column type reference`,
    uk: (p) =>
      `EXECUTE для ${p.function} не згенерувати: тип аргументу ${p.argument} — посилання на тип колонки`,
    hint: {
      en: "The function keeps the column type from the time of CREATE, while a grant resolves %type anew, so after a change of the column type the grant would hit another overload, and without the grant the function would keep EXECUTE from PUBLIC. Write the argument type explicitly.",
      uk: "Функція зберігає тип колонки на момент CREATE, а грант резолвить %type заново, тож після зміни типу колонки грант влучив би в інше перевантаження, а без гранту функція лишилася б з EXECUTE від PUBLIC. Запишіть тип аргументу явно.",
    },
  },
  "sql.declaration-platform-form": {
    en: (p) =>
      `${p.function} is a platform form (${p.form}): its EXECUTE comes from the metadata, not from a declaration`,
    uk: (p) =>
      `${p.function} — форма платформи (${p.form}): її EXECUTE задають метадані, а не декларація`,
    hint: {
      en: "Only the owner has EXECUTE on the set function of a scope kind and on the values function of an access dimension: the platform alone calls them. Subscription handlers and policy functions get their grants from the platform. Remove the declaration of this function.",
      uk: "EXECUTE на функцію множини виду скоупу й на функцію значень виміру доступу має лише власник: їх кличе тільки платформа. Обробники підписок і функції політик отримують гранти від платформи. Видаліть декларацію цієї функції.",
    },
  },
  "sql.declaration-platform-form-widens": {
    en: (p) =>
      p.declined === undefined
        ? `${p.function} became a platform form (${p.form}): its declaration is removed, and the form also grants EXECUTE to ${p.roles}`
        : `${p.function} became a platform form (${p.form}), but its declaration is not removed: the form would also grant EXECUTE to ${p.roles}; if these roles may call it, remove its record from the .functions.json by hand, otherwise stop calling it from those policies`,
    uk: (p) =>
      p.declined === undefined
        ? `${p.function} стала формою платформи (${p.form}): її декларацію видалено, і форма відкриває EXECUTE ще й ${p.roles}`
        : `${p.function} стала формою платформи (${p.form}), але її декларацію не видалено: форма відкрила б EXECUTE ще й ${p.roles}; якщо цим ролям можна її кликати, приберіть її запис із .functions.json вручну, інакше не кличте її з цих політик`,
    hint: {
      en: "The platform derives EXECUTE of a policy function from TO of the policies that call it, and these roles are wider than the callers the declaration named. Check that these roles may call the function, or keep it out of those policies.",
      uk: "EXECUTE функції політики платформа виводить з TO політик, що її кличуть, і ці ролі ширші за викликачів, яких називала декларація. Перевірте, що цим ролям можна кликати функцію, або не кличте її з цих політик.",
    },
  },
  "sql.declaration-execute-widened": {
    en: (p) =>
      `The declaration of ${p.function} now grants EXECUTE to ${p.roles}, which the previous declaration did not`,
    uk: (p) =>
      `Декларація ${p.function} тепер відкриває EXECUTE ще й ${p.roles}, чого попередня декларація не робила`,
    hint: {
      en: "Check that these roles may call the function. A function that acts as its owner (SECURITY DEFINER) must also apply a rights check for them.",
      uk: "Перевірте, що цим ролям можна кликати функцію. Функція, що діє від власника (SECURITY DEFINER), мусить ще й застосовувати перевірку прав для них.",
    },
  },
  "sql.declaration-check-missing": {
    en: (p) =>
      `${p.function} is SECURITY DEFINER and acts for a user (callers user or command), but its declaration names no check`,
    uk: (p) =>
      `${p.function} — SECURITY DEFINER і діє від імені користувача (викликачі user чи command), але декларація не називає перевірки`,
    hint: {
      en: "A SECURITY DEFINER function runs as its owner, who bypasses row level security, and the command role acts for the user, so a command hook with an id from the client would read past the rights. Name the check in the declaration (check: action, object, row or scope), make the function SECURITY INVOKER, or declare it without callers.",
      uk: "Функція SECURITY DEFINER виконується від свого власника, який обходить захист рядків, а роль команд діє від імені користувача, тож хук команди з id від клієнта читав би повз права. Назвіть перевірку в декларації (check: action, object, row чи scope), зробіть функцію SECURITY INVOKER або оголосіть її без викликачів.",
    },
  },
  "sql.declaration-check-form": {
    en: (p) =>
      `The check of ${p.function} does not fit its object or signature (${p.reason})`,
    uk: (p) =>
      `Перевірка ${p.function} не відповідає об'єкту чи підпису (${p.reason})`,
    hint: {
      en: "Name an object with rights, one of its actions and at most one target: row or scope, the name of a uuid IN parameter of the function. The target is required when the action reads the row carrier (scope, ownership, dimension, container) and forbidden otherwise; row only for an object whose key is one uuid column (a register has no such key: use scope); create takes scope or no target, and not on the root of a scope kind. The check is for SECURITY DEFINER functions only.",
      uk: "Назвіть об'єкт з правами, одну з його дій і щонайбільше одну ціль: row чи scope — ім'я IN-параметра функції типу uuid. Ціль обов'язкова, коли дія читає носія рядка (скоуп, власність, вимір, контейнер), і заборонена в іншому разі; row — лише для об'єкта з ключем з однієї колонки uuid (регістр такого ключа не має: scope); create приймає scope чи жодної цілі і не на корені виду скоупу. Перевірка — лише для функцій SECURITY DEFINER.",
    },
  },
  "sql.declaration-check-not-applied": {
    en: (p) =>
      `${p.function} is SECURITY DEFINER, and its body does not prove the named check (${p.reason})`,
    uk: (p) =>
      `${p.function} — SECURITY DEFINER, і тіло не доводить названої перевірки (${p.reason})`,
    hint: {
      en: "The named check counts only once the body applies it through the call guard: the first statement of the outer block (no DECLARE or EXCEPTION section) is PERFORM simetra.rights_require('<action>', '<kind label>', <row parameter or NULL>) — rights_require_scope for a scope target — with exactly the declared action, kind label and target parameter. Otherwise remove the check from the declaration or make the function SECURITY INVOKER.",
      uk: "Названа перевірка діє, лише коли тіло застосовує її запобіжником виклику: перший оператор зовнішнього блоку (без секцій DECLARE і EXCEPTION) — PERFORM simetra.rights_require('<дія>', '<мітка виду>', <параметр рядка або NULL>), для цілі scope — rights_require_scope, з точно оголошеними дією, міткою виду й параметром цілі. Інакше приберіть check з декларації або зробіть функцію SECURITY INVOKER.",
    },
  },
  "sql.declaration-anonymous-definer": {
    en: (p) =>
      `${p.function} is SECURITY DEFINER and declares the anonymous caller`,
    uk: (p) =>
      `${p.function} — SECURITY DEFINER і декларує анонімного викликача`,
    hint: {
      en: "A role without a session has no user to check, so a SECURITY DEFINER function would read past the rights for anyone. Remove anonymous from the callers or make the function SECURITY INVOKER.",
      uk: "Роль без сесії не має користувача для перевірки, тож функція SECURITY DEFINER читала б повз права для будь-кого. Приберіть anonymous із викликачів або зробіть функцію SECURITY INVOKER.",
    },
  },
  "sql.default-privileges-execute": {
    en: (p) =>
      `ALTER DEFAULT PRIVILEGES at line ${p.line} grants privileges on functions created later`,
    uk: (p) =>
      `ALTER DEFAULT PRIVILEGES у рядку ${p.line} дає права на функції, створені пізніше`,
    hint: {
      en: "Default privileges would give EXECUTE to future functions past the grants the platform derives, and only the platform derives EXECUTE. Remove the statement and declare the callers of each function in its .functions.json; a REVOKE of default privileges stays allowed.",
      uk: "Типові привілеї дали б EXECUTE майбутнім функціям повз гранти, які виводить платформа, а EXECUTE виводить лише платформа. Приберіть оператор і задекларуйте викликачів кожної функції в її .functions.json; REVOKE типових привілеїв лишається дозволеним.",
    },
  },
  "sql.debt-stale": {
    en: (p) =>
      `sql-debt.json lists ${p.identity}, which is no longer verbatim SQL debt`,
    uk: (p) =>
      `sql-debt.json перелічує ${p.identity}, що вже не є боргом дослівного SQL`,
    hint: {
      en: "The unit is gone or now has a closed form. Run simetra fix: it removes exactly such entries. Debt only shrinks: a removed entry comes back only through introspect.",
      uk: "Одиниці вже немає або вона тепер у закритій формі. Виконайте simetra fix: він прибирає саме такі записи. Борг лише зменшується: прибраний запис повертає тільки introspect.",
    },
  },
  "rewrite.ambiguous-name": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a name cannot be resolved for the rename: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: ім'я не резолвиться для перейменування: ${p.detail}`,
    hint: {
      en: 'Qualify the column with its table alias (c.name), give the promoted table an alias, rename the PL/pgSQL variable or schema-qualify the table, then promote again. "capture" means the name would lead to another source after the promotion; "search-path" means a schema outside the model precedes the table in search_path.',
      uk: "Кваліфікуйте колонку псевдонімом таблиці (c.name), дайте промотованій таблиці псевдонім, перейменуйте змінну PL/pgSQL або кваліфікуйте таблицю схемою і повторіть промоцію. «capture» — після промоції ім'я вело б в інше джерело; «search-path» — у search_path перед таблицею стоїть схема поза моделлю.",
    },
  },
  "rewrite.unqualified-table": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: an unqualified table name depends on the caller's search_path: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: некваліфіковане ім'я таблиці залежить від search_path викликача: ${p.detail}`,
    hint: {
      en: "Qualify the table with its schema or give the function SET search_path.",
      uk: "Кваліфікуйте таблицю схемою або задайте функції SET search_path.",
    },
  },
  "rewrite.unsupported": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: this reference cannot be rewritten in place: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: це посилання не переписується на місці: ${p.detail}`,
    hint: {
      en: "Rewrite the construct by hand so that each renamed name is written out (an ON clause instead of USING, an explicit column list, an alias for an output column), then promote again.",
      uk: "Перепишіть конструкцію вручну, щоб кожне перейменоване ім'я було написане явно (ON замість USING, явний список колонок, псевдонім колонки виводу), і повторіть промоцію.",
    },
  },
  "rewrite.trigger-binding": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a NEW/OLD field cannot be rewritten: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: поле NEW/OLD не переписується: ${p.detail}`,
    hint: {
      en: "One function body serves every table it is bound to: split the function per table or promote the tables together so they rename the column the same way.",
      uk: "Одне тіло функції обслуговує всі таблиці, до яких її прив'язано: розділіть функцію за таблицями або промотуйте таблиці разом, щоб вони однаково перейменовували колонку.",
    },
  },
  "rewrite.label-literal": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a string literal equals a consumer label that the promotion replaces: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: рядковий літерал дорівнює мітці споживача, яку промоція замінює: ${p.detail}`,
    hint: {
      en: "After the promotion the data carries the kind label: compare with the kind label instead of the old value.",
      uk: "Після промоції дані несуть мітку виду: порівнюйте з міткою виду замість старого значення.",
    },
  },
  "rewrite.dynamic-sql": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: dynamic SQL cannot be rewritten statically: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: динамічний SQL не переписується статично: ${p.detail}`,
    hint: {
      en: "Replace EXECUTE with static SQL, or rewrite the function by hand before the promotion.",
      uk: "Замініть EXECUTE статичним SQL або перепишіть функцію вручну до промоції.",
    },
  },
  "rewrite.unresolved-type": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: a %TYPE reference does not resolve: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: посилання %TYPE не резолвиться: ${p.detail}`,
    hint: {
      en: "Write the type as schema.table.column%TYPE of a table of the model, or use the column's type directly.",
      uk: "Запишіть тип як схема.таблиця.колонка%TYPE таблиці моделі або вкажіть тип колонки прямо.",
    },
  },
  "rewrite.body-quoting": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: the body is not in dollar quotes, so positions in it cannot be mapped: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: тіло не в доларових лапках, тож позиції в ньому не відображаються: ${p.detail}`,
    hint: {
      en: "Put the function body in dollar quotes ($fn$ … $fn$).",
      uk: "Візьміть тіло функції в доларові лапки ($fn$ … $fn$).",
    },
  },
  "rewrite.verification-failed": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: the rewritten body does not match the expected statements: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: переписане тіло не збігається з очікуваними операторами: ${p.detail}`,
    hint: {
      en: "The rewriter refused instead of guessing; put the statements on separate lines or rewrite the function by hand.",
      uk: "Переписувач відмовився, а не вгадував; розмістіть оператори на окремих рядках або перепишіть функцію вручну.",
    },
  },
  "rewrite.contract-change": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: the promotion changes the shape of a result: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: промоція змінює форму результату: ${p.detail}`,
    hint: {
      en: "A star, a whole row or a table row type follows the new columns of the kind; list the columns explicitly where callers depend on the old shape. An INSERT without a column list breaks because the promotion adds and removes columns: list the columns.",
      uk: "Зірочка, цілий рядок чи тип рядка таблиці йдуть за новими колонками виду; перелічіть колонки явно там, де викликачі залежать від старої форми. INSERT без списку колонок ламається, бо промоція додає й знімає колонки: перелічіть колонки.",
    },
  },
  "rewrite.dynamic-sql-unscoped": {
    en: (p) =>
      `Function ${p.function} at line ${p.line}, column ${p.column}: dynamic SQL may reach the promoted table, and static analysis cannot see it: ${p.detail}`,
    uk: (p) =>
      `Функція ${p.function}, рядок ${p.line}, колонка ${p.column}: динамічний SQL може звертатися до промотованої таблиці, а статичний аналіз цього не бачить: ${p.detail}`,
  },
  "sql.dependency-cycle": {
    en: (p) =>
      p.line === undefined
        ? `${p.identity} is part of a dependency cycle: ${p.cycle}`
        : `${p.identity} at line ${p.line} is part of a dependency cycle: ${p.cycle}`,
    uk: (p) =>
      p.line === undefined
        ? `${p.identity} входить до циклу залежностей: ${p.cycle}`
        : `${p.identity} у рядку ${p.line} входить до циклу залежностей: ${p.cycle}`,
    hint: {
      en: "Each object in the cycle needs the next one to exist first, so no creation order exists. Unqualified names match objects of every schema, because the search_path is not known when compiling: qualify names with their schema so that a reference reaches only the object it means. A real cycle has to be broken by changing one of the objects.",
      uk: "Кожен об'єкт циклу потребує, щоб наступний уже існував, тож порядку створення немає. Некваліфіковані імена збігаються з об'єктами всіх схем, бо під час компіляції search_path невідомий: кваліфікуйте імена схемою, щоб посилання досягало лише потрібного об'єкта. Справжній цикл розриває зміна одного з об'єктів.",
    },
  },

  "file.orphan": {
    en: (p) => `No ${p.expected} next to this file`,
    uk: (p) => `Поруч із цим файлом немає ${p.expected}`,
  },
  "file.invalid-json": {
    en: (p) => `Invalid JSON: ${p.detail}`,
    uk: (p) => `Некоректний JSON: ${p.detail}`,
  },
  "file.schema": {
    en: (p) => String(p.detail),
    // Український текст Zod рахує stage 1 (`detailUk`); власні повідомлення
    // схем T0 англійські.
    uk: (p) => String(p.detailUk ?? p.detail),
  },
  "file.unknown-key": {
    en: (p) =>
      p.kind === undefined
        ? `Unknown key "${p.key}"`
        : `Unknown key "${p.key}" in ${/^[AEIOU]/.test(String(p.kind)) ? "an" : "a"} ${p.kind} file`,
    uk: (p) =>
      p.kind === undefined
        ? `Невідомий ключ "${p.key}"`
        : `Невідомий ключ "${p.key}" у файлі виду ${p.kind}`,
    hint: {
      en: "Metadata files are strict at every depth: only keys the JSON Schema of the kind declares are allowed, and a key valid on one object is unknown on another. Fix the spelling against the schema, move the key to the object that declares it, or remove it.",
      uk: "Файли метаданих строгі на будь-якій глибині: дозволені лише ключі, які оголошує JSON Schema виду, а ключ, чинний в одному об'єкті, в іншому невідомий. Виправте написання за схемою, перенесіть ключ в об'єкт, що його оголошує, або приберіть його.",
    },
  },
  "file.kind-mismatch": {
    en: (p) =>
      `Folder ${p.dir}/ holds ${p.expected} objects, but kind is ${p.actual}`,
    uk: (p) =>
      `Тека ${p.dir}/ містить об'єкти виду ${p.expected}, але kind — ${p.actual}`,
  },
  "file.name-mismatch": {
    en: (p) => `Folder and file name must equal the logical name "${p.name}"`,
    uk: (p) =>
      `Тека й ім'я файлу мають збігатися з логічним іменем "${p.name}"`,
  },

  // --- Стадія 2: ідентичність, імена, посилання ---
  "identity.id-missing": {
    en: () => "id is missing",
    uk: () => "Немає id",
    hint: FIX_IDS,
  },
  "identity.id-duplicate": {
    en: (p) => `id ${p.id} is already used in ${p.firstFile}`,
    uk: (p) => `id ${p.id} уже використано в ${p.firstFile}`,
    hint: {
      en: "Ids are never reused; assign a new id to one of the elements.",
      uk: "Id не використовують повторно; призначте новий id одному з елементів.",
    },
  },
  "identity.physical-name-missing": {
    en: () => "physicalName is missing",
    uk: () => "Немає physicalName",
    hint: FIX_PHYSICAL_NAMES,
  },
  "identity.kind-label-missing": {
    en: () => "kindLabel is missing",
    uk: () => "Немає kindLabel",
    hint: FIX_PHYSICAL_NAMES,
  },
  "identity.kind-label-retained": {
    en: () =>
      "Without a single-column uuid key this object can no longer be a target of polymorphic references; kindLabel is kept because it is assigned once",
    uk: () =>
      "Без одноколонкового uuid-ключа цей об'єкт більше не може бути ціллю поліморфних посилань; kindLabel лишається, бо призначається раз",
  },
  "identity.kind-label-duplicate": {
    en: (p) => `kindLabel "${p.label}" is already used in ${p.firstFile}`,
    uk: (p) => `kindLabel "${p.label}" уже використано в ${p.firstFile}`,
    hint: {
      en: "Kind labels are unique across the project and assigned once; give one of the objects a new label.",
      uk: "Мітки виду унікальні в проєкті й призначаються раз; дайте одному з об'єктів нову мітку.",
    },
  },
  "identity.assigned-once-changed": {
    // `objectFile` є лише тоді, коли схема об'єкта успадкована з обох боків:
    // діагностика стоїть на проєкті, і текст мусить назвати об'єкт.
    en: (p) =>
      p.objectFile === undefined
        ? `${p.field} is assigned once and cannot change: "${p.before}" became "${p.after}"`
        : `Schema of ${p.objectFile} changed from "${p.before}" to "${p.after}": it inherits defaultSchema, and the schema is assigned once`,
    uk: (p) =>
      p.objectFile === undefined
        ? `${p.field} призначається раз і не змінюється: було "${p.before}", стало "${p.after}"`
        : `Схема ${p.objectFile} змінилася з "${p.before}" на "${p.after}": вона успадковує defaultSchema, а схема призначається раз`,
    hint: {
      en: (p) =>
        p.objectFile === undefined
          ? "Restore the previous value. A rename keeps physical names; a different table or column is a new element with a new id."
          : `Restore defaultSchema, or give ${p.objectFile} an explicit schema "${p.before}".`,
      uk: (p) =>
        p.objectFile === undefined
          ? "Поверніть попереднє значення. Перейменування зберігає фізичні імена; інша таблиця чи колонка — новий елемент з новим id."
          : `Поверніть defaultSchema або задайте ${p.objectFile} явну схему "${p.before}".`,
    },
  },
  "identity.name-duplicate": {
    en: (p) => `Name "${p.name}" is already declared in ${p.scope}`,
    uk: (p) => `Ім'я "${p.name}" уже оголошене в ${p.scope}`,
  },
  "identity.name-case": {
    en: (p) =>
      `Name "${p.name}" does not follow the project naming style ${p.style}`,
    uk: (p) => `Ім'я "${p.name}" не відповідає стилю імен проєкту ${p.style}`,
  },
  "identity.name-reserved": {
    en: (p) =>
      p.sectionsKey !== undefined
        ? `Name "${p.name}" is taken: rows of the kind ${p.kind} hold their tabular sections under this key`
        : `Name "${p.name}" is taken by a standard element of the kind ${p.kind}`,
    uk: (p) =>
      p.sectionsKey !== undefined
        ? `Ім'я "${p.name}" зайняте: рядки виду ${p.kind} тримають під цим ключем табличні частини`
        : `Ім'я "${p.name}" зайняте стандартним елементом виду ${p.kind}`,
    hint: {
      en: "A name of the platform cannot name an element of the object: rename the element.",
      uk: "Ім'я платформи не може бути іменем елемента об'єкта: перейменуйте елемент.",
    },
  },
  "reference.unresolved": {
    en: (p) => `${p.kind} "${p.name}" does not exist`,
    uk: (p) => `${p.kind} "${p.name}" не існує`,
    hint: {
      en: "References name the declared element by its logical name (a standard attribute in the project naming style): fix the spelling or declare the element.",
      uk: "Посилання називає оголошений елемент за логічним іменем (стандартний реквізит — у стилі імен проєкту): виправте написання або оголосіть елемент.",
    },
  },
  "interface.command-action-unknown": {
    en: (p) =>
      `The action "${p.name}" of an interface command is not a custom action of ${p.kind} "${p.object}"`,
    uk: (p) =>
      `Дія "${p.name}" команди інтерфейсу не є кастомною дією ${p.kind} "${p.object}"`,
    hint: {
      en: (p) =>
        p.replacement === undefined
          ? `action names only an entry of customActions of the object (declared: ${p.actions || "none"}). Fix the name or declare the action there.`
          : p.replacement === "none"
            ? `"${p.name}" is a standard action of the kind that has no command: remove this command or name a custom action (declared: ${p.actions || "none"}).`
            : `"${p.name}" is a standard action of the kind: replace "action": "${p.name}" with "standard": "${p.name}"${p.replacement === "two-way" ? `, add "mark": true (sets the mark) or "mark": false (clears it)` : ""} and remove the "id" key. If the object has no standard command for it, remove this command.`,
      uk: (p) =>
        p.replacement === undefined
          ? `action називає лише запис customActions об'єкта (оголошені: ${p.actions || "немає"}). Виправте ім'я чи оголосіть там дію.`
          : p.replacement === "none"
            ? `"${p.name}" — стандартна дія виду, що не має команди: приберіть цю команду або назвіть кастомну дію (оголошені: ${p.actions || "немає"}).`
            : `"${p.name}" — стандартна дія виду: замініть "action": "${p.name}" на "standard": "${p.name}"${p.replacement === "two-way" ? `, додайте "mark": true (ставить позначку) або "mark": false (знімає)` : ""} і приберіть ключ "id". Якщо в об'єкта немає такої стандартної команди, приберіть цю команду.`,
    },
  },
  "interface.command-requires-unknown": {
    en: (p) =>
      `requires names "${p.name}", which is not an action of ${p.kind} "${p.object}"`,
    uk: (p) =>
      `requires називає "${p.name}" — такої дії в ${p.kind} "${p.object}" немає`,
    hint: {
      en: (p) =>
        `requires names a standard action of the kind or a custom action of the same object (${p.actions}). Use one of them, declare "${p.name}" in customActions, or remove "requires".`,
      uk: (p) =>
        `requires називає стандартну дію виду чи кастомну дію того самого об'єкта (${p.actions}). Назвіть одну з них, оголосіть "${p.name}" у customActions або приберіть "requires".`,
    },
  },
  "interface.standard-command-unknown": {
    en: (p) => `${p.kind} "${p.object}" has no standard command ${p.command}`,
    uk: (p) =>
      `У ${p.kind} "${p.object}" немає стандартної команди ${p.command}`,
    hint: {
      en: (p) =>
        p.commands
          ? `A standard entry only moves or removes a command the platform derives. Remove this entry or name one of: ${p.commands}.`
          : "A standard entry only moves or removes a command the platform derives, and this object has none: remove this entry.",
      uk: (p) =>
        p.commands
          ? `Запис standard лише переносить чи прибирає команду, яку виводить платформа. Приберіть запис або назвіть одну з: ${p.commands}.`
          : "Запис standard лише переносить чи прибирає команду, яку виводить платформа, а в цього об'єкта таких немає: приберіть запис.",
    },
  },
  "interface.standard-command-duplicate": {
    en: (p) =>
      `The standard command ${p.command} of ${p.kind} "${p.object}" is declared twice`,
    uk: (p) =>
      `Стандартну команду ${p.command} ${p.kind} "${p.object}" оголошено двічі`,
    hint: {
      en: (p) =>
        `One entry per standard command: move the keys you need into ${p.first} and remove this entry.`,
      uk: (p) =>
        `Один запис на стандартну команду: перенесіть потрібні ключі в ${p.first} і приберіть цей запис.`,
    },
  },
  "interface.subsystem-cycle": {
    en: (p) => `Subsystems nest into each other in a cycle: ${p.cycle}`,
    uk: (p) => `Підсистеми вкладені одна в одну по колу: ${p.cycle}`,
    hint: {
      en: "Nesting of subsystems has no cycles, self-nesting included. Remove one item of type subsystem from the items of a subsystem of the cycle.",
      uk: "Вкладеність підсистем не має циклів, зокрема вкладення в саму себе. Приберіть з items однієї з підсистем циклу один пункт типу subsystem.",
    },
  },
  "interface.subsystem-command-unknown": {
    en: (p) =>
      p.reason === "removed"
        ? `The command "${p.command}" of ${p.kind} "${p.object}" is removed, so the subsystem item would show nothing`
        : `${p.kind} "${p.object}" has no command "${p.command}"`,
    uk: (p) =>
      p.reason === "removed"
        ? `Команду "${p.command}" ${p.kind} "${p.object}" прибрано, тож пункт підсистеми нічого не показав би`
        : `У ${p.kind} "${p.object}" немає команди "${p.command}"`,
    hint: {
      en: (p) =>
        `${p.reason === "removed" ? `Delete the standard entry with "removed" from presentation.commands of the object, or remove the item` : "Name a command of the object or remove the item"}. ${p.commands ? `Commands of the object: ${p.commands}.` : "The object has no commands: remove the item."}`,
      uk: (p) =>
        `${p.reason === "removed" ? `Приберіть запис standard з "removed" у presentation.commands об'єкта або приберіть пункт` : "Назвіть команду об'єкта або приберіть пункт"}. ${p.commands ? `Команди об'єкта: ${p.commands}.` : "В об'єкта немає команд: приберіть пункт."}`,
    },
  },
  "interface.subsystem-register-unread": {
    en: (p) =>
      `${p.kind} "${p.name}" is not in the client catalog: no document of its recorderTypes is there, so the subsystem item would open nothing`,
    uk: (p) =>
      `${p.kind} "${p.name}" немає в каталозі клієнта: там немає жодного документа з його recorderTypes, тож пункт підсистеми нічого не відкрив би`,
    hint: {
      en: "A subsystem names only a register the client catalog carries. Add a document of the client catalog to recorderTypes (a project without roles has none there: declare a role), or remove the item.",
      uk: "Підсистема називає лише регістр, який є в каталозі клієнта. Додайте в recorderTypes документ із каталогу клієнта (у проєкті без ролей їх там немає: оголосіть роль) або приберіть пункт.",
    },
  },
  "interface.code-name-undeclared": {
    en: (p) => `"${p.name}" is not declared in project.interface.${p.list}`,
    uk: (p) => `"${p.name}" не оголошено в project.interface.${p.list}`,
    hint: {
      en: (p) =>
        `Code of the application is named only by declared names (declared: ${p.declared || "none"}). Add "${p.name}" to interface.${p.list} in project.meta.json or use a declared name.`,
      uk: (p) =>
        `Код застосунку називають лише оголошеними іменами (оголошені: ${p.declared || "немає"}). Додайте "${p.name}" в interface.${p.list} у project.meta.json або назвіть оголошене ім'я.`,
    },
  },
  "interface.condition-operator": {
    en: (p) =>
      `The condition of ${p.kind} "${p.object}" applies "${p.op}" to attribute "${p.attribute}" (${p.type}), which does not take it`,
    uk: (p) =>
      `Умова ${p.kind} "${p.object}" застосовує "${p.op}" до реквізиту "${p.attribute}" (${p.type}), а він такого оператора не приймає`,
    hint: {
      en: (p) =>
        `${p.reason === OPERATOR_REASONS.onlyIsNull ? `A ${p.type} value is only checked for presence: "isNull" takes no "value", wrap it in "not" for a filled one.` : p.reason === OPERATOR_REASONS.textOnly ? `"contains" and "startsWith" apply only to String and Text.` : `A ${p.type} value has no order.`} Use one of: ${p.operators}; or name another attribute.`,
      uk: (p) =>
        `${p.reason === OPERATOR_REASONS.onlyIsNull ? `Значення ${p.type} перевіряють лише на наявність: "isNull" не бере "value", для заповненого загорніть у "not".` : p.reason === OPERATOR_REASONS.textOnly ? `"contains" і "startsWith" діють лише на String і Text.` : `Значення ${p.type} порядку не має.`} Візьміть один з: ${p.operators}; або назвіть інший реквізит.`,
    },
  },
  "interface.condition-lazy": {
    en: (p) =>
      `The condition of ${p.kind} "${p.object}" reads the lazy attribute "${p.attribute}", which a list and a form do not load`,
    uk: (p) =>
      `Умова ${p.kind} "${p.object}" читає лінивий реквізит "${p.attribute}", якого список і форма не завантажують`,
    hint: {
      en: (p) =>
        `A condition reads only eagerly loaded attributes: set "load": "eager" on "${p.attribute}" (a Bytes or RichText value then takes only "isNull"), name another attribute, or remove the condition.`,
      uk: (p) =>
        `Умова читає лише реквізити, що завантажуються одразу: поставте "${p.attribute}" "load": "eager" (значення Bytes чи RichText тоді приймає лише "isNull"), назвіть інший реквізит або приберіть умову.`,
    },
  },
  "interface.condition-value": {
    en: (p) =>
      `The condition of ${p.kind} "${p.object}" compares attribute "${p.attribute}" (${p.type}) with a value that is not of its type`,
    uk: (p) =>
      `Умова ${p.kind} "${p.object}" порівнює реквізит "${p.attribute}" (${p.type}) зі значенням не його типу`,
    hint: {
      en: (p) =>
        p.form === "pair"
          ? `A polymorphic reference compares with no literal: use "op": "isNull" without "value" (wrap it in "not" for a filled one).`
          : p.form === "enum"
            ? `Write the logical name of a value of the enumeration (${p.values}).`
            : `Write a ${p.type} value within the limits of the attribute: Numeric and BigInt as a string, a UUID as a string, a Date as "YYYY-MM-DD", a DateTime as ISO 8601 with a zone.`,
      uk: (p) =>
        p.form === "pair"
          ? `Поліморфне посилання з літералом не порівнюється: візьміть "op": "isNull" без "value" (для заповненого загорніть у "not").`
          : p.form === "enum"
            ? `Напишіть логічне ім'я значення перерахування (${p.values}).`
            : `Напишіть значення ${p.type} в межах реквізиту: Numeric і BigInt — рядком, UUID — рядком, Date — "РРРР-ММ-ДД", DateTime — ISO 8601 з поясом.`,
    },
  },
  "interface.sort-field": {
    en: (p) =>
      p.reason === "too-many"
        ? `The sort of ${p.kind} "${p.object}" names more than ${p.max} attributes besides the key`
        : p.reason === "key-not-last"
          ? `The sort of ${p.kind} "${p.object}" names the key "${p.attribute}" before other attributes`
          : `The sort of ${p.kind} "${p.object}" names attribute "${p.attribute}" (${p.type}), which ${p.reason === "lazy" ? "is lazy" : "has no order"}`,
    uk: (p) =>
      p.reason === "too-many"
        ? `Сортування ${p.kind} "${p.object}" називає понад ${p.max} реквізити крім ключа`
        : p.reason === "key-not-last"
          ? `Сортування ${p.kind} "${p.object}" називає ключ "${p.attribute}" перед іншими реквізитами`
          : `Сортування ${p.kind} "${p.object}" називає реквізит "${p.attribute}" (${p.type}), ${p.reason === "lazy" ? "а він лінивий" : "а він порядку не має"}`,
    hint: {
      en: (p) =>
        p.reason === "too-many"
          ? `A read orders by at most ${p.max} attributes and the key: remove the extra entries from "sort".`
          : p.reason === "key-not-last"
            ? `The key ends an order: move "${p.attribute}" to the end of "sort" or remove it.`
            : `A list is sorted only by eagerly loaded attributes with an order: remove this entry from "sort" or name another attribute.`,
      uk: (p) =>
        p.reason === "too-many"
          ? `Читання сортує щонайбільше за ${p.max} реквізитами й ключем: приберіть зайві записи з "sort".`
          : p.reason === "key-not-last"
            ? `Ключ завершує порядок: перенесіть "${p.attribute}" у кінець "sort" або приберіть.`
            : `Список сортується лише за реквізитами з порядком, що завантажуються одразу: приберіть запис із "sort" або назвіть інший реквізит.`,
    },
  },
  "interface.group-field": {
    en: (p) =>
      `The list of ${p.kind} "${p.object}" cannot be grouped by "${p.attribute}" (${p.type})`,
    uk: (p) =>
      `Список ${p.kind} "${p.object}" не групується за "${p.attribute}" (${p.type})`,
    hint: {
      en: `A list is grouped only by an eagerly loaded attribute that a condition compares with "eq"; the key and the version do not group. Remove "groupBy" or name another attribute.`,
      uk: `Список групується лише за реквізитом, що завантажується одразу й порівнюється в умові через "eq"; ключ і версія не групуються. Приберіть "groupBy" або назвіть інший реквізит.`,
    },
  },
  "interface.query-key-attribute": {
    en: (p) =>
      `The read query of the component puts the key of the current record into "${p.attribute}" (${p.type}) of ${p.kind} "${p.object}", which holds no record key`,
    uk: (p) =>
      `Запит читання компонента підставляє ключ поточного запису в "${p.attribute}" (${p.type}) ${p.kind} "${p.object}", а він ключа запису не несе`,
    hint: {
      en: (p) =>
        `keyAttribute names a reference to one object: a single Ref attribute, a standard reference field (owner, parent) or, in a custom table, a uuid column. ${p.attributes ? `Name one of: ${p.attributes}.` : `${p.kind} "${p.object}" has none: remove the query or add such an attribute.`}`,
      uk: (p) =>
        `keyAttribute називає посилання на один об'єкт: одиночний реквізит Ref, стандартне поле-посилання (власник, батько) або в прийнятій таблиці — колонку uuid. ${p.attributes ? `Назвіть один з: ${p.attributes}.` : `У ${p.kind} "${p.object}" таких немає: приберіть запит або додайте такий реквізит.`}`,
    },
  },
  "form.element-duplicate": {
    en: (p) =>
      p.element === "table"
        ? `Tabular section "${p.attribute}" already has a table in this form (first at ${p.first}, repeated at ${p.at})`
        : p.element === "column"
          ? `Attribute "${p.attribute}" already has a column in this table (first at ${p.first}, repeated at ${p.at})`
          : `Attribute "${p.attribute}" already has a field in this form (first at ${p.first}, repeated at ${p.at})`,
    uk: (p) =>
      p.element === "table"
        ? `Табличну частину "${p.attribute}" уже показує table у цій формі (перша в ${p.first}, повтор у ${p.at})`
        : p.element === "column"
          ? `Реквізит "${p.attribute}" уже має колонку в цій таблиці (перша в ${p.first}, повтор у ${p.at})`
          : `Реквізит "${p.attribute}" уже має поле в цій формі (перше в ${p.first}, повтор у ${p.at})`,
    hint: {
      en: (p) =>
        `An element of the form layer addresses a ${p.element} by the id of the model element, so one ${p.element === "table" ? "tabular section" : "attribute"} has one ${p.element}: remove the repeated element.`,
      uk: (p) =>
        `Шар форми адресує ${p.element} за id елемента моделі, тож у ${p.element === "table" ? "однієї ТЧ" : "одного реквізиту"} один ${p.element}: приберіть повторний елемент.`,
    },
  },
  "form.standard-section-column": {
    en: (p) =>
      `Column "${p.name}" is placed under table "${p.section}", a standard tabular section`,
    uk: (p) =>
      `Колонку "${p.name}" розміщено під table "${p.section}" — стандартною табличною частиною`,
    hint: {
      en: (p) =>
        `Columns of a standard tabular section are not addressed: the table shows them in the standard order. Remove the column element from table "${p.section}".`,
      uk: (p) =>
        `Колонки стандартної табличної частини не адресуються: таблиця показує їх у стандартному порядку. Приберіть елемент column з table "${p.section}".`,
    },
  },
  "form.required-missing": {
    en: (p) =>
      p.autotime === "yes"
        ? `The form of ${p.kind} "${p.object}" has no field for the attribute "${p.attribute}": every form of a document carries its date, because the server fills only a date a command leaves out, and a person could not give or change the day`
        : `${p.section === undefined ? `The form of ${p.kind} "${p.object}" has no field for the required attribute "${p.attribute}"` : `The table of tabular section "${p.section}" in the form of ${p.kind} "${p.object}" has no column for the required attribute "${p.attribute}"`} (required ${p.requiredOn === "posting" ? "on posting" : "on create"}), so a person cannot ${p.requiredOn === "posting" ? "post" : "create"} a record`,
    uk: (p) =>
      p.autotime === "yes"
        ? `У формі ${p.kind} "${p.object}" немає поля реквізиту "${p.attribute}": кожна форма документа несе його дату, бо сервер заповнює лише дату, якої команда не дала, а людина не змогла б ні задати, ні змінити день`
        : `${p.section === undefined ? `У формі ${p.kind} "${p.object}" немає поля обов'язкового реквізиту "${p.attribute}"` : `У таблиці табличної частини "${p.section}" форми ${p.kind} "${p.object}" немає колонки обов'язкового реквізиту "${p.attribute}"`} (обов'язковий ${p.requiredOn === "posting" ? "при проведенні" : "при створенні"}), тож людина не ${p.requiredOn === "posting" ? "проведе" : "створить"} запис`,
    hint: {
      en: (p) =>
        `Add ${p.section === undefined ? `{ "type": "field", "attribute": "${p.attribute}" } to presentation.form.elements` : `{ "type": "column", "attribute": "${p.attribute}" } to the children of the table "${p.section}"`}${p.setting !== undefined ? `, or set "${p.setting}": false on the object if a beforeWrite hook or a SQL handler composes the value, and refuse an empty one: in fillCheck after the hook, in the handler itself` : p.builtIn === "yes" ? "" : `, or set "filledByCode": true on the attribute if a command, a hook or the form code fills it`}.`,
      uk: (p) =>
        `Додайте ${p.section === undefined ? `{ "type": "field", "attribute": "${p.attribute}" } у presentation.form.elements` : `{ "type": "column", "attribute": "${p.attribute}" } у children таблиці "${p.section}"`}${p.setting !== undefined ? ` або задайте об'єкту "${p.setting}": false, якщо значення складає хук beforeWrite чи SQL-обробник, і відмовляйте в порожньому: після хука — у fillCheck, після обробника — у ньому самому` : p.builtIn === "yes" ? "" : ` або поставте реквізиту "filledByCode": true, якщо його заповнює команда, хук чи код форми`}.`,
    },
  },
  "form.read-only-unfilled": {
    en: (p) =>
      p.autotime === "yes"
        ? `The field of the attribute "${p.attribute}" in the form of ${p.kind} "${p.object}" is read-only: the server fills only a date a command leaves out, and a person could not give or change the day`
        : `The ${p.section === undefined ? "field" : `column of tabular section "${p.section}"`} for the required attribute "${p.attribute}" in the form of ${p.kind} "${p.object}" is read-only, and nothing fills the attribute (required ${p.requiredOn === "posting" ? "on posting" : "on create"}), so a person cannot ${p.requiredOn === "posting" ? "post" : "create"} a record`,
    uk: (p) =>
      p.autotime === "yes"
        ? `Поле реквізиту "${p.attribute}" у формі ${p.kind} "${p.object}" — лише для читання: сервер заповнює лише дату, якої команда не дала, а людина не змогла б ні задати, ні змінити день`
        : `${p.section === undefined ? "Поле" : `Колонка табличної частини "${p.section}"`} обов'язкового реквізиту "${p.attribute}" у формі ${p.kind} "${p.object}" — лише для читання, а реквізиту ніхто не заповнює (обов'язковий ${p.requiredOn === "posting" ? "при проведенні" : "при створенні"}), тож людина не ${p.requiredOn === "posting" ? "проведе" : "створить"} запис`,
    hint: {
      en: (p) =>
        p.setting !== undefined
          ? `Remove "readOnly" from this element, or set "${p.setting}": false on the object if a beforeWrite hook or a SQL handler composes the value, and refuse an empty one: in fillCheck after the hook, in the handler itself.`
          : p.builtIn === "yes"
            ? 'Remove "readOnly" from this element.'
            : `Set "filledByCode": true on the attribute if a command, a hook or the form code fills it${p.literal === "none" ? "" : ', or give the attribute a "defaultValue"'}; otherwise remove "readOnly" from this element.`,
      uk: (p) =>
        p.setting !== undefined
          ? `Приберіть "readOnly" у цього елемента або задайте об'єкту "${p.setting}": false, якщо значення складає хук beforeWrite чи SQL-обробник, і відмовляйте в порожньому: після хука — у fillCheck, після обробника — у ньому самому.`
          : p.builtIn === "yes"
            ? 'Приберіть "readOnly" у цього елемента.'
            : `Поставте реквізиту "filledByCode": true, якщо його заповнює команда, хук чи код форми${p.literal === "none" ? "" : ', або дайте реквізиту "defaultValue"'}; інакше приберіть "readOnly" у цього елемента.`,
    },
  },
  "form.module-missing": {
    en: (p) =>
      `${p.kind} "${p.object}" declares presentation.changeHandler, but ${p.expected} does not exist`,
    uk: (p) =>
      `${p.kind} "${p.object}" оголошує presentation.changeHandler, а файлу ${p.expected} немає`,
    hint: {
      en: (p) =>
        `The form code of an object lives beside its metadata file. Create ${p.expected}, or remove "changeHandler" from presentation.`,
      uk: (p) =>
        `Код форми об'єкта лежить поруч з його файлом метаданих. Створіть ${p.expected} або приберіть "changeHandler" з presentation.`,
    },
  },
  "form.module-undeclared": {
    en: (p) =>
      `${p.kind} "${p.object}" has a form code file, but its metadata does not declare it`,
    uk: (p) =>
      `${p.kind} "${p.object}" має файл коду форми, а метадані його не оголошують`,
    hint: {
      en: (p) =>
        p.hasForm === "yes"
          ? 'Undeclared form code never runs. Add "changeHandler": true to presentation of the object, or delete the file.'
          : `Form code belongs to an object with a presentation, and a ${p.kind} has none. Delete the file.`,
      uk: (p) =>
        p.hasForm === "yes"
          ? 'Неоголошений код форми не виконується. Додайте "changeHandler": true у presentation об\'єкта або видаліть файл.'
          : `Код форми належить об'єкту з presentation, а ${p.kind} його не має. Видаліть файл.`,
    },
  },
  "form.change-autosave": {
    en: (p) =>
      `${p.kind} "${p.object}" declares presentation.changeHandler, but its save mode is autosave`,
    uk: (p) =>
      `${p.kind} "${p.object}" оголошує presentation.changeHandler, а його режим збереження — autosave`,
    hint: {
      en: (p) =>
        `Autosave writes each field on its own, so dependent values cannot come from the form. Set "saveMode": "explicit" on the object (without the key a ${p.kind} takes the default of its kind), or remove "changeHandler" and its file and compute the values in the beforeWrite hook.`,
      uk: (p) =>
        `Autosave пише кожне поле окремо, тож залежні значення не можуть прийти з форми. Задайте об'єкту "saveMode": "explicit" (без ключа ${p.kind} бере типовий режим виду) або приберіть "changeHandler" разом з файлом і рахуйте значення в хуку beforeWrite.`,
    },
  },
  "form.related-list-target": {
    en: (p) =>
      p.register
        ? `The related list names field "${p.attribute}" of ${p.sourceKind} "${p.source}", which is not a dimension that references ${p.kind} "${p.object}"`
        : `The related list names attribute "${p.attribute}" of ${p.sourceKind} "${p.source}", which is not a single reference to ${p.kind} "${p.object}"`,
    uk: (p) =>
      p.register
        ? `Пов'язаний список називає поле "${p.attribute}" ${p.sourceKind} "${p.source}", а це не вимір, що посилається на ${p.kind} "${p.object}"`
        : `Пов'язаний список називає реквізит "${p.attribute}" ${p.sourceKind} "${p.source}", а той не посилається одиночним посиланням на ${p.kind} "${p.object}"`,
    hint: {
      en: (p) =>
        `${p.register ? "The card shows the records of a register by one of its dimensions: a Ref to the object of the form, alone or among several allowedTypes. A resource, an attribute and the recorder do not fit." : "A related list goes through one header attribute that references the object of the form: a single Ref (not an array) or a standard reference field (owner, parent, author)."} ${p.attributes ? `Name one of: ${p.attributes}; or remove the element.` : `${p.sourceKind} "${p.source}" has none: remove the element.`}`,
      uk: (p) =>
        `${p.register ? "Картка показує записи регістра за одним його виміром: посиланням Ref на об'єкт форми, єдиним або серед кількох allowedTypes. Ресурс, реквізит і реєстратор не годяться." : "Пов'язаний список іде за одним реквізитом шапки, що посилається на об'єкт форми: одиночним Ref (не масивом) або стандартним полем-посиланням (власник, батько, автор)."} ${p.attributes ? `Назвіть один з: ${p.attributes}; або приберіть елемент.` : `У ${p.sourceKind} "${p.source}" таких немає: приберіть елемент.`}`,
    },
  },
  "form.related-list-register-unread": {
    en: (p) =>
      `The related list names ${p.kind} "${p.name}", which is not in the client catalog: no document of its recorderTypes is there`,
    uk: (p) =>
      `Пов'язаний список називає ${p.kind} "${p.name}", а його немає в каталозі клієнта: там немає жодного документа з його recorderTypes`,
    hint: {
      en: "A form shows only a register the client catalog carries. Add a document of the client catalog to recorderTypes (a project without roles has none there: declare a role), or remove the element.",
      uk: "Форма показує лише регістр, який є в каталозі клієнта. Додайте в recorderTypes документ із каталогу клієнта (у проєкті без ролей їх там немає: оголосіть роль) або приберіть елемент.",
    },
  },
  "form.report-field-target": {
    en: (p) =>
      `The report on the form names field "${p.field}" of Report "${p.report}", which does not reference ${p.kind} "${p.object}" and nothing else`,
    uk: (p) =>
      `Звіт на формі називає поле "${p.field}" звіту "${p.report}", а воно посилається не на ${p.kind} "${p.object}" або не лише на нього`,
    hint: {
      en: (p) =>
        `A report on a form shows the numbers of one record, so its field takes a single Ref to the object of the form in every source. ${p.fields ? `Name one of: ${p.fields}; or remove the element.` : `Report "${p.report}" has none: declare such a field in the report or remove the element.`}`,
      uk: (p) =>
        `Звіт на формі показує числа одного запису, тож його поле в кожному джерелі — одиночний Ref на об'єкт форми. ${p.fields ? `Назвіть одне з: ${p.fields}; або приберіть елемент.` : `У звіту "${p.report}" таких немає: оголосіть таке поле у звіті або приберіть елемент.`}`,
    },
  },
  "form.slot-duplicate": {
    en: (p) => `Slot key "${p.key}" repeats in the form (first at ${p.first})`,
    uk: (p) =>
      `Ключ слота "${p.key}" повторюється у формі (перший у ${p.first})`,
    hint: {
      en: "A slot key is unique within a form: rename the key of this slot or remove the element.",
      uk: "Ключ слота унікальний у межах форми: перейменуйте ключ цього слота або приберіть елемент.",
    },
  },
  "form.contribution-slot-unknown": {
    en: (p) =>
      `The contribution targets slot "${p.slot}", which the form of ${p.kind} "${p.object}" does not declare`,
    uk: (p) =>
      `Внесок цілить у слот "${p.slot}", якого форма ${p.kind} "${p.object}" не оголошує`,
    hint: {
      en: (p) =>
        p.declared === "no-form"
          ? `A contribution fills a slot of a declared form, and this object has none: declare presentation.form with { "type": "slot", "key": "${p.slot}" } (simetra fix assigns its id) and a field for every required attribute, or remove the contribution.`
          : `Name a slot of the form (${p.slots || "none"}), add { "type": "slot", "key": "${p.slot}" } to presentation.form.elements (simetra fix assigns its id), or remove the contribution.`,
      uk: (p) =>
        p.declared === "no-form"
          ? `Внесок заповнює слот оголошеної форми, а в цього об'єкта її немає: оголосіть presentation.form з { "type": "slot", "key": "${p.slot}" } (id призначить simetra fix) і полем кожного обов'язкового реквізиту або приберіть внесок.`
          : `Назвіть слот форми (${p.slots || "немає"}), додайте { "type": "slot", "key": "${p.slot}" } у presentation.form.elements (id призначить simetra fix) або приберіть внесок.`,
    },
  },
  "form.pinned-conditional": {
    en: () => "An element has both pinned: true and visibleWhen",
    uk: () => "Елемент має і pinned: true, і visibleWhen",
    hint: {
      en: 'A pinned element is always shown: remove "pinned" or "visibleWhen" from this element.',
      uk: 'Закріплений елемент показано завжди: приберіть у цього елемента "pinned" або "visibleWhen".',
    },
  },
  "form.component-param-unknown": {
    en: (p) => `Component "${p.component}" declares no parameter "${p.param}"`,
    uk: (p) => `Компонент "${p.component}" не оголошує параметра "${p.param}"`,
    hint: {
      en: (p) =>
        `params takes only parameters of the component (declared: ${p.declared || "none"}): remove "${p.param}", or declare it in parameters of the component.`,
      uk: (p) =>
        `params приймає лише параметри компонента (оголошені: ${p.declared || "немає"}): приберіть "${p.param}" або оголосіть його в parameters компонента.`,
    },
  },
  "form.component-param-missing": {
    en: (p) =>
      `The element of component "${p.component}" gives no value to the required parameter "${p.param}"`,
    uk: (p) =>
      `Елемент компонента "${p.component}" не дає значення обов'язковому параметру "${p.param}"`,
    hint: {
      en: (p) =>
        p.literal === "none"
          ? `A ${p.type} parameter takes no literal value: set "required": false on parameter "${p.param}" of the component, or remove the element.`
          : `Add "${p.param}": a ${p.type} value to params of this element (null means no value), or set "defaultValue" or "required": false on the parameter in the component.`,
      uk: (p) =>
        p.literal === "none"
          ? `Параметр типу ${p.type} літерала не приймає: поставте параметру "${p.param}" компонента "required": false або приберіть елемент.`
          : `Додайте в params цього елемента "${p.param}" зі значенням типу ${p.type} (null — без значення) або задайте параметру в компоненті "defaultValue" чи "required": false.`,
    },
  },
  "form.component-param-invalid": {
    en: (p) =>
      `The value of parameter "${p.param}" of component "${p.component}" does not fit its type ${p.type}`,
    uk: (p) =>
      `Значення параметра "${p.param}" компонента "${p.component}" не вміщається в його тип ${p.type}`,
    hint: {
      en: (p) =>
        p.literal === "none"
          ? `A ${p.type} parameter takes no literal value: remove "${p.param}" from params.`
          : p.values
            ? `Use the logical name of a value of the enumeration (${p.values}).`
            : `Use a value of type ${p.type} within its limits (length, precision, scale).`,
      uk: (p) =>
        p.literal === "none"
          ? `Параметр типу ${p.type} літерала не приймає: приберіть "${p.param}" з params.`
          : p.values
            ? `Назвіть значення перерахування логічним ім'ям (${p.values}).`
            : `Задайте значення типу ${p.type} в його межах (length, precision, scale).`,
    },
  },
  "interface.target-kind": {
    en: (p) =>
      `${p.role} names ${p.kind} "${p.name}", but the target must be ${interfaceTargetOf(p.role)}`,
    uk: (p) =>
      `${p.role} називає ${p.kind} "${p.name}", а ціль має бути: ${interfaceTargetOfUk(p.role)}`,
    hint: {
      en: (p) => `Name ${interfaceTargetOf(p.role)}.`,
      uk: (p) => `Назвіть: ${interfaceTargetOfUk(p.role)}.`,
    },
  },
  "reference.ambiguous": {
    en: (p) => `Name "${p.name}" is ambiguous between ${p.candidates}`,
    uk: (p) => `Ім'я "${p.name}" неоднозначне між ${p.candidates}`,
    hint: {
      en: (p) =>
        `Qualify the marker as <Kind>.<Name>, for example ${String(p.candidates).split(", ")[0]}.`,
      uk: (p) =>
        `Кваліфікуйте маркер як <Kind>.<Name>, наприклад ${String(p.candidates).split(", ")[0]}.`,
    },
  },
  "posting.field-unknown": {
    en: (p) => `${p.scope} has no field "${p.name}"`,
    uk: (p) => `У ${p.scope} немає поля "${p.name}"`,
    hint: {
      en: "Standard attributes are written by their logical name in the project naming style.",
      uk: "Стандартні реквізити записують за логічним іменем у стилі імен проєкту.",
    },
  },
  "posting.register-field-unknown": {
    en: (p) => `Register has no dimension, resource or attribute "${p.name}"`,
    uk: (p) => `У регістрі немає виміру, ресурсу чи реквізиту "${p.name}"`,
    hint: {
      en: "Keys of a movement's fields are logical names of the register's own fields.",
      uk: "Ключі fields руху — логічні імена власних полів регістра.",
    },
  },
  "posting.tabular-section-unknown": {
    en: (p) => `Document has no tabular section "${p.name}"`,
    uk: (p) => `У документі немає табличної частини "${p.name}"`,
  },
  "scope.declaration-missing": {
    en: (p) => `${p.kind} "${p.name}" does not declare its scope`,
    uk: (p) => `${p.kind} "${p.name}" не оголошує свій скоуп`,
    hint: {
      en: (p) =>
        p.choice === "readers"
          ? `Set "scope" to choose who reads the report: a report for the employees of a scope names its kind, even over unscoped data; "none" leaves it to global roles.`
          : `Once the project declares a scope kind, every scoped object sets "scope" to a kind name or "none".${p.kind === "CustomTable" ? ' With a kind name a CustomTable that is not the root also needs "scopeColumn": a uuid column that is the single column of a foreign key to the root key of the kind.' : ""}`,
      uk: (p) =>
        p.choice === "readers"
          ? `Задайте "scope", щоб обрати, хто читає звіт: звіт для працівників скоупу називає його вид, навіть над нескоупленими даними; "none" лишає його глобальним ролям.`
          : `Щойно проєкт оголошує вид скоупу, кожен об'єкт задає "scope" як ім'я виду або "none".${p.kind === "CustomTable" ? ' З іменем виду CustomTable, що не є коренем, потребує ще "scopeColumn": колонки uuid, єдиної в зовнішньому ключі на ключ кореня виду.' : ""}`,
    },
  },
  "scope.unknown-kind": {
    en: (p) => `Scope kind "${p.name}" is not declared in the project`,
    uk: (p) => `Вид скоупу "${p.name}" не оголошений у проєкті`,
    hint: {
      en: 'Scope kinds are declared in project.meta.json under "scopeKinds"; "none" opts the object out of scope.',
      uk: 'Види скоупу оголошують у project.meta.json у "scopeKinds"; "none" виводить об\'єкт зі скоупу.',
    },
  },
  "scope.attribute-name-collision": {
    en: (p) =>
      `Name "${p.name}" collides with the scope column of this ${p.kind}`,
    uk: (p) =>
      `Ім'я "${p.name}" збігається з колонкою скоупу цього об'єкта виду ${p.kind}`,
    hint: {
      en: "The scope column takes the scope kind's logical name in the object's table.",
      uk: "Колонка скоупу в таблиці об'єкта бере логічне ім'я виду скоупу.",
    },
  },
  "scope.root-duplicate": {
    en: () => "Another scope kind already uses this root",
    uk: () => "Цей корінь уже використовує інший вид скоупу",
    hint: {
      en: "Every scope kind has its own root.",
      uk: "Кожен вид скоупу має власний корінь.",
    },
  },
  "scope.root-hierarchy": {
    en: (p) =>
      `Root ${p.kind} "${p.name}" of scope kind "${p.scope}" cannot be hierarchical`,
    uk: (p) =>
      `Корінь ${p.kind} "${p.name}" виду скоупу "${p.scope}" не може бути ієрархічним`,
    hint: {
      en: 'Scope hierarchy is not supported; set hierarchyType to "None" and express a holding with an attribute that sets "crossScope".',
      uk: 'Ієрархія скоупу не підтримується; задайте hierarchyType "None", а холдинг виразіть реквізитом із "crossScope".',
    },
  },
  "scope.root-key": {
    en: (p) =>
      `Root of scope kind "${p.scope}" (${p.kind} "${p.name}") has no single-column uuid key`,
    uk: (p) =>
      `Корінь виду скоупу "${p.scope}" (${p.kind} "${p.name}") не має одноколонкового ключа uuid`,
    hint: {
      en: "A scope root is a table object with a single-column uuid primary key; its key is the scope value.",
      uk: "Корінь скоупу — табличний об'єкт з одноколонковим первинним ключем uuid; його ключ — значення скоупу.",
    },
  },
  "scope.root-declaration": {
    en: (p) =>
      `${p.kind} "${p.name}" is the root of scope kind "${p.scope}" but does not declare it`,
    uk: (p) =>
      `${p.kind} "${p.name}" — корінь виду скоупу "${p.scope}", але не оголошує його`,
    hint: {
      en: 'Set "scope" of the root to its own scope kind.',
      uk: 'Задайте "scope" кореня як його власний вид скоупу.',
    },
  },
  "scope.root-cascade-not-kind": {
    en: (p) =>
      `Scope kind "${p.kind}" deletes scoped rows in cascade from root ${p.root}, which is not an object of a kind`,
    uk: (p) =>
      `Вид скоупу "${p.kind}" каскадом видаляє рядки скоупу від кореня ${p.root}, що не є об'єктом виду`,
    hint: {
      en: 'Only the platform deletes the rows of tables of kinds. A root that stays CustomTable or an external table is deleted by application SQL, and a cascade from it would delete those rows past the commands, the rights and the movements. Set "onRootDelete": "restrict", or promote the root into a kind: then a command deletes it.',
      uk: 'Рядки таблиць видів видаляє лише платформа. Корінь, що лишається CustomTable, чи зовнішню таблицю видаляє SQL застосунку, і каскад від нього видаляв би ці рядки повз команди, права й рухи. Задайте "onRootDelete": "restrict" або промотуйте корінь у вид: тоді його видаляє команда.',
    },
  },
  "scope.root-self-reference": {
    en: (p) =>
      `Reference to ${p.kind} "${p.name}", the root of the same scope kind "${p.scope}"`,
    uk: (p) =>
      `Посилання на ${p.kind} "${p.name}" — корінь того самого виду скоупу "${p.scope}"`,
    hint: {
      en: (p) =>
        p.via === "owner"
          ? "An owner cannot be the root of its own scope kind; a cross-scope owner is not supported."
          : 'The root key is already the scope value of the object; drop the reference, or set "crossScope" if it deliberately points to another tenant.',
      uk: (p) =>
        p.via === "owner"
          ? "Власник не може бути коренем власного виду скоупу; власник з іншого скоупу не підтримується."
          : 'Ключ кореня вже є значенням скоупу об\'єкта; приберіть посилання або задайте "crossScope", якщо воно свідомо веде до іншого тенанта.',
    },
  },
  "scope.global-to-scoped": {
    en: (p) =>
      `Unscoped object references ${p.kind} "${p.name}" of scope kind "${p.scope}"`,
    uk: (p) =>
      `Об'єкт без скоупу посилається на ${p.kind} "${p.name}" виду скоупу "${p.scope}"`,
    hint: {
      en: (p) =>
        p.via === "owner"
          ? "An owner must share the scope kind; a cross-scope owner is not supported."
          : 'Set "crossScope": true on the Ref if the link is intentional.',
      uk: (p) =>
        p.via === "owner"
          ? "Власник має мати той самий вид скоупу; власник з іншого скоупу не підтримується."
          : 'Задайте "crossScope": true на Ref, якщо зв\'язок навмисний.',
    },
  },
  "scope.cross-kind": {
    en: (p) =>
      `Object of scope kind "${p.from}" references ${p.kind} "${p.name}" of scope kind "${p.scope}"`,
    uk: (p) =>
      `Об'єкт виду скоупу "${p.from}" посилається на ${p.kind} "${p.name}" виду скоупу "${p.scope}"`,
    hint: {
      en: (p) =>
        p.via === "owner"
          ? "An owner must share the scope kind; a cross-scope owner is not supported."
          : 'Set "crossScope": true on the Ref if the link is intentional.',
      uk: (p) =>
        p.via === "owner"
          ? "Власник має мати той самий вид скоупу; власник з іншого скоупу не підтримується."
          : 'Задайте "crossScope": true на Ref, якщо зв\'язок навмисний.',
    },
  },
  "scope.recorder-mismatch": {
    en: (p) =>
      `Register scope "${p.scope}" differs from the scope "${p.recorderScope}" of recorder ${p.kind} "${p.name}"`,
    uk: (p) =>
      `Скоуп регістра "${p.scope}" відрізняється від скоупу "${p.recorderScope}" реєстратора ${p.kind} "${p.name}"`,
    hint: {
      en: "A register and all of its recorders share one scope kind.",
      uk: "Регістр і всі його реєстратори мають один вид скоупу.",
    },
  },
  "scope.custom-table-column": {
    en: (p) =>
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
    uk: (p) =>
      p.unscoped !== undefined
        ? `scopeColumn "${p.column}" задано, але таблиця не має виду скоупу`
        : p.root !== undefined
          ? `scopeColumn "${p.column}" задано на корені власного виду скоупу: ключ кореня і є значенням скоупу`
          : p.column === undefined
            ? `Таблиця виду скоупу "${p.scope}" не називає колонки скоупу в scopeColumn${p.candidates === "" ? ", і жодна її колонка uuid не має одноколонкового зовнішнього ключа на ключ кореня" : ` (підходять колонки: ${p.candidates})`}`
            : `scopeColumn "${p.column}" не може нести вид скоупу "${p.scope}": ${[
                ...(p.notUuid === undefined ? [] : ["це не колонка uuid"]),
                ...(p.noRootForeignKey === undefined
                  ? []
                  : ["це не єдина колонка зовнішнього ключа на ключ кореня"]),
              ].join(", і ")}`,
    hint: {
      en: (p) =>
        p.unscoped !== undefined
          ? "Set scope to a scope kind of the project, or remove scopeColumn."
          : p.root !== undefined
            ? "Remove scopeColumn: the root of a scope kind has none."
            : `A scoped CustomTable needs all of this: "scope": "${p.scope}"; "scopeColumn": "<column>"; that column is uuid; and in foreignKeys an entry with a "name", "columns": ["<column>"] and "references": ${p.references}.`,
      uk: (p) =>
        p.unscoped !== undefined
          ? "Задайте scope як вид скоупу проєкту або приберіть scopeColumn."
          : p.root !== undefined
            ? "Приберіть scopeColumn: корінь виду скоупу його не має."
            : `CustomTable зі скоупом потребує всього разом: "scope": "${p.scope}"; "scopeColumn": "<колонка>"; ця колонка — uuid; і в foreignKeys запис з "name", "columns": ["<колонка>"] і "references": ${p.references}.`,
    },
  },
  "scope.cross-scope-redundant": {
    en: () => "crossScope has no effect: the reference is allowed without it",
    uk: () => "crossScope нічого не змінює: посилання дозволене й без нього",
    hint: { en: "Remove crossScope.", uk: "Приберіть crossScope." },
  },
  "scope.custom-table-cross-tenant": {
    en: (p) =>
      `The reference to the scoped CustomTable ${p.table} cannot be a composite key: the foreign key does not hold the tenant`,
    uk: (p) =>
      `Посилання на CustomTable ${p.table} зі скоупом не може бути складеним ключем: зовнішній ключ не тримає тенант`,
    hint: {
      en: "Add a unique constraint over the scope column and the key to the metadata of the adopted table, or mark the reference crossScope.",
      uk: "Додайте в метадані прийнятої таблиці обмеження унікальності над колонкою скоупу й ключем або позначте посилання crossScope.",
    },
  },

  "scope.set-function-missing": {
    en: (p) =>
      `Scope set function ${p.function}() is not defined in any .sql file`,
    uk: (p) =>
      `Функція множини скоупу ${p.function}() не визначена в жодному файлі .sql`,
    hint: {
      en: `Add 'CREATE FUNCTION <schema>.<name>() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS} ...' to a .sql file.`,
      uk: `Додайте 'CREATE FUNCTION <схема>.<ім'я>() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS} ...' до файлу .sql.`,
    },
  },
  "scope.membership-missing": {
    en: (p) =>
      `Scope kind "${p.kind}" takes its set function from membership, but no catalog of this scope kind has membership`,
    uk: (p) =>
      `Вид скоупу "${p.kind}" бере функцію множини з членства, але жоден довідник цього виду не має membership`,
    hint: {
      en: "Add membership to a catalog scoped by this kind, or name a set function from a .sql file.",
      uk: "Додайте membership довіднику цього виду скоупу або назвіть функцію множини з файлу .sql.",
    },
  },
  "scope.set-function-signature": {
    en: (p) =>
      p.reason === undefined
        ? `Scope set function ${p.function}() has the wrong signature: ${p.problem}`
        : `Scope set function ${p.function}() is outside the closed form: ${SET_FUNCTION_REASON[String(p.reason)]?.en ?? p.reason}`,
    uk: (p) =>
      p.reason === undefined
        ? `Функція множини скоупу ${p.function}() має хибну сигнатуру: ${p.problem}`
        : `Функція множини скоупу ${p.function}() поза закритою формою: ${SET_FUNCTION_REASON[String(p.reason)]?.uk ?? p.reason}`,
    hint: {
      en: `A set function takes no arguments, returns SETOF uuid and is LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS}; its body is judged as a query function (sql.head-not-allowed).`,
      uk: `Функція множини не приймає аргументів, повертає SETOF uuid і є LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS}; її тіло судиться як функція-запит (sql.head-not-allowed).`,
    },
  },

  "subscription.source-not-table": {
    en: (p) =>
      `${p.kind} "${p.name}" has no table, so an event subscription cannot listen to it`,
    uk: (p) =>
      `${p.kind} "${p.name}" не має таблиці, тож підписка на подію не може її слухати`,
    hint: {
      en: "A subscription source is an object with a table (catalog, document, register, constant, custom table) or a provider table from the preset.",
      uk: "Джерело підписки — об'єкт із таблицею (довідник, документ, регістр, константа, прийнята таблиця) або таблиця провайдера з пресету.",
    },
  },
  "subscription.source-movements": {
    en: (p) =>
      `A ${p.event} subscription listens to ${p.source}, a register with a recorder; only the movement query of the document computes its movements, a handler neither changes them nor cancels their write or removal`,
    uk: (p) =>
      `Підписка ${p.event} слухає ${p.source}, регістр із реєстратором; його рухи обчислює лише запит рухів документа, обробник їх не змінює й не скасовує їхнього запису чи видалення`,
    hint: {
      en: "Remove the source. Compute the value in the movement query of the document (-- @movements); put a rule several documents share into an SQL function their queries call. To check a movement, use an onWrite or onDelete subscription instead of beforeWrite or beforeDelete, and RAISE.",
      uk: "Приберіть джерело. Значення обчислюйте в запиті рухів документа (-- @movements); спільне для кількох документів правило винесіть у SQL-функцію, яку кличуть їхні запити. Щоб перевірити рух, замість beforeWrite чи beforeDelete візьміть підписку onWrite чи onDelete і RAISE.",
    },
  },
  "subscription.provider-table-unknown": {
    en: (p) => `Provider table ${p.table} is not an event source`,
    uk: (p) => `Таблиця провайдера ${p.table} не є джерелом подій`,
    hint: {
      en: (p) => `Event sources of the preset: ${p.known}.`,
      uk: (p) => `Джерела подій пресету: ${p.known}.`,
    },
  },
  "subscription.when-changed-unknown": {
    en: (p) => `whenChanged names "${p.name}", which ${p.source} does not have`,
    uk: (p) => `whenChanged називає "${p.name}", якого немає в ${p.source}`,
    hint: {
      en: "Every name must be an attribute or standard attribute of each object source, or a preset column of each provider table.",
      uk: "Кожне ім'я мусить бути реквізитом чи стандартним реквізитом кожного джерела-об'єкта або колонкою пресету кожної таблиці провайдера.",
    },
  },
  "subscription.when-changed-duplicate": {
    en: (p) => `whenChanged names "${p.name}" more than once`,
    uk: (p) => `whenChanged називає "${p.name}" більше одного разу`,
  },
  "subscription.source-duplicate": {
    en: (p) => `Subscription source ${p.source} is listed more than once`,
    uk: (p) => `Джерело підписки ${p.source} указане більше одного разу`,
    hint: {
      en: "One source gets one trigger per subscription; list it once.",
      uk: "Джерело отримує один тригер на підписку; вкажіть його один раз.",
    },
  },
  "subscription.name-duplicate": {
    en: (p) =>
      `Subscription physical name "${p.name}" is already used in ${p.firstFile}`,
    uk: (p) => `Фізичне ім'я підписки "${p.name}" уже зайняте в ${p.firstFile}`,
    hint: {
      en: "The physical name is the base of the trigger name; two equal ones would give same-named triggers on a shared table.",
      uk: "Фізичне ім'я — база імені тригера; два однакові дали б однойменні тригери на спільній таблиці.",
    },
  },
  "subscription.when-changed-on-delete": {
    en: (p) => `whenChanged is not allowed with the ${p.event} event`,
    uk: (p) => `whenChanged недопустимий з подією ${p.event}`,
    hint: {
      en: "A deleted row changes no columns; remove whenChanged or choose a write event.",
      uk: "Видалений рядок не змінює колонок; приберіть whenChanged або оберіть подію запису.",
    },
  },
  "subscription.handler-missing": {
    en: (p) =>
      `Subscription handler ${p.function}() is not declared in .sql files`,
    uk: (p) => `Обробник підписки ${p.function}() не оголошений у файлах .sql`,
    hint: {
      en: "Declare the handler with CREATE FUNCTION in an object .sql file or under sql/<schema>/.",
      uk: "Оголосіть обробник через CREATE FUNCTION у .sql об'єкта або в sql/<схема>/.",
    },
  },
  "subscription.handler-signature": {
    en: (p) =>
      `Subscription handler ${p.function}() has the wrong signature: ${p.problem}`,
    uk: (p) =>
      `Обробник підписки ${p.function}() має хибну сигнатуру: ${p.problem}`,
    hint: {
      en: "A handler takes no arguments and returns trigger.",
      uk: "Обробник не приймає аргументів і повертає trigger.",
    },
  },
  "subscription.handler-not-closed": {
    en: (p) =>
      `Subscription handler ${p.function}() is outside the closed shell: ${(CLOSED_SHELL_PROBLEM[String(p.problem)] ?? { en: p.problem }).en}`,
    uk: (p) =>
      `Обробник підписки ${p.function}() поза закритою оболонкою: ${(CLOSED_SHELL_PROBLEM[String(p.problem)] ?? { uk: p.problem }).uk}`,
    hint: {
      en: `A handler is never debt, wherever its file is. ${CLOSED_SHELL_HINT.en}`,
      uk: `Обробник ніколи не буває боргом, хоч би де лежав його файл. ${CLOSED_SHELL_HINT.uk}`,
    },
  },
  "subscription.handler-assigns-mechanics": {
    en: (p) =>
      `Handler ${p.function} assigns a column the platform writes or replaces the row (${p.problem}); the platform maintains updated_at, version, the author columns created_by_id, updated_by_id and the columns of transitions (posted, posted_at, posted_by_id, deletion_mark, published)`,
    uk: (p) =>
      `Обробник ${p.function} присвоює колонку, яку пише платформа, або підміняє рядок (${p.problem}); updated_at, version, колонки авторства created_by_id, updated_by_id і колонки переходів (posted, posted_at, posted_by_id, deletion_mark, published) веде платформа`,
    hint: {
      en: "Change other columns of NEW and return NEW, or NULL to skip the write. A column of a transition changes only by its action: post, unpost, markDeletion, publish, unpublish.",
      uk: "Змінюйте інші колонки NEW і повертайте NEW або NULL, щоб пропустити запис. Колонку переходу змінює лише її дія: post, unpost, markDeletion, publish, unpublish.",
    },
  },
  "subscription.handler-assigns-carrier": {
    en: (p) =>
      `A beforeWrite handler assigns ${p.column}, a rights carrier column: the platform derives carrier copies from the row the first step of a path points to`,
    uk: (p) =>
      `Обробник beforeWrite присвоює ${p.column}, колонку носія прав: копії носіїв платформа виводить із рядка, на який указує перший крок шляху`,
    hint: {
      en: "Assign it in the command hook (P4): a BEFORE trigger runs before or after the carrier trigger depending on its name, so a copy or a path step written there drifts from its source.",
      uk: "Присвоюйте це в хуку команди (П4): BEFORE-тригер спрацьовує до чи після тригера носіїв залежно від імені, тож записані там копія чи крок шляху розійдуться з джерелом.",
    },
  },
  "subscription.handler-assigns-record-key": {
    en: (p) =>
      `Handler ${p.function} assigns a column of the record key or replaces the row (${p.problem}); the scope, the dimensions and the period of an independent information register record never change`,
    uk: (p) =>
      `Обробник ${p.function} присвоює колонку ключа запису або підміняє рядок (${p.problem}); скоуп, виміри й період запису незалежного регістра відомостей не змінюються`,
    hint: {
      en: "Change only resources and attributes of NEW and return NEW, or NULL to skip the write. Set the key in the record that is written: the database checks column rights against the SET list, not against what a trigger assigns, so the handler would move the record to another key. If the handler also serves another object, give the register its own subscription and handler.",
      uk: "Змінюйте лише ресурси й реквізити NEW і повертайте NEW або NULL, щоб пропустити запис. Ключ задавайте в самому записі, який пишуть: база звіряє права колонок зі списком SET, а не з присвоєнням тригера, тож обробник переніс би запис на інший ключ. Якщо обробник служить ще й іншому об'єкту, дайте регістру власну підписку й обробник.",
    },
  },
  "subscription.handler-assigns-scope": {
    en: (p) =>
      `Handler ${p.function} assigns the scope column or replaces the row (${p.problem}); the command names the scope of a row, a handler never changes it`,
    uk: (p) =>
      `Обробник ${p.function} присвоює колонку скоупу або підміняє рядок (${p.problem}); скоуп рядка називає команда, обробник його не змінює`,
    hint: {
      en: "Remove the assignment and return NEW, or NULL to skip the write. For a catalog or a document, pass the scope in the values of create: whoever calls the command chooses it. To refuse a wrong scope, compare it and RAISE.",
      uk: "Приберіть присвоєння й повертайте NEW або NULL, щоб пропустити запис. Для довідника чи документа скоуп передавайте у значеннях create: його обирає той, хто кличе команду. Щоб відхилити хибний скоуп, порівняйте його й викличте RAISE.",
    },
  },
  "subscription.handler-reads-carrier": {
    en: (p) =>
      `A beforeWrite handler reads the rights carrier copy NEW.${p.column}: on INSERT it may still hold the value from the request, not the derived one`,
    uk: (p) =>
      `Обробник beforeWrite читає копію носія прав NEW.${p.column}: на INSERT там може бути ще значення із запиту, а не виведене`,
    hint: {
      en: "Look the carrier up in the row the first step of the path points to, or pass the whole record (to_jsonb(NEW)) without relying on the copy.",
      uk: "Беріть носій із рядка, на який указує перший крок шляху, або передавайте весь запис (to_jsonb(NEW)), не покладаючись на копію.",
    },
  },
  "subscription.trigger-name-taken": {
    en: (p) =>
      `Trigger ${p.name} of this subscription on ${p.table} is already generated by ${p.holder}`,
    uk: (p) =>
      `Тригер ${p.name} цієї підписки на ${p.table} уже генерує ${p.holder}`,
    hint: {
      en: "Give the subscription another physicalName.",
      uk: "Дайте підписці інший physicalName.",
    },
  },
  "subscription.when-changed-mechanics": {
    en: (p) =>
      `whenChanged lists ${p.column}, which the platform maintains (row mechanics or authorship); the trigger condition would depend on trigger order`,
    uk: (p) =>
      `whenChanged містить ${p.column}, яку веде платформа (механіка рядка чи авторство); умова тригера залежала б від порядку тригерів`,
    hint: {
      en: "List business attributes only.",
      uk: "Перелічіть лише бізнес-реквізити.",
    },
  },

  // --- Стадія 4: цілісність ---
  "users.scope-not-none": {
    en: (p) => `Users catalog "${p.name}" must have scope "none"`,
    uk: (p) => `Довідник користувачів "${p.name}" мусить мати scope "none"`,
    hint: {
      en: "A user exists before and across tenants; membership in a tenant is a separate scoped catalog.",
      uk: "Користувач існує раніше за тенант і поза ним; членство в тенанті — окремий скоуплений довідник.",
    },
  },
  "users.description-required": {
    en: (p) => `Users catalog "${p.name}" must have a description`,
    uk: (p) => `Довідник користувачів "${p.name}" мусить мати найменування`,
    hint: {
      en: "The description is the user's display name, filled from the account at provisioning: set descriptionLength above 0.",
      uk: "Найменування — відображуване ім'я користувача, його заповнює провізія з облікового запису: задайте descriptionLength більше 0.",
    },
  },
  "users.provision-unsafe": {
    en: (p) =>
      `${p.reason === "rowRule" ? `Row rule "${p.element}"` : `Attribute "${p.element}"`} of users catalog "${p.name}" would break provisioning: ${(PROVISION_HAZARD[String(p.reason)] ?? { en: p.reason }).en}`,
    uk: (p) =>
      `${p.reason === "rowRule" ? `Правило рядка "${p.element}"` : `Реквізит "${p.element}"`} довідника користувачів "${p.name}" зірвав би провізію: ${(PROVISION_HAZARD[String(p.reason)] ?? { uk: p.reason }).uk}`,
    hint: {
      en: "Provisioning inserts a user row with only the key and the description, and a failure there aborts sign-up: every other column must accept that row.",
      uk: "Провізія вставляє рядок користувача лише з ключем і найменуванням, а помилка в ній зриває реєстрацію: кожна інша колонка мусить прийняти такий рядок.",
    },
  },
  "users.catalog-missing": {
    en: (p) =>
      `${p.kind} "${p.name}" has ${p.feature}, which references the users catalog, but no catalog has role users`,
    uk: (p) =>
      `${p.kind} "${p.name}" має ${p.feature}, що посилається на довідник користувачів, але жоден довідник не має ролі users`,
    hint: {
      en: (p) =>
        `Add a catalog with role users, or remove ${p.role === undefined ? "the field" : "this catalog or its role"}.`,
      uk: (p) =>
        `Додайте довідник із роллю users або приберіть ${p.role === undefined ? "поле" : "цей довідник чи його role"}.`,
    },
  },

  "catalog.role-duplicate": {
    en: (p) =>
      `Catalog "${p.name}" is a second catalog with role ${p.role}: "${p.firstFile}" already has it`,
    uk: (p) =>
      `Довідник "${p.name}" — другий із роллю ${p.role}: її вже має "${p.firstFile}"`,
    hint: {
      en: "A project has at most one catalog with this role: the platform works with one. Delete this catalog, or remove its role.",
      uk: "У проєкті щонайбільше один довідник із цією роллю: платформа працює з одним. Видаліть цей довідник або приберіть його role.",
    },
  },
  "catalog.role-file-key": {
    en: (p) =>
      p.expected !== undefined
        ? `Catalog "${p.name}" with role ${p.role} must have ${p.key} "${p.expected}"`
        : `Catalog "${p.name}" with role ${p.role} cannot have "${p.key}"`,
    uk: (p) =>
      p.expected !== undefined
        ? `Довідник "${p.name}" з роллю ${p.role} мусить мати ${p.key} "${p.expected}"`
        : `Довідник "${p.name}" з роллю ${p.role} не може мати "${p.key}"`,
    hint: {
      en: (p) =>
        `The role itself fixes the columns, the owner and the rights of the rows, so its file allows only the keys ${p.allowed}. ${p.expected !== undefined ? `Set ${p.key} to "${p.expected}"` : `Remove "${p.key}", even with an empty value`}; keep application data in a separate catalog.`,
      uk: (p) =>
        `Роль сама задає колонки, власника й права рядків, тож її файл дозволяє лише ключі ${p.allowed}. ${p.expected !== undefined ? `Задайте ${p.key} "${p.expected}"` : `Приберіть "${p.key}", навіть із порожнім значенням`}; дані застосунку тримайте в окремому довіднику.`,
    },
  },
  "catalog.role-reference": {
    en: (p) =>
      `${p.pointer} refers to catalog "${p.name}" with role ${p.role} (${p.reference}), which other metadata cannot use`,
    uk: (p) =>
      `${p.pointer} посилається на довідник "${p.name}" з роллю ${p.role} (${p.reference}), а іншим метаданим його використовувати не можна`,
    hint: {
      en: "Rows of this catalog are visible to their owner only, so only grants of roles and rights sets, selfSignUpAccepted and items of a subsystem may name it. Remove the reference; to link application data, refer to a catalog of the application.",
      uk: "Рядки цього довідника бачить лише їхній власник, тож називати його можуть лише гранти ролей і наборів прав, selfSignUpAccepted та пункти підсистеми. Приберіть посилання; щоб зв'язати дані застосунку, посилайтеся на довідник застосунку.",
    },
  },

  "languages.scope-not-none": {
    en: (p) => `Languages catalog "${p.name}" must have scope "none"`,
    uk: (p) => `Довідник мов "${p.name}" мусить мати scope "none"`,
    hint: {
      en: "Data languages are a property of the project, not of a tenant.",
      uk: "Мови даних — властивість проєкту, а не тенанта.",
    },
  },
  "languages.code-form": {
    en: (p) =>
      `Languages catalog "${p.name}" must have ${p.field} ${p.expected}`,
    uk: (p) => `Довідник мов "${p.name}" мусить мати ${p.field} ${p.expected}`,
    hint: {
      en: "The role fixes the form of the code (a BCP 47 language tag): the platform does not override it silently.",
      uk: "Роль задає форму коду (мовний тег BCP 47): платформа не перевизначає її мовчки.",
    },
  },
  "languages.description-required": {
    en: (p) => `Languages catalog "${p.name}" must have a description`,
    uk: (p) => `Довідник мов "${p.name}" мусить мати найменування`,
    hint: {
      en: "The description is part of the guest grant on published languages: set descriptionLength above 0.",
      uk: "Найменування входить у грант гостя на опубліковані мови: задайте descriptionLength більше 0.",
    },
  },
  "languages.public-read": {
    en: (p) =>
      `Languages catalog "${p.name}" must not have publicRead: the role already lets a guest read published rows`,
    uk: (p) =>
      `Довідник мов "${p.name}" не може мати publicRead: роль уже дає гостю читання опублікованих рядків`,
    hint: {
      en: "publicRead would open rows in the draft state to a guest: remove it.",
      uk: "publicRead відкрив би гостю рядки в стані draft: приберіть його.",
    },
  },
  "languages.predefined-items": {
    en: (p) =>
      `Languages catalog "${p.name}" must not declare predefinedItems: the role derives the primary language row`,
    uk: (p) =>
      `Довідник мов "${p.name}" не може оголошувати predefinedItems: рядок основної мови виводить роль`,
    hint: {
      en: "Add other languages as data, not as predefined items.",
      uk: "Додавайте інші мови даними, а не передвизначеними елементами.",
    },
  },
  "languages.seed-unsafe": {
    en: (p) =>
      `${p.reason === "rowRule" ? `Row rule "${p.element}"` : `Attribute "${p.element}"`} of languages catalog "${p.name}" would break the seed of the primary language: ${(PROVISION_HAZARD[String(p.reason)] ?? { en: p.reason }).en}`,
    uk: (p) =>
      `${p.reason === "rowRule" ? `Правило рядка "${p.element}"` : `Реквізит "${p.element}"`} довідника мов "${p.name}" зірвав би засів основної мови: ${(PROVISION_HAZARD[String(p.reason)] ?? { uk: p.reason }).uk}`,
    hint: {
      en: "Apply seeds the primary language row with only the role columns, the code and the description: every other column must accept that row.",
      uk: "Apply засіває рядок основної мови лише з колонками ролі, кодом і найменуванням: кожна інша колонка мусить прийняти такий рядок.",
    },
  },
  "languages.primary-missing": {
    en: (p) =>
      `Languages catalog "${p.name}" has no primary language: the project declares no primaryDataLanguage`,
    uk: (p) =>
      `Довідник мов "${p.name}" не має основної мови: у проєкті немає primaryDataLanguage`,
    hint: {
      en: "Set primaryDataLanguage in project.meta.json to a language code.",
      uk: "Задайте primaryDataLanguage у project.meta.json кодом мови.",
    },
  },
  "languages.primary-without-catalog": {
    en: (p) =>
      `The project declares primaryDataLanguage "${p.language}", but no catalog has role languages`,
    uk: (p) =>
      `Проєкт оголошує primaryDataLanguage "${p.language}", але жоден довідник не має ролі languages`,
    hint: {
      en: "Add a catalog with role languages, or remove primaryDataLanguage.",
      uk: "Додайте довідник із роллю languages або приберіть primaryDataLanguage.",
    },
  },
  "numerator.target-kind": {
    en: (p) => `numerator names ${p.kind} "${p.name}", not a Numerator`,
    uk: (p) => `numerator називає ${p.kind} "${p.name}", а не Numerator`,
    hint: {
      en: "Name an object of kind Numerator.",
      uk: "Назвіть об'єкт виду Numerator.",
    },
  },
  "numerator.catalog-periodicity": {
    en: (p) =>
      `"${p.name}" has a numerator with periodicity ${p.periodicity}, but a catalog has no date`,
    uk: (p) =>
      `"${p.name}" має нумератор з періодичністю ${p.periodicity}, але довідник не має дати`,
    hint: {
      en: "Use numberPeriodicity None for a numerator assigned to a catalog.",
      uk: "Для нумератора довідника задайте numberPeriodicity None.",
    },
  },
  "numerator.scope-kind": {
    en: (p) =>
      `"${p.name}" shares a numerator with "${p.first}", but their scope kinds differ`,
    uk: (p) =>
      `"${p.name}" ділить нумератор з "${p.first}", але їхні види скоупу різні`,
    hint: {
      en: "The counter key holds the value of one scope kind: give the objects of one numerator the same scope kind.",
      uk: "Ключ лічильника містить значення одного виду скоупу: дайте об'єктам одного нумератора той самий вид скоупу.",
    },
  },
  "numerator.role-shared": {
    en: (p) =>
      `Catalog "${p.name}" has a system role and cannot share a numerator`,
    uk: (p) =>
      `Довідник "${p.name}" має системну роль і не може ділити нумератор`,
    hint: {
      en: "The role fixes the form of the code: use numbering for its own numerator.",
      uk: "Роль задає форму коду: використайте numbering для власного нумератора.",
    },
  },

  "membership.not-scoped": {
    en: (p) =>
      `Catalog "${p.name}" has membership but no scope column of its own: it is unscoped or the root of its scope kind`,
    uk: (p) =>
      `Довідник "${p.name}" має membership, але не має власної скоуп-колонки: він без скоупу або корінь свого виду скоупу`,
    hint: {
      en: "Membership belongs to a catalog scoped by a scope kind it is not the root of; set its scope or remove membership.",
      uk: "Членство має довідник, скоуплений видом, коренем якого він не є; задайте йому scope або приберіть membership.",
    },
  },
  "membership.user-not-users-ref": {
    en: (p) =>
      `membership.user of catalog "${p.name}" names "${p.attribute}", which is not a scalar Ref attribute to the users catalog`,
    uk: (p) =>
      `membership.user довідника "${p.name}" називає "${p.attribute}", а це не скалярний реквізит Ref на довідник користувачів`,
    hint: {
      en: "Name an own attribute of type Ref with ref to the catalog with role users, without array or allowedTypes.",
      uk: "Назвіть власний реквізит типу Ref з ref на довідник із роллю users, без array і allowedTypes.",
    },
  },
  "membership.duplicate": {
    en: (p) =>
      `Catalog "${p.name}" is a second membership catalog of scope kind "${p.scopeKind}"; the first is in ${p.firstFile}`,
    uk: (p) =>
      `Довідник "${p.name}" — другий довідник членства виду скоупу "${p.scopeKind}"; перший — у ${p.firstFile}`,
    hint: {
      en: "A scope kind has at most one membership catalog; remove membership from one of them.",
      uk: "Вид скоупу має щонайбільше один довідник членства; приберіть membership з одного з них.",
    },
  },

  "rights.action-unknown": {
    en: (p) => `Action "${p.action}" is not an action of ${p.object}`,
    uk: (p) => `Дія "${p.action}" не є дією ${p.object}`,
    hint: {
      en: "Name a standard action of the kind or a custom action of the same object.",
      uk: "Назвіть стандартну дію виду або кастомну дію того самого об'єкта.",
    },
  },
  "rights.custom-action-reserved": {
    en: (p) =>
      p.reason === "platform"
        ? `Custom action "${p.action}" repeats a reserved platform action`
        : `Custom action "${p.action}" repeats a standard action of ${p.kind}`,
    uk: (p) =>
      p.reason === "platform"
        ? `Кастомна дія "${p.action}" повторює зарезервовану дію платформи`
        : `Кастомна дія "${p.action}" повторює стандартну дію виду ${p.kind}`,
    hint: {
      en: (p) =>
        p.reason === "platform"
          ? "Rename the custom action: the platform reserves this name for its own action on every object."
          : "Rename the custom action: the standard action already exists.",
      uk: (p) =>
        p.reason === "platform"
          ? "Перейменуйте кастомну дію: платформа резервує це ім'я для власної дії на кожному об'єкті."
          : "Перейменуйте кастомну дію: стандартна дія вже існує.",
    },
  },
  "rights.custom-action-effects": {
    en: (p) =>
      p.reason === "noWrite"
        ? `Custom action "${p.action}" declares effects, but no standard action of the kind writes its rows`
        : p.reason === "transitionColumn"
          ? `Custom action "${p.action}" names a transition column in its header effects`
          : p.reason === "immutableColumn"
            ? `Custom action "${p.action}" names an immutable column in its header effects`
            : `Custom action "${p.action}" writes tabular sections, but the kind has none`,
    uk: (p) =>
      p.reason === "noWrite"
        ? `Кастомна дія "${p.action}" оголошує ефекти, але жодна стандартна дія виду не пише його рядків`
        : p.reason === "transitionColumn"
          ? `Кастомна дія "${p.action}" називає колонку переходу в ефектах шапки`
          : p.reason === "immutableColumn"
            ? `Кастомна дія "${p.action}" називає незмінну колонку в ефектах шапки`
            : `Кастомна дія "${p.action}" пише табличні частини, а вид їх не має`,
    hint: {
      en: (p) =>
        p.reason === "noWrite"
          ? "Rows of this kind are written only by posting movements: declare no effects, or move the action to a kind that writes."
          : p.reason === "transitionColumn"
            ? "Transition columns (posted, deletion mark) change only through their standard actions: drop the column from the header."
            : p.reason === "immutableColumn"
              ? "On a catalog or a document the header never names the key (ref), the scope column, row mechanics, authorship, predefinedName or the platform fields of users; on an independent information register it names only resources and attributes, not the scope column, a dimension or the period; on other kinds the key (ref) and authorship never change: drop the column from the header."
              : "Drop tabularSections: true or declare the action on a kind with tabular sections.",
      uk: (p) =>
        p.reason === "noWrite"
          ? "Рядки цього виду пишуть лише рухи проведення: не оголошуйте ефектів або перенесіть дію на вид із записом."
          : p.reason === "transitionColumn"
            ? "Колонки переходів (проведення, позначка видалення) змінюють лише їхні стандартні дії: приберіть колонку з шапки."
            : p.reason === "immutableColumn"
              ? "На довіднику й документі шапка не називає ключа (ref), колонки скоупу, механіки рядка, авторства, predefinedName і платформних реквізитів «Користувачів»; на незалежному регістрі відомостей називає лише ресурси й реквізити, а не колонку скоупу, вимір чи період; на інших видах ключ (ref) і авторство не змінюються: приберіть колонку з шапки."
              : "Приберіть tabularSections: true або оголосіть дію на виді з табличними частинами.",
    },
  },
  "rights.requires-cycle": {
    en: (p) => `Custom action requirements form a cycle: ${p.actions}`,
    uk: (p) => `Вимоги кастомних дій утворюють цикл: ${p.actions}`,
    hint: {
      en: "Remove one requirement of the chain.",
      uk: "Приберіть одну вимогу ланцюжка.",
    },
  },
  "rights.attribute-unknown": {
    en: (p) =>
      p.target === undefined
        ? `${p.field} names "${p.attribute}", which is not an attribute of the object`
        : `${p.field} names "${p.attribute}", which is not an attribute of ${p.target}, the target of the path`,
    uk: (p) =>
      p.target === undefined
        ? `${p.field} називає "${p.attribute}", а це не реквізит об'єкта`
        : `${p.field} називає "${p.attribute}", а це не реквізит ${p.target} — цілі шляху`,
    hint: {
      en: "Name an own attribute or a standard attribute of the object.",
      uk: "Назвіть власний або стандартний реквізит об'єкта.",
    },
  },
  "rights.carrier-not-ref": {
    en: (p) =>
      `Rights carrier "${p.attribute}" is not a single reference or the key`,
    uk: (p) =>
      `Носій прав "${p.attribute}" не є одиночним посиланням чи ключем`,
    hint: {
      en: "A carrier names a Ref attribute with one target; the first step of a path must be such a reference too, not a polymorphic one.",
      uk: "Носій називає реквізит Ref з однією ціллю; перший крок шляху — теж таке посилання, а не поліморфне.",
    },
  },
  "rights.carrier-cross-tenant": {
    en: (p) =>
      p.host === "unscoped"
        ? `Rights carrier "${p.attribute}" is not a reference within the scope: its object is not scoped`
        : `Rights carrier "${p.attribute}" leaves the tenant`,
    uk: (p) =>
      p.host === "unscoped"
        ? `Носій прав "${p.attribute}" не є посиланням у межах скоупу: його об'єкт не скоуплений`
        : `Носій прав "${p.attribute}" виходить за межі тенанта`,
    hint: {
      en: (p) =>
        p.host === "unscoped"
          ? "A carrier stays within the scope through a composite foreign key, which only a scoped object has: scope the object or drop the declaration."
          : "The reference must stay within the scope (a composite foreign key): drop crossScope or name another attribute.",
      uk: (p) =>
        p.host === "unscoped"
          ? "Носій тримається межі скоупу складеним зовнішнім ключем, а його має лише скоуплений об'єкт: скоупіть об'єкт або приберіть декларацію."
          : "Посилання мусить лишатися в межах скоупу (складений зовнішній ключ): приберіть crossScope або назвіть інший реквізит.",
    },
  },
  "rights.carrier-column-taken": {
    en: (p) =>
      `Column "${p.column}" of table "${p.table}" is taken: a rights carrier copies its value there`,
    uk: (p) =>
      `Колонка "${p.column}" таблиці "${p.table}" зайнята: туди копіює значення носій прав`,
    hint: {
      en: "The platform keeps a copy of every rights carrier in each tabular section and of a path carrier in the object row under this name; rename the attribute that takes it.",
      uk: "Платформа тримає копію кожного носія прав у кожній ТЧ, а носія через шлях — і в рядку об'єкта, під цим ім'ям; перейменуйте реквізит, що його займає.",
    },
  },
  "rights.check-not-row": {
    en: (p) =>
      `The check of ${p.function} names action "${p.action}" of ${p.kind} "${p.object}", which has no rows to judge`,
    uk: (p) =>
      `Перевірка ${p.function} називає дію "${p.action}" об'єкта ${p.kind} "${p.object}", який не має рядків, тож судити нічого`,
    hint: {
      en: "The check of an SQL function judges a row of a table; the right to open a report is judged by the server when the report runs. Name in check the object whose rows the function touches and an action of that object, or remove check and make the function SECURITY INVOKER.",
      uk: "Перевірка SQL-функції судить рядок таблиці; право відкрити звіт судить сервер, коли звіт формують. Назвіть у check об'єкт, рядків якого торкається функція, і дію цього об'єкта, або приберіть check і зробіть функцію SECURITY INVOKER.",
    },
  },
  "rights.carrier-path-adopted": {
    en: (p) =>
      `Rights carrier path "${p.attribute}" goes through an adopted table`,
    uk: (p) => `Шлях носія прав "${p.attribute}" іде через прийняту таблицю`,
    hint: {
      en: "The step of a path must point to an object of a kind: the platform propagates the carrier copy with a trigger on the target table, and an adopted table carries no platform triggers.",
      uk: "Крок шляху мусить указувати на об'єкт виду: копію носія платформа поширює тригером на таблиці цілі, а прийнята таблиця платформних тригерів не несе.",
    },
  },
  "rights.carrier-lazy": {
    en: (p) => `Rights carrier "${p.attribute}" (${p.field}) cannot be lazy`,
    uk: (p) => `Носій прав "${p.attribute}" (${p.field}) не може бути лінивим`,
    hint: {
      en: 'The client rights evaluator reads the carrier from list rows, and a list read omits a lazy attribute: remove load: "lazy".',
      uk: 'Клієнтський обчислювач прав читає носій зі списочних рядків, а списочне читання лінивого атрибута не віддає: приберіть load: "lazy".',
    },
  },
  "rights.register-access-dimension": {
    en: (p) =>
      `Access mapping "${p.attribute}" of a register is not a register dimension`,
    uk: (p) => `Мапінг доступу "${p.attribute}" регістра не є виміром регістра`,
    hint: {
      en: "A register is read by its dimensions in the movements and the totals alike, so an access mapping names a dimension of the register itself, not a resource, an attribute or a path.",
      uk: "Регістр читається за вимірами і в рухах, і в підсумках, тож мапінг доступу називає вимір самого регістра, а не ресурс, реквізит чи шлях.",
    },
  },
  "rights.dimension-name-reserved": {
    en: (p) => `Access dimension name "${p.name}" is reserved`,
    uk: (p) => `Ім'я виміру доступу "${p.name}" зарезервоване`,
    hint: {
      en: "A rights read policy is named after the dimension next to the extent forms any, own and in_<container>; choose a name that is not any or own and does not start with own or in.",
      uk: "Політику прав читання названо за виміром поруч із формами обсягу any, own та in_<контейнер>; оберіть ім'я, що не є any чи own і не починається з own чи in.",
    },
  },
  "rights.container-target": {
    en: (p) =>
      p.role !== undefined
        ? `Role "${p.role}" is assigned on "${p.name}", which is not a rights container`
        : p.source === undefined
          ? `Container binding "${p.attribute}" references "${p.name}", which is neither a rights container nor bound to one`
          : `Assignment source "${p.source}" is assigned on "${p.name}", which is not a rights container`,
    uk: (p) =>
      p.role !== undefined
        ? `Роль "${p.role}" має рівень "${p.name}", який не є контейнером прав`
        : p.source === undefined
          ? `Прив'язка до контейнера "${p.attribute}" посилається на "${p.name}", який не є контейнером прав і не прив'язаний до нього`
          : `Джерело призначень "${p.source}" має рівень "${p.name}", який не є контейнером прав`,
    hint: {
      en: (p) =>
        p.attribute !== undefined
          ? "Set rightsContainer: true on the target catalog, give the target its own containerBinding, or name another attribute."
          : "Set rightsContainer: true on the target catalog or name another catalog.",
      uk: (p) =>
        p.attribute !== undefined
          ? "Задайте rightsContainer: true на довіднику-цілі, дайте цілі власний containerBinding або назвіть інший реквізит."
          : "Задайте rightsContainer: true на довіднику-цілі або назвіть інший довідник.",
    },
  },
  "rights.container-self": {
    en: (p) =>
      `Container "${p.name}" is bound to itself through "${p.attribute}"`,
    uk: (p) =>
      `Контейнер "${p.name}" прив'язаний сам до себе через "${p.attribute}"`,
    hint: {
      en: "A container is the top of its own level: bind it to nothing, or to another container.",
      uk: "Контейнер — вершина власного рівня: не прив'язуйте його або прив'яжіть до іншого контейнера.",
    },
  },
  "rights.container-binding-cycle": {
    en: (p) =>
      `The binding chain of "${p.name}" through container binding "${p.attribute}" returns to "${p.name}" itself`,
    uk: (p) =>
      `Ланцюжок прив'язок об'єкта "${p.name}" через прив'язку до контейнера "${p.attribute}" повертається до самого "${p.name}"`,
    hint: {
      en: "Break the cycle: remove or redirect one binding of the chain, including a binding of a rights container, so that no object is bound back into it. A hierarchy parent is not a binding.",
      uk: "Розірвіть цикл: приберіть чи змініть одну прив'язку ланцюжка, зокрема прив'язку контейнера прав, щоб жоден об'єкт не був прив'язаний назад у нього. Батько ієрархії — не прив'язка.",
    },
  },
  "rights.dimension-unknown": {
    en: (p) =>
      `Access dimension "${p.dimension}" is not declared in the project`,
    uk: (p) => `Вимір доступу "${p.dimension}" не оголошено в проєкті`,
    hint: {
      en: "Declare the dimension in accessDimensions of project.meta.json or name a declared one.",
      uk: "Оголосіть вимір в accessDimensions файлу project.meta.json або назвіть оголошений.",
    },
  },
  "rights.dimension-target": {
    en: (p) =>
      p.reason === "kind"
        ? `Target of access dimension "${p.dimension}" is not a catalog`
        : `Target of access dimension "${p.dimension}" is not scoped, but the project has scope kinds`,
    uk: (p) =>
      p.reason === "kind"
        ? `Ціль виміру доступу "${p.dimension}" — не довідник`
        : `Ціль виміру доступу "${p.dimension}" не скоуплена, а в проєкті є види скоупу`,
    hint: {
      en: "The values of a dimension are rows of a catalog; in a project with scope kinds the catalog is scoped, so values of one tenant never open rows of another.",
      uk: "Значення виміру — рядки довідника; у проєкті з видами скоупу довідник скоуплений, щоб значення одного тенанта не відкривали рядків іншого.",
    },
  },
  "rights.dimension-relation": {
    en: (p) =>
      p.reason === "unknown"
        ? `Relation object of access dimension "${p.dimension}" has no field "${p.name}" (${p.field})`
        : p.reason === "table"
          ? `Relation object of access dimension "${p.dimension}" has no table`
          : p.reason === "scope"
            ? `Relation object of access dimension "${p.dimension}" is not in the scope kind of the dimension target`
            : p.field === "subject"
              ? `Subject of access dimension "${p.dimension}" references neither the users catalog nor the membership catalog of the target's scope kind`
              : `Value of access dimension "${p.dimension}" does not reference the dimension target`,
    uk: (p) =>
      p.reason === "unknown"
        ? `Об'єкт зв'язку виміру доступу "${p.dimension}" не має поля "${p.name}" (${p.field})`
        : p.reason === "table"
          ? `Об'єкт зв'язку виміру доступу "${p.dimension}" не має таблиці`
          : p.reason === "scope"
            ? `Об'єкт зв'язку виміру доступу "${p.dimension}" не у виді скоупу цілі виміру`
            : p.field === "subject"
              ? `Суб'єкт виміру доступу "${p.dimension}" не посилається ні на «Користувачі», ні на довідник членства виду скоупу цілі`
              : `Значення виміру доступу "${p.dimension}" не посилається на ціль виміру`,
    hint: {
      en: "A relation row links a user (or a member) to a value: subject is a single Ref to users or to the membership catalog, value is a single Ref to the target, both in the target's scope kind.",
      uk: "Рядок зв'язку пов'язує користувача (чи учасника) зі значенням: subject — одиночний Ref на «Користувачі» чи на довідник членства, value — одиночний Ref на ціль, обидва у виді скоупу цілі.",
    },
  },
  "rights.access-target": {
    en: (p) =>
      `Access carrier "${p.attribute}" does not reference the target of dimension "${p.dimension}"`,
    uk: (p) =>
      `Носій доступу "${p.attribute}" не посилається на ціль виміру "${p.dimension}"`,
    hint: {
      en: "Name an attribute (or a path) whose last reference is to the value catalog of the dimension.",
      uk: "Назвіть реквізит (чи шлях), чиє кінцеве посилання — на довідник значень виміру.",
    },
  },
  "rights.access-duplicate": {
    en: (p) => `Access dimension "${p.dimension}" is mapped more than once`,
    uk: (p) => `Вимір доступу "${p.dimension}" зіставлено більше одного разу`,
    hint: {
      en: "A grant restricts a row by one carrier per dimension; keep one mapping.",
      uk: "Грант обмежує рядок одним носієм на вимір; лишіть один мапінг.",
    },
  },
  "rights.dimension-function-missing": {
    en: (p) =>
      `Values function ${p.function}() of access dimension "${p.dimension}" is not defined in any .sql file`,
    uk: (p) =>
      `Функція значень ${p.function}() виміру доступу "${p.dimension}" не визначена в жодному файлі .sql`,
    hint: {
      en: `Add 'CREATE FUNCTION <schema>.<name>() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS} ...' to a .sql file.`,
      uk: `Додайте 'CREATE FUNCTION <схема>.<ім'я>() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS} ...' до файлу .sql.`,
    },
  },
  "rights.dimension-function-signature": {
    en: (p) =>
      p.reason === undefined
        ? `Values function ${p.function}() of access dimension "${p.dimension}" has the wrong signature: ${p.problem}`
        : `${p.function} in the values of access dimension "${p.dimension}" is outside the closed form: ${SET_FUNCTION_REASON[String(p.reason)]?.en ?? p.reason}`,
    uk: (p) =>
      p.reason === undefined
        ? `Функція значень ${p.function}() виміру доступу "${p.dimension}" має хибну сигнатуру: ${p.problem}`
        : `${p.function} у значеннях виміру доступу "${p.dimension}" — поза закритою формою: ${SET_FUNCTION_REASON[String(p.reason)]?.uk ?? p.reason}`,
    hint: {
      en: `The values function takes no arguments, returns SETOF uuid and is LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS}; its body and every function it calls are judged as query functions (sql.head-not-allowed).`,
      uk: `Функція значень не приймає аргументів, повертає SETOF uuid і є LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED_SETTINGS}; її тіло й кожна функція, яку вона кличе, судяться як функції-запити (sql.head-not-allowed).`,
    },
  },
  "rights.dimension-function-reads-rights": {
    en: (p) =>
      `Values of access dimension "${p.dimension}" read the rights table ${p.object}: ${p.chain}`,
    uk: (p) =>
      `Значення виміру доступу "${p.dimension}" читають таблицю прав ${p.object}: ${p.chain}`,
    hint: {
      en: "Rights checks call the values function, so it must not read rights itself: the set of dimension values cannot depend on a grant. Read the tables of the application instead of the system rights catalogs.",
      uk: "Перевірка прав кличе функцію значень, тож сама вона прав не читає: множина значень виміру не може залежати від гранту. Читайте таблиці застосунку, а не системні довідники прав.",
    },
  },
  "rights.source-table": {
    en: (p) => `Table of source "${p.source}" is not an adopted table`,
    uk: (p) => `Таблиця джерела "${p.source}" — не прийнята таблиця`,
    hint: {
      en: "A source names a CustomTable; a membership catalog declares membership itself.",
      uk: "Джерело називає CustomTable; довідник членства оголошує членство сам.",
    },
  },
  "rights.source-forced-rls": {
    en: (p) =>
      `Table ${p.table} of source "${p.source}" forces row level security`,
    uk: (p) =>
      `Таблиця ${p.table} джерела "${p.source}" примусово вмикає безпеку рядків`,
    hint: {
      en: "Rights functions are SECURITY DEFINER and would pass through the table policies: drop rowLevelSecurity: forced.",
      uk: "Функції прав — SECURITY DEFINER і проходили б політики таблиці: приберіть rowLevelSecurity: forced.",
    },
  },
  "rights.source-member-key": {
    en: (p) =>
      `Table ${p.table} of membership source "${p.source}" has no single-column uuid key`,
    uk: (p) =>
      `Таблиця ${p.table} джерела членства "${p.source}" не має одноколонкового uuid-ключа`,
    hint: {
      en: "The member of a membership source is the table key: declare a primary key of one UUID column in the CustomTable metadata.",
      uk: "Учасник джерела членства — ключ таблиці: оголосіть у метаданих CustomTable первинний ключ з однієї колонки UUID.",
    },
  },
  "rights.source-member-unique": {
    en: (p) =>
      `Table ${p.table} of membership source "${p.source}" has no UNIQUE (scope, id) for the subject of the rights catalogs`,
    uk: (p) =>
      `Таблиця ${p.table} джерела членства "${p.source}" не має UNIQUE (скоуп, id) для суб'єкта довідників прав`,
    hint: {
      en: "The subject of the rights catalogs of the scope kind refers to the table by a composite foreign key within the scope: add a unique constraint over the scope column and the key to the CustomTable metadata (uniques).",
      uk: "Суб'єкт довідників прав виду посилається на таблицю складеним зовнішнім ключем у межах скоупу: додайте в метадані CustomTable (uniques) унікальне обмеження над колонкою скоупу й ключем.",
    },
  },
  "rights.source-column-type": {
    en: (p) =>
      `Column ${p.column} of source "${p.source}" must be of type ${p.expected}`,
    uk: (p) =>
      `Колонка ${p.column} джерела "${p.source}" мусить мати тип ${p.expected}`,
    hint: {
      en: "Rights functions compare scope, user, member and container columns as uuid, read the active column as boolean, the role key column as text and a role reference column as uuid: map a column of that type.",
      uk: "Функції прав порівнюють колонки скоупу, користувача, учасника й контейнера як uuid, читають колонку активності як boolean, колонку ключа ролі — як текст, а колонку посилання на роль — як uuid: зіставте колонку такого типу.",
    },
  },
  "rights.source-where": {
    en: (p) =>
      p.reason === "shared"
        ? `Assignment source "${p.source}" shares its table with another assignment source, and their where conditions do not exclude each other`
        : p.reason === "type"
          ? `Condition on column ${p.column} of source "${p.source}" compares a column that is not text, uuid, boolean or integer`
          : `Condition on column ${p.column} of source "${p.source}" has a literal that does not fit the column type`,
    uk: (p) =>
      p.reason === "shared"
        ? `Джерело призначень "${p.source}" ділить таблицю з іншим джерелом призначень, і їхні умови where не виключають одна одну`
        : p.reason === "type"
          ? `Умова на колонку ${p.column} джерела "${p.source}" порівнює колонку не текстову, не uuid, не логічну й не цілу`
          : `Умова на колонку ${p.column} джерела "${p.source}" має літерал, що не відповідає типу колонки`,
    hint: {
      en: (p) => hintOf(SOURCE_WHERE_HINTS, p, "literal").en,
      uk: (p) => hintOf(SOURCE_WHERE_HINTS, p, "literal").uk,
    },
  },
  "rights.source-role-key": {
    en: (p) =>
      p.reason === "primaryKey"
        ? `Role table ${p.table} of assignment source "${p.source}" has no single-column uuid key`
        : `Role key of assignment source "${p.source}" is not unique in role table ${p.table}, and the role has no where condition`,
    uk: (p) =>
      p.reason === "primaryKey"
        ? `Таблиця ролей ${p.table} джерела призначень "${p.source}" не має одноколонкового uuid-ключа`
        : `Ключ ролі джерела призначень "${p.source}" не унікальний у таблиці ролей ${p.table}, а роль не має умови where`,
    hint: {
      en: (p) => hintOf(SOURCE_ROLE_KEY_HINTS, p, "ambiguous").en,
      uk: (p) => hintOf(SOURCE_ROLE_KEY_HINTS, p, "ambiguous").uk,
    },
  },
  "rights.source-scope-column": {
    en: (p) => {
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
    uk: (p) => {
      switch (p.reason) {
        case "scope":
          return `Таблиця джерела "${p.source}" не скоуплена видом скоупу джерела`
        case "level":
          return `Джерело призначень "${p.source}" задає columns.scope, а його рівень — не вид скоупу`
        case "missing":
          return `Джерело призначень "${p.source}" рівня скоупу не називає колонки скоупу рядка, а його таблиця не має scopeColumn`
        case "rootForeignKey":
          return `Колонка скоупу "${p.column}" джерела "${p.source}" має бути єдиною колонкою зовнішнього ключа на ключ кореня виду скоупу "${p.scope}"`
        case "rootKey":
          return `Колонка скоупу "${p.column}" джерела "${p.source}" має бути ключем її таблиці — кореня виду скоупу "${p.scope}"`
        default:
          return `Колонка скоупу джерела "${p.source}" — не скоуп-колонка його таблиці`
      }
    },
    hint: {
      en: (p) => hintOf(SOURCE_SCOPE_HINTS, p, "column").en,
      uk: (p) => hintOf(SOURCE_SCOPE_HINTS, p, "column").uk,
    },
  },
  "rights.membership-source-duplicate": {
    en: (p) => `Scope kind "${p.scopeKind}" already has a membership`,
    uk: (p) => `Вид скоупу "${p.scopeKind}" уже має членство`,
    hint: {
      en: "A scope kind has one membership: a membership catalog or one membership source.",
      uk: "Вид скоупу має одне членство: довідник членства або одне джерело членства.",
    },
  },
  "rights.source-container-column": {
    en: (p) =>
      p.reason === "missing"
        ? `Assignment source "${p.source}" is assigned on a container but names no container column`
        : `Assignment source "${p.source}" names a container column, but its level is not a container`,
    uk: (p) =>
      p.reason === "missing"
        ? `Джерело призначень "${p.source}" має рівень контейнера, але не називає колонки контейнера`
        : `Джерело призначень "${p.source}" називає колонку контейнера, а його рівень — не контейнер`,
    hint: {
      en: "columns.container is required on the container level and only there.",
      uk: "columns.container обов'язкова на контейнерному рівні й лише там.",
    },
  },
  "rights.scope-kind-unknown": {
    en: (p) => `Scope kind "${p.scopeKind}" is not declared in the project`,
    uk: (p) => `Вид скоупу "${p.scopeKind}" не оголошено в проєкті`,
    hint: {
      en: "Name a scope kind from scopeKinds of project.meta.json.",
      uk: "Назвіть вид скоупу з scopeKinds файлу project.meta.json.",
    },
  },
  "rights.users-missing": {
    en: () =>
      "The project declares rights but has neither the users catalog nor a membership source",
    uk: () =>
      "Проєкт оголошує права, але не має ні довідника «Користувачі», ні джерела членства",
    hint: {
      en: "Declare a catalog with role: users, or an adopted membership source on a provider where the user id is the session subject.",
      uk: "Оголосіть довідник з role: users або прийняте джерело членства на провайдері, де id користувача — суб'єкт сесії.",
    },
  },
  "rights.public-read-forbidden": {
    en: (p) =>
      `publicRead on "${p.object}" would open ${peopleRows(p.holds, "en")} of every tenant to guests and every user`,
    uk: (p) =>
      `publicRead на "${p.object}" відкрив би гостям і кожному користувачу ${peopleRows(p.holds, "uk")} всіх тенантів`,
    hint: {
      en: "Drop publicRead: rows of people and their rights are read through roles. For public profiles declare a separate catalog with the public fields and a reference to the users catalog.",
      uk: "Приберіть publicRead: рядки людей і їхніх прав читають через ролі. Для публічних профілів оголосіть окремий довідник з публічними полями й посиланням на «Користувачі».",
    },
  },
  "rights.public-read-published-kind": {
    en: (p) =>
      `publicRead with published on "${p.object}" needs a kind whose rows are written by commands: the publish and unpublish actions are commands`,
    uk: (p) =>
      `publicRead з published на "${p.object}" потребує виду, рядки якого пишуть команди: дії publish і unpublish — команди`,
    hint: {
      en: "Use the string form of publicRead, or move the published rows to a catalog.",
      uk: "Використайте рядкову форму publicRead або винесіть опубліковані рядки в довідник.",
    },
  },
  "rights.public-read-published-immutable": {
    en: (p) =>
      `publicRead with published on "${p.object}" is not allowed for this kind: the publish and unpublish actions would change the header of an immutable (posted) object`,
    uk: (p) =>
      `publicRead з published на "${p.object}" не дозволено для цього виду: дії publish і unpublish змінювали б шапку незмінного (проведеного) об'єкта`,
    hint: {
      en: "Use the string form of publicRead, or move the published rows to a catalog.",
      uk: "Використайте рядкову форму publicRead або винесіть опубліковані рядки в довідник.",
    },
  },
  "rights.public-read-published-rights": {
    en: (p) =>
      `publicRead with published on "${p.object}" needs the rights functions of the project: a draft row is shown by the rights, not by the condition`,
    uk: (p) =>
      `publicRead з published на "${p.object}" потребує функцій прав проєкту: чернетку показують права, а не умова`,
    hint: {
      en: "Declare a role and the users catalog (or a membership source), or use the string form of publicRead.",
      uk: "Оголосіть роль і довідник «Користувачі» (або джерело членства) або використайте рядкову форму publicRead.",
    },
  },
  "rights.public-read-published-read": {
    en: (p) =>
      `publicRead with published on "${p.object}" needs the object to have a rights contract with the read action`,
    uk: (p) =>
      `publicRead з published на "${p.object}" потребує, щоб об'єкт мав контракт прав з дією read`,
    hint: {
      en: "Use the string form of publicRead.",
      uk: "Використайте рядкову форму publicRead.",
    },
  },
  "rights.include-target": {
    en: (p) =>
      `include names ${p.kind} "${p.name}", but only a rights set can be included`,
    uk: (p) =>
      `include називає ${p.kind} "${p.name}", але включити можна лише набір прав`,
    hint: {
      en: "Move the shared grants into a RightsSet and include it in both roles.",
      uk: "Винесіть спільні гранти в RightsSet і включіть його в обидві ролі.",
    },
  },
  "rights.include-cycle": {
    en: (p) => `Rights sets include each other in a cycle: ${p.chain}`,
    uk: (p) => `Набори прав включають одне одного по колу: ${p.chain}`,
    hint: {
      en: "Remove one include of the chain.",
      uk: "Приберіть одне включення ланцюжка.",
    },
  },
  "rights.scope-without-membership": {
    en: (p) =>
      p.container === undefined
        ? `The role is assigned on scope kind "${p.scopeKind}", which has no membership`
        : `Container ${p.container} lives in scope kind "${p.scopeKind}", which has no membership`,
    uk: (p) =>
      p.container === undefined
        ? `Роль має рівень виду скоупу "${p.scopeKind}", у якого немає членства`
        : `Контейнер ${p.container} у виді скоупу "${p.scopeKind}" без членства`,
    hint: {
      en: "Declare a membership catalog of the scope kind or an adopted membership source; a scope role is assigned to members.",
      uk: "Оголосіть довідник членства виду скоупу чи прийняте джерело членства: роль рівня скоупу призначають учаснику.",
    },
  },
  "rights.full-access-level": {
    en: (p) =>
      p.level === "container"
        ? "fullAccess is not allowed on a container role"
        : "fullAccess is not allowed on a role of every user",
    uk: (p) =>
      p.level === "container"
        ? "fullAccess не дозволено на контейнерній ролі"
        : "fullAccess не дозволено на ролі кожного користувача",
    hint: {
      en: "Full access belongs to a global or a scope role; list the grants of this role instead.",
      uk: "Повні права — властивість глобальної ролі чи ролі рівня скоупу; перелічіть гранти цієї ролі.",
    },
  },
  "rights.full-access-deny": {
    en: (p) =>
      `Role ${p.role} has fullAccess, so its deny cannot narrow it: full access is expanded after the denials`,
    uk: (p) =>
      `Роль ${p.role} має fullAccess, тож її deny не може його звузити: повні права розгортаються після заборон`,
    hint: {
      en: "Remove fullAccess and list the grants of the role, or remove the deny if the role should keep the right; a denied right that comes from an included set (create of a scope root) goes away only with that set or its grant. To narrow full access for some users only, assign them a custom role of this archetype whose delta denies the right.",
      uk: "Приберіть fullAccess і перелічіть гранти ролі або приберіть deny, якщо право має лишитися; право з включеного набору (create кореня скоупу) зникає лише разом із цим набором чи його грантом. Щоб звузити повні права лише частині користувачів, призначте їм кастомну роль цього архетипу, чия дельта забороняє право.",
    },
  },
  "rights.root-creator-level": {
    en: (p) =>
      p.level === "global"
        ? "rootCreator is allowed on a scope role only, not on a global role"
        : p.level === "container"
          ? "rootCreator is allowed on a scope role only, not on a container role"
          : "rootCreator is allowed on a scope role only, not on a role of every user",
    uk: (p) =>
      p.level === "global"
        ? "rootCreator дозволено лише на ролі рівня скоупу, а не на глобальній ролі"
        : p.level === "container"
          ? "rootCreator дозволено лише на ролі рівня скоупу, а не на контейнерній ролі"
          : "rootCreator дозволено лише на ролі рівня скоупу, а не на ролі кожного користувача",
    hint: {
      en: "The creator of a scope root gets a role of that scope kind; assign other levels explicitly.",
      uk: "Творець кореня скоупу отримує роль цього виду скоупу; інші рівні призначайте явно.",
    },
  },
  "rights.root-creator-duplicate": {
    en: (p) =>
      `Scope kind "${p.scopeKind}" already has a root creator role in ${p.firstFile}`,
    uk: (p) =>
      `Вид скоупу "${p.scopeKind}" уже має роль творця кореня в ${p.firstFile}`,
    hint: {
      en: "Keep rootCreator on one role of the scope kind.",
      uk: "Залиште rootCreator на одній ролі виду скоупу.",
    },
  },
  "rights.root-creator-membership": {
    en: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role but no membership catalog: the creator's member row is written to a catalog with membership, not to an adopted table`,
    uk: (p) =>
      `Вид скоупу "${p.scopeKind}" має роль творця кореня, але не має довідника членства: рядок учасника творця пишеться в довідник з membership, а не в прийняту таблицю`,
    hint: {
      en: "Declare a membership catalog of the scope kind, or remove rootCreator and create roots as an operator.",
      uk: "Оголосіть довідник членства виду скоупу або приберіть rootCreator і створюйте корені як оператор.",
    },
  },
  "rights.root-creator-set-function": {
    en: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role but a verbatim set function: the creator would not see the new tenant until the function returns it`,
    uk: (p) =>
      `Вид скоупу "${p.scopeKind}" має роль творця кореня, але дослівну функцію множини: творець не бачив би нового тенанта, доки функція його не поверне`,
    hint: {
      en: 'Use setFunction "membership" on the scope kind, or remove rootCreator and create roots as an operator.',
      uk: 'Задайте виду скоупу setFunction "membership" або приберіть rootCreator і створюйте корені як оператор.',
    },
  },
  "rights.root-creator-assignments": {
    en: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role but no role assignments catalog of its level: the creator's role is assigned in that catalog, not in an adopted source`,
    uk: (p) =>
      `Вид скоупу "${p.scopeKind}" має роль творця кореня, але не має довідника призначень ролей свого рівня: роль творцю призначається в ньому, а не в прийнятому джерелі`,
    hint: {
      en: "Declare the role assignments catalog of the scope kind, or remove rootCreator.",
      uk: "Оголосіть довідник призначень ролей виду скоупу або приберіть rootCreator.",
    },
  },
  "rights.root-creator-assignment-required": {
    en: (p) =>
      `Scope kind "${p.scopeKind}" has a root creator role, but attribute ${p.attribute} of ${p.catalog} is required and has no default: the creator's assignment is inserted with the key, scope, subject and archetype only`,
    uk: (p) =>
      `Вид скоупу "${p.scopeKind}" має роль творця кореня, але реквізит ${p.attribute} довідника ${p.catalog} обов'язковий і не має значення за замовчуванням: призначення творця вставляється лише з ключем, скоупом, суб'єктом і архетипом`,
    hint: {
      en: "Make the attribute optional or give it a defaultValue.",
      uk: "Зробіть реквізит необов'язковим або задайте йому defaultValue.",
    },
  },
  "rights.root-creator-subscription": {
    en: (p) =>
      `A write subscription on ${p.source} of scope kind "${p.scopeKind}" fires when a root creator gets the member row and the role, which the platform writes as the owner`,
    uk: (p) =>
      `Підписка запису на ${p.source} виду скоупу "${p.scopeKind}" спрацьовує, коли творець кореня отримує рядок учасника й роль, які платформа пише від імені власника`,
    hint: {
      en: "Move the logic into a command hook of the catalog: it sees the creator's member row before the write.",
      uk: "Перенесіть логіку в хук команди довідника: він бачить рядок учасника творця до запису.",
    },
  },
  "rights.platform-action": {
    en: (p) =>
      `Action ${p.action} is a platform action: only a platform function performs it, so no grant, deny or selector may name it`,
    uk: (p) =>
      `Дія ${p.action} — платформна: її виконує лише функція платформи, тож жоден грант, deny чи селектор не може її називати`,
    hint: {
      en: "Remove the action from the entry; a platform action needs no grant.",
      uk: "Приберіть дію із запису: платформна дія гранту не потребує.",
    },
  },
  "rights.invitations-unused": {
    en: () =>
      "Invitations are declared, but no scope kind has a membership catalog and system role assignments of its level without adopted sources: no catalog can issue them",
    uk: () =>
      "Запрошення оголошено, але жоден вид скоупу не має довідника членства й системних «Призначень ролей» свого рівня без прийнятих джерел: видавати їх нема на чому",
    hint: {
      en: "Remove invitations from the project, or give a scope kind a membership catalog and system role assignments.",
      uk: "Приберіть invitations із проєкту або дайте виду скоупу довідник членства й системні «Призначення ролей».",
    },
  },
  "rights.invitation-set-function": {
    en: (p) =>
      `Scope kind "${p.scopeKind}" carries invitations but has a verbatim set function: acceptance re-judges the issuer, and an application set function computes only the current user's tenants, so it cannot be evaluated for the issuer`,
    uk: (p) =>
      `Вид скоупу "${p.scopeKind}" має запрошення, але дослівну функцію множини: прийняття заново судить видавця, а функція множини застосунку обчислює тенанти лише поточного користувача, тож для видавця її не обчислити`,
    hint: {
      en: 'Use setFunction "membership" on the scope kind, or remove invitations from the project.',
      uk: 'Задайте виду скоупу setFunction "membership" або приберіть invitations із проєкту.',
    },
  },
  "rights.invitation-issuer-dimension": {
    en: (p) =>
      `Role ${p.role} has update on ${p.catalog} through access dimension "${p.dimension}", whose values come from a function: acceptance re-judges the issuer and cannot evaluate that function for another user, so it refuses an invitation whose issuer has update only through this dimension`,
    uk: (p) =>
      `Роль ${p.role} має update на ${p.catalog} через вимір доступу "${p.dimension}", значення якого дає функція: прийняття заново судить видавця й не обчислює цю функцію для іншого користувача, тож відмовляє запрошенню, чий видавець має update лише через цей вимір`,
    hint: {
      en: "Issue invitations from a role with update on the any extent, or take the dimension values from a relation catalog.",
      uk: "Видавайте запрошення роллю з update в обсязі any або беріть значення виміру з довідника зв'язку.",
    },
  },
  "rights.invitation-subscription": {
    en: (p) =>
      `A write subscription on ${p.source} of scope kind "${p.scopeKind}" fires on the update that accepts an invitation, which the platform writes as the owner`,
    uk: (p) =>
      `Підписка запису на ${p.source} виду скоупу "${p.scopeKind}" спрацьовує на оновленні, що приймає запрошення, яке платформа пише від імені власника`,
    hint: {
      en: "Move the logic into a command hook of the catalog.",
      uk: "Перенесіть логіку в хук команди довідника.",
    },
  },
  "principals.users-required": {
    en: () =>
      "Principals are declared, but the project has no Users catalog: a service user is a row of Users",
    uk: () =>
      "Принципалів оголошено, але проєкт не має довідника «Користувачі»: службовий користувач — рядок «Користувачів»",
    hint: {
      en: 'Add a catalog with role "users", or remove principals from the project.',
      uk: 'Додайте довідник з роллю "users" або приберіть principals із проєкту.',
    },
  },
  "principals.rights-required": {
    en: () =>
      "Principals are declared, but the project has no role assignments: a service user gets its rights only from role assignments",
    uk: () =>
      "Принципалів оголошено, але проєкт не має призначень ролей: службовий користувач отримує права лише з призначень ролей",
    hint: {
      en: "Declare roles with system role assignments catalogs, or remove principals from the project.",
      uk: "Оголосіть ролі із системними довідниками «Призначення ролей» або приберіть principals із проєкту.",
    },
  },
  "rights.root-create-author": {
    en: (p) =>
      `Create on scope root ${p.object} with the own extent needs createdBy ownership: the new root has no other owner yet`,
    uk: (p) =>
      `Create на корені скоупу ${p.object} з обсягом own потребує власності createdBy: іншого власника новий корінь ще не має`,
    hint: {
      en: 'Set trackAuthor on the root and list "createdBy" in its ownership, or grant create on the any extent.',
      uk: 'Увімкніть trackAuthor на корені й додайте "createdBy" до його ownership або дайте create з обсягом any.',
    },
  },
  "rights.root-creator-no-admin": {
    en: (p) =>
      `Root creator role ${p.role} of scope kind "${p.scopeKind}" has neither fullAccess nor administerRights on the rights catalogs of its level: the creator cannot assign roles in the new tenant`,
    uk: (p) =>
      `Роль творця кореня ${p.role} виду скоупу "${p.scopeKind}" не має ні fullAccess, ні administerRights на довідниках прав свого рівня: творець не зможе призначати ролі в новому тенанті`,
    hint: {
      en: "Give the role fullAccess or administerRights on the role assignments of its scope kind.",
      uk: "Дайте ролі fullAccess або administerRights на призначеннях ролей її виду скоупу.",
    },
  },
  "rights.root-creator-unreachable": {
    en: (p) =>
      `Root creator role ${p.role} of scope kind "${p.scopeKind}" is unreachable: no command creates the root ${p.root}, so no tenant creation assigns the role`,
    uk: (p) =>
      `Роль творця кореня ${p.role} виду скоупу "${p.scopeKind}" недосяжна: корінь ${p.root} не створює жодна команда, тож жодне створення тенанта не призначить цю роль`,
    hint: {
      en: "Remove rootCreator and assign the first role with the operator tool, or make another catalog the root of the scope kind.",
      uk: "Приберіть rootCreator і призначайте першу роль інструментом оператора або зробіть коренем виду скоупу інший довідник.",
    },
  },
  "rights.source-unknown": {
    en: (p) => `Assignment source "${p.source}" is not declared in the project`,
    uk: (p) => `Джерело призначень "${p.source}" не оголошено в проєкті`,
    hint: {
      en: "Name a source from assignmentSources of project.meta.json.",
      uk: "Назвіть джерело з assignmentSources файлу project.meta.json.",
    },
  },
  "rights.source-key-level": {
    en: (p) =>
      `Assignment source "${p.source}" assigns on another level than the role`,
    uk: (p) =>
      `Джерело призначень "${p.source}" призначає на іншому рівні, ніж роль`,
    hint: {
      en: "Key the role in a source of its own level; a role of every user needs no source.",
      uk: "Задайте ключ ролі в джерелі її рівня; ролі кожного користувача джерело не потрібне.",
    },
  },
  "rights.source-key-duplicate": {
    en: (p) =>
      `Key "${p.key}" of assignment source "${p.source}" already names a role in ${p.firstFile}`,
    uk: (p) =>
      `Ключ "${p.key}" джерела призначень "${p.source}" уже називає роль у ${p.firstFile}`,
    hint: {
      en: "Give each role its own key in the source.",
      uk: "Дайте кожній ролі власний ключ у джерелі.",
    },
  },
  "rights.grant-level": {
    en: (p) =>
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
    uk: (p) =>
      p.extent !== undefined
        ? `Роль кожного користувача ${p.role} не може давати з обсягом ${p.extent}: вона покриває нескоуплені об'єкти лише з обсягом own чи виміру`
        : p.root !== undefined
          ? `Роль ${p.role} не може дати "${p.action}" на корені скоупу ${p.object}: create кореня скоупу дає лише явний грант глобальної ролі чи ролі кожного користувача з обсягом any чи own, а решту дій — роль його виду скоупу`
          : p.level === "scope"
            ? `Роль рівня скоупу ${p.role} не може дати "${p.action}" на ${p.object}: вона покриває об'єкти свого виду скоупу, а нескоуплені лише читає`
            : p.level === "global"
              ? `Глобальна роль ${p.role} не може дати "${p.action}" на ${p.object}: у проєкті з видами скоупу вона покриває лише нескоуплені об'єкти`
              : p.level === "container"
                ? `Контейнерна роль ${p.role} не може дати "${p.action}" на ${p.object}: об'єкт не прив'язаний до контейнера ролі`
                : `Роль кожного користувача ${p.role} не може дати "${p.action}" на ${p.object}: вона покриває лише нескоуплені об'єкти`,
    hint: {
      en: "Grant the action on a role of the level that covers the object, or use the own or a dimension extent for every user.",
      uk: "Дайте дію на ролі того рівня, який покриває об'єкт, а кожному користувачу — з обсягом own чи виміру.",
    },
  },
  "rights.extent-unsupported": {
    en: (p) =>
      p.roleExtents !== undefined
        ? `${p.object} has no extent "${p.extent}": its catalog role fixes the extents to ${p.roleExtents}`
        : p.extent === "own"
          ? `${p.object} has no ownership, so it has no own extent`
          : `${p.object} has no mapping to access dimension "${p.extent}"`,
    uk: (p) =>
      p.roleExtents !== undefined
        ? `${p.object} не має обсягу "${p.extent}": роль довідника задає обсяги ${p.roleExtents}`
        : p.extent === "own"
          ? `${p.object} не має власності, тож не має обсягу own`
          : `${p.object} не має мапінгу на вимір доступу "${p.extent}"`,
    hint: {
      en: (p) =>
        p.roleExtents !== undefined
          ? `Set extent of the entry to ${p.roleExtents}.`
          : "Declare ownership or an access mapping on the object, or grant another extent.",
      uk: (p) =>
        p.roleExtents !== undefined
          ? `Задайте extent запису: ${p.roleExtents}.`
          : "Оголосіть власність чи мапінг access на об'єкті або дайте інший обсяг.",
    },
  },
  "rights.role-grant-missing": {
    en: (p) =>
      `Roles of the everyUser level do not grant ${p.actions} with extent ${p.extent} on ${p.object}, so users cannot work with their own rows`,
    uk: (p) =>
      `Ролі рівня everyUser не дають ${p.actions} з обсягом ${p.extent} на ${p.object}, тож користувачі не можуть працювати зі своїми рядками`,
    hint: {
      en: (p) =>
        `A catalog with role ${p.role} needs this grant after deny is applied: the platform gives no rights by itself. Remove a deny of these actions, and add to grants of a Role with assignedOn everyUser: ${p.entry}`,
      uk: (p) =>
        `Довідник із роллю ${p.role} потребує цього гранту після застосування deny: платформа сама прав не дає. Приберіть deny на ці дії й додайте в grants ролі (Role) з assignedOn everyUser: ${p.entry}`,
    },
  },
  "rights.requires-missing": {
    en: (p) =>
      `"${p.action}" on ${p.object} with extent ${p.extent} requires "${p.requires}", which role ${p.role} does not grant with that extent or any`,
    uk: (p) =>
      `"${p.action}" на ${p.object} з обсягом ${p.extent} вимагає "${p.requires}", якої роль ${p.role} не дає з тим самим обсягом чи any`,
    hint: {
      en: (p) =>
        `Grant the required action too, or deny the action that requires it. If the role itself denies the required action, a grant does not bring it back: remove that deny instead.${p.kernel === "recordSet" ? " A deny of read or write also removes append unless the role grants append itself in a grant that lists the objects." : ""}`,
      uk: (p) =>
        `Дайте й потрібну дію або заберіть дію, яка її вимагає. Якщо потрібну дію забороняє сама роль, грант її не поверне: приберіть цю заборону.${p.kernel === "recordSet" ? " Заборона read чи write знімає й append, якщо роль не дає append сама в гранті з переліком об'єктів." : ""}`,
    },
  },
  "rights.custom-table-no-contract": {
    en: (p) =>
      `Adopted table ${p.object} has no rights contract yet and cannot be granted`,
    uk: (p) =>
      `Прийнята таблиця ${p.object} ще не має контракту прав, тож її не можна дати в гранті`,
    hint: {
      en: "Rights of adopted tables are not designed yet; promote the table into a kind to grant it.",
      uk: "Права прийнятих таблиць ще не спроєктовано; промотуйте таблицю у вид, щоб дати її в гранті.",
    },
  },
  "rights.object-without-rights": {
    en: (p) => `${p.object} is a ${p.kind}, which has no rights to grant`,
    uk: (p) => `${p.object} — ${p.kind}, вид без прав, які можна дати`,
    hint: {
      en: "Grant objects of kinds with a rights contract: catalogs, documents, registers.",
      uk: "Давайте в грантах об'єкти видів з контрактом прав: довідники, документи, регістри.",
    },
  },
  "rights.custom-action-multi-object": {
    en: (p) =>
      `Custom action "${p.action}" is granted on several objects or through withAction`,
    uk: (p) =>
      `Кастомну дію "${p.action}" дано на кількох об'єктах чи через withAction`,
    hint: {
      en: "One name in different objects is a different custom action; grant it on one object at a time.",
      uk: "Одне ім'я в різних об'єктах — різні кастомні дії; давайте її на один об'єкт за раз.",
    },
  },
  "rights.system-catalog-missing": {
    en: (p) =>
      `Roles of the ${p.level} level have no catalog with role ${p.missing}`,
    uk: (p) => `Ролі рівня ${p.level} не мають довідника з роллю ${p.missing}`,
    hint: {
      en: (p) =>
        `Declare one catalog with role ${p.missing} on this level, for example simetra create '{"kind":"Catalog","name":"<Name>","data":{"role":"${p.missing}","scope":"${p.level === "global" ? "none" : p.level}"}}', or adopt an assignment source for the level.`,
      uk: (p) =>
        `Оголосіть на цьому рівні один довідник з роллю ${p.missing}, наприклад simetra create '{"kind":"Catalog","name":"<Name>","data":{"role":"${p.missing}","scope":"${p.level === "global" ? "none" : p.level}"}}', або прийняте джерело призначень рівня.`,
    },
  },
  "rights.system-catalog-duplicate": {
    en: (p) =>
      `The ${p.level} level already has a catalog with role ${p.role} in ${p.firstFile}`,
    uk: (p) =>
      `Рівень ${p.level} уже має довідник з роллю ${p.role} у ${p.firstFile}`,
    hint: {
      en: "Keep one catalog per role and level; extend it with your own attributes instead.",
      uk: "Лишіть один довідник на роль і рівень; розширюйте його власними реквізитами.",
    },
  },
  "rights.system-catalog-scope": {
    en: (p) =>
      `${p.name} is scoped by "${p.scopeKind}", which has no membership`,
    uk: (p) =>
      `${p.name} скоуплено видом "${p.scopeKind}", у якого немає членства`,
    hint: {
      en: "The assignment subject is a member of the scope kind: declare a membership catalog of the kind or an adopted source in membershipSources of the project.",
      uk: "Суб'єкт призначення — учасник виду скоупу: оголосіть довідник членства виду чи прийняте джерело в membershipSources проєкту.",
    },
  },
  "rights.system-catalog-description": {
    en: (p) =>
      `${p.name} keeps custom role names in its description, but descriptionLength is 0`,
    uk: (p) =>
      `${p.name} зберігає назви кастомних ролей у найменуванні, але descriptionLength дорівнює 0`,
    hint: {
      en: "Give the catalog a positive descriptionLength.",
      uk: "Задайте довіднику додатний descriptionLength.",
    },
  },
  "rights.system-catalog-parallel": {
    en: (p) =>
      `The ${p.level} level gets its assignments from the adopted source "${p.source}", so its rights catalog would be a parallel system`,
    uk: (p) =>
      `Рівень ${p.level} бере призначення з прийнятого джерела "${p.source}", тож його довідник прав був би паралельною системою`,
    hint: {
      en: "Keep either the adopted source or the rights catalogs on a level: remove the catalog, or promote the source table.",
      uk: "Лишіть на рівні або прийняте джерело, або довідники прав: приберіть довідник чи промотуйте таблицю джерела.",
    },
  },
  "rights.system-catalog-custom-action": {
    en: (p) =>
      `${p.name} is a rights catalog, so it cannot declare the custom action "${p.action}"`,
    uk: (p) =>
      `${p.name} — довідник прав, тож кастомної дії "${p.action}" в нього не буває`,
    hint: {
      en: "Rights catalogs are written only by the rights administration action; remove the custom action.",
      uk: "Довідники прав пишуться лише дією адміністрування прав; приберіть кастомну дію.",
    },
  },
  "rights.adopted-source-writes": {
    en: (p) =>
      `The platform only reads the adopted source "${p.source}": the paths that write it belong to the application, and the rights safeguards do not apply to them until the rights tables are promoted`,
    uk: (p) =>
      `Прийняте джерело "${p.source}" платформа лише читає: шляхи запису в нього — застосунку, і запобіжники прав на них не діють, доки таблиці прав не промотовано`,
  },
  "rights.scope-kind-unread": {
    en: (p) =>
      `No role reads the objects of scope kind "${p.scopeKind}": nobody will see their rows`,
    uk: (p) =>
      `Об'єкти виду скоупу "${p.scopeKind}" не читає жодна роль: їхніх рядків не побачить ніхто`,
    hint: {
      en: "Grant read on these objects to a role, or declare a role with fullAccess.",
      uk: "Надайте ролі читання цих об'єктів або оголосіть роль із fullAccess.",
    },
  },
  "project.self-sign-up": {
    en: (p) =>
      `Open self sign-up lets anyone from the Internet become a signed-in user: objects open to every signed-in user (${p.objects || "none"}) and the grants of everyUser roles (${p.roles || "none"}) are exposed to them`,
    uk: (p) =>
      `Відкрита самореєстрація дає змогу будь-кому з Інтернету стати дійсним користувачем: йому відкрито об'єкти для кожного користувача (${p.objects || "немає"}) і гранти ролей everyUser (${p.roles || "немає"})`,
    hint: {
      en: "Check that these objects and grants are meant for anyone and list them in selfSignUpAccepted, or set selfSignUp to false.",
      uk: "Переконайтеся, що ці об'єкти й гранти призначено для будь-кого, і перелічіть їх у selfSignUpAccepted, або вимкніть selfSignUp.",
    },
  },
  "project.self-sign-up-role": {
    en: (p) =>
      `selfSignUpAccepted names ${p.kind} "${p.name}" as the role of a grant, but only a role of the everyUser level gives grants to anyone`,
    uk: (p) =>
      `selfSignUpAccepted називає ${p.kind} "${p.name}" роллю гранту, але гранти будь-кому дає лише роль рівня everyUser`,
    hint: {
      en: "Name a Role with assignedOn everyUser, or remove the entry.",
      uk: "Назвіть Role з assignedOn everyUser або приберіть запис.",
    },
  },
  "project.self-sign-up-stale": {
    en: (p) =>
      `selfSignUpAccepted accepts ${p.entry}, but nothing open to every signed-in user matches it: the entry would silently accept such openness when it appears`,
    uk: (p) =>
      `selfSignUpAccepted приймає ${p.entry}, але нічого відкритого кожному користувачу йому не відповідає: запис мовчки прийняв би таку відкритість, коли вона з'явиться`,
    hint: {
      en: "Remove the entry (or the actions it no longer matches); accept the openness again when it returns.",
      uk: "Приберіть запис (чи дії, яким уже нічого не відповідає); прийміть відкритість знову, коли вона повернеться.",
    },
  },
  "rights.ownership-target": {
    en: (p) =>
      p.reason === "visibility"
        ? `Owner "${p.attribute}" is not allowed on the users catalog: where the project limits who sees which users (roles and a membership), only ref owns its rows`
        : p.reason === "key"
          ? `Owner "${p.attribute}" is the key, but only the users catalog owns its own rows`
          : `Owner "${p.attribute}" references neither a membership catalog or adopted membership source of the object's scope kind nor the users catalog`,
    uk: (p) =>
      p.reason === "visibility"
        ? `Власник "${p.attribute}" на довіднику «Користувачі» не дозволений: коли проєкт обмежує, хто кого з користувачів бачить (ролі й членство), власник його рядків — лише ref`
        : p.reason === "key"
          ? `Власник "${p.attribute}" — ключ, але власником свого рядка є лише довідник «Користувачі»`
          : `Власник "${p.attribute}" не посилається ні на довідник членства чи прийняте джерело членства виду скоупу об'єкта, ні на «Користувачі»`,
    hint: {
      en: (p) =>
        p.reason === "visibility"
          ? 'Use "ref" as the owner, or remove this carrier and grant the role that needs these rows read on the users catalog at extent "any".'
          : "Name a reference to a member of the same scope kind or to the users catalog; ref is an owner only on the users catalog.",
      uk: (p) =>
        p.reason === "visibility"
          ? "Зробіть власником «ref» або приберіть цей носій і дайте ролі, якій потрібні ці рядки, read на довіднику «Користувачі» обсягу «any»."
          : "Назвіть посилання на учасника того самого виду скоупу чи на «Користувачі»; ref — власник лише в довіднику «Користувачі».",
    },
  },

  "reference.not-referenceable": {
    en: (p) => `${p.kind} "${p.name}" cannot be referenced here`,
    uk: (p) => `На ${p.kind} "${p.name}" тут не можна посилатися`,
    hint: {
      en: "The kind registry decides which kinds a Ref may target; a PgEnum is referenced only by a CustomTable column, and a foreign key needs a target that has a table.",
      uk: "Реєстр видів вирішує, на які види може вказувати Ref; на PgEnum посилається лише колонка CustomTable, а зовнішньому ключу потрібна ціль із таблицею.",
    },
  },
  "reference.default-to-table": {
    en: (p) => `A Ref to ${p.kind} "${p.name}" cannot have a defaultValue`,
    uk: (p) => `Ref на ${p.kind} "${p.name}" не може мати defaultValue`,
    hint: {
      en: "There is no default reference to a data row; only a Ref to an enumeration takes a default value.",
      uk: "Типового посилання на рядок даних немає; типове значення приймає лише Ref на перерахування.",
    },
  },
  "reference.default-unknown-value": {
    en: (p) => `${p.kind} "${p.name}" has no value "${p.value}"`,
    uk: (p) => `${p.kind} "${p.name}" не має значення "${p.value}"`,
    hint: {
      en: "A default of a Ref to an enumeration names the logical name of one of its values, not the physical label.",
      uk: "Типове значення Ref на перерахування називає логічне ім'я одного з його значень, а не фізичну мітку.",
    },
  },
  "reference.custom-table-key": {
    en: (p) =>
      `${p.kind} "${p.name}" has no single-column uuid primary key to reference`,
    uk: (p) =>
      `${p.kind} "${p.name}" не має одноколонкового первинного ключа uuid, на який можна посилатися`,
    hint: {
      en: "A Ref to a CustomTable, single or polymorphic, stores the value of its single uuid primary key column.",
      uk: "Ref на CustomTable, одиночний чи поліморфний, зберігає значення єдиної колонки первинного ключа uuid.",
    },
  },
  "reference.custom-table-deferrable-key": {
    en: (p) =>
      `The primary key of ${p.kind} "${p.name}" is deferrable and cannot be the target of a foreign key`,
    uk: (p) =>
      `Первинний ключ ${p.kind} "${p.name}" відкладений і не може бути ціллю зовнішнього ключа`,
    hint: {
      en: "Postgres rejects a foreign key to a DEFERRABLE primary key or unique constraint; make the key not deferrable or add a non-deferrable unique constraint on the same column.",
      uk: "Postgres відкидає зовнішній ключ на DEFERRABLE первинний ключ чи UNIQUE; зробіть ключ невідкладеним або додайте невідкладений UNIQUE на ту саму колонку.",
    },
  },
  "reference.polymorphic-target-kind": {
    en: (p) =>
      `${p.kind} "${p.name}" cannot be a target of a polymorphic reference`,
    uk: (p) =>
      `${p.kind} "${p.name}" не може бути ціллю поліморфного посилання`,
    hint: {
      en: "The pair stores a uuid key, so only a Catalog, a Document or a CustomTable with a single uuid primary key fits. Enumeration values are text labels and cannot share the uuid column of a polymorphic pair; use a separate attribute.",
      uk: "Пара зберігає ключ uuid, тож підходить лише Catalog, Document або CustomTable з єдиним первинним ключем uuid. Значення переліку — текстові мітки й не можуть ділити колонку uuid поліморфної пари; використайте окремий реквізит.",
    },
  },
  "attribute.unique-within-place": {
    en: (p) =>
      `${p.kind} "${p.name}" has no standard ${p.within} for uniqueWithin`,
    uk: (p) =>
      `${p.kind} "${p.name}" не має стандартного реквізиту ${p.within} для uniqueWithin`,
    hint: {
      en: "owner needs catalog owners, parent needs a hierarchy.",
      uk: "owner потребує власників довідника, parent — ієрархії.",
    },
  },
  "choice.target-mismatch": {
    en: (p) =>
      `choice compares "${p.name}" of ${p.object}, a reference to ${p.target}, with "${p.from}", a reference to ${p.fromTarget}`,
    uk: (p) =>
      `choice порівнює "${p.name}" об'єкта ${p.object}, посилання на ${p.target}, з "${p.from}", посиланням на ${p.fromTarget}`,
    hint: {
      en: (p) =>
        `Both attributes must refer to the same object, or no record ever matches: name an own attribute that refers to ${p.target}, or an attribute of ${p.object} that refers to ${p.fromTarget}.`,
      uk: (p) =>
        `Обидва реквізити мусять посилатися на той самий об'єкт, інакше не підійде жоден запис: назвіть свій реквізит із посиланням на ${p.target} або реквізит об'єкта ${p.object} із посиланням на ${p.fromTarget}.`,
    },
  },
  "choice.attribute-lazy": {
    en: (p) => `choice compares the lazy attribute "${p.name}" of ${p.object}`,
    uk: (p) =>
      `choice порівнює лінивий реквізит "${p.name}" об'єкта ${p.object}`,
    hint: {
      en: (p) =>
        `The rows of the list a person chooses from do not carry a lazy attribute, so none would match: remove load: "lazy" from "${p.name}" of ${p.object}, or remove the pair.`,
      uk: (p) =>
        `Рядки переліку, з якого вибирає людина, лінивого реквізиту не несуть, тож не підійшов би жоден: приберіть load: "lazy" у "${p.name}" об'єкта ${p.object} або приберіть пару.`,
    },
  },
  "attribute.row-over-budget": {
    en: (p) =>
      `A row of ${p.row} may take ${p.bytes} bytes, over the response budget of ${p.budget}`,
    uk: (p) =>
      `Рядок ${p.row} може займати ${p.bytes} байтів, понад бюджет відповіді ${p.budget}`,
    hint: {
      en: "A list row or a tabular section row past the budget never reaches the client: lower maxBytes or length of its attributes, or make header attributes lazy.",
      uk: "Рядок списку чи рядок ТЧ понад бюджет ніколи не дійде до клієнта: зменште maxBytes чи length його реквізитів або зробіть реквізити шапки лінивими.",
    },
  },
  "attribute.lazy-over-budget": {
    en: (p) =>
      `Lazy attributes of ${p.object} may take ${p.bytes} bytes together, over the response budget of ${p.budget}`,
    uk: (p) =>
      `Ліниві реквізити ${p.object} разом можуть займати ${p.bytes} байтів, понад бюджет відповіді ${p.budget}`,
    hint: {
      en: "A card read past the budget is refused, not cut: lower maxBytes of the lazy attributes if real values can reach it.",
      uk: "Читання картки понад бюджет відхиляється, а не обрізається: зменште maxBytes лінивих реквізитів, якщо реальні значення можуть його досягти.",
    },
  },
  "index.attribute-unknown": {
    en: (p) =>
      p.section === undefined
        ? `${p.kind} "${p.object}" has no attribute "${p.name}" for an index`
        : `Tabular section "${p.section}" of ${p.kind} "${p.object}" has no attribute "${p.name}" for an index`,
    uk: (p) =>
      p.section === undefined
        ? `${p.kind} "${p.object}" не має реквізиту "${p.name}" для індексу`
        : `Таблична частина "${p.section}" виду ${p.kind} "${p.object}" не має реквізиту "${p.name}" для індексу`,
    hint: {
      en: "An index names attributes and standard attributes of its own table (the object, or the section rows).",
      uk: "Індекс називає реквізити й стандартні реквізити власної таблиці (об'єкта чи рядків секції).",
    },
  },
  "index.attribute-duplicate": {
    en: (p) => `Attribute "${p.name}" is repeated in one index`,
    uk: (p) => `Реквізит "${p.name}" повторюється в одному індексі`,
    hint: {
      en: "List each attribute once per index; a second occurrence adds nothing to the key.",
      uk: "Вказуйте кожен реквізит в індексі один раз: друге входження нічого не додає до ключа.",
    },
  },
  "search.field-unknown": {
    en: (p) =>
      `${p.kind} "${p.object}" has no header attribute "${p.name}" to search by`,
    uk: (p) =>
      `${p.kind} "${p.object}" не має реквізиту шапки "${p.name}" для пошуку`,
    hint: {
      en: "search.fields names header attributes and standard attributes of the object.",
      uk: "search.fields називає реквізити й стандартні реквізити шапки об'єкта.",
    },
  },
  "search.field-duplicate": {
    en: (p) => `Search field "${p.name}" is repeated`,
    uk: (p) => `Поле пошуку "${p.name}" повторюється`,
    hint: {
      en: "List each field once in search.fields.",
      uk: "Вказуйте кожне поле в search.fields один раз.",
    },
  },
  "search.field-tabular": {
    en: (p) =>
      `Search field "${p.name}" of ${p.kind} "${p.object}" belongs to a tabular section`,
    uk: (p) =>
      `Поле пошуку "${p.name}" виду ${p.kind} "${p.object}" належить табличній частині`,
    hint: {
      en: "An object is searched by its header; tabular section attributes are not search fields.",
      uk: "Об'єкт шукають за шапкою; реквізити табличних частин полями пошуку не бувають.",
    },
  },
  "search.field-ref": {
    en: (p) => `Search field "${p.name}" is a reference`,
    uk: (p) => `Поле пошуку "${p.name}" — посилання`,
    hint: {
      en: "A reference is found by the target's own search fields; name a scalar attribute instead.",
      uk: "Посилання шукають за полями пошуку цілі; назвіть скалярний реквізит.",
    },
  },
  "search.field-generated": {
    en: (p) => `Search field "${p.name}" is a generated column`,
    uk: (p) => `Поле пошуку "${p.name}" — згенерована колонка`,
    hint: {
      en: "The normalized search column is itself generated, and PostgreSQL does not let a generation expression reference a generated column (42P17); search by the source column instead.",
      uk: "Нормалізована колонка пошуку сама згенерована, а Postgres не дозволяє виразу генерації посилатися на згенеровану колонку (42P17); шукайте за вихідною колонкою.",
    },
  },
  "catalog.owner-kind": {
    en: (p) => `${p.kind} "${p.name}" cannot own a catalog`,
    uk: (p) => `${p.kind} "${p.name}" не може бути власником довідника`,
    hint: {
      en: "The owner of a catalog must be a catalog.",
      uk: "Власником довідника має бути довідник.",
    },
  },
  "catalog.owner-cycle": {
    en: (p) => `Catalog owners form a cycle: ${p.cycle} (each owns the next)`,
    uk: (p) =>
      `Власники довідників утворюють цикл: ${p.cycle} (кожен — власник наступного)`,
    hint: {
      en: "Ownership between catalogs has no cycles, self-ownership included. Remove one owners entry of the cycle; for nesting inside one catalog use hierarchyType.",
      uk: "Власність між довідниками не має циклів, зокрема власності над собою. Приберіть один запис owners з циклу; для вкладеності в одному довіднику — hierarchyType.",
    },
  },
  "catalog.subordinate-unmarkable": {
    en: (p) =>
      p.reason === "rights"
        ? `Rights catalog "${p.name}" has owners or a hierarchy`
        : p.reason === "not-marked"
          ? `Catalog "${p.name}" is subordinate, but its role forbids the deletion mark`
          : `Catalog "${p.name}" is subordinate, but has no markDeletion operation`,
    uk: (p) =>
      p.reason === "rights"
        ? `Довідник прав "${p.name}" має власників чи ієрархію`
        : p.reason === "not-marked"
          ? `Довідник "${p.name}" підлеглий, а його роль забороняє позначку видалення`
          : `Довідник "${p.name}" підлеглий, а операції markDeletion не має`,
    hint: {
      en: (p) =>
        p.reason === "rights"
          ? "The deletion mark spreads to subordinate rows and in a rights catalog revokes access, so unmarking an owner or parent would silently restore it. Remove owners and set hierarchyType None."
          : "The deletion mark spreads from an owner to its subordinate rows, so they must be markable. Remove owners, or keep these rows in a catalog without this role.",
      uk: (p) =>
        p.reason === "rights"
          ? "Позначка видалення поширюється на підлеглі рядки, а в довіднику прав відкликає доступ, тож зняття позначки з власника чи батька мовчки повернуло б його. Приберіть owners і задайте hierarchyType None."
          : "Позначка видалення поширюється з власника на підлеглі рядки, тож їх має бути можна позначити. Приберіть owners або тримайте ці рядки в довіднику без цієї ролі.",
    },
  },
  "register.recorder-kind": {
    en: (p) => `${p.kind} "${p.name}" cannot be a recorder`,
    uk: (p) => `${p.kind} "${p.name}" не може бути реєстратором`,
    hint: {
      en: "Movements are written by posting, so a recorder must be a document.",
      uk: "Рухи пише проведення, тож реєстратором має бути документ.",
    },
  },
  "register.dimension-json": {
    en: (p) =>
      `Dimension "${p.name}" of an accumulation register cannot be Json`,
    uk: (p) => `Вимір "${p.name}" регістра накопичення не може мати тип Json`,
    hint: {
      en: "A dimension is part of the totals key: jsonb under UNIQUE merges 1.0 and 1.00, while its text keeps them apart, so the key code of the touched keys would split one key. Use a scalar type or a reference.",
      uk: "Вимір — частина ключа підсумків: jsonb під UNIQUE зливає 1.0 і 1.00, а його текст їх розрізняє, тож код зачепленого ключа розщепив би один ключ. Візьміть скалярний тип чи посилання.",
    },
  },
  "register.no-resources": {
    en: (p) => `Accumulation register "${p.name}" has no resources`,
    uk: (p) => `Регістр накопичення "${p.name}" не має ресурсів`,
    hint: {
      en: "An accumulation register accumulates its resources: without one it has nothing to sum, and its totals and turnovers have no values. Add a resource of type Integer or Numeric.",
      uk: "Регістр накопичення накопичує ресурси: без жодного йому нічого підсумовувати, а підсумки й обороти не мають значень. Додайте ресурс типу Integer чи Numeric.",
    },
  },
  "register.no-fields": {
    en: (p) => `Register "${p.name}" has no fields`,
    uk: (p) => `Регістр "${p.name}" не має жодного поля`,
    hint: {
      en: "A register record needs at least one data column: a period, a dimension, a resource or an attribute. The recorder columns do not count, and the scope counts only for an independent register, because a movement returns neither the recorder nor the scope. Add a dimension, a resource or an attribute.",
      uk: "Запис регістра має хоча б одну колонку даних: період, вимір, ресурс чи реквізит. Колонки реєстратора не рахуються, а скоуп рахується лише в незалежного регістра, бо рух не повертає ні реєстратора, ні скоупу. Додайте вимір, ресурс чи реквізит.",
    },
  },
  "register.field-unique": {
    en: (p) =>
      `Field "${p.name}" of independent information register "${p.register}" cannot be unique`,
    uk: (p) =>
      `Поле "${p.name}" незалежного регістра відомостей "${p.register}" не може бути унікальним`,
    hint: {
      en: "Only the record key (scope, dimensions, period) makes a record unique: adding a record under the append right is defined to skip any uniqueness conflict, so a unique field would drop records silently. Remove unique; if the value identifies the record and is not a dimension yet, declare it as a dimension.",
      uk: "Унікальність запису дає лише його ключ (скоуп, виміри, період): за правилом права append додавання пропускає запис із будь-яким конфліктом унікальності, тож унікальне поле мовчки губило б записи. Приберіть unique; якщо значення визначає запис, а поле ще не вимір, оголосіть його виміром.",
    },
  },
  "register.measure-name-clash": {
    en: (p) =>
      `"${p.name}" gives a virtual table of the register two fields named "${p.measure}"`,
    uk: (p) =>
      `Через "${p.name}" віртуальна таблиця регістра має два поля з іменем "${p.measure}"`,
    hint: {
      en: "The balanceAndTurnovers virtual table names a measure <resource><Measure> (quantityOpening, quantity_opening in snake_case projects); the turnoversByPeriod table has a column recorderMoment (recorder_moment in the database). A field with such a name would be shadowed in the result. Rename the field or the resource; if physicalName is recorder_moment, change physicalName.",
      uk: "Віртуальна таблиця balanceAndTurnovers називає міру <ресурс><Міра> (quantityOpening, а в проєкті зі snake_case — quantity_opening); таблиця turnoversByPeriod має колонку recorderMoment (у базі — recorder_moment). Поле з таким іменем затінилося б у результаті. Перейменуйте поле чи ресурс; якщо physicalName — recorder_moment, змініть physicalName.",
    },
  },
  "posting.register-kind": {
    en: (p) => `${p.kind} "${p.name}" is not a register`,
    uk: (p) => `${p.kind} "${p.name}" не є регістром`,
    hint: {
      en: "registerMovements and movements of a document target only accumulation and information registers.",
      uk: "registerMovements і movements документа вказують лише на регістри накопичення та відомостей.",
    },
  },
  "posting.register-independent": {
    en: (p) =>
      `Register "${p.name}" is independent and takes no movements from documents`,
    uk: (p) =>
      `Регістр "${p.name}" незалежний і не приймає рухів від документів`,
    hint: {
      en: "Set writeMode: RecorderSubordinate on the register: posting rewrites movements by their recorder, and an independent register has none.",
      uk: "Задайте на регістрі writeMode: RecorderSubordinate: проведення перезаписує рухи за реєстратором, а незалежний регістр його не має.",
    },
  },
  "posting.register-undeclared": {
    en: (p) =>
      `Register "${p.name}" is not listed in the document's registerMovements`,
    uk: (p) => `Регістр "${p.name}" не вказаний у registerMovements документа`,
    hint: {
      en: "Add the register to registerMovements.",
      uk: "Додайте регістр до registerMovements.",
    },
  },
  "posting.source-missing": {
    en: (p) =>
      `Register "${p.name}" has no movement source: neither a constructor movement nor a query block`,
    uk: (p) =>
      `Регістр "${p.name}" не має джерела рухів: ні руху конструктора, ні блока запиту`,
    hint: {
      en: "Add a movement for this register to posting, or a '-- @movements' block to the document's .sql file.",
      uk: "Додайте рух для цього регістра до posting або блок '-- @movements' до файлу .sql документа.",
    },
  },
  "posting.source-ambiguous": {
    en: (p) =>
      `Register "${p.name}" has more than one movement source: ${p.sources}`,
    uk: (p) =>
      `Регістр "${p.name}" має більше одного джерела рухів: ${p.sources}`,
    hint: {
      en: "Keep exactly one source: the constructor or a single query block.",
      uk: "Залиште рівно одне джерело: конструктор або один блок запиту.",
    },
  },
  "posting.query-not-select": {
    en: (p) =>
      `The movement query block at line ${p.line} must be exactly one SELECT statement${p.detail === undefined ? "" : `: ${p.detail}`}`,
    uk: (p) =>
      `Блок запиту рухів у рядку ${p.line} має бути рівно одним оператором SELECT${p.detail === undefined ? "" : `: ${p.detail}`}`,
    hint: {
      en: "WITH ... SELECT and SELECT ... UNION ALL ... are allowed; other statements, several statements, data-modifying WITH, SELECT INTO and FOR UPDATE/FOR SHARE are not.",
      uk: "WITH ... SELECT і SELECT ... UNION ALL ... дозволені; інші оператори, кілька операторів, WITH зі зміною даних, SELECT INTO і FOR UPDATE/FOR SHARE — ні.",
    },
  },
  "posting.query-order-missing": {
    en: (p) => `The movement query block at line ${p.line} has no ORDER BY`,
    uk: (p) => `Блок запиту рухів у рядку ${p.line} не має ORDER BY`,
    hint: {
      en: "Add ORDER BY so that the movement rows are produced in a deterministic order.",
      uk: "Додайте ORDER BY, щоб рядки рухів видавалися в детермінованому порядку.",
    },
  },
  "posting.movements-reads-register": {
    en: (p) =>
      `The movement query block at line ${p.line} reads accumulation register "${p.register}" (${p.relation}), directly or through a view or function`,
    uk: (p) =>
      `Блок запиту рухів у рядку ${p.line} читає регістр накопичення "${p.register}" (${p.relation}) прямо або через подання чи функцію`,
    hint: {
      en: "A movement query runs once before the key locks, so its rows must not depend on register balances: read documents and catalogs only, or use a constructor movement. Every overload of a called function counts: if only another overload reads the register, give the function you call its own name. In a view `x.f` also counts as a call of function `f`: if `f` is a column, rename the column or the function.",
      uk: "Запит рухів виконується один раз до замків ключів, тож його рядки не мають залежати від залишків регістра: читайте лише документи й довідники або використайте рух конструктора. Рахується кожне перевантаження функції, яку кличе запит: якщо регістр читає лише інше перевантаження, дайте своїй функції окреме ім'я. У поданні запис `x.f` теж рахується викликом функції `f`: якщо `f` — колонка, перейменуйте колонку або функцію.",
    },
  },
  "posting.recorder-not-allowed": {
    en: (p) =>
      `Register "${p.name}" does not list document "${p.document}" in its recorderTypes`,
    uk: (p) =>
      `Регістр "${p.name}" не містить документа "${p.document}" у своїх recorderTypes`,
    hint: {
      en: "Add the document to the register's recorderTypes.",
      uk: "Додайте документ до recorderTypes регістра.",
    },
  },
  "posting.recorder-movements-undeclared": {
    en: (p) =>
      `Document "${p.document}" is a recorder of register "${p.name}" but does not list it in registerMovements`,
    uk: (p) =>
      `Документ "${p.document}" є реєстратором регістра "${p.name}", але не називає його в registerMovements`,
    hint: {
      en: "Add the register to the document's registerMovements, or remove the document from the register's recorderTypes.",
      uk: "Додайте регістр до registerMovements документа або приберіть документ із recorderTypes регістра.",
    },
  },
  "register.recorder-types-empty": {
    en: (p) => `${p.kind} "${p.name}" has no recorderTypes`,
    uk: (p) => `${p.kind} "${p.name}" не має recorderTypes`,
    hint: {
      en: "List at least one document in recorderTypes: movements of a recorder-keyed register are bound to their recorder by a CHECK and a foreign key.",
      uk: "Додайте до recorderTypes хоча б один документ: рухи регістра з реєстратором прив'язані до нього CHECK і зовнішнім ключем.",
    },
  },
  "register.recorder-periodicity": {
    en: (p) =>
      `Independent register "${p.name}" has periodicity "Recorder": its records have no document to order them`,
    uk: (p) =>
      `Незалежний регістр "${p.name}" має periodicity "Recorder": документа, який упорядкував би його записи, немає`,
    hint: {
      en: 'Periodicity "Recorder" keeps one record per document at its moment, so documents must write the register. Set writeMode: "RecorderSubordinate" and list the documents in recorderTypes, or set periodicity: "Second" on a register that the application writes itself.',
      uk: 'Періодичність "Recorder" тримає один запис на документ у його момент, тож регістр мусять писати документи. Задайте writeMode: "RecorderSubordinate" і перелічіть документи в recorderTypes, або поставте periodicity: "Second" регістрові, який застосунок пише сам.',
    },
  },
  "posting.fields-incomplete": {
    en: (p) => `Movement does not set register fields: ${p.missing}`,
    uk: (p) => `Рух не задає поля регістра: ${p.missing}`,
    hint: {
      en: "An accumulation register movement sets every dimension and resource; an information register movement sets every dimension and required resource.",
      uk: "Рух регістра накопичення задає кожен вимір і ресурс; рух регістра відомостей задає кожен вимір і обов'язковий ресурс.",
    },
  },
  "posting.row-in-document-source": {
    en: () => "row. fields need a tabular section source",
    uk: () => "Поля row. потребують джерела — табличної частини",
    hint: {
      en: 'With source "document" the movement reads the document header: use doc. fields or sum()/count().',
      uk: 'З джерелом "document" рух читає шапку документа: використовуйте поля doc. або sum()/count().',
    },
  },
  "posting.aggregate-in-section-source": {
    en: () => "sum() and count() are allowed only with the document source",
    uk: () => "sum() і count() дозволені лише з джерелом document",
    hint: {
      en: "A tabular section source gives one movement per row; aggregate with the document source.",
      uk: "Джерело — таблична частина — дає один рух на рядок; агрегуйте з джерелом document.",
    },
  },
  "posting.movement-type": {
    en: (p) =>
      p.problem === "missing"
        ? `Balance register "${p.register}" needs movementType`
        : p.problem === "forbidden"
          ? `Register "${p.register}" has no movement type`
          : p.problem === "value"
            ? `movementType '${p.value}' is neither 'Receipt' nor 'Expense'`
            : `movementType expression gives ${p.actual}, not text`,
    uk: (p) =>
      p.problem === "missing"
        ? `Регістр залишків "${p.register}" потребує movementType`
        : p.problem === "forbidden"
          ? `Регістр "${p.register}" не має виду руху`
          : p.problem === "value"
            ? `movementType '${p.value}' — ні 'Receipt', ні 'Expense'`
            : `Вираз movementType дає ${p.actual}, а не текст`,
    hint: {
      en: 'Use the literal "Receipt" or "Expense", or an expression that gives one of them.',
      uk: 'Використайте літерал "Receipt" або "Expense", або вираз, що дає одне з них.',
    },
  },
  "posting.period-not-allowed": {
    en: (p) => `Register "${p.register}" is not periodic and has no period`,
    uk: (p) => `Регістр "${p.register}" неперіодичний і не має періоду`,
    hint: {
      en: "Remove period from the movement, or make the register periodic.",
      uk: "Приберіть period з руху або зробіть регістр періодичним.",
    },
  },
  "posting.type-mismatch": {
    en: (p) => `Expression gives ${p.actual}, but ${p.expected} is expected`,
    uk: (p) => `Вираз дає ${p.actual}, а очікується ${p.expected}`,
    hint: {
      en: "An integer field does not take a fractional number, a reference field takes only its own targets, and null goes only into a column that may be empty.",
      uk: "Ціле поле не приймає дробового числа, поле-посилання приймає лише власні цілі, а null можна лише в колонку, що може бути порожньою.",
    },
  },
  "physical.table-duplicate": {
    en: (p) =>
      `Physical name ${p.name} is already used by a table or enum type in ${p.firstFile}`,
    uk: (p) =>
      `Фізичне ім'я ${p.name} уже використовує таблиця або енам-тип у ${p.firstFile}`,
  },
  "physical.relation-duplicate": {
    en: (p) =>
      `Index or key name ${p.name} is already taken by ${p.other} in ${p.firstFile}`,
    uk: (p) =>
      `Ім'я індексу чи ключа ${p.name} уже займає ${p.other === "a table" ? "таблиця" : "індекс чи ключ"} у ${p.firstFile}`,
    hint: {
      en: "Tables, indexes and the indexes of primary keys and UNIQUE constraints share one Postgres namespace (pg_class) per schema; rename the index or key.",
      uk: "Таблиці, індекси та індекси первинних ключів і обмежень UNIQUE ділять один простір імен Postgres (pg_class) у схемі; перейменуйте індекс чи ключ.",
    },
  },
  "physical.column-duplicate": {
    en: (p) => `Column ${p.name} is already declared in table ${p.table}`,
    uk: (p) => `Колонка ${p.name} уже оголошена в таблиці ${p.table}`,
    hint: {
      en: "Standard columns of the kind, polymorphic <name>_type/<name>_id pairs and, in recorder-keyed registers, recorder_posted and rec_<kind label> of each recorder take column names too.",
      uk: "Стандартні колонки виду, поліморфні пари <ім'я>_type/<ім'я>_id і в регістрах з реєстратором recorder_posted та rec_<мітка> кожного реєстратора теж займають імена колонок.",
    },
  },
  "physical.function-duplicate": {
    en: (p) =>
      `Function ${p.name} (${p.description}) collides with ${p.other} in schema ${p.schema}`,
    uk: (p) =>
      `Функція ${p.name} (${p.description}) збігається з ${p.other} у схемі ${p.schema}`,
    hint: {
      en: "Function names are derived from physical names of catalogs, documents and registers by the Postgres naming algorithm; change a physicalName or rename the function in .sql so the names differ. Platform functions are called by name, so argument types do not tell them apart.",
      uk: "Імена функцій виводяться з фізичних імен довідників, документів і регістрів за алгоритмом іменування Postgres; змініть physicalName або перейменуйте функцію в .sql, щоб імена відрізнялися. Функції платформи викликаються за іменем, тож типи аргументів їх не розрізняють.",
    },
  },
  "physical.reserved-word": {
    en: (p) =>
      `Physical name ${p.name} is a PostgreSQL keyword; some positions need it quoted`,
    uk: (p) =>
      `Фізичне ім'я ${p.name} — ключове слово Postgres; на деяких позиціях його треба брати в лапки`,
    hint: {
      en: "It works when quoted, but new elements should not take reserved words.",
      uk: "У лапках воно працює, але нові елементи не мають брати зарезервованих слів.",
    },
  },
  "physical.constraint-name-required": {
    en: () =>
      "Postgres names this constraint or index from its expression, so the name cannot be derived",
    uk: () =>
      "Postgres іменує це обмеження чи індекс за його виразом, тож ім'я не можна вивести",
    hint: {
      en: "Give the index/constraint an explicit name; the reverse generator always writes names.",
      uk: "Задайте індексу чи обмеженню явне ім'я; зворотний генератор завжди записує імена.",
    },
  },
  "customTable.index-derived-column": {
    en: (p) =>
      `Index or unique constraint ${p.name} of ${p.table} uses "${p.column}", the derived search column of field "${p.field}"`,
    uk: (p) =>
      `Індекс чи UNIQUE-обмеження ${p.name} таблиці ${p.table} читає "${p.column}" — похідну колонку пошуку поля "${p.field}"`,
    hint: {
      en: (p) =>
        `The platform derives this column from search and owns it, so the plan is blocked until the index or constraint is fixed. Build it over the source column "${p.field}", or remove it and rely on the prefix index that search derives for the field.`,
      uk: (p) =>
        `Цю колонку виводить із search і нею володіє платформа, тож план заблоковано, доки індекс чи обмеження не виправлено. Побудуйте його над колонкою-джерелом "${p.field}" або приберіть і покладіться на префіксний індекс, який search виводить для поля.`,
    },
  },
  "customTable.rls-off-reachable": {
    en: (p) =>
      `Table ${p.table} has rowLevelSecurity "off", and ${p.roles} can reach it`,
    uk: (p) =>
      `Таблиця ${p.table} має rowLevelSecurity "off", а ${p.roles} має до неї доступ`,
    hint: {
      en: (p) =>
        `An agent session never reaches an adopted table, and the policy that closes it to agents works only with row-level security on. Fix every such table in the database, in one of two ways. To keep the access of everyone who has it now, run this transaction: ${p.fix} Policies already on the table start to act as well. Never enable row-level security without a policy: people lose every row of the table. If these roles do not need the table, revoke their privileges instead: ${p.revoke} Then run simetra introspect, simetra plan and simetra apply. Only after that apply can simetra promote turn the table into a kind, one table at a time.`,
      uk: (p) =>
        `Сесія агента не дістає прийнятої таблиці, а політика, що закриває її агентові, діє лише з увімкненою RLS. Виправте в базі кожну таку таблицю одним із двох способів. Щоб лишити доступ усім, хто має його зараз, виконайте цю транзакцію: ${p.fix} Наявні політики таблиці теж почнуть діяти. Не вмикайте RLS без політики: люди втратять усі рядки таблиці. Якщо таблиця цим ролям не потрібна, натомість відкличте їхні привілеї: ${p.revoke} Далі запустіть simetra introspect, simetra plan і simetra apply. Лише після цього застосування simetra promote може перенести таблицю у вид, по одній таблиці.`,
    },
  },
  "customTable.reference-unreadable": {
    en: (p) =>
      `Commands cannot see any row of ${p.table}, so every new value of ${p.references} is refused with command.invalid`,
    uk: (p) =>
      `Команди не бачать жодного рядка ${p.table}, тож кожне нове значення ${p.references} дістане відмову command.invalid`,
    hint: {
      en: (p) =>
        `A command checks a reference as the role simetra_command, and no permissive SELECT policy of the table applies to that role. The platform grants SELECT itself; the application decides which rows are visible. ${p.policies === "" ? `Add a policy with the condition that people read the table by: ${p.create}` : `Add simetra_command to the TO list of the policy people read the table by: ${p.policies}. Or add a separate one: ${p.create}`} If the condition reads another table, put that query into a policy function: simetra_command has no SELECT on the other table.`,
      uk: (p) =>
        `Команда перевіряє посилання роллю simetra_command, а жодна дозвільна політика SELECT таблиці цієї ролі не стосується. SELECT платформа дає сама; які рядки видно, вирішує застосунок. ${p.policies === "" ? `Додайте політику з умовою, за якою таблицю читають люди: ${p.create}` : `Додайте simetra_command до переліку TO політики, за якою таблицю читають люди: ${p.policies}. Або додайте окрему: ${p.create}`} Якщо умова читає іншу таблицю, винесіть цей запит у функцію політики: SELECT на іншу таблицю simetra_command не має.`,
    },
  },
  "customTable.sql-form": {
    en: (p) =>
      p.expected === "type"
        ? `The pgType text of ${p.schema}.${p.name} is not exactly one type name`
        : `The SQL text of ${p.schema}.${p.name} is not exactly one expression`,
    uk: (p) =>
      p.expected === "type"
        ? `Текст pgType таблиці ${p.schema}.${p.name} — не рівно одна назва типу`
        : `Текст SQL таблиці ${p.schema}.${p.name} — не рівно один вираз`,
    hint: {
      en: (p) =>
        p.expected === "type"
          ? 'The platform puts this text into DDL as it is, so it holds one type name with an optional modifier and array bounds, such as numeric(12,2), extensions.vector(3) or text[]. Write NOT NULL, the default and the collation in the fields "notNull", "default" and "collation" of the column. Instead of serial use an integer type with nextval of a declared sequence in "default". End a -- comment with a line break or remove it, and use constants or names in the modifier.'
          : "The platform puts this text into DDL as it is, so it holds one expression: no second element after a comma, no alias, no FROM or other clause, no semicolon, balanced parentheses, and a -- comment ends with a line break. Remove the extra part, or split the text into separate checks, index keys or columns. In a column default put an expression with COLLATE, AT TIME ZONE, IS, IN, LIKE, BETWEEN, NOT, AND or OR in parentheses: (now() AT TIME ZONE 'utc').",
      uk: (p) =>
        p.expected === "type"
          ? 'Платформа вставляє цей текст у DDL як є, тож у ньому одна назва типу з необов\'язковим модифікатором і вимірами масиву, як-от numeric(12,2), extensions.vector(3) чи text[]. NOT NULL, значення за замовчуванням і колляцію пишіть у полях "notNull", "default" і "collation" колонки. Замість serial беріть цілий тип і nextval оголошеної послідовності в "default". Коментар -- закінчуйте новим рядком або приберіть, у модифікаторі лишайте константи чи імена.'
          : "Платформа вставляє цей текст у DDL як є, тож у ньому один вираз: без другого елемента після коми, псевдоніма, FROM чи іншої частини запиту, крапки з комою, з парними дужками, а коментар -- закінчується новим рядком. Приберіть зайву частину або рознесіть текст на окремі перевірки, ключі індексу чи колонки. У значенні колонки за замовчуванням вираз із COLLATE, AT TIME ZONE, IS, IN, LIKE, BETWEEN, NOT, AND чи OR беріть у дужки: (now() AT TIME ZONE 'utc').",
    },
  },
  "customTable.column-unknown": {
    en: (p) => `${p.table} has no column "${p.column}"`,
    uk: (p) => `У ${p.table} немає колонки "${p.column}"`,
    hint: {
      en: "Constraints, indexes and foreign keys refer to columns by logical name.",
      uk: "Обмеження, індекси та зовнішні ключі посилаються на колонки за логічним іменем.",
    },
  },
  "customTable.foreign-key-arity": {
    en: (p) =>
      `Foreign key has ${p.local} column(s) but references ${p.referenced}`,
    uk: (p) =>
      `Зовнішній ключ має локальних колонок: ${p.local}, а цільових: ${p.referenced}`,
  },
  "customTable.foreign-key-deferrable-target": {
    en: (p) =>
      `Foreign key references a deferrable key of ${p.kind} "${p.name}"`,
    uk: (p) =>
      `Зовнішній ключ посилається на відкладений ключ ${p.kind} "${p.name}"`,
    hint: {
      en: "Postgres rejects a foreign key to a DEFERRABLE primary key or unique constraint; reference a non-deferrable key on the same columns.",
      uk: "Postgres відкидає зовнішній ключ на DEFERRABLE первинний ключ чи UNIQUE; посилайтеся на невідкладений ключ на тих самих колонках.",
    },
  },
  "customTable.fk-action-on-kind-table": {
    en: (p) =>
      `Foreign key ${p.foreignKey} of ${p.table} references a table of a kind with action ${p.action}`,
    uk: (p) =>
      `Зовнішній ключ ${p.foreignKey} таблиці ${p.table} посилається на таблицю виду з дією ${p.action}`,
    hint: {
      en: "A cascade from a table of a kind would run the defaults, checks, index expressions and debt triggers of the adopted table in the middle of a platform command. Use restrict or noAction; remove the child rows in a TypeScript hook of the command or promote the adopted table.",
      uk: "Каскад від таблиці виду виконував би значення за замовчуванням, CHECK, вирази індексів і боргові тригери прийнятої таблиці посеред команди платформи. Задайте restrict чи noAction; дочірні рядки прибирайте TypeScript-хуком команди або промоцією прийнятої таблиці.",
    },
  },
  "customTable.fk-target-not-key": {
    en: (p) =>
      p.reason === "keyOnCustomTable"
        ? `Foreign key to ${p.kind} "${p.name}" must name its columns, not a key`
        : `Foreign key to ${p.kind} "${p.name}" must reference its key`,
    uk: (p) =>
      p.reason === "keyOnCustomTable"
        ? `Зовнішній ключ на ${p.kind} "${p.name}" має називати його колонки, а не ключ`
        : `Зовнішній ключ на ${p.kind} "${p.name}" має посилатися на його ключ`,
    hint: {
      en: (p) => hintOf(FK_TARGET_HINTS, p, "columns").en,
      uk: (p) => hintOf(FK_TARGET_HINTS, p, "columns").uk,
    },
  },
  "customTable.generated-conflict": {
    en: (p) => `Generated column cannot also have ${p.field}`,
    uk: (p) => `Генерована колонка не може мати ще й ${p.field}`,
    hint: {
      en: "The value of a stored generated column comes from its expression.",
      uk: "Значення збереженої генерованої колонки дає її вираз.",
    },
  },
  "customTable.key-column-nullable": {
    en: (p) =>
      `${p.role === "identity" ? "Identity" : "Primary key"} column "${p.column}" must declare notNull: true`,
    uk: (p) =>
      `Колонка ${p.role === "identity" ? "identity" : "первинного ключа"} "${p.column}" мусить мати notNull: true`,
    hint: {
      en: "Set notNull: true (Postgres makes primary key and identity columns NOT NULL).",
      uk: "Задайте notNull: true (Postgres робить колонки первинного ключа й identity NOT NULL).",
    },
  },
  "presentation.unknown-standard-attribute": {
    en: (p) =>
      p.section === undefined
        ? `${p.kind} has no standard attribute "${p.name}" to override`
        : `Tabular section "${p.section}" of ${p.kind} has no standard attribute "${p.name}" to override`,
    uk: (p) =>
      p.section === undefined
        ? `${p.kind} не має стандартного реквізиту "${p.name}", який можна перевизначити`
        : `Таблична частина "${p.section}" виду ${p.kind} не має стандартного реквізиту "${p.name}", який можна перевизначити`,
    hint: {
      en: "Keys of standardAttributeOverrides name standard attributes derived from the kind and its settings, in camelCase or in the project attribute case.",
      uk: "Ключі standardAttributeOverrides називають стандартні реквізити, похідні від виду та його налаштувань, у camelCase або в стилі імен реквізитів проєкту.",
    },
  },
  "physical.name-too-long": {
    en: (p) =>
      `Physical name ${p.name} is longer than 63 bytes and would be truncated by Postgres`,
    uk: (p) =>
      `Фізичне ім'я ${p.name} довше за 63 байти й було б усічене Postgres`,
  },
  "operation.physical-name-too-long": {
    en: (p) =>
      `simetra fix did not assign physical name ${p.name}: the derived name ${p.longest} would exceed 63 bytes`,
    uk: (p) =>
      `simetra fix не призначив фізичне ім'я ${p.name}: похідне ім'я ${p.longest} перевищило б 63 байти`,
    hint: {
      en: "Set a shorter physicalName yourself; it is assigned once and never changes.",
      uk: "Задайте коротше physicalName самі; воно призначається раз і більше не змінюється.",
    },
  },
  // Причини одного коду: зламаний вхідний каталог, `id` у вхідних даних
  // операції (`at` — pointer у вході) або хибний `scopes` мутації `add`
  // (`scopes` — причина, `at` — pointer, `table` — ключ). Усі — «вхід непридатний».
  "operation.input-invalid": {
    en: (p) =>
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
    uk: (p) =>
      p.objects !== undefined
        ? `Вхід objects дозволено лише з колекцією scopeKinds проєкту (у ${p.at}); нічого не змінено`
        : p.scopes !== undefined
          ? `Вхід scopes ${
              p.scopes === "target"
                ? "дозволено лише з колекцією scopeKinds проєкту"
                : p.scopes === "table-unknown"
                  ? `називає ${p.table}, якої немає серед CustomTable проєкту`
                  : `називає ${p.table}, що вже оголошує скоуп: зміна скоупу — інша операція`
            } (у ${p.at}); нічого не змінено`
          : p.at === undefined
            ? "Операція потребує метаданих, що компілюються без помилок; нічого не змінено"
            : `Вхід операції не повинен містити "id" (у ${p.at}): id призначає операція; нічого не змінено`,
    hint: {
      en: (p) =>
        p.objects !== undefined
          ? "Use objects only when adding a scope kind to Project; create other objects with create."
          : p.scopes !== undefined
            ? "Use scopes only when adding a scope kind to Project, and name only CustomTables that have no scope yet."
            : p.at === undefined
              ? "Fix the errors reported with this diagnostic (simetra fix handles missing ids and physical names), then repeat the operation."
              : "Remove the id from the input; a new element gets a fresh id that is never reused.",
      uk: (p) =>
        p.objects !== undefined
          ? "Використовуйте objects лише при додаванні виду скоупу в проєкт; інші об'єкти створюйте через create."
          : p.scopes !== undefined
            ? "Використовуйте scopes лише при додаванні виду скоупу в проєкт і називайте лише CustomTable без скоупу."
            : p.at === undefined
              ? "Виправте помилки, наведені поряд із цією діагностикою (відсутні id і фізичні імена лагодить simetra fix), і повторіть операцію."
              : "Приберіть id із входу; новий елемент отримує свіжий id, який ніколи не перевикористовується.",
    },
  },
  "operation.target-not-found": {
    en: (p) => `Target ${p.target} not found: no element named "${p.name}"`,
    uk: (p) =>
      `Ціль ${p.target} не знайдено: немає елемента з іменем "${p.name}"`,
    hint: {
      en: "Address the target as kind and object name plus a chain of logical element names from the object; Project is only a search root for scope kinds.",
      uk: "Адресуйте ціль видом і іменем об'єкта плюс ланцюжком логічних імен елементів від об'єкта; Project — лише корінь пошуку видів скоупу.",
    },
  },
  "operation.object-exists": {
    en: (p) => `${p.kind} ${p.name} already exists`,
    uk: (p) => `${p.kind} ${p.name} уже існує`,
    hint: {
      en: "Choose another name or change the existing object.",
      uk: "Оберіть інше ім'я або змініть наявний об'єкт.",
    },
  },
  "operation.collection-unknown": {
    en: (p) =>
      `${p.target} has no collection of named elements "${p.collection}"; available: ${p.collections}`,
    uk: (p) =>
      `${p.target} не має колекції іменованих елементів "${p.collection}"; доступні: ${p.collections}`,
    hint: {
      en: "A collection is the key of an array of named elements in the schema of the target.",
      uk: "Колекція — ключ масиву іменованих елементів у схемі цілі.",
    },
  },
  "operation.delete-referenced": {
    en: (p) =>
      `${p.target} cannot be deleted: it is referenced here (${p.role})`,
    uk: (p) =>
      `${p.target} не можна видалити: на нього посилаються тут (${p.role})`,
    hint: {
      en: "Remove or repoint every reference listed, then repeat the deletion.",
      uk: "Приберіть або перенаправте кожне зазначене посилання й повторіть видалення.",
    },
  },
  // Промоція (спека промоції §4, §7.1): вхід — повний мапінг, тож кожна
  // відмова називає місце входу (`at`) чи елемент прийнятої таблиці.
  "promote.column-unplaced": {
    en: (p) =>
      `Column ${p.column} of ${p.table} has no place in the promotion mapping`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} не має місця в мапінгу промоції`,
    hint: {
      en: "Map every column of the adopted table: to a standard attribute of the kind, to an attribute, to the scope, or retire it explicitly.",
      uk: "Розмістіть кожну колонку прийнятої таблиці: у стандартний реквізит виду, у реквізит, у скоуп або явно виведіть її з ужитку.",
    },
  },
  "promote.mapping-unknown": {
    en: (p) =>
      p.reason === "implied"
        ? `The promotion input at ${p.at} classifies a subject that promote records itself with class ${p.class}`
        : `The promotion input at ${p.at} does not fit the model: ${p.detail}`,
    uk: (p) =>
      p.reason === "implied"
        ? `Вхід промоції в ${p.at} класифікує предмет, клас якого promote записує сам: ${p.class}`
        : `Вхід промоції в ${p.at} не відповідає моделі: ${p.detail}`,
    hint: {
      en: (p) =>
        p.reason === "implied"
          ? "Remove the key: a comment carried over verbatim into a description is recorded by promote itself; the input classifies only what needs a decision."
          : p.reason === "scopeColumn"
            ? "Declare `scope` and `scopeColumn` on the CustomTable, naming this column, before the promotion; only the scope column of a table can map to the scope."
            : "Name columns of the adopted table, standard attributes that the target kind has with its settings (canonical camelCase names), each target once, and conversion keys that name a SQL unit or a structural element of the promoted tables.",
      uk: (p) =>
        p.reason === "implied"
          ? "Приберіть ключ: дослівно перенесений в опис коментар promote записує сам; вхід класифікує лише те, що потребує рішення."
          : p.reason === "scopeColumn"
            ? "Оголосіть `scope` і `scopeColumn` на CustomTable з цією колонкою до промоції; на скоуп мапиться лише колонка-носій скоупу таблиці."
            : "Називайте колонки прийнятої таблиці, стандартні реквізити, які цільовий вид має з його налаштуваннями (канонічні camelCase-імена), кожну ціль один раз і ключі конверсій, що називають SQL-одиницю чи структурний елемент промотованих таблиць.",
    },
  },
  "promote.unit-unsupported": {
    en: (p) => `${p.kind} ${p.name} cannot be a promotion target: ${p.detail}`,
    uk: (p) => `${p.kind} ${p.name} не може бути ціллю промоції: ${p.detail}`,
    hint: {
      en: "Promotion takes a catalog, a document without posting or an independent information register, together with their tabular sections; a posting document and its registers are promoted by the registers plan.",
      uk: "Промоція приймає довідник, документ без проведення або незалежний регістр відомостей разом із їхніми табличними частинами; документ із проведенням і його регістри промотує план регістрів.",
    },
  },
  "promote.reference-not-promoted": {
    en: (p) =>
      `${p.table} references ${p.target}, an adopted table outside the promotion unit`,
    uk: (p) =>
      `${p.table} посилається на ${p.target} — прийняту таблицю поза одиницею промоції`,
    hint: {
      en: "Promote the referenced table first, promote it in the same unit, or retire the referencing column.",
      uk: "Спершу промотуйте таблицю-ціль, промотуйте її в тій самій одиниці або виведіть колонку-посилання з ужитку.",
    },
  },
  "promote.retired-referenced": {
    en: (p) =>
      `Column ${p.column} of ${p.table} is referenced here (${p.role}), but the promotion leaves no attribute for it`,
    uk: (p) =>
      `На колонку ${p.column} таблиці ${p.table} тут посилаються (${p.role}), а промоція не лишає для неї реквізиту`,
    hint: {
      en: "A retired column and the scope carrier are not attributes of the kind: repoint or remove the reference, or map the column to an attribute or a standard attribute.",
      uk: "Виведена з ужитку колонка й носій скоупу не є реквізитами виду: перенаправте чи приберіть посилання або змапте колонку на реквізит чи стандартний реквізит.",
    },
  },
  "promote.unclassified": {
    en: (p) =>
      p.allowed !== undefined
        ? `${p.subject} has conversion class ${p.class}, and only ${p.allowed} is allowed for it`
        : p.line === undefined
          ? `${p.subject} has no conversion class in the promotion input`
          : `${p.subject} at line ${p.line} has no conversion class in the promotion input`,
    uk: (p) =>
      p.allowed !== undefined
        ? `${p.subject} має клас конверсії ${p.class}, а для нього допустимий лише ${p.allowed}`
        : p.line === undefined
          ? `${p.subject} не має класу конверсії у вході промоції`
          : `${p.subject} у рядку ${p.line} не має класу конверсії у вході промоції`,
    hint: {
      en: "Name it in conversions with a class: platform, property, rowRule, metadata, applicationCode or removed. The promotion removes it from the files and records the class. A comment that the kind has no place for is only removed: the kind describes its standard attributes itself.",
      uk: "Назвіть його в conversions із класом: platform, property, rowRule, metadata, applicationCode чи removed. Промоція знімає його з файлів і пише клас у запис. Коментар, якому у виді немає місця, лише знімається: стандартні реквізити описує сам вид.",
    },
  },
  "rights.snapshot-source-unknown": {
    en: (p) =>
      `The actor facts "${p.fact}" read ${p.relation} (through ${p.via}), which is neither a table of a kind nor a known exemption, so the actor snapshot cannot watch its changes`,
    uk: (p) =>
      `Факти актора «${p.fact}» читають ${p.relation} (через ${p.via}) — ні таблицю виду, ні відомий виняток, тож знімок актора не стереже її змін`,
    hint: {
      en: "A command takes the rights of its actor at the start of its transaction: the platform snapshots the facts before the first change of a table they read. Read only tables of kinds, adopted tables (CustomTable) and model views over them in the functions that give dimension values and scope sets.",
      uk: "Команда бере права свого актора на початок транзакції: платформа знімає факти до першої зміни таблиці, яку вони читають. У функціях значень виміру й множини скоупу читайте лише таблиці видів, прийняті таблиці (CustomTable) і подання моделі над ними.",
    },
  },
  "rights.signal-source-unknown": {
    en: (p) =>
      `The actor facts "${p.facts}" read ${p.table}, which is neither a rights catalog, a membership catalog, Users, a dimension relation nor a rights container, so the platform cannot tell whose rights its changes touch`,
    uk: (p) =>
      `Факти актора «${p.facts}» читають ${p.table} — ні довідник прав, ні довідник членства, ні «Користувачі», ні зв'язок виміру, ні контейнер прав, тож платформа не знає, чиї права змінює її зміна`,
    hint: {
      en: "A change of a table the rights facts read sends a rights signal to the users it affects. Read such a table only from the functions that give dimension values and scope sets (they refresh on the interval), or model the fact with a rights catalog, a membership catalog or a dimension relation.",
      uk: "Зміна таблиці, яку читають факти прав, шле сигнал прав користувачам, яких вона стосується. Читайте таку таблицю лише у функціях значень виміру й множини скоупу (вони свіжіють за інтервалом) або опишіть факт довідником прав, довідником членства чи зв'язком виміру.",
    },
  },
  "rights.snapshot-exempt-writer": {
    en: (p) =>
      `${exemptWriter(p).en} lets commands write ${p.table}, which feeds the actor facts without an actor snapshot trigger`,
    uk: (p) =>
      `${exemptWriter(p).uk} дає командам писати ${p.table}, що живить факти актора без тригера знімка`,
    hint: {
      en: (p) => exemptWriterHint(p).en,
      uk: (p) => exemptWriterHint(p).uk,
    },
  },
  "promote.write-path": {
    en: (p) =>
      `${p.writers} can write ${p.table} directly (${p.detail}; ${p.identity} at line ${p.line}), and the promotion would take that away`,
    uk: (p) =>
      `${p.writers} може писати ${p.table} напряму (${p.detail}; ${p.identity} у рядку ${p.line}), а промоція це право забрала б`,
    hint: {
      en: "Only commands write a table of a kind. Move the writer to commands of the object first, then remove the privilege from the named statement and promote (for ALTER DEFAULT PRIVILEGES remove the statement or narrow it to SELECT, whatever role FOR ROLE names); or keep the table a CustomTable while something writes it directly. Reading does not stop the promotion.",
      uk: "Таблицю виду пишуть лише команди. Спершу переведіть письменника на команди об'єкта, потім приберіть привілей із названого оператора й промотуйте (ALTER DEFAULT PRIVILEGES приберіть чи звузьте до SELECT, хоч би яку роль називав FOR ROLE); або лишіть таблицю CustomTable, доки хтось пише її напряму. Читання промоції не зупиняє.",
    },
  },
  "promote.debt-writes-table": {
    en: (p) =>
      `${p.identity} at line ${p.line} runs ${p.statement} on ${p.table}, which the promotion turns into a table of a kind`,
    uk: (p) =>
      `${p.identity} у рядку ${p.line} виконує ${p.statement} над ${p.table}, яку промоція робить таблицею виду`,
    hint: {
      en: "Only the platform writes a table of a kind, so the promotion does not carry over code that writes the promoted table. Remove the write from each listed unit before promoting: run it as a command of the object after the promotion or write it in a TypeScript hook.",
      uk: "Таблицю виду пише лише платформа, тож промоція не переносить код, що пише промотовану таблицю. Приберіть запис з кожної названої одиниці до промоції: після неї виконайте його командою об'єкта або запишіть у TypeScript-хуку.",
    },
  },
  "promote.cascade-to-restrict": {
    en: (p) =>
      `The promotion turns foreign key ${p.foreignKey} of ${p.table} (${p.columns}) from ${p.event === "update" ? "on update " : ""}${p.action} into restrict: ${p.event === "update" ? "changing the referenced key of a row of the promoted object that has child rows" : "deleting a row of the promoted object that has child rows"} is refused, and the child rows are removed by a TypeScript hook (P4) or by promoting the child table`,
    uk: (p) =>
      `Промоція переводить зовнішній ключ ${p.foreignKey} таблиці ${p.table} (${p.columns}) з ${p.event === "update" ? "on update " : ""}${p.action} у restrict: ${p.event === "update" ? "зміна ключа, на який посилаються, у рядку промотованого об'єкта з дочірніми рядками" : "видалення рядка промотованого об'єкта з дочірніми рядками"} відмовляє, а дочірні рядки прибирає TypeScript-хук (П4) або промоція дочірньої таблиці`,
    hint: {
      en: "Only the platform writes a table of a kind, and a cascade from it would run the code of the adopted table in the middle of a command. The apply plan lists this change as a delete: item (on delete) or an update: item (on update) that needs explicit permission.",
      uk: "Таблицю виду пише лише платформа, а каскад від неї виконував би код прийнятої таблиці посеред команди. План застосування показує цю зміну пунктом delete: (on delete) чи update: (on update), якому потрібен явний дозвіл.",
    },
  },
  "promote.provider-user-reference": {
    en: (p) =>
      `Column ${p.column} of ${p.table} references the users table of the database provider`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} посилається на таблицю користувачів провайдера бази`,
    hint: {
      en: 'Such a column is promoted only as { "to": "scope" } of a scope kind whose root is that table.',
      uk: 'Таку колонку промотують лише як { "to": "scope" } виду скоупу, корінь якого — ця таблиця.',
    },
  },
  "promote.enum-labels": {
    en: (p) =>
      `Column ${p.column} of ${p.table} has enum type ${p.enum}: it maps only to a Ref to an Enumeration whose value labels include ${p.labels}`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} має енам-тип ${p.enum}: її мапять лише на Ref до перерахування, мітки значень якого включають ${p.labels}`,
    hint: {
      en: "Create the Enumeration with these value labels (physicalName of the values) or map the column to a Ref to an existing one.",
      uk: "Створіть перерахування з цими мітками значень (physicalName значень) або змапте колонку на Ref до наявного.",
    },
  },
  "promote.type-unsupported": {
    en: (p) =>
      p.reason === "nullable-scope"
        ? `Column ${p.column} of ${p.table} allows NULL, and the scope column of the kind is NOT NULL`
        : `Column ${p.column} of ${p.table} cannot become an attribute of the kind: ${p.detail}`,
    uk: (p) =>
      p.reason === "nullable-scope"
        ? `Колонка ${p.column} таблиці ${p.table} допускає NULL, а колонка скоупу виду — NOT NULL`
        : `Колонка ${p.column} таблиці ${p.table} не може стати реквізитом виду: ${p.detail}`,
    hint: {
      en: (p) =>
        p.reason === "nullable-scope"
          ? "A fill step does not assign tenants: mark the column notNull in the CustomTable, apply it through the normal pipeline (it fails on existing NULLs, so fix that data first), then promote."
          : "Retire the column or change it in the adopted table first: a raw type, a generated or identity column and an explicit collation have no attribute counterpart, and a foreign key becomes a Ref only as a single column referencing the key of a metadata object.",
      uk: (p) =>
        p.reason === "nullable-scope"
          ? "Крок fill тенантів не призначає: позначте колонку notNull у CustomTable, застосуйте це звичайним конвеєром (він впаде на наявних NULL, тож спершу виправте ці дані), потім промотуйте."
          : "Виведіть колонку з ужитку або спершу змініть її в прийнятій таблиці: сирий тип, генерована чи identity-колонка й явна колляція не мають відповідника в реквізиті, а FK стає Ref лише однією колонкою на ключ об'єкта метаданих.",
    },
  },
  "promote.default-unplaced": {
    en: (p) =>
      `Column ${p.column} of ${p.table} has a default, and the attribute it maps to has none`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} має значення за замовчуванням, а реквізит, на який її змаплено, — ні`,
    hint: {
      en: (p) =>
        `Give the element a defaultValue, or classify the default in conversions as "${p.subject}".`,
      uk: (p) =>
        `Задайте елементу defaultValue або класифікуйте значення в conversions як "${p.subject}".`,
    },
  },
  "promote.fill-missing": {
    en: (p) =>
      p.reason === "nullable-source"
        ? `${p.column} of ${p.kind} ${p.name} is NOT NULL, its source column ${p.source} allows NULL, and nothing fills it`
        : p.reason === "new-attribute"
          ? `Attribute ${p.column} of ${p.kind} ${p.name} is required without a defaultValue, no column carries it, and nothing fills it`
          : `Standard attribute ${p.column} of ${p.kind} ${p.name} is NOT NULL without a default, and nothing fills it`,
    uk: (p) =>
      p.reason === "nullable-source"
        ? `${p.column} виду ${p.kind} ${p.name} — NOT NULL, його колонка-джерело ${p.source} допускає NULL, а заповнити його нічим`
        : p.reason === "new-attribute"
          ? `Реквізит ${p.column} виду ${p.kind} ${p.name} обов'язковий без defaultValue, жодна колонка його не несе, а заповнити його нічим`
          : `Стандартний реквізит ${p.column} виду ${p.kind} ${p.name} — NOT NULL без значення за замовчуванням, а заповнити його нічим`,
    hint: {
      en: "Map a column of the adopted table to it, give a new attribute a defaultValue, or add a fill step that computes it. A default does not fill existing NULLs, so a nullable source needs a fill step even when the kind gives the column a default. The key is never filled: it carries the row's identity, so map the table's key column to it.",
      uk: "Змапте на нього колонку прийнятої таблиці, дайте новому реквізиту defaultValue або додайте крок fill, що його обчислює. Значення за замовчуванням не заповнює наявних NULL, тож джерело з NULL потребує кроку fill, навіть коли вид дає колонці значення за замовчуванням. Ключ не заповнюється ніколи: він несе ідентичність рядка, тож змапте на нього ключову колонку таблиці.",
    },
  },
  "promote.expression-invalid": {
    en: (p) =>
      `Fill expression ${p.expression} is not allowed: ${fillProblem(p.reason, "en")}`,
    uk: (p) =>
      `Вираз заповнення ${p.expression} не дозволено: ${fillProblem(p.reason, "uk")}`,
    hint: {
      en: "A fill expression is one deterministic scalar expression over the columns of its own table, in old names: no subqueries, aggregates without OVER, or other tables, and a window ordered by the table key; the table needs a single-column key. It calls only IMMUTABLE functions of pg_catalog and functions of the model declared IMMUTABLE, the latter qualified with their schema: the step runs with search_path = pg_catalog, pg_temp. Transaction time (now(), current_timestamp, 'now'::timestamptz) is allowed except in a repair, that is, a mapped target written other than coalesce(<its column>, <value>), and a repair casts to a date or time type only a plain string literal.",
      uk: "Вираз заповнення — один детермінований скалярний вираз над колонками своєї таблиці в старих іменах: без підзапитів, агрегатів без OVER чи інших таблиць, а вікно впорядковане ключем таблиці; таблиця потребує одноколонкового ключа. Він викликає лише IMMUTABLE-функції pg_catalog і функції моделі, явно оголошені IMMUTABLE, — останні кваліфікованими схемою: крок виконується з search_path = pg_catalog, pg_temp. Час транзакції (now(), current_timestamp, 'now'::timestamptz) дозволено всюди, крім ремонту — змапленої цілі, записаної інакше, ніж coalesce(<своя колонка>, <значення>), — а ремонт приводить до типу дати чи часу лише звичайний рядковий літерал.",
    },
  },
  "promote.debt-text-reference": {
    en: (p) =>
      `${p.identity} at line ${p.line} is verbatim SQL that reads a promoted table, and its text does not follow the promotion`,
    uk: (p) =>
      `${p.identity} у рядку ${p.line} — дослівний SQL, що читає промотовану таблицю, і його текст не йде за промоцією`,
    hint: {
      en: "Only functions are rewritten: rewrite or drop this unit by hand before promoting.",
      uk: "Переписуються лише функції: перепишіть чи зніміть цю одиницю вручну до промоції.",
    },
  },
  "promote.text-conflict": {
    en: (p) =>
      `The SQL units of ${p.file} cannot be cut or rewritten one by one: ${p.detail}`,
    uk: (p) =>
      `SQL-одиниці ${p.file} не вирізати й не переписати поодинці: ${p.detail}`,
    hint: {
      en: "Put each statement of the file on its own line and promote again.",
      uk: "Розмістіть кожен оператор файлу в окремому рядку й повторіть промоцію.",
    },
  },
  "promote.property-not-equivalent": {
    en: (p) =>
      `The adopted ${KIND_WORD.en[String(p.kind)] ?? p.kind} ${p.name} is classified \`property\`, but the kind recreates it differently: ${p.detail}`,
    uk: (p) =>
      `Прийнятий ${KIND_WORD.uk[String(p.kind)] ?? p.kind} ${p.name} має клас \`property\`, але вид відтворює його інакше: ${p.detail}`,
    hint: {
      en: "Classify it removed (the plan then needs permission to drop it) or keep the table a CustomTable. The metamodel does not express a DEFERRABLE attribute, so such an element cannot be property.",
      uk: "Класифікуйте його removed (план тоді потребує дозволу на видалення) або лишіть таблицю CustomTable. Метамодель не виражає DEFERRABLE-реквізит, тож такий елемент не може бути property.",
    },
  },
  "engine.diagnostic": {
    en: (p) => `Schema engine reported ${p.engineCode}: ${p.detail}`,
    uk: (p) => `Рушій схеми повідомив ${p.engineCode}: ${p.detail}`,
    hint: {
      en: "The engine code is in the diagnostic's engineCode field; check the named object in the schema engine's documentation.",
      uk: "Код рушія — у полі engineCode діагностики; перевірте названий об'єкт за документацією рушія схеми.",
    },
  },
  "engine.unmodeled-drift": {
    en: (p) =>
      `Desired state has an object the schema engine does not model, so the plan cannot create it on the target: ${p.detail}`,
    uk: (p) =>
      `Бажаний стан має об'єкт, якого рушій схеми не моделює, тож план не створить його на цілі: ${p.detail}`,
    hint: {
      en: "A planned statement that depends on this object will fail on the target; create the object on the target first or remove it from the desired state.",
      uk: "Запланований оператор, що залежить від цього об'єкта, впаде на цілі; спершу створіть об'єкт на цілі або приберіть його з бажаного стану.",
    },
  },
  "engine.shadow-load-failed": {
    en: (p) =>
      `Desired state did not load into the shadow database: ${p.detail}`,
    uk: (p) => `Бажаний стан не завантажився в тіньову базу: ${p.detail}`,
    hint: {
      en: "Fix the SQL statement named in the message; the shadow is a fresh database seeded with the provider's base state.",
      uk: "Виправте SQL-оператор, названий у повідомленні; тінь — свіжа база, засіяна базовим станом провайдера.",
    },
  },
  "engine.shadow-drop-failed": {
    en: (p) =>
      `The shadow database ${p.shadow} could not be dropped${p.sqlstate === undefined ? "" : ` (SQLSTATE ${p.sqlstate})`}; it is left on the cluster.`,
    uk: (p) =>
      `Тіньову базу ${p.shadow} не вдалося видалити${p.sqlstate === undefined ? "" : ` (SQLSTATE ${p.sqlstate})`}; вона лишилась на кластері.`,
    hint: {
      en: "The run's result stands; drop the named database as a role that may drop it (for example a superuser).",
      uk: "Результат запуску чинний; видаліть названу базу від ролі, якій це дозволено (наприклад, суперкористувача).",
    },
  },
  "engine.desired-rejected": {
    en: (p) => `Desired state was rejected: ${p.detail}`,
    uk: (p) => `Бажаний стан відхилено: ${p.detail}`,
    hint: {
      en: "The schema engine refused the desired SQL before planning (empty input, cluster DDL such as roles, an extension the shadow cannot run, or a failed provider seed); fix the cause named in the message.",
      uk: "Рушій схеми відмовив бажаному SQL до планування (порожній вхід, кластерний DDL на кшталт ролей, розширення, яке тінь не виконає, або збій засіву провайдера); усуньте причину з повідомлення.",
    },
  },
  "engine.clone-failed": {
    en: (p) =>
      `The current target state could not be reproduced in a copy: ${p.detail}`,
    uk: (p) => `Поточний стан цілі не відтворився в копії: ${p.detail}`,
    hint: {
      en: "The copy is a fresh shadow seeded with the provider's base state, so the cause is in the target or the environment, not in the metadata: an extension the shadow cannot install, the provider seed, or the shadow connection mode (use a direct or session connection). Fix the cause named in the message.",
      uk: "Копія — свіжа тінь, засіяна базовим станом провайдера, тож причина в цілі чи середовищі, а не в метаданих: розширення, якого тінь не встановить, засів провайдера або режим з'єднання тіні (потрібне пряме чи сесійне з'єднання). Усуньте причину з повідомлення.",
    },
  },
  "engine.environment-failed": {
    en: (p) =>
      `The environment of the target could not be reproduced in the shadow before seeding: ${p.detail}`,
    uk: (p) => `Середовище цілі не відтворилося в тіні до засіву: ${p.detail}`,
    hint: {
      en: "The shadow receives, verbatim, the functions of the target's external triggers on provider tables. The target and its triggers are untouched. Move the function named in the message to a schema the applying role can create objects in, or fix what its definition needs at creation time, and plan again.",
      uk: "Тінь отримує дослівно функції зовнішніх тригерів цілі на таблицях провайдера. Ціль і її тригери не змінено. Перенесіть названу функцію в схему, де роль застосування може створювати об'єкти, або виправте те, що потрібне її визначенню під час створення, і сплануйте знову.",
    },
  },
  "engine.preamble-unknown": {
    en: (p) =>
      `The schema engine's plan preamble sets ${p.name} = ${p.value}, which is not on the allowed list`,
    uk: (p) =>
      `Преамбула плану рушія схеми виставляє ${p.name} = ${p.value}, чого немає в дозволеному переліку`,
    hint: {
      en: "The executor sets only the allowed session settings, so this plan was not applied as written. The installed schema engine emits a setting this platform version does not know; update the platform or pin the engine version.",
      uk: "Виконавець виставляє лише дозволені налаштування сесії, тож цей план не застосовано як є. Встановлений рушій схеми видає налаштування, якого ця версія платформи не знає; оновіть платформу або зафіксуйте версію рушія.",
    },
  },
  "engine.unrepresentable": {
    en: (p) =>
      `${p.object}: property ${p.property} cannot be represented in the catalog model: ${p.detail}`,
    uk: (p) =>
      `${p.object}: властивість ${p.property} не виражається в моделі каталогу: ${p.detail}`,
    hint: {
      en: "The database holds a form the model has no field or SQL unit for; bring the object to a form the metadata can declare, or extend the model first.",
      uk: "База тримає форму, для якої модель не має ні поля, ні SQL-одиниці; приведіть об'єкт до форми, яку можуть оголосити метадані, або спершу розширте модель.",
    },
  },
  "engine.unmodeled-class": {
    en: (p) =>
      `${p.count} object(s) of class ${p.class} in the managed boundary have no fact in the schema engine, so the catalog model cannot see them`,
    uk: (p) =>
      `${p.count} об'єкт(ів) класу ${p.class} у межі керування не мають факту в рушії схеми, тож модель каталогу їх не бачить`,
    hint: {
      en: "The schema engine does not model this class, so neither the comparison nor a plan would ever mention these objects; remove them from the managed schemas or keep them outside the managed boundary.",
      uk: "Рушій схеми не моделює цей клас, тож ні звірка, ні план ніколи не згадали б ці об'єкти; приберіть їх із керованих схем або тримайте поза межею керування.",
    },
  },
  "engine.census-mismatch": {
    en: (p) =>
      `Class ${p.class} has ${p.census} object(s) in the managed boundary, but the schema engine extracted ${p.engine}`,
    uk: (p) =>
      `Клас ${p.class} має ${p.census} об'єкт(ів) у межі керування, а рушій схеми витягнув ${p.engine}`,
    hint: {
      en: "The engine skipped or added objects of a class it models, so the catalog model would silently differ from the database; find the objects the engine policy or extraction treats differently.",
      uk: "Рушій пропустив або додав об'єкти класу, який він моделює, тож модель каталогу тихо розійшлася б із базою; знайдіть об'єкти, які політика чи екстракт рушія обробляє інакше.",
    },
  },
  "engine.unmodeled-property": {
    en: (p) =>
      `${p.count} object(s) in the managed boundary have a non-default ${p.property}, which the schema engine does not read, so the catalog model cannot see it`,
    uk: (p) =>
      `${p.count} об'єкт(ів) у межі керування мають нетипове значення властивості ${p.property}, якої рушій схеми не читає, тож модель каталогу її не бачить`,
    hint: {
      en: "The catalog model does not express physical storage parameters (storage, compression, statistics target, column options, access method, CLUSTER); reset them to the default or keep the object outside the managed boundary.",
      uk: "Модель каталогу не виражає фізичних параметрів зберігання (storage, compression, statistics target, опції колонки, метод доступу, CLUSTER); поверніть типові значення або тримайте об'єкт поза межею керування.",
    },
  },
  "engine.owner-not-member": {
    en: (p) =>
      `${p.count} object(s) in the managed boundary are owned by a role the connecting role is not a member of, so the schema engine cannot read the database: ${p.objects}`,
    uk: (p) =>
      `Об'єктів у межі керування, якими володіє роль, членом якої роль підключення не є, тож рушій схеми не може прочитати базу: ${p.count}: ${p.objects}`,
    hint: {
      en: `Nothing was compared. ${OWNER_RECIPE.en}, and compare again.`,
      uk: `Нічого не порівняно. ${OWNER_RECIPE.uk} й порівняйте знову.`,
    },
  },
  "engine.out-of-scope": {
    en: (p) =>
      `${p.object} lies outside the boundary the schema engine compares, so a comparison would never see it: ${outOfScopeReason(p)?.en(p) ?? p.reason}`,
    uk: (p) =>
      `${p.object} лежить поза межею, яку порівнює рушій схеми, тож звірка ніколи його не побачить: ${outOfScopeReason(p)?.uk(p) ?? p.reason}`,
    hint: {
      en: "In a provider schema the application owns only policies and triggers on the provider's surface tables, with a trigger function in a schema of the application, from an extension or built in; move the object into a schema of the application, scope default privileges with IN SCHEMA, and leave provider extensions to the provider.",
      uk: "У схемі провайдера застосунку належать лише політики й тригери на таблицях поверхні провайдера, з функцією тригера в схемі застосунку, з розширення чи вбудованою; перенесіть об'єкт у схему застосунку, обмежте типові привілеї через IN SCHEMA, а розширення провайдера лишіть провайдерові.",
    },
  },
  "apply.state-format": {
    en: (p) =>
      `The apply state in schema simetra has format ${p.found}, which this platform version cannot read`,
    uk: (p) =>
      `Стан застосування в схемі simetra має форму ${p.found}, якої ця версія платформи не читає`,
    hint: {
      en: "The state was written by another platform version; apply with the version that wrote it. The format is never guessed, so nothing is planned or applied over it.",
      uk: "Стан записала інша версія платформи; застосовуйте версією, що його записала. Форму ніколи не вгадуємо, тож поверх неї нічого не плануємо й не застосовуємо.",
    },
  },
  "apply.ledger-without-marker": {
    en: () =>
      "The apply ledger in schema simetra has records but the marker row is missing: the apply state is damaged, this is not a first apply",
    uk: () =>
      "Журнал застосувань у схемі simetra має записи, а рядка marker немає: стан застосування пошкоджено, це не перше застосування",
    hint: {
      en: "Restore the marker from a backup of the database before applying; a first apply would treat a database with history as new.",
      uk: "Перед застосуванням відновіть marker із резервної копії бази: перше застосування вважало б базу з історією новою.",
    },
  },
  "apply.cascade": {
    en: (p) =>
      `Plan step ${p.step} runs ${p.verb} with CASCADE, which extends it to dependent objects that the plan does not name`,
    uk: (p) =>
      `Крок плану ${p.step} виконує ${p.verb} з CASCADE, а це поширює його на залежні об'єкти, яких план не називає`,
    hint: {
      en: "The platform never runs DROP, TRUNCATE or REVOKE with CASCADE, and no permission allows it. Every affected object must be a step of its own; report the plan as an engine defect.",
      uk: "Платформа ніколи не виконує DROP, TRUNCATE чи REVOKE з CASCADE, і жоден дозвіл цього не змінює. Кожен зачеплений об'єкт мусить бути окремим кроком; повідомте про план як про дефект двигуна.",
    },
  },
  "apply.non-transactional": {
    en: (p) =>
      `Plan step ${p.step} cannot run inside a transaction, and a plan is applied in one transaction`,
    uk: (p) =>
      `Крок плану ${p.step} не може виконуватися в транзакції, а план застосовується однією транзакцією`,
    hint: {
      en: "Running such steps separately is not supported yet; change the metadata so that the plan does not need this step.",
      uk: "Окреме виконання таких кроків ще не підтримується; змініть метадані так, щоб план не потребував цього кроку.",
    },
  },
  "apply.commit-boundary": {
    en: (p) =>
      `Plan step ${p.step} uses the result of an earlier step that must be committed first (such as a new enum value), so the plan cannot run in one transaction`,
    uk: (p) =>
      `Крок плану ${p.step} вживає результат попереднього кроку, який треба спершу закомітити (наприклад, нове значення енаму), тож план не виконати однією транзакцією`,
    hint: {
      en: "Split the metadata change into two applies: first the change the step depends on, then the rest.",
      uk: "Розбийте зміну метаданих на два застосування: спершу те, від чого залежить крок, потім решту.",
    },
  },
  "apply.permission-required": {
    en: (p) =>
      `Plan items ${p.items} need explicit permission: a step that drops data or relaxes a guarantee, drift (a change made to the database outside the platform), a right wider than the database gives now, or a promotion's access change, delete or update semantics, removal or repair of existing values${
        p.access === undefined
          ? ""
          : `. The plan changes access: ${p.access}. Rule: a change that gives a role or PUBLIC a right it does not have on an existing object, and any access change of a promoted table, is applied only with its access: item allowed`
      }`,
    uk: (p) =>
      `Пункти плану ${p.items} потребують явного дозволу: крок, що знищує дані чи знімає гарантію, дрейф (зміна бази повз платформу), право, ширше за те, що база дає зараз, або зміна доступу, семантика видалення чи оновлення, видалення чи ремонт наявних значень промоції${
        p.access === undefined
          ? ""
          : `. План змінює доступ: ${p.access}. Правило: зміна, що дає ролі чи PUBLIC право, якого вони на наявному об'єкті не мають, і будь-яка зміна доступу промотованої таблиці застосовується лише з дозволеним пунктом access:`
      }`,
    hint: {
      en: (p) =>
        `Review these items in the plan and allow each one: a step by its id, drift by the word drift, any other item by its token, as the plan prints it.${
          p.allowList !== undefined
            ? ` A name here has a comma, and the command line splits its allow value on commas: call the apply tool over MCP and add these items to its allow list: ${p.allowList}.`
            : p.allow === undefined
              ? ""
              : ` For the access change add --allow '${p.allow}' (the allow list of the apply tool over MCP).`
        }${
          p.access === undefined
            ? ""
            : " If the access must stay as it is, narrow the grant in the metadata or sql/ and plan again."
        }`,
      uk: (p) =>
        `Перегляньте ці пункти в плані й дозвольте кожен: крок — за його id, дрейф — словом drift, решту — токеном, як його друкує план.${
          p.allowList !== undefined
            ? ` Ім'я тут містить кому, а командний рядок ділить значення allow за комою: викличте інструмент apply через MCP і додайте ці пункти до його списку allow: ${p.allowList}.`
            : p.allow === undefined
              ? ""
              : ` Для зміни доступу додайте --allow '${p.allow}' (через MCP — список allow інструмента apply).`
        }${
          p.access === undefined
            ? ""
            : " Якщо доступ має лишитися, звузьте грант у метаданих чи sql/ і сплануйте знову."
        }`,
    },
  },
  "apply.permission-unknown": {
    en: (p) =>
      `Allowed items ${p.items} are not in the plan or need no permission`,
    uk: (p) =>
      `Дозволені пункти ${p.items} відсутні в плані або не потребують дозволу`,
    hint: {
      en: "Allow only the ids of destructive and relaxation steps of this plan, drift only when the plan reports drift, and only the items the plan lists, each by its token as the plan prints it; a stale item means the permission was given for another plan.",
      uk: "Дозволяйте лише id деструктивних кроків і послаблень цього плану, drift — лише коли план повідомляє дрейф, і лише ті пункти, які план перелічує, — кожен токеном, як його друкує план; застарілий пункт означає, що дозвіл давали іншому плану.",
    },
  },
  "apply.first-apply": {
    en: () =>
      "The database has no apply state: this is the first apply, so there is no recorded state to check for drift",
    uk: () =>
      "База не має стану застосування: це перше застосування, тож дрейф немає з чим порівнювати",
  },
  "apply.drift": {
    en: (p) =>
      `The database differs from the state recorded at the last apply${p.sections === "" ? "" : `; catalog fingerprint sections: ${p.sections}`}${p.count === 0 ? "" : `; catalog model differences (${p.count}): ${p.paths}`}`,
    uk: (p) =>
      `База відрізняється від стану, зафіксованого при останньому застосуванні${p.sections === "" ? "" : `; секції відбитка каталогу: ${p.sections}`}${p.count === 0 ? "" : `; відмінності моделі каталогу (${p.count}): ${p.paths}`}`,
    hint: {
      en: "Someone changed the database outside the platform. The plan starts from the live database, so its steps show what happens to the drifted objects; review them and allow drift to apply, or bring the database back and plan again.",
      uk: "Хтось змінив базу повз платформу. План починається від живої бази, тож його кроки показують, що станеться з об'єктами, які дрейфнули; перегляньте їх і дозвольте drift, щоб застосувати, або поверніть базу й сплануйте знову.",
    },
  },
  "apply.drift-partial": {
    en: (p) => driftPartial(p).en(p),
    uk: (p) => driftPartial(p).uk(p),
    hint: {
      en: (p) => driftPartial(p).hint.en,
      uk: (p) => driftPartial(p).hint.uk,
    },
  },
  "apply.drift-unverifiable": {
    en: (p) =>
      `The catalog fingerprint algorithm changed since the last apply (${p.fingerprintFrom} → ${p.fingerprintTo}) and ${p.count} SQL units recorded then do not read back as units of this platform version, so drift cannot be checked and the plan carries it as drift to accept`,
    uk: (p) =>
      `Від останнього застосування змінився алгоритм відбитка каталогу (${p.fingerprintFrom} → ${p.fingerprintTo}), а ${p.count} SQL-одиниць, записаних тоді, не читаються як одиниці цієї версії платформи, тож дрейф перевірити нічим, і план несе його як дрейф до прийняття`,
    hint: {
      en: "Make sure nobody changed the database outside the platform since the last apply, review the plan steps, and allow drift to apply; the next apply records the state again.",
      uk: "Переконайтеся, що від останнього застосування базу ніхто не змінював повз платформу, перегляньте кроки плану й дозвольте drift, щоб застосувати; наступне застосування запише стан знову.",
    },
  },
  "apply.versions-changed": {
    en: (p) =>
      `Both the schema engine (${p.engineFrom} → ${p.engineTo}) and the catalog fingerprint (${p.fingerprintFrom} → ${p.fingerprintTo}) changed since the last apply, so drift cannot be checked and the plan carries it as drift to accept`,
    uk: (p) =>
      `Від останнього застосування змінились і двигун схеми (${p.engineFrom} → ${p.engineTo}), і відбиток каталогу (${p.fingerprintFrom} → ${p.fingerprintTo}), тож дрейф перевірити нічим, і план несе його як дрейф до прийняття`,
    hint: {
      en: "Make sure nobody changed the database outside the platform since the last apply, review the plan steps, and allow drift to apply.",
      uk: "Переконайтеся, що від останнього застосування базу ніхто не змінював повз платформу, перегляньте кроки плану й дозвольте drift, щоб застосувати.",
    },
  },
  "apply.primary-language-changed": {
    en: (p) =>
      `The languages table ${p.table} on the target does not match the primary language "${p.language}" of the configuration: the primary language is assigned once, and the seed would not change it`,
    uk: (p) =>
      `Таблиця мов ${p.table} на цілі не відповідає основній мові "${p.language}" конфігурації: основну мову призначають один раз, і засів її не змінить`,
    hint: {
      en: "Restore primaryDataLanguage in project.meta.json to the code of the primary language in the database; a row with the primary code or the primary flag must be the seeded primary row.",
      uk: "Поверніть primaryDataLanguage у project.meta.json до коду основної мови в базі; рядок з кодом основної чи ознакою основної має бути засіяним рядком основної мови.",
    },
  },
  "apply.plan-versions": {
    en: (p) =>
      `The plan was built with ${p.field} ${p.plan}, but the current one is ${p.current}`,
    uk: (p) =>
      `План побудовано з ${p.field} ${p.plan}, а поточне значення — ${p.current}`,
    hint: {
      en: "Plan again with the current platform: a plan applies only with the versions that built and proved it.",
      uk: "Сплануйте знову поточною платформою: план застосовується лише з тими версіями, що його побудували й довели.",
    },
  },
  "apply.plan-format": {
    en: (p) =>
      `The plan format ${p.found} is not supported (this platform reads plan format ${p.supported}), so rebuild the plan`,
    uk: (p) =>
      `Формат плану ${p.found} не підтримується (ця платформа читає формат плану ${p.supported}), тож побудуйте план наново`,
    hint: {
      en: "Nothing was written. Plan again with the current platform and review the new plan before applying it.",
      uk: "Нічого не записано. Сплануйте знову поточною платформою й перегляньте новий план перед застосуванням.",
    },
  },
  "apply.plan-hash": {
    en: (p) =>
      `The plan file ${p.file} does not carry the confirmed plan hash ${p.planHash}: it is another plan, or it was edited after planning`,
    uk: (p) =>
      `Файл плану ${p.file} не має підтвердженого хешу плану ${p.planHash}: це інший план, або його змінено після планування`,
    hint: {
      en: "Nothing was written. Apply only the plan that was reviewed: plan again, review the plan and pass its planHash.",
      uk: "Нічого не записано. Застосовуйте лише переглянутий план: сплануйте знову, перегляньте план і передайте його planHash.",
    },
  },
  "apply.plan-stale": {
    en: (p) =>
      `The plan leads to snapshot ${p.plan}, but the metadata now compiles to ${p.current}`,
    uk: (p) =>
      `План веде до знімка ${p.plan}, а метадані тепер компілюються в ${p.current}`,
    hint: {
      en: "Nothing was written. The metadata changed after planning; plan again and review the new plan.",
      uk: "Нічого не записано. Метадані змінилися після планування; сплануйте знову й перегляньте новий план.",
    },
  },
  "apply.busy": {
    en: () =>
      "Another apply is running on this database: the apply lock is taken",
    uk: () =>
      "На цій базі вже йде інше застосування: блокування застосування зайняте",
    hint: {
      en: "Nothing was written. Wait until the other apply finishes and plan again: it may have changed the database.",
      uk: "Нічого не записано. Дочекайтеся кінця іншого застосування й сплануйте знову: воно могло змінити базу.",
    },
  },
  "apply.api-role": {
    en: (p) =>
      `The apply runs as ${p.role}, a role the provider serves API requests with; the schema is never changed under such a role`,
    uk: (p) =>
      `Застосування виконується від ролі ${p.role}, якою провайдер обслуговує запити API; схему під такою роллю не змінюють ніколи`,
    hint: {
      en: "Nothing was written. Connect as the role that owns the application schema, not as an API role.",
      uk: "Нічого не записано. Підключіться роллю, що володіє схемою застосунку, а не роллю API.",
    },
  },
  "apply.role-mismatch": {
    en: (p) =>
      `The plan was built for role ${p.plan}, but the apply runs as ${p.current}: the locks, owners and write path of the plan hold for its role only`,
    uk: (p) =>
      `План побудовано для ролі ${p.plan}, а застосування виконується від ${p.current}: замки, власники й шлях запису плану чинні лише для його ролі`,
    hint: {
      en: (p) =>
        `Nothing was written. Apply as ${p.plan}, or plan again as the role that will apply.`,
      uk: (p) =>
        `Нічого не записано. Застосуйте від ролі ${p.plan} або побудуйте план знову від ролі, що застосовуватиме.`,
    },
  },
  "apply.chain": {
    en: (p) =>
      `The plan starts from snapshot ${p.expected}, but the database is at ${p.found}`,
    uk: (p) =>
      `План починається від знімка ${p.expected}, а база перебуває на ${p.found}`,
    hint: {
      en: "Nothing was written. A plan applies only to the state it was built from; plan again against this database.",
      uk: "Нічого не записано. План застосовується лише до стану, від якого його побудовано; сплануйте знову проти цієї бази.",
    },
  },
  "apply.server-unsupported": {
    en: (p) =>
      `Simetra requires PostgreSQL 17 or newer; this server is ${p.version}`,
    uk: (p) =>
      `Simetra потребує PostgreSQL 17 або новішого; цей сервер — ${p.version}`,
    hint: {
      en: "Nothing was written. Upgrade the database server to PostgreSQL 17 or newer, then plan again.",
      uk: "Нічого не записано. Оновіть сервер бази до PostgreSQL 17 або новішого й сплануйте знову.",
    },
  },
  "apply.target-changed": {
    en: (p) =>
      p.cause === "copy"
        ? `This database is not a copy of the plan's target; ${p.sections === "server" ? `the server facts differ: ${p.facts}` : "the ledger head differs"}`
        : `The database changed after the plan was built; ${IDENTITY_CHECK[String(p.sections)]?.en ?? `catalog fingerprint sections: ${p.sections}`}${p.cause === "owners" ? `; ${COPY_OWNERS.en}` : ""}`,
    uk: (p) =>
      p.cause === "copy"
        ? `Ця база — не копія цілі плану; ${p.sections === "server" ? `різняться факти сервера: ${p.facts}` : "різниться голова ledger"}`
        : `База змінилася після побудови плану; ${IDENTITY_CHECK[String(p.sections)]?.uk ?? `секції відбитка каталогу: ${p.sections}`}${p.cause === "owners" ? `; ${COPY_OWNERS.uk}` : ""}`,
    hint: {
      en: (p) =>
        p.cause === "owners"
          ? COPY_OWNERS_HINT.en
          : p.cause === "copy"
            ? `${COPY_REMAKE_HINT.en}${p.sections === "ledger" ? ` ${COPY_LEDGER_HINT.en}` : ""}`
            : "Nothing was written. Plan again; permissions of the old plan no longer apply.",
      uk: (p) =>
        p.cause === "owners"
          ? COPY_OWNERS_HINT.uk
          : p.cause === "copy"
            ? `${COPY_REMAKE_HINT.uk}${p.sections === "ledger" ? ` ${COPY_LEDGER_HINT.uk}` : ""}`
            : "Нічого не записано. Сплануйте знову; дозволи старого плану більше не діють.",
    },
  },
  "apply.verify-failed": {
    en: (p) =>
      `After the plan steps the database does not match the desired state; catalog fingerprint sections: ${p.sections}${p.paths === undefined ? "" : `; differing catalog paths: ${p.paths}`}. The transaction was rolled back`,
    uk: (p) =>
      `Після кроків плану база не відповідає бажаному стану; секції відбитка каталогу: ${p.sections}${p.paths === undefined ? "" : `; шляхи розбіжності в каталозі: ${p.paths}`}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. The proof of the plan did not hold on this database; plan again, and report the plan if the mismatch repeats.",
      uk: "Нічого не записано. Доказ плану не справдився на цій базі; сплануйте знову, а якщо розбіжність повториться, повідомте про план.",
    },
  },
  "apply.step-failed": {
    en: (p) =>
      `Plan step ${p.step} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    uk: (p) =>
      `Крок плану ${p.step} завершився помилкою SQLSTATE ${p.sqlstate}: ${p.error}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Fix what the database reports, such as rows that break a new constraint, and apply again.",
      uk: "Нічого не записано. Виправте те, про що повідомляє база, наприклад рядки, що порушують нове обмеження, і застосуйте знову.",
    },
  },
  "apply.lock-timeout": {
    en: (p) =>
      `The apply could not take its locks in ${p.attempts} attempts: other sessions hold the tables it changes, or the transaction kept ending in a deadlock`,
    uk: (p) =>
      `Застосування не змогло взяти блокування за ${p.attempts} спроб: таблиці, які воно змінює, тримають інші сесії, або транзакція щоразу закінчувалася взаємним блокуванням`,
    hint: {
      en: "Nothing was written. Apply again when the load is lower, or raise the lock timeout.",
      uk: "Нічого не записано. Застосуйте знову, коли навантаження менше, або збільште тайм-аут блокування.",
    },
  },
  "apply.lock-privilege": {
    en: (p) =>
      `The apply role may not lock ${p.tables} in ${p.mode} mode up front (${p.error}); the right was there when the plan was built`,
    uk: (p) =>
      `Роль застосування не може наперед заблокувати ${p.tables} у режимі ${p.mode} (${p.error}); під час побудови плану це право було`,
    hint: {
      en: "Nothing was written. An explicit LOCK stronger than ROW EXCLUSIVE needs MAINTAIN, UPDATE, DELETE or TRUNCATE on the table, or membership in its owner role; restore the right, or plan again so the table becomes an implicit lock of its step.",
      uk: "Нічого не записано. Явний LOCK сильніше за ROW EXCLUSIVE потребує MAINTAIN, UPDATE, DELETE чи TRUNCATE на таблиці або членства в ролі-власнику; поверніть право або побудуйте план знову, і таблиця стане неявним замком свого кроку.",
    },
  },
  "apply.lock-footprint-exceeded": {
    en: (p) =>
      `A step locked ${p.table} in ${p.mode} mode, but the plan expected ${p.planned === "none" ? "no lock" : `at most ${p.planned}`} on it: the lock was taken in the middle of the steps, not up front`,
    uk: (p) =>
      `Крок заблокував ${p.table} у режимі ${p.mode}, а план очікував на ній ${p.planned === "none" ? "жодного замка" : `не більше за ${p.planned}`}: замок узято посеред кроків, а не наперед`,
    hint: {
      en: "The plan is still valid. The lock footprint model of the platform missed this lock; report the plan, because on the live database the wait for this lock comes outside the single up-front lock point.",
      uk: "План чинний. Модель сліду замків платформи пропустила цей замок; повідомте про план, бо на живій базі очікування цього замка буде поза єдиною точкою блокування наперед.",
    },
  },
  "apply.connection-lost": {
    en: (p) =>
      p.outcome === "applied"
        ? `The connection was lost at the end of the apply, but the apply ledger records it (apply id ${p.applyId}): it was committed`
        : p.outcome === "not-applied"
          ? `The connection was lost during the apply, and the apply ledger has no record of it (apply id ${p.applyId}): it was rolled back`
          : `The connection was lost during the apply, and the apply ledger could not be read to tell whether it was committed (apply id ${p.applyId})`,
    uk: (p) =>
      p.outcome === "applied"
        ? `З'єднання обірвалося наприкінці застосування, але журнал застосувань його містить (id застосування ${p.applyId}): його закомічено`
        : p.outcome === "not-applied"
          ? `З'єднання обірвалося під час застосування, а журнал застосувань не має його запису (id застосування ${p.applyId}): його відкочено`
          : `З'єднання обірвалося під час застосування, а журнал застосувань не вдалося прочитати, щоб з'ясувати, чи його закомічено (id застосування ${p.applyId})`,
    hint: {
      en: (p) =>
        p.outcome === "unknown"
          ? "Before applying again, look for this apply id in the apply_id column of simetra.ledger: a row means the apply was committed."
          : p.outcome === "applied"
            ? "Nothing to repeat: the database is at the new state."
            : "Nothing was written; apply again.",
      uk: (p) =>
        p.outcome === "unknown"
          ? "Перед повторним застосуванням знайдіть цей id у колонці apply_id таблиці simetra.ledger: рядок означає, що застосування закомічено."
          : p.outcome === "applied"
            ? "Повторювати нічого: база вже в новому стані."
            : "Нічого не записано; застосуйте знову.",
    },
  },
  "apply.type-narrowing": {
    en: (p) =>
      p.lost !== undefined
        ? `Plan step ${p.step} would change the type of column ${p.column} of ${p.table} and lose ${p.lost} value(s): converting them to the new type and back does not give the same value. The transaction was rolled back`
        : `Plan step ${p.step} would change the type of column ${p.column} of ${p.table}, but a value does not convert to the new type (SQLSTATE ${p.sqlstate}). The transaction was rolled back`,
    uk: (p) =>
      p.lost !== undefined
        ? `Крок плану ${p.step} змінив би тип колонки ${p.column} таблиці ${p.table} і втратив би значень: ${p.lost} — приведення до нового типу й назад не дає того самого значення. Транзакцію відкочено`
        : `Крок плану ${p.step} змінив би тип колонки ${p.column} таблиці ${p.table}, але значення не приводиться до нового типу (SQLSTATE ${p.sqlstate}). Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. A permission for a destructive step allows it to fail on the data, not to truncate or round values silently. If the change is intended, record it as a fill step of the promotion (a repair such as left(<column>, <n>) or <column>::jsonb): the step writes the converted values before the type change. Otherwise fix the data or the target type; then plan again.",
      uk: "Нічого не записано. Дозвіл на руйнівний крок дозволяє йому впасти на даних, а не мовчки обрізати чи округлити значення. Якщо зміна задумана, запишіть її кроком fill промоції (ремонт на кшталт left(<колонка>, <n>) чи <колонка>::jsonb): крок записує приведені значення до зміни типу. Інакше виправте дані чи цільовий тип; потім сплануйте знову.",
    },
  },
  "apply.type-guard-failed": {
    en: (p) =>
      `The check before plan step ${p.step} for column ${p.column} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    uk: (p) =>
      `Перевірка перед кроком плану ${p.step} для колонки ${p.column} завершилася помилкою SQLSTATE ${p.sqlstate}: ${p.error}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. The check compares each value with itself after converting it to the new type and back; a type without equality (such as json) cannot be compared, so change such a column through a data step.",
      uk: "Нічого не записано. Перевірка порівнює кожне значення з ним самим після приведення до нового типу й назад; тип без рівності (як-от json) не порівняти, тож таку колонку змінюйте кроком даних.",
    },
  },
  "apply.preservation-failed": {
    en: (p) =>
      p.rows !== undefined
        ? `The plan changed the number of rows of ${p.table} (${p.rows}). The transaction was rolled back`
        : `The plan changed values of column ${p.column} of ${p.table}: the column no longer holds the same value in the same row. The transaction was rolled back`,
    uk: (p) =>
      p.rows !== undefined
        ? `План змінив кількість рядків таблиці ${p.table} (${p.rows}). Транзакцію відкочено`
        : `План змінив значення колонки ${p.column} таблиці ${p.table}: у тому самому рядку вже не те саме значення. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. A promotion renames and retypes the tables of the object but keeps every row and every mapped value; a step that changes them is a defect of the plan, so report it to the platform maintainers.",
      uk: "Нічого не записано. Промоція перейменовує таблиці об'єкта й змінює їхні типи, але зберігає кожен рядок і кожне змаплене значення; крок, що їх змінює, — дефект плану, тож повідомте про нього супровідникам платформи.",
    },
  },
  "apply.preservation-measure-failed": {
    en: (p) =>
      `The data measurement of ${p.table} ${p.side === "before" ? "before" : "after"} the plan's steps failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    uk: (p) =>
      `Замір даних таблиці ${p.table} ${p.side === "before" ? "до" : "після"} кроків плану завершився помилкою SQLSTATE ${p.sqlstate}: ${p.error}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Without the measurement the apply cannot prove that rows and mapped values survive the steps; fix what the error names (a missing table, a privilege) and apply again, or report the plan if it repeats.",
      uk: "Нічого не записано. Без заміру застосування не доведе, що рядки й змаплені значення пережили кроки; виправте те, що називає помилка (відсутня таблиця, право), і застосуйте знову, а якщо повториться — повідомте про план.",
    },
  },
  "apply.function-check-failed": {
    en: (p) =>
      p.cut !== undefined
        ? `The function check cannot compare the function errors ${p.cut === "baseline" ? "before" : "after"} the plan's steps: there are at least ${p.count}, more than the ${p.limit} it compares. The transaction was rolled back`
        : `After the plan's steps ${p.count} function(s) have errors they did not have before: ${p.functions}. The transaction was rolled back`,
    uk: (p) =>
      p.cut !== undefined
        ? `Перевірка функцій не може порівняти помилки функцій ${p.cut === "baseline" ? "до" : "після"} кроків плану: їх щонайменше ${p.count}, більше за ${p.limit}, які вона порівнює. Транзакцію відкочено`
        : `Після кроків плану ${p.count} функцій мають помилки, яких до кроків не було: ${p.functions}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Fix the function body in the same plan, or split the change so the function is changed together with what it reads; with too many errors to compare, fix the existing function errors first.",
      uk: "Нічого не записано. Виправте тіло функції в тому самому плані або розбийте зміну так, щоб функція змінювалася разом із тим, що вона читає; коли помилок забагато для порівняння, спершу виправте наявні помилки функцій.",
    },
  },
  "apply.function-check-blind": {
    en: (p) =>
      `${p.count} function(s) cannot be checked after the steps (another procedural language, no EXECUTE for the applying role, or plpgsql_check skips them): ${p.functions}`,
    uk: (p) =>
      `${p.count} функцій не можна перевірити після кроків (інша процедурна мова, немає EXECUTE для ролі застосування або plpgsql_check їх пропускає): ${p.functions}`,
    hint: {
      en: "The check does not see these function bodies: review them by hand against the plan's changes. Do not grant EXECUTE on a function outside the folder for the sake of this check: plan would refuse it with plan.foreign-function-executable.",
      uk: "Перевірка не бачить тіл цих функцій: перегляньте їх вручну проти змін плану. Функції поза текою не повертайте EXECUTE заради цієї перевірки: plan відмовить кодом plan.foreign-function-executable.",
    },
  },
  "apply.deferred-constraint-failed": {
    en: (p) =>
      `A deferred trigger or constraint failed when the transaction checked it ${p.after === "data" ? "right after the data steps wrote their values" : p.after === "backfill" ? "right after a backfill step filled NULL values with the default" : "after the plan's steps"} (SQLSTATE ${p.sqlstate}): ${p.error}. The transaction was rolled back`,
    uk: (p) =>
      `Відкладений тригер чи обмеження не спрацювали, коли транзакція перевірила їх ${p.after === "data" ? "одразу після запису значень кроків даних" : p.after === "backfill" ? "одразу після того, як крок заповнення записав default замість NULL" : "після кроків плану"} (SQLSTATE ${p.sqlstate}): ${p.error}. Транзакцію відкочено`,
    hint: {
      en: (p) =>
        p.after === "data"
          ? "Nothing was written. The values the data steps wrote violate a DEFERRABLE constraint or a deferred trigger rejects them: fix the expression of the step or the data it reads."
          : "Nothing was written. A step leaves rows that violate a DEFERRABLE constraint or a deferred trigger rejects them: fix the step or the data it works on.",
      uk: (p) =>
        p.after === "data"
          ? "Нічого не записано. Значення, які записали кроки даних, порушують обмеження DEFERRABLE або їх відхиляє відкладений тригер: виправте вираз кроку чи дані, які він читає."
          : "Нічого не записано. Крок лишає рядки, що порушують обмеження DEFERRABLE, або їх відхиляє відкладений тригер: виправте крок або дані, з якими він працює.",
    },
  },
  "apply.default-privileges": {
    en: (p) =>
      `${DEFAULT_PRIVILEGES_STAGE[String(p.stage)]?.en ?? `The global default privileges of the applying role failed at stage ${p.stage}`}. The transaction was rolled back`,
    uk: (p) =>
      `${DEFAULT_PRIVILEGES_STAGE[String(p.stage)]?.uk ?? `Збій глобальних типових привілеїв ролі застосування на етапі ${p.stage}`}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. The apply sets the role's global default privileges to the built-in ones while its steps create objects and restores them before the commit, so nobody else may change them meanwhile. Let the session that runs ALTER DEFAULT PRIVILEGES for this role finish and apply again; the plan is still valid. If it repeats without such a session, report it with the rows of pg_default_acl for the role.",
      uk: "Нічого не записано. Застосування повертає глобальні типові привілеї ролі до вбудованих, доки його кроки створюють об'єкти, і відновлює їх перед комітом, тож тим часом їх не може міняти ніхто інший. Дочекайтеся кінця сесії, що виконує ALTER DEFAULT PRIVILEGES для цієї ролі, і застосуйте знову; план і далі чинний. Якщо відмова повторюється без такої сесії, повідомте про неї з рядками pg_default_acl цієї ролі.",
    },
  },
  "apply.function-reissue-failed": {
    en: (p) =>
      `Re-issuing function ${p.function} with its own text after the plan's steps failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    uk: (p) =>
      `Перевидання функції ${p.function} її ж текстом після кроків плану завершилося помилкою SQLSTATE ${p.sqlstate}: ${p.error}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Apply re-issues every plpgsql and sql function of the plan's schemas that the apply role can replace, so that pooled sessions recompile them; the others only get a warning. A failure here comes from the function itself, for example an attribute only a superuser may set. Fix what the database reports and apply again.",
      uk: "Нічого не записано. Застосування перевидає кожну функцію plpgsql і sql схем плану, яку роль застосування може замінити, щоб сесії пулу перекомпілювали їх; решта отримує лише попередження. Збій тут іде від самої функції, наприклад від атрибута, який вправі задати лише суперкористувач. Виправте те, про що повідомляє база, і застосуйте знову.",
    },
  },
  "apply.function-reissue-skipped": {
    en: (p) =>
      `${p.count} function(s) of the plan's schemas were not re-issued after the steps, because the applying role cannot replace them (owner: it lacks the privileges of the function's owner; schema-create: it has no CREATE on the schema): ${p.functions}`,
    uk: (p) =>
      `${p.count} функцій схем плану не перевидано після кроків, бо роль застосування не може їх замінити (owner: немає привілеїв власника функції; schema-create: немає CREATE на схему): ${p.functions}`,
    hint: {
      en: "Pooled sessions may keep plans of these functions compiled before the steps until they reconnect: their owner re-issues them or restarts the sessions. In a normal deployment the applying role owns the schemas and this does not happen.",
      uk: "Сесії пулу можуть тримати плани цих функцій, скомпільовані до кроків, доки не перепідключаться: їхній власник перевидає їх або перезапускає сесії. У звичайному розгортанні роль застосування володіє схемами, і такого не буває.",
    },
  },
  "apply.not-null-violation": {
    en: (p) =>
      p.detail === "rows"
        ? `Before plan step ${p.step}, which adds column ${p.column} to ${p.table} as NOT NULL without a value, the table has ${p.rows} row(s) that the plan did not count. The transaction was rolled back`
        : p.detail === "expression"
          ? `Before plan step ${p.step}, which adds generated column ${p.column} to ${p.table} as NOT NULL, its expression gives NULL for ${p.rows} row(s) that the plan did not count. The transaction was rolled back`
          : `Before plan step ${p.step}, which makes column ${p.column} of ${p.table} NOT NULL, the column has ${p.rows} row(s) with NULL that the plan did not count. The transaction was rolled back`,
    uk: (p) =>
      p.detail === "rows"
        ? `Перед кроком плану ${p.step}, що додає колонку ${p.column} до ${p.table} як NOT NULL без значення, таблиця має рядків: ${p.rows}, яких план не рахував. Транзакцію відкочено`
        : p.detail === "expression"
          ? `Перед кроком плану ${p.step}, що додає генеровану колонку ${p.column} до ${p.table} як NOT NULL, її вираз дає NULL для рядків: ${p.rows}, яких план не рахував. Транзакцію відкочено`
          : `Перед кроком плану ${p.step}, що робить колонку ${p.column} таблиці ${p.table} NOT NULL, колонка має рядків з NULL: ${p.rows}, яких план не рахував. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. The rows or NULL values appeared after the plan, or an earlier step of the plan wrote them (a type change with USING). Plan again: the plan counts them and fills them with the default, or refuses.",
      uk: "Нічого не записано. Рядки чи значення NULL з'явилися після плану або їх записав попередній крок плану (зміна типу з USING). Сплануйте знову: план порахує їх і заповнить default або відмовить.",
    },
  },
  "apply.folder-violation": {
    en: (p) =>
      `Plan step ${p.step} sets a folder rule on ${p.table}, and ${p.rows} row(s) break it (first keys: ${p.keys}): ${
        p.detail === "folderValues"
          ? `a folder has a value in ${p.column}`
          : p.detail === "itemEmpty"
            ? `an item has no value in required ${p.column}`
            : p.detail === "itemParent"
              ? `the parent in ${p.column} is an item, not a folder`
              : "a line of a tabular section belongs to a folder"
      }. The transaction was rolled back`,
    uk: (p) =>
      `Крок плану ${p.step} ставить правило групи на ${p.table}, а рядків, що його порушують: ${p.rows} (перші ключі: ${p.keys}): ${
        p.detail === "folderValues"
          ? `група має значення в ${p.column}`
          : p.detail === "itemEmpty"
            ? `елемент не має значення в обов'язковому ${p.column}`
            : p.detail === "itemParent"
              ? `батько в ${p.column} — елемент, а не група`
              : "рядок табличної частини належить групі"
      }. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. The rows appeared after the plan, or an earlier step of the plan wrote them (a type change with USING, a data step of a promotion: it must give NULL in a folder and a value in an item). Plan again: the plan counts these rows, fills what it may and names the steps for the rest. If the plan also changes the type of this column, plan and apply that change alone first.",
      uk: "Нічого не записано. Рядки з'явилися після плану або їх записав попередній крок плану (зміна типу з USING, крок даних промоції: він має дати NULL у групі й значення в елементі). Сплануйте знову: план порахує ці рядки, заповнить дозволене й назве кроки для решти. Якщо план ще й міняє тип цієї колонки, спершу сплануйте й застосуйте саму зміну типу.",
    },
  },
  "apply.register-period-untruncated": {
    en: (p) =>
      `Before plan step ${p.step}, ${p.rows} record(s) of register table ${p.table} have a period that is not the start of a period of periodicity ${p.periodicity} in time zone ${p.timezone}, and the plan did not count them. The transaction was rolled back`,
    uk: (p) =>
      `Перед кроком плану ${p.step} записів таблиці регістра ${p.table}, у яких period — не початок періоду (періодичність ${p.periodicity}, пояс ${p.timezone}): ${p.rows}, і план їх не рахував. Транзакцію відкочено`,
    hint: {
      en: (p) => `${registerLate(p, "en")} ${registerPeriodFix(p, "en")}`,
      uk: (p) => `${registerLate(p, "uk")} ${registerPeriodFix(p, "uk")}`,
    },
  },
  "apply.register-key-duplicates": {
    en: (p) =>
      `Before plan step ${p.step}, the new record key of register table ${p.table} repeats in ${p.rows} record(s), and the plan did not count them. The transaction was rolled back`,
    uk: (p) =>
      `Перед кроком плану ${p.step} новий ключ запису таблиці регістра ${p.table} повторюється в записах: ${p.rows}, і план їх не рахував. Транзакцію відкочено`,
    hint: {
      en: (p) =>
        `${registerLate(p, "en")} ${registerKeyFix(p, "en")} Then plan again.`,
      uk: (p) =>
        `${registerLate(p, "uk")} ${registerKeyFix(p, "uk")} Далі сплануйте знову.`,
    },
  },
  "apply.backfill-rows-changed": {
    en: (p) =>
      `Backfill step ${p.step} filled ${p.rows} row(s) of column ${p.column} of ${p.table} with the default, but the plan showed ${p.planned}. The transaction was rolled back`,
    uk: (p) =>
      `Крок заповнення ${p.step} записав default у рядків колонки ${p.column} таблиці ${p.table}: ${p.rows}, а план показав ${p.planned}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. The permission for this step covers the rows the plan showed, and a NULL replaced with the default cannot be told apart afterwards. Plan again and review the new count before allowing the step.",
      uk: "Нічого не записано. Дозвіл на цей крок покриває рядки, які показав план, а NULL, замінений на default, потім не відрізнити. Сплануйте знову й перегляньте нову кількість, перш ніж дозволити крок.",
    },
  },
  "apply.backfill-triggers-changed": {
    en: (p) =>
      p.reason === "platform"
        ? `Before backfill step ${p.step} on ${p.table} these platform triggers are missing or disabled: ${p.triggers}. The fill would skip what they maintain. The transaction was rolled back`
        : `Before backfill step ${p.step} on ${p.table} these triggers are enabled, and the plan did not show them among the triggers disabled during the fill: ${p.triggers}. The transaction was rolled back`,
    uk: (p) =>
      p.reason === "platform"
        ? `Перед кроком заповнення ${p.step} на ${p.table} цих платформних тригерів немає або вони вимкнені: ${p.triggers}. Заповнення пропустило б те, що вони підтримують. Транзакцію відкочено`
        : `Перед кроком заповнення ${p.step} на ${p.table} ці тригери ввімкнені, а план не показав їх серед тригерів, вимкнених на час заповнення: ${p.triggers}. Транзакцію відкочено`,
    hint: {
      en: (p) =>
        p.reason === "platform"
          ? "Nothing was written. Enable the platform triggers of the table (or let a plan restore them) before the fill; then plan again."
          : "Nothing was written. The triggers of the table differ from those the plan showed; plan again and review the triggers the fill disables.",
      uk: (p) =>
        p.reason === "platform"
          ? "Нічого не записано. Увімкніть платформні тригери таблиці (або дайте плану їх відновити) до заповнення; потім сплануйте знову."
          : "Нічого не записано. Тригери таблиці відрізняються від тих, що показав план; сплануйте знову й перегляньте тригери, які вимикає заповнення.",
    },
  },
  "apply.constraint-invalid": {
    en: (p) =>
      `After the plan's steps these constraints or indexes are invalid, and the desired state has them valid: ${p.objects}. The transaction was rolled back`,
    uk: (p) =>
      `Після кроків плану ці обмеження чи індекси недійсні, а в бажаному стані вони дійсні: ${p.objects}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. A NOT VALID constraint or an index left invalid is not what the desired state describes: validate it in the same plan or drop it.",
      uk: "Нічого не записано. Обмеження NOT VALID чи недійсний індекс — не те, що описує бажаний стан: перевірте його в тому самому плані або приберіть.",
    },
  },
  "apply.rehearsal-proof-failed": {
    en: (p) =>
      `After the plan's steps the engine still finds ${p.count} action(s) to the desired state, the first: ${p.first}${p.cause === "owners" ? `; ${COPY_OWNERS.en}` : ""}. The rehearsal was rolled back`,
    uk: (p) =>
      `Репетиція не довела стан: після кроків двигун ще бачить ${p.count} дій до бажаного стану, перша — ${p.first}${p.cause === "owners" ? `; ${COPY_OWNERS.uk}` : ""}. Репетицію відкочено.`,
    hint: {
      en: (p) =>
        p.cause === "owners"
          ? COPY_OWNERS_HINT.en
          : "Nothing was written. The plan does not reach the desired state on this database; plan again, and report the plan if the difference repeats.",
      uk: (p) =>
        p.cause === "owners"
          ? COPY_OWNERS_HINT.uk
          : "Нічого не записано. План не доводить цю базу до бажаного стану; сплануйте знову, а якщо розбіжність повториться, повідомте про план.",
    },
  },
  "apply.rehearsal-required": {
    en: () =>
      "The plan carries a promotion, and a promotion is applied with COMMIT only with a valid rehearsal report, but this plan has none",
    uk: () =>
      "План несе промоцію, а промоцію застосовують із COMMIT лише з чинним звітом репетиції, але звіту цього плану немає",
    hint: {
      en: "Nothing was written. Rehearse the plan first on a copy of the target with data (`apply --rehearse` against the copy): a successful rehearsal writes its report next to the plan; then apply again.",
      uk: "Нічого не записано. Спершу відрепетируйте план на копії цілі з даними (`apply --rehearse` на копії): успішна репетиція пише звіт поруч із планом; потім застосуйте знову.",
    },
  },
  "apply.rehearsal-stale": {
    en: (p) =>
      `The rehearsal report is stale: ${REHEARSAL_STALE[String(p.reason)]?.en ?? String(p.reason)}`,
    uk: (p) =>
      `Звіт репетиції застарів: ${REHEARSAL_STALE[String(p.reason)]?.uk ?? String(p.reason)}`,
    hint: {
      en: "Nothing was written. Rehearse this plan again on a copy of the target with data, then apply.",
      uk: "Нічого не записано. Відрепетируйте цей план знову на копії цілі з даними, потім застосуйте.",
    },
  },
  "apply.rehearsal-copy-empty": {
    en: (p) =>
      `Table ${p.table} has rows on the target but none on the rehearsal copy, so the rehearsal proved nothing about its data. The transaction was rolled back`,
    uk: (p) =>
      `Таблиця ${p.table} має рядки на цілі, але жодного на копії репетиції, тож репетиція нічого не довела про її дані. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Rehearse on a copy that holds the target's data (for example, a restored recent backup), then apply.",
      uk: "Нічого не записано. Відрепетируйте на копії з даними цілі (наприклад, з відновленого свіжого бекапу), потім застосуйте.",
    },
  },
  "apply.rehearsal-fewer-rows": {
    en: (p) =>
      `Table ${p.table} has ${p.target} rows on the target but ${p.copy} on the rehearsal copy: the rehearsal's durations understate this apply`,
    uk: (p) =>
      `Таблиця ${p.table} має ${p.target} рядків на цілі, але ${p.copy} на копії репетиції: тривалості репетиції недооцінюють це застосування`,
    hint: {
      en: "A copy closer to the target's size gives a more faithful rehearsal. Without an explicit statementTimeoutMs, the statement timeout taken from the report is scaled by the table ratio.",
      uk: "Копія, ближча за розміром до цілі, дає точнішу репетицію. Без явного statementTimeoutMs тайм-аут оператора зі звіту масштабовано відношенням таблиць.",
    },
  },
  "apply.rehearsal-timeout-unbounded": {
    en: (p) =>
      `The statement timeout computed from the rehearsal report (${p.computed} ms) exceeds what Postgres accepts, so it was capped at ${p.limit} ms: no statement of this apply is effectively limited in time`,
    uk: (p) =>
      `Тайм-аут оператора, обчислений зі звіту репетиції (${p.computed} мс), більший за те, що приймає Postgres, тож його обмежено ${p.limit} мс: фактично жоден оператор цього застосування не обмежений у часі`,
    hint: {
      en: "Set the statement timeout explicitly with statementTimeoutMs, or rehearse on a copy closer to the target's size.",
      uk: "Задайте тайм-аут оператора явно через statementTimeoutMs або відрепетируйте на копії, ближчій за розміром до цілі.",
    },
  },
  "apply.temp-name-taken": {
    en: (p) =>
      `The name ${p.name} the apply needs inside its transaction is already taken. Nothing was written`,
    uk: (p) =>
      `Ім'я ${p.name}, яке застосуванню потрібне всередині транзакції, уже зайняте. Нічого не записано`,
    hint: {
      en: "Remove or rename the object with this name, then apply again.",
      uk: "Приберіть чи перейменуйте об'єкт із цим іменем і застосуйте знову.",
    },
  },
  "apply.plpgsql-check-unavailable": {
    en: (p) =>
      `The plan checks function bodies with plpgsql_check, but the apply could not take the extension in its transaction (SQLSTATE ${p.sqlstate}: ${p.error}). The transaction was rolled back`,
    uk: (p) =>
      `План перевіряє тіла функцій через plpgsql_check, але застосування не змогло взяти розширення у своїй транзакції (SQLSTATE ${p.sqlstate}: ${p.error}). Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Give the applying role back what the plan found (the right to install plpgsql_check, or USAGE on the schema of the installed extension), or plan again.",
      uk: "Нічого не записано. Поверніть ролі застосування те, що план застав (право поставити plpgsql_check чи USAGE на схему встановленого розширення), або сплануйте знову.",
    },
  },
  "apply.extension-unavailable": {
    en: (p) =>
      `The plan checks function bodies with ${p.extension}, but the server has no such extension: it is neither installed in the database nor listed in pg_available_extensions. Nothing was written`,
    uk: (p) =>
      `План перевіряє тіла функцій через ${p.extension}, але на сервері такого розширення немає: його немає ні в базі, ні в pg_available_extensions. Нічого не записано`,
    hint: {
      en: (p) =>
        `Install the package of the extension ${p.extension} on the database server (for a Debian-based Postgres image from the PGDG repository it is postgresql-<major>-${String(p.extension).replaceAll("_", "-")}), then apply again. A rehearsal copy on another server needs the package there too. When the plan found the extension installed, put it back into the database as well (\`simetra roles\`), or plan again.`,
      uk: (p) =>
        `Поставте пакет розширення ${p.extension} на сервер бази (для образу Postgres на Debian з репозиторію PGDG це postgresql-<major>-${String(p.extension).replaceAll("_", "-")}) і застосуйте знову. Копії репетиції на іншому сервері пакет потрібен і там. Коли план застав розширення встановленим, поверніть його й у базу (\`simetra roles\`) або сплануйте знову.`,
    },
  },
  "apply.replication-role": {
    en: (p) =>
      `The apply transaction runs with session_replication_role = ${p.value}, and the plan's data steps need origin: otherwise foreign key triggers do not fire and the written values bypass the reference checks. Nothing was written`,
    uk: (p) =>
      `Транзакція застосування має session_replication_role = ${p.value}, а кроки даних плану потребують origin: інакше тригери зовнішніх ключів не спрацьовують, і записані значення обходять перевірку посилань. Нічого не записано`,
    hint: {
      en: "Remove the session_replication_role setting of the database or the role (ALTER DATABASE … RESET / ALTER ROLE … RESET), then apply again.",
      uk: "Зніміть налаштування session_replication_role бази чи ролі (ALTER DATABASE … RESET / ALTER ROLE … RESET) і застосуйте знову.",
    },
  },
  "apply.data-step-failed": {
    en: (p) =>
      p.phase === "measure-before"
        ? `The expression of data step ${p.step} for column ${p.column} of ${p.table} fails on the existing rows (SQLSTATE ${p.sqlstate}). The transaction was rolled back`
        : p.phase === "cast-guard"
          ? `The check of data step ${p.step} that the value converts to the type of column ${p.column} of ${p.table} failed (SQLSTATE ${p.sqlstate}). The transaction was rolled back`
          : p.statement === "trigger-disable"
            ? `Disabling the user triggers of ${p.table} before writing the values of data steps ${p.steps} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`
            : p.statement === "trigger-enable"
              ? `Enabling the user triggers of ${p.table} again after writing the values of data steps ${p.steps} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`
              : `${p.phase === "compute" ? "Computing" : "Writing"} the values of data steps ${p.steps} of ${p.table} failed with SQLSTATE ${p.sqlstate}: ${p.error}. The transaction was rolled back`,
    uk: (p) =>
      p.phase === "measure-before"
        ? `Вираз кроку даних ${p.step} для колонки ${p.column} таблиці ${p.table} не обчислюється на наявних рядках (SQLSTATE ${p.sqlstate}). Транзакцію відкочено`
        : p.phase === "cast-guard"
          ? `Перевірка кроку даних ${p.step}, що значення приводиться до типу колонки ${p.column} таблиці ${p.table}, завершилася помилкою (SQLSTATE ${p.sqlstate}). Транзакцію відкочено`
          : p.statement === "trigger-disable"
            ? `Вимкнення тригерів користувача таблиці ${p.table} перед записом значень кроків даних ${p.steps} завершилося помилкою SQLSTATE ${p.sqlstate}: ${p.error}. Транзакцію відкочено`
            : p.statement === "trigger-enable"
              ? `Повторне ввімкнення тригерів користувача таблиці ${p.table} після запису значень кроків даних ${p.steps} завершилося помилкою SQLSTATE ${p.sqlstate}: ${p.error}. Транзакцію відкочено`
              : `${p.phase === "compute" ? "Обчислення" : "Запис"} значень кроків даних ${p.steps} таблиці ${p.table} завершився помилкою SQLSTATE ${p.sqlstate}: ${p.error}. Транзакцію відкочено`,
    // Збій `ALTER TABLE` на тригері — не проблема даних чи виразу (спека промоції §7.2);
    // запис іде під закріпленим `search_path`, тож функція обмеження,
    // індексу чи згенерованої колонки без схеми в іменах падає саме тут
    hint: {
      en: (p) =>
        p.statement === "trigger-disable" || p.statement === "trigger-enable"
          ? "Nothing was written. Switching the user triggers of the table is an ALTER TABLE, not a data problem: make sure the applying role owns the table and that nothing else in the transaction left pending trigger events on it, then apply again; if it repeats, report it to the platform maintainers."
          : p.statement === "update"
            ? "Nothing was written. Fix the data the step reads, or its expression in the promotion record, then plan again. Check constraints, index expressions and generated columns of the table are evaluated under the pinned search_path (pg_catalog, pg_temp), so a function they call must qualify the names it uses."
            : "Nothing was written. Fix the data the step reads, or its expression in the promotion record, then plan again.",
      uk: (p) =>
        p.statement === "trigger-disable" || p.statement === "trigger-enable"
          ? "Нічого не записано. Перемикання тригерів користувача таблиці — це ALTER TABLE, а не проблема даних: переконайтеся, що роль застосування володіє таблицею і що ніщо інше в транзакції не лишило на ній відкладених подій тригерів, і застосуйте знову; якщо повториться — повідомте супровідникам платформи."
          : p.statement === "update"
            ? "Нічого не записано. Виправте дані, які читає крок, або його вираз у записі промоції й сплануйте знову. CHECK-обмеження, вирази індексів і згенеровані колонки таблиці обчислюються під закріпленим search_path (pg_catalog, pg_temp), тож функція, яку вони викликають, мусить кваліфікувати імена, що вживає."
            : "Нічого не записано. Виправте дані, які читає крок, або його вираз у записі промоції й сплануйте знову.",
    },
  },
  "apply.data-step-narrowing": {
    en: (p) =>
      `Data step ${p.step} would change ${p.lost} value(s) of its expression when it writes them as column ${p.column} of ${p.table}: the conversion to the column type truncates or rounds them. The transaction was rolled back`,
    uk: (p) =>
      `Крок даних ${p.step}, записуючи значення свого виразу в колонку ${p.column} таблиці ${p.table}, змінив би їх: ${p.lost} — приведення до типу колонки їх обрізає чи округлює. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Write the conversion explicitly in the expression (for example left(code, 20), round(x, 2) or payload::jsonb), then plan again.",
      uk: "Нічого не записано. Запишіть приведення явно у виразі (наприклад, left(code, 20), round(x, 2) чи payload::jsonb) і сплануйте знову.",
    },
  },
  "apply.data-write-mismatch": {
    en: (p) =>
      `The data steps of ${p.table} computed values for ${p.computed} row(s) but wrote ${p.written}. The transaction was rolled back`,
    uk: (p) =>
      `Кроки даних таблиці ${p.table} обчислили значення для рядків: ${p.computed}, а записали: ${p.written}. Транзакцію відкочено`,
    hint: {
      en: "Nothing was written. Every computed row is written once by its key; a different count is a defect of the plan, so report it to the platform maintainers.",
      uk: "Нічого не записано. Кожен обчислений рядок записується один раз за ключем; інша кількість — дефект плану, тож повідомте про нього супровідникам платформи.",
    },
  },
  "plan.temp-name-taken": {
    en: (p) =>
      `The promotion renames through temporary names simetra_tmp_<n> and simetra_retired_<n>, and these objects already carry such a name: ${p.names}. No plan was written`,
    uk: (p) =>
      `Промоція перейменовує через тимчасові імена simetra_tmp_<n> і simetra_retired_<n>, а ці об'єкти вже носять таке ім'я: ${p.names}. План не записано`,
    hint: {
      en: "Rename these objects on the target so that no name matches simetra_tmp_<n> or simetra_retired_<n>, then plan again.",
      uk: "Перейменуйте ці об'єкти на цілі так, щоб жодне ім'я не мало вигляду simetra_tmp_<n> чи simetra_retired_<n>, і сплануйте знову.",
    },
  },
  "plan.data-step-volatile": {
    en: (p) =>
      `Data step ${p.step} of the promotion calls ${p.function}, which on the target is not IMMUTABLE in every overload, returns a set or does not exist, so the computed values would not be deterministic`,
    uk: (p) =>
      `Крок даних ${p.step} промоції викликає ${p.function}, яка на цілі не IMMUTABLE в кожному перевантаженні, повертає множину чи відсутня, тож обчислені значення не були б детермінованими`,
    hint: {
      en: "No plan was written. Rewrite the fill expression with functions that are IMMUTABLE on the target, or make the model function IMMUTABLE there first; only the transaction time functions are allowed outside a repair.",
      uk: "План не записано. Перепишіть вираз fill функціями, що на цілі IMMUTABLE, або спершу зробіть функцію моделі там IMMUTABLE; поза ремонтом дозволено лише функції часу транзакції.",
    },
  },
  "plan.data-step-function-changed": {
    en: (p) =>
      p.write === "backfill"
        ? `The default that backfill step ${p.step} writes calls the model function ${p.function}, and plan step ${p.by} ${p.detail === "unproven" ? "uses it in a statement whose object the plan cannot determine" : "creates, changes or drops it"}, so the backfill could compute with another body`
        : p.detail === "unproven"
          ? `Data step ${p.step} of the promotion calls the model function ${p.function}, and plan step ${p.by} uses it in a statement whose object the plan cannot determine, so it cannot prove the function stays unchanged before the data steps compute with it`
          : `Data step ${p.step} of the promotion calls the model function ${p.function}, which this plan creates, changes or drops${p.by === undefined ? "" : ` (step ${p.by})`}, while the data steps run before the engine steps and would compute with the old body`,
    uk: (p) =>
      p.write === "backfill"
        ? `Default, який пише крок заповнення ${p.step}, викликає функцію моделі ${p.function}, а крок плану ${p.by} ${p.detail === "unproven" ? "вживає її в операторі, предмета якого план не визначає" : "її створює, змінює чи знищує"}, тож заповнення могло б порахувати іншим тілом`
        : p.detail === "unproven"
          ? `Крок даних ${p.step} промоції викликає функцію моделі ${p.function}, а крок плану ${p.by} вживає її в операторі, предмета якого план не визначає, тож не доведе, що функція не зміниться до обчислення кроків даних`
          : `Крок даних ${p.step} промоції викликає функцію моделі ${p.function}, яку цей план створює, змінює чи знищує${p.by === undefined ? "" : ` (крок ${p.by})`}, а кроки даних ідуть до кроків двигуна й рахували б старим тілом`,
    hint: {
      en: (p) =>
        p.write === "backfill"
          ? "No plan was written. Apply the change of the function first, then plan the change of the column."
          : "No plan was written. Apply the change of the function first, then plan the promotion.",
      uk: (p) =>
        p.write === "backfill"
          ? "План не записано. Спершу застосуйте зміну функції, потім сплануйте зміну колонки."
          : "План не записано. Спершу застосуйте зміну функції, потім сплануйте промоцію.",
    },
  },
  "plan.temp-privilege": {
    en: (p) =>
      `The promotion's data steps compute values in temporary tables, and role ${p.role} has no TEMP privilege on the target database`,
    uk: (p) =>
      `Кроки даних промоції обчислюють значення в тимчасових таблицях, а роль ${p.role} не має права TEMP на базу цілі`,
    hint: {
      en: "No plan was written. Grant TEMP on the database to the applying role, then plan again.",
      uk: "План не записано. Надайте ролі застосування право TEMP на базу й сплануйте знову.",
    },
  },
  "plan.replication-role": {
    en: (p) =>
      p.write === "backfill"
        ? `The target session runs with session_replication_role = ${p.value}, and the backfill steps need origin: otherwise the platform triggers do not fire and the filled rows miss their version and carrier copies`
        : `The target session runs with session_replication_role = ${p.value}, and the promotion's data steps need origin: otherwise foreign key triggers do not fire and the written values bypass the reference checks`,
    uk: (p) =>
      p.write === "backfill"
        ? `Сесія цілі має session_replication_role = ${p.value}, а кроки заповнення потребують origin: інакше платформні тригери не спрацьовують, і заповнені рядки лишаються без версії й копій носіїв`
        : `Сесія цілі має session_replication_role = ${p.value}, а кроки даних промоції потребують origin: інакше тригери зовнішніх ключів не спрацьовують, і записані значення обходять перевірку посилань`,
    hint: {
      en: "No plan was written. Remove the session_replication_role setting of the database or the role (ALTER DATABASE … RESET / ALTER ROLE … RESET), then plan again.",
      uk: "План не записано. Зніміть налаштування session_replication_role бази чи ролі (ALTER DATABASE … RESET / ALTER ROLE … RESET) і сплануйте знову.",
    },
  },
  "plan.preservation-type": {
    en: (p) =>
      `The preservation measure casts ${p.column} to its new type ${p.type} before any step, and ${p.detail === "missing" ? "that type does not exist on the target before the plan" : p.detail === "unparsed" ? "the plan cannot name that type as a schema and a type to check it on the target" : p.detail === "changed" ? `step ${p.by} of the plan creates, changes or drops that type` : `step ${p.by} of the plan uses that type in a statement whose object the plan cannot determine, so the plan cannot prove it unchanged`}`,
    uk: (p) =>
      `Замір збереження приводить ${p.column} до нового типу ${p.type} до будь-якого кроку, а ${p.detail === "missing" ? "цього типу на цілі до плану немає" : p.detail === "unparsed" ? "план не називає цей тип схемою й типом, щоб перевірити його на цілі" : p.detail === "changed" ? `крок плану ${p.by} створює, змінює чи знищує цей тип` : `крок плану ${p.by} вживає цей тип в операторі, предмета якого план не визначає, тож план не доведе, що тип не зміниться`}`,
    hint: {
      en: "No plan was written. Create or change the type in a separate, earlier apply, then plan the promotion.",
      uk: "План не записано. Створіть чи змініть тип окремим попереднім застосуванням, потім сплануйте промоцію.",
    },
  },
  "plan.unparsable-step": {
    en: (p) =>
      `The schema engine produced plan step ${p.step} that the SQL parser cannot read: ${p.message}`,
    uk: (p) =>
      `Двигун схеми видав крок плану ${p.step}, який SQL-парсер не читає: ${p.message}`,
    hint: {
      en: "No plan was written. Without a parse tree the step cannot be classified or checked for CASCADE; report the step to the platform maintainers.",
      uk: "План не записано. Без дерева розбору крок не класифікувати й не перевірити на CASCADE; повідомте про крок супровідникам платформи.",
    },
  },
  "plan.clone-mismatch": {
    en: (p) =>
      `The copy of the database for the proof does not match the database (${p.how}): ${p.detail}`,
    uk: (p) =>
      `Копія бази для доказу не збігається з базою (${p.how}): ${p.detail}`,
    hint: {
      en: "No plan was written. The schema engine cannot reproduce part of the current database, so the plan cannot be proved; bring the named objects to a form the engine models, or fix the drift by hand and plan again.",
      uk: "План не записано. Двигун схеми не відтворює частину поточної бази, тож план не довести; приведіть названі об'єкти до форми, яку двигун моделює, або виправте дрейф вручну й сплануйте знову.",
    },
  },
  "plan.proof-not-empty": {
    en: (p) =>
      `After the proof run the copy still differs from the desired state: ${p.count} engine action(s) remain, the first is \`${p.first}\``,
    uk: (p) =>
      `Після прогону-доказу копія все ще відрізняється від бажаного стану: лишилось дій двигуна — ${p.count}, перша — \`${p.first}\``,
    hint: {
      en: "No plan was written. The plan does not bring the database to the desired state; if the database drifted, fix the drift by hand and plan again, otherwise report the plan.",
      uk: "План не записано. План не приводить базу до бажаного стану; якщо база дрейфнула, виправте дрейф вручну й сплануйте знову, інакше повідомте про план.",
    },
  },
  "plan.fingerprint-disagrees": {
    en: (p) =>
      `After the proof run the catalog fingerprint of the copy differs from the desired state; sections: ${p.sections}`,
    uk: (p) =>
      `Після прогону-доказу відбиток каталогу копії відрізняється від бажаного стану; секції: ${p.sections}`,
    hint: {
      en: "No plan was written. The plan steps do not reach what the fingerprint sees; if the database drifted in these sections, fix the drift by hand and plan again, otherwise report the plan.",
      uk: "План не записано. Кроки плану не досягають того, що бачить відбиток; якщо база дрейфнула в цих секціях, виправте дрейф вручну й сплануйте знову, інакше повідомте про план.",
    },
  },
  "plan.schema-only-proof": {
    en: () =>
      "The proof ran on a copy without data: it shows the schema converges, not that existing rows satisfy new constraints. Rehearse with `apply --rehearse` or rely on the atomic rollback of apply.",
    uk: () =>
      "Доказ виконано на копії без даних: він показує, що схема сходиться, а не що наявні рядки задовольняють нові обмеження. Відрепетируйте через `apply --rehearse` або покладіться на атомарний відкат застосування.",
  },
  "plan.owner-mismatch": {
    en: (p) =>
      `${p.count} object(s) are owned by a role other than the one that applies, so the plan cannot manage them: ${p.objects}`,
    uk: (p) =>
      `Об'єктів, якими володіє не роль, що застосовує, тож план не може ними керувати: ${p.count}: ${p.objects}`,
    hint: {
      en: `No plan was written. Managed objects belong to the role that applies: another owner can bypass row level security, and an object the plan drops or alters needs an owner whose privileges the applying role has (membership WITH INHERIT TRUE). ${OWNER_RECIPE.en}, and plan again.`,
      uk: `План не записано. Керовані об'єкти належать ролі, що застосовує: інший власник може обходити захист рядків, а об'єкт, який план знімає чи змінює, потребує власника, чиї привілеї має роль застосування (членство WITH INHERIT TRUE). ${OWNER_RECIPE.uk} й сплануйте знову.`,
    },
  },
  "plan.database-locale": {
    en: (p) =>
      `The database ${p.database} has the collation ${p.actual}, but the project sorts by ${p.expected}: rows would sort differently in the database and in the client`,
    uk: (p) =>
      `База ${p.database} має колляцію ${p.actual}, а проєкт сортує за ${p.expected}: рядки сортувалися б у базі й на клієнті по-різному`,
    hint: {
      en: (p) =>
        `Nothing was planned. The collation of a database cannot be altered. ${
          p.databaseLanguage === undefined
            ? "Move the data"
            : `Set sortLanguage in project.meta.json to "${p.databaseLanguage}", or move the data`
        }: as a superuser dump the database (\`pg_dump\`) and drop it, drop the template too (\`ALTER DATABASE simetra_template IS_TEMPLATE false\`, then \`DROP DATABASE simetra_template WITH (FORCE)\`), run \`simetra roles\` (it creates both with the language of the project) and restore the dump.`,
      uk: (p) =>
        `Нічого не сплановано. Колляцію бази не змінити. ${
          p.databaseLanguage === undefined
            ? "Перенесіть дані"
            : `Вкажіть у sortLanguage файлу project.meta.json "${p.databaseLanguage}" або перенесіть дані`
        }: від суперкористувача зніміть дамп бази (\`pg_dump\`) і видаліть її, видаліть і шаблон (\`ALTER DATABASE simetra_template IS_TEMPLATE false\`, потім \`DROP DATABASE simetra_template WITH (FORCE)\`), запустіть \`simetra roles\` (він створить обидві з мовою проєкту) і відновіть дамп.`,
    },
  },
  "plan.platform-role-missing": {
    en: (p) =>
      `The platform role ${p.role} that the generated SQL grants to does not exist on the ${p.server} server`,
    uk: (p) =>
      `Платформної ролі ${p.role}, якій згенерований SQL дає гранти, немає на сервері ${p.server === "shadow" ? "тіні" : "цілі"}`,
    hint: {
      en: "Nothing was planned or created. Platform roles live in the cluster, not in the database, so plan and apply do not create them: run `simetra roles` once as a superuser, and run the command again.",
      uk: "Нічого не сплановано й не створено. Платформні ролі живуть у кластері, а не в базі, тож план і застосування їх не створюють: один раз запустіть `simetra roles` суперкористувачем і повторіть команду.",
    },
  },
  "plan.role-missing": {
    en: (p) =>
      `The role(s) ${p.roles} that the desired SQL names do not exist on the ${p.server} server`,
    uk: (p) =>
      `Ролей ${p.roles}, які названо в бажаному SQL, немає на сервері ${p.server === "shadow" ? "тіні" : "цілі"}`,
    // Походження ролі читається з даних T0 (`providerRoles` — ролі запиту API
    // провайдера проєкту), а не з імені: їх створює `roles`, решту — оператор
    hint: {
      en: (p) =>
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
      uk: (p) =>
        [
          "Нічого не сплановано й не створено. Ролі живуть у кластері, а не в базі, тож план і застосування їх не створюють.",
          p.providerRoles === ""
            ? undefined
            : `Один раз запустіть \`simetra roles\` суперкористувачем, щоб створити ${p.providerRoles}, і повторіть команду.`,
          p.operatorRoles === ""
            ? undefined
            : `Логін і CONNECT для ${p.operatorRoles} створює оператор; див. docs/external-writer.md застосунку.`,
        ]
          .filter((part) => part !== undefined)
          .join(" "),
    },
  },
  "plan.policy-function-reachable": {
    en: (p) =>
      `The role ${p.role} on the target can call the policy function(s) ${p.functions} directly, past row level security: through membership it reaches EXECUTE (${p.executeRoles}) and USAGE on every schema (${p.usageRoles})`,
    uk: (p) =>
      `Роль ${p.role} на цілі може викликати функції політик ${p.functions} напряму, повз захист рядків: через членство вона досягає EXECUTE (${p.executeRoles}) і USAGE на кожну схему (${p.usageRoles})`,
    hint: {
      en: (p) =>
        `Nothing was planned or created. No role but a superuser, the owner and roles with the rights of the owner may reach both a role with EXECUTE on a policy function and pg_read_all_data or pg_write_all_data; every membership counts, also one without INHERIT, because one session can switch between its roles. As a superuser, or as a role with ADMIN on the revoked role for the grants it made itself, run ${p.revoke} If Postgres answers "dependent privileges exist", the role losing the membership has granted it on: revoke those grants first, or add CASCADE, which also takes the right from everyone it granted it to.${p.groups === undefined ? "" : ` The REVOKE takes the right from every member of ${p.groups}; the other way out is to take ${p.role} out of ${p.groups}, also when it is a member only through another role; if ${p.role} also has the right by a direct grant, revoke that grant too.`} Then run the command again. Grant the role SELECT on the tables it needs instead.`,
      uk: (p) =>
        `Нічого не сплановано й не створено. Жодна роль, крім суперкористувача, власника й ролі з правами власника, не може досягати і ролі з EXECUTE на функцію політики, і pg_read_all_data чи pg_write_all_data; рахується кожне членство, також без INHERIT, бо один сеанс перемикається між своїми ролями. Від суперкористувача чи ролі з ADMIN на роль, яку відкликають (вона відкликає лише власні гранти), виконайте ${p.revoke} Якщо Postgres відповідає "dependent privileges exist", роль, яка втрачає членство, видала його далі: спершу відкличте ці гранти або додайте CASCADE, що забере право й у всіх, кому вона його дала.${p.groups === undefined ? "" : ` REVOKE забирає право в кожного члена ${p.groups}; другий вихід — вилучити ${p.role} з ${p.groups}, також коли вона член лише через іншу роль; якщо ${p.role} має право ще й прямим грантом, прямий грант теж відкличте.`} Тоді повторіть команду. Натомість дайте ролі SELECT на потрібні таблиці.`,
    },
  },
  "plan.platform-role-shape": {
    en: (p) =>
      `The platform role ${p.role} on the ${p.server} server has an unsafe shape (${p.violation}): a grant role must be NOLOGIN NOINHERIT with no other attribute and belong to no role; a login role must have LOGIN and no other attribute and belong only to its parents, each with INHERIT FALSE, SET TRUE and no ADMIN; members of either may only administer it, and no API request role may be a member of either`,
    uk: (p) =>
      `Платформна роль ${p.role} на сервері ${p.server === "shadow" ? "тіні" : "цілі"} має небезпечну форму (${p.violation}): роль грантів мусить бути NOLOGIN NOINHERIT без інших атрибутів і ні в що не входити; роль входу — мати LOGIN без інших атрибутів і входити лише у свої батьківські ролі, кожну з INHERIT FALSE, SET TRUE і без ADMIN; члени обох можуть лише керувати нею, а роль запиту API не може бути членом жодної з них`,
    hint: {
      en: "Nothing was planned or created. `simetra roles` does not change an existing role: fix it by hand with `ALTER ROLE <role> NO<attribute>` for an attribute, `REVOKE <role> FROM <member>` (or revoke the role it belongs to) for a membership, or `GRANT <parent> TO <login role> WITH INHERIT FALSE, SET TRUE` for a missing or wrong membership of a login role, and run the command again.",
      uk: "Нічого не сплановано й не створено. `simetra roles` наявну роль не змінює: виправте її вручну — `ALTER ROLE <роль> NO<атрибут>` для атрибута, `REVOKE <роль> FROM <член>` (або відкличте роль, у яку вона входить) для членства чи `GRANT <батько> TO <роль входу> WITH INHERIT FALSE, SET TRUE` для відсутнього чи хибного членства ролі входу — і повторіть команду.",
    },
  },
  "plan.owner-not-bypassrls": {
    en: () =>
      "The connected role has neither BYPASSRLS nor superuser: it would see only the rows row-level security allows, so the plan, the apply and the rehearsal cannot be trusted",
    uk: () =>
      "Підключена роль не має ні BYPASSRLS, ні прав суперкористувача: вона бачила б лише рядки, які дозволяє захист на рівні рядків, тож плану, застосуванню й репетиції не можна довіряти",
    hint: {
      en: "Nothing was planned or written. As a superuser run ALTER ROLE <role> BYPASSRLS, or connect as a role that has it.",
      uk: "Нічого не сплановано й не записано. Від суперкористувача виконайте ALTER ROLE <роль> BYPASSRLS або підключіться роллю, що його має.",
    },
  },
  "plan.owner-provider-login": {
    en: (p) =>
      `The connected role ${p.role} is a shared login of the database provider's services: the application's objects would be owned by the role those services run under`,
    uk: (p) =>
      `Підключена роль ${p.role} — спільний вхід сервісів провайдера бази: власником об'єктів застосунку стала б роль, під якою працюють ці сервіси`,
    hint: {
      en: "Nothing was planned or written. Connect as your own migrator login: a role of the application with BYPASSRLS that no provider service uses.",
      uk: "Нічого не сплановано й не записано. Підключіться власним входом мігратора: роллю застосунку з BYPASSRLS, якою не користується жоден сервіс провайдера.",
    },
  },
  "plan.foreign-function-executable": {
    en: (p) =>
      `SQL of the folder can reach ${p.count} object(s) of the database that are not in the folder:\n${p.objects}`,
    uk: (p) =>
      `SQL теки дістається об'єктів бази, яких немає в теці (${p.count}):\n${p.objects}`,
    hint: {
      en: (p) =>
        [
          "No role that runs SQL of the folder, except an external one, may execute a function outside it, and no range, operator or cast may call one unchecked. Another program may depend on these objects, so the platform changed nothing: pick a way out for each and run the command again. A function that the compiler accepts (LANGUAGE sql or plpgsql, only allowed statements in the body) can be moved into the folder. A function nobody needs is removed by its owner, the owner of its schema or a superuser. Run a command on a function as its owner, or as a superuser where it has SET ROLE or the owner is another role.",
          ...foreignExecuteExits(p, "en"),
        ].join("\n"),
      uk: (p) =>
        [
          "Жодна роль, під якою йде SQL теки, крім зовнішньої, не може виконувати функцію поза текою, а діапазон, оператор чи приведення — кликати її без звірки. Від цих об'єктів може залежати інша програма, тож платформа нічого не змінила: оберіть вихід для кожного й повторіть команду. У теку можна перенести функцію, яку приймає компілятор (мова sql або plpgsql, у тілі лише дозволені оператори). Непотрібну функцію видаляє її власник, власник її схеми або суперкористувач. Команду над функцією виконуйте від її власника, а де є SET ROLE чи власник інший — від суперкористувача.",
          ...foreignExecuteExits(p, "uk"),
        ].join("\n"),
    },
  },
  "plan.identity-table-missing": {
    en: (p) =>
      p.reason === "privilege"
        ? `The connected role cannot place the provision triggers on the identity table ${p.table}: it needs USAGE on its schema and TRIGGER on the table`
        : `The identity table ${p.table} does not exist, so the provision triggers of the model have no table to be placed on`,
    uk: (p) =>
      p.reason === "privilege"
        ? `Підключена роль не може поставити тригери провізії на таблицю ідентичності ${p.table}: їй потрібні USAGE на схему й TRIGGER на таблицю`
        : `Таблиці ідентичності ${p.table} немає, тож тригерам провізії моделі ніде стати`,
    hint: {
      en: (p) => hintOf(IDENTITY_TABLE_HINTS, p, "table").en,
      uk: (p) => hintOf(IDENTITY_TABLE_HINTS, p, "table").uk,
    },
  },
  "plan.identity-trigger-locked": {
    en: (p) =>
      p.reason === "disabled"
        ? `The plan changes the enabled state of the provision trigger ${p.trigger} on the identity table ${p.table} (it is not in its normal enabled state); only the owner of the table, ${p.login}, can do that`
        : `The plan removes the provision trigger ${p.trigger} from the identity table ${p.table}, which only the owner of the table, ${p.login}, can do`,
    uk: (p) =>
      p.reason === "disabled"
        ? `План змінює стан вмикання тригера провізії ${p.trigger} на таблиці ідентичності ${p.table} (він не в звичайному ввімкненому стані); це може лише власник таблиці, ${p.login}`
        : `План знімає тригер провізії ${p.trigger} з таблиці ідентичності ${p.table}, а це може лише власник таблиці, ${p.login}`,
    hint: {
      en: (p) =>
        p.reason === "disabled"
          ? `Nothing was planned or written. Set the trigger on ${p.table} back to its enabled state as ${p.login}, and plan again. If the trigger was changed outside Simetra, treat it as a sign of tampering and check it with the owner of the table.`
          : `Nothing was planned or written. Run this removal as ${p.login}. If the live trigger was changed outside Simetra, treat it as a sign of tampering and check it with the owner of the table.`,
      uk: (p) =>
        p.reason === "disabled"
          ? `Нічого не сплановано й не записано. Поверніть тригеру на ${p.table} звичайний ввімкнений стан від ${p.login} і сплануйте знову. Якщо тригер змінено поза Simetra, вважайте це ознакою підробки й звірте його з власником таблиці.`
          : `Нічого не сплановано й не записано. Виконайте це зняття від ${p.login}. Якщо живий тригер змінено поза Simetra, вважайте це ознакою підробки й звірте його з власником таблиці.`,
    },
  },
  "plan.storage-added": {
    en: (p) =>
      `The plan adds the file storage property to the live table ${p.table}: its existing rows would have no file size and no byte record`,
    uk: (p) =>
      `План додає властивість storage до живої таблиці ${p.table}: наявні рядки лишилися б без розміру файлу й без байтів`,
    hint: {
      en: (p) =>
        `Nothing was planned or written. Put the files in a new object that has storage from the start, and move the rows there; a catalog with a live table cannot gain storage in place (table ${p.table}).`,
      uk: (p) =>
        `Нічого не сплановано й не записано. Заведіть новий об'єкт зі storage з самого початку й перенесіть рядки туди: довідник з живою таблицею не може отримати storage на місці (таблиця ${p.table}).`,
    },
  },
  "plan.storage-removed": {
    en: (p) =>
      `The plan removes the file storage property from the live table ${p.table}: the bytes of its rows would stay in the bucket with no row to own them`,
    uk: (p) =>
      `План прибирає властивість storage з живої таблиці ${p.table}: байти її рядків лишилися б у бакеті без рядка-власника`,
    hint: {
      en: (p) =>
        `Nothing was planned or written. Delete the rows of ${p.table} through commands first so the runtime removes their bytes, then drop the whole object; storage cannot be removed from a live table in place.`,
      uk: (p) =>
        `Нічого не сплановано й не записано. Спершу видаліть рядки ${p.table} командами, щоб рантайм прибрав їхні байти, а тоді прибирайте весь об'єкт: storage не знімається з живої таблиці на місці.`,
    },
  },
  "plan.type-guard-unsupported": {
    en: (p) =>
      p.reason === "equality"
        ? `Plan step ${p.step} changes the type of a column whose old type has no equality operator, so the platform cannot compare the values before and after the change`
        : `Plan step ${p.step} changes a column type in a way the platform cannot check for lost values (${p.reason})`,
    uk: (p) =>
      p.reason === "equality"
        ? `Крок плану ${p.step} змінює тип колонки, старий тип якої не має оператора рівності, тож платформа не може порівняти значення до й після зміни`
        : `Крок плану ${p.step} змінює тип колонки так, що платформа не може перевірити втрату значень (${p.reason})`,
    hint: {
      en: (p) =>
        p.reason === "equality"
          ? "No plan was written. A type such as json has no equality, so the check cannot tell whether values survive; move the column to a comparable type (for example jsonb or text) through a data step first, then change the type."
          : "No plan was written. The check needs a plain `<column>::<new type>` conversion, an old type the plan can see and a cast both ways between the types; make the change through a data step instead.",
      uk: (p) =>
        p.reason === "equality"
          ? "План не записано. Тип на кшталт json не має рівності, тож перевірка не скаже, чи збереглися значення; спершу переведіть колонку в порівнюваний тип (наприклад, jsonb чи text) кроком даних, потім змініть тип."
          : "План не записано. Перевірці потрібне просте приведення `<колонка>::<новий тип>`, видимий планові старий тип і приведення між типами в обидва боки; зробіть зміну кроком даних.",
    },
  },
  "plan.type-change-dependent": {
    en: (p) =>
      `The plan changes the type of a column that these objects depend on, and the schema engine does not rebuild them: ${p.objects}`,
    uk: (p) =>
      `План змінює тип колонки, від якої залежать ці об'єкти, а двигун схеми їх не перебудовує: ${p.objects}`,
    hint: {
      en: "No plan was written. A trigger WHEN condition or UPDATE OF list and a BEGIN ATOMIC function block a column type change; drop them in one metadata change and create them again after the type change in the next.",
      uk: "План не записано. Умова WHEN чи перелік UPDATE OF тригера й функція BEGIN ATOMIC блокують зміну типу колонки; зніміть їх однією зміною метаданих і створіть знову після зміни типу наступною.",
    },
  },
  "plan.promotion-record-missing": {
    en: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) was a CustomTable when the target was last applied: the plan is a promotion, and its record plans/${p.objectId}.promotion.json is missing`,
    uk: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) був CustomTable під час останнього застосування цілі: план — промоція, а її запису plans/${p.objectId}.promotion.json немає`,
    hint: {
      en: "No plan was written. The record carries what the database cannot derive (which adopted column becomes which attribute, the conversion classes); restore the file written by promote from version control, or check out the commit of the promotion.",
      uk: "План не записано. Запис несе те, чого не вивести з бази (яка прийнята колонка стає яким реквізитом, класи конверсій); відновіть файл, записаний promote, з контролю версій або перейдіть на коміт промоції.",
    },
  },
  "plan.promotion-record-invalid": {
    en: (p) => `The promotion record ${p.file} is not valid: ${p.detail}`,
    uk: (p) => `Запис промоції ${p.file} невалідний: ${p.detail}`,
    hint: {
      en: "No plan was written. A record is never repaired by guessing; restore the file written by promote. A record of an older format: when that promotion is already applied on every target, delete the file, because the database keeps the applied promotions; otherwise promote again on the state before the promotion.",
      uk: "План не записано. Запис ніколи не виправляється вгадуванням; відновіть файл, записаний promote. Запис старого формату: якщо цю промоцію вже застосовано на кожній цілі, видаліть файл, бо застосовані промоції пам'ятає база; інакше повторіть promote на стані до промоції.",
    },
  },
  "plan.promotion-base": {
    en: (p) =>
      `The promotion record ${p.file} was written for model ${p.base}, but the target was last applied with model ${p.marker}`,
    uk: (p) =>
      `Запис промоції ${p.file} написано для моделі ${p.base}, а ціль востаннє застосовано з моделлю ${p.marker}`,
    hint: {
      en: "No plan was written. A promotion is applied exactly on the state it was made from: apply the commit before the promotion first, then plan the promotion.",
      uk: "План не записано. Промоція застосовується рівно на стані, з якого її зроблено: спершу застосуйте коміт до промоції, потім сплануйте промоцію.",
    },
  },
  "plan.promotion-drift": {
    en: (p) =>
      p.cause === "unverified"
        ? `The promotion ${p.file} needs a target equal to the state recorded at the last apply, and this platform version cannot compare the two catalog fingerprints`
        : `The promotion ${p.file} needs a target equal to the state recorded at the last apply, and the target differs${p.objects === "" ? "" : `: ${p.objects}${Number(p.omitted) > 0 ? ` and ${p.omitted} more (grants are listed first)` : ""}`}${p.sections === "" ? "" : `; catalog fingerprint sections: ${p.sections}`}${p.roles === "" ? "" : `; the differing grants name ${p.roles}`}${p.elsewhere === "yes" ? "; none of these objects belongs to the promoted tables: the whole database must match, not only them" : ""}`,
    uk: (p) =>
      p.cause === "unverified"
        ? `Промоція ${p.file} вимагає цілі, рівної стану останнього застосування, а ця версія платформи не може порівняти два відбитки каталогу`
        : `Промоція ${p.file} вимагає цілі, рівної стану останнього застосування, а ціль відрізняється${p.objects === "" ? "" : `: ${p.objects}${Number(p.omitted) > 0 ? ` і ще ${p.omitted} (гранти названо першими)` : ""}`}${p.sections === "" ? "" : `; секції відбитка каталогу: ${p.sections}`}${p.roles === "" ? "" : `; гранти, що розійшлися, називають ${p.roles}`}${p.elsewhere === "yes" ? "; жоден із цих об'єктів не належить до таблиць промоції: збігатися має вся база, а не лише вони" : ""}`,
    hint: {
      en: (p) =>
        p.cause === "unverified"
          ? "No plan was written. Apply the commit before the promotion with this platform version first, then plan the promotion."
          : "No plan was written. The promotion judges who writes a table from the files, so the database must equal them; no permission opens it. Apply the commit before the promotion first. That apply REVOKES every grant the files do not declare, so move its writer to commands before it. To keep a grant, declare it in sql/ and apply that; a write grant on a promoted table then stops promote with the role, the file and the line.",
      uk: (p) =>
        p.cause === "unverified"
          ? "План не записано. Спершу застосуйте цією версією платформи коміт до промоції, потім сплануйте промоцію."
          : "План не записано. Промоція судить письменника таблиці за файлами, тож база мусить їм дорівнювати; жоден дозвіл її не відкриває. Спершу застосуйте коміт до промоції. Це застосування ВІДКЛИЧЕ кожен грант, якого немає у файлах, тож до нього переведіть письменника на команди. Щоб зберегти грант, оголосіть його в sql/ і застосуйте; грант запису на таблицю промоції тоді зупинить promote з роллю, файлом і рядком.",
    },
  },
  "plan.promotion-record-mismatch": {
    en: (p) =>
      p.detail === "dataSteps"
        ? `The promotion record ${p.file} has data step ${p.step} that does not match the record and the desired state: ${p.reason}`
        : `The promotion record ${p.file} does not match what the models before and after the promotion show: ${p.detail}`,
    uk: (p) =>
      p.detail === "dataSteps"
        ? `Запис промоції ${p.file} має крок даних ${p.step}, що не збігається із записом і бажаним станом: ${p.reason}`
        : `Запис промоції ${p.file} не збігається з тим, що показують моделі до й після промоції: ${p.detail}`,
    hint: {
      en: "No plan was written. Either the record was edited, or a later commit changed the promoted object; apply the promotion on its own commit, then plan the later changes.",
      uk: "План не записано. Або запис змінено вручну, або пізніший коміт змінив промотований об'єкт; застосуйте промоцію на її коміті, потім сплануйте пізніші зміни.",
    },
  },
  "plan.promotion-record-stale": {
    en: (p) =>
      `The promotion record ${p.file} does not fit the state of object ${p.objectId} in the target and in the metadata`,
    uk: (p) =>
      `Запис промоції ${p.file} не відповідає стану об'єкта ${p.objectId} у цілі й у метаданих`,
    hint: {
      en: "No plan was written. The promotion it describes was reverted or never reached this state; remove the record if the promotion is abandoned, or restore the metadata of the promotion.",
      uk: "План не записано. Промоцію, яку він описує, скасовано або вона не дійшла до цього стану; приберіть запис, якщо від промоції відмовились, або відновіть метадані промоції.",
    },
  },
  "plan.promotion-needs-marker": {
    en: (p) =>
      `The target has no apply state, but table ${p.table} that the promotion record ${p.file} adopts already exists`,
    uk: (p) =>
      `Ціль не має стану застосування, а таблиця ${p.table}, яку приймає запис промоції ${p.file}, уже існує`,
    hint: {
      en: "No plan was written. Without the state before the promotion the plan cannot prove the live table is the adopted one; apply the state before the promotion first, then plan the promotion.",
      uk: "План не записано. Без стану до промоції план не доведе, що жива таблиця — та сама прийнята; спершу застосуйте стан до промоції, потім сплануйте промоцію.",
    },
  },
  "plan.promotion-multiple": {
    en: (p) => `One plan cannot carry more than one promotion: ${p.objects}`,
    uk: (p) => `Один план не несе більше однієї промоції: ${p.objects}`,
    hint: {
      en: "No plan was written. Apply the promotions one at a time, each on its own commit.",
      uk: "План не записано. Застосовуйте промоції по одній, кожну на її коміті.",
    },
  },
  "plan.promotion-unsupported": {
    en: (p) =>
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
            : p.reason === "descendants"
              ? `Table ${p.table} of the promotion ${p.file} ${p.children === "" ? "is partitioned" : `has inheritance children or partitions (${p.children})`}, so reading the table of the kind would return rows that commands do not write`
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
                      : `Table ${p.table} of the promotion ${p.file} has no primary key, so the plan cannot prove that rows keep their values`,
    uk: (p) =>
      p.write === "backfill"
        ? p.reason === "dataStepTable"
          ? p.detail === "rule"
            ? `Таблиця ${p.table} кроку заповнення ${p.step} має правило перезапису UPDATE, яке виконало б інші оператори поряд із заповненням чи замість нього, тож кількість заповнених рядків нічого б не доводила`
            : `Таблиця ${p.table} кроку заповнення ${p.step} має нащадків за успадкуванням чи партиціонована, тож заповнення запустило б тригери, яких план не показує`
          : `Крок заповнення ${p.step} заповнює ${p.column} таблиці ${p.table}, на яку посилається зовнішній ключ з ON UPDATE CASCADE, SET NULL чи SET DEFAULT, тож рядки інших таблиць могли б змінитися поза планом`
        : p.reason === "labelTranslation"
          ? `Запис промоції ${p.file} перекладає мітки виду, а план їх ще не підтримує`
          : p.reason === "sequenceSchema"
            ? `Колонка ${p.column} таблиці ${p.table} промоції ${p.file} залежить від послідовності ${p.sequence} поза схемою таблиці, тож план перестворив би послідовність і скинув би її лічильник`
            : p.reason === "descendants"
              ? `Таблиця ${p.table} промоції ${p.file} ${p.children === "" ? "партиціонована" : `має нащадків за успадкуванням чи партиції (${p.children})`}, тож читання таблиці виду повертало б рядки, яких команди не пишуть`
              : p.reason === "dataStepTable"
                ? p.detail === "rule"
                  ? `Таблиця ${p.table} кроку даних ${p.step} промоції ${p.file} має правило перезапису UPDATE, яке виконало б інші оператори поряд з оновленням кроків даних чи замість нього, тож запис не довів би записані рядки`
                  : `Таблиця ${p.table} кроку даних ${p.step} промоції ${p.file} має нащадків за успадкуванням чи партиціонована, тож один запис і його замір збереження охопили б різні рядки`
                : p.reason === "dataStepType"
                  ? p.detail === "oldType"
                    ? `Крок даних ${p.step} промоції ${p.file} заповнює ${p.column} таблиці ${p.table}, тип якої теж змінюється, а старий тип ${p.type} — не рядковий тип без межі, тож значення, записане до зміни, могло б мовчки округлитися`
                    : p.detail === "cast"
                      ? `Значення кроку даних ${p.step} промоції ${p.file} не приводиться до ${p.type} — типу ${p.column} таблиці ${p.table} на момент запису`
                      : p.detail === "unparsed"
                        ? `Крок даних ${p.step} промоції ${p.file} пише ${p.column} таблиці ${p.table} у типі ${p.type}, якого план не називає схемою й типом, тож не перевірить, що тип є на цілі`
                        : `Крок даних ${p.step} промоції ${p.file} пише ${p.column} таблиці ${p.table} у типі ${p.type}, який ${p.detail === "changed" ? `крок плану ${p.by} створює, змінює чи знищує` : p.detail === "unproven" ? `крок плану ${p.by} вживає в операторі, предмета якого план не визначає, тож план не доведе, що тип не зміниться` : "відсутній на цілі до плану"}, а кроки даних ідуть до кроків двигуна`
                  : p.reason === "dataStepKey"
                    ? `Крок даних ${p.step} промоції ${p.file} адресує рядки ${p.table} за ${p.key}, який ${p.detail === "notPrimaryKey" ? "не є одноколонковим первинним ключем таблиці" : p.detail === "retired" ? "виводиться з ужитку" : p.detail === "fillTarget" ? "сам є ціллю fill" : "змінює тип"}`
                    : p.reason === "dataStepReferenced"
                      ? `Крок даних ${p.step} промоції ${p.file} змінює ${p.column} таблиці ${p.table}, на яку посилається зовнішній ключ з ON UPDATE CASCADE, SET NULL чи SET DEFAULT, тож рядки інших таблиць змінилися б поза доказом збереження`
                      : `Таблиця ${p.table} промоції ${p.file} не має первинного ключа, тож план не доведе, що рядки зберегли значення`,
    hint: {
      en: (p) =>
        p.write === "backfill"
          ? p.reason === "dataStepTable"
            ? p.detail === "rule"
              ? "No plan was written. Drop the UPDATE rule of the table, or fill the NULL values before applying."
              : "No plan was written. Fill the NULL values of the column before applying."
            : "No plan was written. Drop the cascading update of the referencing foreign key, or fill the NULL values before applying."
          : p.reason === "sequenceSchema"
            ? "No plan was written. Move the sequence into the schema of the table or remove the dependency before promoting."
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
      uk: (p) =>
        p.write === "backfill"
          ? p.reason === "dataStepTable"
            ? p.detail === "rule"
              ? "План не записано. Зніміть правило UPDATE таблиці або заповніть значення NULL до застосування."
              : "План не записано. Заповніть значення NULL колонки до застосування."
            : "План не записано. Зніміть каскадне оновлення зовнішнього ключа, що посилається, або заповніть значення NULL до застосування."
          : p.reason === "sequenceSchema"
            ? "План не записано. Перенесіть послідовність у схему таблиці або зніміть залежність перед промоцією."
            : p.reason === "descendants"
              ? "План не записано. Таблиця виду стоїть сама. Від власника кожного нащадка виконайте ALTER TABLE <нащадок> NO INHERIT <таблиця> (для партиції — ALTER TABLE <таблиця> DETACH PARTITION <партиція>) або лишіть таблицю CustomTable; партиціоновану таблицю промотувати не можна."
              : p.reason === "dataStepTable"
                ? p.detail === "rule"
                  ? "План не записано. Зніміть правило UPDATE таблиці перед промоцією або промотуйте цю таблицю без кроків даних."
                  : "План не записано. Промотуйте цю таблицю без кроків даних."
                : p.reason === "dataStepType"
                  ? p.detail === "cast"
                    ? "План не записано. Приведіть вираз fill явно до типу колонки."
                    : p.detail === "unparsed"
                      ? "План не записано. Дайте колонці тип, який план може назвати: ім'я типу, за потреби кваліфіковане схемою, з модифікаторами чи межами масиву, коли треба; або промотуйте без кроку даних на цю колонку."
                      : "План не записано. Спершу застосуйте зміну типу окремим планом, потім промотуйте."
                  : p.reason === "dataStepKey"
                    ? "План не записано. Крок даних адресує рядки одноколонковим первинним ключем таблиці, який зберігає зміст і тип через промоцію."
                    : p.reason === "dataStepReferenced"
                      ? "План не записано. Зніміть каскадне оновлення зовнішнього ключа, що посилається, або промотуйте без кроку на цю колонку."
                      : "План не записано. Промотуйте без цієї частини або дочекайтеся версії платформи, що її підтримує; таблиці потрібен первинний ключ до промоції.",
    },
  },
  "plan.promotion-applied": {
    en: (p) =>
      `The promotion record ${p.file} is already applied to this target and is ignored`,
    uk: (p) =>
      `Запис промоції ${p.file} уже застосовано до цієї цілі, його проігноровано`,
    hint: {
      en: "The file stays in plans/ until every instance has applied it.",
      uk: "Файл лишається в plans/, доки його не застосують усі інстанси.",
    },
  },
  "plan.promotion-not-applicable": {
    en: (p) =>
      `The promotion record ${p.file} does not apply to this target: object ${p.objectId} was never an adopted table here, and it is ignored`,
    uk: (p) =>
      `Запис промоції ${p.file} не стосується цієї цілі: об'єкт ${p.objectId} тут ніколи не був прийнятою таблицею, його проігноровано`,
    hint: {
      en: "A new environment gets the promoted object directly; the record matters only to instances that hold the adopted table.",
      uk: "Нове середовище отримує промотований об'єкт одразу; запис важить лише для інстансів, які мають прийняту таблицю.",
    },
  },
  "plan.rename-not-realized": {
    en: (p) =>
      `The schema engine plan would drop or lose data of tables or columns that the promotion renames: ${p.objects}`,
    uk: (p) =>
      `План двигуна схеми знищив би чи втратив би дані таблиць або колонок, які перейменовує промоція: ${p.objects}`,
    hint: {
      en: "No plan was written. The promotion renames these objects before the engine compares the states, so the engine should keep them; the record and the desired state disagree. Promote again on the state before the promotion, or report the plan output as a platform defect.",
      uk: "План не записано. Промоція перейменовує ці об'єкти до того, як двигун порівнює стани, тож двигун мав би їх зберегти; запис і бажаний стан розходяться. Повторіть промоцію на стані до неї або повідомте вивід плану як дефект платформи.",
    },
  },
  "plan.removal-unclassified": {
    en: (p) =>
      `The promotion removes or redefines objects of the adopted tables that no conversion class covers: ${p.paths}`,
    uk: (p) =>
      `Промоція знімає чи перевизначає об'єкти прийнятих таблиць, яких не покриває жоден клас конверсії: ${p.paths}`,
    hint: {
      en: "No plan was written. Every adopted constraint, index, default, comment, policy or grant that disappears needs a conversion class in promote; give it one, or keep the object. An adopted primary key must match the kind's key, and the identity, generated expression or collation of a column cannot change in a promotion.",
      uk: "План не записано. Кожне прийняте обмеження, індекс, значення за замовчуванням, коментар, політика чи грант, що зникає, потребує класу конверсії в promote; призначте його або збережіть об'єкт. Прийнятий первинний ключ мусить збігатися з ключем виду, а identity, вираз генерованої колонки чи колляція колонки в промоції не змінюються.",
    },
  },
  "plan.platform-replacement-missing": {
    en: (p) =>
      `The promotion gives the class platform to adopted objects that the desired state has no replacement for: ${p.objects}`,
    uk: (p) =>
      `Промоція дає клас platform прийнятим об'єктам, яким бажаний стан не має заміни: ${p.objects}`,
    hint: {
      en: "No plan was written. The class platform means the kind replaces the adopted object: an equivalent index or constraint on the same table, a foreign key with the same columns, target, MATCH and deferrability (only RESTRICT and NO ACTION may swap), a Ref to an enumeration for a CHECK value list, or a unit of the same class on the same table. Generated grants and read policies replace only equal grants and permissive policies of the same command; triggers are replaced only by a subscription trigger with the same handler, timing, level, events and condition columns, or by the row mechanics for moddatetime; register keys are not generated yet. Give such an object the class removed (it then needs the remove: permission) or keep the table adopted.",
      uk: "План не записано. Клас platform означає, що вид заміняє прийнятий об'єкт: еквівалентним індексом чи обмеженням на тій самій таблиці, FK з тими самими колонками, ціллю, MATCH і відкладеністю (міняються місцями лише RESTRICT і NO ACTION), Ref на перерахування для переліку значень у CHECK або одиницею того самого класу на тій самій таблиці. Згенеровані гранти й політики читання замінюють лише рівні гранти й permissive-політики тієї самої команди; тригер замінюють лише тригер підписки з тим самим обробником, часом, рівнем, подіями й колонками умови або механіка рядка замість moddatetime; ключів регістрів ще немає. Дайте такому об'єкту клас removed (тоді потрібен дозвіл remove:) або лишіть таблицю прийнятою.",
    },
  },
  "plan.property-not-reproduced": {
    en: (p) =>
      `The promotion gives the class property to the adopted ${p.object} of ${p.subject}, but the desired state does not recreate it equivalently: ${p.detail}`,
    uk: (p) =>
      `Промоція дає клас property прийнятому об'єкту ${p.object} предмета ${p.subject}, але бажаний стан не відтворює його еквівалентно: ${p.detail}`,
    hint: {
      en: "No plan was written. The class property means the kind recreates the adopted element equivalently on the same table: the same columns, expression, predicate, NULLS NOT DISTINCT and deferrability. The record, a later metadata change or a hand edit broke that. Give the element the class removed in promote (it then needs the remove: permission) or make the kind recreate it equivalently.",
      uk: "План не записано. Клас property означає, що вид відтворює прийнятий елемент еквівалентно на тій самій таблиці: ті самі колонки, вираз, предикат, NULLS NOT DISTINCT і відкладеність. Запис, пізніша зміна метаданих чи ручна правка це порушили. Дайте елементу клас removed у promote (тоді потрібен дозвіл remove:) або зробіть так, щоб вид відтворював його еквівалентно.",
    },
  },
  "plan.provider-trigger-taken": {
    en: (p) =>
      `Trigger ${p.trigger} on ${p.table} already exists and was not created by Simetra; the generated trigger would silently replace it`,
    uk: (p) =>
      `Тригер ${p.trigger} на ${p.table} уже є і створений не Simetra; згенерований тригер тихо замінив би його`,
    hint: {
      en: "No plan was written. Rename the existing trigger (ALTER TRIGGER … RENAME TO …): it keeps working under the new name. For a subscription, another physicalName also works.",
      uk: "План не записано. Перейменуйте наявний тригер (ALTER TRIGGER … RENAME TO …): він працюватиме далі під новим ім'ям. Підписці можна й дати інший physicalName.",
    },
  },
  "plan.provider-trigger-undeclared": {
    en: (p) =>
      `Step ${p.step} drops trigger ${p.trigger} on ${p.table}: the application does not declare it and it is not in the last applied state`,
    uk: (p) =>
      `Крок ${p.step} знімає тригер ${p.trigger} на ${p.table}: застосунок його не оголошує, і його немає в останньому застосованому стані`,
    hint: {
      en: "To keep the trigger, declare it as a verbatim SQL unit (its CREATE TRIGGER in a file under sql/) and plan again: the plan then leaves it in place. Allow the relaxation only if the trigger must go.",
      uk: "Щоб зберегти тригер, оголосіть його дослівною одиницею (його CREATE TRIGGER у файлі під sql/) і сплануйте знову: тоді план його не чіпає. Дозволяйте послаблення, лише якщо тригер треба зняти.",
    },
  },
  "plan.trigger-function-unseedable": {
    en: (p) =>
      `Function ${p.function} of a trigger on a provider table lies outside the managed schemas and is written in ${p.language}; the shadow and the proof copy can only reproduce such a function in sql or plpgsql`,
    uk: (p) =>
      `Функція ${p.function} тригера на таблиці провайдера лежить поза керованими схемами й написана мовою ${p.language}; тінь і копія доказу відтворюють таку функцію лише мовою sql чи plpgsql`,
    hint: {
      en: "No plan was written. The trigger stays outside Simetra and keeps working; to plan this database, make its function a plpgsql wrapper that calls the current one.",
      uk: "План не записано. Тригер лишається поза Simetra й працює далі; щоб планувати цю базу, зробіть його функцію обгорткою plpgsql, що кличе поточну.",
    },
  },
  "plan.row-version-first": {
    en: (p) =>
      `The plan writes data into table(s) ${p.tables} that already have row mechanics, but the database has no sequence simetra.row_version yet; the data steps would run before the engine steps that create it`,
    uk: (p) =>
      `План пише дані в таблиці ${p.tables}, що вже мають механіку рядка, але в базі ще немає послідовності simetra.row_version; кроки даних пішли б до кроків двигуна, які її створюють`,
    hint: {
      en: "No plan was written. Apply the platform update (the sequence) first, then plan the promotion again.",
      uk: "План не записано. Спершу застосуйте оновлення платформи (послідовність), потім сплануйте промоцію знову.",
    },
  },
  "plan.rights-source-access": {
    en: (p) =>
      `The applying role cannot read every row of the adopted rights source table(s) ${p.tables}: it lacks USAGE on the schema or SELECT on the table, or row level security is enabled and the role neither owns the table nor has BYPASSRLS`,
    uk: (p) =>
      `Роль застосування не може прочитати всіх рядків прийнятих таблиць-джерел прав ${p.tables}: вона не має USAGE на схемі чи SELECT на таблиці або на таблиці увімкнено захист рядків, а роль нею не володіє й не має BYPASSRLS`,
    hint: {
      en: "No plan was written. The rights functions run as their owner, the applying role (SECURITY DEFINER), and read these tables. The applying role always needs USAGE on the schema and SELECT on the table; when the table has row level security enabled, it must also own the table (`ALTER TABLE … OWNER TO <role>`, in a step that has the permission) or have BYPASSRLS, because row level security shows every row only to the owner or a BYPASSRLS role. Fix this and plan again.",
      uk: "План не записано. Функції прав виконуються від свого власника — ролі застосування (SECURITY DEFINER) — і читають ці таблиці. Ролі застосування завжди потрібні USAGE на схемі й SELECT на таблиці; коли на таблиці увімкнено захист рядків, вона ще мусить володіти таблицею (`ALTER TABLE … OWNER TO <роль>` кроком, що має на це дозвіл) або мати BYPASSRLS, бо захист рядків показує всі рядки лише власнику чи ролі з BYPASSRLS. Виправте це й сплануйте знову.",
    },
  },
  "plan.rights-source-unknown-keys": {
    en: (p) =>
      `Rows of the adopted assignment source "${p.source}" carry role keys no role declares in sourceKeys: ${p.keys}${Number(p.more) > 0 ? ` and ${p.more} more` : ""}; these rows grant nothing`,
    uk: (p) =>
      `Рядки прийнятого джерела призначень "${p.source}" несуть ключі ролей, яких жодна роль не оголошує в sourceKeys: ${p.keys}${Number(p.more) > 0 ? ` і ще ${p.more}` : ""}; ці рядки прав не дають`,
    hint: {
      en: "Add the key to sourceKeys of the archetype it stands for, or fix the rows; until then a row with an unknown key gives no rights.",
      uk: "Додайте ключ у sourceKeys архетипу, який він означає, або виправте рядки; доти рядок з невідомим ключем прав не дає.",
    },
  },
  "plan.rights-full-access-lost": {
    en: (p) =>
      `The rights change would leave no fullAccess holder in ${p.scopes}`,
    uk: (p) => `Зміна прав лишила б без носія fullAccess рівні ${p.scopes}`,
    hint: {
      en: "Keep a fullAccess archetype assigned in each affected scope before planning again.",
      uk: "Залиште призначений архетип fullAccess у кожному зачепленому скоупі й побудуйте план знову.",
    },
  },
  "plan.rights-orphans": {
    en: (p) =>
      `Rights rows no longer grant rights: custom roles ${p.customRoles}; assignments ${p.assignments}${Number(p.more) > 0 ? `; ${p.more} more` : ""}`,
    uk: (p) =>
      `Рядки прав більше не дають прав: кастомні ролі ${p.customRoles}; призначення ${p.assignments}${Number(p.more) > 0 ? `; ще ${p.more}` : ""}`,
    hint: {
      en: "Review these row IDs and remove or update them through rights administration commands.",
      uk: "Перевірте id цих рядків і приберіть або оновіть їх командами адміністрування прав.",
    },
  },
  "plan.rights-catalog-entry": {
    en: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) becomes a membership or role-assignments catalog, but it already exists on the target: its existing rows were never judged by the service-user write rule`,
    uk: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) стає довідником членства чи призначень ролей, але вже є на цілі: його наявних рядків правило запису службових користувачів ніколи не судило`,
    hint: {
      en: "No plan was written. Turning an existing object into a membership or role-assignments catalog is not supported yet; declare a new catalog instead.",
      uk: "План не записано. Перетворення наявного об'єкта на довідник членства чи призначень ролей ще не підтримується; оголосіть новий довідник.",
    },
  },
  "plan.kind-label-reused": {
    en: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) takes the kind label "${p.label}", which belonged to another object, ${p.previousKind} ${p.previousName} (${p.previousId}), in the applied history of the target`,
    uk: (p) =>
      `${p.kind} ${p.name} (${p.objectId}) бере мітку виду "${p.label}", яка в історії застосувань цілі належала іншому об'єктові: ${p.previousKind} ${p.previousName} (${p.previousId})`,
    hint: {
      en: "No plan was written. A kind label is never reused: grants, role deltas, number counters and `_type` values stay in the data under the label, and the new object would take them over. For a new object set a different `kindLabel` in its file, and if the file is already committed, a new `id` too: the label of a committed object never changes. To bring the previous object back, give the file its former `id`.",
      uk: "План не записано. Мітку виду не вживають повторно: гранти, дельти ролей, лічильники номерів і значення `_type` лишаються в даних під міткою, і новий об'єкт перейняв би їх. Для нового об'єкта задайте інший `kindLabel` у його файлі, а якщо файл уже закомічено — ще й новий `id`: мітка закоміченого об'єкта не змінюється. Щоб повернути попередній об'єкт, дайте файлу його колишній `id`.",
    },
  },
  "plan.not-null-violation": {
    en: (p) =>
      p.detail === "promotion"
        ? `Column ${p.column} of ${p.table} becomes NOT NULL and has ${p.rows} row(s) with NULL, and the table belongs to the promotion of this plan, so the plan does not fill it with the default: the preservation proof checks its values`
        : String(p.detail).startsWith("registerPeriod")
          ? `The register becomes periodic, and its table ${p.table} has ${p.rows} record(s) without a period. A record of a periodic register always has one`
          : p.detail === "addColumn"
            ? `Column ${p.column} is added to ${p.table} as NOT NULL without a default, and the table has ${p.rows} row(s), which would get NULL`
            : p.detail === "generated"
              ? `Generated column ${p.column} is added to ${p.table} as NOT NULL, and its expression gives NULL for ${p.rows} row(s)`
              : `Column ${p.column} of ${p.table} becomes NOT NULL and has ${p.rows} row(s) with NULL, and the desired column has no default to fill them with${p.detail === "formerFolders" ? ". The catalog stops having folders, and a folder keeps this attribute empty" : ""}`,
    uk: (p) =>
      p.detail === "promotion"
        ? `Колонка ${p.column} таблиці ${p.table} стає NOT NULL і має рядків з NULL: ${p.rows}, а таблиця належить промоції цього плану, тож план не заповнює її default: її значення звіряє доказ збереження`
        : String(p.detail).startsWith("registerPeriod")
          ? `Регістр стає періодичним, а його таблиця ${p.table} має записів без періоду: ${p.rows}. Запис періодичного регістра завжди має період`
          : p.detail === "addColumn"
            ? `Колонку ${p.column} додають до ${p.table} як NOT NULL без default, а таблиця має рядків: ${p.rows}, і вони отримали б NULL`
            : p.detail === "generated"
              ? `Генеровану колонку ${p.column} додають до ${p.table} як NOT NULL, а її вираз дає NULL для рядків: ${p.rows}`
              : `Колонка ${p.column} таблиці ${p.table} стає NOT NULL і має рядків з NULL: ${p.rows}, а бажана колонка не має default, яким їх заповнити${p.detail === "formerFolders" ? ". Довідник перестає мати групи, а в групи цей реквізит порожній" : ""}`,
    hint: {
      en: (p) =>
        p.detail === "promotion"
          ? "No plan was written. Declare a data step or a repair of the promotion for this column, or fill the NULL values before applying."
          : p.detail === "registerPeriodSubordinate"
            ? "No plan was written and no row was changed. In this order: 1) cancel the posting of the documents that write to the register; 2) plan and apply the change; 3) post the documents again."
            : p.detail === "registerPeriod"
              ? `No plan was written and no row was changed. In this order: 1) as the owner of the database, save the records: SELECT * FROM ${p.table}, and delete them from the table; 2) plan and apply the change; 3) write them back with a period: with SQL as the owner of the database, or with the operation write (runtime.run), mode "merge". ${REGISTER_WRITE_LIMITS.en}`
              : p.detail === "generated"
                ? "No plan was written. Change the expression so it gives a value for every row, drop notNull, or fix the data it reads before applying."
                : p.detail === "formerFolders"
                  ? "No plan was written and no row was changed. The database still keeps the attribute empty in a folder, so the folders cannot be filled yet. Either give the attribute a defaultValue: the plan writes it to the former folders. Or, in this order: 1) remove required from the attribute, plan and apply the change of hierarchyType; 2) fill the attribute in the former folders; 3) put required back, plan and apply."
                  : "No plan was written. Give the attribute a defaultValue, or fill the NULL values before applying.",
      uk: (p) =>
        p.detail === "promotion"
          ? "План не записано. Оголосіть для цієї колонки крок даних чи ремонт промоції або заповніть значення NULL до застосування."
          : p.detail === "registerPeriodSubordinate"
            ? "План не записано, жодного рядка не змінено. По порядку: 1) скасуйте проведення документів, що пишуть у регістр; 2) сплануйте й застосуйте зміну; 3) проведіть документи знову."
            : p.detail === "registerPeriod"
              ? `План не записано, жодного рядка не змінено. По порядку: 1) від власника бази збережіть записи: SELECT * FROM ${p.table}, і видаліть їх із таблиці; 2) сплануйте й застосуйте зміну; 3) запишіть їх знову вже з періодом: SQL від власника бази або операцією write (runtime.run), mode "merge". ${REGISTER_WRITE_LIMITS.uk}`
              : p.detail === "generated"
                ? "План не записано. Змініть вираз так, щоб він давав значення для кожного рядка, зніміть notNull або виправте дані, які він читає, до застосування."
                : p.detail === "formerFolders"
                  ? "План не записано, жодного рядка не змінено. База ще тримає реквізит у групах порожнім, тож заповнити їх поки не можна. Або дайте реквізиту defaultValue: план запише його колишнім групам. Або по порядку: 1) зніміть required з реквізиту, сплануйте й застосуйте зміну hierarchyType; 2) заповніть реквізит у колишніх групах; 3) поверніть required, сплануйте й застосуйте."
                  : "План не записано. Дайте реквізиту defaultValue або заповніть значення NULL до застосування.",
    },
  },
  "plan.folder-values": {
    en: (p) =>
      `Attribute column(s) ${p.column} of ${p.table} have a value in ${p.rows} folder(s) (first keys: ${p.keys}). A folder has only standard attributes, and the plan never erases a value`,
    uk: (p) =>
      `Колонки реквізиту ${p.column} таблиці ${p.table} мають значення в групах: ${p.rows} (перші ключі: ${p.keys}). Група має лише стандартні реквізити, а план значень не стирає`,
    hint: {
      en: (p) =>
        p.detail === "promotionNotNull"
          ? `No plan was written and no row was changed. The column is NOT NULL in the adopted table, so the folders cannot be cleared there. In this order: 1) declare a data step (fill) of the promotion for this attribute with the expression: ${p.expression}. It erases the values: to keep them, copy them first: ${p.show}; 2) plan again and apply: the plan asks for a permission to drop NOT NULL.`
          : p.detail === "promotion"
            ? `No plan was written and no row was changed. In this order: 1) clear the attribute in the folders of the adopted table: ${p.clear}. It erases the values: to keep them, copy them first: ${p.show}; if the attribute is filled by a data step of the promotion, make the step give NULL for a folder; 2) plan again.`
            : p.detail === "notNull"
              ? `No plan was written and no row was changed. The column is still NOT NULL, so a folder cannot be cleared yet. In this order: 1) stay on the previous platform version, or put it back; 2) remove required from the attribute, plan and apply: the plan asks for a permission to drop NOT NULL; 3) clear the attribute in the folders: ${p.clear}. It erases the values: to keep them, copy them first: ${p.show}; 4) put required back in the metadata file, but do not apply it on the previous version; 5) update the platform, plan and apply: the new version requires the attribute of items only.`
              : `No plan was written and no row was changed. In this order: 1) keep the application on the previous platform version, or put it back; 2) clear the attribute in the folders: ${p.clear}. It erases the values: to keep them, copy them first: ${p.show}; 3) update the platform, plan and apply.`,
      uk: (p) =>
        p.detail === "promotionNotNull"
          ? `План не записано, жодного рядка не змінено. У прийнятій таблиці колонка NOT NULL, тож очистити групи там не можна. По порядку: 1) оголосіть для реквізиту крок даних (fill) промоції з виразом: ${p.expression}. Значення зітруться: потрібні — спершу збережіть їх: ${p.show}; 2) сплануйте знову й застосуйте: план попросить дозвіл на зняття NOT NULL.`
          : p.detail === "promotion"
            ? `План не записано, жодного рядка не змінено. По порядку: 1) очистіть реквізит у групах прийнятої таблиці: ${p.clear}. Значення зітруться: потрібні — спершу збережіть їх: ${p.show}; якщо реквізит заповнює крок даних промоції, нехай крок дає групі NULL; 2) сплануйте знову.`
            : p.detail === "notNull"
              ? `План не записано, жодного рядка не змінено. Колонка ще NOT NULL, тож очистити групу поки не можна. По порядку: 1) лишіть попередню версію платформи або поверніть її; 2) зніміть required з реквізиту, сплануйте й застосуйте: план попросить дозвіл на зняття NOT NULL; 3) очистіть реквізит у групах: ${p.clear}. Значення зітруться: потрібні — спершу збережіть їх: ${p.show}; 4) поверніть required у файл метаданих, але попередньою версією не застосовуйте; 5) оновіть платформу, сплануйте й застосуйте: нова версія вимагає реквізиту лише в елементів.`
              : `План не записано, жодного рядка не змінено. По порядку: 1) лишіть застосунок на попередній версії платформи або поверніть її; 2) очистіть реквізит у групах: ${p.clear}. Значення зітруться: потрібні — спершу збережіть їх: ${p.show}; 3) оновіть платформу, сплануйте й застосуйте.`,
    },
  },
  "plan.folder-item-empty": {
    en: (p) =>
      p.detail === "added"
        ? `Required attribute column(s) ${p.column} are added to ${p.table} without a default, and the table has ${p.rows} item(s), which would have no value (first keys: ${p.keys})`
        : `Attribute column(s) ${p.column} of ${p.table} are required, and ${p.rows} item(s) have no value (first keys: ${p.keys})`,
    uk: (p) =>
      p.detail === "added"
        ? `Колонки обов'язкового реквізиту ${p.column} додаються до ${p.table} без типового значення, а таблиця має елементів: ${p.rows}, і вони лишилися б без значення (перші ключі: ${p.keys})`
        : `Колонки реквізиту ${p.column} таблиці ${p.table} обов'язкові, а елементів без значення: ${p.rows} (перші ключі: ${p.keys})`,
    hint: {
      en: (p) =>
        p.detail === "promotion"
          ? "No plan was written and no row was changed. Declare a data step of the promotion that gives the attribute a value in every item and NULL in a folder, or fill these items before the promotion; then plan again."
          : p.detail === "added"
            ? "No plan was written and no row was changed. Either give the attribute a defaultValue: the plan writes it to the items only. Or, in this order: 1) remove required from the new attribute, plan and apply; 2) fill it in every item; 3) put required back, plan and apply."
            : "No plan was written and no row was changed. In this order: 1) keep the attribute without required; 2) fill it in these items (a text of spaces only counts as empty); 3) set required, plan and apply. Or give the attribute a defaultValue: the plan writes it to the items that have NULL.",
      uk: (p) =>
        p.detail === "promotion"
          ? "План не записано, жодного рядка не змінено. Оголосіть крок даних промоції, що дає реквізиту значення в кожному елементі й NULL у групі, або заповніть ці елементи до промоції; далі сплануйте знову."
          : p.detail === "added"
            ? "План не записано, жодного рядка не змінено. Або дайте реквізиту defaultValue: план запише його лише елементам. Або по порядку: 1) зніміть required з нового реквізиту, сплануйте й застосуйте; 2) заповніть його в кожному елементі; 3) поверніть required, сплануйте й застосуйте."
            : "План не записано, жодного рядка не змінено. По порядку: 1) лишіть реквізит без required; 2) заповніть його в цих елементах (рядок із самих пробілів вважається порожнім); 3) поставте required, сплануйте й застосуйте. Або дайте реквізиту defaultValue: план запише його елементам, де NULL.",
    },
  },
  "plan.folder-item-parent": {
    en: (p) =>
      `${p.rows} row(s) of ${p.table} have an item as the parent in ${p.column} (first keys: ${p.keys}). In a catalog with hierarchyType "FoldersAndItems" only a folder can be a parent`,
    uk: (p) =>
      `Рядків ${p.table}, у яких батько в ${p.column} — елемент: ${p.rows} (перші ключі: ${p.keys}). У довіднику з hierarchyType "FoldersAndItems" батьком може бути лише група`,
    hint: {
      en: (p) =>
        p.folder === undefined
          ? `No plan was written and no row was changed. The database has no folders yet. In this order: 1) save the current tree if you need it, then clear all parents: UPDATE ${p.table} SET ${p.column} = NULL; 2) plan and apply the change to "FoldersAndItems"; 3) create the folders; 4) move the items into them.`
          : `No plan was written and no row was changed. In this order: 1) keep the application on the previous platform version, or put it back; 2) in each of these rows choose a folder as the parent, or clear the parent; all the rows: ${p.show}; 3) update the platform, plan and apply.`,
      uk: (p) =>
        p.folder === undefined
          ? `План не записано, жодного рядка не змінено. Груп у базі ще немає. По порядку: 1) збережіть теперішнє дерево, якщо воно потрібне, і приберіть усіх батьків: UPDATE ${p.table} SET ${p.column} = NULL; 2) сплануйте й застосуйте перехід на "FoldersAndItems"; 3) створіть групи; 4) перенесіть у них елементи.`
          : `План не записано, жодного рядка не змінено. По порядку: 1) лишіть застосунок на попередній версії платформи або поверніть її; 2) у кожному з цих рядків виберіть батьком групу або приберіть батька; усі рядки: ${p.show}; 3) оновіть платформу, сплануйте й застосуйте.`,
    },
  },
  "plan.folder-lines": {
    en: (p) =>
      `Tabular section ${p.table} has ${p.rows} line(s) that belong to a folder (first folders: ${p.keys}). A folder has only standard attributes and no lines`,
    uk: (p) =>
      `Таблична частина ${p.table} має рядків, що належать групі: ${p.rows} (перші групи: ${p.keys}). Група має лише стандартні реквізити, без рядків`,
    hint: {
      en: (p) =>
        `No plan was written and no row was changed. In this order: 1) keep the application on the previous platform version, or put it back; 2) delete the lines of these folders, or move them to an item; all the lines: ${p.show}; 3) update the platform, plan and apply.`,
      uk: (p) =>
        `План не записано, жодного рядка не змінено. По порядку: 1) лишіть застосунок на попередній версії платформи або поверніть її; 2) видаліть рядки цих груп або перенесіть їх до елемента; усі рядки: ${p.show}; 3) оновіть платформу, сплануйте й застосуйте.`,
    },
  },
  "plan.register-period-untruncated": {
    en: (p) =>
      `${p.rows} record(s) of register table ${p.table} have a period that is not the start of a period of periodicity ${p.periodicity} in time zone ${p.timezone}. A periodic register keeps the start of the period, so a new record of the same period would stand beside the old one instead of replacing it`,
    uk: (p) =>
      `Записів таблиці регістра ${p.table}, у яких period — не початок періоду (періодичність ${p.periodicity}, пояс ${p.timezone}): ${p.rows}. Періодичний регістр зберігає початок періоду, тож новий запис того самого періоду став би поруч зі старим, а не замість нього`,
    hint: {
      en: (p) =>
        `No plan was written and no row was changed. The periodicity became coarser, the time zone of the project changed, or the records were written before the table had this rule. ${registerPeriodFix(p, "en")}`,
      uk: (p) =>
        `План не записано, жодного рядка не змінено. Періодичність стала грубішою, змінився пояс проєкту або записи зроблено до того, як таблиця дістала це правило. ${registerPeriodFix(p, "uk")}`,
    },
  },
  "plan.register-key-duplicates": {
    en: (p) =>
      `The new record key of register table ${p.table} repeats in ${p.rows} record(s)${p.column === "" ? "" : ` (key columns that exist now: ${p.column})`}. A register keeps one record per key`,
    uk: (p) =>
      `Новий ключ запису таблиці регістра ${p.table} повторюється в записах: ${p.rows}${p.column === "" ? "" : ` (колонки ключа, які вже є: ${p.column})`}. Регістр тримає один запис на ключ`,
    hint: {
      en: (p) =>
        `No plan was written and no row was changed. The change takes the period or a dimension out of the key. ${registerKeyFix(p, "en")} Then plan again.`,
      uk: (p) =>
        `План не записано, жодного рядка не змінено. Зміна вилучає з ключа період або вимір. ${registerKeyFix(p, "uk")} Далі сплануйте знову.`,
    },
  },
  "plan.register-count-failed": {
    en: (p) =>
      `The plan could not count the records of register table ${p.table} against its new constraint: ${p.error} (SQLSTATE ${p.sqlstate})`,
    uk: (p) =>
      `План не зміг порахувати записи таблиці регістра ${p.table} проти її нового обмеження: ${p.error} (SQLSTATE ${p.sqlstate})`,
    hint: {
      en: "No plan was written. The count reads every record of the table. SQLSTATE 42501: plan with a role that sees all rows (the owner of the table without FORCE ROW LEVEL SECURITY, or a role with BYPASSRLS). 57014: the statement timeout is too short for the table; raise it for the planning connection and plan again.",
      uk: "План не записано. Підрахунок читає кожен запис таблиці. SQLSTATE 42501: плануйте роллю, що бачить усі рядки (власником таблиці без FORCE ROW LEVEL SECURITY чи роллю з BYPASSRLS). 57014: межа часу оператора закоротка для таблиці; збільште її для підключення плану й сплануйте знову.",
    },
  },
  "plan.backfill-order": {
    en: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its NULL values are filled with the default, but the engine plan does not set the desired default before the step that makes the column NOT NULL`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} стає NOT NULL, а її NULL заповнюються default, але план двигуна не ставить бажаний default до кроку, що робить колонку NOT NULL`,
    hint: {
      en: "No plan was written. This is a defect of the engine adapter's order, so report it to the platform maintainers; until then fill the NULL values before applying.",
      uk: "План не записано. Це дефект порядку адаптера двигуна, тож повідомте про нього супровідникам платформи; доти заповніть значення NULL до застосування.",
    },
  },
  "plan.backfill-unique": {
    en: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its ${p.rows} NULL values would be filled with one default value, while a unique key or index covers the column`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} стає NOT NULL, а її NULL (рядків: ${p.rows}) заповнилися б одним значенням default, тоді як колонку покриває унікальний ключ чи індекс`,
    hint: {
      en: "No plan was written. Fill the NULL values with distinct values before applying, or give a UUID attribute the newUuid default.",
      uk: "План не записано. Заповніть значення NULL різними значеннями до застосування або дайте реквізиту UUID default newUuid.",
    },
  },
  "plan.backfill-check": {
    en: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its NULL values would be filled with the default, but check constraint ${p.check} rejects that value in ${p.rows} row(s)`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} стає NOT NULL, а її NULL заповнилися б default, але обмеження CHECK ${p.check} відхиляє це значення в рядках: ${p.rows}`,
    hint: {
      en: "No plan was written. Give the attribute a default the constraint accepts, or fill the NULL values before applying.",
      uk: "План не записано. Дайте реквізиту default, який приймає обмеження, або заповніть значення NULL до застосування.",
    },
  },
  "plan.backfill-carrier-source": {
    en: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and its NULL values would be filled with the default, but the rights carrier copy ${p.copy} reads this column, and the plan does not prove the copies follow the filled value`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} стає NOT NULL, а її NULL заповнилися б default, але цю колонку читає копія носія прав ${p.copy}, і план не доводить, що копії підхоплять заповнене значення`,
    hint: {
      en: "No plan was written. Fill the NULL values before applying.",
      uk: "План не записано. Заповніть значення NULL до застосування.",
    },
  },
  "plan.backfill-rights-guard": {
    en: (p) =>
      `Column ${p.column} of ${p.table} becomes NOT NULL and step ${p.step} would fill its NULL values with the default, but step ${p.by} drops the rights guard trigger ${p.trigger} of the table before the fill: the guard also keeps the rights version, so the clients' rights snapshot would not follow the filled value`,
    uk: (p) =>
      `Колонка ${p.column} таблиці ${p.table} стає NOT NULL, і крок ${p.step} заповнив би її NULL значенням default, але крок ${p.by} до заповнення знімає запобіжник прав ${p.trigger} таблиці: запобіжник веде й версію прав, тож знімок прав клієнтів не підхопив би заповнене значення`,
    hint: {
      en: "No plan was written. Fill the NULL values before applying.",
      uk: "План не записано. Заповніть значення NULL до застосування.",
    },
  },
  "plan.numbering-backfill": {
    en: (p) =>
      `Step ${p.step} fills the NULL values of column ${p.column} of ${p.table}, but this plan also seeds the number counter of that table's numerator: the platform triggers of the table stay enabled during the fill, so empty numbers would be taken from a counter that is not seeded yet and could repeat the numbers already used`,
    uk: (p) =>
      `Крок ${p.step} заповнює NULL колонки ${p.column} таблиці ${p.table}, але цей самий план засіває й лічильник номерів нумератора цієї таблиці: тригери платформи таблиці під час заповнення ввімкнені, тож порожні номери взялися б з ще не засіяного лічильника й могли б повторити вже зайняті`,
    hint: {
      en: "No plan was written. Apply the change in two steps: first the numbering change, then the change that makes the column NOT NULL.",
      uk: "План не записано. Застосуйте зміни окремо: спершу зміну нумерації, потім зміну, що робить колонку NOT NULL.",
    },
  },
  "plan.backfill-count-failed": {
    en: (p) =>
      `The plan could not count the NULL values of column ${p.column} of ${p.table} with row security off: ${p.error} (SQLSTATE ${p.sqlstate})`,
    uk: (p) =>
      `План не зміг порахувати NULL колонки ${p.column} таблиці ${p.table} з вимкненою безпекою рядків: ${p.error} (SQLSTATE ${p.sqlstate})`,
    hint: {
      en: "No plan was written. The count must see every row: plan with a role that bypasses row security on this table (its owner without FORCE ROW LEVEL SECURITY, or a role with BYPASSRLS).",
      uk: "План не записано. Підрахунок мусить бачити всі рядки: плануйте роллю, що обходить безпеку рядків цієї таблиці (власником без FORCE ROW LEVEL SECURITY чи роллю з BYPASSRLS).",
    },
  },
  // Попередження, не відмова: заміна законна (спека промоції §8), але
  // тригер звужується, і автор має це побачити
  "plan.update-of-narrowed": {
    en: (p) =>
      `Trigger ${p.trigger} on ${p.table} fired on UPDATE OF ${p.columns}; the subscription fires only when a value actually changes`,
    uk: (p) =>
      `Тригер ${p.trigger} на ${p.table} спрацьовував на UPDATE OF ${p.columns}; підписка спрацьовує лише на справжню зміну значення`,
    hint: {
      en: "Review the handler: an UPDATE that writes the current values into these columns no longer runs it.",
      uk: "Перевірте обробник: UPDATE, що записує в ці колонки їхні поточні значення, його більше не запускає.",
    },
  },
  "plan.foreign-exclusive-lock": {
    en: (p) =>
      `Step ${p.step} takes ACCESS EXCLUSIVE on ${p.table}, a table outside the managed schemas: every read of it is blocked until the apply transaction ends`,
    uk: (p) =>
      `Крок ${p.step} бере ACCESS EXCLUSIVE на ${p.table} — таблиці поза керованими схемами: кожне її читання заблоковане до кінця транзакції застосування`,
    hint: {
      en: "Apply when the services that read this table can wait, or split the change so that this step goes alone.",
      uk: "Застосовуйте, коли сервіси, що читають цю таблицю, можуть зачекати, або розділіть зміну, щоб цей крок ішов окремо.",
    },
  },
  "plan.plpgsql-check-unavailable": {
    en: (p) =>
      p.on === "copy"
        ? `plpgsql_check could not be taken on the copy of the database for the proof (SQLSTATE ${p.sqlstate}: ${p.error}), so the proof did not check plpgsql function bodies with it`
        : "plpgsql_check is not available on the database: it is not installed for the applying role, and the role cannot install it, so function bodies are checked by the language validators only",
    uk: (p) =>
      p.on === "copy"
        ? `plpgsql_check не вдалося взяти на копії бази для доказу (SQLSTATE ${p.sqlstate}: ${p.error}), тож доказ не перевірив ним тіла plpgsql-функцій`
        : "plpgsql_check недоступне в базі: воно не встановлене для ролі застосування, і роль не може його поставити, тож тіла функцій перевіряють лише валідатори мов",
    hint: {
      en: (p) =>
        p.on === "copy"
          ? "A promotion requires plpgsql_check and is refused without it; another plan only warns. The copy lives on the server of the proof copies: make plpgsql_check available there for the applying role, or use a server that has it, then plan again."
          : "A promotion requires plpgsql_check and is refused without it; another plan only warns. Install plpgsql_check on the database (or let the applying role install it), then plan again.",
      uk: (p) =>
        p.on === "copy"
          ? "Промоція вимагає plpgsql_check і без нього відхиляється; інший план лише попереджає. Копія живе на сервері копій доказу: зробіть там plpgsql_check доступним для ролі застосування чи візьміть сервер, де воно є, і сплануйте знову."
          : "Промоція вимагає plpgsql_check і без нього відхиляється; інший план лише попереджає. Поставте plpgsql_check у базі (чи дозвольте ролі застосування його ставити) і сплануйте знову.",
    },
  },
  "database.failed": {
    en: (p) =>
      `The ${p.tool} call to the database at ${p.database} failed (${p.error}${p.sqlstate === undefined ? "" : `, SQLSTATE ${p.sqlstate}`}). Nothing was written.`,
    uk: (p) =>
      `Виклик ${p.tool} до бази ${p.database} не вдався (${p.error}${p.sqlstate === undefined ? "" : `, SQLSTATE ${p.sqlstate}`}). Нічого не записано.`,
    hint: {
      en: "The connection itself worked; the failure happened during the database work. The text of the driver error is withheld because it may carry credentials; look up the SQLSTATE, or rerun after fixing the database.",
      uk: "Саме підключення вдалося; збій стався під час роботи з базою. Текст помилки драйвера приховано, бо він може нести облікові дані; знайдіть SQLSTATE або повторіть після виправлення бази.",
    },
  },
  "data.scope-unspecified": {
    en: (p) =>
      `The create of ${p.object} names no ${p.attribute}, and the user is a member of ${p.scopes} scopes of kind "${p.scopeKind}": the scope of the new row is not specified. Nothing was written.`,
    uk: (p) =>
      `Створення ${p.object} не називає ${p.attribute}, а користувач — учасник ${p.scopes} скоупів виду "${p.scopeKind}": скоуп нового рядка не вказано. Нічого не записано.`,
    hint: {
      en: (p) =>
        `Pass values.${p.attribute} with the scope of the new row; it is taken by itself only when the user is a member of exactly one scope of the kind.`,
      uk: (p) =>
        `Передайте values.${p.attribute} зі скоупом нового рядка; сам він береться лише тоді, коли користувач — учасник рівно одного скоупу виду.`,
    },
  },
  "roles.create-role-denied": {
    en: (p) =>
      `The connecting role cannot create the platform role ${p.role} on the ${p.server} server: it has neither CREATEROLE nor SUPERUSER`,
    uk: (p) =>
      `Роль підключення не може створити платформну роль ${p.role} на сервері ${p.server === "shadow" ? "тіні" : "цілі"}: у неї немає ні CREATEROLE, ні SUPERUSER`,
    hint: {
      en: "Nothing was created on any server. Run `simetra roles` with a connection whose role has CREATEROLE, or ask the database administrator to create the role as NOLOGIN NOINHERIT.",
      uk: "Ні на одному сервері нічого не створено. Запустіть `simetra roles` з підключенням, роль якого має CREATEROLE, або попросіть адміністратора бази створити роль як NOLOGIN NOINHERIT.",
    },
  },
  "roles.admin-option-missing": {
    en: (p) =>
      `The connecting role cannot make the platform login role a member of ${p.role} on the ${p.server} server: it lacks ADMIN OPTION on that role, or the role does not exist`,
    uk: (p) =>
      `Роль підключення не може зробити платформну роль входу членом ${p.role} на сервері ${p.server === "shadow" ? "тіні" : "цілі"}: у неї немає ADMIN OPTION на цій ролі або ролі немає`,
    hint: {
      en: "The grant roles were created or checked; the login role was not created, because a login role without its memberships would silently change how the runtime reads. Run `simetra roles` with a role that has ADMIN OPTION on every parent of the login role, or ask the database administrator to create it.",
      uk: "Ролі грантів створено чи звірено; роль входу не створено, бо без своїх членств вона мовчки змінила б шлях читання рантайму. Запустіть `simetra roles` від ролі з ADMIN OPTION на кожній батьківській ролі ролі входу або попросіть адміністратора бази її створити.",
    },
  },
  "roles.membership-grant-denied": {
    en: (p) =>
      `The connecting role cannot add the missing membership of the platform login role ${p.role} in ${p.parent} on the ${p.server} server: it lacks ADMIN OPTION on ${p.parent}, or ${p.parent} does not exist`,
    uk: (p) =>
      `Роль підключення не може додати платформній ролі входу ${p.role} відсутнє членство в ${p.parent} на сервері ${p.server === "shadow" ? "тіні" : "цілі"}: у неї немає ADMIN OPTION на ${p.parent} або цієї ролі немає`,
    hint: {
      en: (p) =>
        `The grant roles were created or checked; the login role was left as it was, and the command runtime needs this membership. Run \`simetra roles\` with a role that has ADMIN OPTION on ${p.parent}, or ask the database administrator to run \`${p.statement}\`, then run \`simetra roles\` again.`,
      uk: (p) =>
        `Ролі грантів створено чи звірено; роль входу лишилася як була, а рантайму команд це членство потрібне. Запустіть \`simetra roles\` від ролі з ADMIN OPTION на ${p.parent} або попросіть адміністратора бази виконати \`${p.statement}\`, потім знову запустіть \`simetra roles\`.`,
    },
  },
  "roles.superuser-required": {
    en: (p) =>
      `The connecting role is not a superuser on ${p.database}: the command prepares the cluster only as a superuser that logs in as itself`,
    uk: (p) =>
      `Роль підключення не є суперкористувачем у ${p.database}: команда готує кластер лише від суперкористувача, що входить під власним іменем`,
    hint: {
      en: "This step was refused before it ran; roles or the database created earlier stay. Run `simetra roles` with a superuser DSN of the server through `--database-url-env`, naming a variable other than the owner's.",
      uk: "Цей крок відхилено до його виконання; створені раніше ролі чи база лишаються. Запустіть `simetra roles` з DSN суперкористувача сервера через `--database-url-env`, указавши змінну, відмінну від змінної власника.",
    },
  },
  "roles.unsafe-schema": {
    en: (p) =>
      `The schema ${p.schema} in ${p.database} is not safe for a superuser session (${p.reason}): its owner or content can run code with superuser rights`,
    uk: (p) =>
      `Схема ${p.schema} у ${p.database} небезпечна для сесії суперкористувача (${p.reason}): її власник чи вміст можуть виконати код з правами суперкористувача`,
    hint: {
      en: "This step was refused before it ran; roles or the database created earlier stay. The database owner can create objects there, so `simetra roles` refuses instead of installing an extension or running a grant next to them. Make the schema extensions belong to a superuser with no CREATE for anyone else and no objects of other owners, keep plpgsql_check in the schema extensions, make better_auth and agent_oauth belong to the auth login role, take CREATE on the database and on public away from the auth login role, drop its objects outside better_auth and agent_oauth, and remove any search_path of that role for this database other than better_auth. Then run the command again.",
      uk: "Цей крок відхилено до його виконання; створені раніше ролі чи база лишаються. Власник бази може створювати там об'єкти, тож `simetra roles` відмовляє, а не ставить розширення чи видає гранти поруч із ними. Зробіть власником схеми extensions суперкористувача без CREATE для інших і без об'єктів чужих власників, тримайте plpgsql_check у схемі extensions, зробіть власником better_auth і agent_oauth роль входу auth, заберіть у неї CREATE на базу й на public, видаліть її об'єкти поза better_auth і agent_oauth і приберіть її search_path для цієї бази, окрім better_auth. Потім повторіть команду.",
    },
  },
  "roles.unsafe-template": {
    en: (p) =>
      `The template database ${p.database} is not safe (${p.reason}): a template that a non-superuser owns or that accepts connections could carry code into every shadow`,
    uk: (p) =>
      `База-шаблон ${p.database} небезпечна (${p.reason}): шаблон, яким володіє не суперкористувач чи який приймає з'єднання, міг би занести код у кожну тінь`,
    hint: {
      en: "Nothing was changed. Drop the template as a superuser (`ALTER DATABASE … IS_TEMPLATE false`, then `DROP DATABASE … WITH (FORCE)`) and run `simetra roles` again: it recreates the template from template0.",
      uk: "Нічого не змінено. Видаліть шаблон від суперкористувача (`ALTER DATABASE … IS_TEMPLATE false`, потім `DROP DATABASE … WITH (FORCE)`) і запустіть `simetra roles` знову: він створить шаблон із template0 заново.",
    },
  },
  "roles.database-owner": {
    en: (p) =>
      `The database ${p.database} belongs to ${p.actual}, not to the application owner ${p.expected}`,
    uk: (p) =>
      `База ${p.database} належить ${p.actual}, а не власнику застосунку ${p.expected}`,
    hint: {
      en: "Nothing was changed. The owner creates the application schemas through CREATE on the database, so another owner would break the plan. As a superuser run `ALTER DATABASE … OWNER TO <owner>` after checking what the current owner changed, or point the command at a database that `simetra roles` creates.",
      uk: "Нічого не змінено. Власник створює схеми застосунку правом CREATE на базу, тож інший власник зламав би план. Від суперкористувача виконайте `ALTER DATABASE … OWNER TO <власник>`, перевіривши, що встиг змінити поточний власник, або вкажіть базу, яку створює `simetra roles`.",
    },
  },
  "roles.database-locale": {
    en: (p) =>
      `The database ${p.database} has the collation ${p.actual}, not ${p.expected}: sortLanguage of project.meta.json sets the collation, and the client compares text by it, so rows would sort differently in the database and in the client`,
    uk: (p) =>
      `База ${p.database} має колляцію ${p.actual}, а не ${p.expected}: колляцію задає sortLanguage у project.meta.json, і клієнт порівнює текст нею, тож рядки сортувалися б у базі й на клієнті по-різному`,
    hint: {
      en: (p) =>
        p.kind === "template"
          ? "Nothing was changed. The collation of a database cannot be altered, and `simetra roles` never drops a database. If the cluster belongs to another project, use a separate cluster: one cluster serves one application. Otherwise, as a superuser drop the template (`ALTER DATABASE … IS_TEMPLATE false`, then `DROP DATABASE … WITH (FORCE)`) and run `simetra roles` again: it recreates the template from template0 with the expected collation."
          : `Nothing was changed. The collation of a database cannot be altered, and \`simetra roles\` never drops a database. ${p.databaseLanguage === undefined ? "As" : `Set sortLanguage to "${p.databaseLanguage}", or as`} a superuser dump the database (\`pg_dump\`), drop it, run \`simetra roles\` again (it creates the database from template0 with the expected collation), then restore the dump into it.`,
      uk: (p) =>
        p.kind === "template"
          ? "Нічого не змінено. Колляцію бази не змінити, а `simetra roles` ніколи не видаляє базу. Якщо кластер належить іншому проєкту, візьміть окремий: один кластер обслуговує один застосунок. Інакше від суперкористувача видаліть шаблон (`ALTER DATABASE … IS_TEMPLATE false`, потім `DROP DATABASE … WITH (FORCE)`) і запустіть `simetra roles` знову: він створить шаблон із template0 з потрібною колляцією."
          : `Нічого не змінено. Колляцію бази не змінити, а \`simetra roles\` ніколи не видаляє базу. ${p.databaseLanguage === undefined ? "Від" : `Вкажіть у sortLanguage "${p.databaseLanguage}" або від`} суперкористувача зніміть дамп бази (\`pg_dump\`), видаліть її, запустіть \`simetra roles\` знову (він створить базу з template0 з потрібною колляцією), потім відновіть у неї дамп.`,
    },
  },
  "roles.sort-language-unavailable": {
    en: (p) =>
      `The server has no ICU collation for the sort language ${p.language}: a database created with it would sort by another language`,
    uk: (p) =>
      `На сервері немає колляції ICU для мови сортування ${p.language}: створена з нею база сортувала б за іншою мовою`,
    hint: {
      en: "Nothing was written. sortLanguage in project.meta.json must be a language the server knows exactly: pick one from `SELECT colllocale FROM pg_collation WHERE collprovider = 'i'` (often the code without its region) that `Intl.Collator.supportedLocalesOf` of Node returns too, then run `simetra roles` again.",
      uk: "Нічого не записано. sortLanguage у project.meta.json мусить бути мовою, яку сервер знає точно: виберіть її з `SELECT colllocale FROM pg_collation WHERE collprovider = 'i'` (часто це код без регіону), яку повертає й `Intl.Collator.supportedLocalesOf` у Node, і запустіть `simetra roles` знову.",
    },
  },
  "roles.shared-cluster": {
    en: (p) =>
      `A Simetra login role has an explicit CONNECT on other databases of this cluster (${p.databases}): one cluster serves one Simetra application`,
    uk: (p) =>
      `Роль входу Simetra має явний CONNECT до інших баз цього кластера (${p.databases}): один кластер обслуговує один застосунок Simetra`,
    hint: {
      en: "Nothing was created. Login roles are cluster-wide with fixed names, so the same login would get its rights in the other application's database. Use a separate cluster for each application, or revoke the explicit CONNECT on those databases if they are not Simetra applications.",
      uk: "Нічого не створено. Ролі входу кластерні з фіксованими іменами, тож той самий логін мав би свої права в базі іншого застосунку. Використайте окремий кластер для кожного застосунку або відкличте явний CONNECT на ці бази, якщо вони не застосунки Simetra.",
    },
  },
  "roles.extension-unavailable": {
    en: (p) =>
      `The server has no extension ${p.extension}: it is not listed in pg_available_extensions, so \`simetra roles\` cannot install it into the database or the template`,
    uk: (p) =>
      `На сервері немає розширення ${p.extension}: його немає в pg_available_extensions, тож \`simetra roles\` не може поставити його в базу чи шаблон`,
    hint: {
      en: (p) =>
        `Nothing was written. Install the package of the extension on the database server (for a Debian-based Postgres image from the PGDG repository it is postgresql-<major>-${String(p.extension).replaceAll("_", "-")}), then run \`simetra roles\` again.`,
      uk: (p) =>
        `Нічого не записано. Поставте пакет розширення на сервер бази (для образу Postgres на Debian з репозиторію PGDG це postgresql-<major>-${String(p.extension).replaceAll("_", "-")}) і запустіть \`simetra roles\` знову.`,
    },
  },
  "roles.dev-password-missing": {
    en: (p) =>
      `devPasswords reads the password of a login role from the environment variable ${p.variable}, and it is not set or empty`,
    uk: (p) =>
      `devPasswords читає пароль ролі входу зі змінної середовища ${p.variable}, а вона не задана чи порожня`,
    hint: {
      en: "Nothing was written. Set every SIMETRA_*_DEV_PASSWORD variable the diagnostics name in the environment of the command, then run it again.",
      uk: "Нічого не записано. Задайте в середовищі команди кожну змінну SIMETRA_*_DEV_PASSWORD, яку називають діагностики, і запустіть її знову.",
    },
  },
  "roles.dev-passwords-remote": {
    en: (p) =>
      `devPasswords sets known passwords only on a database of this machine, and the database host is ${p.host}`,
    uk: (p) =>
      `devPasswords ставить відомі паролі лише в базі цієї машини, а хост бази — ${p.host}`,
    hint: {
      en: "Nothing was written. Use devPasswords only with localhost, a 127.0.0.0/8 or ::1 address, or a unix socket; on any other server set the passwords of the login roles yourself.",
      uk: "Нічого не записано. Використовуйте devPasswords лише з localhost, адресою 127.0.0.0/8 чи ::1 або unix-сокетом; на іншому сервері паролі ролей входу ставте самі.",
    },
  },
  // Режим обслуговування прав (інструмент `rights-maintenance`): усі відмови
  // стоять до запису, окрім `outcome-unknown`, де результат транзакції невідомий
  "maintenance.model-mismatch": {
    en: (p) =>
      `The applied model (${p.applied}) is not the compiled one (${p.compiled}): rights maintenance works only on the database state the project describes`,
    uk: (p) =>
      `Застосована модель (${p.applied}) не збігається зі скомпільованою (${p.compiled}): обслуговування прав працює лише зі станом бази, який описує проєкт`,
    hint: {
      en: "Nothing was written. Apply the project first (`simetra apply`), or point the tool at the metadata that was applied.",
      uk: "Нічого не записано. Спершу застосуйте проєкт (`simetra apply`) або вкажіть метадані, які було застосовано.",
    },
  },
  "maintenance.unknown-role": {
    en: (p) => `The project has no rights role ${p.role}`,
    uk: (p) => `У проєкті немає ролі прав ${p.role}`,
    hint: {
      en: "Use the logical name of a role declared in the project metadata.",
      uk: "Вкажіть логічне ім'я ролі, оголошеної в метаданих проєкту.",
    },
  },
  "maintenance.role-level": {
    en: (p) =>
      `The role ${p.role} does not fit this action: it must be ${p.expected}`,
    uk: (p) =>
      `Роль ${p.role} не підходить для цієї дії: вона має бути ${p.expected}`,
    hint: {
      en: "Nothing was written. Pick a role of the required level that carries fullAccess where the action restores an owner.",
      uk: "Нічого не записано. Оберіть роль потрібного рівня, а для відновлення власника - з fullAccess.",
    },
  },
  "maintenance.role-ambiguous": {
    en: (p) =>
      `More than one role fits this action (${p.roles}); the choice is not made for you`,
    uk: (p) =>
      `Дії відповідає кілька ролей (${p.roles}); вибір за вас не робиться`,
    hint: {
      en: "Name the role in the input.",
      uk: "Вкажіть роль у вхідних даних.",
    },
  },
  "maintenance.unknown-scope-kind": {
    en: (p) => `The project has no scope kind ${p.scopeKind}`,
    uk: (p) => `У проєкті немає виду скоупу ${p.scopeKind}`,
    hint: {
      en: "Use the name of a scope kind declared in the project metadata.",
      uk: "Вкажіть ім'я виду скоупу, оголошеного в метаданих проєкту.",
    },
  },
  "maintenance.no-catalog": {
    en: (p) =>
      `The project has no ${p.level} rights catalog the tool can write to`,
    uk: (p) =>
      `У проєкті немає довідника прав рівня ${p.level}, у який може писати інструмент`,
    hint: {
      en: "A membership catalog that the platform generates is required to add a new member; a source adopted from the application is written by the application.",
      uk: "Щоб додати нового учасника, потрібен довідник членства, який генерує платформа; прийняте джерело пише сам застосунок.",
    },
  },
  "maintenance.scope-missing": {
    en: (p) => `The scope row ${p.scope} does not exist`,
    uk: (p) => `Рядка скоупу ${p.scope} не існує`,
    hint: {
      en: "Nothing was written. Pass the id of an existing scope row.",
      uk: "Нічого не записано. Вкажіть id наявного рядка скоупу.",
    },
  },
  "maintenance.unknown-user": {
    en: (p) => `The user ${p.user} is not in the users catalog`,
    uk: (p) => `Користувача ${p.user} немає в довіднику користувачів`,
    hint: {
      en: "Nothing was written. The user must sign up first; use the id the platform assigned.",
      uk: "Нічого не записано. Користувач має спершу зареєструватися; вкажіть id, який призначила платформа.",
    },
  },
  "maintenance.busy": {
    en: () => "Another apply or maintenance run holds the lock",
    uk: () => "Замок тримає інше застосування чи інший запуск обслуговування",
    hint: {
      en: "Nothing was written. Wait for the other run to finish and run the tool again.",
      uk: "Нічого не записано. Дочекайтеся завершення іншого запуску й запустіть інструмент знову.",
    },
  },
  "maintenance.not-first": {
    en: () => "The database already has a global role assignment",
    uk: () => "У базі вже є глобальне призначення ролі",
    hint: {
      en: "Nothing was written. The first assignment is made only once; later ones go through the rights administration commands.",
      uk: "Нічого не записано. Перше призначення робиться один раз; далі - командами адміністрування прав.",
    },
  },
  "maintenance.holder-exists": {
    en: (p) =>
      `The ${p.level} level already has an effective fullAccess holder`,
    uk: (p) => `Рівень ${p.level} уже має дієвого носія fullAccess`,
    hint: {
      en: "Nothing was written. The tool restores only a level that has no effective holder.",
      uk: "Нічого не записано. Інструмент відновлює лише рівень, де немає дієвого носія.",
    },
  },
  "maintenance.not-effective": {
    en: (p) => `The user ${p.user} would not hold an effective assignment`,
    uk: (p) => `Користувач ${p.user} не мав би дієвого призначення`,
    hint: {
      en: "The user or the membership row is invalid for rights; fix the row and run the tool again. If this appeared after the write, the transaction was rolled back.",
      uk: "Користувач чи рядок членства недійсні для прав; виправте рядок і запустіть інструмент знову. Якщо це з'явилося після запису, транзакцію відкочено.",
    },
  },
  "maintenance.invalid-member": {
    en: (p) => `The member row is invalid at ${p.path}`,
    uk: (p) => `Рядок учасника недійсний у ${p.path}`,
    hint: {
      en: "Nothing was written. Pass only attributes the membership catalog accepts on create; key, scope and user are set by the tool.",
      uk: "Нічого не записано. Передайте лише реквізити, які довідник членства приймає при створенні; ключ, скоуп і користувача задає інструмент.",
    },
  },
  "maintenance.member-required": {
    en: (p) => `The membership catalog requires the attribute ${p.attribute}`,
    uk: (p) => `Довідник членства вимагає реквізит ${p.attribute}`,
    hint: {
      en: "Nothing was written. Pass the attribute in member.",
      uk: "Нічого не записано. Передайте реквізит у member.",
    },
  },
  "maintenance.refused": {
    en: (p) => `The database refused the maintenance write (${p.reason})`,
    uk: (p) => `База відмовила в записі обслуговування (${p.reason})`,
    hint: {
      en: "Nothing was written. Connect with the role that applied the plan (SIMETRA_DATABASE_URL): only that login may enable the maintenance mode.",
      uk: "Нічого не записано. Підключіться роллю, що застосувала план (SIMETRA_DATABASE_URL): режим обслуговування вмикає лише цей вхід.",
    },
  },
  "maintenance.outcome-unknown": {
    en: () =>
      "The connection was lost after the write was sent: the outcome is unknown",
    uk: () => "З'єднання втрачено після надсилання запису: результат невідомий",
    hint: {
      en: "Run the tool again: it reports the current state and refuses what is already done.",
      uk: "Запустіть інструмент ще раз: він покаже поточний стан і відмовить у тому, що вже зроблено.",
    },
  },
  "maintenance.not-development": {
    en: () =>
      "The database does not carry the development flag simetra.environment = 'development'",
    uk: () =>
      "База не має ознаки бази розробника simetra.environment = 'development'",
    hint: {
      en: "Nothing was written. Adding a member past the invitation is allowed only in a development database.",
      uk: "Нічого не записано. Додати учасника в обхід запрошення можна лише в базі розробника.",
    },
  },
  "maintenance.member-exists": {
    en: (p) => `The user ${p.user} is already a member of this scope`,
    uk: (p) => `Користувач ${p.user} уже учасник цього скоупу`,
    hint: {
      en: "Nothing was written. Assign roles to an existing member through the rights administration commands.",
      uk: "Нічого не записано. Ролі наявному учаснику призначають команди адміністрування прав.",
    },
  },
  "maintenance.service-user": {
    en: (p) =>
      `The user ${p.user} is a service user: rights maintenance is not available to services`,
    uk: (p) =>
      `Користувач ${p.user} службовий: обслуговування прав службам недоступне`,
    hint: {
      en: "Nothing was written. A service user gets its level by provisioning and its roles through the rights administration commands.",
      uk: "Нічого не записано. Службовий користувач отримує рівень провізією, а ролі — командами адміністрування прав.",
    },
  },
  "introspect.unrepresentable": {
    en: (p) =>
      `${p.object}: ${p.property} cannot be represented in metadata files: ${p.detail}`,
    uk: (p) =>
      `${p.object}: ${p.property} не виражається у файлах метаданих: ${p.detail}`,
    hint: {
      en: "Reverse generation writes nothing while any object is unrepresentable; bring the object to a form CustomTable, PgEnum or a verbatim SQL unit can declare, or extend the model first.",
      uk: "Зворотна генерація нічого не пише, поки хоч один об'єкт невиражений; приведіть об'єкт до форми, яку оголошує CustomTable, PgEnum чи дослівна SQL-одиниця, або спершу розширте модель.",
    },
  },
  "introspect.identity-conflict": {
    en: (p) =>
      `${p.key} is described by more than one element of the metadata folder; the other one is at ${p.other}`,
    uk: (p) =>
      `${p.key} описано кількома елементами теки метаданих; інший — у ${p.other}`,
    hint: {
      en: "Identity is kept by schema and physical name, so each database object must have one description; remove the duplicate before introspecting again.",
      uk: "Ідентичність зберігається за схемою й фізичним іменем, тож кожен об'єкт бази мусить мати один опис; приберіть дублікат і повторіть інтроспекцію.",
    },
  },
  "introspect.project-mismatch": {
    en: (p) =>
      `project.meta.json declares ${p.field} ${p.project}, but introspection was asked for ${p.requested}`,
    uk: (p) =>
      `project.meta.json оголошує ${p.field} ${p.project}, а інтроспекцію запущено для ${p.requested}`,
    hint: {
      en: "An existing project file is never rewritten; introspect with the values it declares, or change the project file first.",
      uk: "Наявний файл проєкту не переписується; запустіть інтроспекцію з його значеннями або спершу змініть файл проєкту.",
    },
  },
  "introspect.path-collision": {
    en: (p) =>
      `${p.first} and ${p.second} would be written to the same file ${p.path}`,
    uk: (p) => `${p.first} і ${p.second} потрапили б в один файл ${p.path}`,
    hint: {
      en: "File names are derived from unit identities; rename one of the database objects so their file names differ.",
      uk: "Імена файлів виводяться з ідентичностей одиниць; перейменуйте один з об'єктів бази, щоб імена файлів різнилися.",
    },
  },
  "introspect.definer-check-unknown": {
    en: (p) =>
      `${p.function} is SECURITY DEFINER and the check could not be recovered from its body (${p.reason})`,
    uk: (p) =>
      `${p.function} — SECURITY DEFINER, і перевірку не відновлено з її тіла (${p.reason})`,
    hint: {
      en: "The declaration is written without check, so the compiler reports sql.declaration-check-missing. Add a check (declare-function) and let simetra fix insert the call guard as the first statement, or remove user and command from the callers.",
      uk: "Декларацію записано без check, тож компілятор дасть sql.declaration-check-missing. Додайте check (declare-function) і дозвольте simetra fix вставити запобіжник виклику першим оператором або приберіть user і command з викликачів.",
    },
  },
  "introspect.execute-narrowed": {
    en: (p) =>
      `${p.function}: EXECUTE of ${p.role} is not carried over (${p.reason === "anonymous" ? "a role without a session" : "outside the derived assignments"}), the plan revokes it`,
    uk: (p) =>
      `${p.function}: EXECUTE ролі ${p.role} не перенесено (${p.reason === "anonymous" ? "роль без сесії" : "поза виведеними призначеннями"}), план його відкличе`,
    hint: {
      en: (p) => hintOf(EXECUTE_NARROWED_HINTS, p, "outside-assignments").en,
      uk: (p) => hintOf(EXECUTE_NARROWED_HINTS, p, "outside-assignments").uk,
    },
  },
  "introspect.definer-platform-form-candidate": {
    en: (p) =>
      `${p.function} takes no arguments and returns SETOF uuid: it may be a platform form`,
    uk: (p) =>
      `${p.function} без аргументів і повертає SETOF uuid: це може бути форма платформи`,
    hint: {
      en: "Declare a scope kind with setFunction (or an access dimension with a values function) that names this function with the create or add mutation; the declaration is then removed and only the owner keeps EXECUTE, because the platform alone calls the function. Otherwise keep it as a SECURITY DEFINER RPC with a check.",
      uk: "Оголосіть вид скоупу з setFunction (чи вимір доступу з функцією значень), що називає цю функцію, мутацією create або add: декларацію буде видалено, а EXECUTE лишиться тільки у власника, бо функцію кличе лише платформа. Інакше лишіть її RPC SECURITY DEFINER з check.",
    },
  },
  "introspect.definer-foreign-grant": {
    en: (p) =>
      `${p.function}: the folder does not reproduce EXECUTE of ${p.role} (${p.reason})`,
    uk: (p) =>
      `${p.function}: тека не відтворює EXECUTE ролі ${p.role} (${p.reason})`,
    hint: {
      en: "Introspection writes nothing while the folder would silently take a privilege away. If the privilege comes from ALTER DEFAULT PRIVILEGES, revoke that default as the role that set it and introspect again: existing functions keep their EXECUTE, and the folder then names it with a GRANT. If the grant has WITH GRANT OPTION or another grantor, revoke it and grant EXECUTE as the owner without the option. If the role does not need the function, REVOKE EXECUTE ON FUNCTION … FROM the role.",
      uk: "Прийом нічого не пише, доки тека мовчки забирала б право. Якщо право дали ALTER DEFAULT PRIVILEGES, відкличте це типове право від ролі, що його задала, і повторіть прийом: наявні функції свій EXECUTE збережуть, а тека назве його оператором GRANT. Якщо грант має WITH GRANT OPTION чи іншого грантора, відкличте його й видайте EXECUTE від власника без опції. Якщо роль функції не потребує — REVOKE EXECUTE ON FUNCTION … FROM цієї ролі.",
    },
  },
  "introspect.definer-callers-drift": {
    en: (p) =>
      `The callers declared in the folder differ from EXECUTE in the database. Function [declared] / [database]: ${p.functions}`,
    uk: (p) =>
      `Викликачі, оголошені в теці, відрізняються від EXECUTE у базі. Функція [оголошено] / [база]: ${p.functions}`,
    hint: {
      en: "A declaration belongs to the author, so introspection never rewrites it, and nothing was written. If the folder has changes that the database does not have yet, run plan and apply first, then introspect again. If the database is right, set callers of each named function to the database list (declare-function), then introspect again.",
      uk: "Декларація належить авторові, тож інтроспекція її не переписує, і нічого не записано. Якщо тека має зміни, яких у базі ще немає, спершу виконайте plan і apply, а тоді повторіть інтроспекцію. Якщо правильна база, задайте callers кожної названої функції за переліком бази (declare-function) і повторіть інтроспекцію.",
    },
  },
  "introspect.definer-acl-changed": {
    en: () => "ACL or role membership changed during introspect; run it again",
    uk: () =>
      "ACL або членство ролей змінилися під час introspect; запустіть його ще раз",
    hint: {
      en: "Either the rights fingerprint of the snapshot (functions and schemas in scope, request and platform roles and their membership) differs from a fresh read of the catalog (check: fingerprint), or the EXECUTE facts derived from the snapshot disagree with the database's own privilege check for one of these roles (check: privilege; params function, role, privilege), or a SECURITY DEFINER function of the folder has no EXECUTE fact in the snapshot (check: fact; param function). Nothing was written.",
      uk: "Відбиток прав знімка (функції й схеми межі, ролі запиту й платформи та їхнє членство) відрізняється від свіжого читання каталогу (check: fingerprint), або факти EXECUTE, виведені зі знімка, розходяться з власною перевіркою привілеїв бази для однієї з цих ролей (check: privilege; параметри function, role, privilege), або SECURITY DEFINER функція теки не має факту EXECUTE у знімку (check: fact; параметр function). Нічого не записано.",
    },
  },
  "introspect.simetra-managed": {
    en: (p) =>
      `The database is managed by Simetra, and the metadata folder does not describe its kind objects: ${p.objects}; kind tables: ${p.tables}`,
    uk: (p) =>
      `База під керуванням Simetra, а тека метаданих не описує її об'єктів видів: ${p.objects}; таблиць видів: ${p.tables}`,
    hint: {
      en: "Introspection adopts a Simetra database only over the metadata folder it was applied from. Restore the metadata folder from git and introspect again; recovering the folder from the marker snapshot is tracked in issue #170. Nothing was written.",
      uk: "Інтроспекція приймає базу Simetra лише над текою метаданих, з якої її застосовано. Відновіть теку метаданих з git і повторіть інтроспекцію; відновлення теки зі знімка marker — задача #170. Нічого не записано.",
    },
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
const OUT_OF_SCOPE_REASONS: Readonly<
  Record<OutOfScopeReason, Record<Locale, Text>>
> = {
  "provider-schema": {
    en: (p) => `schema ${p.schema} belongs to the provider`,
    uk: (p) => `схема ${p.schema} належить провайдерові`,
  },
  "provider-surface": {
    en: (p) =>
      `the provider lets the application own ${p.class === "trigger" ? "triggers" : "policies"} only on its surface tables, and ${p.table} is not one of them`,
    uk: (p) =>
      `провайдер віддає застосунку ${p.class === "trigger" ? "тригери" : "політики"} лише на таблицях своєї поверхні, а ${p.table} до них не належить`,
  },
  "provider-trigger-function": {
    en: (p) =>
      `the trigger calls a function in the provider schema ${p.schema}, so it is an external trigger outside the boundary`,
    uk: (p) =>
      `тригер викликає функцію в схемі провайдера ${p.schema}, тож це зовнішній тригер поза межею`,
  },
  "global-default-privileges": {
    en: () =>
      "default privileges without IN SCHEMA belong to no managed schema",
    uk: () =>
      "типові привілеї без IN SCHEMA не належать жодній керованій схемі",
  },
  "provider-extension": {
    en: () => "the provider installs this extension itself",
    uk: () => "це розширення ставить сам провайдер",
  },
}

/** Параметр приходить як `unknown`: невідома причина — без тексту, не виняток. */
function outOfScopeReason(
  p: DiagnosticParams
): Record<Locale, Text> | undefined {
  const reason = String(p.reason)
  return Object.hasOwn(OUT_OF_SCOPE_REASONS, reason)
    ? OUT_OF_SCOPE_REASONS[reason as OutOfScopeReason]
    : undefined
}

/** Текст діагностики потрібною мовою; `message`/`hint` самої діагностики — англійські. */
export function localize(
  d: Pick<Diagnostic, "code" | "params">,
  locale: Locale
): { message: string; hint?: string } {
  const entry = MESSAGES[d.code]
  const params = d.params ?? {}
  const hint = entry.hint?.[locale]
  return {
    message: entry[locale](params),
    ...(hint === undefined
      ? {}
      : { hint: typeof hint === "string" ? hint : hint(params) }),
  }
}
