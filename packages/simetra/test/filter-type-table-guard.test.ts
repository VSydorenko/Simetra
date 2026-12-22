import { readdirSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"
import { LOGICAL_TYPES } from "simetra/model"

/*
 * Страж «другої таблиці операторів за типом немає» (спека
 * `docs/superpowers/specs/2026-12-21-filter-operator-table-design.md` §5.5).
 * Production-файл, що посилається на контракт умови T0 (за символом type
 * checker-а, тож псевдонім імпорту не обходить), називає логічні типи —
 * рядковими літералами чи ключами об'єктів — лише з переліку нижче. Власник
 * таблиці — файл, де оголошено `filterOperatorRefusal`.
 *
 * Межа гарантії: платформні поля (`Key`, `Version`, `Parent`, `LineNumber`)
 * поза словником; файл без посилання на контракт і тип, названий не
 * літералом (складений рядок, `LOGICAL_TYPES`), страж не бачить. Він ловить
 * випадкову регресію, а не навмисний обхід.
 */

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..")

const CONTRACT = [
  "Filter",
  "FilterCondition",
  "FilterOperator",
  "FILTER_OPERATORS",
  "OrderBy",
]

const DICTIONARY = new Set<string>([...LOGICAL_TYPES, "Raw"])

const ALLOWED: Record<string, string[]> = {
  // Номер рядка ТЧ не реквізит: значення звіряється з межами `integer`.
  "simetra/src/server/read-filter.ts": ["Integer"],
  // `bigint` у запиті стає цілим текстом форми передачі.
  "simetra/src/model/runtime/mapping.ts": ["BigInt"],
  // Типовий `include` списку — колонки-посилання на один об'єкт.
  "simetra/src/ui/list/list-host.ts": ["Ref"],
  // Спосіб порівняння значень, а не дозволені оператори: групи «наявність»
  // тут немає.
  "simetra/src/model/runtime/filter-evaluator.ts": [
    "BigInt",
    "Boolean",
    "DateTime",
    "Integer",
    "Numeric",
    "SmallInt",
    "String",
    "Text",
  ],
}

/** Production-файли пакета: `src` без тестів. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : sources(path)
    }
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [path]
      : []
  })
}

interface Scan {
  files: number
  /** Файли з посиланням на контракт. */
  referencing: string[]
  /** Файл → названі в ньому типи; файли без типів пропущено. */
  types: Record<string, string[]>
  /** Імпорт `simetra/model` пакета веде до цих файлів оголошень контракту. */
  contractFiles: string[]
}

const posix = (file: string) => relative(PACKAGES, file).split(sep).join("/")

function typeNames(source: ts.SourceFile): string[] {
  const found = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      if (DICTIONARY.has(node.text)) found.add(node.text)
    } else if (
      (ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isAccessor(node)) &&
      ts.isIdentifier(node.name) &&
      DICTIONARY.has(node.name.text)
    ) {
      found.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...found].sort()
}

function scan(name: string): Scan {
  const files = sources(join(PACKAGES, name, "src"))
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  })
  const checker = program.getTypeChecker()
  const resolved = (symbol: ts.Symbol) =>
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol
  const own = files.map((file) => program.getSourceFile(file)!)

  // Контракт беруть з того модуля, який бачить сам пакет: `designer` — через
  // `simetra/model`, тож його посилання й посилання `simetra` — одні символи.
  let model: ts.Symbol | undefined
  for (const source of own) {
    for (const statement of source.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "simetra/model"
      ) {
        continue
      }
      model ??= checker.getSymbolAtLocation(statement.moduleSpecifier)
    }
  }
  if (model === undefined) throw new Error(`${name}: no simetra/model import`)
  const exported = new Map(
    checker.getExportsOfModule(model).map((s) => [s.name, resolved(s)])
  )
  const targets = new Set<ts.Symbol>()
  for (const member of CONTRACT) {
    const symbol = exported.get(member)
    if (symbol === undefined) throw new Error(`simetra/model: no ${member}`)
    targets.add(symbol)
  }
  const declaredIn = (symbol: ts.Symbol) =>
    posix(symbol.declarations![0]!.getSourceFile().fileName)
  const owner = declaredIn(exported.get("filterOperatorRefusal")!)

  const references = (node: ts.Node): boolean => {
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node)
      if (symbol !== undefined && targets.has(resolved(symbol))) return true
    }
    return ts.forEachChild(node, references) === true
  }

  const referencing: string[] = []
  const types: Record<string, string[]> = {}
  for (const source of own) {
    const file = posix(source.fileName)
    if (file === owner || !references(source)) continue
    referencing.push(file)
    const names = typeNames(source)
    if (names.length > 0) types[file] = names
  }
  return {
    files: own.length,
    referencing,
    types,
    contractFiles: [...targets].map(declaredIn),
  }
}

describe("no second operator × type table", () => {
  const scans = new Map<string, Scan>()

  beforeAll(() => {
    for (const name of ["simetra", "designer"]) scans.set(name, scan(name))
  }, 60_000)

  it.each(["simetra", "designer"])(
    "%s: the scan sees sources and the T0 contract",
    (name) => {
      const { files, contractFiles } = scans.get(name)!
      expect(files).toBeGreaterThan(0)
      expect([...new Set(contractFiles)]).toEqual([
        "simetra/src/model/runtime/read.ts",
      ])
    }
  )

  it("files that reference the contract are found", () => {
    expect(scans.get("simetra")!.referencing.length).toBeGreaterThan(0)
  })

  it("name logical types only where the list allows", () => {
    expect({
      ...scans.get("simetra")!.types,
      ...scans.get("designer")!.types,
    }).toEqual(ALLOWED)
  })
})
