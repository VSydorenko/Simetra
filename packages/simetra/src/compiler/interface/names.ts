import { GENERATED_HEADER } from "../codegen"
import type { CompiledModel } from "../compile"
import { interfaceDeclarationsOf } from "./declarations"

// Порядок оголошення, без сортування: компоненти — у порядку моделі, решта — як
// у `project.interface`.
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
  return [
    GENERATED_HEADER,
    "",
    "/**",
    " * Names of the client code the metadata declares. Register each of them with",
    " * `defineInterfaceCode<InterfaceCodeNames>()` from `simetra/ui`.",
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
    "}",
    "",
  ].join("\n")
}
