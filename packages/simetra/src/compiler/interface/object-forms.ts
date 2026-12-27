import { GENERATED_HEADER } from "../codegen"
import { FORM_SUFFIX } from "../companion-files"
import type { CompiledModel } from "../compile"
import { compareStrings } from "../diagnostics"
import type { Presentation } from "../../model"

/**
 * `object-forms.ts`: the lazy imports of the object form code, which the
 * application passes to `simetraApp`. It imports by `#metadata/*`, so the
 * `imports` key of the application's `package.json` maps that to its metadata
 * directory.
 */
export function emitObjectForms(model: CompiledModel): string {
  // Ті самі об'єкти, що й у клієнтському каталозі: `simetraApp` звіряє перелік
  // із ним в обидва боки.
  const listed = new Set(model.catalogCommands.map((c) => c.objectId))
  const entries = model.objects
    .filter((object) => {
      const { presentation } = object.data as { presentation?: Presentation }
      return listed.has(object.id) && presentation?.changeHandler === true
    })
    .map((object) => ({
      key: `${object.kind}.${object.name}`,
      // Не відносний шлях: де лежить `generated/`, компілятор не знає.
      path: `#metadata/${object.file.replace(/\.meta\.json$/, FORM_SUFFIX)}`,
    }))
    .sort((a, b) => compareStrings(a.key, b.key))
  const lines = entries.map(
    ({ key, path }) =>
      `  ${JSON.stringify(key)}: () => import(${JSON.stringify(path)}),`
  )
  return [
    GENERATED_HEADER,
    "",
    'import type { ObjectForms } from "simetra/ui/model"',
    "",
    "/**",
    " * The form code of the objects that declare `presentation.changeHandler`.",
    " * The `#metadata/*` paths need this in the application's package.json, with",
    " * your metadata directory on the right:",
    ' * `"imports": { "#metadata/*": "./metadata/*" }`',
    " */",
    lines.length === 0
      ? "export const objectForms = {} satisfies ObjectForms"
      : [
          "export const objectForms = {",
          ...lines,
          "} satisfies ObjectForms",
        ].join("\n"),
    "",
  ].join("\n")
}
