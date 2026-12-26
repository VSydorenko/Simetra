import { diagnostic, type Diagnostic } from "simetra/compiler"
import {
  logicalTypeOf,
  searchColumnName,
  searchPrefixNormalization,
  type CatalogColumn,
  type CatalogEnumType,
  type CatalogTable,
  type PgQualifiedName,
  type PhysicalIndexKey,
} from "simetra/model"
import type { ExistingObject } from "./identity"

type Json = Record<string, unknown>

/**
 * Таблиця, на яку можна послатися `MetadataRef`: вид і логічне ім'я об'єкта,
 * логічні імена колонок за фізичним іменем.
 */
export interface TableNames {
  kind: string
  object: string
  columns: ReadonlyMap<string, string>
}

/**
 * Основна таблиця збереженого об'єкта виду: FK на неї називає форму ключа, а
 * не колонки (`docs/architecture/rights.md`
 * «Обсяг: власність, контейнер, вимір»). `keys` — фізичні колонки цілі
 * (`columnsKey`) → форма.
 */
export interface KindTableNames {
  kind: string
  object: string
  keys: ReadonlyMap<string, "ref" | "scopedRef">
}

/** Ключ переліку фізичних колонок для `KindTableNames.keys`. */
export const columnsKey = (columns: readonly string[]): string =>
  columns.join("\0")

export interface TablesContext {
  defaultSchema: string
  /**
   * Таблиці моделі за `schema.name`: згенеровані й основні таблиці збережених
   * об'єктів видів 1С. Ціль FK поза ними — зовнішня таблиця.
   */
  tables: ReadonlyMap<string, TableNames | KindTableNames>
  /** Згенеровані енам-типи: `schema.name` → логічне ім'я. */
  enums: ReadonlyMap<string, string>
}

const qualified = (schema: string, name: string) => `${schema}.${name}`

// Поля, які генератор уміє виразити, — за типом моделі каталогу: нове поле
// моделі не пройде typecheck, доки генератор його не виразить. Поле поза
// типом (форма, якої модель ще не має) — гучна помилка, а не мовчки
// загублена властивість.
const TABLE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys({
    schema: true,
    name: true,
    comment: true,
    rowLevelSecurity: true,
    columns: true,
    primaryKey: true,
    uniques: true,
    checks: true,
    foreignKeys: true,
    indexes: true,
  } satisfies Record<keyof CatalogTable, true>)
)
const COLUMN_FIELDS: ReadonlySet<string> = new Set(
  Object.keys({
    name: true,
    type: true,
    notNull: true,
    default: true,
    identity: true,
    generated: true,
    collation: true,
    comment: true,
  } satisfies Record<keyof CatalogColumn, true>)
)

/**
 * Невиражене таблицею (спека П2 §9): поле поза формою `CustomTable`
 * і таблиця без колонок (`CustomTable` вимагає хоч одну).
 */
export function unrepresentableTable(table: CatalogTable): Diagnostic[] {
  const object = qualified(table.schema, table.name)
  const found = (o: string, property: string, detail: string) =>
    diagnostic("introspect.unrepresentable", "", "", {
      object: o,
      property,
      detail,
    })
  const result: Diagnostic[] = []
  for (const key of Object.keys(table).sort())
    if (!TABLE_FIELDS.has(key))
      result.push(found(object, key, "CustomTable has no field for it"))
  if (table.columns.length === 0)
    result.push(
      found(object, "columns", "CustomTable needs at least one column")
    )
  for (const column of table.columns)
    for (const key of Object.keys(column).sort())
      if (!COLUMN_FIELDS.has(key))
        result.push(
          found(
            `${object}.${column.name}`,
            key,
            "a CustomTable column has no field for it"
          )
        )
  return result
}

/** PgEnum вимагає хоч одне значення; порожній енам-тип Postgres дозволяє. */
export function unrepresentableEnum(type: CatalogEnumType): Diagnostic[] {
  return type.values.length > 0
    ? []
    : [
        diagnostic("introspect.unrepresentable", "", "", {
          object: qualified(type.schema, type.name),
          property: "values",
          detail: "PgEnum needs at least one value",
        }),
      ]
}

/**
 * Типові класи операторів (`pg_opclass.opcdefault`) для типів, яких
 * найчастіше торкаються індекси: явний типовий клас дав би другу форму
 * знімка (спека П2 §9, «Лише нетипові значення»). Тип поза переліком лишає клас як є — це не втрата, лише
 * зайве поле.
 */
const DEFAULT_OPCLASSES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  btree: {
    smallint: "int2_ops",
    integer: "int4_ops",
    bigint: "int8_ops",
    numeric: "numeric_ops",
    real: "float4_ops",
    "double precision": "float8_ops",
    text: "text_ops",
    "character varying": "text_ops",
    uuid: "uuid_ops",
    boolean: "bool_ops",
    date: "date_ops",
    "time without time zone": "time_ops",
    "timestamp without time zone": "timestamp_ops",
    "timestamp with time zone": "timestamptz_ops",
    interval: "interval_ops",
    bytea: "bytea_ops",
    jsonb: "jsonb_ops",
  },
  gin: { jsonb: "jsonb_ops" },
}

const DEFAULT_COLLATION = "default"

const isDefaultCollation = (c: PgQualifiedName | undefined) =>
  c !== undefined && c.schema === undefined && c.name === DEFAULT_COLLATION

const sameName = (a: PgQualifiedName, b: PgQualifiedName | undefined) =>
  b !== undefined && a.schema === b.schema && a.name === b.name

function isDefaultOpclass(
  method: string,
  opclass: PgQualifiedName,
  column: CatalogColumn | undefined
): boolean {
  if (column === undefined || opclass.schema !== undefined) return false
  // Модифікатор типу клас операторів не змінює: `varchar(20)` — `varchar`.
  const base = column.type.replace(/\(.*\)$/, "")
  return DEFAULT_OPCLASSES[method]?.[base] === opclass.name
}

/** Тип колонки (спека П2 §9): логічний, посилання на PgEnum або `Raw`. */
function columnType(type: string, ctx: TablesContext): Json {
  const enumSet = new Set(ctx.enums.keys())
  const enumRef = (schema: string, name: string) => ({
    type: "PgEnum",
    enum: { kind: "PgEnum", name: ctx.enums.get(qualified(schema, name))! },
  })
  const form = logicalTypeOf(type, enumSet)
  if (form.form === "logical") return { ...form.value }
  if (form.form === "enum") return enumRef(form.schema, form.name)
  // Масив енаму T0 лишає сирим, а PgEnum виражає його прапорцем `array`.
  if (type.endsWith("[]")) {
    const element = logicalTypeOf(type.slice(0, -2), enumSet)
    if (element.form === "enum")
      return { ...enumRef(element.schema, element.name), array: true }
  }
  return { type: "Raw", pgType: type }
}

function column(
  c: CatalogColumn,
  name: string,
  ctx: TablesContext,
  existing: Json | undefined
): Json {
  return {
    ...(typeof existing?.id === "string" ? { id: existing.id } : {}),
    name,
    physicalName: c.name,
    ...(existing?.title !== undefined ? { title: existing.title } : {}),
    ...(c.notNull ? { notNull: true } : {}),
    ...(c.default !== undefined ? { default: c.default } : {}),
    ...(c.identity !== undefined ? { identity: c.identity.generation } : {}),
    ...(c.generated !== undefined ? { generated: c.generated } : {}),
    ...(c.collation !== undefined && !isDefaultCollation(c.collation)
      ? { collation: c.collation }
      : {}),
    ...(c.comment !== undefined ? { comment: c.comment } : {}),
    ...columnType(c.type, ctx),
  }
}

/** Логічні імена колонок таблиці; колонка без імені вже названа діагностикою. */
function logical(names: TableNames, physical: readonly string[]): string[] {
  return physical.map((p) => names.columns.get(p) ?? p)
}

function foreignKey(
  fk: CatalogTable["foreignKeys"][number],
  names: TableNames,
  ctx: TablesContext
): Json {
  const { schema, table, columns } = fk.references
  const target = ctx.tables.get(qualified(schema, table))
  return {
    name: fk.name,
    columns: logical(names, fk.columns),
    references:
      target === undefined
        ? { external: { schema, table, columns } }
        : "keys" in target
          ? {
              object: { kind: target.kind, name: target.object },
              key: target.keys.get(columnsKey(columns)),
            }
          : {
              object: { kind: target.kind, name: target.object },
              columns: logical(target, columns),
            },
    ...(fk.onDelete !== "noAction" ? { onDelete: fk.onDelete } : {}),
    ...(fk.onUpdate !== "noAction" ? { onUpdate: fk.onUpdate } : {}),
    ...(fk.deferrable !== "no" ? { deferrable: fk.deferrable } : {}),
  }
}

function indexKey(
  key: PhysicalIndexKey,
  method: string,
  names: TableNames,
  columns: ReadonlyMap<string, CatalogColumn>
): Json {
  const own = "column" in key ? columns.get(key.column) : undefined
  const { opclass, collation } = key
  // Колляція ключа, рівна колляції колонки, — та сама, що без неї.
  const columnCollation =
    own === undefined
      ? undefined
      : (own.collation ?? { name: DEFAULT_COLLATION })
  return {
    ...("column" in key
      ? { column: names.columns.get(key.column) ?? key.column }
      : { expression: key.expression }),
    ...(key.order !== undefined ? { order: key.order } : {}),
    ...(key.nulls !== undefined ? { nulls: key.nulls } : {}),
    ...(opclass !== undefined && !isDefaultOpclass(method, opclass, own)
      ? { opclass }
      : {}),
    ...(collation !== undefined &&
    !(own !== undefined && sameName(collation, columnCollation))
      ? { collation }
      : {}),
  }
}

/** Вираз без дужок, лапок, пробілів і приведення до `text`, у нижньому регістрі. */
const bareExpression = (expression: string): string =>
  expression.replace(/::text|[()"\s]/g, "").toLowerCase()

/**
 * Нормалізовані колонки пошуку таблиці (спека П2 §5, «Поля пошуку»): фізичне
 * ім'я похідної → фізичне ім'я колонки-джерела. Каталог бази походження
 * колонки не несе, тож похідну впізнає пара ознак — ім'я `<колонка>_search` і
 * вираз `searchPrefixNormalization(<колонка>)` у нормалізованій формі Postgres;
 * одна лише назва колонку автора не забере.
 */
export function derivedSearchColumns(
  table: CatalogTable
): ReadonlyMap<string, string> {
  const found = new Map<string, string>()
  for (const source of table.columns) {
    const name = searchColumnName(source.name)
    const derived = table.columns.find((c) => c.name === name)
    if (
      derived?.generated !== undefined &&
      bareExpression(derived.generated.expression) ===
        bareExpression(searchPrefixNormalization(source.name))
    )
      found.set(derived.name, source.name)
  }
  return found
}

/**
 * Поля пошуку опису: наявні оголошені поля, чиї колонки лишились, і джерела
 * похідних колонок бази. Режим — з наявного опису; без нього колонка в базі
 * означає `startsWith`: під типовим `contains` її не має ніхто, і перший же план
 * зняв би те, що introspect щойно описав.
 */
function searchOf(
  existing: Json | undefined,
  derived: ReadonlyMap<string, string>,
  names: TableNames
): Json {
  const declared = existing?.search as
    { fields?: string[]; mode?: string } | undefined
  const present = new Set(names.columns.values())
  const fields = [...(declared?.fields ?? []).filter((f) => present.has(f))]
  for (const source of derived.values()) {
    const name = names.columns.get(source)!
    if (!fields.includes(name)) fields.push(name)
  }
  if (declared === undefined && fields.length === 0) return {}
  const mode = declared === undefined ? "startsWith" : declared.mode
  return { search: { fields, ...(mode === undefined ? {} : { mode }) } }
}

/**
 * Опис `CustomTable` з таблиці каталогу: імена обмежень явні, фізичні імена —
 * поточні, значення за замовчуванням схеми файлу не пишуться (спека П2 §9).
 * З наявного опису беруться id і те, чого база не знає (заголовки, скоуп).
 */
export function customTableData(
  table: CatalogTable,
  names: TableNames,
  ctx: TablesContext,
  existing: ExistingObject | undefined
): Json {
  const raw = existing?.raw
  const byName = new Map(table.columns.map((c) => [c.name, c]))
  const scopeColumn = scopeColumnOf(existing, names)
  // Похідну колонку пошуку й її індекс виводить компілятор із `search`:
  // описані як власні, вони зіткнулися б із похідними
  const derived = derivedSearchColumns(table)
  // Виводить компілятор лише індекс одного ключа `text_pattern_ops` без
  // решти ознак: решту індексів з похідною колонкою (складений, унікальний,
  // частковий) створив автор, і вони лишаються власними.
  const isDerivedIndex = (index: CatalogTable["indexes"][number]) => {
    const [key, ...rest] = index.keys
    return (
      rest.length === 0 &&
      key !== undefined &&
      "column" in key &&
      derived.has(key.column) &&
      key.opclass?.name === "text_pattern_ops" &&
      key.order === undefined &&
      key.nulls === undefined &&
      key.collation === undefined &&
      index.method === "btree" &&
      !index.unique &&
      !index.nullsNotDistinct &&
      index.include.length === 0 &&
      index.where === undefined
    )
  }
  return {
    ...(typeof raw?.id === "string" ? { id: raw.id } : {}),
    kind: "CustomTable",
    name: names.object,
    physicalName: table.name,
    // Мітку призначено раз: повторний introspect її переносить, а нова
    // таблиця отримує її від доповнення, як у `fix`.
    ...(typeof raw?.kindLabel === "string" ? { kindLabel: raw.kindLabel } : {}),
    ...(table.schema !== ctx.defaultSchema ? { schema: table.schema } : {}),
    ...pick(raw, ["scope", "title", "description"]),
    ...(table.comment !== undefined ? { comment: table.comment } : {}),
    columns: table.columns
      .filter((c) => !derived.has(c.name))
      .map((c) =>
        column(
          c,
          names.columns.get(c.name)!,
          ctx,
          existing?.columns.get(c.name)
        )
      ),
    ...(table.primaryKey !== undefined
      ? {
          primaryKey: {
            name: table.primaryKey.name,
            columns: logical(names, table.primaryKey.columns),
            ...(table.primaryKey.deferrable !== undefined
              ? { deferrable: table.primaryKey.deferrable }
              : {}),
          },
        }
      : {}),
    ...nonEmpty(
      "uniques",
      table.uniques.map((u) => ({
        name: u.name,
        columns: logical(names, u.columns),
        ...(u.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
        ...(u.deferrable !== undefined ? { deferrable: u.deferrable } : {}),
      }))
    ),
    ...nonEmpty("checks", table.checks),
    ...nonEmpty(
      "foreignKeys",
      table.foreignKeys.map((fk) => foreignKey(fk, names, ctx))
    ),
    ...nonEmpty(
      "indexes",
      table.indexes
        .filter((index) => !isDerivedIndex(index))
        .map((index) => ({
          name: index.name,
          ...(index.unique ? { unique: true } : {}),
          ...(index.method !== "btree" ? { method: index.method } : {}),
          keys: index.keys.map((key) =>
            indexKey(key, index.method, names, byName)
          ),
          ...nonEmpty("include", logical(names, index.include)),
          ...(index.where !== undefined ? { where: index.where } : {}),
          ...(index.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
        }))
    ),
    ...(scopeColumn !== undefined ? { scopeColumn } : {}),
    ...searchOf(raw, derived, names),
    ...(table.rowLevelSecurity !== "off"
      ? { rowLevelSecurity: table.rowLevelSecurity }
      : {}),
  }
}

/** Опис `PgEnum`: значення — мітки в порядку бази. */
export function pgEnumData(
  type: CatalogEnumType,
  name: string,
  defaultSchema: string,
  existing: ExistingObject | undefined
): Json {
  const raw = existing?.raw
  return {
    ...(typeof raw?.id === "string" ? { id: raw.id } : {}),
    kind: "PgEnum",
    name,
    physicalName: type.name,
    ...(type.schema !== defaultSchema ? { schema: type.schema } : {}),
    ...pick(raw, ["title", "description"]),
    values: type.values,
  }
}

/**
 * Скоуп-колонку база не знає: її назвав автор. Вона лишається, доки колонка з
 * тим самим фізичним іменем є в таблиці.
 */
function scopeColumnOf(
  existing: ExistingObject | undefined,
  names: TableNames
): string | undefined {
  const declared = existing?.raw.scopeColumn
  if (typeof declared !== "string") return undefined
  for (const [physical, c] of existing!.columns)
    if (c.name === declared) return names.columns.get(physical)
  return undefined
}

function pick(raw: Json | undefined, keys: readonly string[]): Json {
  if (raw === undefined) return {}
  return Object.fromEntries(
    keys.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]])
  )
}

function nonEmpty(key: string, items: readonly unknown[]): Json {
  return items.length > 0 ? { [key]: items } : {}
}
