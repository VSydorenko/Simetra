import { KIND_REGISTRY } from "simetra/model"
import { GENERATED_HEADER } from "./codegen"
import type { CompiledModel } from "./compile"
import { compareStrings, diagnostic, type Diagnostic } from "./diagnostics"
import type { ParsedObject, FilesStageResult } from "./stages/files"

const DECLARATION =
  "export const objectModules: Readonly<Record<string, ObjectModule<object>>>"

/**
 * `object-modules.server.ts`: the module of every object that has a
 * `<Name>.module.ts`, which the host passes to `createCommandRuntime`. It
 * imports by `#metadata/*`, so the `imports` key of the application's
 * `package.json` maps that to its metadata directory.
 */
// Окремий файл від `object-forms.ts`: той іде в браузер, а модуль — код
// сервера. За суфіксом `.server` захист імпорту TanStack Start впізнає файл.
export function emitObjectModules(model: CompiledModel): string {
  const fileOf = new Map(
    model.moduleFiles.map((m) => [m.ownerObjectId, m.file])
  )
  // Ті самі об'єкти, що несуть `hasModule` у каталозі рантайму: старт звіряє
  // мапу з ним.
  const listed = new Set(model.catalogCommands.map((c) => c.objectId))
  const entries = model.objects
    .flatMap(({ id, kind, name }) => {
      const file = listed.has(id) ? fileOf.get(id) : undefined
      return file === undefined ? [] : [{ key: `${kind}.${name}`, file }]
    })
    .sort((a, b) => compareStrings(a.key, b.key))
  return [
    GENERATED_HEADER,
    "",
    'import type { ObjectModule } from "simetra/model"',
    ...entries.map(
      ({ file }, index) =>
        `import module${index} from ${JSON.stringify(`#metadata/${file}`)}`
    ),
    "",
    "/**",
    " * The modules of the objects, for `objectModules` of `createCommandRuntime`.",
    " * Each module file has a default export: `export default defineObjectModule…`.",
    " * The `#metadata/*` paths need this in the application's package.json, with",
    " * your metadata directory on the right:",
    ' * `"imports": { "#metadata/*": "./metadata/*" }`',
    " * They end in `.ts`: set `allowImportingTsExtensions` in tsconfig.json.",
    " */",
    `${DECLARATION} = {${entries.length === 0 ? "}" : ""}`,
    ...entries.map(
      ({ key }, index) => `  ${JSON.stringify(key)}: module${index},`
    ),
    ...(entries.length === 0 ? [] : ["}"]),
    "",
  ].join("\n")
}

/**
 * Модуль поруч з об'єктом, якого немає в каталозі рантайму: у мапу його не
 * покласти, бо старт відмовив би невідомому об'єктові, а без діагностики код
 * людини мовчки не виконувався б. Модуль прийнятої таблиці — виняток: команд
 * вона не має, а файл чекає промоції, яка переносить його до нового об'єкта.
 */
export function checkModuleOwners(
  objects: readonly ParsedObject[],
  moduleFiles: FilesStageResult["moduleFiles"],
  listed: ReadonlySet<string>
): Diagnostic[] {
  const owners = new Map(objects.map((o) => [o.file, o]))
  return moduleFiles.flatMap(({ file, ownerFile }) => {
    const owner = owners.get(ownerFile)
    return owner === undefined ||
      listed.has(owner.id ?? "") ||
      KIND_REGISTRY[owner.kind].sqlModule === "debt"
      ? []
      : [
          diagnostic("module.object-without-hooks", file, "", {
            kind: owner.kind,
            object: owner.name,
          }),
        ]
  })
}
