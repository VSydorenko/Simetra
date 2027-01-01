// Portions copied from PostgreSQL (https://github.com/postgres/postgres, branch REL_17_STABLE):
// src/backend/commands/indexcmds.c (ChooseIndexNameAddition,
// ChooseIndexColumnNames), src/backend/commands/tablecmds.c
// (ChooseForeignKeyConstraintNameAddition) — in nameAddition and
// indexColumnNames below.
// Portions Copyright (c) 1996-2024, PostgreSQL Global Development Group
// Portions Copyright (c) 1994, Regents of the University of California
// Licensed under the PostgreSQL License. Modified: translated from C to
// TypeScript; index key expressions are named only for the compiler's own
// `function(...)` keys (expressionColumnName), other expressions are not handled.

import {
  KIND_REGISTRY,
  expectsKindLabel,
  chooseConstraintName,
  makeObjectName,
  monthColumn,
  pgEnumTypeName,
  pgTypeOf,
  quoteIdent,
  dateInZone,
  searchColumnName,
  searchPrefixNormalization,
  singletonColumn,
  standardLogicalName,
  standardElementId,
  isObjectOrigin,
  postsMovements,
  type Attribute,
  type CatalogAttribute,
  type AttributeCase,
  type CarrierCopyOf,
  type CompositeIndexes,
  type CustomTable,
  type CustomTableColumn,
  type Deferrable,
  type DeferredConstraint,
  type DefaultValue,
  type MetadataRef,
  type PgQualifiedName,
  type ReferenceRole,
  type PhysicalColumn,
  type PhysicalEnumType,
  type PhysicalSnapshot,
  type PhysicalTable,
  type Project,
  type RegisterKeySpec,
  type ScopeKind,
  singleUuidKeyColumn,
  isScalarDefault,
  type StandardColumnDef,
  type TabularSection,
  type ValueType,
  type ObjectOrigin,
  type PhysicalOrigin,
  PAIR_LABEL_COLLATION,
} from "simetra/model"
import { compareStrings, valueAt } from "../diagnostics"
import { sha256HexSync } from "../sha256"
import { rightsAdminTables } from "../rights/admin-tables"
import { invitationKinds } from "../rights/invitations"
import { identitiesTable } from "../platform/identities"
import { numberingTables } from "../platform/numbering-tables"
import { signalOutboxTable } from "../platform/outbox"
import { storageTables } from "../platform/storage-tables"
import {
  bindingChain,
  bindingValue,
  type ObjectBinding,
} from "../rights/carriers"
import {
  carrierDeclarations,
  isRightsContainer,
  isUsers,
} from "../rights/facts"
import { objectKey, type ParsedObject } from "./files"
import { baseType, keyCodeFunctionName } from "../totals-names"
import {
  derivedSearchColumn,
  keyedSearchColumns,
  resolveSearch,
  searchFieldColumn,
} from "../search-fields"
import type { EffectiveNumberings } from "../numerators"
import { periodCheckExpression } from "../record-period"
import { COLUMN_NAME_ROLES, type ResolvedReference } from "./identity"
import {
  materializedStandardColumns,
  standardRefTargets,
  standardTargetRefs,
  usersCatalogOf,
  type StandardRefTargets,
} from "./standard-targets"

type ForeignKey = PhysicalTable["foreignKeys"][number]
type FkAction = ForeignKey["onDelete"]
type Index = PhysicalTable["indexes"][number]
type Element = Record<string, unknown>

/**
 * Мітки похідних таблиць регістра (`<регістр>_totals`,
 * `<регістр>_turnovers_month`). Одне джерело для стадії 3 і для `fix`, що
 * тримає ці імена зайнятими й рахує з ними ліміт довжини імені регістра.
 */
export const DERIVED_TABLE_LABELS = {
  totals: "totals",
  turnoversMonth: "turnovers_month",
} as const

/** NAMEDATALEN Postgres: межа, після якої доповнення з імен колонок не росте. */
const NAMEDATALEN = 64

/**
 * Де у файлах оголошено фізичний об'єкт — для діагностик стадії 4, що
 * вказують на `physicalName` чи явне ім'я обмеження, а не на весь файл.
 */
export interface PhysicalSource {
  schema: string
  name: string
  file: string
  pointer: string
  /** Колонки в порядку таблиці; `pointer` — у колонок з елементів файлу. */
  columns: { name: string; pointer?: string }[]
  /**
   * Явні імена обмежень та індексів; `relation` — ім'я займає `pg_class`
   * (індекс, первинний ключ, UNIQUE), а не лише простір обмежень таблиці.
   */
  explicitNames: { name: string; pointer: string; relation: boolean }[]
}

export interface ModelStageResult {
  physical: PhysicalSnapshot
  /** У порядку файлів, а всередині файлу — в порядку оголошення. */
  sources: PhysicalSource[]
  /** Оголошені у файлах `physicalName` — для перевірки зарезервованих слів. */
  declaredNames: { file: string; pointer: string; name: string }[]
  /**
   * CHECK реквізитів (обов'язковість шапки документа чи елемента довідника з
   * групами, порожнеча реквізиту в групи, непорожній рядок) з
   * ФАКТИЧНО призначеними іменами — контракт проведення бере `required` звідси,
   * а не перераховує вираз.
   */
  elementChecks: {
    objectId: string
    attributeId: string
    table: { schema: string; name: string }
    check: string
    /**
     * `required` — обов'язковість шапки документа чи елемента довідника з
     * групами; `folder` — реквізит, порожній у групи; `nonempty` — непорожній
     * рядок.
     */
    label: ElementCheckLabel
  }[]
  /**
   * Колонка кожного CHECK з однією колонкою виразу — за ФАКТИЧНО призначеним
   * іменем (ім'я обрізається до 63 байтів, тож його не розбирають). Каталог
   * рантайму мапить за нею `23514` на реквізит; у знімок не входить.
   */
  checkColumns: CheckColumn[]
  /**
   * Ланцюжок прив'язки кожного об'єкта з `containerBinding` за id (спека прав контейнера §2):
   * стадія 3 будує його раз, з індексу посилань і FK своїх таблиць, і за ним
   * кладе копії; стадія 4 судить за ним цикл, а контракт мапить імена. У
   * знімок не входить.
   */
  bindings: ReadonlyMap<string, ObjectBinding>
}

/** Мітки CHECK, що виражають умову реквізиту. */
export type ElementCheckLabel = "required" | "folder" | "nonempty"

/**
 * CHECK таблиці та колонки, які читає його вираз, у порядку колонок таблиці:
 * одна — для CHECK реквізиту, кілька — для правила рядка.
 */
export interface CheckColumn {
  table: { schema: string; name: string }
  check: string
  columns: string[]
}

/**
 * Як фізично виражена ціль посилання. `scope` — складений FK у межах скоупу:
 * `from` — колонка джерела, що несе значення скоупу, `to` — скоуп-колонка цілі.
 */
type Target =
  | {
      form: "foreignKey"
      schema: string
      table: string
      column: string
      scope?: { from: string; to: string }
    }
  | { form: "label"; labels: string[] }
  | { form: "pair"; discriminators: string[] }
  | { form: "none" }

/** Реквізит чи стандартна колонка до розкладу на колонки й обмеження. */
interface Field {
  name: string
  type: string
  array: boolean
  notNull: boolean
  /**
   * `required` скалярного String/Text: значення не порожнє після обрізання
   * пробілів. Окремий CHECK лише там, де `required` стало `NOT NULL`; у виду з
   * обов'язковістю при проведенні умова входить у CHECK шапки.
   */
  nonEmpty?: boolean
  default?: string
  /** Вираз генерованої колонки (`STORED`); з `default` несумісний. */
  generated?: string
  check?: string
  /** Умова меж числа (`bounds`): частини `AND`-ом; порожнє значення проходить. */
  bounds?: string
  /** Умова формату рядка (`format`): `pattern` і `minLength`. */
  format?: string
  primaryKey: boolean
  indexed: boolean
  /** Колонка — ключ рядка таблиці (не одинак і не скоуп-колонка). */
  rowKey?: boolean
  /** Стандартне посилання виду (власник, батько, автор): його індекс структурний. */
  standardRef?: boolean
  unique: boolean
  /** Унікальність без регістру: індекс по `lower(колонка)`, а не UNIQUE. */
  uniqueIgnoreCase?: boolean
  /**
   * Колонки власника чи батька (`uniqueWithin` реквізиту) між скоуп-колонкою
   * й колонкою поля в ключі унікальності.
   */
  uniqueWithin?: { columns: string[]; nullsNotDistinct: boolean }
  /** Умова часткового унікального індексу (див. StandardColumnDef). */
  partialUnique?: string
  /** Скоуп-колонка, що передує колонці в UNIQUE: унікальність у межах скоупу. */
  uniqueCarrier?: string
  /** Скоуп-колонка, з якої починається пошуковий індекс поля. */
  indexWithin?: string
  target: Target
  onDelete: FkAction
  origin: PhysicalColumn["origin"]
  pointer?: string
}

/**
 * Скоуп таблиці виду: вид і колонка, що несе значення скоупу. У звичайного
 * скоупленого об'єкта це додана скоуп-колонка (`own`), у кореня — його ключ,
 * у рядка ТЧ кореня — `parent_id`; без такої колонки (`undefined`) складений
 * FK з таблиці неможливий.
 */
interface TableScope {
  kind: ScopeKind
  carrier: string | undefined
  /** Таблиця має власну скоуп-колонку (не корінь). */
  own: boolean
  /**
   * Рядки таблиці належать одному значенню скоупу, тож UNIQUE тримається в
   * його межах. Лише таблиця самого кореня — ні: її рядки і є значеннями.
   */
  partitioned: boolean
}

/** Таблиця до призначення імен: `name` обмеження лише явне. */
interface PendingTable {
  schema: string
  name: string
  comment?: string
  origin: ObjectOrigin
  rowLevelSecurity: PhysicalTable["rowLevelSecurity"]
  /** Без `identity`: його послідовність отримує ім'я в `assignNames`. */
  columns: PhysicalColumn[]
  identityColumns: {
    column: string
    generation: NonNullable<PhysicalColumn["identity"]>["generation"]
  }[]
  /**
   * Колонка ключа рядка, якщо вона одинока в PK: лише така таблиця читається
   * списком за ключем, і лише їй пошуковий індекс дописує ключ останнім.
   */
  rowKey?: string
  primaryKey?: Omit<NonNullable<PhysicalTable["primaryKey"]>, "name"> & {
    name?: string
  }
  uniques: (Omit<PhysicalTable["uniques"][number], "name"> & {
    name?: string
  })[]
  /** `column` — єдина колонка виразу, що дає її ім'я в назві обмеження. */
  checks: {
    name?: string
    column?: string
    /** Мітка в імені обмеження; без неї — `check`. */
    label?: string
    /** Реквізит, чию умову виражає CHECK; для `elementChecks`. */
    elementId?: string
    expression: string
  }[]
  foreignKeys: (Omit<ForeignKey, "name"> & { name?: string })[]
  indexes: (Omit<Index, "name"> & { name?: string })[]
  /**
   * Похідні індекси виду (колонки в порядку ключа) — стають індексами після
   * всіх ключів таблиці, бо покриття перевіряється за ними всіма.
   */
  derivedIndexes: DerivedIndex[]
}

/**
 * FK колонки поля: той, що містить саме цю колонку, а решта його колонок —
 * скоуп-колонки таблиці. Так складений FK поля не сплутати з FK іншого поля,
 * що теж несе скоуп-колонку.
 */
export function fieldForeignKey<T extends { columns: readonly string[] }>(
  table: {
    columns: readonly Pick<PhysicalColumn, "name" | "origin">[]
    foreignKeys: readonly T[]
  },
  column: string
): T | undefined {
  const scopeColumns = new Set(
    table.columns
      .filter((c) => c.origin.scopeKindId !== undefined)
      .map((c) => c.name)
  )
  return table.foreignKeys.find(
    (fk) =>
      fk.columns.includes(column) &&
      fk.columns.every((c) => c === column || scopeColumns.has(c))
  )
}

/**
 * Фізичні колонки основної таблиці за id елемента: реквізит — за своїм UUID,
 * стандартний реквізит — за синтетичним id з канонічним ім'ям (той самий, що
 * дає індекс посилань), тож ефекти реєстру й посилання файлу читаються
 * однаково. Поліморфна пара дає обидві колонки.
 */
export function elementColumns(
  object: ParsedObject,
  table: { columns: readonly PhysicalColumn[] },
  style: AttributeCase
): Map<string, string[]> {
  const objectId = object.id ?? ""
  const byStandard = new Map(
    KIND_REGISTRY[object.kind]
      .standardColumns(object.data, undefined)
      .map((c) => [
        standardLogicalName(c, style),
        standardElementId(objectId, c),
      ])
  )
  const result = new Map<string, string[]>()
  for (const column of table.columns) {
    const id =
      column.origin.elementId ??
      (column.origin.standard === undefined
        ? undefined
        : byStandard.get(column.origin.standard))
    if (id === undefined) continue
    result.set(id, [...(result.get(id) ?? []), column.name])
  }
  return result
}

/** Об'єкт із носіями прав: основна таблиця, її скоуп і таблиці ТЧ. */
interface CarrierHost {
  object: ParsedObject
  main: PendingTable
  scope: TableScope | undefined
  /** `parent` — колонка рядка ТЧ з ключем власника. */
  sections: {
    table: PendingTable
    scope: TableScope | undefined
    parent: string | undefined
  }[]
}

/** Ролі індексу посилань, що називають кроки носіїв прав. */
const CARRIER_ROLES: ReadonlySet<ReferenceRole> = new Set<ReferenceRole>([
  "rights.carrier",
  "rights.carrierPath",
  "access.attribute",
])

function carrierRefKey(file: string, pointer: string, role: string): string {
  return `${file}\0${pointer}\0${role}`
}

/**
 * Ім'я копії носія шляху в основній таблиці: колонка першого кроку
 * й колонка цілі — копії двох шляхів через ту саму колонку не збігаються.
 */
// Колонка цілі — ціла мітка `makeObjectName`, тож у 63 байти вона не лишає
// місця навіть під `_`, і ім'я виходило б задовгим. Тоді обидві колонки
// скорочуються, а мітка — хеш пари (як `generatedTableFunctionName`): дві
// довгі колонки зі спільним початком не дають одного імені. Імена, що
// влазять, не змінюються — на них стоять наявні бази.
export function carrierCopyName(through: string, column: string): string {
  const plain = makeObjectName(through, undefined, column)
  if (new TextEncoder().encode(plain).length <= 63) return plain
  return makeObjectName(
    through,
    column,
    sha256HexSync(`${through}\0${column}`).slice(0, 8)
  )
}

/**
 * Елемент ключа похідного індексу; `order` лише там, де не `asc`, `opclass` —
 * лише там, де не клас типу за замовчуванням.
 */
interface DerivedIndexKey {
  column: string
  order?: "desc"
  opclass?: PgQualifiedName
}

/**
 * Похідний індекс разом із призначенням: навіщо він потрібен, а не лише які
 * колонки покриває. `search` — пошук і списки за реквізитом, `foreignKey` —
 * індекс під перевірку FK, `copy` — копія колонки носія, `structural` — два
 * індекси руху регістра (підсумки й обороти йдуть як `search`/`foreignKey`),
 * `prefix` — префіксний пошук за нормалізованою колонкою поля пошуку
 * (`text_pattern_ops`, одна колонка: ні скоупу, ні ключа рядка — складений
 * зі скоупом під політикою членства з підзапитом не діє, ADR-0097).
 */
interface DerivedIndex {
  purpose: "search" | "foreignKey" | "copy" | "structural" | "prefix"
  keys: DerivedIndexKey[]
}

/** Ключі з усіх колонок за зростанням — вид похідних індексів без порядку. */
function ascending(columns: readonly string[]): DerivedIndexKey[] {
  return columns.map((column) => ({ column }))
}

/**
 * Стадія 3 (спека П2 §5, §8.2–§8.3): фізичний знімок з реєстру видів —
 * стандартні колонки виду, колонки реквізитів, ключі, обмеження й індекси,
 * скоуп-колонки, `UNIQUE (scope, id)` і складені FK у межах скоупу (§6),
 * а також таблиці `CustomTable` і енам-типи `PgEnum` як є. Імена похідних
 * обмежень — за алгоритмом Postgres над іменами колонок, тож збігаються з
 * тими, що дала б сама БД; ім'я над виразом (безіменні CHECK та індекси з
 * виразом у `CustomTable`) Postgres бере з дерева виразу, тож для них стадія 4
 * вимагає явне ім'я.
 * Вхід — без помилок стадій 1–2: id, physicalName і цілі посилань є, а
 * колонки, названі в описі прийнятої таблиці, вже резолвлені в індексі
 * посилань стадії 2.
 */
export function buildModel(
  objects: readonly ParsedObject[],
  project: Project,
  references: readonly ResolvedReference[],
  numberings: EffectiveNumberings
): ModelStageResult {
  const builder = new SnapshotBuilder(objects, project, references, numberings)
  for (const object of objects) builder.add(object)
  const result = withIdentities(builder.finish(), objects)
  return {
    ...result,
    physical: {
      ...result.physical,
      tables: [
        ...result.physical.tables,
        ...rightsAdminTables(
          objects,
          invitationKinds(objects, references, project).length > 0,
          objects.some(isUsers)
        ),
        signalOutboxTable(),
        ...numberingTables(),
        ...storageTables(objects),
      ].sort(bySchemaAndName),
    },
  }
}

/**
 * Довідник «Користувачі» вмикає платформний шар (спека П2 §8.3): його похідна
 * таблиця `simetra.identities` — частина знімка, тож граф порядку, хеш,
 * `explain` і межа звірки бачать її разом із моделлю. Таблиця в
 * зарезервованій схемі імен застосунку не займає, тож додається після
 * призначення імен.
 */
function withIdentities(
  result: ModelStageResult,
  objects: readonly ParsedObject[]
): ModelStageResult {
  const users = usersCatalogOf(objects)
  const usersTable =
    users === undefined
      ? undefined
      : result.physical.tables.find(
          (t) =>
            isObjectOrigin(t.origin) &&
            t.origin.objectId === users.id &&
            t.origin.tabularSectionId === undefined &&
            t.origin.part === undefined
        )
  if (users === undefined || usersTable === undefined) return result
  return {
    ...result,
    physical: {
      ...result.physical,
      tables: [
        ...result.physical.tables,
        identitiesTable(users, usersTable),
      ].sort(bySchemaAndName),
    },
  }
}

class SnapshotBuilder {
  private readonly byKey: Map<string, ParsedObject>
  private readonly style: AttributeCase
  private readonly tables: PendingTable[] = []
  private readonly enumTypes: PhysicalEnumType[] = []
  private readonly sources: PhysicalSource[] = []
  private readonly declaredNames: ModelStageResult["declaredNames"] = []
  private readonly scopeKinds: Map<string, ScopeKind>
  /** Об'єкт-корінь → вид, чиїм коренем він є. */
  private readonly rootKinds: Map<string, ScopeKind>
  /** `файл\0pointer` → id колонки, яку там названо (індекс стадії 2). */
  private readonly columnRefs: Map<string, string>
  /** id колонки (зокрема синтетичний стандартної) → її фізичне ім'я. */
  private readonly columnNames: Map<string, string>
  /** id прийнятої таблиці → id її скоуп-колонки (індекс стадії 2). */
  private readonly scopeColumns: Map<string, string>
  /**
   * id елемента з типовим значенням-перерахуванням (реквізит, вимір, ресурс;
   * у константи — сам об'єкт) → мітка значення. Ім'я значення резолвила
   * стадія 2; тут — лише id → мітка, без другого читання імені.
   */
  private readonly enumDefaultLabels: Map<string, string>
  /** Цілі стандартних посилань від проєкту; немає цілі — колонка без FK (стадія 4). */
  private readonly targets: StandardRefTargets
  private readonly byId: Map<string, ParsedObject>
  /** `файл\0pointer\0роль` → id елемента, який називає крок носія прав. */
  private readonly carrierRefs: Map<string, string>
  /** Об'єкти з носіями прав, чиї таблиці отримують копії носіїв у `finish`. */
  private readonly carrierHosts: CarrierHost[] = []
  private readonly bindings = new Map<string, ObjectBinding>()
  /**
   * Таблиці рухів з парою реєстратора: інваріант реєстратора (`docs/architecture/posting.md`
   * «Інваріант реєстратора») добудовується в `finish`, коли основні таблиці документів уже є.
   */
  private readonly recorderHosts: {
    table: PendingTable
    /** `recorder_type`, `recorder_id`. */
    recorder: string[]
    documents: ParsedObject[]
  }[] = []
  /** Основні таблиці об'єктів, чиї поля пошуку отримують колонки в `finish`. */
  private readonly searchHosts: {
    object: ParsedObject
    table: PendingTable
  }[] = []
  /**
   * FK прийнятих таблиць з ціллю-ключем виду (`docs/architecture/rights.md`
   * «Обсяг: власність, контейнер, вимір»): колонки цілі — у `finish`, коли
   * таблицю цілі вже побудовано, бо колонку скоупу впізнають за походженням
   * (`origin.scopeKindId`), а не за іменем.
   */
  private readonly keyTargets: {
    table: PendingTable
    foreignKey: PendingTable["foreignKeys"][number]
    target: ParsedObject
    key: KindKey
  }[] = []

  constructor(
    objects: readonly ParsedObject[],
    private readonly project: Project,
    references: readonly ResolvedReference[],
    private readonly numberings: EffectiveNumberings
  ) {
    this.byKey = new Map(objects.map((o) => [objectKey(o.kind, o.name), o]))
    this.byId = new Map(objects.map((o) => [o.id ?? "", o]))
    this.carrierRefs = new Map(
      references
        .filter((r) => CARRIER_ROLES.has(r.role))
        .map((r) => [
          carrierRefKey(r.from.file, r.from.pointer, r.role),
          r.to.id,
        ])
    )
    this.targets = standardRefTargets(objects, project)
    this.style = project.naming.attributeCase
    this.scopeKinds = new Map(project.scopeKinds.map((k) => [k.name, k]))
    this.rootKinds = new Map(
      project.scopeKinds.flatMap((kind) =>
        "object" in kind.root
          ? [[objectKey(kind.root.object.kind, kind.root.object.name), kind]]
          : []
      )
    )
    this.columnRefs = new Map(
      references
        .filter((r) => COLUMN_NAME_ROLES.has(r.role))
        .map((r) => [`${r.from.file}\0${r.from.pointer}`, r.to.id])
    )
    this.columnNames = new Map(objects.flatMap(physicalColumnsById))
    this.scopeColumns = new Map(
      references
        .filter((r) => r.role === "customTable.scopeColumn")
        .map((r) => [r.from.objectId, r.to.id])
    )
    this.enumDefaultLabels = enumDefaultLabels(objects, references)
  }

  add(object: ParsedObject): void {
    const def = KIND_REGISTRY[object.kind]
    const data = object.data as Element
    const schema = this.schemaOf(object)
    const name = physicalNameOf(object)
    const origin = { objectId: object.id ?? "" }
    // physicalName перерахування — не ідентифікатор БД (таблиці немає), тож
    // перевіряються лише імена того, що матеріалізується.
    if (def.materializes === "none") return
    this.declare(object.file, "/physicalName", name)

    if (def.materializes === "enumType") {
      this.enumTypes.push({
        schema,
        name,
        values: [...(data.values as string[])],
        origin,
      })
      this.sources.push({
        schema,
        name,
        file: object.file,
        pointer: "/physicalName",
        columns: [],
        explicitNames: [],
      })
      return
    }

    // Прийнята таблиця описана фізично повністю (спека §4): нічого не
    // виводиться, тож її форма береться з файлу, а не з виду.
    if (isDeclaredTable(object)) {
      this.addDeclaredTable(object, data as unknown as CustomTable)
      return
    }

    const main = this.pendingTable(schema, name, origin, object)
    const kind = this.scopeKindOf(object)
    const root = kind !== undefined && this.isRoot(object, kind)
    const key = keyColumnOf(object)
    const scope: TableScope | undefined =
      kind === undefined
        ? undefined
        : root
          ? { kind, carrier: key, own: false, partitioned: false }
          : {
              kind,
              carrier: kind.physicalName!,
              own: true,
              partitioned: true,
            }
    const registerKeys = def.registerKeys?.(data)
    const standard = materializedStandardColumns(
      def.standardColumns(data, this.numberings.get(object.id ?? "")),
      data,
      this.targets
    )
    const dimensions =
      registerKeys === undefined ? [] : (data.dimensions as Attribute[])
    const singleton = registerSingletonOf(object)
    const degenerate = singleton !== undefined
    const standardFields = new Map<StandardColumnDef, Field>()
    const fields = this.withScope(
      singleton !== undefined ? [singleton, ...standard] : standard,
      scope,
      (column) => {
        const field = this.standardField(column, object, main, scope)
        standardFields.set(column, field)
        return field
      }
    )
    const dimensionFields: Field[] = []
    const requiredHeader: Field[] = []
    // Група має лише стандартні реквізити: умову кожного власного тримає
    // CHECK, а не `NOT NULL`, бо група обов'язкового не має.
    const folder = [...standardFields].find(
      ([column]) => column.logicalName === FOLDER
    )?.[1].name
    const ownFields: { field: Field; required: boolean }[] = []
    // Логічне ім'я → поле таблиці для `indexes`: стандартні реквізити в обох
    // стилях імен і власні реквізити.
    const named = this.standardFieldsByName(standardFields)
    // Колонкові поля й їхній порядок дає реєстр: у регістра — виміри,
    // ресурси, реквізити, у решти видів — лише реквізити.
    for (const field of def.columnFields) {
      // Лише довідник має `uniqueWithin` у схемі; в інших видів поле порожнє.
      const list = data[field] as CatalogAttribute[]
      list.forEach((attribute, index) => {
        const built = this.attributeField(
          attribute,
          `/${field}/${index}`,
          scope,
          def.requiredOnPost === true || folder !== undefined,
          withinColumnsOf(standard, attribute)
        )
        if (folder !== undefined) {
          ownFields.push({
            field: built,
            required: attribute.required === true,
          })
        }
        if (def.requiredOnPost === true && attribute.required) {
          requiredHeader.push(built)
        }
        // Вимір `NOT NULL` лише за `required` (attributeField): порожнє
        // значення ключа — це `NULL`, а ключ запису його зіставляє.
        if (field === "dimensions" && registerKeys !== undefined) {
          dimensionFields.push(built)
        }
        // Адитивний ресурс сумується в залишки й обороти: порожнє значення
        // зіпсувало б суму, а платформного DEFAULT рух не має — значення дає
        // кожен рух (спека §7).
        if (field === "resources" && registerKeys?.additiveResources === true) {
          built.notNull = true
        }
        fields.push(built)
        named.set(attribute.name, built)
        this.declare(
          object.file,
          `/${field}/${index}/physicalName`,
          attribute.physicalName!
        )
      })
    }
    const columnsOf = this.addTable(main, fields, object.file, "/physicalName")
    this.searchHosts.push({ object, table: main })
    if (def.compositeIndexes === true) {
      this.addCompositeIndexes(
        main,
        [
          ...(def.standardIndexes?.(data) ?? []),
          ...(data as { indexes: CompositeIndexes }).indexes,
        ],
        named,
        columnsOf,
        scope
      )
    }
    if (requiredHeader.length > 0) {
      const posted = [...standardFields].find(
        ([column]) => column.logicalName === "posted"
      )![1].name
      for (const field of requiredHeader) {
        const columns = columnsOf.get(field)!
        main.checks.push({
          label: REQUIRED_LABEL,
          column: columns[0]!,
          elementId: field.origin.elementId,
          expression: requiredOnPostExpression(
            posted,
            columns,
            field.nonEmpty === true
          ),
        })
      }
    }
    if (folder !== undefined) {
      for (const { field, required } of ownFields) {
        const columns = columnsOf.get(field)!
        // Дві умови, а не одна: `required` додає чи знімає лише свою, тож план
        // не перебудовує умову групи, а дозволу просить саме зняття `required`.
        const own = { column: columns[0]!, elementId: field.origin.elementId }
        main.checks.push({
          ...own,
          label: FOLDER_LABEL,
          expression: emptyInFolderExpression(folder, columns),
        })
        if (required)
          main.checks.push({
            ...own,
            label: REQUIRED_LABEL,
            expression: requiredForItemExpression(
              folder,
              columns,
              field.nonEmpty === true
            ),
          })
      }
    }
    if (registerKeys !== undefined) {
      const columns = (field: Field | undefined) =>
        field === undefined ? [] : (columnsOf.get(field) ?? [])
      const standardOf = (match: (column: StandardColumnDef) => boolean) =>
        columns([...standardFields].find(([column]) => match(column))?.[1])
      const period = standardOf((column) => column.logicalName === PERIOD)
      const recorder = standardOf((column) => column.ref === "recorders")
      this.addRegisterKeys(main, registerKeys, degenerate, scope, {
        period,
        dimensions: dimensionFields.flatMap(columns),
        recorder,
        lineNumber: standardOf((column) => column.logicalName === LINE_NUMBER),
      })
      // Період — частина ключа запису, тож необрізаний момент став би другим
      // записом того самого періоду. Правило тримає таблиця, а не лише функції
      // запису: запис старої функції, що чекав на замок `apply`, і пряме
      // вставлення повз ядро інакше поклали б старий період.
      const [periodColumn] = period
      const truncated =
        periodColumn === undefined || !registerKeys.recordKeyUnique
          ? undefined
          : periodCheckExpression(object, periodColumn, this.project.timezone)
      if (truncated !== undefined)
        main.checks.push({
          label: TRUNCATED_LABEL,
          column: periodColumn!,
          expression: truncated,
        })
      const recorderColumn = standard.find((c) => c.ref === "recorders")
      if (recorderColumn !== undefined && recorder.length === 2) {
        this.recorderHosts.push({
          table: main,
          recorder,
          documents: this.standardTargets(recorderColumn, object),
        })
      }
      // Код ключа (`docs/architecture/registers.md` «Таблиці й правила компілятора») — лише регістр залишків: читання
      // для контролю залишку звужує за ним рухи й обидві похідні таблиці.
      const keyCode = registerKeys.totals
        ? keyCodeExpression(
            { schema, name },
            [
              ...(scope?.carrier !== undefined ? [scope.carrier] : []),
              ...dimensionFields.flatMap(columns),
            ].map((column) => ({
              name: column,
              type: main.columns.find((c) => c.name === column)!.type,
            }))
          )
        : undefined
      if (keyCode !== undefined) {
        // Межа моменту (`period`, реєстратор) іде за кодом: рухи ключа до
        // моменту читаються одним діапазоном індексу.
        main.indexes.push(
          codeIndex(
            keyCode,
            [...period, ...recorder].map((c) => ({ column: c }))
          )
        )
      }
      if (registerKeys.turnoversMonth !== undefined) {
        addArrayShapeChecks(main, dimensionFields, columnsOf)
      }
      if (registerKeys.totals) {
        this.addTotals(object, schema, name, origin, dimensions, scope, keyCode)
      }
      if (registerKeys.turnoversMonth !== undefined) {
        this.addTurnoversMonth(
          object,
          schema,
          name,
          origin,
          dimensions,
          scope,
          registerKeys.turnoversMonth.split,
          keyCode
        )
      }
    }
    // Ціль складених FK у межах скоупу (спека §6).
    if (scope?.own === true && key !== undefined) {
      main.uniques.push({
        columns: [scope.carrier!, key],
        nullsNotDistinct: false,
      })
    }
    this.addMembershipKey(main, object, scope)
    // Ціль складеного FK інваріанта реєстратора: рухи посилаються на пару
    // `(id, posted)` шапки, тож вона мусить бути унікальною (`docs/architecture/posting.md` «Інваріант реєстратора»).
    if (postsMovements(object.kind, data)) {
      // Те саме джерело, що й ціль FK реєстратора (`addRecorderInvariant`).
      const posted = postedColumnOf(object)
      if (key !== undefined && posted !== undefined) {
        main.uniques.push({ columns: [key, posted], nullsNotDistinct: false })
      }
    }

    const sections =
      def.tabularSectionColumns === undefined
        ? []
        : (data.tabularSections as TabularSection[])
    const sectionTables: CarrierHost["sections"] = []
    sections.forEach((section, index) => {
      const built = this.addSection(object, main, scope, {
        id: section.id ?? "",
        name: section.physicalName!,
        pointer: `/tabularSections/${index}`,
        standard: [],
        attributes: section.attributes,
        indexes: section.indexes,
      })
      sectionTables.push(built)
    })
    // Стандартна ТЧ (дельта «Ролей») будується тим самим шляхом, що ТЧ з
    // файлу: скоуп рядка, складений FK на власника й каскад — ті самі.
    for (const section of def.standardTabularSections?.(data) ?? []) {
      const built = this.addSection(object, main, scope, {
        id: standardElementId(origin.objectId, section),
        name: makeObjectName(name, undefined, section.physicalSuffix),
        standard: section.columns(),
        attributes: [],
        indexes: [],
      })
      sectionTables.push(built)
    }
    // Регістр копій не має (`docs/architecture/rights.md` «Копії носіїв»):
    // носій `access` — лише його вимір, а похідні таблиці несуть той самий
    // вимір власною колонкою.
    if (def.rightsExtents.length > 0 && registerKeys === undefined) {
      this.carrierHosts.push({ object, main, scope, sections: sectionTables })
    }
  }

  /**
   * Таблиця ТЧ: стандартні колонки рядка виду, далі колонки самої ТЧ —
   * стандартні (у стандартної ТЧ) і реквізити (у ТЧ з файлу). `pointer` —
   * місце ТЧ у файлі; у стандартної його немає, тож її ім'я, як ім'я похідної
   * таблиці регістра, вказує на `physicalName` об'єкта.
   */
  private addSection(
    object: ParsedObject,
    main: PendingTable,
    scope: TableScope | undefined,
    section: {
      id: string
      name: string
      pointer?: string
      standard: readonly StandardColumnDef[]
      attributes: readonly Attribute[]
      indexes: CompositeIndexes
    }
  ): CarrierHost["sections"][number] {
    const def = KIND_REGISTRY[object.kind]
    const { pointer } = section
    const table = this.pendingTable(
      main.schema,
      section.name,
      { objectId: object.id ?? "", tabularSectionId: section.id },
      object
    )
    const rowColumns = [
      ...(def.tabularSectionColumns?.(object.data) ?? []),
      ...section.standard,
    ]
    // Рядок ТЧ кореня несе скоуп у `parent_id` — окрема колонка лише
    // дублювала б його.
    const parent = rowColumns.find((c) => c.ref === "owningObject")
    const rowScope: TableScope | undefined =
      scope === undefined || scope.own
        ? scope
        : {
            kind: scope.kind,
            carrier: parent?.physicalName,
            own: false,
            partitioned: true,
          }
    const rowStandard = new Map<StandardColumnDef, Field>()
    const sectionFields = this.withScope(rowColumns, rowScope, (column) => {
      const field = this.standardField(column, object, main, rowScope)
      rowStandard.set(column, field)
      return field
    })
    const sectionNamed = this.standardFieldsByName(rowStandard)
    section.attributes.forEach((attribute, i) => {
      const built = this.attributeField(
        attribute,
        `${pointer}/attributes/${i}`,
        rowScope,
        def.requiredOnPost === true
      )
      sectionFields.push(built)
      sectionNamed.set(attribute.name, built)
      this.declare(
        object.file,
        `${pointer}/attributes/${i}/physicalName`,
        attribute.physicalName!
      )
    })
    const namePointer =
      pointer === undefined ? "/physicalName" : `${pointer}/physicalName`
    if (pointer !== undefined)
      this.declare(object.file, namePointer, table.name)
    const sectionColumns = this.addTable(
      table,
      sectionFields,
      object.file,
      namePointer
    )
    if (def.compositeIndexes === true) {
      this.addCompositeIndexes(
        table,
        section.indexes,
        sectionNamed,
        sectionColumns,
        rowScope
      )
    }
    return { table, scope: rowScope, parent: parent?.physicalName }
  }

  private standardFieldsByName(
    standardFields: ReadonlyMap<StandardColumnDef, Field>
  ): Map<string, Field> {
    const named = new Map<string, Field>()
    for (const [column, field] of standardFields) {
      named.set(column.logicalName, field)
      named.set(standardLogicalName(column, this.style), field)
    }
    return named
  }

  /**
   * Складені індекси `indexes`: носій скоупу йде першим (запити об'єкта
   * завжди несуть предикат скоупу), поліморфний реквізит дає обидві колонки
   * пари. Невідоме чи повторене ім'я відсіяла стадія 4, тут їх немає. Покриті
   * префіксом іншого індексу чи ключа відкидає materializeIndexes.
   */
  private addCompositeIndexes(
    table: PendingTable,
    declared: CompositeIndexes,
    named: ReadonlyMap<string, Field>,
    columnsOf: ReadonlyMap<Field, string[]>,
    scope: TableScope | undefined
  ): void {
    for (const index of declared) {
      const keys: DerivedIndexKey[] = index.attributes.flatMap((part) => {
        const [name, order] =
          typeof part === "string" ? [part, undefined] : [part.name, part.order]
        return (columnsOf.get(named.get(name)!) ?? []).map((column) => ({
          column,
          ...(order !== undefined ? { order } : {}),
        }))
      })
      const lead = indexWithin(scope).indexWithin
      table.derivedIndexes.push({
        purpose: "search",
        keys:
          lead === undefined || keys[0]?.column === lead
            ? keys
            : [{ column: lead }, ...keys],
      })
    }
  }

  /**
   * Ключі й індекси таблиці рухів (спека §7): PK реєстратора (за його
   * наявності), UNIQUE NULLS NOT DISTINCT ключа запису і, де їх вимагає вид,
   * індекси рухів `(носій, виміри…, period, recorder_type, recorder_id)` та
   * `(носій, period)`. Реєстратор у кінці індексу: межа `balance` з
   * реєстратором (регістри «Віртуальні таблиці») читає рухи за впорядкованою трійкою
   * `(period, recorder_type, recorder_id)`. Покриті префіксом ключів індекси
   * відкидає materializeIndexes.
   */
  private addRegisterKeys(
    table: PendingTable,
    keys: RegisterKeySpec,
    degenerate: boolean,
    scope: TableScope | undefined,
    columns: {
      period: string[]
      dimensions: string[]
      /** Пара `recorder_type`/`recorder_id` без номера рядка. */
      recorder: string[]
      lineNumber: string[]
    }
  ): void {
    const carrier = scope?.carrier !== undefined ? [scope.carrier] : []
    const { period, dimensions, recorder, lineNumber } = columns
    // Вироджений ключ уже дав одинак (чи скоуп-колонка замість нього).
    // Ключ запису — носій, виміри…, period і, де вид цього вимагає, реєстратор.
    const recordKey = [
      ...carrier,
      ...dimensions,
      ...period,
      ...(keys.recordKeyRecorder === true ? recorder : []),
    ]
    if (keys.movementsPrimaryKey === "recorder") {
      if (recorder.length > 0) {
        table.primaryKey = { columns: [...recorder, ...lineNumber] }
      }
    }
    if (keys.recordKeyUnique && !degenerate) {
      table.uniques.push({ columns: recordKey, nullsNotDistinct: true })
    }
    if (keys.movementIndexes && period.length > 0) {
      table.derivedIndexes.push({
        purpose: "structural",
        keys: ascending([...carrier, ...dimensions, ...period, ...recorder]),
      })
      table.derivedIndexes.push({
        purpose: "structural",
        keys: ascending([...carrier, ...period]),
      })
    }
  }

  /**
   * Поточні підсумки регістра залишків (спека §7): носій скоупу, виміри з
   * тими самими FK і ресурси `NOT NULL DEFAULT 0` — рядок з'являється з
   * першим рухом ключа, тож відсутнє значення ресурсу означає нуль.
   * Вимір `NOT NULL` лише за `required`, тож ключ — `UNIQUE NULLS NOT
   * DISTINCT`, а не PK: PK не допускає `NULL`. Без вимірів ключ — одинак (чи
   * скоуп-колонка замість нього).
   * UNIQUE полів і пошукові індекси ресурсів тут не повторюються: підсумки
   * похідні, а рядок знаходять за ключем; `indexed` вимірів лишається.
   */
  private addTotals(
    object: ParsedObject,
    schema: string,
    register: string,
    origin: ObjectOrigin,
    dimensions: readonly Attribute[],
    scope: TableScope | undefined,
    keyCode: string | undefined
  ): void {
    const table = this.pendingTable(
      schema,
      makeObjectName(register, undefined, DERIVED_TABLE_LABELS.totals),
      { ...origin, part: "totals" },
      object
    )
    const standard = dimensions.length === 0 ? [singletonColumn()] : []
    const fields = this.withScope(standard, scope, (column) =>
      this.standardField(column, object, table, scope)
    )
    const dimensionFields = this.derivedDimensions(dimensions, scope)
    const resources = (object.data as Element).resources as Attribute[]
    const resourceFields = resources.map((attribute, index) =>
      this.derivedResource(attribute, index, scope)
    )
    fields.push(...dimensionFields, ...resourceFields)
    const columnsOf = this.addTable(table, fields, object.file, "/physicalName")
    this.addDerivedKey(
      table,
      scope,
      dimensionFields.flatMap((field) => columnsOf.get(field) ?? [])
    )
    addArrayShapeChecks(table, dimensionFields, columnsOf)
    if (keyCode !== undefined) table.indexes.push(codeIndex(keyCode, []))
  }

  /**
   * Місячні обороти регістра накопичення: рядок на `(носій, виміри…, місяць)`.
   * Оборотний регістр веде одне значення ресурсу, регістр залишків — пару
   * прихід/витрата, бо з неї виходять і оборот, і залишок на межі місяця.
   * Місяць рахується за поясом проєкту (`truncatedPeriodExpression`), тож
   * тут лише колонка `date`; вираз лежить у контракті.
   */
  private addTurnoversMonth(
    object: ParsedObject,
    schema: string,
    register: string,
    origin: ObjectOrigin,
    dimensions: readonly Attribute[],
    scope: TableScope | undefined,
    split: boolean,
    keyCode: string | undefined
  ): void {
    const table = this.pendingTable(
      schema,
      makeObjectName(register, undefined, DERIVED_TABLE_LABELS.turnoversMonth),
      { ...origin, part: "turnoversMonth" },
      object
    )
    // Скоуп-колонка (за її наявності) іде першою, а ключа-одинака тут немає.
    const fields = this.withScope([], scope, (column) =>
      this.standardField(column, object, table, scope)
    )
    const dimensionFields = this.derivedDimensions(dimensions, scope)
    const month = this.standardField(monthColumn(), object, table, scope)
    const resources = (object.data as Element).resources as Attribute[]
    const resourceFields = resources.flatMap((attribute, index) => {
      const field = this.derivedResource(attribute, index, scope)
      return split
        ? ["receipt", "expense"].map((label) => ({
            ...field,
            name: makeObjectName(attribute.physicalName!, undefined, label),
          }))
        : [field]
    })
    fields.push(...dimensionFields, month, ...resourceFields)
    const columnsOf = this.addTable(table, fields, object.file, "/physicalName")
    this.addDerivedKey(table, scope, [
      ...dimensionFields.flatMap((field) => columnsOf.get(field) ?? []),
      ...(columnsOf.get(month) ?? []),
    ])
    addArrayShapeChecks(table, dimensionFields, columnsOf)
    if (keyCode !== undefined) {
      table.indexes.push(
        codeIndex(
          keyCode,
          (columnsOf.get(month) ?? []).map((column) => ({ column }))
        )
      )
    }
    // Покривний індекс гілки оборотів (регістри «Таблиці й правила компілятора»): читання по тенанту й місяцю
    // бере виміри й ресурси з індексу, не звертаючись до таблиці.
    const monthColumns = columnsOf.get(month) ?? []
    table.indexes.push({
      unique: false,
      method: "btree",
      keys: [
        ...(scope?.carrier !== undefined ? [scope.carrier] : []),
        ...monthColumns,
      ].map((column) => ({ column })),
      include: [
        ...dimensionFields.flatMap((field) => columnsOf.get(field) ?? []),
        ...resourceFields.flatMap((field) => columnsOf.get(field) ?? []),
      ],
      nullsNotDistinct: false,
    })
  }

  /** Виміри похідної таблиці: `NOT NULL` лише `required`, без UNIQUE полів. */
  private derivedDimensions(
    dimensions: readonly Attribute[],
    scope: TableScope | undefined
  ): Field[] {
    return dimensions.map((attribute, index) => ({
      ...this.attributeField(attribute, `/dimensions/${index}`, scope),
      unique: false,
    }))
  }

  /** Ресурс похідної таблиці: `NOT NULL DEFAULT 0` — відсутнє означає нуль. */
  private derivedResource(
    attribute: Attribute,
    index: number,
    scope: TableScope | undefined
  ): Field {
    return {
      ...this.attributeField(attribute, `/resources/${index}`, scope),
      notNull: true,
      default: "0",
      indexed: false,
      unique: false,
    }
  }

  /**
   * Ключ похідної таблиці: `UNIQUE` носія скоупу й `keyColumns`, завжди
   * `NULLS NOT DISTINCT` (вимір може бути `NULL`, PK його не допускає). Без
   * ключових колонок (підсумки без вимірів) ключ уже дає одинак чи
   * скоуп-колонка (`withScope`), тож тут нічого додавати.
   */
  private addDerivedKey(
    table: PendingTable,
    scope: TableScope | undefined,
    keyColumns: string[]
  ): void {
    if (keyColumns.length === 0) return
    table.uniques.push({
      columns: [
        ...(scope?.carrier !== undefined ? [scope.carrier] : []),
        ...keyColumns,
      ],
      nullsNotDistinct: true,
    })
  }

  finish(): ModelStageResult {
    this.resolveKeyTargets()
    // Копії — після всіх таблиць: копія шляху бере тип колонки цілі, а та
    // могла бути побудована пізніше за об'єкт носія.
    for (const host of this.carrierHosts) this.addCarrierCopies(host)
    for (const host of this.searchHosts) this.addSearchColumns(host)
    for (const host of this.recorderHosts) this.addRecorderInvariant(host)
    // Імена призначаються в порядку знімка, а явні імена резервуються наперед
    // в усій схемі, тож знімок самоузгоджений: жодне похідне ім'я не збігається
    // з іншим. Postgres за колізій обрав би інакше (він не знає наперед про
    // явні імена пізніших таблиць), тож рендер не покладається на його вибір і
    // виводить кожне ім'я явно зі знімка.
    for (const table of this.tables) materializeIndexes(table)
    const pending = [...this.tables].sort(bySchemaAndName)
    const { tables, elementChecks, checkColumns } = assignNames(pending)
    return {
      physical: {
        tables,
        enumTypes: [...this.enumTypes].sort(bySchemaAndName),
      },
      sources: this.sources,
      declaredNames: this.declaredNames,
      elementChecks,
      checkColumns,
      bindings: this.bindings,
    }
  }

  /**
   * Колонки цілі FK на ключ виду. Форму, якої ціль не має (`scopedRef` на
   * корінь чи вид без скоупу), звітує стадія 4 (`customTable.fk-target-not-key`);
   * тут такий FK просто не будується, як і FK на ціль без таблиці.
   */
  private resolveKeyTargets(): void {
    for (const { table, foreignKey, target, key } of this.keyTargets) {
      const main = mainTableIn(this.tables, target.id)
      const columns =
        main === undefined ? undefined : kindKeyColumns(target, main, key)
      if (columns === undefined) {
        table.foreignKeys.splice(table.foreignKeys.indexOf(foreignKey), 1)
      } else {
        foreignKey.references.columns = columns
      }
    }
  }

  // --- Копії носіїв прав ---------------------------------------------------

  /**
   * Денормалізовані копії носіїв прав (`docs/architecture/rights.md` «Копії
   * носіїв»): шлях дає копію кінцевого значення в основній таблиці, а кожна ТЧ
   * — копію кінцевого значення кожного носія власника (прямого — його колонки,
   * шляху — копії шляху). Політики ТЧ і шляху тоді — ті самі некорельовані
   * форми, що й власника, без підзапиту до іншої таблиці. Носій-ключ копії не
   * має: його значення в ТЧ — сам `parent_id`. Крок, якого стадія 3 не може
   * резолвити, чи шлях через прийняту таблицю копії не дає — їх звітує
   * стадія 4.
   */
  private addCarrierCopies(host: CarrierHost): void {
    const { object, main } = host
    const values: { name: string; type: string }[] = []
    for (const { carrier, pointer, field, role } of carrierDeclarations(
      object
    )) {
      if (field === "containerBinding") {
        const value = this.bindingCopy(object, main, host.scope)
        if (value !== undefined) values.push(value)
        continue
      }
      const headPointer = typeof carrier === "string" ? pointer : `${pointer}/0`
      const head = this.carrierColumn(object, main, headPointer, role)
      if (head === undefined) continue
      if (typeof carrier === "string") {
        const key =
          main.primaryKey?.columns.length === 1 &&
          main.primaryKey.columns[0] === head.name
        if (!key) values.push(head)
        continue
      }
      const found = this.refTarget(main, head.name)
      // Тригер поширення лежав би на прийнятій таблиці
      // (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»).
      if (found === undefined) continue
      const { table: target, object: targetObject } = found
      const tail = this.carrierColumn(
        targetObject,
        target,
        `${pointer}/1`,
        "rights.carrierPath",
        object.file
      )
      if (tail === undefined) continue
      const copy = {
        name: carrierCopyName(head.name, tail.name),
        type: tail.type,
      }
      this.addCopy(main, host.scope, copy, {
        table: { schema: target.schema, name: target.name },
        column: tail.name,
        through: head.name,
      })
      values.push(copy)
    }
    const owner = { schema: main.schema, name: main.name }
    for (const section of host.sections) {
      if (section.parent === undefined) continue
      for (const value of values) {
        this.addCopy(section.table, section.scope, value, {
          table: owner,
          column: value.name,
          through: section.parent,
        })
      }
    }
  }

  /**
   * Носій прив'язки в основній таблиці (спека прав контейнера §2):
   * пряма прив'язка — сама колонка реквізиту (ключ — без копії), ланцюжок —
   * копія прив'язки цілі. Граф обходить кроки за індексом посилань стадії 2
   * й FK вже побудованих таблиць — єдине виведення ланцюжка (`bindings`); на
   * циклі, нижче за ним чи без контейнера носія немає — це звітує стадія 4.
   */
  private bindingCopy(
    object: ParsedObject,
    main: PendingTable,
    scope: TableScope | undefined
  ): { name: string; type: string } | undefined {
    const hopOf = (o: ParsedObject) => {
      const table = o === object ? main : mainTableIn(this.tables, o.id)
      if (table === undefined) return undefined
      const column = this.carrierColumn(
        o,
        table,
        "/containerBinding",
        "rights.carrier"
      )
      if (column === undefined) return undefined
      const key =
        table.primaryKey?.columns.length === 1 &&
        table.primaryKey.columns[0] === column.name
      const target = key ? o : this.refTarget(table, column.name)?.object
      return target === undefined
        ? undefined
        : { object: o, column: column.name, target }
    }
    const chain = bindingChain(object, hopOf, isRightsContainer)
    this.bindings.set(
      object.id!,
      chain.ok
        ? {
            ok: true,
            hops: chain.hops.map((h) => ({
              object: h.object.id!,
              column: h.column,
              target: h.target.id!,
            })),
            container: chain.container.id!,
          }
        : chain
    )
    if (!chain.ok) return undefined
    // Кроки резолвлено за цими таблицями, тож колонки й таблиці в них є.
    const { hops } = chain
    const direct = hops[hops.length - 1]!
    const column = mainTableIn(this.tables, direct.object.id)!.columns.find(
      (c) => c.name === direct.column
    )!
    if (hops.length === 1) return column
    const target = mainTableIn(this.tables, hops[0]!.target.id)!
    const copy = { name: bindingValue(hops, 0), type: column.type }
    this.addCopy(main, scope, copy, {
      table: { schema: target.schema, name: target.name },
      column: bindingValue(hops, 1),
      through: hops[0]!.column,
    })
    return copy
  }

  /**
   * Ціль FK колонки на основну таблицю об'єкта виду. Прийнята таблиця цілі
   * не дає: тригер поширення лежав би на ній (`docs/architecture/rights.md`
   * «Обсяг: власність, контейнер, вимір»).
   */
  private refTarget(
    table: PendingTable,
    column: string
  ): { table: PendingTable; object: ParsedObject } | undefined {
    const fk = fieldForeignKey(table, column)
    const target =
      fk === undefined
        ? undefined
        : this.tables.find(
            (t) =>
              t.schema === fk.references.schema &&
              t.name === fk.references.table &&
              t.origin.tabularSectionId === undefined &&
              t.origin.part === undefined
          )
    const object =
      target === undefined ? undefined : this.byId.get(target.origin.objectId)
    if (object === undefined || isDeclaredTable(object)) return undefined
    return { table: target!, object }
  }

  /**
   * Колонка кроку носія: елемент, який резолвила стадія 2 за вказівником у
   * файлі `file` (у шляху — у файлі власника носія), у таблиці `table` його
   * об'єкта. Поліморфна пара чи невідомий крок колонки не дають.
   */
  private carrierColumn(
    object: ParsedObject,
    table: PendingTable,
    pointer: string,
    role: ReferenceRole,
    file = object.file
  ): PhysicalColumn | undefined {
    const id = this.carrierRefs.get(carrierRefKey(file, pointer, role))
    if (id === undefined) return undefined
    const names = elementColumns(object, table, this.style).get(id) ?? []
    if (names.length !== 1) return undefined
    return table.columns.find((c) => c.name === names[0])
  }

  /**
   * Копія — nullable і без FK (FK тримає власник, а копія лише повторює його
   * значення), з індексом, де скоуп першим: політика читає її разом зі
   * скоупом. Зайняте ім'я копії не дає — збіг звітує стадія 4
   * (`rights.carrier-column-taken`).
   */
  private addCopy(
    table: PendingTable,
    scope: TableScope | undefined,
    copy: { name: string; type: string },
    copyOf: CarrierCopyOf
  ): void {
    if (table.columns.some((c) => c.name === copy.name)) return
    table.columns.push({
      name: copy.name,
      type: copy.type,
      notNull: false,
      origin: { copyOf },
    })
    this.sources
      .find((s) => s.schema === table.schema && s.name === table.name)
      ?.columns.push({ name: copy.name })
    // Скоуп таблиці — її колонка значення скоупу; у ТЧ кореня — `parent_id`.
    // Основна таблиця кореня розбиття не має: її рядки й є значеннями скоупу.
    const lead = scope?.partitioned === true ? scope.carrier : undefined
    table.derivedIndexes.push({
      purpose: "copy",
      keys: ascending(lead === undefined ? [copy.name] : [lead, copy.name]),
    })
  }

  // --- Поля пошуку ---------------------------------------------------------

  /**
   * Нормалізовані колонки полів пошуку (спека П2 §5, «Поля пошуку»): для
   * кожного поля `String`/`Text` — збережена згенерована
   * `left(lower(<колонка> COLLATE "default"), N)` (колляція бази явно:
   * колонка прийнятої таблиці може мати власну, і тоді рядок і запит
   * нормалізувались би по-різному; префікс обмежений, бо повне значення не
   * влізло б у рядок btree) і індекс `(<нормалізована> text_pattern_ops)`. Зайняте ім'я колонки не дає — збіг звітує стадія 4
   * (`physical.column-duplicate`), бо ім'я йде в джерела таблиці.
   */
  private addSearchColumns({
    object,
    table,
  }: {
    object: ParsedObject
    table: PendingTable
  }): void {
    const keyed = keyedSearchColumns(object, this.style)
    for (const field of resolveSearch(
      object,
      this.style,
      this.numberings.get(object.id ?? "")
    ).fields) {
      if (!field.text) continue
      const column = searchFieldColumn(table.columns, field)
      if (column === undefined) continue
      const name = searchColumnName(column.name)
      if (!field.normalized && !keyed.has(name)) continue
      this.sources
        .find((s) => s.schema === table.schema && s.name === table.name)
        ?.columns.push({ name })
      if (table.columns.some((c) => c.name === name)) continue
      table.columns.push({
        name,
        type: "text",
        notNull: false,
        generated: {
          expression: searchPrefixNormalization(quoteIdent(column.name)),
        },
        origin: { searchOf: column.name },
      })
      table.derivedIndexes.push({
        purpose: "prefix",
        keys: [{ column: name, opclass: { name: "text_pattern_ops" } }],
      })
    }
  }

  /**
   * Інваріант реєстратора (`docs/architecture/posting.md` «Інваріант реєстратора»): `recorder_posted` з
   * `CHECK`, на кожну мітку документа, що пише регістр, — збережена
   * генерована `rec_<мітка>` (її значення — `recorder_id` лише для цієї
   * мітки), відкладений складений FK `(rec_<мітка>, recorder_posted)` на
   * `(id, posted)` шапки й частковий індекс FK. Імена — чиста функція мітки
   * (`ASSIGNED_ONCE`), без лічильника: зайняте ім'я не обходиться, а дає
   * `physical.column-duplicate`, як і нормалізована колонка пошуку. Колонки
   * стоять одразу за парою реєстратора. Вирази генерованої колонки й предиката
   * індексу — у канонічному друці, який віддає витяг designer (pretty-друк
   * `pg_get_expr`, предикат без зовнішніх дужок): інакше кожен план бачив би
   * зміну.
   */
  private addRecorderInvariant({
    table,
    recorder,
    documents,
  }: {
    table: PendingTable
    recorder: string[]
    documents: ParsedObject[]
  }): void {
    const [typeColumn, idColumn] = recorder as [string, string]
    const source = this.sources.find(
      (s) => s.schema === table.schema && s.name === table.name
    )
    const taken = new Set(table.columns.map((c) => c.name))
    const added: PhysicalColumn[] = []
    const add = (column: PhysicalColumn): boolean => {
      // Ім'я йде в джерела таблиці й за збігу дає помилку стадії 4.
      source?.columns.push({ name: column.name })
      if (taken.has(column.name)) return false
      taken.add(column.name)
      added.push(column)
      return true
    }
    add({
      name: RECORDER_POSTED,
      type: "boolean",
      notNull: true,
      default: "true",
      origin: { recorderGuard: true },
    })
    table.checks.push({
      column: RECORDER_POSTED,
      expression: quoteIdent(RECORDER_POSTED),
    })
    for (const document of documents) {
      const label = kindLabelOf(document)
      const target = mainTableIn(this.tables, document.id)
      const keyColumn = keyColumnOf(document)
      const postedColumn = postedColumnOf(document)
      if (
        label === undefined ||
        target === undefined ||
        keyColumn === undefined ||
        postedColumn === undefined
      ) {
        continue
      }
      const name = `${RECORDER_PREFIX}${label}`
      const generated = add({
        name,
        type: "uuid",
        notNull: false,
        generated: {
          // Друк `pg_get_expr` з відступами (його й повертає витяг): початок
          // з нового рядка — частина тексту каталогу.
          expression: `\nCASE\n    WHEN (${quoteIdent(typeColumn)} = ${sqlLiteral(label)}::text) THEN ${quoteIdent(idColumn)}\n    ELSE NULL::uuid\nEND`,
        },
        origin: { recorderGuard: true },
      })
      if (!generated) continue
      table.foreignKeys.push({
        columns: [name, RECORDER_POSTED],
        references: {
          schema: target.schema,
          table: target.name,
          columns: [keyColumn, postedColumn],
        },
        onDelete: "noAction",
        onUpdate: "noAction",
        deferrable: "initiallyDeferred",
      })
      table.indexes.push({
        unique: false,
        method: "btree",
        keys: [{ column: name }],
        include: [],
        where: `${quoteIdent(name)} IS NOT NULL`,
        nullsNotDistinct: false,
      })
    }
    const position = table.columns.findIndex((c) => c.name === idColumn) + 1
    table.columns.splice(position, 0, ...added)
  }

  // --- Таблиці видів ------------------------------------------------------

  /** RLS — за об'єктом: похідні таблиці й рядки ТЧ мають RLS власника. */
  private pendingTable(
    schema: string,
    name: string,
    origin: ObjectOrigin,
    object: ParsedObject
  ): PendingTable {
    return {
      schema,
      name,
      origin,
      rowLevelSecurity: rowLevelSecurityOf(object),
      columns: [],
      identityColumns: [],
      uniques: [],
      checks: [],
      foreignKeys: [],
      indexes: [],
      derivedIndexes: [],
    }
  }

  /** Повертає колонки кожного поля: поліморфне поле дає пару. */
  private addTable(
    table: PendingTable,
    fields: Field[],
    file: string,
    pointer: string
  ): Map<Field, string[]> {
    const source: PhysicalSource = {
      schema: table.schema,
      name: table.name,
      file,
      pointer,
      columns: [],
      explicitNames: [],
    }
    const columnsOf = new Map<Field, string[]>()
    for (const field of fields) {
      const columns = addField(table, field)
      columnsOf.set(field, columns)
      for (const column of columns) {
        source.columns.push({
          name: column,
          ...(field.pointer !== undefined ? { pointer: field.pointer } : {}),
        })
      }
    }
    this.tables.push(table)
    this.sources.push(source)
    return columnsOf
  }

  private standardField(
    column: StandardColumnDef,
    object: ParsedObject,
    ownTable: PendingTable,
    scope: TableScope | undefined
  ): Field {
    const resolved =
      "raw" in column.type
        ? { type: column.type.raw, array: false, target: NONE }
        : this.resolveValue(column.type, scope)
    let target = resolved.target
    if (column.ref !== undefined) {
      const refs = this.standardTargets(column, object)
      target =
        column.polymorphic !== undefined
          ? { form: "pair", discriminators: refs.flatMap(labelsOf) }
          : column.ref === "self" || column.ref === "owningObject"
            ? // Ключ власної таблиці: рядок ТЧ і батько ієрархії посилаються
              // на таблицю самого об'єкта.
              this.keyTarget(object, ownTable, scope)
            : refs[0] === undefined
              ? NONE
              : this.tableTarget(refs[0], scope, false)
    }
    const logical = standardLogicalName(column, this.style)
    return {
      name: column.physicalName,
      type: resolved.type,
      array: resolved.array,
      notNull: column.notNull,
      ...(column.default !== undefined
        ? { default: column.default }
        : // Типове значення стандартної колонки дає сам об'єкт (константа),
          // тож запис індексу — на елементі-об'єкті.
          defaultOf(
            column.defaultValue,
            target,
            this.enumDefaultLabels.get(object.id ?? ""),
            this.project.timezone
          )),
      ...(column.check !== undefined ? { check: column.check } : {}),
      primaryKey: column.primaryKey === true,
      ...(column.primaryKey === true && column.singleton !== true
        ? { rowKey: true }
        : {}),
      ...(column.ref !== undefined ? { standardRef: true } : {}),
      // Індекс стандартного посилання — похідний індекс його FK на повний
      // набір колонок: у скоупленій таблиці `(scope, parent_id)` замість
      // `parent_id`. `indexed` посилання задовольняє індекс його FK (addField).
      indexed: column.indexed === true && target.form !== "foreignKey",
      unique: column.unique === true,
      ...(column.partialUnique !== undefined
        ? { partialUnique: column.partialUnique }
        : {}),
      ...uniqueCarrier(
        column.unique === true || column.partialUnique !== undefined,
        scope
      ),
      ...indexWithin(scope),
      target,
      onDelete: column.onDelete ?? "noAction",
      origin:
        scope?.own === false && column.physicalName === scope.carrier
          ? { standard: logical, scopeKindId: scope.kind.id! }
          : { standard: logical },
    }
  }

  /**
   * Стандартні поля таблиці разом зі скоуп-колонкою: вона йде одразу після
   * ключа (без ключа — першою) і заміняє ключ-одинак у його ролі (PK чи
   * UNIQUE) — рядок один на значення скоупу. Корінь і рядок ТЧ кореня
   * власної колонки не мають.
   */
  private withScope(
    columns: readonly StandardColumnDef[],
    scope: TableScope | undefined,
    toField: (column: StandardColumnDef) => Field
  ): Field[] {
    if (scope?.own !== true) return columns.map(toField)
    const singleton = columns.find((column) => column.singleton === true)
    const kept = columns.filter((column) => column.singleton !== true)
    const fields = kept.map(toField)
    const { kind } = scope
    const scopeField: Field = {
      name: kind.physicalName!,
      type: "uuid",
      array: false,
      notNull: true,
      primaryKey: singleton?.primaryKey === true,
      indexed: false,
      unique: singleton?.unique === true,
      target: this.rootTarget(kind),
      onDelete: kind.onRootDelete,
      origin: { scopeKindId: kind.id! },
      pointer: "/scope",
    }
    const keyIndex = kept.findIndex((column) => column.primaryKey === true)
    fields.splice(keyIndex + 1, 0, scopeField)
    return fields
  }

  /** Ключ кореня виду: PK його таблиці або зовнішня колонка як є. */
  private rootTarget(kind: ScopeKind): Target {
    if ("external" in kind.root) {
      const { schema, table, column } = kind.root.external
      return { form: "foreignKey", schema, table, column }
    }
    // Корінь скоуп-колонки не має: FK на нього лише одноколонковий.
    return this.tableTarget(this.lookup(kind.root.object), undefined, false)
  }

  /**
   * Один учасник на користувача в межах значення скоупу (спека користувачів
   * §8). `NULLS DISTINCT`: запрошених без облікового запису в одному тенанті
   * може бути кілька. Хибне членство (без власної скоуп-колонки, без
   * реквізиту, поліморфна пара замість однієї колонки) звітує стадія 4 — тут
   * ключ просто не виводиться; той самий ключ від `unique` реквізиту не
   * дублюється.
   */
  private addMembershipKey(
    table: PendingTable,
    object: ParsedObject,
    scope: TableScope | undefined
  ): void {
    const user = membershipUserOf(object)
    if (
      user === undefined ||
      user.allowedTypes !== undefined ||
      scope?.own !== true
    ) {
      return
    }
    const columns = [scope.carrier!, user.physicalName!]
    const same = (other: readonly string[]) =>
      other.length === columns.length &&
      other.every((column, i) => column === columns[i])
    if (table.uniques.some((unique) => same(unique.columns))) return
    table.uniques.push({ columns, nullsNotDistinct: false })
  }

  /** Вид скоупу, який об'єкт оголошує; `none` і відсутнє поле — без скоупу. */
  private scopeKindOf(object: ParsedObject): ScopeKind | undefined {
    const { scope } = object.data as { scope?: string }
    return scope === undefined ? undefined : this.scopeKinds.get(scope)
  }

  /**
   * Корінь — об'єкт, на який вказує вид, що його він і оголошує. Корінь, що
   * оголошує чужий вид, — помилка стадії 4; тут він звичайний скоуплений.
   */
  private isRoot(object: ParsedObject, kind: ScopeKind): boolean {
    return this.rootKinds.get(objectKey(object.kind, object.name)) === kind
  }

  /**
   * Складений FK на ціль можливий, лише коли джерело несе значення того самого
   * виду, а ціль має `UNIQUE (scope, id)` — скоуплений об'єкт виду 1С з
   * uuid-ключем, не корінь (у нього скоуп-колонки немає) і не `CustomTable`
   * (вона нічого не виводить, спека §4). Решта — звичайний FK: заборони
   * звітує стадія 4, а стадія 3 не будує неможливого.
   */
  private scopedKey(
    target: ParsedObject,
    scope: TableScope | undefined,
    crossScope: boolean
  ): { from: string; to: string } | undefined {
    if (scope?.carrier === undefined || crossScope) return undefined
    const kind = this.scopeKindOf(target)
    if (kind !== scope.kind || this.isRoot(target, kind)) return undefined
    if (keyColumnOf(target) === undefined) return undefined
    if (KIND_REGISTRY[target.kind].declared) {
      // Прийнята таблиця скоуп-колонку не виводить: її називає опис, а
      // `UNIQUE (scope, key)`, потрібне складеному FK, — лише те, що автор
      // оголосив сам. Без нього FK лишається простим (попередження звітує
      // стадія 4), бо Postgres не прийме FK на неунікальну пару.
      const table = target.data as unknown as CustomTable
      const column = this.scopeColumns.get(target.id ?? "")
      const to = column === undefined ? undefined : this.columnNames.get(column)
      return hasScopeKeyUnique(table) && to !== undefined
        ? { from: scope.carrier, to }
        : undefined
    }
    return { from: scope.carrier, to: kind.physicalName! }
  }

  /** Цілі стандартного посилання: список з налаштувань виду. */
  private standardTargets(
    column: StandardColumnDef,
    object: ParsedObject
  ): ParsedObject[] {
    return standardTargetRefs(column, object.data, this.targets).map((ref) =>
      this.lookup(ref)
    )
  }

  private attributeField(
    attribute: ColumnElement,
    pointer: string,
    scope: TableScope | undefined,
    requiredByCheck = false,
    uniqueWithinColumns?: string[]
  ): Field {
    const resolved = this.resolveValue(attribute, scope)
    const unique =
      attribute.unique === true || attribute.unique === "ignoreCase"
    return {
      name: attribute.physicalName!,
      ...resolved,
      // Вид з обов'язковістю при проведенні й довідник з групами тримають її
      // не в схемі, а в CHECK: чернетка може бути неповною, а група власних
      // реквізитів не має.
      notNull: attribute.required === true && !requiredByCheck,
      // `!~` над `text[]` — не SQL, тож масив порожності не перевіряє.
      nonEmpty:
        attribute.required === true &&
        attribute.array !== true &&
        (attribute.type === "String" || attribute.type === "Text"),
      ...defaultOf(
        attribute.defaultValue,
        resolved.target,
        this.enumDefaultLabels.get(attribute.id ?? ""),
        this.project.timezone
      ),
      ...boundsOf(attribute),
      ...formatOf(attribute),
      primaryKey: false,
      indexed: attribute.indexed === true,
      unique: unique,
      ...(attribute.unique === "ignoreCase" ? { uniqueIgnoreCase: true } : {}),
      ...(unique && uniqueWithinColumns !== undefined
        ? {
            uniqueWithin: {
              columns: uniqueWithinColumns,
              // Верх ієрархії — `parent IS NULL`: без NULLS NOT DISTINCT
              // два елементи верхнього рівня з тим самим значенням
              // пройшли б повз унікальність.
              nullsNotDistinct: attribute.uniqueWithin === "parent",
            },
          }
        : {}),
      ...uniqueCarrier(unique, scope),
      ...indexWithin(scope),
      onDelete: "noAction",
      origin: { elementId: attribute.id ?? "" },
      pointer: `${pointer}/physicalName`,
    }
  }

  /** Тип колонки й фізична форма цілі для логічного типу. */
  private resolveValue(
    value: ValueType,
    scope: TableScope | undefined
  ): {
    type: string
    array: boolean
    target: Target
  } {
    const array = value.array === true
    if (value.type !== "Ref") {
      return { type: pgTypeOf(value), array, target: NONE }
    }
    if (value.allowedTypes !== undefined) {
      return {
        type: pgTypeOf(value),
        array,
        target: {
          form: "pair",
          discriminators: value.allowedTypes.flatMap((ref) =>
            labelsOf(this.lookup(ref))
          ),
        },
      }
    }
    const target = this.lookup(value.ref!)
    const type = pgTypeOf(value, target.kind)
    const def = KIND_REGISTRY[target.kind]
    if (!def.referenceable) return { type, array, target: NONE }
    if (def.materializes !== "table") {
      // Єдина ціль посилання без таблиці — перерахування: зберігається
      // міткою значення з CHECK (спека §5, М15).
      const values = ((target.data as Element).values ?? []) as {
        name: string
        physicalName?: string
      }[]
      return {
        type,
        array,
        target: {
          form: "label",
          labels: values.map((v) => v.physicalName ?? ""),
        },
      }
    }
    // FK на елементи масиву Postgres не має (спека §4).
    return {
      type,
      array,
      target: array
        ? NONE
        : this.tableTarget(target, scope, value.crossScope === true),
    }
  }

  private tableTarget(
    target: ParsedObject,
    scope: TableScope | undefined,
    crossScope: boolean
  ): Target {
    const column = keyColumnOf(target)
    if (column === undefined) return NONE
    const composite = this.scopedKey(target, scope, crossScope)
    return {
      form: "foreignKey",
      schema: this.schemaOf(target),
      table: physicalNameOf(target),
      column,
      ...(composite !== undefined ? { scope: composite } : {}),
    }
  }

  private keyTarget(
    object: ParsedObject,
    table: PendingTable,
    scope: TableScope | undefined
  ): Target {
    const column = keyColumnOf(object)
    if (column === undefined) return NONE
    const composite = this.scopedKey(object, scope, false)
    return {
      form: "foreignKey",
      schema: table.schema,
      table: table.name,
      column,
      ...(composite !== undefined ? { scope: composite } : {}),
    }
  }

  // --- CustomTable --------------------------------------------------------

  private addDeclaredTable(object: ParsedObject, data: CustomTable): void {
    const table = this.pendingTable(
      this.schemaOf(object),
      physicalNameOf(object),
      { objectId: object.id ?? "" },
      object
    )
    if (data.comment !== undefined) table.comment = data.comment
    const source: PhysicalSource = {
      schema: table.schema,
      name: table.name,
      file: object.file,
      pointer: "/physicalName",
      columns: [],
      explicitNames: [],
    }
    const explicit = (
      name: string | undefined,
      pointer: string,
      relation: boolean
    ) => {
      if (name !== undefined) {
        source.explicitNames.push({ name, pointer, relation })
      }
      return name !== undefined ? { name } : {}
    }

    // Скоуп-колонку прийнятої таблиці названо в описі, а не додано
    // платформою: вона лишається елементом і лише несе вид скоупу, щоб
    // читачі знімка (контракти, explain) бачили носія без імені колонки.
    const scopeKindId = this.scopeKindOf(object)?.id
    const scopeColumnId = this.scopeColumns.get(object.id ?? "")
    data.columns.forEach((column, index) => {
      const name = column.physicalName!
      table.columns.push({
        name,
        type: this.declaredColumnType(column),
        notNull: column.notNull,
        ...(column.default !== undefined ? { default: column.default } : {}),
        ...(column.generated !== undefined
          ? { generated: { expression: column.generated.expression } }
          : {}),
        ...(column.collation !== undefined
          ? { collation: qualified(column.collation) }
          : {}),
        ...(column.comment !== undefined ? { comment: column.comment } : {}),
        origin:
          scopeKindId !== undefined && column.id === scopeColumnId
            ? { elementId: column.id ?? "", scopeKindId }
            : { elementId: column.id ?? "" },
      })
      if (column.identity !== undefined) {
        table.identityColumns.push({
          column: name,
          generation: column.identity,
        })
      }
      source.columns.push({
        name,
        pointer: `/columns/${index}/physicalName`,
      })
      this.declare(object.file, `/columns/${index}/physicalName`, name)
    })

    // Імена колонок резолвила стадія 2; тут — лише фізичне ім'я за id.
    const column = (pointer: string) => {
      const id = this.columnRefs.get(`${object.file}\0${pointer}`)
      const name = id === undefined ? undefined : this.columnNames.get(id)
      if (name === undefined) {
        throw new Error(`buildModel: unresolved column at ${pointer}`)
      }
      return name
    }
    // Колонку індексу чи UNIQUE на похідній колонці поля пошуку стадія 2
    // звітує класом ремонту (`customTable.index-derived-column`), а модель
    // тримає її на фізичній похідній колонці: UNIQUE автора не зникає з
    // плану мовчки. Решту місць без резолву стадія 2 вже закрила помилкою.
    const keyColumn = (name: string, pointer: string) =>
      this.columnRefs.has(`${object.file}\0${pointer}`)
        ? column(pointer)
        : (derivedSearchColumn(object, this.style, name)?.column ??
          column(pointer))
    const map = (names: readonly string[], base: string) =>
      names.map((name, index) => keyColumn(name, `${base}/${index}`))

    if (data.primaryKey !== undefined) {
      table.primaryKey = {
        ...explicit(data.primaryKey.name, "/primaryKey/name", true),
        columns: map(data.primaryKey.columns, "/primaryKey/columns"),
        ...deferred(data.primaryKey.deferrable),
      }
    }
    data.uniques.forEach((unique, i) => {
      table.uniques.push({
        ...explicit(unique.name, `/uniques/${i}/name`, true),
        columns: map(unique.columns, `/uniques/${i}/columns`),
        nullsNotDistinct: unique.nullsNotDistinct,
        ...deferred(unique.deferrable),
      })
    })
    // Безіменний CHECK чи індекс з виразом Postgres назвав би за деревом
    // виразу, якого тут немає, тож стадія 4 вимагає для них явне ім'я.
    data.checks.forEach((check, i) => {
      table.checks.push({
        ...explicit(check.name, `/checks/${i}/name`, false),
        expression: check.expression,
      })
    })
    data.foreignKeys.forEach((foreignKey, i) => {
      const pointer = `/foreignKeys/${i}`
      const { references } = foreignKey
      let target: ForeignKey["references"]
      if ("object" in references) {
        const object = this.lookup(references.object)
        // Ціль без таблиці звітує стадія 4 (`reference.not-referenceable`);
        // колонок у неї немає, тож і FK будувати нема на що.
        if (KIND_REGISTRY[object.kind].materializes !== "table") return
        // Ціль-вид називає ключ, ціль `CustomTable` — колонки
        // (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»);
        // іншу форму звітує стадія 4 (`customTable.fk-target-not-key`).
        const declared = KIND_REGISTRY[object.kind].declared
        if (declared !== "columns" in references) return
        target = {
          schema: this.schemaOf(object),
          table: physicalNameOf(object),
          columns:
            "columns" in references
              ? map(references.columns, `${pointer}/references/columns`)
              : [],
        }
      } else {
        // Поля цілі — поіменно: spread зарахував би ратчету полів кожен ключ
        // `external`, і нове поле без споживача пройшло б непоміченим.
        const { schema, table, columns } = references.external
        target = { schema, table, columns }
      }
      const pending = {
        ...explicit(foreignKey.name, `${pointer}/name`, false),
        columns: map(foreignKey.columns, `${pointer}/columns`),
        references: target,
        onDelete: foreignKey.onDelete,
        onUpdate: foreignKey.onUpdate,
        deferrable: foreignKey.deferrable,
      }
      table.foreignKeys.push(pending)
      if ("key" in references) {
        this.keyTargets.push({
          table,
          foreignKey: pending,
          target: this.lookup(references.object),
          key: references.key,
        })
      }
    })
    data.indexes.forEach((index, i) => {
      table.indexes.push({
        ...explicit(index.name, `/indexes/${i}/name`, true),
        unique: index.unique,
        method: index.method,
        // Поля ключа — поіменно: передача ключа як є зарахувала б ратчету
        // полів його параметри без споживача.
        keys: index.keys.map((key, k) => ({
          ...("column" in key
            ? {
                column: keyColumn(key.column, `/indexes/${i}/keys/${k}/column`),
              }
            : { expression: key.expression }),
          // Значення Postgres за замовчуванням (`ASC`; `NULLS LAST` для `ASC`,
          // `NULLS FIRST` для `DESC`) у знімок не пишуться, як і в
          // `pg_get_indexdef`: два записи одного індексу дають один знімок.
          ...(key.order === "desc" ? { order: key.order } : {}),
          ...(key.nulls !== undefined &&
          key.nulls !== (key.order === "desc" ? "first" : "last")
            ? { nulls: key.nulls }
            : {}),
          ...(key.opclass !== undefined
            ? { opclass: qualified(key.opclass) }
            : {}),
          ...(key.collation !== undefined
            ? { collation: qualified(key.collation) }
            : {}),
        })),
        include: map(index.include, `/indexes/${i}/include`),
        ...(index.where !== undefined ? { where: index.where } : {}),
        nullsNotDistinct: index.nullsNotDistinct,
      })
    })

    this.tables.push(table)
    this.sources.push(source)
    this.searchHosts.push({ object, table })
  }

  private declaredColumnType(column: CustomTableColumn): string {
    if (column.type === "Raw") return column.pgType ?? ""
    if (column.type === "PgEnum") {
      const target = this.lookup(column.enum!)
      const type = pgEnumTypeName(this.schemaOf(target), physicalNameOf(target))
      return column.array === true ? `${type}[]` : type
    }
    // Лише поля типу й поіменно: spread колонки зарахував би ратчету полів
    // кожен її ключ, і нове поле колонки без споживача пройшло б непоміченим.
    const { length, precision, scale, ref, allowedTypes, array } = column
    const value: ValueType = { type: column.type }
    if (length !== undefined) value.length = length
    if (precision !== undefined) value.precision = precision
    if (scale !== undefined) value.scale = scale
    if (ref !== undefined) value.ref = ref
    if (allowedTypes !== undefined) value.allowedTypes = allowedTypes
    if (array !== undefined) value.array = array
    // Прийнята таблиця нічого не виводить: `Ref` дає лише тип, без FK (спека §4).
    const target =
      column.ref !== undefined ? this.lookup(column.ref).kind : undefined
    return pgTypeOf(value, target)
  }

  // --- Допоміжне ----------------------------------------------------------

  private lookup(ref: MetadataRef): ParsedObject {
    // Стадія 2 без помилок гарантує, що кожне посилання резолвиться.
    return this.byKey.get(objectKey(ref.kind, ref.name))!
  }

  private schemaOf(object: ParsedObject): string {
    return objectSchema(object, this.project.defaultSchema)
  }

  private declare(file: string, pointer: string, name: string): void {
    this.declaredNames.push({ file, pointer, name })
  }
}

/** Схема об'єкта: власна чи схема проєкту. */
export function objectSchema(
  object: ParsedObject,
  defaultSchema: string
): string {
  return (
    ((object.data as Element).schema as string | undefined) ?? defaultSchema
  )
}

/**
 * Енам-тип, який матеріалізує об'єкт, за правилом стадії 3 (схема, `physicalName`);
 * `undefined` — вид не дає енам-типу. Єдине місце правила: ним користується й
 * розбір `.sql` до стадії 3.
 */
export function enumTypeOf(
  object: ParsedObject,
  defaultSchema: string
): { schema: string; name: string } | undefined {
  const { physicalName } = object.data as { physicalName?: string }
  return KIND_REGISTRY[object.kind].materializes === "enumType" &&
    physicalName !== undefined
    ? { schema: objectSchema(object, defaultSchema), name: physicalName }
    : undefined
}

/**
 * Типи рядків таблиць знімка (кожна таблиця — ще й складений тип): разом з
 * енам-типами — типи, відомі моделі при розборі `.sql`.
 */
export function rowTypesOf(
  physical: Pick<PhysicalSnapshot, "tables">
): { schema: string; name: string }[] {
  return physical.tables.map(({ schema, name }) => ({ schema, name }))
}

const NONE: Target = { form: "none" }

/** Мітка в імені CHECK обов'язковості при проведенні (`<таблиця>_<колонка>_required`). */
const REQUIRED_LABEL = "required"

/** Мітка CHECK реквізиту, порожнього в групи (`<таблиця>_<колонка>_folder`). */
const FOLDER_LABEL = "folder"

/** The name of the `CHECK` that keeps an own attribute of a folder empty. */
export const folderCheckName = (table: string, column: string): string =>
  makeObjectName(table, column, FOLDER_LABEL)

/** Мітка CHECK непорожнього рядка (`<таблиця>_<колонка>_nonempty`). */
const NONEMPTY_LABEL = "nonempty"

/** Names of the `CHECK`s that require a value of an attribute. */
export const requiredCheckNames = (table: string, column: string): string[] =>
  [REQUIRED_LABEL, NONEMPTY_LABEL].map((label) =>
    makeObjectName(table, column, label)
  )

/** Мітка CHECK періоду, обрізаного до періодичності (`<таблиця>_<колонка>_truncated`). */
const TRUNCATED_LABEL = "truncated"

/** Мітка CHECK форми виміру-масиву регістра (`<таблиця>_<колонка>_shape`). */
const ARRAY_SHAPE_LABEL = "shape"

/**
 * Вимір-масив регістра накопичення одновимірний з нижньою межею 1 (регістри
 * «Таблиці й правила компілятора»): код ключа кодує масив поелементно без меж, тож лише так
 * він ін'єктивний. `NULL` і порожній масив проходять (`array_lower` дає
 * `NULL`).
 */
function addArrayShapeChecks(
  table: PendingTable,
  dimensions: readonly Field[],
  columnsOf: ReadonlyMap<Field, string[]>
): void {
  for (const field of dimensions) {
    if (!field.array) continue
    for (const column of columnsOf.get(field) ?? []) {
      const c = quoteIdent(column)
      table.checks.push({
        label: ARRAY_SHAPE_LABEL,
        column,
        expression: `array_ndims(${c}) <= 1 AND array_lower(${c}, 1) = 1`,
      })
    }
  }
}

/**
 * Виклик функції коду ключа над колонками ключа (носій скоупу, виміри) у
 * канонічному (не pretty) друці `pg_get_indexdef` з порожнім `search_path` —
 * так ключ індексу читає витяг каталогу designer, тож знімок і каталог не
 * розходяться. Колонка з typmod (`varchar(n)`, `numeric(p,s)`) приводиться до
 * базового типу: інлайн функції віртуальної таблиці дає запиту
 * `col::<тип без typmod>`, і лише такий вираз індекс упізнає; канонічний друк
 * бере операнд приведення в дужки — `(col)::<тип>`. Колонка без typmod
 * лишається голою — Postgres друкує її без приведення.
 */
function keyCodeExpression(
  movements: { schema: string; name: string },
  columns: readonly { name: string; type: string }[]
): string {
  const fn = keyCodeFunctionName(movements)
  const args = columns.map(({ name, type }) => {
    const base = baseType(type)
    return base === type ? quoteIdent(name) : `(${quoteIdent(name)})::${base}`
  })
  return `${quoteIdent(fn.schema)}.${quoteIdent(fn.name)}(${args.join(", ")})`
}

/** Індекс коду ключа: вираз коду першим, далі `rest`. */
function codeIndex(
  expression: string,
  rest: { column: string }[]
): Omit<Index, "name"> {
  return {
    unique: false,
    method: "btree",
    keys: [{ expression }, ...rest],
    include: [],
    nullsNotDistinct: false,
  }
}

/** Колонка рухів «шапка реєстратора проведена» і префікс колонок за мітками. */
export const RECORDER_POSTED = "recorder_posted"
const RECORDER_PREFIX = "rec_"

/** Мітки CHECK меж числа й формату рядка (`<таблиця>_<колонка>_bounds` / `_format`). */
const BOUNDS_LABEL = "bounds"
const FORMAT_LABEL = "format"

/**
 * Умова меж числа реквізиту. Межа-рядок уже перевірена схемою як десятковий
 * дріб, тож іде в SQL як число, а не рядкова константа; `NULL` CHECK пропускає.
 */
function boundsOf(attribute: ColumnElement): { bounds?: string } {
  const column = quoteIdent(attribute.physicalName!)
  const bound = (value: number | string) =>
    typeof value === "number" ? sqlLiteral(value) : value
  const parts = [
    attribute.nonNegative === true ? `${column} >= 0` : undefined,
    attribute.positive === true ? `${column} > 0` : undefined,
    attribute.minValue !== undefined
      ? `${column} >= ${bound(attribute.minValue)}`
      : undefined,
    attribute.maxValue !== undefined
      ? `${column} <= ${bound(attribute.maxValue)}`
      : undefined,
  ].filter((part) => part !== undefined)
  return parts.length > 0 ? { bounds: parts.join(" AND ") } : {}
}

/** Умова формату рядка: збіг із виразом і мінімальна довжина в символах. */
function formatOf(attribute: ColumnElement): { format?: string } {
  const column = quoteIdent(attribute.physicalName!)
  const parts = [
    attribute.pattern !== undefined
      ? `${column} ~ ${sqlLiteral(attribute.pattern)}`
      : undefined,
    attribute.minLength !== undefined
      ? `char_length(${column}) >= ${attribute.minLength}`
      : undefined,
  ].filter((part) => part !== undefined)
  return parts.length > 0 ? { format: parts.join(" AND ") } : {}
}

/** POSIX `\s`: рядок з самих пробільних символів вважається порожнім. */
function nonEmptyExpression(column: string): string {
  return `${quoteIdent(column)} !~ '^\\s*$'`
}

/**
 * Вираз CHECK шапки: обов'язковість діє лише у проведеного документа. Пара
 * «тип + id» заповнена обома колонками, інакше посилання напівпорожнє.
 */
function requiredOnPostExpression(
  posted: string,
  columns: readonly string[],
  nonEmpty: boolean
): string {
  const filled = filledParts(columns, nonEmpty)
  const body = filled.length > 1 ? `(${filled.join(" AND ")})` : filled[0]!
  return `NOT ${quoteIdent(posted)} OR ${body}`
}

/** Умови «реквізит має значення»: кожна колонка пари й непорожній рядок. */
function filledParts(columns: readonly string[], nonEmpty: boolean): string[] {
  const filled = columns.map((c) => `${quoteIdent(c)} IS NOT NULL`)
  // Лише скалярний рядок має одну колонку, тож `columns[0]` — сам реквізит.
  if (nonEmpty) filled.push(nonEmptyExpression(columns[0]!))
  return filled
}

/** Вираз CHECK реквізиту довідника з групами: у групи всі колонки порожні. */
function emptyInFolderExpression(
  folder: string,
  columns: readonly string[]
): string {
  const empty = columns.map((c) => `${quoteIdent(c)} IS NULL`)
  const body = empty.length > 1 ? `(${empty.join(" AND ")})` : empty[0]!
  return `NOT ${quoteIdent(folder)} OR ${body}`
}

/** Вираз CHECK обов'язкового реквізиту довідника з групами: лише елемент. */
function requiredForItemExpression(
  folder: string,
  columns: readonly string[],
  nonEmpty: boolean
): string {
  const filled = filledParts(columns, nonEmpty)
  const body = filled.length > 1 ? `(${filled.join(" AND ")})` : filled[0]!
  return `${quoteIdent(folder)} OR ${body}`
}

/** Стандартні реквізити, які читає стадія 3 (канонічні імена). */
const PERIOD = "period"
const FOLDER = "isFolder"
const LINE_NUMBER = "lineNumber"

/**
 * Ключ-одинак таблиці рухів регістра: ключ без жодної частини (ні періоду, ні
 * вимірів) — рядок-одинак; скоуп, якщо є, withScope робить ключем замість
 * одинака. Одинак займає місце ключа запису: PK незалежного регістра або
 * UNIQUE поруч із PK реєстратора в підлеглого. Спільний для стадії 3 і
 * обгорток запитів рухів, які його пропускають: значення дає DEFAULT.
 */
export function registerSingletonOf(
  object: Pick<ParsedObject, "kind" | "data">
): StandardColumnDef | undefined {
  const def = KIND_REGISTRY[object.kind]
  const keys = def.registerKeys?.(object.data)
  if (keys === undefined) return undefined
  const data = object.data as Element
  const degenerate =
    (data.dimensions as Attribute[]).length === 0 &&
    !def
      .standardColumns(object.data, undefined)
      .some((column) => column.logicalName === PERIOD)
  if (!degenerate) return undefined
  return singletonColumn(
    keys.movementsPrimaryKey === "none" ? "primaryKey" : "unique"
  )
}

/**
 * Пошукові індекси таблиці зі скоуп-колонкою починаються з неї: під RLS кожен
 * запит несе предикат скоупу, тож `indexed` («шукаємо за полем») означає
 * пошук у межах скоупу. Індекс FK — ні: він служить перевірці з боку цілі.
 * Корінь і рядок ТЧ кореня власної колонки не мають — їхні індекси як у
 * нескоупленого об'єкта.
 */
function indexWithin(scope: TableScope | undefined): { indexWithin?: string } {
  return scope?.own === true ? { indexWithin: scope.carrier! } : {}
}

/**
 * UNIQUE колонки скоупленої таблиці — у межах значення скоупу: інакше
 * значення одного тенанта заважало б іншому. Таблиця кореня — виняток, її
 * рядки і є значеннями скоупу, тож унікальність там глобальна.
 */
/**
 * Елемент з типом значення, що стає колонкою: реквізит, вимір чи ресурс.
 * Ресурс регістра накопичення (`AccumulationResource`) не має `required`,
 * `indexed`, `unique` і `defaultValue` — їхня відсутність означає «ні»
 * (NOT NULL ресурсу дає адитивність виду, а не прапорець).
 */
type ColumnElement = ValueType &
  Pick<Attribute, "id" | "name" | "physicalName"> &
  Partial<
    Pick<
      CatalogAttribute,
      | "required"
      | "indexed"
      | "unique"
      | "uniqueWithin"
      | "defaultValue"
      | "nonNegative"
      | "positive"
      | "minValue"
      | "maxValue"
      | "pattern"
      | "minLength"
    >
  >

function uniqueCarrier(
  unique: boolean,
  scope: TableScope | undefined
): { uniqueCarrier?: string } {
  return unique && scope?.partitioned === true && scope.carrier !== undefined
    ? { uniqueCarrier: scope.carrier }
    : {}
}

/**
 * Прийнята таблиця описує RLS полем файлу, решта видів — фактом реєстру.
 * Таблицю тут будує лише вид із таблицею, тож `declared` без файлу
 * чи `none` — розбіжність реєстру, а не метаданих: тихе значення дало б
 * `undefined` чи таблицю без RLS під політиками.
 */
function rowLevelSecurityOf(
  object: ParsedObject
): PhysicalTable["rowLevelSecurity"] {
  const fact = KIND_REGISTRY[object.kind].rowLevelSecurity
  if (fact === "declared" && isDeclaredTable(object)) {
    return (object.data as CustomTable).rowLevelSecurity
  }
  if (fact === "enabled" && !isDeclaredTable(object)) return fact
  throw new Error(
    `internal: kind ${object.kind} has a table with rowLevelSecurity ${fact}`
  )
}

function physicalNameOf(object: ParsedObject): string {
  return (object.data as { physicalName: string }).physicalName
}

/**
 * Мітка виду — значення дискримінатора поліморфної пари. Ціль без мітки
 * (регістр у `allowedTypes`) помилка стадії 4, а не стадії 3: тут значення
 * просто не потрапляє в CHECK. Збережена мітка прийнятої таблиці без
 * uuid-ключа — зарезервоване значення, а не дискримінатор, тож її теж немає.
 */
export function kindLabelOf(object: ParsedObject): string | undefined {
  return expectsKindLabel(object.kind, object.data)
    ? (object.data as { kindLabel?: string }).kindLabel
    : undefined
}

function labelsOf(object: ParsedObject): string[] {
  const label = kindLabelOf(object)
  return label === undefined ? [] : [label]
}

/**
 * Реквізит, який `membership.user` довідника членства називає: власний
 * реквізит за логічним іменем; немає членства чи реквізиту — `undefined`
 * (помилку дає стадія 4).
 */
export function membershipUserOf(object: ParsedObject): Attribute | undefined {
  const { membership } = object.data as { membership?: { user: string } }
  if (membership === undefined) return undefined
  const data = object.data as Record<string, unknown>
  return KIND_REGISTRY[object.kind].columnFields
    .flatMap((field) => (data[field] as Attribute[] | undefined) ?? [])
    .find((attribute) => attribute.name === membership.user)
}

/**
 * Прийнята таблиця: вид дає таблицю, але її форму описує файл (спека §4).
 * Одного `declared` замало — прийнятий енам-тип теж описаний як є, а стадія 3
 * бачить цілі посилань ще до того, як стадія 4 відкине невідповідні.
 */
export function isDeclaredTable(object: ParsedObject): boolean {
  const def = KIND_REGISTRY[object.kind]
  return def.declared && def.materializes === "table"
}

/**
 * id колонки → фізичне ім'я для таблиці об'єкта: елементи колонкових полів і
 * стандартні колонки виду під синтетичним id `<objectId>#<канонічне ім'я>`,
 * як їх резолвить стадія 2 (крім поліморфних пар, що не мають однієї колонки).
 */
function physicalColumnsById(object: ParsedObject): [string, string][] {
  const def = KIND_REGISTRY[object.kind]
  if (def.materializes !== "table") return []
  const data = object.data as Element
  const found: [string, string][] = []
  for (const column of def.standardColumns(data, undefined)) {
    if (column.polymorphic === undefined) {
      found.push([
        standardElementId(object.id ?? "", column),
        column.physicalName,
      ])
    }
  }
  for (const field of def.columnFields) {
    for (const element of data[field] as Attribute[]) {
      found.push([element.id ?? "", element.physicalName!])
    }
  }
  return found
}

/**
 * Прийнята таблиця оголошує `UNIQUE` рівно над `(колонка скоупу, єдиний uuid-ключ)`
 * у будь-якому порядку: лише тоді складений FK у межах скоупу можливий
 * (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»). Імена
 * колонок у метаданих логічні, тож порівняння — за ними.
 */
export function hasScopeKeyUnique(table: CustomTable): boolean {
  const key = singleUuidKeyColumn(table)
  const scope = table.scopeColumn
  if (key === undefined || scope === undefined || key.name === scope) {
    return false
  }
  return table.uniques.some(
    (unique) =>
      unique.columns.length === 2 &&
      unique.columns.includes(key.name) &&
      unique.columns.includes(scope)
  )
}

/**
 * Форма ключа цілі FK на таблицю виду (`docs/architecture/rights.md` «Обсяг:
 * власність, контейнер, вимір»).
 */
export type KindKey = Extract<
  CustomTable["foreignKeys"][number]["references"],
  { key: unknown }
>["key"]

/** Основна таблиця об'єкта: не ТЧ і не похідна таблиця регістра. */
export function mainTableIn<T extends { origin: PhysicalOrigin }>(
  tables: readonly T[],
  objectId: string | undefined
): (T & { origin: ObjectOrigin }) | undefined {
  return tables.find(
    (t): t is T & { origin: ObjectOrigin } =>
      isObjectOrigin(t.origin) &&
      t.origin.objectId === objectId &&
      t.origin.tabularSectionId === undefined &&
      t.origin.part === undefined
  )
}

/**
 * Фізичні колонки цілі FK на таблицю виду за формою ключа
 * (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»): `ref` —
 * uuid-ключ виду; `scopedRef` — власна колонка скоупу (за походженням
 * `origin.scopeKindId`, не за іменем) і ключ, у порядку складеного `UNIQUE
 * (<скоуп>, <ключ>)`, який стадія дає таблиці зі скоупом. Корінь власної
 * колонки скоупу не має (носій — сам ключ), тож для нього, як і для виду без
 * скоупу чи без uuid-ключа, — `undefined`.
 */
export function kindKeyColumns(
  object: ParsedObject,
  table: { columns: readonly Pick<PhysicalColumn, "name" | "origin">[] },
  key: KindKey
): string[] | undefined {
  const ref = keyColumnOf(object)
  if (ref === undefined) return undefined
  if (key === "ref") return [ref]
  const scope = table.columns.find(
    (c) => c.origin.scopeKindId !== undefined && c.name !== ref
  )
  return scope === undefined ? undefined : [scope.name, ref]
}

/** Колонка шапки документа, яку змінює перехід `post` (`posted`). */
export function postedColumnOf(object: ParsedObject): string | undefined {
  const def = KIND_REGISTRY[object.kind]
  const transition = def
    .actions(object.data)
    .find((action) => action.name === "post")?.transition?.column
  return def
    .standardColumns(object.data, undefined)
    .find((column) => column.logicalName === transition)?.physicalName
}

/**
 * Колонка «це група»; `undefined` — вид чи об'єкт груп не має. Факт — зі
 * стандартних колонок реєстру, не з виду.
 */
export function folderColumnOf(object: ParsedObject): string | undefined {
  return KIND_REGISTRY[object.kind]
    .standardColumns(object.data, undefined)
    .find((column) => column.logicalName === FOLDER)?.physicalName
}

/**
 * Колонка, на яку може посилатися FK з `Ref`: одноколонковий uuid-ключ.
 * У видів ключ дає реєстр, у прийнятої таблиці — її опис; без такого ключа
 * `Ref` на ціль неможливий (стадія 4, `reference.custom-table-key`).
 */
export function keyColumnOf(object: ParsedObject): string | undefined {
  const def = KIND_REGISTRY[object.kind]
  const data = object.data as Element
  if (isDeclaredTable(object)) {
    const table = data as unknown as CustomTable
    return singleUuidKeyColumn(table)?.physicalName
  }
  const keys = def
    .standardColumns(data, undefined)
    .filter((column) => column.primaryKey === true)
  const key = keys[0]
  return keys.length === 1 &&
    key !== undefined &&
    !("raw" in key.type) &&
    key.type.type === "UUID"
    ? key.physicalName
    : undefined
}

/**
 * Колонки власника чи батька для `uniqueWithin` реквізиту — зі стандартних
 * колонок виду (поліморфний власник — пара `_type` + `_id`). Місце перевіряє
 * стадія 4, тож відсутня колонка — не помилка цієї стадії.
 */
function withinColumnsOf(
  standard: readonly StandardColumnDef[],
  attribute: { uniqueWithin?: "owner" | "parent" }
): string[] | undefined {
  const column = standard.find(
    (candidate) => candidate.logicalName === attribute.uniqueWithin
  )
  if (column === undefined) return undefined
  return column.polymorphic !== undefined
    ? [`${column.physicalName}_type`, `${column.physicalName}_id`]
    : [column.physicalName]
}

/**
 * Розкладає поле на колонки та їхні обмеження. Повертає імена доданих
 * колонок: поліморфне поле дає пару `<ім'я>_type` + `<ім'я>_id` (спека §5).
 */
function addField(table: PendingTable, field: Field): string[] {
  const suffix = field.array ? "[]" : ""
  const { target } = field
  // Пара отримує типове значення лише як `{ "empty": true }` масиву ('{}'),
  // а воно однаково годиться обом колонкам: порожній масив міток і порожній
  // масив id (спека промоції §9.2: `empty` — для масиву будь-якого типу).
  const pairDefault =
    field.default !== undefined ? { default: field.default } : {}
  const columns: PhysicalColumn[] =
    target.form === "pair"
      ? [
          {
            name: `${field.name}_type`,
            type: `text${suffix}`,
            collation: PAIR_LABEL_COLLATION,
            notNull: field.notNull,
            ...pairDefault,
            origin: field.origin,
          },
          {
            name: `${field.name}_id`,
            type: `uuid${suffix}`,
            notNull: field.notNull,
            ...pairDefault,
            origin: field.origin,
          },
        ]
      : [
          {
            name: field.name,
            type: field.type,
            notNull: field.notNull,
            ...(field.default !== undefined ? { default: field.default } : {}),
            ...(field.generated !== undefined
              ? { generated: { expression: field.generated } }
              : {}),
            origin: field.origin,
          },
        ]
  table.columns.push(...columns)
  const names = columns.map((c) => c.name)
  const first = names[0]!

  if (field.check !== undefined) {
    table.checks.push({ column: first, expression: field.check })
  }
  // `notNull` відрізняє звичайну таблицю від шапки/рядків документа, де
  // `required` перевіряється лише при проведенні й не тримається в схемі.
  if (field.nonEmpty === true && field.notNull) {
    table.checks.push({
      label: NONEMPTY_LABEL,
      column: first,
      elementId: field.origin.elementId,
      expression: nonEmptyExpression(first),
    })
  }
  // Мітки `bounds` і `format` не несуть `elementId`: контракт проведення їх не
  // читає, тож до `elementChecks` вони не потрапляють.
  if (field.bounds !== undefined) {
    table.checks.push({
      label: BOUNDS_LABEL,
      column: first,
      expression: field.bounds,
    })
  }
  if (field.format !== undefined) {
    table.checks.push({
      label: FORMAT_LABEL,
      column: first,
      expression: field.format,
    })
  }
  const labels =
    target.form === "label"
      ? target.labels
      : target.form === "pair"
        ? target.discriminators
        : []
  // Порожня множина не дає CHECK: `IN ()` — не SQL. Порожній перелік
  // реєстраторів означає «жоден документ не пише регістр»: рухів від
  // документів немає, тож і обмежувати нема чого.
  if (labels.length > 0) {
    // Порядок значень — у метаданих, а не в базі: перестановка не сміє міняти
    // тексту обмеження й сканувати таблицю.
    const list = [...labels].sort(compareStrings).map(sqlLiteral).join(", ")
    table.checks.push({
      column: first,
      expression: field.array
        ? `${quoteIdent(first)} <@ ARRAY[${list}]`
        : `${quoteIdent(first)} IN (${list})`,
    })
  }

  if (field.primaryKey) table.primaryKey = { columns: names }
  if (field.primaryKey && field.rowKey === true) table.rowKey = names[0]
  if (field.unique) {
    // Ключ: носій скоупу, колонки власника чи батька, колонка поля.
    const lead = [
      ...(field.uniqueCarrier !== undefined ? [field.uniqueCarrier] : []),
      ...(field.uniqueWithin?.columns ?? []),
    ]
    const nullsNotDistinct = field.uniqueWithin?.nullsNotDistinct === true
    if (field.uniqueIgnoreCase === true || nullsNotDistinct) {
      // UNIQUE-обмеження не тримає ні виразу (`lower()`), ні умови, тож це
      // унікальний індекс (без регістру лише скалярний String/Text — одна
      // колонка). У межах батька NULLS NOT DISTINCT потрібен, щоб елементи
      // верху (`parent_id IS NULL`) порівнювалися, але він зачепив би й саму
      // колонку: необов'язковий реквізит мав би одне порожнє значення на
      // батька. Тому індекс часткований за `колонка IS NOT NULL` — порожні
      // значення, як у звичайному `unique`, не конфліктують.
      const column = quoteIdent(names[0]!)
      table.indexes.push({
        unique: true,
        method: "btree",
        keys: [
          ...lead.map((name) => ({ column: name })),
          field.uniqueIgnoreCase === true
            ? { expression: `lower(${column})` }
            : { column: names[0]! },
        ],
        include: [],
        ...(nullsNotDistinct ? { where: `${column} IS NOT NULL` } : {}),
        nullsNotDistinct,
      })
    } else {
      table.uniques.push({ columns: [...lead, ...names], nullsNotDistinct })
    }
  }
  if (field.partialUnique !== undefined) {
    // Частковий унікальний індекс: UNIQUE-обмеження умови не має. Скоуп-колонка
    // веде ключ, бо предвизначені елементи унікальні в межах тенанта.
    table.indexes.push({
      unique: true,
      method: "btree",
      keys: (field.uniqueCarrier !== undefined
        ? [field.uniqueCarrier, ...names]
        : names
      ).map((column) => ({ column })),
      include: [],
      where: field.partialUnique,
      nullsNotDistinct: false,
    })
  }
  if (target.form === "foreignKey") {
    // Складений FK тримає обидва кінці в одному значенні скоупу (спека §6).
    const { scope } = target
    const columns = scope !== undefined ? [scope.from, ...names] : names
    table.foreignKeys.push({
      columns,
      references: {
        schema: target.schema,
        table: target.table,
        columns:
          scope !== undefined ? [scope.to, target.column] : [target.column],
      },
      onDelete: field.onDelete,
      onUpdate: "noAction",
      deferrable: "no",
    })
    // FK сам індексу не має, а перевірка при DELETE/UPDATE ключа цілі шукає
    // рядки рівно за колонками FK — тож індекс саме на них, у порядку FK.
    // `indexed` посилання вже задоволено цим індексом: він же й пошуковий.
    table.derivedIndexes.push({
      purpose: field.indexed ? "search" : "foreignKey",
      keys: ascending(columns),
    })
  } else if (field.indexed) {
    // Поліморфне стандартне посилання (пара власника) індексується для
    // перевірки посилань, а не для списку, тож ключа не отримує.
    table.derivedIndexes.push({
      purpose: field.standardRef === true ? "foreignKey" : "search",
      keys: ascending(withinScope(names, field.indexWithin)),
    })
  }
  return names
}

/**
 * Похідний індекс не будується, якщо його колонки вже є префіксом (у тому ж
 * порядку) первинного ключа, UNIQUE чи іншого похідного індексу — B-дерево
 * того ключа вже обслуговує такі пошуки. З однакових лишається перший.
 */
function materializeIndexes(table: PendingTable): void {
  // Ключі PK і UNIQUE-обмежень зростають; унікальні індекси (вираз, умова)
  // сюди не входять: вони не обслуговують пошук за префіксом колонок, тож
  // не покривають нічого й самі не відкидаються.
  const keys = [
    ...(table.primaryKey !== undefined ? [table.primaryKey.columns] : []),
    ...table.uniques.map((unique) => unique.columns),
  ].map(ascending)
  // Ключ рядка останнім дає keyset-сторінку без сортування; лише там, де PK
  // — саме він (одинак підсумків чи скоуп-колонка в PK не ключ рядка).
  const rowKey =
    table.rowKey !== undefined &&
    table.primaryKey?.columns.length === 1 &&
    table.primaryKey.columns[0] === table.rowKey
      ? table.rowKey
      : undefined
  const candidates = table.derivedIndexes.map((candidate) => ({
    ...candidate,
    full:
      candidate.purpose === "search" &&
      rowKey !== undefined &&
      !candidate.keys.some(({ column }) => column === rowKey)
        ? [...candidate.keys, { column: rowKey }]
        : candidate.keys,
  }))
  candidates.forEach(({ purpose, keys: base, full }, i) => {
    // Пошуковий кандидат, чиї колонки без ключа вже префікс PK чи UNIQUE,
    // зайвий: той ключ дає порядок сам.
    const covered =
      (purpose === "search" && keys.some((key) => startsWith(key, base))) ||
      keys.some((key) => startsWith(key, full)) ||
      candidates.some(
        (other, j) =>
          j !== i &&
          startsWith(other.full, full) &&
          (other.full.length > full.length || j < i)
      )
    if (covered) return
    table.indexes.push({
      unique: false,
      method: "btree",
      keys: full.map(({ column, order, opclass }) => ({
        column,
        ...(order !== undefined ? { order } : {}),
        ...(opclass !== undefined ? { opclass } : {}),
      })),
      include: [],
      nullsNotDistinct: false,
    })
  })
}

/** Колонки індексу з провідною скоуп-колонкою, якщо її там ще немає. */
function withinScope(columns: string[], scope: string | undefined): string[] {
  return scope === undefined || columns[0] === scope
    ? columns
    : [scope, ...columns]
}

/**
 * Префікс збігається колонкою, порядком і класом операторів: `b DESC` не те
 * саме, що `b`, а `text_pattern_ops` обслуговує інші оператори, ніж клас типу.
 */
function startsWith(key: DerivedIndexKey[], prefix: DerivedIndexKey[]) {
  return (
    prefix.length <= key.length &&
    prefix.every(
      (part, i) =>
        key[i]!.column === part.column &&
        key[i]!.order === part.order &&
        key[i]!.opclass?.schema === part.opclass?.schema &&
        key[i]!.opclass?.name === part.opclass?.name
    )
  )
}

/**
 * `DEFAULT` з типового значення метаданих — один шлях для реквізиту й
 * константи (спека §5). Для перерахування значення — логічне ім'я, а в
 * колонці лежить мітка: її дає `label`, знайдена за id значення з індексу
 * посилань; невідоме ім'я запису не має й звітує стадія 4.
 */
function defaultOf(
  value: DefaultValue | undefined,
  target: Target,
  label: string | undefined,
  timezone: string
): { default?: string } {
  if (value === undefined) return {}
  if (!isScalarDefault(value))
    return { default: fillExpression(value, timezone) }
  return {
    default: sqlLiteral(
      target.form === "label" && label !== undefined ? label : value
    ),
  }
}

/**
 * Вираз `DEFAULT` об'єктної форми: «сьогодні» береться в поясі проєкту, бо
 * `now()::date` читав б пояс сесії, а не домену.
 */
function fillExpression(
  value: Exclude<DefaultValue, string | number | boolean>,
  timezone: string
): string {
  if ("fill" in value) {
    switch (value.fill) {
      case "now":
        return "now()"
      case "today":
        return dateInZone("now()", sqlLiteral(timezone))
      case "newUuid":
        return "gen_random_uuid()"
    }
  }
  return value.empty === true
    ? "'{}'"
    : value.empty === "object"
      ? "'{}'::jsonb"
      : "'[]'::jsonb"
}

/**
 * Мітки типових значень-перерахувань за id елемента, що несе `defaultValue`:
 * запис індексу вказує на `<елемент>/defaultValue`, а мітку дає значення за
 * своїм id. Перерахування розпізнає реєстр видів (`valueElements`).
 */
function enumDefaultLabels(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[]
): Map<string, string> {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  const labelById = new Map<string, string>()
  for (const object of objects) {
    if (!KIND_REGISTRY[object.kind].valueElements) continue
    const { values } = object.data as {
      values: { id?: string; physicalName?: string }[]
    }
    for (const value of values) {
      labelById.set(value.id ?? "", value.physicalName ?? "")
    }
  }
  const labels = new Map<string, string>()
  for (const { role, from, to } of references) {
    if (role !== "attribute.enumDefault" && role !== "constant.enumDefault")
      continue
    const element = valueAt(
      byId.get(from.objectId)?.data,
      from.pointer.replace(/\/defaultValue$/, "")
    ) as { id?: string } | undefined
    const label = labelById.get(to.id)
    if (element?.id !== undefined && label !== undefined) {
      labels.set(element.id, label)
    }
  }
  return labels
}

/** Значення за замовчуванням реквізиту як SQL-літерал. */
export function sqlLiteral(value: string | number | boolean): string {
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`
  return String(value)
}

/**
 * Ім'я об'єкта каталогу — поіменно за частинами: передача як є зарахувала б
 * ратчету полів частини без споживача.
 */
function qualified({ schema, name }: PgQualifiedName): PgQualifiedName {
  return schema === undefined ? { name } : { schema, name }
}

function bySchemaAndName(
  a: { schema: string; name: string },
  b: { schema: string; name: string }
): number {
  return compareStrings(a.schema, b.schema) || compareStrings(a.name, b.name)
}

// --- Імена обмежень та індексів ---------------------------------------------

/**
 * Простори імен PG-схеми. Індекс — відношення; первинний ключ і UNIQUE — і
 * відношення (свій індекс), і обмеження; CHECK і FK — лише обмеження. Postgres
 * уникає колізій саме з цими множинами (`ChooseRelationName`,
 * `ChooseConstraintName`), тож і ми.
 */
interface SchemaNames {
  relations: Set<string>
  constraints: Set<string>
  /** Об'єднання двох множин — для ключів, що займають обидва простори. */
  both: Set<string>
}

/** Мітка CHECK реквізиту: елемент має лише CHECK з трьома мітками. */
function elementLabel(label: string | undefined): ElementCheckLabel {
  if (
    label === REQUIRED_LABEL ||
    label === FOLDER_LABEL ||
    label === NONEMPTY_LABEL
  )
    return label
  throw new Error(`internal: element check with label ${label}`)
}

function assignNames(pending: readonly PendingTable[]): {
  tables: PhysicalTable[]
  elementChecks: ModelStageResult["elementChecks"]
  checkColumns: CheckColumn[]
} {
  const elementChecks: ModelStageResult["elementChecks"] = []
  const checkColumns: CheckColumn[] = []
  const namespaces = new Map<string, SchemaNames>()
  const namesOf = (schema: string): SchemaNames => {
    let names = namespaces.get(schema)
    if (names === undefined) {
      names = { relations: new Set(), constraints: new Set(), both: new Set() }
      namespaces.set(schema, names)
    }
    return names
  }
  const take = (
    names: SchemaNames,
    name: string,
    relation: boolean,
    constraint: boolean
  ) => {
    if (relation) names.relations.add(name)
    if (constraint) names.constraints.add(name)
    names.both.add(name)
  }

  // Явні імена й імена таблиць зайняті до вибору будь-якого похідного імені.
  for (const table of pending) {
    const names = namesOf(table.schema)
    take(names, table.name, true, false)
    if (table.primaryKey?.name !== undefined) {
      take(names, table.primaryKey.name, true, true)
    }
    for (const unique of table.uniques) {
      if (unique.name !== undefined) take(names, unique.name, true, true)
    }
    for (const item of [...table.checks, ...table.foreignKeys]) {
      if (item.name !== undefined) take(names, item.name, false, true)
    }
    for (const index of table.indexes) {
      if (index.name !== undefined) take(names, index.name, true, false)
    }
  }

  const tables = pending.map((table) => {
    const names = namesOf(table.schema)
    const choose = (
      name2: string | undefined,
      label: string,
      avoid: Set<string>,
      relation: boolean,
      constraint: boolean
    ) => {
      const name = chooseConstraintName(table.name, name2, label, avoid)
      take(names, name, relation, constraint)
      return name
    }

    // Порядок — як у CREATE TABLE Postgres: послідовності identity, CHECK,
    // первинний ключ, UNIQUE, потім FK і окремі CREATE INDEX.
    // Ім'я послідовності — у знімку, як імена індексів: воно займає
    // `pg_class` схеми, і перевірка просторів імен має його бачити.
    const identities = new Map(
      table.identityColumns.map(({ column, generation }) => [
        column,
        {
          generation,
          sequence: choose(column, "seq", names.relations, true, false),
        },
      ])
    )
    const checks = table.checks.map(
      ({ name, column, label, elementId, expression }) => {
        const assigned =
          name ??
          choose(column, label ?? "check", names.constraints, false, true)
        if (column !== undefined) {
          checkColumns.push({
            table: { schema: table.schema, name: table.name },
            check: assigned,
            columns: [column],
          })
        }
        if (elementId !== undefined) {
          elementChecks.push({
            objectId: table.origin.objectId,
            attributeId: elementId,
            table: { schema: table.schema, name: table.name },
            check: assigned,
            label: elementLabel(label),
          })
        }
        return { name: assigned, expression }
      }
    )
    const primaryKey =
      table.primaryKey === undefined
        ? undefined
        : {
            name:
              table.primaryKey.name ??
              choose(undefined, "pkey", names.both, true, true),
            columns: table.primaryKey.columns,
            ...(table.primaryKey.deferrable !== undefined
              ? { deferrable: table.primaryKey.deferrable }
              : {}),
          }
    const uniques = table.uniques.map((unique) => ({
      name:
        unique.name ??
        choose(nameAddition(unique.columns), "key", names.both, true, true),
      columns: unique.columns,
      nullsNotDistinct: unique.nullsNotDistinct,
      ...(unique.deferrable !== undefined
        ? { deferrable: unique.deferrable }
        : {}),
    }))
    const foreignKeys = table.foreignKeys.map((foreignKey) => ({
      ...foreignKey,
      name:
        foreignKey.name ??
        choose(
          nameAddition(foreignKey.columns),
          "fkey",
          names.constraints,
          false,
          true
        ),
    }))
    const indexes = table.indexes.map((index) => ({
      ...index,
      name:
        index.name ??
        choose(
          nameAddition(indexColumnNames(index)),
          "idx",
          names.relations,
          true,
          false
        ),
    }))

    const result: PhysicalTable = {
      schema: table.schema,
      name: table.name,
      ...(table.comment !== undefined ? { comment: table.comment } : {}),
      origin: table.origin,
      rowLevelSecurity: table.rowLevelSecurity,
      columns: table.columns.map((column) => {
        const identity = identities.get(column.name)
        return identity === undefined ? column : { ...column, identity }
      }),
      ...(primaryKey !== undefined ? { primaryKey } : {}),
      uniques: uniques.sort(byName),
      checks: checks.sort(byName),
      foreignKeys: foreignKeys.sort(byName),
      indexes: indexes.sort(byName),
    }
    return result
  })
  return { tables, elementChecks, checkColumns }
}

/** `NOT DEFERRABLE` у знімку не пишеться (див. `DeferredConstraint`). */
function deferred(deferrable: Deferrable): { deferrable?: DeferredConstraint } {
  return deferrable === "no" ? {} : { deferrable }
}

function byName(a: { name: string }, b: { name: string }): number {
  return compareStrings(a.name, b.name)
}

/**
 * Імена колонок індексу як у `ChooseIndexColumnNames`: повтор імені отримує
 * числовий суфікс (`dd`, `dd1`), INCLUDE теж входить. Ключ-вираз називається
 * за `expressionColumnName`; безіменний індекс з виразом у `CustomTable` до
 * сюди не доходить — це помилка стадії 4.
 */
function indexColumnNames(index: Omit<Index, "name">): string[] {
  const result: string[] = []
  const all = [
    ...index.keys.map((key) =>
      "column" in key ? key.column : expressionColumnName(key.expression)
    ),
    ...index.include,
  ]
  for (const original of all) {
    let candidate = original
    for (let i = 1; result.includes(candidate); i++) {
      candidate = `${original}${i}`
    }
    result.push(candidate)
  }
  return result
}

/**
 * Ім'я колонки-виразу в `ChooseIndexColumnNames` (`FigureIndexColname`): виклик
 * функції називається іменем функції, решта — `expr`. Безіменний індекс з
 * виразом у `CustomTable` стадія 4 відхиляє, тож сюди доходять лише вирази,
 * які будує сам компілятор (`lower(...)`).
 */
function expressionColumnName(expression: string): string {
  // Кваліфікований виклик Postgres називає останньою частиною імені.
  return (
    /^(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\(/.exec(expression)?.[1] ??
    "expr"
  )
}

/**
 * Доповнення з імен колонок як у `ChooseForeignKeyConstraintNameAddition` і
 * `ChooseIndexNameAddition`: імена з'єднуються через `_`, доки буфер не
 * досягне NAMEDATALEN байтів, — далі Postgres імен не дописує, решту обрізає
 * `makeObjectName`.
 */
function nameAddition(columns: readonly string[]): string {
  const encoder = new TextEncoder()
  let result = ""
  let bytes = 0
  for (const column of columns) {
    if (bytes > 0) {
      result += "_"
      bytes += 1
    }
    result += column
    bytes += encoder.encode(column).length
    if (bytes >= NAMEDATALEN) break
  }
  return result
}
