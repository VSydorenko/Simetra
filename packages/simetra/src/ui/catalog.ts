import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ReactNode,
} from "react"
import {
  catalogIndex,
  filterCollator,
  reportName,
  type CatalogEntry,
  type CatalogEntryReport,
  type CatalogIndex,
  type ClientCatalog,
  type FilterCollator,
} from "simetra/model"
import type { CalendarSource } from "./calendar-source"
import { useTexts } from "./messages"
import type { ReportItems } from "./report/report-items"
import type { ObjectForms } from "simetra/ui/model"

// Каталог — артефакт збірки, а не стан сесії: хости читають його з власного
// контексту, тож колонки є й тоді, коли рантайму даних ще чи вже немає.
const CatalogContext = createContext<CatalogIndex | null>(null)

// Звіти — окремо від індексу: він тримає лише те, чим відмова називає звіт, а
// екрану потрібне все оголошення.
/** Не публічний API. */
export const ReportsContext = createContext<{
  readonly byName: ReadonlyMap<string, CatalogEntryReport>
  /** Порядок тексту в умовах: мова проєкту, як у сервера. */
  readonly collator: FilterCollator
} | null>(null)

// Пояс проєкту — окремим значенням: показ дати не потребує переліку об'єктів.
const TimeZoneContext = createContext<string | null>(null)

// Календар дає застосунок: чи стоїть його бібліотека, платформа до натиску не
// знає.
const CalendarContext = createContext<CalendarSource | undefined>(undefined)

// Код форм дає застосунок згенерованою реєстрацією: каталог несе лише ознаку.
const FormsContext = createContext<ObjectForms | undefined>(undefined)

// Пункти меню клітинки звіту дає застосунок: каталог їх не знає.
const ReportItemsContext = createContext<ReportItems | undefined>(undefined)

// Назва застосунку — окремо з тієї ж причини.
const ApplicationContext = createContext<ClientCatalog["application"] | null>(
  null
)

/**
 * Provides the client catalog (`client-catalog.json`) to T5 hosts, with the
 * `timezone` of the project every `DateTime` is shown and entered in.
 */
export function CatalogProvider(props: {
  catalog: ClientCatalog
  /**
   * Loads the calendar of the date fields, at the first press:
   * `() => import("simetra/ui/calendar")`. Without it the fields take typed
   * dates and have no calendar button.
   */
  calendar?: CalendarSource | undefined
  /**
   * The lazy imports of the object form code: `objectForms` of the generated
   * `object-forms.ts`. `simetraApp` checks them against the catalog.
   */
  forms?: ObjectForms | undefined
  /**
   * The items the application adds to the menu of a cell of a report, by the name
   * of the report. `simetraApp` checks the names.
   */
  reportItems?: ReportItems | undefined
  children?: ReactNode
}) {
  const index = useMemo(
    // Регістри — для тексту браку: відмова називає регістр і його виміри.
    () =>
      catalogIndex(
        props.catalog.objects,
        props.catalog.registers,
        props.catalog.interface
      ),
    [props.catalog]
  )
  const reports = useMemo(
    () => ({
      byName: new Map(
        props.catalog.reports?.map((one) => [reportName(one), one])
      ),
      collator: filterCollator(props.catalog.sortLanguage),
    }),
    [props.catalog]
  )
  return createElement(
    CatalogContext.Provider,
    { value: index },
    createElement(
      TimeZoneContext.Provider,
      { value: props.catalog.timezone },
      createElement(
        ApplicationContext.Provider,
        { value: props.catalog.application },
        createElement(
          CalendarContext.Provider,
          { value: props.calendar },
          createElement(
            FormsContext.Provider,
            { value: props.forms },
            createElement(
              ReportsContext.Provider,
              { value: reports },
              createElement(
                ReportItemsContext.Provider,
                { value: props.reportItems },
                props.children
              )
            )
          )
        )
      )
    )
  )
}

/**
 * The name of the browser tab: `children`, then the title of the application;
 * without `children` — the application alone. Render one per page, inside
 * `CatalogProvider`; the routes of `simetra/shell` render theirs. It reaches the
 * `<head>` from any place, also in the server HTML, so the page needs no other
 * `<title>`: the first one in the document wins. `translate` gives the title of
 * the application by the key `application`.
 */
export function PageTitle(props: { children?: string }) {
  const application = useContext(ApplicationContext)
  const { title } = useTexts()
  if (application === null) return null
  const name = title("application", application.title, application.name)
  return createElement(
    "title",
    null,
    // Один рядок: кілька дітей `<title>` React у заголовок не складає.
    props.children ? `${props.children} — ${name}` : name
  )
}

/** The loader of the form code of `object` (`"<Kind>.<Name>"`); не публічний API. */
export const useObjectFormLoader = (
  object: string
): ObjectForms[string] | undefined => useContext(FormsContext)?.[object]

/** The items of the application for the cells of reports; не публічний API. */
export const useReportItems = (): ReportItems | undefined =>
  useContext(ReportItemsContext)

/** What loads the calendar of the date fields; не публічний API. */
export const useCalendarSource = (): CalendarSource | undefined =>
  useContext(CalendarContext)

/** Пояс проєкту для дати з часом; не публічний API. */
export function useTimeZone(): string {
  const zone = useContext(TimeZoneContext)
  // Запасного поясу немає: чужий пояс мовчки показав би інший день.
  if (zone === null) {
    throw new Error(
      "A DateTime is shown or edited with no CatalogProvider above it. " +
        "A moment is shown and entered in the timezone of the client catalog, never in the zone of the browser or the server. " +
        "Render FieldView and FieldEditor inside CatalogProvider of simetra/ui with the generated client catalog (ui.time-zone-missing)"
    )
  }
  return zone
}

/** Каталог, коли він є: текст відмови працює й без нього; не публічний API. */
export const useKnownCatalog = (): CatalogIndex | null =>
  useContext(CatalogContext)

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

/** Оголошення звіту за `id`; не публічний API. */
export function useReportById(): (
  id: string
) => CatalogEntryReport | undefined {
  const reports = useContext(ReportsContext)
  return (id) =>
    reports === null
      ? undefined
      : [...reports.byName.values()].find((one) => one.id === id)
}

/** Оголошення звіту `"Report.<name>"`; не публічний API. */
export function useCatalogReport(report: string): {
  entry: CatalogEntryReport
  collator: FilterCollator
} {
  const reports = useContext(ReportsContext)
  const entry = reports?.byName.get(report)
  if (reports === null || entry === undefined) {
    throw new TypeError(
      `ReportHost: the client catalog has no report "${report}"${reports === null ? ", because no CatalogProvider stands above it" : ""}. ` +
        'ReportHost takes the logical name "Report.<name>" of a report of the metadata. ' +
        "Name an existing report, or declare this one and regenerate the client catalog. " +
        "(ui.report-unknown)"
    )
  }
  return { entry, collator: reports.collator }
}
