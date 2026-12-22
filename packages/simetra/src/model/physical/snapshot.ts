import type {
  Deferrable,
  FkAction,
  PgQualifiedName,
  RowLevelSecurity,
} from "../schemas/custom-table"

/**
 * Контракт фізичного знімка (спека §8.3). Живе в T0, бо з нього будують
 * рендер, хеш і `explain`, а extract адаптера мапиться в ті самі типи.
 * Масиви `uniques`/`checks`/`foreignKeys`/`indexes` відсортовані за `name`,
 * `tables` і `enumTypes` — за `(schema, name)`: знімок детермінований, тож
 * порівняння й хеш не залежать від порядку обходу.
 */
export interface PhysicalSnapshot {
  tables: PhysicalTable[]
  enumTypes: PhysicalEnumType[]
}

/** Звідки походить фізичний об'єкт (для `explain`): з об'єкта метаданих чи з самої платформи. */
export type PhysicalOrigin = ObjectOrigin | PlatformOrigin

/** Фізичний об'єкт, який виводить об'єкт метаданих. */
export interface ObjectOrigin {
  objectId: string
  tabularSectionId?: string
  /**
   * Похідна таблиця об'єкта поруч з основною: поточні підсумки регістра, його
   * місячні обороти або зв'язок ідентичностей довідника «Користувачі» в схемі
   * платформи.
   */
  part?:
    | "totals"
    | "turnoversMonth"
    | "identities"
    | "rightsVersions"
    | "rightsJournal"
    | "rightsTxHeader"
    | "rightsTxTyped"
    | "rightsTxContainers"
    | "rightsTxDeltas"
    | "rightsTxHolders"
    | "rightsTxStart"
    | "rightsTxScopes"
    | "rightsTxValues"
    | "rightsTxScopeSets"
    | "rightsTxPending"
    | "rightsTxRootMarker"
    | "invitations"
    | "invitationJournal"
    | "serviceUsers"
    | "principalKeys"
}

/**
 * Таблиця платформи без об'єкта-власника (`docs/architecture/realtime.md`
 * «Outbox і споживач»): outbox сигналів і таблиці нумерації (лічильник, реєстр
 * номерів) — є в кожному проєкті — та таблиці сховища файлів (обліку, межі,
 * запису вкладення — лише коли є об'єкт зі `storage`). `objectId` у неї немає
 * зовсім, а не порожній — читач розрізняє форми явно, і порожній id не
 * збігається мовчки з чужим пошуком.
 */
export interface PlatformOrigin {
  part: "signalOutbox" | "storage" | "numbering"
}

/** Чи походить об'єкт з об'єкта метаданих (а не з самої платформи). */
export function isObjectOrigin(origin: PhysicalOrigin): origin is ObjectOrigin {
  return "objectId" in origin
}

/** Таблиця знімка, яку виводить об'єкт метаданих. */
export type ObjectTable = PhysicalTable & { origin: ObjectOrigin }

/** Чи таблицю виводить об'єкт метаданих (а не платформа без об'єкта). */
export function isObjectTable(table: PhysicalTable): table is ObjectTable {
  return isObjectOrigin(table.origin)
}

/**
 * Таблиця, яка за побудовою належить об'єкту (знайдена за його контрактом чи
 * ключем). Таблиця платформи тут — дефект компілятора, а не стан моделі.
 */
export function objectTable(table: PhysicalTable): ObjectTable {
  if (!isObjectTable(table)) {
    throw new Error(
      `internal: ${table.schema}.${table.name} is a platform table without an object`
    )
  }
  return table
}

export interface PhysicalEnumType {
  schema: string
  name: string
  values: string[]
  origin: ObjectOrigin
}

export interface PhysicalTable {
  schema: string
  name: string
  comment?: string
  origin: PhysicalOrigin
  /**
   * Похідні таблиці регістра й рядки ТЧ мають RLS власника: інакше вони
   * відкривали б дані, закриті в основній таблиці.
   */
  rowLevelSecurity: RowLevelSecurity
  /** У порядку оголошення. */
  columns: PhysicalColumn[]
  primaryKey?: {
    name: string
    columns: string[]
    deferrable?: DeferredConstraint
  }
  uniques: {
    name: string
    columns: string[]
    nullsNotDistinct: boolean
    deferrable?: DeferredConstraint
  }[]
  checks: PhysicalCheck[]
  foreignKeys: {
    name: string
    columns: string[]
    references: { schema: string; table: string; columns: string[] }
    onDelete: FkAction
    onUpdate: FkAction
    // FK пише й «no», а PK/UNIQUE його пропускають (`DeferredConstraint`), щоб
    // знімок і хеш таблиць видів 1С лишились тими самими; уніфікація — борг до
    // наступного прийнятого злому фізичного хешу.
    deferrable: "no" | "deferrable" | "initiallyDeferred"
  }[]
  indexes: {
    name: string
    unique: boolean
    method: string
    keys: PhysicalIndexKey[]
    include: string[]
    where?: string
    nullsNotDistinct: boolean
  }[]
}

/**
 * CHECK таблиці. `origin` є лише в правила рядка модуля виду (спека промоції
 * §9.4): похідний CHECK походить від самого виду, а правило — від файлу модуля;
 * `explain` показує лише вид походження, а хеш файлу не бачить (у хеші немає
 * шляхів). Каталог походження не бачить: для бази це той самий CHECK.
 */
export interface PhysicalCheck {
  name: string
  expression: string
  origin?: { rowRule: { file: string } }
}

/**
 * `DEFERRABLE` первинного ключа чи UNIQUE. Відсутнє поле — `NOT DEFERRABLE`:
 * значення «no» у знімку не пишеться, тож стан має одну форму, а таблиці
 * видів 1С (їхні ключі не відкладаються) поля не мають зовсім.
 */
export type DeferredConstraint = Exclude<Deferrable, "no">

/**
 * Елемент ключа індексу. Значення Postgres за замовчуванням (`ASC`, типове
 * розташування `NULL` для порядку) не пишуться, як у `pg_get_indexdef`: один
 * фізичний індекс — одна форма знімка.
 */
export type PhysicalIndexKey = ({ column: string } | { expression: string }) & {
  order?: "asc" | "desc"
  nulls?: "first" | "last"
  opclass?: PgQualifiedName
  collation?: PgQualifiedName
}

export interface PhysicalColumn {
  name: string
  /** Рядок у формі `format_type()`. */
  type: string
  notNull: boolean
  default?: string
  /**
   * Identity-колонка: режим і ім'я її послідовності. Ім'я обирає компілятор
   * тим самим алгоритмом, що й Postgres (`<таблиця>_<колонка>_seq` з обходом
   * зайнятих), і воно займає `pg_class` схеми поряд з таблицями й індексами.
   */
  identity?: { generation: "always" | "byDefault"; sequence: string }
  /**
   * Генерована колонка (`GENERATED ALWAYS AS (...) STORED`): значення дає
   * база, тож `default` у такої колонки немає.
   */
  generated?: { expression: string }
  /** Колляція колонки; відсутня — колляція типу. */
  collation?: PgQualifiedName
  comment?: string
  /**
   * UUID реквізиту або логічне ім'я стандартного реквізиту; `scopeKindId` —
   * у кожної колонки, що несе значення скоупу: доданої скоуп-колонки, ключа
   * кореня, `parent_id` рядка ТЧ кореня й названої в описі скоуп-колонки
   * `CustomTable` (`scopeColumn`). Остання лишається елементом опису, тож
   * несе `elementId` разом зі `scopeKindId`.
   *
   * `copyOf` — денормалізована копія носія прав (`docs/architecture/rights.md`
   * «Копії носіїв»): значення колонки `column` таблиці `table` з рядка, на який
   * указує локальна колонка `through`. Копію пише лише платформа, тож вона не
   * елемент опису й не має ні `elementId`, ні `standard`.
   *
   * `searchOf` — нормалізована колонка поля пошуку (спека П2 §5, «Поля
   * пошуку»): згенерована `searchPrefixNormalization` — обмежений префікс
   * `lower(<колонка> COLLATE "default")` — над колонкою `searchOf` тієї самої
   * таблиці. Вона не поле сутності: її немає ні в
   * команді, ні в рядку результату, ні в каталозі — лише ім'я при полі
   * каталогу рантайму, за яким читання `startsWith` бере індекс.
   *
   * `recorderGuard` — колонка інваріанта реєстратора таблиці рухів
   * (`recorder_posted`, `rec_<мітка>`; `docs/architecture/posting.md`
   * «Інваріант реєстратора»): її значення дає DEFAULT чи генерація бази, а рух
   * його не задає й клієнт не бачить.
   */
  origin: {
    elementId?: string
    standard?: string
    scopeKindId?: string
    copyOf?: CarrierCopyOf
    searchOf?: string
    recorderGuard?: true
  }
}

/** Джерело копії носія: колонка таблиці й локальна колонка зв'язку з нею. */
export interface CarrierCopyOf {
  table: { schema: string; name: string }
  column: string
  through: string
}
