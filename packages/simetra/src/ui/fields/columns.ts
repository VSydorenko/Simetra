import type {
  CatalogEntry,
  CatalogEntryAttribute,
  CatalogEntrySection,
} from "simetra/model"

/**
 * A column of a list or a field of a card: the catalog attribute. A host shows
 * its name through `resolveTitle(…, attribute.title, name, …)`.
 */
export interface FieldColumn {
  /** Логічне ім'я реквізиту: ключ значень рядка. */
  name: string
  attribute: CatalogEntryAttribute
}

/**
 * Службова колонка — не реквізит для людини. Чи службовий реквізит (носій
 * скоупу, копія колонки прав), каже позначка каталогу `service`: її рахує
 * компілятор, власного правила тут немає. Ключ, версія й колонка-мітка пари
 * (`typeColumn`) — не реквізити й позначки не мають: в `attributes` каталогу
 * вони не трапляються, але фільтр їх називає, щоб форма каталогу не
 * вирішувала, що показувати.
 */
function serviceColumns(
  entry: CatalogEntry | CatalogEntrySection
): ReadonlySet<string> {
  return new Set([
    entry.key,
    // Рядок ТЧ власної версії не має.
    ...("versionColumn" in entry ? [entry.versionColumn] : []),
    ...entry.attributes.flatMap((a) => [
      ...(a.service === true ? [a.column] : []),
      ...(a.pair === undefined ? [] : [a.pair.typeColumn]),
    ]),
  ])
}

function columnsOf(
  entry: CatalogEntry | CatalogEntrySection,
  include: (attribute: CatalogEntryAttribute) => boolean
): FieldColumn[] {
  const service = serviceColumns(entry)
  return entry.attributes
    .filter((a) => include(a) && !service.has(a.column))
    .map((attribute) => ({
      name: attribute.name,
      attribute,
    }))
}

/** List columns: eager header attributes in catalog order, no service ones. */
export function headerColumns(entry: CatalogEntry): FieldColumn[] {
  return columnsOf(entry, (a) => a.load !== "lazy")
}

/**
 * Card fields of the header or of a tabular section: like
 * {@link headerColumns}, lazy attributes included.
 */
export function cardFields(
  entry: CatalogEntry | CatalogEntrySection
): FieldColumn[] {
  return columnsOf(entry, () => true)
}

/** A `Ref` column that points to objects of one catalog entry. */
export const isObjectRef = (attribute: CatalogEntryAttribute): boolean =>
  attribute.type === "Ref" &&
  attribute.ref !== undefined &&
  attribute.enumValues === undefined &&
  attribute.pair === undefined

/**
 * The `include` of a read: the `Ref` columns whose targets come with the rows.
 * One choice for the list and the card.
 */
export function refInclude(columns: readonly FieldColumn[]): string[] {
  return columns
    .filter((column) => isObjectRef(column.attribute))
    .map((column) => column.name)
}
