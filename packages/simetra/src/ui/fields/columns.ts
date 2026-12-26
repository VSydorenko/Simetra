import {
  INCLUDE_MAX,
  isFormField,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntrySection,
  type CatalogIndex,
} from "simetra/model"
import { folderFlag } from "../folder"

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
 * The fields of a card header a person fills, or every one of a tabular
 * section; lazy attributes included.
 */
export function cardFields(
  entry: CatalogEntry | CatalogEntrySection
): FieldColumn[] {
  // Час рядка й позначку видалення в шапці веде система: про них каже стан
  // картки, а не поле. Групу від елемента відрізняє команда створення.
  const flag = "tabularSections" in entry ? folderFlag(entry) : undefined
  return "tabularSections" in entry
    ? columnsOf(entry, (one) => isFormField(one) && one !== flag)
    : columnsOf(entry, () => true)
}

/** The columns of a section a form names, in its order; without names — all. */
export function namedColumns(
  section: CatalogEntrySection,
  names: readonly string[] | undefined
): FieldColumn[] {
  const columns = cardFields(section)
  return (
    names?.flatMap((name) => columns.filter((c) => c.name === name)) ?? columns
  )
}

/** A `Ref` column that points to objects of one catalog entry. */
export const isObjectRef = (attribute: CatalogEntryAttribute): boolean =>
  attribute.type === "Ref" &&
  attribute.ref !== undefined &&
  attribute.enumValues === undefined &&
  attribute.pair === undefined

/**
 * The `include` of a read: the `Ref` columns whose targets come with the rows.
 * One choice for the list and the card. A target outside the client catalog is
 * left out, and so is every column past `INCLUDE_MAX`: the read refuses both.
 */
export function refInclude(
  columns: readonly FieldColumn[],
  catalog: CatalogIndex
): string[] {
  return columns
    .filter(
      ({ attribute }) =>
        isObjectRef(attribute) &&
        // Ціль без контракту — законний вихід компілятора.
        catalog.byId.has(attribute.ref!.object)
    )
    .slice(0, INCLUDE_MAX)
    .map((column) => column.name)
}
