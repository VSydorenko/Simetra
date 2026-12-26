import { createElement, type ReactElement, type ReactNode } from "react"
import {
  createDataRuntime,
  type DataRuntime,
  type DataRuntimeOptions,
} from "simetra/data"
import {
  catalogIndex,
  type CatalogEntry,
  type CatalogIndex,
  type ClientCatalog,
  type MetadataRef,
} from "simetra/model"
import { CatalogProvider, MessagesProvider } from "simetra/ui"
import {
  resolveTitle,
  type TextOptions,
  type Translate,
} from "simetra/ui/model"

/** An object of the catalog as routes take it (P4-D spec §6). */
export interface EntityDescriptor {
  /** Logical object name `"<kind>.<name>"`. */
  readonly ref: string
  /** The object UUID. */
  readonly id: string
}

// Запис каталогу не входить у публічну форму дескриптора `{ ref, id }`
// (спека §6): маршрути беруть його з каталогу додатка, а не з пам'яті
// викликача, і цей WeakMap — єдиний шлях до нього.
const entries = new WeakMap<EntityDescriptor, Behind>()

interface Behind {
  entry: CatalogEntry
  catalog: CatalogIndex
  timezone: string
  /** The language and the text function of the app. */
  texts: TextOptions
}

/**
 * The catalog entry behind a descriptor made by `simetraApp(...).object`, with
 * the catalog, the time zone and the texts of that app.
 */
export function entryOf(entity: EntityDescriptor): Behind {
  const found = entries.get(entity)
  if (found === undefined) {
    throw new TypeError("not a descriptor made by simetraApp(catalog).object")
  }
  return found
}

export interface SimetraAppOptions {
  /** The text function of the application, before the platform texts and titles. */
  readonly translate?: Translate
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
  { translate }: SimetraAppOptions = {}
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
        texts: { locale, translate },
      })
      return entity
    },
    createRuntime: (options) => createDataRuntime({ ...options, catalog }),
    Provider: (props) =>
      createElement(
        CatalogProvider,
        { catalog },
        createElement(MessagesProvider, { locale, translate }, props.children)
      ),
  }
}
