import { MEASURES } from "./measure-names"
import {
  KIND_REGISTRY,
  PROVIDER_EVENT_SOURCES,
  keyColumn,
  makeObjectName,
  quoteIdent,
  postsMovements,
  truncatedPeriodExpression,
  standardLogicalName,
  tabularParentColumn,
  recorderMomentColumn,
  isObjectOrigin,
  isObjectTable,
  type Attribute,
  type Dml,
  type LocalizedString,
  type NumberPeriodicity,
  type NumberType,
  type AttributeCase,
  type Catalog,
  type PhysicalColumn,
  type PhysicalSnapshot,
  type PhysicalTable,
  type Project,
  type RegisterKeySpec,
  type RequestRolePurpose,
  type RightsSystemCatalog,
  type ScopeKind,
  type SubscriptionEvent,
  type VirtualTableKind,
  type ObjectTable,
  PAIR_LABEL_COLLATION,
  type PgQualifiedName,
} from "simetra/model"
import {
  CATALOG_COMMAND_LABELS,
  RECORD_SET_LABELS,
  memberCheckFunctionName,
} from "./catalog-command/contracts"
import { compareStrings } from "./diagnostics"
import {
  choosesMembership,
  membershipFunctionNames,
  membershipsOf,
} from "./membership-functions"
import {
  folderLinesNames,
  folderSections,
  hierarchyNames,
  hierarchyTables,
} from "./hierarchy-units"
import { balanceCheckName, postedTables, postingNames } from "./posting-names"
import {
  baseType,
  keyCodeFunctionName,
  totalsFunctionName,
} from "./totals-names"
import { bodyFormatNames, bodyFormatTables } from "./body-format-units"
import {
  documentMomentNames,
  documentMomentTables,
} from "./document-moment-units"
import { languageStateNames, languageStateTables } from "./language-state-units"
import { carrierFunctions } from "./rights/carrier-units"
import { invitationIssueFunctionName } from "./rights/invitation-names"
import { principalProvisionFunctionName } from "./rights/principal-names"
import { effectsFunctionName } from "./rights/effects-names"
import { isUsers, writesByCommand } from "./rights/facts"
import {
  mainTableIn,
  RECORDER_POSTED,
  type ModelStageResult,
} from "./stages/model"
import { usersCatalogOf } from "./stages/standard-targets"
import { functionIdentity } from "./sql/identity"
import { kindTables } from "./sql/kind-tables"
import { isMovementQuery, type SqlUnit } from "./sql/units"
import {
  findStyleFreeColumn,
  recordColumnsOf,
  recorderPairOf,
} from "./standard-column"
import { objectKey, type ParsedObject } from "./stages/files"
import type { EffectiveNumberings } from "./numerators"
import { type ResolvedReference } from "./stages/identity"

export interface QualifiedName {
  schema: string
  name: string
}

/** Кваліфіковане ім'я для SQL: одне місце замість копій у кожному генераторі. */
export function qualified(name: QualifiedName): string {
  return `${quoteIdent(name.schema)}.${quoteIdent(name.name)}`
}

export interface PostingContract {
  documentId: string
  /** Мітка виду документа — значення, яке оболонка пише в `recorder_type`. */
  kindLabel: string
  /**
   * Ядра команд оболонки (`docs/architecture/posting.md` «Ядра проведення»):
   * `<doc>_post(p_id uuid)` тощо.
   */
  post: QualifiedName
  unpost: QualifiedName
  lock: QualifiedName
  reopen: QualifiedName
  /** Замок позначки видалення: проведеність судять під ним, а не до нього. */
  markLock: QualifiedName
  /**
   * Привілейовані функції рухів: ядро `post` кличе `postMovements`, яка
   * бере попередні замки ключів, видаляє старі рухи й пише нові; `unpost` —
   * `unpostMovements` (проведення «Привілейований шлях»).
   */
  postMovements: QualifiedName
  unpostMovements: QualifiedName
  /**
   * Обов'язкові при проведенні реквізити: шапку перевіряє ядро `post` до
   * рухів, а повз ядро стереже CHECK таблиці; рядки ТЧ — лише оболонка (CHECK
   * рядка не знає, чи проведена шапка). Порядок —
   * як реквізити у файлі; ТЧ без обов'язкових реквізитів тут немає.
   */
  requiredOnPost: {
    /** `check` — ім'я CHECK із `PhysicalTable.checks` шапки. */
    header: { attributeId: string; columns: string[]; check: string }[]
    sections: {
      sectionId: string
      table: QualifiedName
      columns: { attributeId: string; columns: string[] }[]
    }[]
  }
  /** За `registerId`. */
  movements: {
    registerId: string
    source: "query" | "constructor"
    function: QualifiedName
    /**
     * `<doc>_<reg>_balance_check` — читання для контролю залишку (проведення
     * «Події й читання для контролю»). Є лише за фактами контракту регістра:
     * віртуальна таблиця `balance` і код ключа `keyCode`, не за видом регістра.
     */
    balanceCheck?: QualifiedName
  }[]
  /**
   * Складені FK реєстратора на шапку (`rec_<мітка>, recorder_posted` →
   * `(ключ, posted)`), за таблицею рухів і регістром: ім'я призначила стадія 3,
   * його несе відмова `23503` оболонки.
   */
  recorderForeignKeys: {
    registerId: string
    table: QualifiedName
    name: string
  }[]
}

/**
 * Читання залишку для контролю: віртуальна таблиця `balance` з ключем і
 * код ключа регістра — факти контракту, не вид регістра. Одне правило для
 * `PostingContract.balanceCheck`, функції `balance_check` і запису каталогу.
 */
export function balanceReadOf(
  register: RegisterContract
): { table: VirtualTableContract; keyCode: QualifiedName } | undefined {
  const table = register.virtualTables.find((t) => t.kind === "balance")
  if (table === undefined || register.keyCode === undefined) return undefined
  return { table, keyCode: register.keyCode }
}

export interface VirtualTableContract {
  kind: VirtualTableKind
  function: QualifiedName
  /**
   * Двійник функції без згортання — там, де його має вид: ті самі параметри й
   * колонки, але рядок на рядок гілки, без групування й правила нуля
   * (`recorder_moment` — момент руху). Міра рядка — доданок, а не число ключа:
   * згортає, відбирає за мірою й відкидає нулі той, хто кличе. Поле, а не окремий
   * вид: читання й опис регістра перелічують види й двійника не мають.
   */
  rows?: QualifiedName
  /**
   * `balance` (формула B, `docs/architecture/registers.md` «Віртуальні
   * таблиці»): `totals` мінус `turnovers_month` місяців після місяця моменту
   * мінус активні рухи місяця моменту після межі. Межа (регістри «Віртуальні
   * таблиці») — строге доповнення: реєстратор заданий, коли не `NULL` обидва
   * `p_recorder_type` і `p_recorder_id`. Без реєстратора — залишок на `p_at`
   * включно (хвіст: `period > p_at`); з ним — залишок до кортежу `(period,
   * recorder_type, recorder_id) < (p_at, p_recorder_type, p_recorder_id)`
   * (хвіст: `>=`), а з `p_inclusive` — включно з самим кортежем (хвіст: `>`).
   * Без реєстратора `p_inclusive` не діє. `p_at` NULL — поточні `totals`.
   *
   * `sliceLast` — активний запис кожного ключа з найбільшим `period <= p_at`;
   * `p_at` NULL — без межі. Де ключ запису несе реєстратор
   * (`recordKeyRecorder`), записи одного моменту впорядковує кортеж `(period,
   * recorder_type, recorder_id)`, а межа — та сама, що в `balance`, з іншого
   * боку: `<` кортежу, з `p_inclusive` — `<=`. Без `p_inclusive` зріз не
   * бере й старіших записів самого документа.
   *
   * `turnoversByPeriod` — рухи `[p_from, p_to]` за `p_periodicity`
   * (`TURNOVER_PERIODICITIES`); невідома чи `NULL` періодичність — відмова
   * `read.periodicity-unknown`, а не порожня відповідь.
   *
   * Параметр `p_recorder_type` лишається `text`: Postgres не приймає COLLATE
   * в оголошенні аргумента функції. Колонка `recorder_type` має неявну
   * колляцію "C", яка перемагає параметр у дефолтній колляції; явний
   * `p_recorder_type COLLATE "C"` (`momentCollation`) потрібен для аргументу з
   * недефолтною колляцією: без нього виклик падає з помилкою «could not
   * determine which collation to use».
   */
  parameters: {
    name:
      | "p_at"
      | "p_from"
      | "p_to"
      | "p_recorder_type"
      | "p_recorder_id"
      | "p_inclusive"
      | "p_periodicity"
    type: string
  }[]
  /**
   * Колонки ключа результату — перші серед `columns`: ключ регістра (носій
   * скоупу, виміри) у порядку аргументів функції коду ключа (регістри
   * «Віртуальні таблиці»), а в `turnoversByPeriod` — ще період і пара
   * реєстратора; у регістра без скоупу й вимірів ключ регістра порожній. Там,
   * де регістр має код ключа, читач `balance` пише над результатом
   * `<keyCode>(<key>) = ANY(<коди>)`.
   */
  key: string[]
  /** Є рівно тоді, коли серед параметрів є `p_recorder_type`. */
  momentCollation?: "C"
  columns: VirtualTableColumn[]
}

/** Міра ресурсу в обчислюваній колонці віртуальної таблиці. */
export type ResourceMeasure =
  "opening" | "receipt" | "expense" | "closing" | "turnover"

export interface VirtualTableColumn {
  name: string
  type: string
  /**
   * Колляція колонки таблиці. `RETURNS TABLE` її не несе: викликач повертає її
   * через `virtualTableSource`.
   */
  collation?: PgQualifiedName
  /**
   * Заповнене в обчислюваних колонок ресурсу: `balance` — `closing`,
   * `balanceAndTurnovers` — `opening`/`receipt`/`expense`/`closing`,
   * `turnovers` — `turnover`, `turnoversByPeriod` — `receipt`/`expense` чи
   * `turnover` за видом регістра. Колонки носія скоупу й вимірів і кожна колонка
   * `sliceLast` (вона віддає записи, а не міри) джерела не мають:
   * вони збігаються з власними колонками регістра, а `origin.elementId`
   * відображає їх однозначно. П3
   * читає відповідність звідси, а не за суфіксом імені.
   *
   * `ownName` — ім'я колонки несе міру (`<ресурс>_<міра>`): таблиця віддає
   * кілька мір ресурсу, тож імені ресурсу їм замало. Без нього колонка
   * зветься самим ресурсом.
   */
  source?: { resourceId: string; measure: ResourceMeasure; ownName?: true }
  /**
   * Роль колонки, яку таблиця рахує з моменту й реєстратора руху
   * (`turnoversByPeriod`); роль решти каже `source` або її відсутність —
   * колонка регістра.
   */
  part?: PeriodPart
}

/**
 * Колонки періоду: дата початку періоду й пара реєстратора — у ключі,
 * найраніший момент рухів реєстратора — ні ключ, ні міра.
 */
export type PeriodPart =
  "period" | "recorderType" | "recorderId" | "recorderMoment"

export interface RegisterContract {
  registerId: string
  movements: QualifiedName
  /** Факт виду (`RegisterKeySpec.source`): чим є `movements` для читання. */
  source: RegisterKeySpec["source"]
  /**
   * Колонки ключа запису в порядку обмеження бази (носій скоупу, виміри,
   * період і, за `recordKeyRecorder`, пара реєстратора); одинак дає порожній ключ чи лише носій. Є там, де вид тримає
   * цей ключ унікальним (`recordKeyUnique`): у регістра накопичення рухи за
   * вимірами й періодом повторюються, тож такий «ключ» нікого не ідентифікував
   * би.
   */
  recordKey?: string[]
  /**
   * Окремої відповідності ресурсів тут немає: на ресурс одна колонка, її
   * `origin.elementId` однозначний, тож П3 не шукає тут `resources`.
   */
  totals?: QualifiedName
  /** Функція коду ключа: є рівно тоді, коли регістр має `totals`. */
  keyCode?: QualifiedName
  turnoversMonth?: {
    table: QualifiedName
    /** `truncatedPeriodExpression("period", "month", <timezone проєкту>)`. */
    monthExpression: string
    /** Пояс проєкту, з якого побудовано `monthExpression`. */
    timezone: string
    /** Пара `<r>_receipt`/`<r>_expense` на ресурс замість `<r>`. */
    split: boolean
    /**
     * Ресурси в порядку файлу з фізичними колонками таблиці обертів: пара
     * `receipt`/`expense` за `split: true`, одна `column` інакше. Беруться зі
     * знімка за `origin.elementId`, а не добудовуються з імені (спека §8.3).
     */
    resources: (
      | { resourceId: string; receipt: string; expense: string }
      | { resourceId: string; column: string }
    )[]
  }
  virtualTables: VirtualTableContract[]
  /** Перераховує й звіряє обидві похідні таблиці. */
  totalsMaintenance?: { recalculate: QualifiedName; verify: QualifiedName }
}

/**
 * Предвизначені елементи довідника (спека П2 §5, М18): рядок має власний `id`
 * у кожній базі й скоупі, тож засів П3 і пошук ідуть за міткою, а не за `id`
 * елемента в метаданих.
 */
export interface PredefinedContract {
  objectId: string
  /** Колонка мітки; разом зі `scopeColumn` — ключ часткового унікального індексу. */
  column: string
  /** Носій скоупу — перша колонка ключа засіву; у глобального довідника немає. */
  scopeColumn?: string
  /** `<catalog>_predefined([p_scope uuid,] p_label text) RETURNS uuid`. */
  lookupFunction: QualifiedName
  /** У порядку файлу; `label` — фізична мітка, значення колонки `column`. */
  items: { id: string; name: string; label: string }[]
}

/**
 * Передвизначений рядок до засіву (Р-B2-7): крок даних apply вставляє його після
 * DDL `INSERT … ON CONFLICT (<мітка>) WHERE <предикат> DO NOTHING`. Apply читає
 * лише цей факт, а не `project.meta.json`; факт входить у хеш моделі, тож зміна
 * поля проєкту, з якого взято рядок, не дає плану `unchanged` в обхід звірки.
 * Імена колонок — фізичні.
 */
export interface PredefinedSeedContract {
  objectId: string
  table: QualifiedName
  /**
   * Колонка мітки, мітка рядка й предикат часткового унікального індексу мітки —
   * арбітр `ON CONFLICT`.
   */
  label: { column: string; value: string; where: string }
  /** Ключ рядка: значення дає `gen_random_uuid()` засіву (DEFAULT ключа немає). */
  keyColumn: string
  /** Значення колонок рядка, у порядку колонок таблиці. */
  values: { column: string; value: string | boolean }[]
  /**
   * Звірка цілі перед засівом (Р-B2-8). `unique` — колонки, значення яких з
   * `values` не може мати рядок без мітки; рядок з міткою мусить мати значення
   * з `values` у колонках `unique` і `fixed`.
   */
  unique: string[]
  fixed: string[]
  /** Значення, яким діагностика звірки називає рядок (код основної мови). */
  subject: string
}

/**
 * Нумерація першим записом (`docs/architecture/numbering.md` «План
 * застосування»): номер призначає база тригером при першому записі. Генератор
 * тригерів і кроків плану читає лише цей контракт і фізичний знімок.
 */
export interface NumberingContract {
  objectId: string
  /** Ключ лічильника й реєстру: id нумератора, для неявного — id об'єкта. */
  numeratorId: string
  /** Фізичне ім'я колонки номера чи коду. */
  column: string
  type: NumberType
  length: number
  autonumber: boolean
  periodicity: NumberPeriodicity
  /** Номер унікальний у межах нумератора (реєстр, а не обмеження таблиці). */
  unique: boolean
  /**
   * Ім'я відмови унікальності в `constraints` каталогу рантайму й у
   * `CONSTRAINT` помилки тригера: фізичного обмеження за ним немає.
   */
  uniqueName: string
  /** Таблиця має власну скоуп-колонку. */
  scoped: boolean
  assignedAt: "firstWrite"
}

/**
 * Підписка на подію (спека промоції §9.3): з неї генератор `subscription`
 * будує тригери `FOR EACH ROW` на кожне джерело з викликом обробника.
 */
export interface EventSubscriptionContract {
  subscriptionId: string
  /** `physicalName` підписки — база імені тригера, призначена раз. */
  name: string
  /**
   * `whenChanged` — фізичні колонки цього джерела (поліморфна пара — обидві):
   * те саме логічне ім'я в різних джерелах може мати різні фізичні імена.
   * Порожньо — будь-який запис.
   */
  sources: {
    schema: string
    table: string
    whenChanged: string[]
    /**
     * Обробник читає прийняту таблицю, а джерело — таблиця виду: зміну
     * агентом відмовляє запобіжник (`docs/architecture/application-sql.md`
     * «Голови»). Є лише коли істина.
     */
    agentGuard?: true
  }[]
  event: SubscriptionEvent
  handler: QualifiedName
  /**
   * Опис підписки живе в метаданих, як описи таблиць виду: `COMMENT ON
   * TRIGGER` платформа не генерує.
   */
  title?: LocalizedString
  description?: LocalizedString
}

/**
 * Персональні колонки таблиці (спека промоції §9.10): команда знеособлення
 * (П4) ставить їх у `NULL`. Поліморфна пара дає обидві фізичні колонки.
 */
export interface PersonalDataContract {
  objectId: string
  table: QualifiedName
  columns: string[]
}

/**
 * Системний довідник «Користувачі» (спека користувачів §4): з цього контракту
 * платформний шар будує провізію й поточного користувача. Найменування —
 * відображуване ім'я, провізія обрізає його до `descriptionLength`.
 */
export interface UsersContract {
  objectId: string
  table: QualifiedName
  keyColumn: string
  descriptionColumn: string
  descriptionLength: number
  invalidColumn: string
  /** Вид користувача (`userKind`): службові види судять правила прав. */
  kindColumn: string
}

/**
 * Довідник членства виду скоупу (спека користувачів §8): П3 будує з нього
 * політики, а функції вже згенеровано одиницями моделі.
 */
export interface MembershipContract {
  objectId: string
  scopeKindId: string
  table: QualifiedName
  /** Ключ рядка членства — id учасника. */
  keyColumn: string
  scopeColumn: string
  userColumn: string
  myMemberFunction: QualifiedName
  /** Лише коли вид скоупу обирає `setFunction: "membership"`. */
  setFunction?: QualifiedName
}

/**
 * Доступ до таблиці виду з RLS (платформна спека §6.7, §6.8): з нього П3
 * генерує гранти й політики читання. Призначення ролей — лише ролі запиту;
 * ім'я ролі дає `PROVIDER_API_ROLES` провайдера.
 */
export interface AccessContract {
  objectId: string
  table: QualifiedName
  /**
   * Скоупленої таблиці: колонка-носій і функція множини виду скоупу.
   * `verbatim` — множину дослівної функції виду межа читає через
   * `simetra.rights_scope_set` (`docs/architecture/rights.md`
   * «Політики читання») завжди: зі знімком актора — диспетчер, без нього —
   * закрита обгортка із закріпленням скоупу.
   */
  scope?: {
    scopeKindId: string
    carrier: string
    setFunction: QualifiedName
    verbatim: boolean
    /**
     * Дослівна функція множини виду в проєкті з «Користувачами» й функціями
     * прав (спека М9 §5.2): службовому актору межа бере з множини лише скоупи
     * його факту рівня (`simetra.rights_service_scope` — той самий предикат,
     * що правило членства й фільтр джерел). Функція членства читає лише
     * довідник членства, куди службовий користувач потрапляє лише рядком
     * факту, тож їй умова не потрібна.
     */
    service?: true
  }
  /** Ролі запиту, яким відкрито всі рядки: `anon` → обидві, `authenticated` → `user`. */
  publicRead: RequestRolePurpose[]
  /**
   * Умовна форма `publicRead` (спека публічної частини §5.1): фізичні колонки
   * умови публікації цієї таблиці — на шапці її `published` і `deletion_mark`,
   * на ТЧ — їхні копії. Немає — `publicRead` відкриває всі рядки.
   */
  published?: { column: string; mark: string }
  /**
   * Основна таблиця кореня виду скоупу: без межі тенанта на `INSERT`
   * (`docs/architecture/rights.md` «Політики запису й ядро команди»).
   */
  root: boolean
  /**
   * Таблиця «Користувачів» — основна чи ТЧ: межа видимості «Користувачів»
   * (`docs/architecture/rights.md` «Політики читання») лягає на обидві.
   */
  users: boolean
  /** Контракт прав об'єкта таблиці — основної, ТЧ чи похідної. */
  rights?: { objectId: string }
  /**
   * Усі обсяги контракту прав — лише `own`: рядок бачить тільки його власник,
   * тож канал сигналу об'єкта не відтворив би межі читання.
   */
  ownOnly?: true
  /** Рядки закриті для запиту з `act` (факт ролі): політика й ядра. */
  closedToAct?: true
  /**
   * Запис ролі команд (`docs/architecture/rights.md` «Політики запису й ядро
   * команди») — лише таблиць об'єкта з ядром команд: фізичні колонки вставки й
   * зміни в порядку таблиці і чи можна видаляти рядки. Немає — роль команд лише
   * читає таблицю.
   */
  command?: { insert: string[]; update: string[]; delete: boolean }
  /**
   * Читання опублікованих рядків (Р-B2-5) — лише основної таблиці довідника
   * з фактом ролі: фізичні колонка стану й колонки, які бачить гість.
   * Політика `<t>_published_read` незалежна від функцій прав і від
   * `publicRead`, а політики прав читання лишаються.
   */
  publishedRead?: {
    stateColumn: string
    publishedState: string
    guestColumns: string[]
  }
}

/**
 * Обсяг, яким грант може обмежити дію (`docs/architecture/rights.md`
 * «Обсяг: власність, контейнер, вимір»).
 */
export type RightsExtent =
  { form: "any" } | { form: "own" } | { form: "dimension"; dimensionId: string }

/** Дія об'єкта в контракті прав: стандартна чи кастомна. */
export interface RightsAction {
  /**
   * Слово словника або UUID кастомної дії (`docs/architecture/rights.md`
   * «Словник дій і граф вимог»).
   */
  action: string
  name: string
  /** Замикання вимог без самої дії, відсортоване. */
  requires: string[]
  /**
   * Дії, чия заборона знімає й цю (факт реєстру, ADR-0205). Читають розгортання
   * ролі й `rights_denials`.
   */
  deniedWith?: string[]
  /**
   * `header` — фізичні колонки основної таблиці, які дія може змінити:
   * `"all"` метаданих контракт уже розгорнув (`docs/architecture/rights.md`
   * «Словник дій і граф вимог»).
   */
  effects: { dml: Dml[]; header: string[]; tabularSections: boolean }
  /**
   * Природні DML дії (`docs/architecture/rights.md`
   * «Словник дій і граф вимог»): `effects.dml` природної дії виду, інакше `[]`
   * (кастомна — завжди `[]`). Їх покриває політика «решти рядків».
   */
  natural: Dml[]
  /** Дія-перехід: фізична колонка й напрям (факт реєстру). */
  transition?: { column: string; from?: boolean; to?: boolean }
  /** Пов'язана колонка: фізична колонка й її значення після дії (факт реєстру). */
  coupled?: { column: string; value: boolean }
  /**
   * Платформна дія (факт реєстру): її не дає жоден грант, набір, дельта чи
   * `fullAccess` — рівень ролі її не дозволяє (`allowedActions`).
   */
  platform?: true
  extents: RightsExtent[]
}

/**
 * Носій прав у таблиці: власна колонка або крок шляху
 * (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»).
 */
export interface CarrierContract {
  /** Власна колонка основної таблиці; у шляху — колонка першого кроку. */
  column: string
  /**
   * Колонка основної таблиці з кінцевим значенням носія: у прямого
   * носія — `column`, у шляху — його копія (`origin.copyOf`).
   */
  value: string
  /**
   * Шлях: колонка в основній таблиці цілі першого кроку; ланцюжок прив'язки —
   * колонка зі значенням прив'язки цілі (її реквізит чи її копія).
   */
  via?: { objectId: string; table: QualifiedName; column: string }
}

/**
 * Носій власності (`docs/architecture/rights.md`
 * «Обсяг: власність, контейнер, вимір»): кому належить рядок — моєму учаснику
 * виду скоупу об'єкта чи мені як користувачу. Ціль — факт контракту, як
 * `subjectTarget` виміру: будівник умов обирає форму `own`, не виводячи її з
 * FK.
 */
export interface OwnershipContract extends CarrierContract {
  owner: { users: true } | { membership: string }
}

/** Дія з записом (непорожній `effects.dml`): лише вона є командою. */
export function isWriteAction(action: RightsAction): boolean {
  return action.effects.dml.length > 0
}

/**
 * Чи пише об'єкт командою: хоч одна дія з записом. Одна умова для політик
 * запису, тригера ефектів і розбору контексту; її форма над реєстром для
 * стадії 4 — `writesByCommand` (`rights/facts.ts`).
 */
export function writesByCommandContract(rights: RightsContract): boolean {
  return rights.actions.some(isWriteAction)
}

/**
 * Контракт прав об'єкта (`docs/architecture/rights.md`
 * «Словник дій і граф вимог»): дії з вимогами, ефектами й обсягами. Його мають
 * усі об'єкти видів з непорожнім `rightsExtents`; з нього будують політики, а
 * матриця — рядки дій.
 */
export interface RightsContract {
  objectId: string
  kindLabel: string
  /**
   * Немає — вид без сховища (звіт): право судить сервер за міткою виду, а
   * політик, тригерів і сигналів об'єкт не породжує. Кому таблиця потрібна,
   * бере контракти з `tableRights`.
   */
  table?: QualifiedName
  /** Немає — об'єкт без скоупу. */
  scopeKindId?: string
  /**
   * Об'єкт — корінь виду скоупу (`scopeKinds[].root.objectId`). `create` кореня
   * дає лише явний грант ролі `global` чи `everyUser` і не вимагає `read`
   * (`docs/architecture/rights.md` «Рівні призначення»).
   */
  root?: true
  /**
   * Корінь: колонка автора (`createdBy`), коли вона — власний носій
   * власності. Лише її судить `create@own` кореня
   * (`docs/architecture/rights.md` «Рівні призначення»).
   */
  rootAuthor?: string
  /** Стандартні дії в порядку реєстру, далі кастомні за `id`. */
  actions: RightsAction[]
  /**
   * Колонки переходів об'єкта (фізичні) зі значенням за замовчуванням, за
   * іменем колонки. Їх змінює лише дія-перехід (`docs/architecture/rights.md`
   * «Словник дій і граф вимог»).
   */
  transitions: { column: string; default: string }[]
  /**
   * Носії власності (`docs/architecture/rights.md`
   * «Обсяг: власність, контейнер, вимір») у порядку файлу; непорожній перелік
   * додає обсяг `own` кожній дії.
   */
  ownership: OwnershipContract[]
  /** Об'єкт — контейнер прав: гранти на нього покривають прив'язані об'єкти. */
  container?: true
  /**
   * Прив'язка до контейнера (`docs/architecture/rights.md`
   * «Обсяг: власність, контейнер, вимір»): носій і ціль.
   */
  binding?: { containerId: string; carrier: CarrierContract }
  /**
   * Мапінги на виміри доступу (`docs/architecture/rights.md`
   * «Обсяг: власність, контейнер, вимір») у порядку файлу; кожен додає обсяг
   * `dimension` кожній дії.
   */
  access: { dimensionId: string; carrier: CarrierContract }[]
  /**
   * Системний довідник прав (`docs/architecture/rights-administration.md`
   * «Системні об'єкти прав»): лише `read` і `administerRights`, поза `grantAll`
   * і `withAction`, належить лише своєму рівню.
   */
  system?: RightsSystemCatalog
}

/** Контракт прав об'єкта з таблицею. */
export type TableRightsContract = RightsContract & { table: QualifiedName }

/**
 * Контракти об'єктів з таблицею — єдине місце звуження: політики, тригери,
 * ядра команд і сигнали беруть перелік звідси, а не перевіряють таблицю самі.
 */
export function tableRights(
  rights: readonly RightsContract[]
): TableRightsContract[] {
  return rights.filter((c): c is TableRightsContract => c.table !== undefined)
}

/**
 * Вимір доступу проєкту (`docs/architecture/rights.md`
 * «Обсяг: власність, контейнер, вимір»): довідник значень і джерело значень
 * поточного користувача. Зв'язок названо фізичними колонками, бо з нього
 * будують функцію значень; функція — уже кваліфікована.
 */
export interface AccessDimensionContract {
  dimensionId: string
  name: string
  targetId: string
  values:
    | {
        relation: {
          objectId: string
          table: QualifiedName
          /** Колонка посилання на «Користувачі» чи на довідник членства. */
          subject: string
          /**
           * Ціль суб'єкта: «Користувачі» чи довідник членства виду
           * скоупу — генератор функції значень знає, чий id порівнювати, не
           * виводячи його з FK.
           */
          subjectTarget: { users: true } | { membership: string }
          /** Колонка посилання на довідник значень. */
          value: string
        }
      }
    | { function: QualifiedName }
}

/**
 * Рівень призначення з id замість імен (`docs/architecture/rights.md`
 * «Рівні призначення»).
 */
export type CompiledAssignedOn =
  | { level: "global" }
  | { level: "scope"; scopeKindId: string }
  | { level: "container"; containerId: string }

/**
 * Кон'юнкт умови рядків прийнятого джерела (`docs/architecture/rights.md`
 * «Джерела членства й призначень») з фізичною колонкою: літерал рівності несе
 * тип колонки, бо від нього залежить форма літерала SQL (`'…'`, `'…'::uuid`,
 * `TRUE`, число).
 */
export type SourceConditionContract =
  | { column: string; isNull: boolean }
  | {
      column: string
      equals: string | boolean | number
      type: "text" | "uuid" | "boolean" | "integer"
    }

/**
 * Прийняте джерело членства (`docs/architecture/rights.md`
 * «Джерела членства й призначень»): таблиця й фізичні колонки, з яких будують
 * функції членства виду скоупу.
 */
export interface MembershipSourceContract {
  sourceId: string
  name: string
  scopeKindId: string
  table: QualifiedName
  /** Колонка значення скоупу. */
  scope: string
  /**
   * Колонка учасника — одноколонковий uuid-ключ таблиці
   * (`docs/architecture/rights.md` «Джерела членства й призначень»): його
   * значення несуть носій власності, суб'єкт призначення й `member` джерела
   * призначень.
   */
  member: string
  /** Колонка id користувача (С8). */
  user: string
  /** Колонка активності; немає — активний кожен рядок. */
  active?: string
  /**
   * Умова рядків джерела (`docs/architecture/rights.md`
   * «Джерела членства й призначень»); порожня — кожен рядок.
   */
  where: SourceConditionContract[]
}

/**
 * Прийняте джерело призначень (`docs/architecture/rights.md`
 * «Джерела членства й призначень»): один рівень, фізичні колонки.
 */
export interface AssignmentSourceContract {
  sourceId: string
  name: string
  assignedOn: CompiledAssignedOn
  table: QualifiedName
  member: string
  /**
   * Колонка таблиці-джерела з роллю: ключ ролі або, коли є `roleTable`,
   * посилання на рядок таблиці ролей (`docs/architecture/rights.md`
   * «Джерела членства й призначень»).
   */
  role: string
  /**
   * Таблиця ролей джерела (`docs/architecture/rights.md`
   * «Джерела членства й призначень»): ключ ролі — у колонці `key` рядка, на
   * який посилається `role`; `where` відсікає рядки, що не є ролями джерела.
   */
  roleTable?: {
    table: QualifiedName
    /** Одноколонковий uuid-ключ таблиці ролей. */
    id: string
    key: string
    where: SourceConditionContract[]
  }
  /**
   * Колонка скоупу рядка (`docs/architecture/rights.md`
   * «Джерела членства й призначень»): є лише на рівні скоупу й мусить
   * дорівнювати скоупу учасника; немає — скоуп з учасника.
   */
  scope?: string
  /** Колонка контейнера; є саме на контейнерному рівні. */
  container?: string
  active?: string
  /**
   * Умова рядків джерела (`docs/architecture/rights.md`
   * «Джерела членства й призначень»); порожня — кожен рядок.
   */
  where: SourceConditionContract[]
}

/**
 * Рівень ролі: рівні джерела плюс «кожен дійсний користувач»
 * (`docs/architecture/rights.md` «Рівні призначення»).
 */
export type CompiledRoleLevel = CompiledAssignedOn | { level: "everyUser" }

/**
 * Роль (`docs/architecture/rights.md` «Набори, ролі, дельта»): рівень, повні
 * права й замкнені включення.
 */
export interface RoleContract {
  roleId: string
  name: string
  assignedOn: CompiledRoleLevel
  fullAccess: boolean
  order?: number
  assignable: boolean
  maxHolders?: number
  rootCreator: boolean
  /** Ключі ролі в прийнятих джерелах призначень, у порядку файлу. */
  sourceKeys: { sourceId: string; key: string }[]
  /** Транзитивне замикання включених наборів, за id. */
  sets: string[]
}

/** Обсяг рядка проєкції: вимір названо id, бо ім'я виміру може змінитися. */
export type ProjectionExtent = "any" | "own" | { dimensionId: string }

/**
 * Рядок проєкції прав (`docs/architecture/rights.md` «Набори, ролі, дельта»):
 * роль дає дію на об'єкт в обсязі. З проєкції генерують таблицю прав ролей, а
 * аналіз прав (`docs/architecture/rights-administration.md` «Аналіз прав»)
 * читає `sources` — звідки рядок узявся.
 */
export interface RightsProjectionRow {
  roleId: string
  objectId: string
  /**
   * Слово словника або UUID кастомної дії (`docs/architecture/rights.md`
   * «Словник дій і граф вимог»).
   */
  action: string
  extent: ProjectionExtent
  /** Роль і набори, через які рядок з'явився, за id. */
  sources: { kind: "Role" | "RightsSet"; id: string }[]
}

/**
 * Рівень зберігання прав (`docs/architecture/rights-administration.md`
 * «Системні об'єкти прав»): глобальний чи вид скоупу. Контейнерні призначення
 * лежать на рівні виду скоупу контейнера.
 */
export type RightsLevelKey =
  { level: "global" } | { level: "scope"; scopeKindId: string }

/**
 * Системні довідники прав одного рівня
 * (`docs/architecture/rights-administration.md` «Системні об'єкти прав»):
 * «Ролі» з ТЧ дельти й «Призначення ролей». Фізичні колонки — сталі ролей
 * довідника, тож генератор бере їх із фізичного знімка за `origin.standard`.
 */
export interface RightsCatalogContract {
  level: RightsLevelKey
  roles: { objectId: string; table: QualifiedName; delta: QualifiedName }
  assignments: { objectId: string; table: QualifiedName }
}

export interface Contracts {
  /** За `documentId`. */
  posting: PostingContract[]
  /** За `registerId`. */
  registers: RegisterContract[]
  /** За `objectId`. */
  predefined: PredefinedContract[]
  /** За `objectId`. */
  numbering: NumberingContract[]
  /** За `objectId`: передвизначені рядки, які засіває apply (Р-B2-7). */
  predefinedSeeds: PredefinedSeedContract[]
  /** За `table.schema`, далі `table.name`: кожна таблиця виду з RLS. */
  access: AccessContract[]
  /** За `subscriptionId`. */
  eventSubscriptions: EventSubscriptionContract[]
  /** За `objectId`, далі за таблицею: основна й кожна ТЧ — окремі записи. */
  personalData: PersonalDataContract[]
  /** Немає — у проєкті немає «Користувачів», а з ними й платформного шару. */
  users?: UsersContract
  /** За `objectId`. */
  membership: MembershipContract[]
  /** За `objectId`: кожен об'єкт виду з непорожнім `rightsExtents`. */
  rights: RightsContract[]
  /** За `dimensionId`. */
  accessDimensions: AccessDimensionContract[]
  /** За `sourceId`. */
  membershipSources: MembershipSourceContract[]
  /** За `sourceId`. */
  assignmentSources: AssignmentSourceContract[]
  /** За `roleId`. */
  roles: RoleContract[]
  /** За `roleId`, `objectId`, `action`, далі обсяг: `any` < `own` < вимір за id. */
  rightsProjection: RightsProjectionRow[]
  /** За рівнем: глобальний, далі за `scopeKindId`. */
  rightsCatalogs: RightsCatalogContract[]
}

/** Функція контракту, якої ще немає в БД, з місцем у метаданих для діагностики. */
export interface DerivedFunction extends QualifiedName {
  file: string
  pointer: string
  /** Для тексту діагностики: що це за функція. */
  description: string
  /**
   * Обгортка запиту рухів — сама SQL-одиниця з відомою сигнатурою, тож збіг
   * із дослівною одиницею звіряє перевірка просторів імен Postgres
   * (`sql.unit-duplicate`, `sql.namespace-conflict`), а не перевірка імен
   * функцій контрактів.
   */
  movementQuery?: true
  /**
   * Функція лише читає (`docs/architecture/application-sql.md`
   * «Виклики функцій платформи»): пошук предвизначеного чи віртуальна таблиця
   * регістра. SQL застосунку кличе зі згенерованих лише такі й функції
   * членства: оболонка проведення й перерахунок підсумків пишуть таблиці виду,
   * щойно їх згенерують П3/П4.
   */
  reads?: true
  /**
   * Двійник віртуальної таблиці без згортання: SQL застосунку його не кличе, а
   * відмова радить цю функцію — саму віртуальну таблицю.
   */
  grouped?: QualifiedName
  /**
   * Функція членства: вона лише читає, але довіра — тільки дійсному
   * членству (`validMembershipFunctions` конвеєра), тож окремий факт.
   */
  membership?: true
}

const TIMESTAMP = "timestamp with time zone"

/**
 * Мітки імен віртуальних таблиць і їхні параметри (спека §7). `rowsLabel` —
 * двійник без згортання: його читає звіт, який згортає рухи сам, за своїми
 * групами. `balanceAndTurnovers` його не має, бо звіт складає її з двох інших,
 * а `sliceLast` нічого не згортає.
 */
const VIRTUAL_TABLES: Record<
  VirtualTableKind,
  {
    label: string
    rowsLabel?: string
    parameters: VirtualTableContract["parameters"]
  }
> = {
  balance: {
    label: "balance",
    rowsLabel: "balance_rows",
    // Реєстратор межує залишок кортежем `(period, recorder_type,
    // recorder_id)`: без `p_inclusive` — до документа без його рухів (так
    // читає проведення), з ним — разом із ними (регістри «Віртуальні таблиці»).
    parameters: [
      { name: "p_at", type: TIMESTAMP },
      { name: "p_recorder_type", type: "text" },
      { name: "p_recorder_id", type: "uuid" },
      { name: "p_inclusive", type: "boolean" },
    ],
  },
  balanceAndTurnovers: {
    label: "balance_and_turnovers",
    parameters: [
      { name: "p_from", type: TIMESTAMP },
      { name: "p_to", type: TIMESTAMP },
    ],
  },
  turnovers: {
    label: "turnovers",
    rowsLabel: "turnovers_rows",
    parameters: [
      { name: "p_from", type: TIMESTAMP },
      { name: "p_to", type: TIMESTAMP },
    ],
  },
  turnoversByPeriod: {
    label: "turnovers_by_period",
    rowsLabel: "turnovers_by_period_rows",
    parameters: [
      { name: "p_from", type: TIMESTAMP },
      { name: "p_to", type: TIMESTAMP },
      { name: "p_periodicity", type: "text" },
    ],
  },
  sliceLast: {
    label: "slice_last",
    parameters: [{ name: "p_at", type: TIMESTAMP }],
  },
}

/**
 * Тип міри віртуальної таблиці (регістри «Віртуальні таблиці») — розширений тип
 * ресурсу, однаковий для всіх мір: сума оборотів за багато місяців, залишок
 * на минулий момент (його ніколи не було в `totals`) і проміжні суми формули
 * B виходять за тип ресурсу. Ресурс регістра накопичення — `Integer` чи
 * `Numeric` (T0).
 */
function measureType(resourceType: string): string {
  if (resourceType === "integer") return "bigint"
  if (baseType(resourceType) === "numeric") return "numeric"
  throw new Error(`internal: no measure type for ${resourceType}`)
}

/** Основна таблиця об'єкта (не ТЧ і не підсумки). */
export function mainTableOf(
  physical: PhysicalSnapshot,
  objectId: string
): ObjectTable | undefined {
  return mainTableIn(physical.tables, objectId)
}

/**
 * Ключ кореневої родини (`docs/architecture/rights.md`
 * «Політики запису й ядро команди»): колонка стандартного реквізиту `ref`, лише
 * коли саме вона — одноколонковий первинний ключ основної таблиці; у ТЧ такої
 * таблиці — колонка власника. Інакше (`singleton` чи колонка скоупу константи,
 * регістр без ключа) родини немає: порівняння з `uuid` кореня там не мало б
 * сенсу, а на `boolean` — не розгорнулося б. Одне джерело для політик запису й
 * тригера ефектів.
 */
export function rootFamilyKey(
  table: ObjectTable,
  main: ObjectTable
): string | undefined {
  const key = main.primaryKey?.columns
  const ref = findStyleFreeColumn(main, keyColumn(false))
  if (key?.length !== 1 || ref === undefined || key[0] !== ref.name) {
    return undefined
  }
  if (table.origin.tabularSectionId === undefined) return ref.name
  const parent = findStyleFreeColumn(table, tabularParentColumn())
  if (parent === undefined) {
    throw new Error(
      `internal: tabular section ${table.schema}.${table.name} has no parent column`
    )
  }
  return parent.name
}

/** Таблиця з тригером ефектів, її основна таблиця й ключ кореневої родини. */
export interface EffectsTable {
  table: ObjectTable
  main: ObjectTable
  key: string
}

/**
 * Таблиці, на які лягає тригер ефектів незалежно від прав: основні таблиці з
 * кореневою родиною (`docs/architecture/rights.md`
 * «Політики запису й ядро команди») і їхні ТЧ. Спільні для генератора й
 * резервування імен функцій стадії 4 (`derivedFunctions`).
 */
export function effectsTables(physical: PhysicalSnapshot): EffectsTable[] {
  return physical.tables
    .flatMap((table): EffectsTable[] => {
      if (!isObjectTable(table) || table.origin.part !== undefined) return []
      const main = mainTableOf(physical, table.origin.objectId)
      if (main === undefined) return []
      const key = rootFamilyKey(table, main)
      return key === undefined ? [] : [{ table, main, key }]
    })
    .sort(
      (a, b) =>
        compareStrings(a.table.schema, b.table.schema) ||
        compareStrings(a.table.name, b.table.name)
    )
}

function derivedTableOf(
  physical: PhysicalSnapshot,
  objectId: string,
  part: "totals" | "turnoversMonth"
): PhysicalTable | undefined {
  return physical.tables.find(
    (t) =>
      isObjectOrigin(t.origin) &&
      t.origin.objectId === objectId &&
      t.origin.part === part
  )
}

/** Регістр веде похідні таблиці — і функції їх перерахунку та звірки. */
function maintainsDerivedTables(keys: RegisterKeySpec): boolean {
  return keys.totals || keys.turnoversMonth !== undefined
}

/** Ім'я похідної функції — алгоритм імен Postgres від таблиці власника. */
export function derived(table: PhysicalTable, label: string): QualifiedName {
  return {
    schema: table.schema,
    name: makeObjectName(table.name, undefined, label),
  }
}

const POSTING_LABELS = {
  post: "post",
  unpost: "unpost",
  lock: "lock",
  reopen: "reopen",
  markLock: "mark_lock",
  postMovements: "post_movements",
  unpostMovements: "unpost_movements",
} as const
const TOTALS_LABELS = {
  recalculate: "totals_recalculate",
  verify: "totals_verify",
} as const
const PREDEFINED_LABEL = "predefined"

/**
 * Функції оболонки проведення документа. Одне джерело імен для контракту й
 * перевірки колізій стадії 4: розбіжність пропустила б колізію до `CREATE` П3.
 */
export function postingFunctions(table: PhysicalTable): {
  [K in keyof typeof POSTING_LABELS]: QualifiedName
} {
  return {
    post: derived(table, POSTING_LABELS.post),
    unpost: derived(table, POSTING_LABELS.unpost),
    lock: derived(table, POSTING_LABELS.lock),
    reopen: derived(table, POSTING_LABELS.reopen),
    markLock: derived(table, POSTING_LABELS.markLock),
    postMovements: derived(table, POSTING_LABELS.postMovements),
    unpostMovements: derived(table, POSTING_LABELS.unpostMovements),
  }
}

/**
 * Функції перерахунку й звірки агрегатів регістра — підсумків (`totals`) і
 * місячних оборотів `turnovers_month`, які ведуться й для регістрів обороту
 * без підсумків; одне джерело, як вище.
 */
function totalsFunctions(table: PhysicalTable): {
  recalculate: QualifiedName
  verify: QualifiedName
} {
  return {
    recalculate: derived(table, TOTALS_LABELS.recalculate),
    verify: derived(table, TOTALS_LABELS.verify),
  }
}

/** Функція пошуку предвизначеного за міткою; одне джерело, як вище. */
function predefinedLookup(table: PhysicalTable): QualifiedName {
  return derived(table, PREDEFINED_LABEL)
}

/**
 * Предвизначені елементи об'єкта за полями реєстру (`namedElementFields`), а
 * не за назвою виду. Приведення безпечне щодо масиву: дані пройшли схему
 * виду, тож поле є (з типовим `[]`). `id` і `physicalName` гарантовані лише
 * після стадії 2 — їх читають контракти; `derivedFunctionLabels`, яку кличе й
 * `fix` над ще не доповненими файлами, бере лише кількість елементів.
 */
function predefinedItemsOf(
  object: Pick<ParsedObject, "kind" | "data">
): { id: string; name: string; physicalName: string }[] {
  return (KIND_REGISTRY[object.kind].namedElementFields ?? []).flatMap(
    (field) =>
      (object.data as Record<string, unknown>)[field] as {
        id: string
        name: string
        physicalName: string
      }[]
  )
}

/** Функції віртуальної таблиці регістра; одне джерело, як вище. */
function virtualTableFunctions(
  table: PhysicalTable,
  kind: VirtualTableKind
): Pick<VirtualTableContract, "function" | "rows"> {
  const { label, rowsLabel } = VIRTUAL_TABLES[kind]
  return {
    function: derived(table, label),
    ...(rowsLabel === undefined ? {} : { rows: derived(table, rowsLabel) }),
  }
}

function isRegister(object: ParsedObject): boolean {
  return KIND_REGISTRY[object.kind].registerKeys !== undefined
}

/**
 * Мітки похідних функцій об'єкта (ім'я — `makeObjectName` від його таблиці й
 * мітки) за фактами реєстру видів. Одне джерело для перевірки колізій
 * стадії 4 і для `fix`, який не призначає новій таблиці ім'я, вже зайняте
 * функцією: розійдись вони, `fix` дав би ім'я, яке стадія 4 відхилить.
 * `object.data` — вихід схеми виду (масиви з типовими значеннями).
 */
export function derivedFunctionLabels(
  object: Pick<ParsedObject, "kind" | "data">
): { label: string; description: string; groupedLabel?: string }[] {
  const labels: ReturnType<typeof derivedFunctionLabels> = []
  if (predefinedItemsOf(object).length > 0) {
    labels.push({ label: PREDEFINED_LABEL, description: "predefined lookup" })
  }
  if (postsMovements(object.kind, object.data)) {
    labels.push(
      { label: POSTING_LABELS.post, description: "post" },
      { label: POSTING_LABELS.unpost, description: "unpost" },
      { label: POSTING_LABELS.lock, description: "lock" },
      { label: POSTING_LABELS.reopen, description: "reopen" },
      { label: POSTING_LABELS.markLock, description: "mark lock" },
      {
        label: POSTING_LABELS.postMovements,
        description: "post movements",
      },
      {
        label: POSTING_LABELS.unpostMovements,
        description: "unpost movements",
      }
    )
  }
  // Функції ядра команд (`docs/architecture/write-core.md` «Функції ядра») — з
  // надлишком, як функції ефектів: резервуються на кожен об'єкт з
  // ядром, хоч би які дії й ролі він мав, — зайве резервування лише
  // звужує простір імен.
  const kernel = KIND_REGISTRY[object.kind].commandKernel?.(object.data)
  if (kernel === "recordSet") {
    labels.push({
      label: RECORD_SET_LABELS.write,
      description: "command write",
    })
  }
  if (kernel === "object") {
    labels.push(
      { label: CATALOG_COMMAND_LABELS.save, description: "command save" },
      {
        label: CATALOG_COMMAND_LABELS.markDeletion,
        description: "command mark deletion",
      },
      // Перелік цілей позначки — лише у виду, що має власників: інший підлеглих
      // не має ніколи.
      ...(KIND_REGISTRY[object.kind].ownerKinds === undefined
        ? []
        : [
            {
              label: CATALOG_COMMAND_LABELS.markTargets,
              description: "command mark targets",
            },
          ]),
      // Ядро `create` кореня (`docs/architecture/write-core.md` «Функції ядра»)
      // — лише на корені виду скоупу, але корінь тут невідомий: резерв на кожен
      // об'єкт, як і решта.
      {
        label: CATALOG_COMMAND_LABELS.createRoot,
        description: "command create root",
      },
      { label: CATALOG_COMMAND_LABELS.admit, description: "command admission" }
    )
    if (
      KIND_REGISTRY[object.kind].rightsSystem?.(object.data) ===
      "roleAssignments"
    ) {
      labels.push({
        label: CATALOG_COMMAND_LABELS.delete,
        description: "command delete",
      })
    }
  }
  const keys = KIND_REGISTRY[object.kind].registerKeys?.(object.data)
  if (keys === undefined) return labels
  for (const kind of keys.virtualTables) {
    const { label, rowsLabel } = VIRTUAL_TABLES[kind]
    labels.push({ label, description: `${kind} virtual table` })
    if (rowsLabel !== undefined) {
      labels.push({
        label: rowsLabel,
        description: `ungrouped rows of the ${kind} virtual table`,
        groupedLabel: label,
      })
    }
  }
  if (maintainsDerivedTables(keys)) {
    labels.push(
      { label: TOTALS_LABELS.recalculate, description: "totals recalculation" },
      { label: TOTALS_LABELS.verify, description: "totals verification" }
    )
  }
  return labels
}

/** Опис функції носіїв у діагностиці колізії імен — за її роллю. */
const CARRIER_FUNCTION_ROLES = {
  derive: "carrier copies",
  propagate: "carrier propagation",
  rebind: "carrier rebinding check",
} as const

/**
 * Усі похідні імена функцій, що їх породжує модель, — для перевірки колізій
 * на стадії 4 (спека §7). Обгортки запитів беруться з оголошених
 * `registerMovements`: на моделі без помилок кожен оголошений регістр має
 * рівно одне джерело рухів, тож обгортка є саме для нього.
 */
export function derivedFunctions(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  physical: PhysicalSnapshot,
  wrapperName: (document: PhysicalTable, register: PhysicalTable) => string,
  scopeKinds: readonly ScopeKind[],
  attributeCase: AttributeCase
): DerivedFunction[] {
  const result: DerivedFunction[] = []
  const add = (
    object: ParsedObject,
    name: QualifiedName,
    description: string,
    pointer = "/physicalName",
    fact: Pick<DerivedFunction, "reads" | "membership" | "grouped"> = {}
  ) =>
    result.push({ ...name, file: object.file, pointer, description, ...fact })
  // Двійника віртуальної таблиці тут немає, хоч він і читає: міра його рядка —
  // доданок, тож SQL застосунку кличе саму таблицю.
  const readLabels = new Set([
    PREDEFINED_LABEL,
    ...Object.values(VIRTUAL_TABLES).map((t) => t.label),
  ])

  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  // Функції носіїв — згенеровані одиниці з іменами від таблиць: ТЧ
  // довгої таблиці може отримати те саме ім'я, що й функція основної.
  for (const { table, fn, role } of carrierFunctions(physical)) {
    const object = byId.get(table.origin.objectId)
    if (object === undefined) continue
    add(
      object,
      fn,
      `${CARRIER_FUNCTION_ROLES[role]} of ${table.schema}.${table.name}`
    )
  }
  // Функції ієрархії (`docs/architecture/write-core.md` «Ієрархія») —
  // згенеровані одиниці з іменами від таблиць, як функції носіїв.
  for (const { table, folder } of hierarchyTables(
    physical,
    objects,
    attributeCase
  )) {
    const object = byId.get(table.origin.objectId)
    if (object === undefined) continue
    add(
      object,
      hierarchyNames(table).fn,
      `hierarchy check of ${table.schema}.${table.name}`
    )
    if (folder === undefined) continue
    for (const { table: section } of folderSections(physical, table))
      add(
        object,
        folderLinesNames(section).fn,
        `folder lines check of ${section.schema}.${section.name}`
      )
  }
  // Функція стану мови (Р-B2-4) — згенерована одиниця з іменем від таблиці,
  // як функція ієрархії.
  for (const { table } of languageStateTables(
    physical,
    objects,
    attributeCase
  )) {
    const object = byId.get(table.origin.objectId)
    if (object === undefined) continue
    add(
      object,
      languageStateNames(table).fn,
      `language state check of ${table.schema}.${table.name}`
    )
  }
  // Функція версії формату тіла — так само згенерована одиниця з іменем від
  // таблиці.
  for (const { table } of bodyFormatTables(physical, objects, attributeCase)) {
    const object = byId.get(table.origin.objectId)
    if (object === undefined) continue
    add(
      object,
      bodyFormatNames(table).fn,
      `body format check of ${table.schema}.${table.name}`
    )
  }
  // Функція моменту документа — так само.
  for (const { table } of documentMomentTables(physical, objects)) {
    const object = byId.get(table.origin.objectId)
    if (object === undefined) continue
    add(
      object,
      documentMomentNames(table).fn,
      `document moment of ${table.schema}.${table.name}`
    )
  }
  // Функція тригера підсумків і функція коду ключа (регістри «Таблиці й правила компілятора») —
  // згенеровані одиниці з іменами від таблиці рухів, як функції ієрархії.
  // Код ключа лише рахує текст з аргументів, тож SQL застосунку його кличе.
  for (const object of objects) {
    const keys = KIND_REGISTRY[object.kind].registerKeys?.(object.data)
    if (keys?.turnoversMonth === undefined) continue
    const table = mainTableOf(physical, object.id ?? "")
    if (table === undefined) continue
    add(
      object,
      totalsFunctionName(table),
      `totals trigger of ${table.schema}.${table.name}`
    )
    if (keys.totals) {
      add(
        object,
        keyCodeFunctionName(table),
        `key code of ${table.schema}.${table.name}`,
        undefined,
        { reads: true }
      )
    }
  }
  // Функція незмінності проведеного (проведення «Незмінність проведеного»): одна на таблицю
  // шапки, ТЧ чи рухів, ім'я від таблиці.
  for (const { table } of postedTables(physical, objects)) {
    const object = byId.get(table.origin.objectId)
    if (object === undefined) continue
    add(
      object,
      postingNames(table).fn,
      `posted state guard of ${table.schema}.${table.name}`
    )
  }
  // Функції ефектів — з надлишком, на кожну таблицю з кореневою
  // родиною об'єкта, що пише командою, незалежно від функцій прав: ролей
  // стадія 4 не зважує, а зайве резервування лише звужує простір імен. Об'єкт
  // без дії з DML (системні довідники прав) тригера не має ніколи, тож імені
  // не резервує.
  for (const { table } of effectsTables(physical)) {
    const object = byId.get(table.origin.objectId)
    if (object === undefined || !writesByCommand(object)) continue
    add(
      object,
      effectsFunctionName(table),
      `action effects of ${table.schema}.${table.name}`
    )
  }
  for (const object of objects) {
    const table = mainTableOf(physical, object.id ?? "")
    if (table === undefined) continue
    for (const { label, description, groupedLabel } of derivedFunctionLabels(
      object
    )) {
      add(
        object,
        derived(table, label),
        `${description} of ${object.name}`,
        undefined,
        {
          ...(readLabels.has(label) ? { reads: true } : {}),
          ...(groupedLabel === undefined
            ? {}
            : { grouped: derived(table, groupedLabel) }),
        }
      )
    }
    // Функції членства — згенеровані одиниці, але RPC кличе їх за іменем,
    // тож і для них дослівна функція з тим самим іменем — колізія.
    const { membership, scope } = object.data as {
      membership?: unknown
      scope?: string
    }
    if (membership !== undefined) {
      const names = membershipFunctionNames(table)
      add(
        object,
        names.myMember,
        `member lookup of ${object.name}`,
        "/membership",
        { membership: true }
      )
      // Перевірка рядка членства творця
      // (`docs/architecture/rights-administration.md` «Id кореня й
      // `creatorMember`») — на кожному довіднику членства; її кличе ядро кореня
      // й інструмент обслуговування.
      if (
        KIND_REGISTRY[object.kind].commandKernel?.(object.data) === "object"
      ) {
        add(
          object,
          memberCheckFunctionName(table),
          `member check of ${object.name}`,
          "/membership"
        )
        // Ядро видачі запрошення (спека запрошень §4) — з надлишком, як
        // перевірка членства: чи має вид запрошення, тут ще невідомо.
        add(
          object,
          invitationIssueFunctionName(table),
          `invitation issue of ${object.name}`,
          "/membership"
        )
        // Ядро провізії рівня скоупу (спека М9 §5.2) — з тим самим надлишком:
        // чи є `principals` і чи придатний вид, тут ще невідомо.
        add(
          object,
          principalProvisionFunctionName(table),
          `principal provision of ${object.name}`,
          "/membership"
        )
      }
      const kind = scopeKinds.find((k) => k.name === scope)
      if (kind !== undefined && choosesMembership(kind)) {
        add(
          object,
          names.memberScopes,
          `membership set function of ${object.name}`,
          "/membership",
          { membership: true }
        )
      }
    }
    // Ядро провізії глобального рівня на «Користувачах» (спека М9 §5.2) — з
    // надлишком, як ядро рівня скоупу.
    if (
      isUsers(object) &&
      KIND_REGISTRY[object.kind].commandKernel?.(object.data) === "object"
    ) {
      add(
        object,
        principalProvisionFunctionName(table),
        `principal provision of ${object.name}`
      )
    }
  }

  const seen = new Set<string>()
  for (const reference of references) {
    if (reference.role !== "document.registerMovement") continue
    const document = byId.get(reference.from.objectId)
    const register = byId.get(reference.to.id)
    if (document === undefined || register === undefined) continue
    const key = `${document.id}\0${register.id}`
    if (seen.has(key)) continue
    seen.add(key)
    const documentTable = mainTableOf(physical, document.id ?? "")
    const registerTable = mainTableOf(physical, register.id ?? "")
    if (documentTable === undefined || registerTable === undefined) continue
    result.push({
      schema: documentTable.schema,
      name: wrapperName(documentTable, registerTable),
      file: document.file,
      pointer: reference.from.pointer,
      description: `movement query of ${document.name} into ${register.name}`,
      movementQuery: true,
    })
    // Читання для контролю (проведення «Події й читання для контролю») — з
    // надлишком, як обгортка: чи має регістр `balance` і код ключа, тут ще не
    // зважується, зайве резервування лише звужує простір імен.
    result.push({
      schema: documentTable.schema,
      name: balanceCheckName(documentTable, registerTable),
      file: document.file,
      pointer: reference.from.pointer,
      description: `balance check of ${document.name} against ${register.name}`,
    })
  }
  return result
}

/**
 * Контракти оболонки проведення, віртуальних таблиць, підсумків, предвизначених
 * елементів і нумерації (спека §7, §8.3): П3 генерує з них SQL і не виводить їх удруге. Викликається лише на
 * моделі без помилок; порядок скрізь за id, тож вихід детермінований.
 */
export function buildContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  style: AttributeCase,
  sqlUnits: readonly SqlUnit[],
  timezone: string,
  elementChecks: ModelStageResult["elementChecks"],
  project: Pick<
    Project,
    "scopeKinds" | "defaultSchema" | "primaryDataLanguage"
  >,
  access: readonly AccessContract[],
  eventSubscriptions: readonly EventSubscriptionContract[],
  rights: readonly RightsContract[],
  accessDimensions: readonly AccessDimensionContract[],
  sources: Pick<Contracts, "membershipSources" | "assignmentSources">,
  roles: readonly RoleContract[],
  rightsProjection: readonly RightsProjectionRow[],
  rightsCatalogs: readonly RightsCatalogContract[],
  numberings: EffectiveNumberings
): Contracts {
  const registers = registerContracts(objects, physical, style, timezone)

  const posting = objects
    .filter((object) => postsMovements(object.kind, object.data))
    .map((document): PostingContract => {
      const table = must(mainTableOf(physical, document.id ?? ""))
      const movements = sqlUnits
        .filter(isMovementQuery)
        .filter((unit) => unit.documentId === document.id)
        .map((unit) => ({
          registerId: unit.registerId,
          source: unit.source,
          function: { schema: unit.schema, name: unit.name },
        }))
        .sort((a, b) => compareStrings(a.registerId, b.registerId))
      return {
        documentId: document.id ?? "",
        kindLabel: must((document.data as { kindLabel?: string }).kindLabel),
        ...postingFunctions(table),
        requiredOnPost: requiredOnPost(document, physical, elementChecks),
        movements: movements.map((movement) => {
          const register = registers.find(
            (r) => r.registerId === movement.registerId
          )
          const registerTable = mainTableOf(physical, movement.registerId)
          // Факти контракту регістра, не його вид: контроль звужує рухи за
          // кодом ключа й читає залишок віртуальної таблицею `balance`.
          const checks =
            register !== undefined &&
            balanceReadOf(register) !== undefined &&
            registerTable !== undefined
          return checks
            ? {
                ...movement,
                balanceCheck: {
                  schema: table.schema,
                  name: balanceCheckName(table, registerTable),
                },
              }
            : movement
        }),
        recorderForeignKeys: recorderForeignKeys(document, table, physical),
      }
    })
    .sort((a, b) => compareStrings(a.documentId, b.documentId))
  return {
    posting,
    registers,
    predefined: predefinedContracts(objects, physical, style),
    numbering: numberingContracts(objects, physical, style, numberings),
    predefinedSeeds: predefinedSeedContracts(objects, physical, style, project),
    access: [...access],
    eventSubscriptions: [...eventSubscriptions],
    personalData: personalDataContracts(objects, physical),
    ...withUsers(usersContractOf(objects, physical)),
    membership: membershipContracts(objects, physical, project),
    rights: [...rights],
    accessDimensions: [...accessDimensions],
    membershipSources: [...sources.membershipSources],
    assignmentSources: [...sources.assignmentSources],
    roles: [...roles],
    rightsProjection: [...rightsProjection],
    rightsCatalogs: [...rightsCatalogs],
  }
}

/**
 * Контракти членства — і для блоку контрактів, і для генератора функцій прав,
 * який будується раніше за них (одне джерело).
 */
export function membershipContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  project: Pick<Project, "scopeKinds">
): MembershipContract[] {
  return membershipsOf(objects, physical, project).map(
    (m): MembershipContract => ({
      objectId: m.object.id ?? "",
      scopeKindId: m.scopeKind.id ?? "",
      table: { schema: m.table.schema, name: m.table.name },
      keyColumn: m.keyColumn,
      scopeColumn: m.scopeColumn,
      userColumn: m.userColumn,
      myMemberFunction: m.myMember,
      ...(m.setFunction === undefined ? {} : { setFunction: m.setFunction }),
    })
  )
}

function withUsers(users: UsersContract | undefined): {
  users?: UsersContract
} {
  return users === undefined ? {} : { users }
}

/**
 * Контракт «Користувачів» — і для блоку контрактів, і для платформного шару,
 * що генерує провізію над тими самими колонками (одне джерело).
 */
export function usersContractOf(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot
): UsersContract | undefined {
  const users = usersCatalogOf(objects)
  if (users === undefined) return undefined
  const objectId = users.id ?? ""
  const table = must(mainTableOf(physical, objectId))
  // Фізичні імена колонок дає реєстр виду, а не літерали тут: генератор шару
  // будує з них тіла plpgsql, які Postgres при створенні не перевіряє.
  const columns = KIND_REGISTRY[users.kind].standardColumns(
    users.data,
    undefined
  )
  const columnOf = (match: (c: (typeof columns)[number]) => boolean) =>
    must(columns.find(match)).physicalName
  return {
    objectId,
    table: { schema: table.schema, name: table.name },
    keyColumn: columnOf((c) => c.primaryKey === true),
    descriptionColumn: columnOf((c) => c.logicalName === "description"),
    descriptionLength: (users.data as Catalog).descriptionLength,
    invalidColumn: columnOf((c) => c.logicalName === "invalid"),
    kindColumn: columnOf((c) => c.logicalName === "userKind"),
  }
}

/**
 * Лише таблиці, де є персональні реквізити. Колонки беремо за `elementId`
 * реквізиту, а не за іменем: фізичні імена призначені раз і не збігаються
 * з логічними.
 */
function personalDataContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot
): PersonalDataContract[] {
  const personal = (attributes: readonly Attribute[] | undefined) =>
    (attributes ?? []).filter((a) => a.personalData === true)
  const record = (
    objectId: string,
    table: PhysicalTable | undefined,
    attributes: readonly Attribute[]
  ): PersonalDataContract[] => {
    if (table === undefined || attributes.length === 0) return []
    const ids = new Set(attributes.map((a) => a.id))
    const columns = table.columns
      .filter(
        (c) => c.origin.elementId !== undefined && ids.has(c.origin.elementId)
      )
      .map((c) => c.name)
    return columns.length === 0
      ? []
      : [
          {
            objectId,
            table: { schema: table.schema, name: table.name },
            columns,
          },
        ]
  }
  return objects
    .flatMap((object): PersonalDataContract[] => {
      const objectId = object.id ?? ""
      const data = object.data as Record<string, unknown>
      const own = KIND_REGISTRY[object.kind].columnFields.flatMap((field) =>
        personal(data[field] as Attribute[] | undefined)
      )
      // Лише ТЧ з файлу: стандартна ТЧ реквізитів з `personalData` не має.
      const sections = (
        (data.tabularSections ?? []) as {
          id?: string
          attributes: Attribute[]
        }[]
      ).flatMap((section) =>
        record(
          objectId,
          physical.tables.find(
            (t) =>
              isObjectOrigin(t.origin) &&
              t.origin.tabularSectionId === section.id
          ),
          personal(section.attributes)
        )
      )
      return [
        ...record(objectId, mainTableOf(physical, objectId), own),
        ...sections,
      ]
    })
    .sort(
      (a, b) =>
        compareStrings(a.objectId, b.objectId) ||
        compareStrings(a.table.schema, b.table.schema) ||
        compareStrings(a.table.name, b.table.name)
    )
}

/** Таблиця-джерело підписки: основна таблиця об'єкта чи таблиця провайдера. */
export interface SubscriptionSourceTable {
  schema: string
  table: string
  /** Фізичні колонки за логічним іменем (для таблиці провайдера — ім'я колонки). */
  columns: ReadonlyMap<string, readonly string[]>
}

/**
 * Колонки основної таблиці об'єкта за логічним іменем реквізиту чи
 * стандартного реквізиту в стилі проєкту. Поліморфна пара дає дві колонки.
 */
function columnsByLogicalName(
  object: ParsedObject,
  table: PhysicalTable
): Map<string, string[]> {
  const def = KIND_REGISTRY[object.kind]
  const data = object.data as Record<string, unknown>
  const names = new Map(
    def.columnFields.flatMap((field) =>
      ((data[field] ?? []) as { id?: string; name: string }[]).map(
        (element) => [element.id, element.name] as const
      )
    )
  )
  const result = new Map<string, string[]>()
  for (const column of table.columns) {
    // Скоуп-колонка без стандартного реквізиту реквізитом не є.
    const logical =
      column.origin.elementId !== undefined
        ? names.get(column.origin.elementId)
        : column.origin.standard
    if (logical === undefined) continue
    result.set(logical, [...(result.get(logical) ?? []), column.name])
  }
  return result
}

/**
 * Таблиця джерела за pointer-ом підписки. `undefined` — джерело не
 * резолвиться в таблицю (невідомий об'єкт, вид без таблиці, таблиця поза
 * пресетом): про це звітують стадії 2 і 4, а не читачі.
 */
export function subscriptionSourceTables(
  subscription: ParsedObject,
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot
): Map<string, SubscriptionSourceTable | undefined> {
  const spec = KIND_REGISTRY[subscription.kind].subscription?.(
    subscription.data
  )
  const byKey = new Map(objects.map((o) => [objectKey(o.kind, o.name), o]))
  const result = new Map<string, SubscriptionSourceTable | undefined>()
  for (const source of spec?.sources ?? []) {
    if ("providerTable" in source) {
      const { schema, table } = source.providerTable
      const preset = PROVIDER_EVENT_SOURCES.find(
        (s) => s.schema === schema && s.table === table
      )
      result.set(
        source.pointer,
        preset === undefined
          ? undefined
          : {
              schema,
              table,
              columns: new Map(preset.columns.map((c) => [c, [c]])),
            }
      )
      continue
    }
    const target = byKey.get(objectKey(source.ref.kind, source.ref.name))
    const table =
      target === undefined ? undefined : mainTableOf(physical, target.id ?? "")
    result.set(
      source.pointer,
      target === undefined || table === undefined
        ? undefined
        : {
            schema: table.schema,
            table: table.name,
            columns: columnsByLogicalName(target, table),
          }
    )
  }
  return result
}

/**
 * Підписки моделі без помилок. Від одиниць не залежить: конвеєр рахує їх до
 * одиниць, бо обробникам потрібні згенеровані гранти. `adoptedReaders` —
 * ідентичності обробників, що читають прийняту таблицю (`adoptedReaders`
 * судді голів).
 */
export function eventSubscriptionContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  project: Pick<Project, "defaultSchema">,
  adoptedReaders: ReadonlySet<string>
): EventSubscriptionContract[] {
  // Таблиця провайдера в знімку не стоїть, а прийняту агентові закриває її
  // власна межа: запобіжник потрібен лише таблиці виду.
  const kinds = kindTables(objects, physical.tables).qualified
  return objects
    .flatMap((object): EventSubscriptionContract[] => {
      const spec = KIND_REGISTRY[object.kind].subscription?.(object.data)
      if (spec === undefined) return []
      // Модель без помилок: кожне джерело — таблиця, і кожне ім'я
      // `whenChanged` є в кожному джерелі (стадія 4).
      const tables = [
        ...subscriptionSourceTables(object, objects, physical).values(),
      ].map(must)
      const data = object.data as {
        physicalName?: string
        title?: LocalizedString
        description?: LocalizedString
      }
      const handler = {
        schema: spec.handler.schema ?? project.defaultSchema,
        name: spec.handler.name,
      }
      const reads = adoptedReaders.has(
        functionIdentity(handler.schema, handler.name, [])
      )
      return [
        {
          subscriptionId: object.id ?? "",
          name: must(data.physicalName),
          sources: tables.map(({ schema, table, columns }) => ({
            schema,
            table,
            whenChanged: (spec.whenChanged ?? []).flatMap((name) => [
              ...must(columns.get(name)),
            ]),
            ...(reads && kinds.has(`${schema}.${table}`)
              ? { agentGuard: true as const }
              : {}),
          })),
          event: spec.event,
          handler,
          ...(data.title === undefined ? {} : { title: data.title }),
          ...(data.description === undefined
            ? {}
            : { description: data.description }),
        },
      ]
    })
    .sort((a, b) => compareStrings(a.subscriptionId, b.subscriptionId))
}

function columnsOfElement(table: PhysicalTable, id: string | undefined) {
  return table.columns
    .filter((c) => c.origin.elementId === id)
    .map((c) => c.name)
}

function requiredOnPost(
  document: ParsedObject,
  physical: PhysicalSnapshot,
  elementChecks: ModelStageResult["elementChecks"]
): PostingContract["requiredOnPost"] {
  const header = requiredOnPostHeader(document, physical).map((required) => ({
    ...required,
    // Ім'я призначила стадія 3 (з урахуванням колізій), контракт його не
    // перераховує.
    check: must(
      elementChecks.find(
        (c) =>
          c.label === "required" &&
          c.objectId === document.id &&
          c.attributeId === required.attributeId
      )
    ).check,
  }))
  const sections = requiredOnPostSections(document, physical)
  return { header, sections }
}

/**
 * Обов'язкові при проведенні реквізити шапки. Окремо від `requiredOnPost` з
 * тієї ж причини, що й `requiredOnPostSections`: ядро `post` перевіряє їх до
 * рухів, а будується раніше за контракт проведення.
 */
export function requiredOnPostHeader(
  document: ParsedObject,
  physical: PhysicalSnapshot
): { attributeId: string; columns: string[] }[] {
  const data = document.data as { attributes: Attribute[] }
  const table = must(mainTableOf(physical, document.id ?? ""))
  return data.attributes
    .filter((attribute) => attribute.required)
    .map((attribute) => ({
      attributeId: attribute.id ?? "",
      columns: columnsOfElement(table, attribute.id),
    }))
}

/**
 * ТЧ з обов'язковими при проведенні реквізитами. Лише ТЧ з файлу:
 * обов'язковість при проведенні — властивість реквізиту, а стандартна ТЧ
 * реквізитів не має. Ядро `post` (генератор `catalogCommand`) бере ті самі
 * факти до того, як будується контракт проведення, тож функція одна.
 */
export function requiredOnPostSections(
  document: ParsedObject,
  physical: PhysicalSnapshot
): PostingContract["requiredOnPost"]["sections"] {
  const data = document.data as {
    tabularSections: { id?: string; attributes: Attribute[] }[]
  }
  return data.tabularSections.flatMap((section) => {
    const sectionTable = must(
      physical.tables.find(
        (t) =>
          isObjectOrigin(t.origin) && t.origin.tabularSectionId === section.id
      )
    )
    const columns = section.attributes
      .filter((attribute) => attribute.required)
      .map((attribute) => ({
        attributeId: attribute.id ?? "",
        columns: columnsOfElement(sectionTable, attribute.id),
      }))
    return columns.length === 0
      ? []
      : [
          {
            sectionId: section.id ?? "",
            table: { schema: sectionTable.schema, name: sectionTable.name },
            columns,
          },
        ]
  })
}

/**
 * FK реєстратора документа на таблицях рухів: складений FK, що веде на шапку
 * колонками `(ключ, posted)`; його ім'я призначила стадія 3.
 */
function recorderForeignKeys(
  document: ParsedObject,
  table: PhysicalTable,
  physical: PhysicalSnapshot
): PostingContract["recorderForeignKeys"] {
  return physical.tables
    .flatMap((movements) =>
      !isObjectTable(movements) ||
      !movements.columns.some((c) => c.origin.recorderGuard === true)
        ? []
        : movements.foreignKeys
            .filter(
              (fk) =>
                fk.references.schema === table.schema &&
                fk.references.table === table.name &&
                fk.columns.includes(RECORDER_POSTED)
            )
            .map((fk) => ({
              registerId: movements.origin.objectId,
              table: { schema: movements.schema, name: movements.name },
              name: fk.name,
            }))
    )
    .sort(
      (a, b) =>
        compareStrings(a.registerId, b.registerId) ||
        compareStrings(a.name, b.name)
    )
}

export function numberingContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  style: AttributeCase,
  numberings: EffectiveNumberings
): NumberingContract[] {
  return objects
    .flatMap((object): NumberingContract[] => {
      const def = KIND_REGISTRY[object.kind]
      const spec = numberings.get(object.id ?? "")
      const table = mainTableOf(physical, object.id ?? "")
      if (spec === undefined || table === undefined) return []
      const defs = def.standardColumns(object.data, spec)
      const columnOf = (logicalName: string) => {
        const def = must(defs.find((c) => c.logicalName === logicalName))
        const standard = standardLogicalName(def, style)
        return must(table.columns.find((c) => c.origin.standard === standard))
          .name
      }
      // Корінь скоупу несе значення в ключі: власної скоуп-колонки в нього
      // немає, і ключ — стандартний, а не додана колонка.
      const scoped = table.columns.some(
        (c) =>
          c.origin.scopeKindId !== undefined && c.origin.standard === undefined
      )
      return [
        {
          objectId: object.id ?? "",
          numeratorId: spec.numeratorId,
          column: columnOf(must(def.numberingColumn)),
          type: spec.type,
          length: spec.length,
          autonumber: spec.autonumber,
          periodicity: spec.periodicity,
          unique: spec.unique,
          uniqueName: makeObjectName(table.name, undefined, "number_unique"),
          scoped,
          assignedAt: "firstWrite",
        },
      ]
    })
    .sort((a, b) => compareStrings(a.objectId, b.objectId))
}

/** Стандартний реквізит мітки предвизначеного (спека П2 §5, М18). */
const PREDEFINED_NAME = "predefinedName"

/**
 * Лише об'єкти з предвизначеними елементами. Колонку мітки й носій скоупу
 * беремо з ключа часткового унікального індексу знімка: засів П3 ставить його
 * арбітром `ON CONFLICT`, тож контракт і індекс не можуть розійтися. Індекс
 * шукаємо за колонкою мітки й предикатом її стандартного реквізиту, а не як
 * перший частковий: інший частковий індекс не підміниться.
 */
function predefinedContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  style: AttributeCase
): PredefinedContract[] {
  return objects
    .flatMap((object): PredefinedContract[] => {
      const items = predefinedItemsOf(object)
      const table = mainTableOf(physical, object.id ?? "")
      if (items.length === 0 || table === undefined) return []
      const def = must(
        KIND_REGISTRY[object.kind]
          .standardColumns(object.data, undefined)
          .find((c) => c.logicalName === PREDEFINED_NAME)
      )
      const standard = standardLogicalName(def, style)
      const column = must(
        table.columns.find((c) => c.origin.standard === standard)
      ).name
      const keys = must(
        table.indexes.find((index) => {
          const last = index.keys.at(-1)
          return (
            index.unique &&
            index.where === def.partialUnique &&
            last !== undefined &&
            "column" in last &&
            last.column === column
          )
        })
      ).keys.map((key) => must("column" in key ? key.column : undefined))
      // Ключ — щонайбільше носій скоупу й мітка (`uniqueCarrier`, стадія 3).
      const scopeColumn = keys.length > 1 ? keys[0] : undefined
      return [
        {
          objectId: object.id ?? "",
          column,
          ...(scopeColumn !== undefined ? { scopeColumn } : {}),
          lookupFunction: predefinedLookup(table),
          items: items.map(({ id, name, physicalName }) => ({
            id,
            name,
            label: physicalName,
          })),
        },
      ]
    })
    .sort((a, b) => compareStrings(a.objectId, b.objectId))
}

/**
 * Передвизначені рядки ролі довідника (Р-B2-7): таблицю й колонки стану мови
 * дає `languageStateTables` (поле реєстру `languagesCatalog`), мітку й поле
 * проєкту — факт ролі `predefinedSeed`, значення стану — `languageState`.
 * Рядок — основна мова: код з поля проєкту, найменування — той самий код,
 * опублікований стан і ознака основної. Без значення поля рядка немає: таку
 * модель відмовляє `languages.primary-missing`, а контракти будуються лише для
 * моделі без помилок.
 */
function predefinedSeedContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  style: AttributeCase,
  project: Pick<Project, "primaryDataLanguage">
): PredefinedSeedContract[] {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  return languageStateTables(physical, objects, style)
    .flatMap(({ table, state, columns }): PredefinedSeedContract[] => {
      const object = must(byId.get(table.origin.objectId))
      const kind = KIND_REGISTRY[object.kind]
      const seed = kind.predefinedSeed?.(object.data)
      const code = seed === undefined ? undefined : project[seed.projectField]
      if (seed === undefined || code === undefined) return []
      const defs = kind.standardColumns(object.data, undefined)
      const physicalOf = (logicalName: string) => {
        const def = must(defs.find((d) => d.logicalName === logicalName))
        return must(
          table.columns.find(
            (c) => c.origin.standard === standardLogicalName(def, style)
          )
        )
      }
      const label = physicalOf(PREDEFINED_NAME)
      const labelDef = must(defs.find((d) => d.logicalName === PREDEFINED_NAME))
      const values = new Map<string, string | boolean>([
        [columns.code, code],
        [physicalOf(DESCRIPTION).name, code],
        [columns.state, state.publishedState],
        [columns.primary, true],
      ])
      return [
        {
          objectId: table.origin.objectId,
          table: { schema: table.schema, name: table.name },
          label: {
            column: label.name,
            value: seed.predefinedName,
            where: must(labelDef.partialUnique),
          },
          keyColumn: physicalOf(keyColumn(false).logicalName).name,
          values: table.columns.flatMap((c) => {
            const value = values.get(c.name)
            return value === undefined ? [] : [{ column: c.name, value }]
          }),
          unique: [columns.primary, columns.code],
          fixed: [columns.state],
          subject: code,
        },
      ]
    })
    .sort((a, b) => compareStrings(a.objectId, b.objectId))
}

/** Стандартний реквізит найменування: рядок засіву називається своїм кодом. */
const DESCRIPTION = "description"

/**
 * Контракти регістрів за id. Окремо від `buildContracts`, бо їх читає й
 * генератор підсумків, що будує одиниці до решти контрактів.
 */
export function registerContracts(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  style: AttributeCase,
  timezone: string
): RegisterContract[] {
  return objects
    .filter(isRegister)
    .map((register) => registerContract(register, physical, style, timezone))
    .sort((a, b) => compareStrings(a.registerId, b.registerId))
}

function registerContract(
  register: ParsedObject,
  physical: PhysicalSnapshot,
  style: AttributeCase,
  timezone: string
): RegisterContract {
  const id = register.id ?? ""
  const table = must(mainTableOf(physical, id))
  const def = KIND_REGISTRY[register.kind]
  const keys = must(def.registerKeys?.(register.data))
  const data = register.data as { resources: Attribute[] }
  // Носій скоупу — перша колонка кожної віртуальної таблиці й частина ключа
  // групування `(носій, виміри…)` (спека §7): RLS ріже рядки за скоупом, а
  // групувати без носія не можна. Параметром він не є.
  const { carrier, dimensions, period, recorder, resources, attributes, key } =
    recordColumnsOf(register, table, style)
  const column = ({ name, type, collation }: PhysicalColumn) => ({
    name,
    type,
    ...(collation === undefined ? {} : { collation }),
  })
  // Ключ групування віртуальних таблиць — префікс ключа запису.
  const groupKey = [...carrier, ...dimensions].map((c) => c.name)

  // Колонка ресурсу з джерелом: id елемента беремо з origin, а не з імені.
  const measured = (r: PhysicalColumn, measure: ResourceMeasure) => ({
    name: r.name,
    type: measureType(r.type),
    source: { resourceId: must(r.origin.elementId), measure },
  })
  // Кілька мір одного ресурсу поруч: ім'я кожної несе міру.
  const measuredApart = (r: PhysicalColumn, measure: ResourceMeasure) => {
    const column = measured(r, measure)
    return {
      ...column,
      name: makeObjectName(r.name, undefined, measure),
      source: { ...column.source, ownName: true as const },
    }
  }
  const periodParts = (): VirtualTableColumn[] => {
    const recorder = recorderPairOf(table, style)
    const moment = recorderMomentColumn()
    return [
      { name: must(period[0]).name, type: "date", part: "period" },
      { ...column(recorder.type), part: "recorderType" },
      { ...column(recorder.id), part: "recorderId" },
      { name: moment.physicalName, type: TIMESTAMP, part: "recorderMoment" },
    ]
  }
  // Колонки будуються лише для таблиць, які регістр має: міри є тільки в
  // регістра накопичення, а ресурс регістра відомостей — будь-якого типу.
  const columnsFor: Record<VirtualTableKind, () => VirtualTableColumn[]> = {
    balance: () => [
      ...[...carrier, ...dimensions].map(column),
      ...resources.map((r) => measured(r, "closing")),
    ],
    balanceAndTurnovers: () => [
      ...[...carrier, ...dimensions].map(column),
      ...resources.flatMap((r) =>
        MEASURES.map((measure) => measuredApart(r, measure))
      ),
    ],
    turnovers: () => [
      ...[...carrier, ...dimensions].map(column),
      ...resources.map((r) => measured(r, "turnover")),
    ],
    // Ключ — перший, як у решти; момент — після нього, бо він не ключ.
    turnoversByPeriod: () => [
      ...[...carrier, ...dimensions].map(column),
      ...periodParts(),
      ...resources.flatMap((r) =>
        must(keys.turnoversMonth).split
          ? [measuredApart(r, "receipt"), measuredApart(r, "expense")]
          : [measured(r, "turnover")]
      ),
    ],
    // Зріз віддає самі записи: ресурс — значення, а не міра. Ключ стоїть
    // першим, як у решти, тож період — після вимірів, а за ним документ,
    // який цей запис зробив.
    sliceLast: () =>
      [
        ...carrier,
        ...dimensions,
        ...period,
        ...recorder,
        ...resources,
        ...attributes,
      ].map(column),
  }

  const totals = derivedTableOf(physical, id, "totals")
  const turnoversMonth = derivedTableOf(physical, id, "turnoversMonth")
  return {
    registerId: id,
    movements: { schema: table.schema, name: table.name },
    source: keys.source,
    ...(keys.recordKeyUnique ? { recordKey: key.map((c) => c.name) } : {}),
    // Вид каже, що таблиця є, а стадія 3 її не збудувала, — дефект компілятора,
    // а не привід мовчки опустити поле контракту.
    ...(!keys.totals
      ? {}
      : { totals: { schema: must(totals).schema, name: must(totals).name } }),
    ...(!keys.totals ? {} : { keyCode: keyCodeFunctionName(table) }),
    ...(keys.turnoversMonth === undefined
      ? {}
      : {
          turnoversMonth: {
            table: {
              schema: must(turnoversMonth).schema,
              name: must(turnoversMonth).name,
            },
            monthExpression: truncatedPeriodExpression(
              must(period[0]).name,
              "month",
              timezone
            ),
            timezone,
            split: keys.turnoversMonth.split,
            resources: data.resources.map((resource) => {
              const resourceId = must(resource.id)
              const names = columnsOfElement(must(turnoversMonth), resourceId)
              return keys.turnoversMonth!.split
                ? {
                    resourceId,
                    receipt: must(names[0]),
                    expense: must(names[1]),
                  }
                : { resourceId, column: must(names[0]) }
            }),
          },
        }),
    virtualTables: keys.virtualTables.map((kind) => {
      const columns = columnsFor[kind]()
      const parameters =
        kind === "sliceLast" && keys.recordKeyRecorder === true
          ? VIRTUAL_TABLES.balance.parameters
          : VIRTUAL_TABLES[kind].parameters
      return {
        kind,
        ...virtualTableFunctions(table, kind),
        parameters,
        ...(parameters.some((p) => p.name === "p_recorder_type")
          ? { momentCollation: PAIR_LABEL_COLLATION.name }
          : {}),
        key: [
          ...groupKey,
          ...columns
            .filter((c) => c.part !== undefined && c.part !== "recorderMoment")
            .map((c) => c.name),
        ],
        columns,
      }
    }),
    ...(maintainsDerivedTables(keys)
      ? { totalsMaintenance: totalsFunctions(table) }
      : {}),
  }
}

/** Модель без помилок гарантує наявність; відсутність — дефект компілятора. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("internal: missing contract input")
  return value
}
