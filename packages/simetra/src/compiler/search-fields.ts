import {
  DEFAULT_SEARCH_MODE,
  KIND_REGISTRY,
  effectiveSearch,
  logicalElementName,
  searchColumnName,
  standardLogicalName,
  type AttributeCase,
  type EffectiveNumbering,
  type PhysicalColumn,
  type Search,
  type SearchMode,
} from "simetra/model"
import type { ParsedObject } from "./stages/files"

/**
 * Поле пошуку, яке компілятор не збудує (спека П2 §5, «Поля пошуку»): лише
 * оголошене `fields` може так помилитися — типові поля дає реєстр.
 */
export type SearchFieldProblem =
  "unknown" | "duplicate" | "tabularSection" | "ref" | "generated" | "richText"

/** Поле шапки, що знайдене за логічним ім'ям, і чи дає воно нормалізовану колонку. */
export interface SearchField {
  name: string
  /** Походження колонки поля у знімку: стандартний реквізит чи елемент. */
  origin: { standard: string } | { elementId: string }
  /** `String`/`Text`, не масив: лише таке поле може мати нормалізовану колонку. */
  text: boolean
  /**
   * Поле має нормалізовану колонку й індекс: воно текстове (`text`), і є кому
   * його читати за початком — вибір посилання читає так головний реквізит, а
   * режим `startsWith` кожне поле. `contains` індексу не читає, тож колонка
   * під ним лише дорожчала б запис.
   */
  normalized: boolean
}

export interface ResolvedSearch {
  mode: SearchMode
  fields: SearchField[]
  /** Помилки оголошених полів з місцем у `search.fields`. */
  problems: { problem: SearchFieldProblem; index: number; name: string }[]
}

interface HeaderElement {
  id?: string
  name: string
  type: string
  array?: boolean
  generated?: unknown
}

/**
 * Ефективні поля пошуку об'єкта, зіставлені з реквізитами шапки: одне
 * джерело і для стадії моделі (колонки й індекси), і для діагностик стадії 4.
 * Поле, що не знайдене чи заборонене, у `fields` не йде.
 */
export function resolveSearch(
  object: Pick<ParsedObject, "kind" | "data">,
  style: AttributeCase,
  numbering: EffectiveNumbering | undefined
): ResolvedSearch {
  const def = KIND_REGISTRY[object.kind]
  const data = object.data as {
    search?: Search
    tabularSections?: { name: string; attributes: { name: string }[] }[]
  } & Record<string, unknown>
  const search = effectiveSearch(object.kind, data)
  const result: ResolvedSearch = {
    mode: search?.mode ?? DEFAULT_SEARCH_MODE,
    fields: [],
    problems: [],
  }
  if (search === undefined) return result
  const main = def.mainAttribute?.(object.data)

  type Found = Omit<SearchField, "name" | "normalized"> & {
    canonical: string
    problem?: SearchFieldProblem
  }
  const header = new Map<string, Found>()
  for (const column of def.standardColumns(object.data, numbering)) {
    const logical = standardLogicalName(column, style)
    const type = "raw" in column.type ? undefined : column.type
    const found: Found = {
      canonical: `standard:${column.logicalName}`,
      origin: { standard: logical },
      text:
        (type?.type === "String" || type?.type === "Text") &&
        type.array !== true,
      ...(column.ref !== undefined || type?.type === "Ref"
        ? { problem: "ref" as const }
        : {}),
    }
    // Обидва стилі імені ведуть до однієї колонки (як у `indexes`).
    header.set(column.logicalName, found)
    header.set(logical, found)
  }
  for (const field of def.columnFields) {
    for (const element of (data[field] ?? []) as HeaderElement[]) {
      header.set(element.name, {
        canonical: `element:${element.id ?? element.name}`,
        origin: { elementId: element.id ?? "" },
        text:
          (element.type === "String" || element.type === "Text") &&
          element.array !== true,
        ...(element.type === "Ref"
          ? { problem: "ref" as const }
          : element.type === "RichText"
            ? { problem: "richText" as const }
            : element.generated !== undefined
              ? // Вираз генерації не може посилатися на згенеровану колонку
                // (42P17): нормалізованої колонки над нею не буде.
                { problem: "generated" as const }
              : {}),
      })
    }
  }
  const sectionNames = new Set(
    (def.tabularSectionColumns === undefined
      ? []
      : (data.tabularSections ?? [])
    ).flatMap((s) => [s.name, ...s.attributes.map((a) => a.name)])
  )

  const seen = new Set<string>()
  search.fields.forEach((name, index) => {
    const found = header.get(name)
    const problem: SearchFieldProblem | undefined =
      found === undefined
        ? sectionNames.has(name)
          ? "tabularSection"
          : "unknown"
        : seen.has(found.canonical)
          ? "duplicate"
          : found.problem
    if (found !== undefined) seen.add(found.canonical)
    if (problem !== undefined) {
      result.problems.push({ problem, index, name })
      return
    }
    result.fields.push({
      name,
      origin: found!.origin,
      text: found!.text,
      normalized:
        found!.text &&
        (search.mode === "startsWith" ||
          found!.canonical === `standard:${main}`),
    })
  })
  return result
}

/** Колонка поля у знімку за походженням (не за фізичним іменем). */
export function searchFieldColumn<
  C extends Pick<PhysicalColumn, "name" | "origin">,
>(columns: readonly C[], field: SearchField): C | undefined {
  return columns.find((c) =>
    "standard" in field.origin
      ? c.origin.standard === field.origin.standard &&
        c.origin.elementId === undefined
      : c.origin.elementId === field.origin.elementId
  )
}

/**
 * Похідна колонка власного поля пошуку прийнятої таблиці, яку опис називає
 * ім'ям (ключ індексу, який автор побудував над нею): у теці такої колонки
 * немає, її виводить компілятор із `search`. Ім'я — як його пише зворотна
 * генерація з фізичного (`logicalElementName`), або саме фізичне. Одне
 * правило для стадії 2 (діагностика) і стадії 3 (ключ індексу у знімку).
 * Режим пошуку тут не питають: теку з `contains`, чию колонку база ще має,
 * інакше не було б чим відремонтувати.
 */
export function derivedSearchColumn(
  object: ParsedObject,
  style: AttributeCase,
  name: string
): { field: string; column: string } | undefined {
  const columns = (
    object.data as {
      columns?: { id?: string; physicalName?: string }[]
    }
  ).columns
  if (columns === undefined) return undefined
  for (const field of resolveSearch(object, style, undefined).fields) {
    if (!field.text || !("elementId" in field.origin)) continue
    const { elementId } = field.origin
    const source = columns.find((c) => c.id === elementId)?.physicalName
    if (source === undefined) continue
    const column = searchColumnName(source)
    if (name === column || name === logicalElementName(column, style))
      return { field: field.name, column }
  }
  return undefined
}

/**
 * Фізичні імена похідних колонок, над якими автор прийнятої таблиці побудував
 * власний ключ. Це помилка ремонту, але до ремонту колонка мусить лишитись у
 * моделі, хоч читача в неї вже немає: інакше ключ вказував би в порожнечу.
 */
export function keyedSearchColumns(
  object: ParsedObject,
  style: AttributeCase
): ReadonlySet<string> {
  // `indexes` інших видів має іншу форму, а власних ключів над похідною там немає.
  if (object.kind !== "CustomTable") return new Set()
  const { indexes = [], uniques = [] } = object.data as {
    indexes?: { keys: { column?: string }[]; include?: string[] }[]
    uniques?: { columns: string[] }[]
  }
  const names = [
    ...indexes.flatMap(({ keys, include = [] }) => [
      ...keys.flatMap(({ column }) => column ?? []),
      ...include,
    ]),
    ...uniques.flatMap(({ columns }) => columns),
  ]
  return new Set(
    names.flatMap(
      (name) => derivedSearchColumn(object, style, name)?.column ?? []
    )
  )
}
