import type { CompositeIndexes } from "../schemas/composite-index"
import type { KindAction, RightsExtentForm, StandardAction } from "./actions"
import type { z } from "zod"
import { choiceConditions, type Attribute } from "../schemas/attribute"
import type { CatalogRoleName } from "../schemas/catalog"
import type { FkAction } from "../schemas/custom-table"
import {
  NUMBER_INTEGER_LENGTH,
  type NumberType,
  type NumberingSettings,
  type NumberingSettingsInput,
} from "../schemas/numerator"
import type { SubscriptionEvent } from "../schemas/event-subscription"
import { toSnakeCase, type AttributeCase } from "../schemas/identity"
import type { LocalizedString } from "../schemas/localized-string"
import type { ExprForm, Span } from "../posting"
import type { MetadataKind } from "../schemas/metadata-kind"
import type { MetadataRef } from "../schemas/metadata-ref"
import { parsePublicRead, type PublicRead } from "../schemas/public-read"
import type { SaveMode } from "../schemas/save-mode"
import type { ObjectEvent } from "../schemas/object-events"
import type {
  AccessMapping,
  CustomAction,
  RightsCarrier,
} from "../schemas/rights"
import type { TabularSection } from "../schemas/tabular-section"
import type { DefaultValue, ValueType } from "../schemas/value-type"

/**
 * Хто призначає ключ і як пишуться рядки (спека П2 §5): довідник —
 * оптимістично з клієнта, документ і регістри — лише через сервер; у видів
 * без рядків даних патерну немає.
 */
export type WritePattern = "optimistic" | "server" | "none"

/**
 * Стандартний реквізит разом із фізичними фактами. Ці факти — частина моделі,
 * а не знання генератора: рендер наступних шарів про види не знає (спека §5).
 */
export interface StandardColumnDef {
  /** Канонічне camelCase-ім'я; стиль проєкту застосовує standardLogicalName. */
  logicalName: string
  /**
   * Ім'я прототипу. Для поліморфної колонки — основа пари
   * `<основа>_type` + `<основа>_id`.
   */
  physicalName: string
  type: ValueType | { raw: string }
  notNull: boolean
  /** SQL-вираз значення за замовчуванням. */
  default?: string
  /**
   * Типізоване значення за замовчуванням (скаляр метаданих): літерал SQL з
   * нього будує стадія 3 тим самим шляхом, що й для реквізиту, тож екранування
   * не дублюється в реєстрі. Взаємовиключне з `default`.
   */
  defaultValue?: DefaultValue
  /** Вираз CHECK колонки (без обгортки `CHECK (...)`). */
  check?: string
  primaryKey?: true
  /**
   * Ключ рядка-одинака: ключ без жодної частини — глобальна константа,
   * регістр без вимірів і періоду, підсумки регістра без вимірів. Колонка
   * існує лише в нескоупленій формі таблиці; у скоупленій рядок один на
   * значення скоупу, тож скоуп-колонка перебирає роль ключа цієї колонки
   * (PK чи UNIQUE), а сама вона (з її CHECK) не матеріалізується.
   */
  singleton?: true
  /**
   * Значення дає оболонка проведення, а не запит рухів (реєстратор, номер
   * рядка, активність), тож колонки немає в `RETURNS TABLE` запиту (спека §7).
   */
  filledByShell?: true
  indexed?: true
  unique?: true
  /**
   * Умова часткового унікального індексу колонки (без `WHERE`), у формі
   * `quoteIdent` — просте ім'я не квотується. Значення поза умовою (`NULL`
   * ім'я предвизначеного елемента) унікальності не підлягають.
   */
  partialUnique?: string
  /**
   * Ціль посилання; сама колонка має тип UUID. `users` — системний довідник
   * «Користувачі»: ціль — роль, а не ім'я, її резолвить компілятор. Цілі за
   * рівнем таблиці (її скоупом) теж резолвить компілятор: `member` —
   * довідник членства виду скоупу таблиці, у нескоупленій — «Користувачі»;
   * `rightsRoles` — довідник «Ролі» того самого рівня.
   */
  ref?:
    | "self"
    | "owningObject"
    | "owners"
    | "recorders"
    | "users"
    | "member"
    | "rightsRoles"
  /** Дія FK при видаленні цілі — лише там, де вона не типова. */
  onDelete?: FkAction
  /**
   * `whenMany` — пара лише за кількох цілей (як поліморфний Ref), `always` —
   * пара за будь-якої кількості цілей (реєстратор).
   */
  polymorphic?: "whenMany" | "always"
  /**
   * Колонка є лише там, де є ціль її `ref` (напр. «Користувачі»): без цілі
   * стадія 3 її не створює, і помилки немає — на відміну від авторства, що
   * вмикає сам застосунок (`trackAuthor`).
   */
  onlyWithTarget?: true
  /**
   * The column is left out of list reads and loaded with a single row, so a
   * large value does not travel with every list page.
   */
  load?: "lazy"
  /**
   * The byte limit of a command input value (UTF-8 bytes of its JSON wire
   * form); without it the default of the value type applies.
   */
  maxBytes?: number
  /** Код чи номер запису: цифри числа — ім'я, а не величина. */
  identifier?: true
  /**
   * The setting of the object that makes an empty or blank value a lack: a
   * command that leaves it is refused with `fill.required`. Present only while
   * the setting asks for a value. The database does not hold the rule, so the
   * column keeps its default.
   */
  requiredBy?: string
  title: LocalizedString
}

/**
 * Роль посилання у файлі — для індексу посилань і правил стадій. Перелік
 * відкритий: вирази конструктора рухів додадуть свої ролі.
 */
export type ReferenceRole =
  | "attribute.ref"
  /** Об'єкт джерела звіту (`sources[].object`). */
  | "report.source"
  /** Джерело звіту в ключі `fields[].from`. */
  | "report.fieldSource"
  /**
   * Вимір чи носій скоупу регістра у значенні `fields[].from`; вимір — і перше
   * ім'я `fields[].computed.of`.
   */
  | "report.dimension"
  /** Реквізит цілі попереднього кроку шляху у `fields[].from` і `computed.of`. */
  | "report.targetAttribute"
  /** `Ref` типу поля звіту, яке рахує код (`fields[].computed.type`). */
  | "report.computedRef"
  /** Джерело звіту в `source` показника. */
  | "report.measureSource"
  /** Ресурс регістра в `resource` показника. */
  | "report.resource"
  /** Поле звіту в `onlyBy` показника. */
  | "report.onlyBy"
  /** Показник звіту у формулі похідного. */
  | "report.formulaMeasure"
  /** Поле звіту в групі варіанта. */
  | "report.group"
  /** Поле звіту в листі відбору варіанта. */
  | "report.filter"
  /** Показник звіту в `measures` варіанта. */
  | "report.variantMeasure"
  /** Поле чи показник звіту в `order` варіанта. */
  | "report.order"
  /** Поле звіту серед швидких налаштувань варіанта (`screen`). */
  | "report.screen"
  /** Поле чи показник звіту в правилі оформлення варіанта (`format`). */
  | "report.format"
  | "attribute.allowedType"
  /** `defaultValue` одиночного `Ref` на перерахування — ім'я значення. */
  | "attribute.enumDefault"
  /** Реквізит цілі в `choice` реквізиту — ключ пари. */
  | "choice.attribute"
  /** Свій реквізит у `choice` реквізиту — значення пари. */
  | "choice.from"
  /** Джерело нового об'єкта в `basedOn`. */
  | "object.basedOn"
  /** Реквізит чи ТЧ у `events[].whenChanged`. */
  | "events.whenChanged"
  | "constant.ref"
  | "constant.allowedType"
  | "constant.enumDefault"
  | "catalog.owner"
  /** Спільний нумератор документа чи довідника (`numerator`). */
  | "object.numerator"
  /** Реквізит довідника в `membership.user`. */
  | "catalog.membershipUser"
  | "register.recorder"
  | "document.registerMovement"
  | "posting.register"
  | "posting.registerField"
  | "posting.docField"
  | "posting.rowField"
  | "posting.tabularSection"
  /** Реквізит свого рядка в `indexes` об'єкта чи його табличної частини. */
  | "index.attribute"
  /** Реквізит шапки в `search.fields` об'єкта. */
  | "search.field"
  | "posting.movementsBlock"
  | "customTable.foreignKey"
  | "customTable.foreignKeyTarget"
  | "customTable.column"
  | "customTable.pgEnum"
  | "customTable.scopeColumn"
  | "object.scope"
  | "scopeKind.root"
  /** Об'єкт чи роль у `project.selfSignUpAccepted` (прийняття самореєстрації). */
  | "selfSignUp.accepted"
  /** Об'єкт-джерело підписки на подію. */
  | "eventSubscription.source"
  /** Реквізит джерела в `whenChanged` підписки. */
  | "eventSubscription.whenChanged"
  /** Кастомна дія того самого об'єкта в `requires` кастомної дії. */
  | "customAction.requires"
  /** Власна колонка об'єкта в `effects.header` кастомної дії. */
  | "customAction.header"
  /**
   * Носій прав: власний реквізит об'єкта чи перший крок шляху
   * (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»).
   */
  | "rights.carrier"
  /** Другий крок шляху носія — реквізит цілі першого кроку. */
  | "rights.carrierPath"
  /** Вимір доступу проєкту в `access[].dimension` об'єкта. */
  | "access.dimension"
  /** Носій мапінгу `access`: реквізит об'єкта чи перший крок шляху. */
  | "access.attribute"
  /** Довідник значень виміру доступу (`accessDimensions[].target`). */
  | "dimension.target"
  /** Об'єкт зв'язку виміру (`values.relation.object`). */
  | "dimension.relationObject"
  /** Поле об'єкта зв'язку виміру (`values.relation.subject`/`value`). */
  | "dimension.relationField"
  /** Прийнята таблиця джерела членства чи призначень (`table`). */
  | "source.table"
  /** Колонка таблиці джерела в `columns` джерела. */
  | "source.column"
  /** Вид скоупу джерела: `scopeKind` членства, `assignedOn.scopeKind` призначень. */
  | "source.scopeKind"
  /** Контейнер рівня джерела призначень (`assignedOn.container`). */
  | "source.container"
  /** Прийнята таблиця ролей джерела призначень (`columns.role.references`). */
  | "source.roleTable"
  /** Набір прав у `include` набору чи ролі. */
  | "rights.include"
  /** Вид скоупу рівня ролі (`assignedOn.scopeKind`). */
  | "role.scopeKind"
  /** Контейнер рівня ролі (`assignedOn.container`). */
  | "role.container"
  /** Джерело призначень у `sourceKeys[].source` ролі. */
  | "role.sourceKey"
  /** Об'єкт у переліку `objects` гранту чи `deny`. */
  | "grant.object"
  /** Вимір доступу проєкту в обсязі гранту (`extent.dimension`). */
  | "grant.dimension"
  /**
   * Кастомна дія єдиного об'єкта гранту в `actions`
   * (`docs/architecture/rights.md` «Набори, ролі, дельта»).
   */
  | "grant.customAction"
  /** Реквізит шапки в елементі `field` форми (`presentation.form`). */
  | "presentation.field"
  /** Таблична частина в елементі `table` форми. */
  | "presentation.table"
  /** Колонка ТЧ в елементі `column` форми: контекст ТЧ — `section`. */
  | "presentation.column"
  /** Реквізит шапки в `visibleWhen` елемента форми чи варіанта списку. */
  | "presentation.visibleWhen"
  /** Реквізит шапки в `columns` списку чи варіанта. */
  | "presentation.listColumn"
  /** Реквізит шапки в `filterFields` списку. */
  | "presentation.filterField"
  /** Реквізит шапки в `sort` списку чи варіанта. */
  | "presentation.sort"
  /** Реквізит шапки в `groupBy` списку чи варіанта. */
  | "presentation.groupBy"
  /** Кастомна дія команди інтерфейсу — `action`. */
  | "presentation.commandAction"
  /** Дія, яку вимагає команда з обробником — `requires`. */
  | "presentation.commandRequires"
  /** Реквізит-посилання пов'язаного списку в об'єкті `relatedList.object`. */
  | "presentation.relatedAttribute"
  /** Об'єкт пов'язаного списку. */
  | "presentation.relatedObject"
  /** Звіт в елементі `report` форми. */
  | "presentation.report"
  /** Поле звіту, яке елемент `report` закріплює записом форми. */
  | "presentation.reportField"
  /** Варіант, з яким відкривається звіт елемента `report`. */
  | "presentation.reportVariant"
  /** Компонент інтерфейсу в елементі `component` форми. */
  | "presentation.component"
  /** Об'єкт елемента підсистеми (`object` і `command`). */
  | "subsystem.object"
  /** Вкладена підсистема. */
  | "subsystem.nested"
  /** Об'єкт запиту читання компонента інтерфейсу. */
  | "component.readQuery"
  /** Реквізит-ключ запиту читання в його об'єкті. */
  | "component.keyAttribute"
  /** `Ref` параметра компонента інтерфейсу. */
  | "component.parameterRef"
  /** `defaultValue` `Ref`-параметра на перерахування — ім'я значення. */
  | "component.parameterEnumDefault"

export interface FoundReference {
  /** JSON Pointer (RFC 6901) на місце посилання у файлі. */
  pointer: string
  ref: MetadataRef
  role: ReferenceRole
  /**
   * Ціль лежить у поліморфній парі `_type`/`_id`, тож мітка виду цілі живе в
   * даних. Обчислюється з того самого джерела, що й фізична пара:
   * `allowedTypes` поля виду 1С чи `polymorphic` стандартної колонки, — тож
   * компілятор читає факт звідси, а не з переліку ролей, і новий вид з парою
   * не випаде мовчки. Пара завжди й `polymorphic`.
   */
  pair: boolean
  /**
   * Логічний факт: посилання — один із кількох видів цілі (`allowedTypes`,
   * зокрема колонки прийнятої таблиці, чи активний `polymorphic` стандартної
   * колонки). Ширший за `pair`: колонка прийнятої таблиці пари ще не має, але
   * стане нею при промоції таблиці, тож мітка її цілі мусить уціліти.
   */
  polymorphic: boolean
}

/**
 * Посилання на колонку за логічним іменем. Ціль — колонка самого об'єкта
 * або, з `owner`, колонка іншого об'єкта (стандартний реквізит виду теж).
 * Стадія 2 резолвить ім'я в id елемента, тож перейменування колонки чи
 * реквізиту цілі бачить індекс посилань, а не друге прочитання імені.
 */
export interface FoundElementReference {
  /** JSON Pointer (RFC 6901) на рядок з іменем. */
  pointer: string
  name: string
  /**
   * Об'єкт, чию колонку названо; немає — власна колонка. `"users"` —
   * довідник «Користувачі»: його знає лише стадія 2 (за роллю, не за іменем),
   * тож ціль стандартного `ref: "users"` вона й підставляє.
   */
  owner?: MetadataRef | "users"
  /**
   * Шлях посилань від власника до того, чию колонку названо: кожне ім'я —
   * поле попередньої цілі з єдиною ціллю далі. Файл, що називає ім'я, цілей не
   * знає — вони в інших файлах, тож кроки робить стадія 2. Крок без однієї цілі
   * звітує правило, що володіє полем.
   */
  through?: readonly string[]
  /**
   * Контекст табличної частини: ім'я — колонка цієї ТЧ власника, а не
   * реквізит шапки. Одне загальне розширення стандарту, а не окремий
   * розв'язувач: колонка ТЧ лежить в іншій таблиці імен, ніж шапка.
   * Читається лише з `model`: таблиця колонок фізичних ролей ТЧ не знає.
   */
  section?: string
  /**
   * Ім'я називає не реквізит шапки, а інший іменований елемент власника зі
   * спільного простору імен: `tabularSection` — ТЧ, `customAction` — кастомну
   * дію. Невідоме ім'я дії без `required` не звітується тут: слово словника
   * виду — не посилання, а помилку імені дії звітує перевірка інтерфейсу
   * компілятора. `tabularSection` читається лише з `model`.
   */
  of?: "tabularSection" | "customAction"
  /**
   * Ім'я мусить існувати: невідоме — `reference.unresolved`. Без прапорця
   * невідоме ім'я звітує правило, що володіє полем (`rights.*`), чи вид, що
   * описує фізику сам (`declared`); подання такого правила не має.
   */
  required?: true | "report.field-unknown"
  /**
   * Ім'я називає елемент моделі — поле шапки, ТЧ чи колонку рядка — за
   * таблицею імен над просторами імен об'єкта (поліморфна пара й стандартна
   * ТЧ — теж елементи), а не фізичну колонку. Без прапорця — таблиця
   * колонок фізичних ролей (ключі, індекси, FK); їх перехід на ту саму
   * таблицю — #906.
   */
  model?: true
  /**
   * Ім'я називає елемент однієї з колекцій власника; таблиця власникові не
   * потрібна (сам звіт її не має). Колекції, якої у виду немає, ім'я не
   * судить: непридатний вид цілі звітує правило, що володіє посиланням на неї.
   */
  among?: {
    collections: readonly string[]
    /**
     * Дозволено й носій скоупу власника; його логічне ім'я — ім'я виду скоупу.
     * `refused` — шлях через нього відхиляє `report.path-length`.
     */
    scopeCarrier?: true | "refused"
    /** Стандартні елементи власника за іменем: їхні `id` похідні, у файлі їх немає. */
    standard?: readonly string[]
    /** Код діагностики невідомого імені. */
    unknown: "report.name-unknown" | "report.field-unknown"
  }
  /**
   * Токен імені в тексті за `pointer`; немає — ім'ям є весь рядок (чи ключ).
   * Значення під ключем-посиланням несе проміжок завжди: pointer у них один,
   * і без нього каскад не відрізнив би значення від ключа.
   */
  span?: Span
  role: ReferenceRole
}

/** Формула над іменами в рядку файлу. */
export interface FoundFormula {
  /** JSON Pointer (RFC 6901) на рядок формули. */
  pointer: string
  text: string
  /** Форми, які дозволяє споживач розбору. */
  forms: ReadonlySet<ExprForm>
}

/**
 * Посилання з файлу об'єкта на іменований елемент проєкту: вид
 * скоупу, вимір доступу, джерело. Ціль — за іменем у колекції проєкту; імена
 * елементів проєкту унікальні в усіх колекціях, тож колекція лише звужує
 * пошук, а не робить ім'я однозначним.
 */
export interface FoundProjectReference {
  /** JSON Pointer (RFC 6901) на рядок з іменем. */
  pointer: string
  name: string
  collection:
    | "scopeKinds"
    | "accessDimensions"
    | "membershipSources"
    | "assignmentSources"
  role: ReferenceRole
}

/** Вкладений елемент з власним `id` у файлі виду. */
export interface IdentifiedElement {
  /** JSON Pointer (RFC 6901) на елемент. */
  pointer: string
  element: Record<string, unknown>
}

export type VirtualTableKind =
  | "balance"
  | "balanceAndTurnovers"
  | "turnovers"
  | "turnoversByPeriod"
  | "sliceLast"

/**
 * Періодичність таблиці `turnoversByPeriod`: рядок на день, місяць, квартал чи
 * рік у поясі проєкту або на день і реєстратор. Значення одиниць часу — слова
 * `date_trunc`, тож тіло функції бере параметр як є.
 */
export const TURNOVER_PERIODICITIES = [
  "day",
  "month",
  "quarter",
  "year",
  "recorder",
] as const

export type TurnoverPeriodicity = (typeof TURNOVER_PERIODICITIES)[number]

/**
 * Ключі таблиць регістра (спека П2 §7, «Ключі й індекси регістрів»): факт
 * виду, тож стадія 3 будує ключі за ним, а не за назвою виду.
 */
export interface RegisterKeySpec {
  /**
   * PK таблиці рухів: `recorder` — `(recorder_type, recorder_id, line_number)`,
   * бо оболонка переписує рухи за реєстратором; `none` — PK немає: ключ запису
   * допускає `NULL` у вимірі, а PK його не допускає.
   */
  movementsPrimaryKey: "recorder" | "none"
  /**
   * `UNIQUE NULLS NOT DISTINCT (носій скоупу, виміри…, period)` — ключ запису:
   * необов'язковий вимір може бути `NULL`, і два порожні значення — той самий
   * ключ.
   */
  recordKeyUnique: boolean
  /**
   * Ключ запису закінчує пара реєстратора: період — момент документа, і два
   * документи одного моменту мають кожен свій запис. Тоді ж віртуальна таблиця
   * зрізу приймає документ межею.
   */
  recordKeyRecorder?: true
  /**
   * Чим є основна таблиця для читання: `records` — самі записи (незалежний
   * регістр відомостей), `movements` — рухи реєстраторів (регістр накопичення
   * й регістр відомостей, підлеглий реєстратору).
   */
  source: "records" | "movements"
  /**
   * Індекси рухів `(носій, виміри…, period, recorder_type, recorder_id)` і
   * `(носій, period)` — для залишків за ключем і оборотів за період; регістру
   * відомостей їх дає ключ запису, а оборотів у нього немає. Індекс за
   * вимірами закінчується реєстратором, бо межа `balance` з реєстратором
   * читає за впорядкованою трійкою (period, тип, id).
   */
  movementIndexes: boolean
  /** Таблиця поточних підсумків `<регістр>_totals`. */
  totals: boolean
  /**
   * Таблиця місячних оборотів `<регістр>_turnovers_month`; `split` — на
   * ресурс пара прихід/витрата (регістр залишків), інакше одне значення
   * (оборотний регістр). Немає — регістр обороти не веде.
   */
  turnoversMonth?: { split: boolean }
  /**
   * Ресурси сумуються (регістр накопичення): кожен рух дає значення кожного
   * ресурсу, і `NULL` його не заступить. Ресурс регістра відомостей —
   * значення, тож обов'язковий лише `required`.
   */
  additiveResources: boolean
  /** Віртуальні таблиці регістра для читання (спека §7), у порядку контракту. */
  virtualTables: readonly VirtualTableKind[]
}

/**
 * Призначення нумератора об'єкту без розв'язання
 * (`docs/architecture/numbering.md` «Нумератор і призначення»): власний —
 * налаштування з типовими значеннями виду, спільний — посилання на об'єкт
 * `Numerator`, яке розв'язує стадія посилань, чи немає. Ефективний нумератор
 * (`EffectiveNumbering`) будує компілятор один раз і подає тим, хто читає тип.
 */
export type NumberingAssignment =
  | { form: "own"; settings: NumberingSettings }
  | { form: "shared"; ref: MetadataRef }
  | { form: "none" }

/**
 * Розв'язаний нумератор об'єкта: налаштування та id — ключ лічильника й
 * реєстру (id об'єкта для неявного нумератора, id `Numerator` для спільного).
 */
export interface EffectiveNumbering extends NumberingSettings {
  numeratorId: string
}

/**
 * Підписка на подію (спека промоції §9.3) у формі для стадій: джерела з
 * pointer на місце у файлі, таблиця провайдера — розібраною парою.
 */
export interface SubscriptionSpec {
  sources: (
    | { pointer: string; ref: MetadataRef }
    | { pointer: string; providerTable: { schema: string; table: string } }
  )[]
  event: SubscriptionEvent
  /** Логічні імена (колонки пресету — для таблиці провайдера), у порядку файлу. */
  whenChanged?: readonly string[]
  handler: { schema?: string; name: string }
}

/**
 * Роль системного довідника прав (`docs/architecture/rights-administration.md`
 * «Системні об'єкти прав»).
 */
export type RightsSystemCatalog = "rightsRoles" | "roleAssignments"

/**
 * Форма коду, яку вимагає роль довідника (Р-B2-1): поля налаштувань довідника,
 * яким роль не дозволяє бути іншими, і CHECK стандартної колонки `code`.
 */
export interface RoleCodeForm {
  numberType: NumberType
  numberLength: number
  autonumber: boolean
  unique: boolean
  /** Вираз CHECK колонки `code` (без обгортки `CHECK (...)`). */
  check: string
}

/**
 * Колонки, яких грант ролі команд не дає (Р-B2-3): логічні канонічні імена
 * стандартних колонок, окремо для INSERT і UPDATE.
 */
export interface RoleFixedColumns {
  insert: readonly string[]
  update: readonly string[]
}

/** The grant that roles of the everyUser level must give on the object. */
export interface RoleEveryUserGrant {
  actions: readonly StandardAction[]
  extent: "own"
}

/**
 * Читання опублікованих рядків (Р-B2-5): колонка стану й логічні імена колонок,
 * які бачить гість; решта колонок гостю закрита.
 */
export interface RolePublishedRead {
  stateColumn: string
  /** Значення стану, яке читають (одне джерело з `RoleLanguageState`). */
  publishedState: string
  guestColumns: readonly string[]
}

/**
 * Передвизначений рядок, який платформа засіває з поля проєкту (Р-B2-7):
 * `predefinedName` — стала мітка ролі, `projectField` — поле `project.meta.json`
 * з кодом рядка.
 */
export interface RolePredefinedSeed {
  predefinedName: string
  projectField: "primaryDataLanguage"
}

/**
 * Стан мови (Р-B2-4): колонки стану й основної мови, значення стану й дозволені
 * переходи (`from` → `to`); решта пар відмовляє тригер.
 */
export interface RoleLanguageState {
  stateColumn: string
  primaryColumn: string
  codeColumn: string
  states: readonly string[]
  /** Стан, у якому вставляють не основну мову. */
  insertState: string
  /** Опублікований стан: лише в ньому основна мова й читання гостем. */
  publishedState: string
  transitions: readonly { from: string; to: string }[]
}

/**
 * Тіло JSON з версією формату, яка не знижується: логічне ім'я колонки й ключ
 * версії в тілі. Нижчу версію відмовляє тригер.
 */
export interface RoleBodyFormat {
  bodyColumn: string
  formatKey: string
}

/**
 * Стандартна таблична частина, яку дає вид (дельта «Ролей»): її колонки йдуть
 * після стандартних колонок рядка ТЧ, а таблиця — `<таблиця об'єкта>_<суфікс>`,
 * id — `<objectId>#<logicalName>`, бо у файлі її немає.
 */
export interface StandardTabularSectionDef {
  logicalName: string
  physicalSuffix: string
  columns: () => StandardColumnDef[]
  title: LocalizedString
}

/**
 * Форма ядра команд: `object` — один рядок з версією й табличними частинами
 * (довідник, документ), `recordSet` — набір записів за ключем (незалежний
 * регістр відомостей).
 */
export type CommandKernel = "object" | "recordSet"

export interface KindDefinition {
  kind: MetadataKind
  /** Тека виду в `metadata/` (спека §3). */
  dir: string
  schema: z.ZodType
  /** Порядок ключів верхнього рівня для канонічного форматера. */
  keyOrder: readonly string[]
  referenceable: boolean
  writePattern: WritePattern
  /**
   * Вид може мати умовний `publicRead` (колонка `published`, спека публічної
   * частини §5.1): лише той, чию шапку не тримає незмінність проведення
   * (`docs/architecture/posting.md` «Ядро документа»). Обов'язковий, без
   * значення за замовчуванням, щоб новий вид вирішив це свідомо.
   */
  conditionalPublicRead: boolean
  /**
   * Standard actions of the object, a function of its settings (rights
   * contract): the vocabulary, requirements and effects are kind facts.
   */
  actions(obj: unknown): readonly KindAction[]
  /** Extent forms a rights grant on this kind may use; empty — no contract. */
  rightsExtents: readonly RightsExtentForm[]
  /** The object can hold the rights container flag (rights contract). */
  rightsContainer?: true
  /** The object can bind to a rights container (rights contract). */
  rightsBinding?: true
  /** The object can be the value catalog of a project access dimension. */
  accessDimensionTarget?: true
  /**
   * The object declares rights (`docs/architecture/rights.md` «Набори, ролі,
   * дельта»): a rights set or a role. Only a set can be included; every
   * declaration needs the users catalog.
   */
  rightsDeclaration?: "set" | "role"
  /**
   * The object declares a part of the interface that is not the presentation
   * of an object: an interface component or a subsystem.
   */
  interfaceDeclaration?: "component" | "subsystem"
  /**
   * Форма ядра, яким об'єкт пише роль команд (`docs/architecture/rights.md`
   * «Політики запису й ядро команди»), — функція від даних об'єкта: чи є ядро,
   * вирішує не лише вид. Є ядро — таблиці отримують поколонкові
   * `INSERT`/`UPDATE` і `DELETE`; немає — роль команд лише читає, а рухи
   * регістрів пише проведення (`docs/architecture/posting.md` «Привілейований
   * шлях»). Самі `actions` ознакою не є: дії з DML має й константа, а ядра не
   * має.
   */
  commandKernel?(obj: unknown): CommandKernel | undefined
  /**
   * Порядок списку, який свого не оголосив: логічне ім'я стандартної колонки
   * виду, яку індексує вид, бо сторінка читає за індексом. Без факту — за
   * головним реквізитом (`mainAttribute`), без нього — за ключем.
   */
  listOrder?: { column: string; direction: "asc" | "desc" }
  materializes: "table" | "enumType" | "none"
  /**
   * Що приймає `<Ім'я>.sql` об'єкта (спека П2 §3, «Дослівний SQL»):
   * `closed` — модуль виду 1С, лише закриті форми (функції в закритій
   * оболонці без перевантажень, блоки запиту рухів); `debt` — прийнятий
   * об'єкт, що описує фізику сам: дослівний SQL у ньому — борг, класи не
   * звужено. Обов'язковий у кожного виду, щоб новий вид не отримав відкритий
   * модуль мовчки.
   */
  sqlModule: "closed" | "debt"
  /**
   * Політика скоупу виду: `required` — об'єкт має вказати вид скоупу або
   * `none`, `noneOnly` — допустиме лише `none`, `absent` — поля немає.
   */
  scope: "required" | "noneOnly" | "absent"
  /**
   * Фізичну форму файл описує як є (спека §4): прийнята таблиця й енам-тип
   * нічого не виводять із виду, тож стадія 3 бере їх з опису.
   */
  declared: boolean
  /**
   * Таблиці виду тримають дані споживача, якими користуються й застосунки
   * поза платформою (платформна спека §6.6): заповнення `NULL` перед
   * `NOT NULL` на них потребує дозволу.
   */
  consumerData?: true
  /**
   * `false` — фізичного імені у виду немає: ні таблиці, ні тригера,
   * ні мітки в даних, бо в даних об'єкт називає його UUID. Тоді поля немає
   * і в схемі, стадія 2 його не вимагає, а `fix` не призначає.
   */
  physicalName?: false
  /**
   * Вид має мітку виду (`kindLabel`): вона відрізняє поліморфні пари й
   * ідентифікує об'єкт у контракті прав. Для прийнятої таблиці мітка
   * очікується лише з єдиним uuid-ключем (`expectsKindLabel`).
   */
  kindLabel?: true
  /**
   * Поля з дочірніми елементами, що стають колонками основної таблиці, — у
   * порядку колонок (спека §8.1). Разом із табличними частинами вони ділять
   * простір імен об'єкта.
   */
  columnFields: readonly string[]
  /**
   * Значення виду — елементи з ідентичністю (id, physicalName), а не голі
   * мітки: вони мають власний простір імен, але колонок не дають.
   */
  valueElements: boolean
  /**
   * Поля з елементами, що мають `id`, `name` і `physicalName`-мітку, але не
   * дають колонок (предвизначені елементи довідника, мітка — значення
   * `predefined_name`): власний простір імен і для імен, і для міток, `id`
   * перевіряється глобально.
   */
  namedElementFields?: readonly string[]
  /**
   * Поля з елементами, що мають лише `id` і `name`, без `physicalName`
   * (кастомні дії, `docs/architecture/rights.md` «Словник дій і граф вимог»):
   * у даних елемент називає його UUID, тож фізичної мітки немає. `id`
   * перевіряється глобально, ім'я ділить простір імен об'єкта з реквізитами й
   * ТЧ і пишеться в camelCase незалежно від стилю проєкту — як слова словника
   * дій.
   */
  idElementFields?: readonly string[]
  /**
   * Види, що можуть бути власником об'єкта цього виду (`owners`). Є лише у
   * видів із підпорядкуванням власнику: як у 1С, власник довідника — довідник.
   */
  ownerKinds?: readonly MetadataKind[]
  /**
   * Обов'язковість реквізитів перевіряється при проведенні, а не при записі:
   * чернетка документа може бути неповною. Для виду `required` не дає
   * `NOT NULL` — шапка отримує CHECK `NOT posted OR …`, рядки ТЧ лише
   * контракт оболонки.
   */
  requiredOnPost?: true
  /**
   * Вид приймає складені індекси `indexes` (свої й табличних частин): поле є
   * в схемі лише там, де є цей факт, а компілятор читає його звідси.
   */
  compositeIndexes?: true
  /**
   * Складені індекси, які дає сам вид; лише разом із `compositeIndexes`. Форма
   * та сама, що в `indexes` автора, з логічними іменами стандартних колонок.
   */
  standardIndexes?(obj: unknown): CompositeIndexes
  /**
   * Вид приймає `search` (спека П2 §5, «Поля пошуку»): поле є в схемі лише
   * там, де є цей факт. Без `search.fields` шукають за головним реквізитом
   * (`mainAttribute`) і за `searchBeside`; немає їх — лише оголошені поля.
   */
  search?: true
  /**
   * Standard attributes a person also searches by, beside the main one: logical
   * names of those the object has.
   */
  searchBeside?(obj: unknown): readonly string[]
  /**
   * Object of a searchable kind that has no search all the same: neither the
   * default fields nor a normalised column and index.
   */
  searchDisabled?(obj: unknown): boolean
  /**
   * Головний реквізит об'єкта (спека звітів §5.5): логічне ім'я стандартного
   * реквізиту, яким показується посилання на нього; `undefined` — об'єкт
   * такого реквізиту не має. Один факт для каталогу рантайму й типового пошуку.
   */
  mainAttribute?(obj: unknown): string | undefined
  /**
   * Типовий режим збереження картки виду (спека П2 §5): поле `saveMode` є в
   * схемі лише там, де є цей факт. Вид без факту режиму не має, а об'єкт
   * без поля й без факту виду — `explicit` (`effectiveSaveMode`).
   */
  saveMode?: SaveMode
  /**
   * Вид приймає `presentation` (спека UI-1 §5.1): поле є в схемі лише там,
   * де є цей факт, а реквізити шапки виду несуть ознаки `offerToUser` і
   * `filledByCode`.
   */
  presentation?: true
  /**
   * Ім'я іконки об'єкта, який власної не оголошує (`presentation.icon`).
   * Обов'язкове рівно у видів з фактом `presentation`.
   */
  defaultIcon?: string
  /**
   * Вкладені елементи з власним `id` (спека UI-1 §5.1): вказівник і сам
   * елемент у сирому JSON, тож перелік читають і стадія 2, і `fix` — на
   * файлі, що ще не пройшов схему. Немає — вид таких елементів не має.
   */
  identifiedElements?(obj: unknown): IdentifiedElement[]
  /**
   * Вид приймає `trackAuthor` (авторство `createdBy`/`updatedBy` на
   * «Користувачі»): поле є в схемі лише там, де є цей факт, а компілятор
   * читає його звідси.
   */
  authorTracking?: true
  /**
   * RLS таблиць виду (спека П2 §8.3): `enabled` — дані застосунку за
   * замовчуванням закриті, доступ відкривають політики; `declared` — прийнята
   * таблиця задає його полем файлу, бо описана фізично повністю; `none` — у
   * виду немає таблиці. Поле обов'язкове: новий вид із таблицею, що забув
   * факт, інакше тихо лишився б без RLS.
   */
  rowLevelSecurity: "enabled" | "declared" | "none"
  /** Стандартні колонки основної таблиці для розібраного файлу виду. */
  standardColumns(
    obj: unknown,
    numbering: EffectiveNumbering | undefined
  ): StandardColumnDef[]
  /**
   * Стандартні колонки рядка табличної частини. Є лише у видів, яким
   * дозволені ТЧ, тож його наявність і є цим дозволом.
   */
  tabularSectionColumns?(obj: unknown): StandardColumnDef[]
  /**
   * Стандартні табличні частини об'єкта — не з файлу, а з його налаштувань.
   * Немає — таких у виду не буває.
   */
  standardTabularSections?(obj: unknown): StandardTabularSectionDef[]
  /**
   * Об'єкт — системний довідник прав
   * (`docs/architecture/rights-administration.md` «Системні об'єкти прав»);
   * `undefined` — ні. Єдине джерело цього факту для контракту прав, селекторів
   * і правила рівня.
   */
  rightsSystem?(obj: unknown): RightsSystemCatalog | undefined
  references(obj: unknown): FoundReference[]
  /**
   * Посилання на колонки за логічним іменем: ключі, індекси й FK прийнятої
   * таблиці, `effects.header` кастомних дій. Невідоме ім'я звітує стадія 2
   * лише у виду, що описує фізику сам (`declared`); для решти — правило, що
   * володіє полем.
   */
  elementReferences?(obj: unknown): FoundElementReference[]
  /**
   * Формули файлу: канонічна форма бере їх деревом з `id` замість імен, а не
   * текстом. Імена всередині — `elementReferences` з проміжком.
   */
  formulas?(obj: unknown): FoundFormula[]
  /**
   * The object is a report over register sources: it has no table, the report
   * checks of the compiler judge its declaration, and its `scope` chooses who
   * reads it rather than where its rows live.
   */
  report?: true
  /**
   * Посилання на іменовані елементи проєкту за логічним іменем (`access`):
   * стадія 2 резолвить їх у id елемента, тож перейменування виміру бачить
   * індекс. Невідоме ім'я звітує правило поля (`rights.*`).
   */
  projectReferences?(obj: unknown): FoundProjectReference[]
  /** Ключі таблиць регістра; є лише у видів-регістрів. */
  registerKeys?(obj: unknown): RegisterKeySpec
  /**
   * Об'єкт — глобальний корінь виду скоупу (спека П2 §6): сам без скоупу, а
   * посилання на нього не перетинають видів. Немає — таких об'єктів у виду
   * немає.
   */
  globalRoot?(obj: unknown): boolean
  /**
   * Об'єкт — довідник ролі `languages` (Р-B2-1): за цим фактом, а не за іменем
   * ролі, правила Р-B2-2, засів, B3 і B4 знаходять «Мови».
   */
  languagesCatalog?(obj: unknown): boolean
  /**
   * Рядки об'єкта не позначаються на видалення (ADR-0115): той самий факт ролі,
   * що дає CHECK `NOT deletion_mark`.
   */
  notMarked?(obj: unknown): boolean
  /** Рядки об'єкта тримає провізія, а не команди. */
  provisioned?(obj: unknown): boolean
  /** Скоуп, який вимагає роль довідника; `undefined` — роль не вимагає. */
  requiredScope?(obj: unknown): "none" | undefined
  /** Форма коду, яку вимагає роль; `undefined` — роль її не вимагає. */
  codeForm?(obj: unknown): RoleCodeForm | undefined
  /** Колонки поза грантами ролі команд (Р-B2-3). */
  fixedColumns?(obj: unknown): RoleFixedColumns | undefined
  /**
   * Row owners the role fixes, replacing `ownership` of the file: logical names
   * of standard columns; `undefined` — the role fixes none.
   */
  roleOwnership?(obj: unknown): readonly string[] | undefined
  /**
   * The only extent forms a grant on the object may use, narrowing
   * `rightsExtents` of the kind; `undefined` — the role does not narrow them.
   */
  roleExtents?(obj: unknown): readonly RightsExtentForm[] | undefined
  /** The system role of the object; `undefined` — an ordinary object. */
  catalogRole?(obj: unknown): CatalogRoleName | undefined
  /** Рядки закриті для запиту з `act`: агент їх не читає й не пише. */
  closedToAct?(obj: unknown): boolean
  /**
   * Рядки роль дозволяє стирати дією `delete`: без факту команда їх лише
   * позначає.
   */
  erasable?(obj: unknown): boolean
  /** Версія формату тіла, яку тримає тригер. */
  bodyFormat?(obj: unknown): RoleBodyFormat | undefined
  /** The project may have at most one catalog with this role. */
  roleOncePerProject?(obj: unknown): boolean
  /**
   * The grant that roles of the everyUser level must give on the object;
   * `undefined` — the role demands none.
   */
  roleEveryUserGrant?(obj: unknown): RoleEveryUserGrant | undefined
  /**
   * The only top-level keys the object file may carry; `undefined` — every key
   * of the kind schema. Other metadata may refer to an object with such a list
   * only from grants, `selfSignUpAccepted` and subsystem items.
   */
  allowedFileKeys?(obj: unknown): readonly string[] | undefined
  /** Читання опублікованих рядків гостем, користувачем і ролью команд (Р-B2-5). */
  publishedRead?(obj: unknown): RolePublishedRead | undefined
  /** Передвизначений рядок, який засіває apply (Р-B2-7). */
  predefinedSeed?(obj: unknown): RolePredefinedSeed | undefined
  /** Стан і переходи мови для тригера (Р-B2-4). */
  languageState?(obj: unknown): RoleLanguageState | undefined
  /**
   * Призначення нумератора без розв'язання (нумерація «Нумератор і
   * призначення»); немає факту — вид номера чи коду не має.
   */
  numbering?(obj: unknown): NumberingAssignment
  /**
   * Об'єкт — нумератор: його налаштування розв'язані. Є лише у виду
   * `Numerator`; за цим фактом, а не за іменем виду, ціль `numerator` визнають
   * нумератором.
   */
  numeratorSettings?(obj: unknown): NumberingSettings
  /** Об'єкт має системну роль: спільного нумератора йому не призначають. */
  systemRole?(obj: unknown): boolean
  /** Канонічне логічне ім'я стандартної колонки номера; є разом з `numbering`. */
  numberingColumn?: "number" | "code"
  /**
   * Стандартна колонка дати, за якою рахується період номера; є у виду, що має
   * дату (документ). Довідник дати не має, тож періодичність йому не
   * призначають.
   */
  numberingDateColumn?: "date"
  /** Підписка на подію; є лише у виду підписок. */
  subscription?(obj: unknown): SubscriptionSpec
}

/**
 * Логічне ім'я стандартного реквізиту в стилі проєкту (спека §3, М16). Ключ
 * `ref` однаковий в обох стилях, решта в snake_case — пряма зміна регістру.
 */
export function standardLogicalName(
  def: Pick<StandardColumnDef, "logicalName">,
  style: AttributeCase
): string {
  if (style === "camelCase" || def.logicalName === "ref") return def.logicalName
  return toSnakeCase(def.logicalName)
}

/** Спільна шапка файлу завжди йде першою, щоб файли всіх видів читалися однаково. */
const HEADER_KEY_ORDER = [
  "$schema",
  "id",
  "kind",
  "name",
  "physicalName",
  "kindLabel",
  "schema",
  "scope",
  "title",
  "description",
] as const

/**
 * Порядок ключів — шапка, далі решта полів у порядку оголошення в схемі виду:
 * так порядок форматера не може розійтися зі схемою.
 */
export function keyOrderOf(schema: z.ZodObject): readonly string[] {
  const header: readonly string[] = HEADER_KEY_ORDER
  const keys = Object.keys(schema.shape)
  // У виду може не бути частини шапки (PgEnum без `scope`).
  return [
    ...header.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !header.includes(key)),
  ]
}

// --- Будівельні блоки стандартних колонок ---------------------------------

export function keyColumn(withDefault: boolean): StandardColumnDef {
  return {
    logicalName: "ref",
    physicalName: "id",
    type: { type: "UUID" },
    notNull: true,
    primaryKey: true,
    // Оптимістичний патерн: id дає клієнт, тож серверного DEFAULT немає.
    ...(withDefault ? { default: "gen_random_uuid()" } : {}),
    title: { uk: "Посилання", en: "Reference" },
  }
}

export function deletionMarkColumn(): StandardColumnDef {
  return {
    logicalName: "deletionMark",
    physicalName: "deletion_mark",
    type: { type: "Boolean" },
    notNull: true,
    default: "false",
    title: { uk: "Позначка видалення", en: "Deletion mark" },
  }
}

/**
 * Ознака публікації умовного `publicRead` (спека публічної частини §5.1):
 * стандартна колонка лише об'єкта з умовною формою. Значення за замовчуванням
 * `false` — новий рядок закритий, доки його не опублікує дія `publish`.
 */
export function publishedColumn(): StandardColumnDef {
  return {
    logicalName: "published",
    physicalName: "published",
    type: { type: "Boolean" },
    notNull: true,
    default: "false",
    title: { uk: "Опубліковано", en: "Published" },
  }
}

/**
 * Версія рядка для оптимістичної конкурентності. Збільшує її разом зі
 * службовою датою оновлення тригер механіки (`compiler/mechanics-units.ts`).
 * Іде одразу перед службовими датами.
 */
export function versionColumn(): StandardColumnDef {
  return {
    logicalName: "version",
    physicalName: "version",
    type: { type: "BigInt" },
    notNull: true,
    default: "1",
    title: { uk: "Версія", en: "Version" },
  }
}

export function serviceDateColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "createdAt",
      physicalName: "created_at",
      type: { type: "DateTime" },
      notNull: true,
      default: "now()",
      title: { uk: "Дата створення", en: "Created at" },
    },
    {
      logicalName: "updatedAt",
      physicalName: "updated_at",
      type: { type: "DateTime" },
      notNull: true,
      default: "now()",
      title: { uk: "Дата оновлення", en: "Updated at" },
    },
  ]
}

/**
 * Авторство (спека П2 §5): посилання на «Користувачі», а не на учасника —
 * автор лишається автором і після виходу з тенанта. Nullable, бо рядок може
 * записати й не користувач (міграція, провізія); під контекстом команди їх
 * примушує тригер авторства.
 */
export function authorColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "createdBy",
      physicalName: "created_by_id",
      type: { type: "UUID" },
      notNull: false,
      ref: "users",
      indexed: true,
      title: { uk: "Автор", en: "Created by" },
    },
    {
      logicalName: "updatedBy",
      physicalName: "updated_by_id",
      type: { type: "UUID" },
      notNull: false,
      ref: "users",
      indexed: true,
      title: { uk: "Автор зміни", en: "Updated by" },
    },
  ]
}

/**
 * Ознака проведення: коли й ким. Колонки не залежать від `trackAuthor` — їх
 * пише ядро `post`; `postedBy` без довідника користувачів не існує.
 */
export function postedColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "postedAt",
      physicalName: "posted_at",
      type: { type: "DateTime" },
      notNull: false,
      title: { uk: "Проведено", en: "Posted at" },
    },
    {
      logicalName: "postedBy",
      physicalName: "posted_by_id",
      type: { type: "UUID" },
      notNull: false,
      ref: "users",
      onlyWithTarget: true,
      indexed: true,
      title: { uk: "Провів", en: "Posted by" },
    },
  ]
}

/**
 * Налаштування неявного власного нумератора: поля `numbering` об'єкта поверх
 * типових значень його виду.
 */
export function ownNumbering(
  input: NumberingSettingsInput | undefined,
  defaults: NumberingSettings
): NumberingSettings {
  return {
    type: input?.numberType ?? defaults.type,
    length: input?.numberLength ?? defaults.length,
    periodicity: input?.numberPeriodicity ?? defaults.periodicity,
    unique: input?.unique ?? defaults.unique,
    autonumber: input?.autonumber ?? defaults.autonumber,
  }
}

/**
 * Номер чи код: рядок заданої довжини або ціле число. Число до 9 цифр —
 * `integer`, 10–18 — `bigint`: `integer` переповнився б раніше за перевірку
 * довжини, а лічильник — `bigint` (нумерація «Нумератор і призначення»).
 */
export function numberingType(kind: NumberType, length: number): ValueType {
  if (kind === "String") return { type: "String", length }
  return length <= NUMBER_INTEGER_LENGTH
    ? { type: "Integer" }
    : { type: "BigInt" }
}

/**
 * Окремого індексу на `period` немає: період входить в індекси рухів і в
 * ключ регістра (стадія 3 за `registerKeys`).
 */
export function periodColumn(): StandardColumnDef {
  return {
    logicalName: "period",
    physicalName: "period",
    type: { type: "DateTime" },
    notNull: true,
    title: { uk: "Період", en: "Period" },
  }
}

/**
 * Вид руху регістра залишків: прихід додає ресурс до залишку, витрата —
 * віднімає; тригер підсумків (T1) бере його з реєстру, а не літералом.
 */
export function movementTypeColumn(): StandardColumnDef {
  return {
    logicalName: "movementType",
    physicalName: "movement_type",
    type: { type: "Text" },
    notNull: true,
    check: "movement_type IN ('Receipt', 'Expense')",
    title: { uk: "Вид руху", en: "Movement type" },
  }
}

/**
 * Місяць обороту в похідній таблиці регістра: перший день місяця за поясом
 * проєкту (`truncatedPeriodExpression`), тож тип — `date`, а не момент.
 */
export function monthColumn(): StandardColumnDef {
  return {
    logicalName: "month",
    physicalName: "month",
    type: { type: "Date" },
    notNull: true,
    title: { uk: "Місяць", en: "Month" },
  }
}

/**
 * Ключ рядка-одинака: колонка, що може мати лише значення true. `unique` —
 * одинак як ключ запису поруч з іншим PK (підлеглий регістр відомостей).
 */
export function singletonColumn(
  role: "primaryKey" | "unique" = "primaryKey"
): StandardColumnDef {
  return {
    logicalName: "singleton",
    physicalName: "singleton",
    type: { type: "Boolean" },
    notNull: true,
    ...(role === "primaryKey" ? { primaryKey: true } : { unique: true }),
    singleton: true,
    default: "true",
    check: "singleton",
    title: { uk: "Одинак", en: "Singleton" },
  }
}

/**
 * Найраніший момент рухів реєстратора за день у `turnoversByPeriod`: рядок
 * таблиці — день, тож без моменту порядок документів одного дня був би за
 * uuid. Колонка лише результату: у таблицях регістра її немає.
 */
export function recorderMomentColumn(): StandardColumnDef {
  return {
    logicalName: "recorderMoment",
    physicalName: "recorder_moment",
    type: { type: "DateTime" },
    notNull: false,
    title: { uk: "Момент реєстратора", en: "Recorder moment" },
  }
}

/** Реєстратор, номер рядка й активність рухів — разом, як у 1С. */
export function recorderColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "recorder",
      physicalName: "recorder",
      type: { type: "UUID" },
      notNull: true,
      ref: "recorders",
      polymorphic: "always",
      filledByShell: true,
      title: { uk: "Реєстратор", en: "Recorder" },
    },
    // Номер рядка ТЧ — дані рядка; номер рядка рухів нумерує оболонка.
    { ...lineNumberColumn(), filledByShell: true },
    {
      logicalName: "active",
      physicalName: "active",
      type: { type: "Boolean" },
      notNull: true,
      default: "true",
      filledByShell: true,
      title: { uk: "Активність", en: "Active" },
    },
  ]
}

export function lineNumberColumn(): StandardColumnDef {
  return {
    logicalName: "lineNumber",
    physicalName: "line_number",
    type: { type: "Integer" },
    notNull: true,
    title: { uk: "Номер рядка", en: "Line number" },
  }
}

/** Рядок ТЧ живе й помирає разом із власником — звідси каскад. */
export function tabularRowColumns(keyDefault: boolean): StandardColumnDef[] {
  return [keyColumn(keyDefault), tabularParentColumn(), lineNumberColumn()]
}

/** Власник рядка ТЧ: генератори знаходять його колонку за цим визначенням. */
export function tabularParentColumn(): StandardColumnDef {
  return {
    logicalName: "parent",
    physicalName: "parent_id",
    type: { type: "UUID" },
    notNull: true,
    ref: "owningObject",
    onDelete: "cascade",
    indexed: true,
    title: { uk: "Власник рядка", en: "Owning object" },
  }
}

// --- Пошук посилань -------------------------------------------------------

/** Джерела `basedOn`: значенням реквізиту вони не стають. */
export const basedOnReferences = (obj: {
  basedOn?: readonly MetadataRef[] | undefined
}): FoundReference[] =>
  refListReferences(obj.basedOn ?? [], "/basedOn", "object.basedOn", false)

/**
 * Імена `whenChanged`: реквізит шапки чи пара `<ТЧ>.<реквізит>`. Обидві
 * частини пари мають один pointer, тож кожна несе свій проміжок, і
 * перейменування переписує лише свою. Невідоме ім'я звітує правило подій
 * (`events.when-changed`), а не `reference.unresolved`.
 */
export function objectEventReferences(obj: {
  events?: readonly ObjectEvent[] | undefined
}): FoundElementReference[] {
  return (obj.events ?? []).flatMap((entry, index) =>
    (entry.whenChanged ?? []).flatMap((path, at): FoundElementReference[] => {
      const place = {
        pointer: `/events/${index}/whenChanged/${at}`,
        model: true as const,
        role: "events.whenChanged" as const,
      }
      const dot = path.indexOf(".")
      if (dot === -1) return [{ ...place, name: path }]
      const section = path.slice(0, dot)
      return [
        {
          ...place,
          name: section,
          of: "tabularSection" as const,
          span: { start: 0, end: dot },
        },
        {
          ...place,
          name: path.slice(dot + 1),
          section,
          span: { start: dot + 1, end: path.length },
        },
      ]
    })
  )
}

/**
 * Колонки шапки, які пишуть кастомні дії (`effects.header`): посилання на
 * власні колонки об'єкта, тож перейменування реквізиту бачить індекс.
 */
export function customActionReferences(obj: {
  customActions: readonly CustomAction[]
}): FoundElementReference[] {
  return obj.customActions.flatMap((action, index) => {
    const { header } = action.effects
    if (header === undefined || header === "all") return []
    return header.map((name, at) => ({
      pointer: `/customActions/${index}/effects/header/${at}`,
      name,
      role: "customAction.header" as const,
    }))
  })
}

type ChoiceHolder = Pick<Attribute, "name" | "ref" | "choice">

/**
 * Обидва імена кожної пари `choice`: ключ — реквізит цілі, значення — свій
 * реквізит. Місце в них одне, тож значення несе проміжок на весь рядок: без
 * нього перейменування переписало б ключ замість значення. Лише ТЧ з файлу:
 * стандартна ТЧ оголошених реквізитів не має.
 */
export function choiceReferences(obj: {
  attributes: readonly ChoiceHolder[]
  tabularSections: readonly {
    name: string
    attributes: readonly ChoiceHolder[]
  }[]
}): FoundElementReference[] {
  const of = (
    attributes: readonly ChoiceHolder[],
    base: string,
    section?: string
  ): FoundElementReference[] => {
    const row =
      section === undefined
        ? undefined
        : new Set(attributes.map(({ name }) => name))
    return attributes.flatMap(({ ref, choice }, index) =>
      choiceConditions(choice, row).flatMap(({ attribute, from, header }) => {
        const place = {
          pointer: `${base}/attributes/${index}/choice/${attribute}`,
          required: true as const,
          model: true as const,
        }
        return [
          {
            ...place,
            name: attribute,
            // Без `ref` схема `choice` відхиляє.
            owner: ref!,
            role: "choice.attribute" as const,
          },
          {
            ...place,
            name: from,
            role: "choice.from" as const,
            span: { start: 0, end: from.length },
            ...(section === undefined || header === true ? {} : { section }),
          },
        ]
      })
    )
  }
  return [
    ...of(obj.attributes, ""),
    ...obj.tabularSections.flatMap(({ name, attributes }, index) =>
      of(attributes, `/tabularSections/${index}`, name)
    ),
  ]
}

/** Об'єкт, що несе носії прав: його реквізити й стандартні колонки виду. */
export interface CarrierHost {
  kind: MetadataRef["kind"]
  name: string
  /** Поля, що стають колонками: реквізити, а в регістра — ще виміри й ресурси. */
  attributes: readonly Pick<Attribute, "name" | "ref">[]
  owners?: readonly MetadataRef[]
}

/**
 * Посилання носія прав (`docs/architecture/rights.md` «Обсяг: власність,
 * контейнер, вимір»): рядок чи перший крок шляху — власна колонка, другий крок
 * — колонка цілі першого. Ціль першого кроку — `ref` реквізиту або ціль
 * стандартної колонки-посилання (`parent` — сам об'єкт, єдиний власник,
 * «Користувачі» авторства). Невідома ціль (поліморфне посилання, не
 * посилання) — другий крок в індекс не йде, а перший відхиляє правило носія
 * (`rights.carrier-not-ref`).
 */
export function carrierReferences(
  carrier: RightsCarrier,
  pointer: string,
  host: CarrierHost,
  standard: readonly StandardColumnDef[],
  head: ReferenceRole = "rights.carrier"
): FoundElementReference[] {
  if (typeof carrier === "string") {
    return [{ pointer, name: carrier, role: head }]
  }
  const [first, second] = carrier
  const owner = carrierStepTarget(first, host, standard)
  return [
    { pointer: `${pointer}/0`, name: first, role: head },
    ...(owner === undefined
      ? []
      : [
          {
            pointer: `${pointer}/1`,
            name: second,
            owner,
            role: "rights.carrierPath" as const,
          },
        ]),
  ]
}

/**
 * Ціль одиночного посилання за логічним іменем. Стиль імен проєкту T0 не
 * знає, тож стандартну колонку впізнаємо в обох стилях: її ім'я
 * зарезервоване, і реквізит з таким самим іменем неможливий.
 */
function carrierStepTarget(
  name: string,
  host: CarrierHost,
  standard: readonly StandardColumnDef[]
): MetadataRef | "users" | undefined {
  const attribute = host.attributes.find((a) => a.name === name)
  if (attribute !== undefined) return attribute.ref
  const column = standard.find(
    (c) => c.logicalName === name || toSnakeCase(c.logicalName) === name
  )
  // `whenMany` — пара лише з кількома власниками, а їх перевіряє гілка `owners`.
  if (column === undefined || column.polymorphic === "always") return undefined
  if (column.ref === "self") return { kind: host.kind, name: host.name }
  if (column.ref === "users") return "users"
  if (column.ref === "owners" && host.owners?.length === 1) {
    return host.owners[0]
  }
  return undefined
}

/**
 * Посилання носіїв власності, які задає роль, а не файл: власної назви у файлі
 * вони не мають, а стиль імен проєкту T0 не знає, тож посилання йде в обох
 * стилях на тому самому вказівнику (форма `publicationReferences`).
 */
export function roleOwnershipReferences(
  columns: readonly string[]
): FoundElementReference[] {
  return columns.flatMap((column, index) =>
    [...new Set([column, toSnakeCase(column)])].map((name) => ({
      pointer: `/ownership/${index}`,
      name,
      role: "rights.carrier" as const,
    }))
  )
}

/** Носії `ownership` об'єкта. */
export function ownershipReferences(
  obj: CarrierHost & { ownership?: readonly RightsCarrier[] },
  standard: readonly StandardColumnDef[]
): FoundElementReference[] {
  return (obj.ownership ?? []).flatMap((carrier, index) =>
    carrierReferences(carrier, `/ownership/${index}`, obj, standard)
  )
}

/**
 * Носії умови публікації (Р-D1-9): колонки V шапки, яких рядок ТЧ умовного
 * об'єкта несе копії, бо політика ТЧ читає лише власний рядок. Вказівник —
 * місце носія під `publicRead`: файл називає умову, а не колонки, тож стадії
 * беруть пару «вказівник — колонка» звідси, а не вигадують її кожна.
 */
export function publicationCarriers(): readonly {
  pointer: string
  column: StandardColumnDef
}[] {
  return [
    { pointer: "/publicRead/published", column: publishedColumn() },
    { pointer: "/publicRead/deletionMark", column: deletionMarkColumn() },
  ]
}

/**
 * Посилання носіїв умови публікації умовного об'єкта. Ім'я пише платформа, а
 * стиль імен проєкту T0 не знає, тож посилання йде в обох стилях на тому
 * самому вказівнику: стадія 2 резолвить лише ім'я стилю проєкту, а реквізит з
 * іменем іншого стилю неможливий (`identity.name-case`), тож друге лишається
 * нерезолвленим без діагностики.
 */
export function publicationReferences(obj: {
  publicRead?: PublicRead
}): FoundElementReference[] {
  if (parsePublicRead(obj.publicRead)?.conditional !== true) return []
  return publicationCarriers().flatMap(({ pointer, column }) =>
    [...new Set([column.logicalName, toSnakeCase(column.logicalName)])].map(
      (name) => ({ pointer, name, role: "rights.carrier" as const })
    )
  )
}

/** Носій `containerBinding` об'єкта (прив'язка до контейнера прав). */
export function bindingReferences(
  obj: CarrierHost & { containerBinding?: string },
  standard: readonly StandardColumnDef[]
): FoundElementReference[] {
  return obj.containerBinding === undefined
    ? []
    : carrierReferences(
        obj.containerBinding,
        "/containerBinding",
        obj,
        standard
      )
}

/**
 * Носії мапінгів `access` об'єкта: реквізит — на `/access/i/attribute`, шлях —
 * на `/access/i/ref`; роль першого кроку — `access.attribute`, другого — та
 * сама, що в будь-якого шляху носія.
 */
export function accessReferences(
  obj: CarrierHost & { access?: readonly AccessMapping[] },
  standard: readonly StandardColumnDef[]
): FoundElementReference[] {
  return (obj.access ?? []).flatMap((mapping, index) =>
    "attribute" in mapping
      ? carrierReferences(
          mapping.attribute,
          `/access/${index}/attribute`,
          obj,
          standard,
          "access.attribute"
        )
      : carrierReferences(
          mapping.ref,
          `/access/${index}/ref`,
          obj,
          standard,
          "access.attribute"
        )
  )
}

/**
 * Регістр як носій прав: колонки дають виміри, ресурси й реквізити, тож
 * перший крок шляху шукається серед усіх них.
 */
export function registerCarrierHost(register: {
  kind: MetadataRef["kind"]
  name: string
  dimensions: readonly Pick<Attribute, "name" | "ref">[]
  resources: readonly Pick<Attribute, "name" | "ref">[]
  attributes: readonly Pick<Attribute, "name" | "ref">[]
  access?: readonly AccessMapping[]
}): CarrierHost & { access?: readonly AccessMapping[] } {
  return {
    kind: register.kind,
    name: register.name,
    attributes: [
      ...register.dimensions,
      ...register.resources,
      ...register.attributes,
    ],
    ...(register.access === undefined ? {} : { access: register.access }),
  }
}

/** Виміри доступу проєкту, які називає `access` об'єкта. */
export function accessDimensionReferences(obj: {
  access?: readonly AccessMapping[]
}): FoundProjectReference[] {
  return (obj.access ?? []).map((mapping, index) => ({
    pointer: `/access/${index}/dimension`,
    name: mapping.dimension,
    collection: "accessDimensions" as const,
    role: "access.dimension" as const,
  }))
}

type TypedField = Pick<ValueType, "ref" | "allowedTypes">

/**
 * Посилання одного поля з типом (реквізит, вимір, ресурс, колонка).
 * `allowedTypesPair` — чи будує перелік цілей фізичну пару: так у видів 1С,
 * а прийнята таблиця описує фізику як є, і її `Ref` — лише тип колонки.
 */
export function valueTypeReferences(
  field: TypedField,
  pointer: string,
  roles: { ref: ReferenceRole; allowedType: ReferenceRole },
  allowedTypesPair: boolean
): FoundReference[] {
  const found: FoundReference[] = []
  if (field.ref !== undefined) {
    found.push({
      pointer: `${pointer}/ref`,
      ref: field.ref,
      role: roles.ref,
      pair: false,
      polymorphic: false,
    })
  }
  field.allowedTypes?.forEach((ref, index) => {
    found.push({
      pointer: `${pointer}/allowedTypes/${index}`,
      ref,
      role: roles.allowedType,
      pair: allowedTypesPair,
      polymorphic: true,
    })
  })
  return found
}

export const ATTRIBUTE_ROLES = {
  ref: "attribute.ref",
  allowedType: "attribute.allowedType",
} as const

export function fieldListReferences(
  fields: readonly TypedField[],
  pointer: string
): FoundReference[] {
  return fields.flatMap((field, index) =>
    valueTypeReferences(field, `${pointer}/${index}`, ATTRIBUTE_ROLES, true)
  )
}

/** Посилання `numerator` документа чи довідника на спільний нумератор. */
export function numeratorReferences(obj: {
  numerator?: MetadataRef | undefined
}): FoundReference[] {
  return obj.numerator === undefined
    ? []
    : [
        {
          pointer: "/numerator",
          ref: obj.numerator,
          role: "object.numerator",
          pair: false,
          polymorphic: false,
        },
      ]
}

/**
 * Перелік цілей поза типом поля: або цілі стандартної колонки, що стає парою
 * саме тоді, коли поліморфна (`standardRefReferences`), або зовсім не
 * значення-посилання (рухи документа), тож обидва факти тут збігаються.
 */
export function refListReferences(
  refs: readonly MetadataRef[],
  pointer: string,
  role: ReferenceRole,
  pair: boolean
): FoundReference[] {
  return refs.map((ref, index) => ({
    pointer: `${pointer}/${index}`,
    ref,
    role,
    pair,
    polymorphic: pair,
  }))
}

/**
 * Цілі стандартної колонки-посилання виду (власники, реєстратори): чи вони
 * в парі, каже `polymorphic` самої колонки, — те саме, з чого стадія 3 будує
 * пару, тож шар ідентичності й фізичний шар не розійдуться.
 */
export function standardRefReferences(
  columns: readonly StandardColumnDef[],
  ref: NonNullable<StandardColumnDef["ref"]>,
  refs: readonly MetadataRef[],
  pointer: string,
  role: ReferenceRole
): FoundReference[] {
  const column = columns.find((c) => c.ref === ref)
  return refListReferences(
    refs,
    pointer,
    role,
    column?.polymorphic !== undefined
  )
}

/**
 * Реквізити об'єкта й реквізити його табличних частин з файлу: стандартна ТЧ
 * посилань на об'єкти метаданих не має.
 */
export function objectFieldReferences(obj: {
  attributes: readonly Attribute[]
  tabularSections: readonly TabularSection[]
}): FoundReference[] {
  return [
    ...fieldListReferences(obj.attributes, "/attributes"),
    ...obj.tabularSections.flatMap((section, index) =>
      fieldListReferences(
        section.attributes,
        `/tabularSections/${index}/attributes`
      )
    ),
  ]
}
