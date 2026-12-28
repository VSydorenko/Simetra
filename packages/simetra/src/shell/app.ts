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
  type CatalogEntryRegister,
  type CatalogIndex,
  type ClientCatalog,
  type MetadataRef,
} from "simetra/model"
import {
  CatalogProvider,
  MessagesProvider,
  type CalendarSource,
  type ReportItems,
} from "simetra/ui"
import {
  resolveTitle,
  type ObjectForms,
  type Translate,
} from "simetra/ui/model"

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

/** A register of the catalog as {@link registerRoute} takes it. */
export interface RegisterDescriptor {
  /** Logical name `"<kind>.<name>"`. */
  readonly ref: string
  /** The register UUID. */
  readonly id: string
}

const registers = new WeakMap<
  RegisterDescriptor,
  { entry: CatalogEntryRegister; catalog: CatalogIndex; timezone: string }
>()

/** The register behind a descriptor made by `simetraApp(...).register`. */
export function registerOf(register: RegisterDescriptor): {
  entry: CatalogEntryRegister
  catalog: CatalogIndex
  timezone: string
} {
  const found = registers.get(register)
  if (found === undefined) {
    throw new TypeError(
      "registerRoute: this is not a descriptor of a register. " +
        "A route takes the descriptor made by the application over its client catalog. " +
        'Pass app.register({ kind: "AccumulationRegister", name: "Stock" }). ' +
        "(shell.register-descriptor)"
    )
  }
  return found
}

// Запис каталогу не входить у публічну форму дескриптора `{ ref, id }`
// (спека §6): маршрути беруть його з каталогу додатка, а не з пам'яті
// викликача, і цей WeakMap — єдиний шлях до нього.
const entries = new WeakMap<
  EntityDescriptor,
  {
    entry: CatalogEntry
    catalog: CatalogIndex
    timezone: string
    loadForm: ObjectForms[string] | undefined
  }
>()

/**
 * The catalog entry behind a descriptor made by `simetraApp(...).object`, with
 * the catalog and the time zone of that app and the lazy import of the form code
 * of the object, when it has one.
 */
export function entryOf(entity: EntityDescriptor): {
  entry: CatalogEntry
  catalog: CatalogIndex
  timezone: string
  loadForm: ObjectForms[string] | undefined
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
  /**
   * The lazy imports of the object form code: `objectForms` of the generated
   * `object-forms.ts`. It holds exactly the objects whose catalog entry
   * declares form code, or `simetraApp` throws.
   */
  readonly forms?: ObjectForms
  /**
   * The items the application adds to the menu of a cell of a report, by the name
   * of the report: on its page, in a card and on a screen of your own.
   */
  readonly reportItems?: ReportItems
}

// Під чужою назвою пункти мовчки не з'явились би.
function checkReportItems(catalog: ClientCatalog, items: ReportItems): void {
  const known = new Set(catalog.reports?.map(({ name }) => name))
  const unknown = Object.keys(items).filter((name) => !known.has(name))
  if (unknown.length > 0)
    throw new TypeError(
      `simetraApp: reportItems names ${unknown.join(", ")}, which the client catalog has not. ` +
        "reportItems is keyed by the name of a Report object of the metadata, without `Report.`. " +
        `${known.size === 0 ? "The catalog has no report: remove reportItems" : `Name one of: ${[...known].join(", ")}`}, or regenerate the client catalog. ` +
        "(shell.report-items-unknown)"
    )
}

// Обидва боки звіряються під час створення застосунку: без імпорту обробник
// мовчки не виконувався б, а зайвий імпорт означає реєстрацію іншої компіляції.
function checkForms(
  catalog: ClientCatalog,
  index: CatalogIndex,
  forms: ObjectForms
): void {
  const declared = new Set(
    catalog.objects
      .filter((o) => index.presentationById.get(o.id)?.changeHandler)
      .map((o) => `${o.kind}.${o.name}`)
  )
  const fix =
    "Run `simetra compile` and pass the forms of the same compile as the catalog: " +
    "simetraApp(catalog, { forms: objectForms }) with objectForms from the generated object-forms.ts."
  const missing = [...declared].filter((name) => !Object.hasOwn(forms, name))
  if (missing.length > 0) {
    throw new TypeError(
      `simetraApp: forms has no loader for ${missing.join(", ")}, which declares presentation.changeHandler. ` +
        "Every object with form code needs its import in forms, or the code never runs. " +
        `${fix} (ui.object-form-missing)`
    )
  }
  const undeclared = Object.keys(forms).filter((name) => !declared.has(name))
  if (undeclared.length > 0) {
    throw new TypeError(
      `simetraApp: forms has ${undeclared.join(", ")}, which the catalog does not declare with presentation.changeHandler. ` +
        "forms holds exactly the objects with form code. " +
        `${fix} (ui.object-form-undeclared)`
    )
  }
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
  /**
   * The descriptor of a register; a `TypeError` for one outside the client
   * catalog, such as an information register that documents write.
   */
  register(ref: MetadataRef): RegisterDescriptor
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
  { translate, calendar, forms, reportItems }: SimetraAppOptions = {}
): SimetraApp {
  const index = catalogIndex(
    catalog.objects,
    catalog.registers,
    catalog.interface
  )
  checkForms(catalog, index, forms ?? {})
  checkReportItems(catalog, reportItems ?? {})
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
        loadForm: forms?.[name],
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
    register(ref) {
      const name = `${ref.kind}.${ref.name}`
      const entry = index.registerByRef.get(name)
      if (entry === undefined) {
        throw new TypeError(
          `simetraApp: the client catalog has no register "${name}". ` +
            "register() takes a register whose records or movements the client reads: an accumulation register, or an information register that no document writes. " +
            "Name an existing register, or declare this one and regenerate the client catalog. " +
            "(shell.register-unknown)"
        )
      }
      const descriptor: RegisterDescriptor = { ref: name, id: entry.id }
      registers.set(descriptor, {
        ...{ entry, catalog: index, timezone: catalog.timezone },
      })
      return descriptor
    },
    createRuntime: (options) => createDataRuntime({ ...options, catalog }),
    Provider: (props) =>
      createElement(
        CatalogProvider,
        { catalog, calendar, forms, reportItems },
        createElement(MessagesProvider, { locale, translate }, props.children)
      ),
  }
}
