import { createElement, type ReactElement, type ReactNode } from "react"
import {
  createDataRuntime,
  type DataRuntime,
  type DataRuntimeOptions,
} from "simetra/data"
import {
  catalogIndex,
  reportName,
  type CatalogEntry,
  type CatalogIndex,
  type ClientCatalog,
  type MetadataRef,
} from "simetra/model"
import {
  CatalogProvider,
  MessagesProvider,
  type CalendarSource,
} from "simetra/ui"
import { resolveTitle, type Translate } from "simetra/ui/model"

/** An object of the catalog as routes take it (P4-D spec §6). */
export interface EntityDescriptor {
  /** Logical object name `"<kind>.<name>"`. */
  readonly ref: string
  /** The object UUID. */
  readonly id: string
}

/** A report of the catalog as {@link reportRoute} takes it. */
export interface ReportDescriptor {
  /** Logical name `"Report.<name>"`. */
  readonly ref: string
  /** The report UUID. */
  readonly id: string
}

// Запис каталогу не входить у публічну форму дескриптора `{ ref, id }`
// (спека §6): маршрути беруть його з каталогу додатка, а не з пам'яті
// викликача, і цей WeakMap — єдиний шлях до нього.
const entries = new WeakMap<
  EntityDescriptor,
  { entry: CatalogEntry; catalog: CatalogIndex; timezone: string }
>()

/**
 * The catalog entry behind a descriptor made by `simetraApp(...).object`, with
 * the catalog and the time zone of that app.
 */
export function entryOf(entity: EntityDescriptor): {
  entry: CatalogEntry
  catalog: CatalogIndex
  timezone: string
} {
  const found = entries.get(entity)
  if (found === undefined) {
    throw new TypeError("not a descriptor made by simetraApp(catalog).object")
  }
  return found
}

export interface SimetraAppOptions {
  /** The text function of the application, before the platform texts and titles. */
  readonly translate?: Translate
  /**
   * The calendar of the date fields, loaded at the first press:
   * `() => import("simetra/ui/calendar")`. It needs the packages
   * `react-aria-components` and `@internationalized/date`; without it the
   * fields take typed dates and have no calendar button.
   */
  readonly calendar?: CalendarSource
}

export interface SimetraApp {
  /** The interface language: `defaultLocale` of the project, the same on the server and in the browser. */
  readonly locale: ClientCatalog["defaultLocale"]
  /** The text function given to `simetraApp`: with `locale`, the options of `resolveText`. */
  readonly translate?: Translate
  /**
   * The title of an object in the interface language, as the hosts show it; a
   * `TypeError` for an object outside the catalog.
   */
  title(ref: MetadataRef): string
  /**
   * The descriptor of an object; a `TypeError` for an object outside the
   * catalog, so a wrong route fails when the module is imported.
   */
  object(ref: MetadataRef): EntityDescriptor
  /** The descriptor of a report by its name; a `TypeError` outside the catalog. */
  report(name: string): ReportDescriptor
  /** Creates the data runtime of a session over this app's catalog. */
  createRuntime(options: Omit<DataRuntimeOptions, "catalog">): DataRuntime
  /**
   * Provides the same catalog and the interface language to the T5 hosts; the
   * only place that mounts `CatalogProvider` and `MessagesProvider`.
   */
  Provider(props: { children?: ReactNode }): ReactElement
}

/**
 * The app over one client catalog (`client-catalog.json`): the runtime and the
 * T5 hosts read the same object, so they cannot disagree (P4-D spec §5).
 */
export function simetraApp(
  catalog: ClientCatalog,
  { translate, calendar }: SimetraAppOptions = {}
): SimetraApp {
  const index = catalogIndex(
    catalog.objects,
    catalog.registers,
    catalog.interface
  )
  const locale = catalog.defaultLocale
  const known = (ref: MetadataRef) => {
    const name = `${ref.kind}.${ref.name}`
    const entry = index.byRef.get(name)
    if (entry === undefined) {
      throw new TypeError(`simetraApp: unknown object ${name}`)
    }
    return { name, entry }
  }
  return {
    locale,
    translate,
    title(ref) {
      const { name, entry } = known(ref)
      return resolveTitle(`catalog.${name}`, entry.title, entry.name, {
        locale,
        translate,
      })
    },
    object(ref) {
      const { name, entry } = known(ref)
      const entity: EntityDescriptor = { ref: name, id: entry.id }
      entries.set(entity, {
        entry,
        catalog: index,
        timezone: catalog.timezone,
      })
      return entity
    },
    report(name) {
      const report = catalog.reports?.find((one) => one.name === name)
      if (report === undefined) {
        throw new TypeError(
          `simetraApp: the client catalog has no report "${name}". ` +
            "report() takes the name of a Report object of the metadata. " +
            "Name an existing report, or declare this one and regenerate the client catalog. " +
            "(shell.report-unknown)"
        )
      }
      return { ref: reportName(report), id: report.id }
    },
    createRuntime: (options) => createDataRuntime({ ...options, catalog }),
    Provider: (props) =>
      createElement(
        CatalogProvider,
        { catalog, calendar },
        createElement(MessagesProvider, { locale, translate }, props.children)
      ),
  }
}
