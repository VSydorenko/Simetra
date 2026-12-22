import type {
  CatalogEntry,
  CatalogEntryAttribute,
  CatalogEntrySection,
} from "./catalog"

/** Column lists of one table of a catalog object. */
export interface ColumnLists {
  insert: readonly string[]
  update: readonly string[]
  /** Columns a list read returns (lazy ones excluded). */
  read: readonly string[]
  /** Columns only a single-record read returns. */
  lazy: readonly string[]
}

/**
 * Column lists of one tabular section: the header lists without `update`.
 */
// Рядок ТЧ при кожній дії записується наново цілком (масив ТЧ переписує рядки),
// тож і сумісність, і кодування рядків звіряють його лише з переліком вставки.
export type SectionColumnLists = Omit<ColumnLists, "update">

/**
 * Column lists of a header and of each tabular section, keyed by section id.
 */
export interface ObjectColumns extends ColumnLists {
  tabularSections: ReadonlyMap<string, SectionColumnLists>
}

/**
 * The physical columns of an attribute: a polymorphic pair takes two, its id
 * column first and its type column after it.
 */
export const columnsOf = (attribute: CatalogEntryAttribute): string[] =>
  attribute.pair === undefined
    ? [attribute.column]
    : [attribute.column, attribute.pair.typeColumn]

// Без дублів, порядок — перше входження: скоуп скоупленого довідника є й
// реквізитом, а в кореня `scopeColumn` дорівнює ключу.
const unique = (columns: readonly string[]): string[] => [...new Set(columns)]

const flat = (attributes: readonly CatalogEntryAttribute[]): string[] =>
  attributes.flatMap(columnsOf)

/** A field an operation writes: its logical name and its columns. */
export interface WriteField {
  readonly name: string
  readonly columns: readonly string[]
}

/**
 * The header fields an operation writes: the attributes with `insert` for
 * `create` (and for a `creatorMember` record of the membership catalog), with
 * `update` for `update` and its `expectedValues`. The key and the version are
 * not among them: the id and `expectedVersion` carry them. The server checks
 * the columns of a request by these fields (`objectColumns`), and the client
 * refuses any other name in `values` as a caller error before the transport,
 * so both judge by one list (`docs/architecture/client-data.md`
 * «Звірка сумісності й контракт сесії»).
 */
export function headerWriteFields(
  entry: CatalogEntry,
  action: "create" | "update"
): readonly WriteField[] {
  return entry.attributes
    .filter((a) => (action === "create" ? a.insert : a.update))
    .map((a) => ({ name: a.name, columns: columnsOf(a) }))
}

/**
 * The fields a tabular section line carries in an operation: its key and the
 * attributes with `insert`. The server accepts a line with these fields only
 * (`objectColumns(...).tabularSections[*].insert`), and the client builds and
 * checks a line by the same list.
 */
export function sectionLineFields(
  section: CatalogEntrySection
): readonly WriteField[] {
  return [
    { name: section.keyName, columns: [section.key] },
    ...section.attributes
      .filter((a) => a.insert)
      .map((a) => ({ name: a.name, columns: columnsOf(a) })),
  ]
}

/**
 * Column lists of a catalog object, derived from the shared part alone, so the
 * server and the client agree on them (`docs/architecture/client-data.md` «Клієнтський каталог»).
 */
export function objectColumns(entry: CatalogEntry): ObjectColumns {
  const { attributes } = entry
  const eager = attributes.filter((a) => a.load !== "lazy")
  return {
    insert: unique(
      headerWriteFields(entry, "create").flatMap((f) => f.columns)
    ),
    update: unique(
      headerWriteFields(entry, "update").flatMap((f) => f.columns)
    ),
    read: unique([
      entry.key,
      entry.versionColumn,
      ...(entry.scopeColumn === undefined ? [] : [entry.scopeColumn]),
      ...flat(eager),
    ]),
    lazy: unique(
      attributes.filter((a) => a.load === "lazy").flatMap(columnsOf)
    ),
    tabularSections: new Map(
      entry.tabularSections.map((section) => [
        section.id,
        {
          insert: unique(sectionLineFields(section).flatMap((f) => f.columns)),
          read: unique([
            section.key,
            section.parent,
            section.lineNumber,
            ...flat(section.attributes),
          ]),
          lazy: [],
        },
      ])
    ),
  }
}
