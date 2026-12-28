import type { LucideIcon } from "lucide-react"
import {
  catalogIndex,
  reportName,
  type CatalogEntry,
  type CatalogEntryRegister,
  type CatalogEntryReport,
  type CatalogSubsystem,
  type ClientCatalog,
} from "simetra/model"

/** The names of the generated `InterfaceCodeNames` the frame reads. */
export interface FrameNames {
  icons: string
  subsystems: string
}

export interface FrameOptions<Names extends FrameNames> {
  /**
   * The subsystem whose nested subsystems are the sections, in the order of its
   * `items`; its own objects are not shown. Without it the sections are all
   * subsystems that no other one contains, in the order of the catalog.
   */
  readonly menu?: Names["subsystems"]
  /** The Lucide component of every icon the objects of the catalog name. */
  readonly icons: Readonly<Record<Names["icons"], LucideIcon>>
}

/** An object of a section. */
export interface FrameObject {
  readonly type: "object"
  readonly entry: CatalogEntry
  readonly icon: LucideIcon
}

/** A register of a section. */
export interface FrameRegister {
  readonly type: "register"
  readonly entry: CatalogEntryRegister
}

/** A report of a section. */
export interface FrameReport {
  readonly type: "report"
  readonly report: CatalogEntryReport
}

/** A section, or a subsystem nested in one. */
export interface FrameSubsystem {
  readonly type: "subsystem"
  readonly subsystem: CatalogSubsystem
  readonly items: readonly (
    FrameObject | FrameRegister | FrameReport | FrameSubsystem
  )[]
}

/** The menu of the application, made by {@link defineFrame} for the hooks and the parts. */
export interface Frame {
  readonly application: ClientCatalog["application"]
  readonly sections: readonly FrameSubsystem[]
  /** The objects of the catalog by the logical name, also those outside the menu. */
  readonly objects: ReadonlyMap<string, CatalogEntry>
  /** The registers of the catalog by the logical name, also those outside the menu. */
  readonly registers: ReadonlyMap<string, CatalogEntryRegister>
  /** The reports of the catalog by the logical name, also those outside the menu. */
  readonly reports: ReadonlyMap<string, CatalogEntryReport>
  /** The icons of the objects by the logical name. */
  readonly icons: ReadonlyMap<string, LucideIcon>
}

/**
 * The frame of the application over its client catalog. Call it at module level
 * as `defineFrame<InterfaceCodeNames>(clientCatalog, { menu, icons })`, where
 * `InterfaceCodeNames` comes from the generated `interface-names.d.ts`: a wrong
 * `menu` or a missing icon then does not typecheck. A catalog that does not
 * match throws a `TypeError` when the module is imported.
 */
export function defineFrame<Names extends FrameNames>(
  catalog: ClientCatalog,
  options: FrameOptions<Names>
): Frame {
  const subsystems = catalog.interface?.subsystems ?? []
  const icons = iconsOf(catalog, options.icons)
  const { byId, byRef, registerById, registerByRef } = catalogIndex(
    catalog.objects,
    catalog.registers,
    catalog.interface
  )
  const nested = (subsystem: CatalogSubsystem): FrameSubsystem => ({
    type: "subsystem",
    subsystem,
    // Команда чекає розв'язувача команд, сторінка — свого маршруту
    // (модель інтерфейсу §5.6).
    items: subsystem.items.flatMap((item): FrameSubsystem["items"] => {
      if (item.type === "object") {
        const report = catalog.reports?.find(({ id }) => id === item.object)
        if (report !== undefined) return [{ type: "report", report }]
        const register = registerById.get(item.object)
        if (register !== undefined)
          return [{ type: "register", entry: register }]
        const entry = byId.get(item.object)
        const icon = icons.get(item.object)
        return entry === undefined || icon === undefined
          ? []
          : [{ type: "object", entry, icon }]
      }
      if (item.type !== "subsystem") return []
      const child = subsystems.find((one) => one.id === item.subsystem)
      return child === undefined ? [] : [nested(child)]
    }),
  })
  return {
    application: catalog.application,
    sections: sectionsOf(subsystems, options.menu).map(nested),
    objects: byRef,
    registers: registerByRef,
    reports: new Map(
      catalog.reports?.map((report) => [reportName(report), report])
    ),
    icons: new Map(
      [...byRef].flatMap(([name, { id }]) => {
        const icon = icons.get(id)
        return icon === undefined ? [] : [[name, icon] as const]
      })
    ),
  }
}

const nestedIds = (subsystem: CatalogSubsystem): string[] =>
  subsystem.items.flatMap((item) =>
    item.type === "subsystem" ? [item.subsystem] : []
  )

/** Підсистеми, що стають розділами. */
function sectionsOf(
  subsystems: readonly CatalogSubsystem[],
  menu: string | undefined
): CatalogSubsystem[] {
  if (menu === undefined) {
    const inside = new Set(subsystems.flatMap(nestedIds))
    return subsystems.filter((one) => !inside.has(one.id))
  }
  const root = subsystems.find((one) => one.name === menu)
  if (root === undefined) {
    throw new TypeError(
      `defineFrame: the client catalog has no subsystem "${menu}". ` +
        "The menu names one Subsystem object of the metadata; its nested subsystems are the sections of the frame. " +
        "Name an existing subsystem in menu, or declare this one and regenerate the client catalog; without menu every subsystem that is not nested is a section. " +
        "(shell.frame-menu-unknown)"
    )
  }
  const sections = nestedIds(root).flatMap(
    (id) => subsystems.find((one) => one.id === id) ?? []
  )
  if (sections.length === 0) {
    throw new TypeError(
      `defineFrame: the subsystem "${menu}" has no nested subsystems, so the menu would be empty. ` +
        "The sections of the frame are the nested subsystems of menu, not its own objects. " +
        `Put a subsystem into the items of "${menu}" and regenerate the client catalog, or name the subsystem that contains the sections. ` +
        "(shell.frame-menu-empty)"
    )
  }
  return sections
}

/** Іконка кожного об'єкта каталогу за його id. */
function iconsOf(
  catalog: ClientCatalog,
  icons: Readonly<Record<string, LucideIcon>>
): ReadonlyMap<string, LucideIcon> {
  const objects = catalog.interface?.objects ?? []
  // `hasOwn`: ім'я з метаданих могло б збігтися з успадкованим членом.
  const missing = objects
    .map((one) => one.icon)
    .filter((name) => !Object.hasOwn(icons, name) || !icons[name])
  if (missing.length > 0) {
    throw new TypeError(
      `defineFrame: icons has no component for ${[...new Set(missing)].map((name) => `"${name}"`).join(", ")}. ` +
        "Every icon the objects of the client catalog name (presentation.icon, or the icon of the kind) has one Lucide component. " +
        "Import the component from lucide-react and add it to icons under this name; defineFrame<InterfaceCodeNames> of the generated interface-names.d.ts makes tsc name the missing ones. " +
        "(shell.frame-icon-missing)"
    )
  }
  return new Map(objects.map((one) => [one.id, icons[one.icon]!]))
}
