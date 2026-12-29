import {
  administerRightsAction,
  type RightsExtentForm,
  markDeletionAction,
  noDeleteActions,
  publishAction,
  readAction,
  recordActions,
  unpublishAction,
  unpublishingMarkDeletionAction,
} from "./actions"
import { catalogSchema, type Catalog } from "../schemas/catalog"
import { LANGUAGE_CODE_PATTERN } from "../schemas/language-code"
import { NUMBERING_DEFAULTS } from "../schemas/numerator"
import { parsePublicRead } from "../schemas/public-read"
import {
  presentationElementReferences,
  presentationIdentifiedElements,
  presentationReferences,
} from "./presentation"
import {
  authorColumns,
  deletionMarkColumn,
  publishedColumn,
  keyColumn,
  keyOrderOf,
  numberingType,
  ownNumbering,
  objectFieldReferences,
  standardRefReferences,
  serviceDateColumns,
  tabularRowColumns,
  versionColumn,
  type KindDefinition,
  type EffectiveNumbering,
  type NumberingAssignment,
  type RightsSystemCatalog,
  type RoleCodeForm,
  type RoleEveryUserGrant,
  type RoleFixedColumns,
  type RoleBodyFormat,
  type RoleLanguageState,
  type RolePredefinedSeed,
  type RolePublishedRead,
  type StandardColumnDef,
  type StandardTabularSectionDef,
  choiceReferences,
  customActionReferences,
  objectEventReferences,
  numeratorReferences,
  accessDimensionReferences,
  accessReferences,
  basedOnReferences,
  bindingReferences,
  ownershipReferences,
  roleOwnershipReferences,
  publicationReferences,
} from "./standard"

function standardColumns(
  obj: unknown,
  effective: EffectiveNumbering | undefined
): StandardColumnDef[] {
  const catalog = obj as Catalog
  // Склад визначають налаштування виду (спека §5, М3): нульова довжина
  // вимикає код чи найменування, ієрархія й власники додають свої колонки.
  const columns: StandardColumnDef[] = [keyColumn(false)]

  const roleFacts =
    catalog.role === undefined ? {} : CATALOG_ROLES[catalog.role]
  if (catalog.numbering !== false && roleFacts.noCode !== true) {
    // Без ефективного нумератора колонки читають лише імена: тоді — власні
    // налаштування об'єкта.
    const settings =
      effective ?? ownNumbering(catalog.numbering, NUMBERING_DEFAULTS.Catalog)
    const codeCheck = roleFacts.codeForm?.check
    columns.push({
      logicalName: "code",
      physicalName: "code",
      type: numberingType(settings.type, settings.length),
      notNull: false,
      ...(codeCheck === undefined ? {} : { check: codeCheck }),
      indexed: true,
      // Унікальність коду дає нумератор, тож власного `unique` немає.
      identifier: true,
      title: { uk: "Код", en: "Code" },
    })
  }
  if (catalog.descriptionLength > 0) {
    columns.push({
      logicalName: "description",
      physicalName: "description",
      type: { type: "String", length: catalog.descriptionLength },
      // Порожнє найменування в довіднику — `''`, а не `NULL`: діапазон keyset
      // за найменуванням тоді не потребує гілки NULL. Прийняті таблиці беруть
      // nullability з факту своєї колонки, а не з цього реєстру.
      notNull: true,
      default: "''",
      ...(descriptionRequired(catalog)
        ? { requiredBy: "descriptionRequired" }
        : {}),
      // Список довідника впорядковують і шукають за найменуванням, тож
      // індекс походить від виду, а не від налаштувань кожного довідника. З
      // групами порядок починають вони, і його дає `standardIndexes`, а файли
      // впорядковує ім'я файлу.
      ...(catalog.hierarchyType === "FoldersAndItems" ||
      catalog.storage !== undefined
        ? {}
        : { indexed: true as const }),
      title: { uk: "Найменування", en: "Description" },
    })
  }

  columns.push(
    roleFacts.notMarked === true
      ? { ...deletionMarkColumn(), check: "NOT deletion_mark" }
      : deletionMarkColumn()
  )
  // Умовний `publicRead` додає ознаку публікації (спека публічної частини §5.1).
  if (parsePublicRead(catalog.publicRead)?.conditional === true) {
    columns.push(publishedColumn())
  }
  // Колонки ролі беремо з її опису, а не з перевірки імені ролі: опис ролі —
  // єдине місце фактів ролі (див. CATALOG_ROLES).
  columns.push(...(roleFacts.columns?.(catalog) ?? []))

  if (catalog.hierarchyType !== "None") {
    columns.push({
      logicalName: "parent",
      physicalName: "parent_id",
      type: { type: "UUID" },
      notNull: false,
      ref: "self",
      indexed: true,
      // Елемент із групами стоїть лише в групі, тож так поле і зветься.
      title:
        catalog.hierarchyType === "FoldersAndItems"
          ? { uk: "Група", en: "Folder" }
          : { uk: "Батьківський елемент", en: "Parent item" },
    })
  }
  if (catalog.hierarchyType === "FoldersAndItems") {
    columns.push({
      logicalName: "isFolder",
      physicalName: "is_folder",
      type: { type: "Boolean" },
      notNull: true,
      default: "false",
      title: { uk: "Це група", en: "Is folder" },
    })
  }

  if (catalog.owners.length > 0) {
    // Кілька власників — поліморфне посилання: фізично пара owner_type + owner_id.
    const many = catalog.owners.length > 1
    columns.push({
      logicalName: "owner",
      physicalName: many ? "owner" : "owner_id",
      type: { type: "UUID" },
      notNull: false,
      ref: "owners",
      ...(many ? { polymorphic: "whenMany" as const } : {}),
      indexed: true,
      title: { uk: "Власник", en: "Owner" },
    })
  }

  if (catalog.storage !== undefined) {
    columns.push(fileNameColumn(), ...filePlatformColumns())
  }

  columns.push(
    predefinedNameColumn(),
    versionColumn(),
    ...serviceDateColumns(),
    // Роль вмикає авторство сама: носій власності не залежить від того, що
    // написано у файлі.
    ...(catalog.trackAuthor || roleFacts.authorship === true
      ? authorColumns()
      : [])
  )
  return columns
}

/**
 * Чи порожнє найменування — нестача. Без налаштування — так, доки запис не
 * називає вже інше поле його ролі: файл — ім'я файлу, учасника — користувач,
 * призначення — суб'єкт і роль. Порожня назва там нічого не ховає.
 */
function descriptionRequired(catalog: Catalog): boolean {
  return (
    catalog.descriptionRequired ??
    (catalog.storage === undefined &&
      catalog.membership === undefined &&
      roleOf(catalog).unnamed !== true)
  )
}

/**
 * Межа імені файлу у формі передачі. Ім'я — ключ btree-індексу порядку, а
 * рядок btree вміщає близько 2,7 КБ: довше ім'я база відхилила б `54000` уже
 * після запису байтів, тож межу судить вхід команди.
 */
const FILE_NAME_MAX_BYTES = 1024

/**
 * Ім'я файлу в рядку довідника зі `storage` (Р8 ПГ-5): зміст рядка, його
 * задає команда разом з рештою реквізитів. Ним рядок зветься й упорядковується.
 */
function fileNameColumn(): StandardColumnDef {
  return {
    logicalName: "fileName",
    physicalName: "file_name",
    type: { type: "Text" },
    notNull: true,
    indexed: true,
    maxBytes: FILE_NAME_MAX_BYTES,
    title: { uk: "Ім'я файлу", en: "File name" },
  }
}

/**
 * Розмір і тип вмісту файлу: їх ставить лише тригер вкладення із запису
 * `simetra.storage_pending`, тож команда їх не пише (поза колонками команд і
 * змістом), а після вставки вони незмінні.
 */
export function filePlatformColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "fileSize",
      physicalName: "file_size",
      type: { type: "BigInt" },
      notNull: false,
      title: { uk: "Розмір файлу", en: "File size" },
    },
    {
      logicalName: "fileContentType",
      physicalName: "file_content_type",
      type: { type: "Text" },
      notNull: false,
      title: { uk: "Тип вмісту файлу", en: "File content type" },
    },
  ]
}

/**
 * Ім'я предвизначеного елемента: його пише платформа з `predefinedItems`, а
 * не команда, тож грант ролі команд його оминає
 * (`docs/architecture/write-core.md` «Предвизначене»).
 */
export function predefinedNameColumn(): StandardColumnDef {
  return {
    logicalName: "predefinedName",
    physicalName: "predefined_name",
    type: { type: "Text" },
    notNull: false,
    // Фізична мітка предвизначеного елемента (`predefinedItems[].physicalName`)
    // унікальна в межах скоупу, а звичайні елементи її не мають.
    partialUnique: "predefined_name IS NOT NULL",
    title: { uk: "Ім'я наперед визначеного елемента", en: "Predefined name" },
  }
}

/**
 * Значення `userKind` (спека принципалів §5.1): одне джерело для CHECK і для
 * схем, що називають вид. `machine` і `system` — службові користувачі.
 */
export const USER_KINDS = ["human", "agent", "machine", "system"] as const

export type UserKind = (typeof USER_KINDS)[number]

/** Службові види: рядок «Користувачів» без облікового запису провайдера. */
export const SERVICE_USER_KINDS = ["machine", "system"] as const

export type ServiceUserKind = (typeof SERVICE_USER_KINDS)[number]

/**
 * Платформні реквізити «Користувачів» (спека користувачів §4): провізія
 * вставляє рядок лише з ключем і найменуванням, тож обидва мають DEFAULT.
 * Недійсність не видаляє рядок — на нього можуть посилатися дані застосунку.
 */
export function userPlatformColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "userKind",
      physicalName: "user_kind",
      type: { type: "Text" },
      notNull: true,
      default: "'human'",
      check: `user_kind IN (${USER_KINDS.map((kind) => `'${kind}'`).join(", ")})`,
      title: { uk: "Вид користувача", en: "User kind" },
    },
    {
      logicalName: "invalid",
      physicalName: "invalid",
      type: { type: "Boolean" },
      notNull: true,
      default: "false",
      title: { uk: "Недійсний", en: "Invalid" },
    },
  ]
}

/**
 * Платформні колонки «Користувачів» за логічним ім'ям: споживачі беруть
 * колонку за ім'ям, а не за позицією в масиві, щоб зміна порядку реквізитів
 * не підміняла їх мовчки.
 */
export const USER_PLATFORM_COLUMNS = Object.fromEntries(
  userPlatformColumns().map((def) => [def.logicalName, def])
) as Readonly<Record<"userKind" | "invalid", StandardColumnDef>>

/**
 * «Ролі» рівня (`docs/architecture/rights-administration.md` «Системні об'єкти
 * прав»): базовий архетип — UUID ролі метаданих без FK (ролі метаданих таблиць
 * не мають), назва — стандартне найменування, порядок — для показу.
 */
function rightsRolesColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "archetype",
      physicalName: "archetype",
      type: { type: "UUID" },
      notNull: true,
      title: { uk: "Архетип", en: "Archetype" },
    },
    {
      logicalName: "order",
      physicalName: "order",
      type: { type: "Integer" },
      notNull: false,
      title: { uk: "Порядок", en: "Order" },
    },
  ]
}

/**
 * Дельта кастомної ролі відносно архетипу: мітка виду об'єкта, ключ дії
 * (слово словника чи UUID кастомної дії, `docs/architecture/rights.md` «Словник
 * дій і граф вимог»), обсяг і ефект. Значення — дані цілі, тож невідоме
 * значення функції прав ігнорують (fail-closed), а CHECK тримає лише форму, яку
 * видно без метаданих.
 */
function deltaColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "object",
      physicalName: "object",
      type: { type: "Text" },
      notNull: true,
      title: { uk: "Об'єкт", en: "Object" },
    },
    {
      logicalName: "action",
      physicalName: "action",
      type: { type: "Text" },
      notNull: true,
      title: { uk: "Дія", en: "Action" },
    },
    {
      logicalName: "extent",
      physicalName: "extent",
      type: { type: "Text" },
      notNull: true,
      check: "extent IN ('any', 'own', 'dimension')",
      title: { uk: "Обсяг", en: "Extent" },
    },
    {
      logicalName: "dimension",
      physicalName: "dimension",
      type: { type: "UUID" },
      notNull: false,
      // Вимір має лише обсяг `dimension`: інакше рядок означав би два різні
      // обсяги залежно від того, яку колонку читає функція.
      check: "(extent = 'dimension') = (dimension IS NOT NULL)",
      title: { uk: "Вимір доступу", en: "Access dimension" },
    },
    {
      logicalName: "effect",
      physicalName: "effect",
      type: { type: "Text" },
      notNull: true,
      check: "effect IN ('allow', 'deny')",
      title: { uk: "Ефект", en: "Effect" },
    },
  ]
}

/**
 * Логічне ім'я стандартної ТЧ дельти «Ролей»
 * (`docs/architecture/rights-administration.md` «Системні об'єкти прав»): за
 * ним компілятор знаходить її таблицю для контракту довідників прав.
 */
export const RIGHTS_DELTA_SECTION = "delta"

const DELTA_SECTION: StandardTabularSectionDef = {
  logicalName: RIGHTS_DELTA_SECTION,
  physicalSuffix: "delta",
  columns: deltaColumns,
  title: { uk: "Дельта", en: "Delta" },
}

/**
 * «Призначення ролей» рівня (`docs/architecture/rights-administration.md`
 * «Системні об'єкти прав»): суб'єкт — учасник рівня скоупу (у глобальному
 * довіднику — користувач), роль — архетип або кастомна роль того самого рівня,
 * рівно одне з двох. Контейнер без FK: цілі — різні довідники-контейнери, а
 * належність тенанту перевіряють функції прав.
 */
function roleAssignmentsColumns(catalog: Catalog): StandardColumnDef[] {
  const scoped = catalog.scope !== undefined && catalog.scope !== "none"
  return [
    {
      logicalName: "subject",
      physicalName: "subject",
      type: { type: "UUID" },
      notNull: true,
      ref: "member",
      indexed: true,
      title: scoped
        ? { uk: "Учасник", en: "Member" }
        : { uk: "Користувач", en: "User" },
    },
    {
      logicalName: "archetype",
      physicalName: "archetype",
      type: { type: "UUID" },
      notNull: false,
      title: { uk: "Архетип", en: "Archetype" },
    },
    {
      logicalName: "customRole",
      physicalName: "custom_role",
      type: { type: "UUID" },
      notNull: false,
      ref: "rightsRoles",
      check: "num_nonnulls(archetype, custom_role) = 1",
      title: { uk: "Кастомна роль", en: "Custom role" },
    },
    {
      logicalName: "container",
      physicalName: "container",
      type: { type: "UUID" },
      notNull: false,
      indexed: true,
      title: { uk: "Контейнер", en: "Container" },
    },
  ]
}

/**
 * Визначення стандартних колонок довідників прав за логічним ім'ям: функції
 * прав шукають за ними колонки в стилі проєкту, а не літералом
 * імені. Заголовок «Суб'єкта» залежить від скоупу, але пошук читає лише
 * логічне ім'я.
 */
export const RIGHTS_COLUMNS = Object.fromEntries(
  [
    ...rightsRolesColumns(),
    ...deltaColumns(),
    ...roleAssignmentsColumns({ scope: "none" } as Catalog),
  ].map((def) => [def.logicalName, def])
) as Readonly<
  Record<
    | "archetype"
    | "order"
    | "object"
    | "action"
    | "extent"
    | "dimension"
    | "effect"
    | "subject"
    | "customRole"
    | "container",
    StandardColumnDef
  >
>

const LANGUAGE_STATES = ["draft", "published", "disabled"] as const
// Одне джерело опублікованого стану для CHECK основної, політики читання,
// пояснення прав і тригера стану.
const PUBLISHED_STATE = LANGUAGE_STATES[1]
// Одне джерело стану вставки для DEFAULT колонки й тригера стану.
const DRAFT_STATE = LANGUAGE_STATES[0]

/**
 * Колонки «Мов» (Р-B2-1): стан мови й ознака основної. CHECK-и тримають те, що
 * видно без тригера: домен стану й «основна лише `published`»; щонайбільше
 * одну основну дає `partialUnique`.
 */
function languageColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "state",
      physicalName: "state",
      type: { type: "Text" },
      notNull: true,
      default: `'${DRAFT_STATE}'`,
      check: `state IN (${LANGUAGE_STATES.map((v) => `'${v}'`).join(", ")})`,
      title: { uk: "Стан", en: "State" },
    },
    {
      logicalName: "isPrimary",
      physicalName: "is_primary",
      type: { type: "Boolean" },
      notNull: true,
      default: "false",
      check: `NOT is_primary OR state = '${PUBLISHED_STATE}'`,
      partialUnique: "is_primary",
      title: { uk: "Основна мова", en: "Primary language" },
    },
  ]
}

// Межа тіла особистого документа: тіло несе налаштування одного екрана.
const PERSONAL_BODY_MAX_BYTES = 64 * 1024

/**
 * Колонки особистого документа (спека налаштувань інтерфейсу §5.7). CHECK тіла
 * тримає рівність виду (рядка, а не числа з тим самим текстом) й цілу версію
 * формату, тож сервер судить тіло, не читаючи рядка; `IS TRUE` — бо CHECK
 * пропускає `NULL`. Приведення типу немає: воно кинуло б іншу помилку чи
 * округлило б дріб.
 */
function personalVariantColumns(): StandardColumnDef[] {
  return [
    {
      logicalName: "documentKind",
      physicalName: "document_kind",
      type: { type: "Text" },
      notNull: true,
      title: { uk: "Вид документа", en: "Document kind" },
    },
    {
      // Ціль — id об'єкта чи звіту з метаданих, а не рядок таблиці: FK немає.
      logicalName: "target",
      physicalName: "target_id",
      type: { type: "UUID" },
      notNull: true,
      title: { uk: "Ціль", en: "Target" },
    },
    {
      logicalName: "sharing",
      physicalName: "sharing",
      type: { type: "Text" },
      notNull: true,
      // Типізоване, а не SQL-вираз: його читає й каталог для форми створення.
      defaultValue: "personal",
      check: "sharing = 'personal'",
      title: { uk: "Поширення", en: "Sharing" },
    },
    {
      logicalName: "body",
      physicalName: "body",
      type: { type: "Json" },
      notNull: true,
      check:
        "(jsonb_typeof(body -> 'kind') = 'string' AND body ->> 'kind' = document_kind AND jsonb_typeof(body -> 'format') = 'number' AND body ->> 'format' ~ '^[1-9][0-9]*$') IS TRUE",
      load: "lazy",
      maxBytes: PERSONAL_BODY_MAX_BYTES,
      title: { uk: "Тіло", en: "Body" },
    },
  ]
}

/** Факти системної ролі довідника: що платформа виводить із ролі. */
interface CatalogRoleDefinition {
  /**
   * Глобальний корінь (спека П2 §6): довідник лишається `scope: "none"`, але
   * може бути коренем виду скоупу, а посилання на нього з будь-якого виду —
   * простий FK, не перетин видів. «Користувачі» глобальні за природою: один
   * обліковий запис належить багатьом тенантам.
   */
  globalRoot?: true
  /**
   * Стандартні колонки, які роль додає одразу після позначки видалення:
   * порядок колонок входить у фізичну форму таблиці.
   */
  columns?: (catalog: Catalog) => StandardColumnDef[]
  /** Стандартна ТЧ, яку роль додає довіднику. */
  tabularSection?: StandardTabularSectionDef
  /**
   * Системні довідники прав мають лише читання й окрему дію запису
   * (`docs/architecture/rights-administration.md` «Що дає `administerRights`»):
   * природні дії запису відкрили б родину «решта».
   */
  actions?: "read" | "rights" | "noDelete"
  /**
   * Скоуп, який вимагає роль: інший скоуп довідника — відмова компілятора
   * (Р-B2-2), а не тихе перевизначення.
   */
  requiredScope?: "none"
  /** Форма коду, яку вимагає роль (Р-B2-1). */
  codeForm?: RoleCodeForm
  /**
   * Колонки поза грантами ролі команд (Р-B2-3): логічні імена, окремо для
   * INSERT і UPDATE.
   */
  fixedColumns?: RoleFixedColumns
  /** Читання опублікованих рядків гостем, користувачем і ролью команд (Р-B2-5). */
  publishedRead?: RolePublishedRead
  /** Передвизначений рядок, який засіває apply з поля проєкту (Р-B2-7). */
  predefinedSeed?: RolePredefinedSeed
  /** Стан мови й дозволені переходи для тригера (Р-B2-4). */
  languageState?: RoleLanguageState
  /**
   * Позначки видалення рядки ролі не мають (ADR-0115): CHECK
   * `NOT deletion_mark` на колонці.
   */
  notMarked?: true
  /**
   * Рядок тримає провізія, а не команди: створює й прибирає його лише вона.
   */
  provisioned?: true
  /** Довідник ролі `languages`: за цим фактом його знаходять споживачі. */
  languagesCatalog?: true
  /** Роль системного довідника прав. */
  rightsSystem?: RightsSystemCatalog
  /**
   * Колонки коду й нумерації немає: спільний лічильник показував би людині,
   * скільки рядків створили інші.
   */
  noCode?: true
  /**
   * Пошуку немає: перелік короткий і береться за видом документа та ціллю,
   * тож нормалізована колонка й індекс над назвою нікому не потрібні.
   */
  noSearch?: true
  /** Запис називають поля ролі, а не найменування: типово його не вимагають. */
  unnamed?: true
  /** Колонки авторства є, хай що каже `trackAuthor` файлу. */
  authorship?: true
  /** Носії власності замість `ownership` файлу: імена стандартних колонок. */
  ownership?: readonly string[]
  /** Єдині обсяги гранту: перелік дозволеного, а не «все без `any`». */
  extents?: readonly RightsExtentForm[]
  /** Рядки закриті для запиту з `act`. */
  closedToAct?: true
  /** Рядок стирає дія `delete`, а не лише позначка. */
  erasable?: true
  /** Версія формату тіла не знижується. */
  bodyFormat?: RoleBodyFormat
  /** Довідник із цією роллю в проєкті щонайбільше один. */
  oncePerProject?: true
  /**
   * Грант, який мусять разом дати ролі рівня «кожен користувач». Платформа
   * прав сама не роздає, тож без гранту об'єкт був би мовчки мертвий.
   */
  everyUserGrant?: RoleEveryUserGrant
  /**
   * Дозволені ключі файлу: кожен інший — ще одні двері до чужого рядка чи до
   * його існування, тож новий ключ виду відмовлений, доки його не внесено.
   */
  fileKeys?: readonly string[]
}

/**
 * Обсяг довідників прав: перевірка права адмініструвати права обсягу гранту не
 * читає, тож вужчий обсяг діяв би в ній як `any`
 * (`docs/architecture/rights-administration.md` «Що дає `administerRights`»).
 */
const RIGHTS_SYSTEM_EXTENTS = ["any"] as const

/** Ролі довідника — одне місце, звідки компілятор бере їхні факти. */
const CATALOG_ROLES: Record<
  NonNullable<Catalog["role"]>,
  CatalogRoleDefinition
> = {
  users: {
    globalRoot: true,
    provisioned: true,
    oncePerProject: true,
    columns: userPlatformColumns,
  },
  rightsRoles: {
    columns: rightsRolesColumns,
    tabularSection: DELTA_SECTION,
    actions: "rights",
    rightsSystem: "rightsRoles",
    extents: RIGHTS_SYSTEM_EXTENTS,
  },
  roleAssignments: {
    columns: roleAssignmentsColumns,
    actions: "rights",
    rightsSystem: "roleAssignments",
    unnamed: true,
    extents: RIGHTS_SYSTEM_EXTENTS,
  },
  languages: {
    languagesCatalog: true,
    oncePerProject: true,
    columns: languageColumns,
    requiredScope: "none",
    codeForm: {
      numberType: "String",
      numberLength: 12,
      autonumber: false,
      unique: true,
      // Підмножина BCP 47 (спека багатомовності §5.2); регекс — спільний з проєктом.
      // NULL регекс пропустив би, а мові без коду код уже не задати й її не
      // видалити; NOT NULL — у CHECK ролі, бо колонку `code` ділять усі довідники.
      check: `code IS NOT NULL AND code ~ '${LANGUAGE_CODE_PATTERN}'`,
    },
    actions: "noDelete",
    notMarked: true,
    fixedColumns: {
      // `state` не в INSERT: його дає DEFAULT, а основну мову засіває apply.
      insert: ["isPrimary", "state", "deletionMark"],
      // `code` лише в INSERT: код мови незмінний.
      update: ["isPrimary", "code", "deletionMark"],
    },
    publishedRead: {
      stateColumn: "state",
      publishedState: PUBLISHED_STATE,
      guestColumns: ["ref", "state", "code", "description"],
    },
    predefinedSeed: {
      predefinedName: "primary_language",
      projectField: "primaryDataLanguage",
    },
    languageState: {
      stateColumn: "state",
      primaryColumn: "isPrimary",
      codeColumn: "code",
      states: LANGUAGE_STATES,
      insertState: DRAFT_STATE,
      publishedState: PUBLISHED_STATE,
      // Матриця §5.2: `disabled ↔ draft` в обидва боки, `published → draft` ні.
      transitions: [
        { from: "draft", to: "published" },
        { from: "draft", to: "disabled" },
        { from: "published", to: "disabled" },
        { from: "disabled", to: "draft" },
        { from: "disabled", to: "published" },
      ],
    },
  },
  personalVariants: {
    columns: personalVariantColumns,
    requiredScope: "none",
    noCode: true,
    noSearch: true,
    authorship: true,
    ownership: ["createdBy"],
    extents: ["own"],
    closedToAct: true,
    erasable: true,
    bodyFormat: { bodyColumn: "body", formatKey: "format" },
    oncePerProject: true,
    // `delete` не вимагаємо: стерти свій рядок остаточно — вибір застосунку.
    everyUserGrant: {
      actions: ["read", "create", "update", "markDeletion"],
      extent: "own",
    },
    // `createdBy` тут немає: його пише платформа, а не роль команд.
    fixedColumns: {
      insert: [],
      update: ["documentKind", "target", "sharing"],
    },
    fileKeys: [
      "$schema",
      "id",
      "kind",
      "name",
      "physicalName",
      "kindLabel",
      "schema",
      "role",
      "scope",
      "title",
      "description",
      // Перевизначає лише заголовки й описи стандартних реквізитів.
      "standardAttributeOverrides",
    ],
  },
}

/** Опис ролі довідника; без ролі — порожній. */
function roleOf(obj: unknown): CatalogRoleDefinition {
  const { role } = obj as Catalog
  return role === undefined ? {} : CATALOG_ROLES[role]
}

function numbering(obj: unknown): NumberingAssignment {
  const catalog = obj as Catalog
  if (catalog.numbering === false || roleOf(catalog).noCode === true) {
    return { form: "none" }
  }
  return catalog.numerator === undefined
    ? {
        form: "own",
        settings: ownNumbering(catalog.numbering, NUMBERING_DEFAULTS.Catalog),
      }
    : { form: "shared", ref: catalog.numerator }
}

export const catalogKind: KindDefinition = {
  kind: "Catalog",
  dir: "catalogs",
  schema: catalogSchema,
  keyOrder: keyOrderOf(catalogSchema),
  referenceable: true,
  compositeIndexes: true,
  standardIndexes(obj) {
    const { hierarchyType, descriptionLength } = obj as Catalog
    return hierarchyType === "FoldersAndItems" && descriptionLength > 0
      ? [
          {
            attributes: [{ name: "isFolder", order: "desc" }, "description"],
          },
        ]
      : []
  },
  saveMode: "explicit",
  presentation: true,
  defaultIcon: "book",
  identifiedElements: presentationIdentifiedElements,
  search: true,
  searchDisabled: (obj) => roleOf(obj).noSearch === true,
  // Людина знає товар і за кодом, також коли головне — найменування, а файл —
  // ще й за іменем файлу та найменуванням, хай що з них головне: повтор
  // головного знімає `effectiveSearch`.
  searchBeside(obj) {
    const beside =
      (obj as Catalog).storage === undefined
        ? ["code"]
        : ["code", "fileName", "description"]
    const names = standardColumns(obj, undefined).map((c) => c.logicalName)
    return beside.filter((name) => names.includes(name))
  },
  mainAttribute(obj) {
    // Реквізит, який вказує `mainPresentation`; якщо його вимкнено нульовою
    // довжиною чи без нумерації, колонки немає. Файл зветься іменем файлу, і з
    // власним найменуванням теж: одне поле — один індекс.
    const { mainPresentation, storage } = obj as Catalog
    const name =
      mainPresentation === "Code"
        ? "code"
        : storage === undefined
          ? "description"
          : "fileName"
    return standardColumns(obj, undefined).some((c) => c.logicalName === name)
      ? name
      : undefined
  },
  writePattern: "optimistic",
  conditionalPublicRead: true,
  actions(obj) {
    const actions = roleOf(obj).actions
    if (actions === "read") return [readAction]
    if (actions === "rights") return [readAction, administerRightsAction]
    const record =
      actions === "noDelete"
        ? noDeleteActions(catalogKind.tabularSectionColumns !== undefined)
        : recordActions(catalogKind.tabularSectionColumns !== undefined)
    return parsePublicRead((obj as Catalog).publicRead)?.conditional === true
      ? [
          ...record.map((a) =>
            a === markDeletionAction ? unpublishingMarkDeletionAction : a
          ),
          publishAction,
          unpublishAction,
        ]
      : record
  },
  rightsExtents: ["any", "own", "dimension"],
  rightsContainer: true,
  rightsBinding: true,
  accessDimensionTarget: true,
  commandKernel: () => "object",
  sqlModule: "closed",
  materializes: "table",
  rowLevelSecurity: "enabled",
  authorTracking: true,
  scope: "required",
  declared: false,
  kindLabel: true,
  columnFields: ["attributes"],
  idElementFields: ["customActions"],
  valueElements: false,
  namedElementFields: ["predefinedItems"],
  ownerKinds: ["Catalog"],
  standardColumns,
  globalRoot: (obj) => roleOf(obj).globalRoot === true,
  languagesCatalog: (obj) => roleOf(obj).languagesCatalog === true,
  notMarked: (obj) => roleOf(obj).notMarked === true,
  provisioned: (obj) => roleOf(obj).provisioned === true,
  requiredScope: (obj) => roleOf(obj).requiredScope,
  codeForm: (obj) => roleOf(obj).codeForm,
  fixedColumns(obj) {
    const role = roleOf(obj).fixedColumns
    if ((obj as Catalog).hierarchyType !== "FoldersAndItems") return role
    // Група чи елемент — вибір під час створення.
    return {
      insert: role?.insert ?? [],
      update: [...(role?.update ?? []), "isFolder"],
    }
  },
  roleOwnership: (obj) => roleOf(obj).ownership,
  roleExtents: (obj) => roleOf(obj).extents,
  closedToAct: (obj) => roleOf(obj).closedToAct === true,
  erasable: (obj) => roleOf(obj).erasable === true,
  bodyFormat: (obj) => roleOf(obj).bodyFormat,
  roleOncePerProject: (obj) => roleOf(obj).oncePerProject === true,
  roleEveryUserGrant: (obj) => roleOf(obj).everyUserGrant,
  allowedFileKeys: (obj) => roleOf(obj).fileKeys,
  publishedRead: (obj) => roleOf(obj).publishedRead,
  predefinedSeed: (obj) => roleOf(obj).predefinedSeed,
  languageState: (obj) => roleOf(obj).languageState,
  standardTabularSections(obj) {
    const section = roleOf(obj).tabularSection
    return section === undefined ? [] : [section]
  },
  rightsSystem: (obj) => roleOf(obj).rightsSystem,
  numbering,
  numberingColumn: "code",
  catalogRole: (obj) => (obj as Catalog).role,
  systemRole: (obj) => (obj as Catalog).role !== undefined,
  tabularSectionColumns: () => tabularRowColumns(false),
  elementReferences: (obj) => [
    ...presentationElementReferences(obj),
    ...objectEventReferences(obj as Catalog),
    ...customActionReferences(obj as Catalog),
    ...choiceReferences(obj as Catalog),
    ...(roleOf(obj).ownership === undefined
      ? ownershipReferences(obj as Catalog, standardColumns(obj, undefined))
      : roleOwnershipReferences(roleOf(obj).ownership!)),
    ...bindingReferences(obj as Catalog, standardColumns(obj, undefined)),
    ...accessReferences(obj as Catalog, standardColumns(obj, undefined)),
    ...publicationReferences(obj as Catalog),
  ],
  projectReferences: (obj) => accessDimensionReferences(obj as Catalog),
  references(obj) {
    const catalog = obj as Catalog
    return [
      ...objectFieldReferences(catalog),
      ...presentationReferences(obj),
      ...basedOnReferences(catalog),
      ...numeratorReferences(catalog),
      ...standardRefReferences(
        standardColumns(catalog, undefined),
        "owners",
        catalog.owners,
        "/owners",
        "catalog.owner"
      ),
    ]
  },
}
