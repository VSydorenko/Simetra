import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ReactNode,
} from "react"
import {
  catalogIndex,
  type CatalogEntry,
  type CatalogIndex,
  type ClientCatalog,
} from "simetra/model"

// Каталог — артефакт збірки, а не стан сесії: хости читають його з власного
// контексту, тож колонки є й тоді, коли рантайму даних ще чи вже немає.
const CatalogContext = createContext<CatalogIndex | null>(null)
const SortLanguageContext = createContext<string | null>(null)

/** Provides the client catalog (`client-catalog.json`) to T5 hosts. */
export function CatalogProvider(props: {
  catalog: ClientCatalog
  children?: ReactNode
}) {
  const index = useMemo(
    () => catalogIndex(props.catalog.objects),
    [props.catalog]
  )
  return createElement(
    CatalogContext.Provider,
    { value: index },
    createElement(
      SortLanguageContext.Provider,
      { value: props.catalog.sortLanguage },
      props.children
    )
  )
}

/** Внутрішній доступ хостів до цілей `Ref` за id; не публічний API. */
export function useCatalogIndex(): CatalogIndex {
  const index = useContext(CatalogContext)
  // Без провайдера — помилка збірки застосунку, а не порожній каталог: хост
  // без колонок виглядав би як порожній список.
  if (index === null) {
    throw new Error("useCatalogEntry requires a CatalogProvider")
  }
  return index
}

/**
 * Внутрішній доступ до мови сортування бази: нею T5 порівнює рядки так само,
 * як сервер; не публічний API.
 */
export function useSortLanguage(): string {
  const language = useContext(SortLanguageContext)
  // Типової мови немає: з нею локальні збіги розійшлися б із серверними.
  if (language === null) {
    throw new Error("useCatalogEntry requires a CatalogProvider")
  }
  return language
}

/**
 * The catalog entry of `object` (`"<kind>.<name>"`). Throws `Error` without a
 * `CatalogProvider` and `TypeError` for an object outside the catalog.
 */
export function useCatalogEntry(object: string): CatalogEntry {
  const entry = useCatalogIndex().byRef.get(object)
  if (entry === undefined) {
    throw new TypeError(`useCatalogEntry: unknown object ${object}`)
  }
  return entry
}
