import { readdirSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

/*
 * Страж Р-871-10 (1): `ident(x)` і `count(x)` не приймають параметр функції,
 * тип якого допускає сирий рядок чи число. Одне правило без переліку форм:
 * оголошений тип параметра (без звуження в місці виклику) дозволений, лише
 * якщо checker доводить, що він вужчий за бренд (`isTypeAssignableTo` до
 * `Ident` чи `Count` з експортів `errors.ts`), або це об'єднання рядкових
 * чи числових літералів. Решта червона: структурний білий список форм уже
 * двічі пропускав тип, що допускає сирий рядок (`string & {}`).
 *
 * Аналіз за символами й типами type checker-а, а не за іменами (патерн
 * `store/__tests__/read-gate-guard.test.ts`): виклик впізнається за
 * оголошенням сигнатури (`ident`/`count` у `errors.ts`), тож псевдонім
 * `const f = ident`, деструктуризація й імпорт під іншим іменем не обходять
 * перевірку.
 *
 * Межа гарантії: the guard sees only a direct call `ident(parameter)` /
 * `count(parameter)`; outside it: an element of a rest parameter (`xs[0]`),
 * a template `ident(\`${v}\`)`, `vs.map(ident)`, `ident.call(…)`, a local
 * variable assigned from a value. These belong to the security lens of the
 * final review.
 * Також поза перевіркою (рішення 12 задачі 5, клас — у #899): параметр
 * числового `enum` (його члени — числові літерали, а сирий `number` йому
 * присвоюється) і явний параметр `this` (`ident(this)` — не ідентифікатор).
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

const isLiteral = (t: ts.Type): boolean =>
  (t.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)) !== 0

/**
 * Дозволений тип параметра: об'єднання літералів чи тип, доведено вужчий за
 * бренд. `any` (і нерозв'язаний тип) присвоюваний будь-чому, тож він
 * відсікається до перевірки присвоюваності.
 */
function isAllowed(
  checker: ts.TypeChecker,
  type: ts.Type,
  brand: ts.Type
): boolean {
  if ((type.flags & ts.TypeFlags.Any) !== 0) return false
  if (type.isUnion() ? type.types.every(isLiteral) : isLiteral(type))
    return true
  return checker.isTypeAssignableTo(type, brand)
}

/** Параметр функції (зокрема деструктурований) чи `undefined`. */
function parameterOf(decl: ts.Node): ts.ParameterDeclaration | undefined {
  let n: ts.Node | undefined = decl
  while (n !== undefined && ts.isBindingElement(n)) {
    n = n.parent.parent
  }
  return n !== undefined && ts.isParameter(n) ? n : undefined
}

interface Scan {
  readonly red: string[]
  readonly files: number
  readonly idents: number
  readonly counts: number
}

function exported(
  checker: ts.TypeChecker,
  errors: ts.SourceFile,
  name: string
): ts.Symbol {
  const module = checker.getSymbolAtLocation(errors)
  const symbol =
    module && checker.getExportsOfModule(module).find((e) => e.name === name)
  if (symbol === undefined) throw new Error(`errors.ts exports no ${name}`)
  return symbol
}

/** Функціональні вузли експорту модуля: оголошення через `const` чи `function`. */
function exportedFunctions(
  checker: ts.TypeChecker,
  errors: ts.SourceFile,
  name: string
): ts.Node[] {
  const symbol = exported(checker, errors, name)
  return (symbol.declarations ?? []).flatMap<ts.Node>((d) =>
    ts.isVariableDeclaration(d) && d.initializer !== undefined
      ? [d.initializer]
      : [d]
  )
}

function findings(
  program: ts.Program,
  files: readonly string[],
  errorsFile: string
): Scan {
  const checker = program.getTypeChecker()
  const errors = program.getSourceFile(errorsFile)
  if (errors === undefined) throw new Error(`no ${errorsFile}`)
  const identFns = exportedFunctions(checker, errors, "ident")
  const countFns = exportedFunctions(checker, errors, "count")
  const brands = {
    ident: checker.getDeclaredTypeOfSymbol(exported(checker, errors, "Ident")),
    count: checker.getDeclaredTypeOfSymbol(exported(checker, errors, "Count")),
  }
  const red: string[] = []
  let idents = 0
  let counts = 0
  for (const file of files) {
    const sf = program.getSourceFile(file)
    if (sf === undefined) throw new Error(`no source file ${file}`)
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && n.arguments.length === 1) {
        const decl = checker.getResolvedSignature(n)?.declaration
        const brand =
          decl === undefined
            ? undefined
            : identFns.includes(decl)
              ? "ident"
              : countFns.includes(decl)
                ? "count"
                : undefined
        if (brand === "ident") idents++
        if (brand === "count") counts++
        const arg = unwrap(n.arguments[0]!)
        if (brand !== undefined && ts.isIdentifier(arg)) {
          const symbol = checker.getSymbolAtLocation(arg)
          const param = symbol?.declarations
            ?.map(parameterOf)
            .find((p) => p !== undefined)
          // Тип оголошення параметра, без звуження в місці виклику.
          const declared =
            symbol === undefined ? undefined : checker.getTypeOfSymbol(symbol)
          if (
            param !== undefined &&
            declared !== undefined &&
            !isAllowed(checker, declared, brands[brand])
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(n.getStart())
            red.push(
              `${relative(DATA, file)}:${line + 1} ${brand}(${arg.text}): parameter of type ${checker.typeToString(declared)}`
            )
          }
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return { red, files: files.length, idents, counts }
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
  ).red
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

  it.each([
    ["string & {}", "(v: string & {}) => ident(v)"],
    [
      "string & { length: number }",
      "(v: string & { length: number }) => ident(v)",
    ],
    ['"a" | (string & {})', '(v: "a" | (string & {})) => ident(v)'],
    ["number & {}", "(n: number & {}) => count(n)"],
    ["a template literal", "(v: `${string}.${string}`) => ident(v)"],
    ["unknown", "(v: unknown) => ident(v as string)"],
    ["any", "(v: any) => ident(v)"],
    ["an alias of string", "(v: S) => ident(v)"],
    ["string | number", "(v: string | number) => ident(v as string)"],
  ])("a parameter of type %s is red", (_, fn) => {
    expect(check(`type S = string\nexport const h = ${fn}\n`)).toEqual([
      expect.stringMatching(/(ident|count)\((v|n)\)/),
    ])
  })

  it("ident declared as a function is still recognised", () => {
    const stub = ERRORS_STUB.replace(
      "export const ident = (name: string): Ident => name as Ident",
      "export function ident(name: string): Ident { return name as Ident }"
    )
    expect(
      inline({
        "/v/errors.ts": stub,
        "/v/use.ts": HEAD + `export const h = (name: string) => ident(name)\n`,
      })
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
        `import type { Ident, Count } from "./errors"\nexport const h = (a: Ident) => ident(a)\nexport const c = (n: Count) => count(n)\nexport const k = () => ident("create")\n`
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
    // Контроль: страж справді бачив файли й обидва виклики, а не мовчить.
    expect(found.files).toBeGreaterThan(0)
    expect(found.idents).toBeGreaterThan(0)
    expect(found.counts).toBeGreaterThan(0)
    expect(found.red).toEqual([])
  }, 60_000)
})
