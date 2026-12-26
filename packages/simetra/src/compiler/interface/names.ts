import { GENERATED_HEADER } from "../codegen"
import type { CompiledModel } from "../compile"
import { compareStrings } from "../diagnostics"
import { interfaceDeclarationsOf, objectIcon } from "./declarations"

// Порядок оголошення: компоненти й підсистеми — у порядку моделі, решта — як у
// `project.interface`. Іконки оголошення не мають, тож їх впорядковано за іменем.
function union(names: readonly string[]): string {
  if (names.length === 0) return "never"
  return names.map((name) => JSON.stringify(name)).join(" | ")
}

/**
 * `interface-names.d.ts`: the names of the client code the metadata declares.
 * The file has no imports; `defineInterfaceCode` of `simetra/ui` takes the
 * emitted interface as its type argument.
 */
export function emitInterfaceNames(model: CompiledModel): string {
  const declared = model.project.interface
  const components = interfaceDeclarationsOf(model.objects, "component").map(
    (object) => object.name
  )
  const subsystems = interfaceDeclarationsOf(model.objects, "subsystem").map(
    (object) => object.name
  )
  // Ті самі об'єкти, що й у клієнтському каталозі: інших рамка не малює.
  const listed = new Set(model.catalogCommands.map((c) => c.objectId))
  const icons = [
    ...new Set(
      model.objects.filter((o) => listed.has(o.id)).map((o) => objectIcon(o))
    ),
  ].sort(compareStrings)
  return [
    GENERATED_HEADER,
    "",
    "/**",
    " * Names the metadata declares for client code. Register each component,",
    " * handler, list view and page with `defineInterfaceCode<InterfaceCodeNames>()`",
    " * from `simetra/ui`.",
    " */",
    "export interface InterfaceCodeNames {",
    "  /** Interface components (InterfaceComponent objects). */",
    `  components: ${union(components)}`,
    "  /** Client handlers (project.interface.handlers). */",
    `  handlers: ${union(declared?.handlers ?? [])}`,
    "  /** List views of the application (project.interface.listViews). */",
    `  listViews: ${union(declared?.listViews ?? [])}`,
    "  /** Pages (project.interface.pages). */",
    `  pages: ${union(declared?.pages ?? [])}`,
    "  /** Icons of the catalog objects: the declared one or the icon of the kind. */",
    `  icons: ${union(icons)}`,
    "  /** Subsystems (Subsystem objects). */",
    `  subsystems: ${union(subsystems)}`,
    "}",
    "",
  ].join("\n")
}
