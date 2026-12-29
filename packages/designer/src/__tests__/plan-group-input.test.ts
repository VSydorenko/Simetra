import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { expect, it } from "vitest"

/*
 * Опис групи таблиць — внутрішній вхід `buildPlan` (спека промоції §17): доки
 * файлу опису й відмов за його текстом немає, жоден CLI, MCP чи `promote` його
 * не передає. Ціль — символ `buildPlan`, тож псевдонім імпорту її не ховає;
 * дозволено лише виклик з п'ятьма аргументами. Межа: приведення типу (`as any`)
 * страж не бачить.
 */
const REPO = fileURLToPath(new URL("../../../..", import.meta.url))
const PLAN = join(REPO, "packages/simetra/src/schema/apply/plan.ts")

/** Файли, крім тестових: `src/testing` споживач теж кличе. */
const production = (): string[] =>
  execFileSync("git", ["ls-files", "packages/*.ts", "packages/*.tsx"], {
    cwd: REPO,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter((file) => !/\/__tests__\/|^packages\/[^/]+\/test\//.test(file))
    .map((file) => join(REPO, file))
    // Без цих слів файл до функції не дістанеться: її дає лише `simetra/schema`
    .filter((file) =>
      /simetra\/schema|buildPlan/.test(readFileSync(file, "utf8"))
    )

function scan(roots: readonly string[], virtual = new Map<string, string>()) {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: ["node"],
  }
  const host = ts.createCompilerHost(options)
  const { getSourceFile, fileExists } = host
  host.getSourceFile = (name, version, ...rest) =>
    virtual.has(name)
      ? ts.createSourceFile(name, virtual.get(name)!, version, true)
      : getSourceFile.call(host, name, version, ...rest)
  host.fileExists = (name) => virtual.has(name) || fileExists.call(host, name)
  const program = ts.createProgram(
    [PLAN, ...roots, ...virtual.keys()],
    options,
    host
  )
  const checker = program.getTypeChecker()
  const module = checker.getSymbolAtLocation(program.getSourceFile(PLAN)!)!
  const target = checker
    .getExportsOfModule(module)
    .find((s) => s.name === "buildPlan")!
  const calls: string[] = []
  const red: string[] = []
  const judge = (file: string, node: ts.Identifier) => {
    const symbol = checker.getSymbolAtLocation(node)
    const own =
      symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0
        ? checker.getAliasedSymbol(symbol)
        : symbol
    if (own !== target) return
    const { parent } = node
    if (
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isFunctionDeclaration(parent)
    )
      return
    const callee = ts.isPropertyAccessExpression(parent) ? parent : node
    const call = callee.parent
    const plain =
      ts.isCallExpression(call) &&
      call.expression === callee &&
      call.arguments.length === 5 &&
      !call.arguments.some(ts.isSpreadElement)
    ;(plain ? calls : red).push(file.slice(REPO.length))
  }
  for (const file of [...roots, ...virtual.keys()]) {
    const walk = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) judge(file, node)
      ts.forEachChild(node, walk)
    }
    walk(program.getSourceFile(file)!)
  }
  return { calls, red }
}

it("no production caller of buildPlan passes a group description", () => {
  const fake = (name: string) => join(REPO, `packages/designer/src/${name}.ts`)
  const { calls, red } = scan(
    production(),
    new Map([
      [
        fake("renamed"),
        `import { buildPlan as make } from "simetra/schema"
declare const a: Parameters<typeof make>
void make(a[0], a[1], a[2], a[3], a[4], { tables: [] })`,
      ],
      [
        fake("passed"),
        `import * as schema from "simetra/schema"
export const plan = schema.buildPlan`,
      ],
    ])
  )
  expect(calls.sort()).toEqual([
    "packages/designer/src/testing/run-database.ts",
    "packages/designer/src/tools/apply-tools.ts",
  ])
  // `typeof make` і виклик із групою, далі функція як значення
  expect([...new Set(red)].sort()).toEqual([
    "packages/designer/src/passed.ts",
    "packages/designer/src/renamed.ts",
  ])
}, 120_000)
