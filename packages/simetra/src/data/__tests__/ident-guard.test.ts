import { readdirSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

/*
 * Страж Р-871-10 (1): `ident(x)` і `count(x)` не приймають параметр функції
 * типу `string` чи `number`. Брендований параметр помічника (`Ident`, `What`)
 * чи параметр закритого об'єднання літералів дозволені.
 *
 * Аналіз за символами й типами type checker-а, а не за іменами (патерн
 * `store/__tests__/read-gate-guard.test.ts`): виклик впізнається за
 * оголошенням сигнатури (`ident`/`count` у `errors.ts`), тож псевдонім
 * `const f = ident`, деструктуризація й імпорт під іншим іменем не обходять
 * перевірку.
 *
 * Межа гарантії: локальна змінна, якій значення присвоєно не з параметра
 * (`const s = String(v); ident(s)`), поза правилом; її тримає лінза безпеки
 * фінального рев'ю. Так само виклик функції чи каст у самому аргументі.
 */

const DATA = join(import.meta.dirname, "..")
const ERRORS = join(DATA, "errors.ts")

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
}

const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) ||
  ts.isNonNullExpression(e) ||
  ts.isAsExpression(e) ||
  ts.isSatisfiesExpression(e)
    ? unwrap(e.expression)
    : e

/** Сирий `string`/`number` (чи об'єднання з ним), не літерал і не бренд. */
function isRaw(checker: ts.TypeChecker, type: ts.Type): boolean {
  if (type.isUnion()) return type.types.some((t) => isRaw(checker, t))
  return (type.flags & (ts.TypeFlags.String | ts.TypeFlags.Number)) !== 0
}

/** Параметр функції (зокрема деструктурований) чи `undefined`. */
function parameterOf(decl: ts.Node): ts.ParameterDeclaration | undefined {
  let n: ts.Node | undefined = decl
  while (n !== undefined && ts.isBindingElement(n)) {
    n = n.parent.parent
  }
  return n !== undefined && ts.isParameter(n) ? n : undefined
}

function findings(
  program: ts.Program,
  files: readonly string[],
  errorsFile: string
): string[] {
  const checker = program.getTypeChecker()
  const out: string[] = []
  for (const file of files) {
    const sf = program.getSourceFile(file)
    if (sf === undefined) throw new Error(`no source file ${file}`)
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.arguments.length === 1) {
        const decl = checker.getResolvedSignature(n)?.declaration
        const owner = decl?.parent
        const brand =
          owner !== undefined &&
          ts.isVariableDeclaration(owner) &&
          ts.isIdentifier(owner.name) &&
          decl?.getSourceFile().fileName === errorsFile &&
          (owner.name.text === "ident" || owner.name.text === "count")
            ? owner.name.text
            : undefined
        const arg = unwrap(n.arguments[0]!)
        if (brand !== undefined && ts.isIdentifier(arg)) {
          const symbol = checker.getSymbolAtLocation(arg)
          const param = symbol?.declarations
            ?.map(parameterOf)
            .find((p) => p !== undefined)
          if (
            param !== undefined &&
            isRaw(checker, checker.getTypeAtLocation(arg))
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(n.getStart())
            out.push(
              `${relative(DATA, file)}:${line + 1} ${brand}(${arg.text}): parameter of type ${checker.typeToString(checker.getTypeAtLocation(arg))}`
            )
          }
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** Програма з віртуальних файлів: `/v/errors.ts` — двійник `errors.ts`. */
function inline(sources: Record<string, string>) {
  const host = ts.createCompilerHost(OPTIONS, true)
  const parsed = new Map(
    Object.entries(sources).map(([name, text]) => [
      name,
      ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true),
    ])
  )
  const original = host.getSourceFile.bind(host)
  host.getSourceFile = (file, ...rest) =>
    parsed.get(file) ?? original(file, ...rest)
  host.fileExists = (file) => parsed.has(file)
  host.readFile = (file) => sources[file]
  host.directoryExists = (dir) => dir === "/" || dir === "/v"
  host.realpath = (path) => path
  const files = [...parsed.keys()]
  const program = ts.createProgram(files, { ...OPTIONS, noLib: true }, host)
  return findings(
    program,
    files.filter((f) => f !== "/v/errors.ts"),
    "/v/errors.ts"
  )
}

const ERRORS_STUB = `
declare const brand: unique symbol
export type Ident = string & { readonly [brand]: true }
export type Count = number & { readonly [brand]: true }
export const ident = (name: string): Ident => name as Ident
export const count = (n: number): Count => n as Count
`
const HEAD = `import { ident, count } from "./errors"\n`
const check = (body: string) =>
  inline({ "/v/errors.ts": ERRORS_STUB, "/v/use.ts": HEAD + body })

describe("ident and count take no raw parameter", () => {
  // Без lib: `string`/`number` у фікстурах — лише ключові слова.
  it("a helper with ident(param: string) is red", () => {
    expect(check(`export const h = (name: string) => ident(name)\n`)).toEqual([
      expect.stringContaining("ident(name)"),
    ])
  })

  it("the same through an alias is red", () => {
    expect(
      check(`const f = ident\nexport const h = (name: string) => f(name)\n`)
    ).toEqual([expect.stringContaining("ident(name)")])
  })

  it("the same through destructuring and a renamed import is red", () => {
    expect(
      check(
        `const { f } = { f: ident }\nexport const h = (name: string) => f(name)\n`
      )
    ).toHaveLength(1)
    expect(
      inline({
        "/v/errors.ts": ERRORS_STUB,
        "/v/use.ts": `import { ident as countOf } from "./errors"\nexport const h = (name: string) => countOf(name)\n`,
      })
    ).toHaveLength(1)
  })

  it("count(param: number) and a destructured parameter are red", () => {
    expect(check(`export const h = (n: number) => count(n)\n`)).toHaveLength(1)
    expect(
      check(`export const h = ({ name }: { name: string }) => ident(name)\n`)
    ).toHaveLength(1)
  })

  it("a parameter inside a nested function is red too", () => {
    expect(
      check(
        `export const h = () => (name: string | undefined) => ident(name as string)\n`
      )
    ).toHaveLength(1)
  })

  it("a closed literal union parameter is allowed", () => {
    expect(
      check(
        `export const h = (a: "x" | "y") => ident(a)\nexport const k = (n: 1 | 2) => count(n)\n`
      )
    ).toEqual([])
  })

  it("a branded parameter and a literal argument are allowed", () => {
    expect(
      check(
        `import type { Ident } from "./errors"\nexport const h = (a: Ident) => ident(a)\nexport const k = () => ident("create")\n`
      )
    ).toEqual([])
  })

  it("a function that is not ident or count is not judged", () => {
    expect(
      check(
        `const other = (s: string) => s\nexport const h = (n: string) => other(n)\n`
      )
    ).toEqual([])
  })

  it("production src/data has no ident or count of a raw parameter", () => {
    const files = readdirSync(DATA, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
      .map((e) => join(e.parentPath, e.name))
      .filter((f) => !f.includes("/__tests__/"))
    const program = ts.createProgram(files, {
      ...OPTIONS,
      lib: ["lib.es2022.d.ts"],
    })
    const found = findings(program, files, ERRORS)
    expect(found).toEqual([])
  })
})
