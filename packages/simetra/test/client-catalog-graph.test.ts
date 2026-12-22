import { join, relative } from "node:path"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"

/*
 * Розділ `interface` каталогу й `simetra/data` (спека інтерфейсу §5.2): ядро
 * даних несе лише схему розділу — розбирає каталог, але розділу не читає, а
 * збірка застосунку без нашого інтерфейсу не тягне ні його побудови, ні
 * схем метамоделі через нього.
 *
 * Межа гарантії: символи шукає type checker (псевдонім і реекспорт не
 * обходять), але поле, прочитане з нетипізованого значення (`unknown`, `any`,
 * ключ у змінній), страж не бачить. Він ловить випадкову правку, а не
 * навмисний обхід.
 */

const ROOT = join(import.meta.dirname, "..")
const SRC = join(ROOT, "src")
const SECTION = join(SRC, "model/runtime/interface-catalog.ts")
const CATALOG = join(SRC, "model/runtime/client-catalog.ts")
/** Віртуальний файл-опора: читання розділу, яке страж мусить побачити. */
const PROBE = join(SRC, "data/__probe.ts")
const PROBE_TEXT = `
import type { CatalogForm as Renamed, ClientCatalog } from "simetra/model"
export const read = (catalog: ClientCatalog): Renamed | undefined =>
  catalog.interface?.objects[0]?.form
export const bracket = (catalog: ClientCatalog) => catalog["interface"]
`

/** Те, що схемі розділу дозволено брати: листи, переліки й дерево умов. */
const SECTION_IMPORTS = [
  "COMMAND_PLACEMENTS",
  "FILTER_OPERATORS",
  "FORM_ARRANGEMENTS",
  "LOGICAL_TYPES",
  "OPEN_MODES",
  "STANDARD_ACTIONS",
  // Лише `.keyof()`: перелік операцій, що є командами
  "catalogOperationFactsSchema",
  "codeNameSchema",
  "conditionTreeSchema",
  "elementIdSchema",
  "elementNameSchema",
  "iconNameSchema",
  "jsonScalarOrListSchema",
  "jsonScalarRecordSchema",
  "jsonScalarSchema",
  "localizedStringSchema",
  "objectNameSchema",
  "shortcutSchema",
  "z",
]

let program: ts.Program
let checker: ts.TypeChecker
beforeAll(() => {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  }
  const host = ts.createCompilerHost(options, true)
  const original = host.getSourceFile.bind(host)
  host.getSourceFile = (file, ...rest) =>
    file === PROBE
      ? ts.createSourceFile(file, PROBE_TEXT, ts.ScriptTarget.ES2022, true)
      : original(file, ...rest)
  const entries = ["index.ts", "react/index.ts", "centrifugo/index.ts"]
  program = ts.createProgram(
    [...entries.map((entry) => join(SRC, "data", entry)), PROBE],
    options,
    host
  )
  checker = program.getTypeChecker()
}, 60_000)

const sources = () =>
  program
    .getSourceFiles()
    .map((file) => file.fileName)
    .filter((file) => file.startsWith(`${SRC}/`) && file !== PROBE)

/**
 * Ідентифікатори й ключі доступу за дужками, чий символ оголошено в розділі чи
 * його полем; ключ за дужками — у лапках.
 */
function sectionUses(file: string): string[] {
  const source = program.getSourceFile(file)!
  const uses: string[] = []
  const visit = (node: ts.Node): void => {
    // `catalog["interface"]` — той самий доступ до поля, але ім'я в ньому
    // літерал: checker дає символ властивості й за ним.
    const key =
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression
        : undefined
    const name = key ?? (ts.isIdentifier(node) ? node : undefined)
    if (name !== undefined) {
      const symbol = checker.getSymbolAtLocation(name)
      const target =
        symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0
          ? checker.getAliasedSymbol(symbol)
          : symbol
      const own = (target?.declarations ?? []).some((declaration) => {
        const { fileName } = declaration.getSourceFile()
        return (
          fileName === SECTION ||
          (fileName === CATALOG && target?.name === "interface")
        )
      })
      if (own) uses.push(key === undefined ? name.text : `"${name.text}"`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return uses
}

describe("simetra/data and the interface section", () => {
  it("reaches the schema of the section and only T0 outside itself", () => {
    const files = sources()
    expect(files).toContain(SECTION)
    expect(
      files
        .map((file) => relative(SRC, file))
        .filter((file) => !/^(?:data|model)\//.test(file))
    ).toEqual([])
  })

  it("does not read the section", () => {
    const data = sources().filter((file) => file.startsWith(join(SRC, "data")))
    expect(data.length).toBeGreaterThan(10)
    expect(
      data.flatMap((file) =>
        sectionUses(file).map((use) => `${relative(SRC, file)}: ${use}`)
      )
    ).toEqual([])
    // Опора: тип під іншим іменем і поле каталогу — крапкою й за дужками.
    expect(sectionUses(PROBE)).toEqual(
      expect.arrayContaining(["Renamed", "interface", "form", '"interface"'])
    )
  })

  it("the schema of the section takes only leaves of the metamodel", () => {
    const names = program.getSourceFile(SECTION)!.statements.flatMap((node) => {
      if (!ts.isImportDeclaration(node)) return []
      const bindings = node.importClause?.namedBindings
      // Імпорт простором імен сховав би перелік: його тут не буває.
      return bindings !== undefined && ts.isNamedImports(bindings)
        ? bindings.elements.map((e) => (e.propertyName ?? e.name).text)
        : [node.getText()]
    })
    expect(names.sort()).toEqual(SECTION_IMPORTS)
  })
})
