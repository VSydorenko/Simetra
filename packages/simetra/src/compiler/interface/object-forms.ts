import { GENERATED_HEADER } from "../codegen"
import type { CompiledModel } from "../compile"
import { compareStrings } from "../diagnostics"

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
  const files = new Map(model.formFiles.map((f) => [f.ownerObjectId, f.file]))
  const entries = model.objects
    .flatMap((object) => {
      const file = files.get(object.id)
      if (file === undefined || !listed.has(object.id)) return []
      // Не відносний шлях: де лежить `generated/`, компілятор не знає.
      const path = `#metadata/${file}`
      return [{ key: `${object.kind}.${object.name}`, path }]
    })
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
    " * The form code of the objects: `<Name>.form.ts` beside the metadata file.",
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
