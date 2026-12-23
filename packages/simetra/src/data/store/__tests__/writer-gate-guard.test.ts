import { join, relative } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { DATA, dataProgram, inlineProgram } from "./guard-program"

/*
 * Відповідь приймача пишеться лише через `Writer.apply` — після шлюзу епохи
 * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Епоха версій»). Внутрішні `patchRows` / `removeKeys` модуля
 * `writer.ts` поза ним не викликає ніхто: виклик в обхід `apply` записав би
 * `removed` чи рядок з відповіді покинутої епохи. Перевірка — за символом
 * (type checker), а не за іменем: псевдонім імпорту не обходить її.
 * Відома межа: непрямі витоки (`export const o = { p: patchRows }`, функція,
 * що її повертає) гард не ловить.
 */

const WRITER = "store/writer.ts"
const INTERNAL = new Set(["patchRows", "removeKeys"])

/** The only files that call `Writer.writeBack`. */
const WRITER_WRITE_BACK = ["store/overlay.ts"]
/*
 * Єдиний виняток з «тести теж»: оракул вердикту судить саме сховище. Клітинок
 * write-back без власника й позначки на парі відповіді журнал не досягає, а
 * відповіді приймача оракул не пише. Решта тестів кличе його `writeBackTo`.
 */
const STORE_WRITE_BACK = [WRITER, "store/__tests__/verdict-oracle.ts"]

/** Uses of the internal writer functions outside `writerFile`: `file:line name`. */
function outsideUses(
  program: ts.Program,
  files: readonly string[],
  writerFile: string,
  label: (file: string) => string
): string[] {
  const checker = program.getTypeChecker()
  const out: string[] = []
  for (const file of files) {
    if (file === writerFile) continue
    const sf = program.getSourceFile(file)!
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = ts.isPropertyAccessExpression(n.expression)
          ? n.expression.name
          : n.expression
        let symbol = checker.getSymbolAtLocation(callee)
        if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias)
          symbol = checker.getAliasedSymbol(symbol)
        const decl = symbol?.valueDeclaration
        if (
          decl !== undefined &&
          decl.getSourceFile().fileName === writerFile &&
          INTERNAL.has(symbol!.name)
        ) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1
          out.push(`${label(file)}:${line} ${symbol!.name}`)
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/**
 * Calls of the method `owner.member` (an interface declared in `declFile`)
 * outside the files `allowed`: `file:line`.
 */
function memberCalls(
  program: ts.Program,
  files: readonly string[],
  [owner, member]: readonly [string, string],
  declFile: string,
  allowed: readonly string[],
  label: (file: string) => string
): string[] {
  const checker = program.getTypeChecker()
  const out: string[] = []
  for (const file of files) {
    if (allowed.includes(file)) continue
    const sf = program.getSourceFile(file)!
    const visit = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === member
      ) {
        const symbol = checker.getSymbolAtLocation(n.expression.name)
        const declared = (symbol?.declarations ?? []).some(
          (d) =>
            d.getSourceFile().fileName === declFile &&
            ts.isInterfaceDeclaration(d.parent) &&
            d.parent.name.text === owner
        )
        if (declared) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1
          out.push(`${label(file)}:${line}`)
        }
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return out
}

/** Members of the public `Writer` type (types.ts) by name. */
function writerMembers(program: ts.Program, typesFile: string): string[] {
  const sf = program.getSourceFile(typesFile)!
  const decl = sf.statements.find(
    (s): s is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(s) && s.name.text === "Writer"
  )
  return (decl?.members ?? []).flatMap((m) =>
    m.name !== undefined && ts.isIdentifier(m.name) ? [m.name.text] : []
  )
}

/**
 * Re-exports of the internal functions of `writerFile` in any form — `export
 * { f as g }`, `export default f`, `export const g = f` — resolved by symbol,
 * not by the exported name: the alias hides the name, not the function.
 */
function reexportedInternals(
  program: ts.Program,
  writerFile: string
): string[] {
  const checker = program.getTypeChecker()
  const sf = program.getSourceFile(writerFile)!
  const isInternalSymbol = (symbol: ts.Symbol | undefined): boolean => {
    const decl = symbol?.valueDeclaration
    return (
      decl !== undefined &&
      ts.isFunctionDeclaration(decl) &&
      decl.getSourceFile().fileName === writerFile &&
      INTERNAL.has(symbol!.name)
    )
  }
  const isInternal = (e: ts.Expression): boolean =>
    ts.isIdentifier(e) && isInternalSymbol(checker.getSymbolAtLocation(e))
  const out: string[] = []
  for (const s of sf.statements) {
    if (
      ts.isExportDeclaration(s) &&
      s.moduleSpecifier === undefined &&
      s.exportClause !== undefined &&
      ts.isNamedExports(s.exportClause)
    ) {
      for (const e of s.exportClause.elements)
        if (isInternalSymbol(checker.getExportSpecifierLocalTargetSymbol(e)))
          out.push(e.name.text)
    } else if (ts.isExportAssignment(s)) {
      if (isInternal(s.expression)) out.push("default")
    } else if (
      ts.isVariableStatement(s) &&
      (ts.getCombinedModifierFlags(s.declarationList.declarations[0]!) &
        ts.ModifierFlags.Export) !==
        0
    ) {
      for (const d of s.declarationList.declarations)
        if (d.initializer !== undefined && isInternal(d.initializer))
          out.push(d.name.getText(sf))
    }
  }
  return out
}

function inline(sources: Record<string, string>) {
  return outsideUses(
    inlineProgram(sources),
    Object.keys(sources),
    "/v/writer.ts",
    (f) => f
  )
}

describe("writer gate guard self-test", () => {
  const writer = `export function patchRows() {}\nexport function removeKeys() {}\nexport function apply() { patchRows(); removeKeys() }\n`

  it("flags a call from another file, also through an alias", () => {
    expect(
      inline({
        "/v/writer.ts": writer,
        "/v/core.ts": `import { patchRows as p, removeKeys } from "./writer.ts"\np()\nremoveKeys()\n`,
      })
    ).toEqual(["/v/core.ts:2 patchRows", "/v/core.ts:3 removeKeys"])
  })

  it("passes calls inside writer.ts and calls of apply", () => {
    expect(
      inline({
        "/v/writer.ts": writer,
        "/v/core.ts": `import { apply } from "./writer.ts"\napply()\n`,
      })
    ).toEqual([])
  })
})

describe("re-export guard self-test", () => {
  const writer = `function patchRows() {}\nfunction removeKeys() {}\nexport function apply() { patchRows(); removeKeys() }\n`
  const leaks = (tail: string) =>
    reexportedInternals(
      inlineProgram({ "/v/writer.ts": writer + tail }),
      "/v/writer.ts"
    )

  it.each([
    ["export { patchRows }", ["patchRows"]],
    ["export { removeKeys as alias }", ["alias"]],
    ["export default patchRows", ["default"]],
    ["export const alias = removeKeys", ["alias"]],
  ])("flags %s", (tail, expected) => {
    expect(leaks(tail)).toEqual(expected)
  })

  it("passes the public apply and local non-exported aliases", () => {
    expect(leaks("export { apply as run }\nconst a = patchRows\n")).toEqual([])
  })
})

describe("write-back guard self-test", () => {
  const types = `export interface Writer { writeBack(): void }\nexport interface Other { writeBack(): void }\n`
  const calls = (sources: Record<string, string>) =>
    memberCalls(
      inlineProgram({ "/v/types.ts": types, ...sources }),
      Object.keys(sources),
      ["Writer", "writeBack"],
      "/v/types.ts",
      ["/v/overlay.ts"],
      (f) => f
    )

  it("flags a Writer.writeBack call outside the journal, not one of another type", () => {
    expect(
      calls({
        "/v/overlay.ts": `import type { Writer } from "./types.ts"\nexport const a = (w: Writer) => w.writeBack()\n`,
        "/v/core.ts": `import type { Other, Writer } from "./types.ts"\nexport const b = (w: Writer, o: Other) => {\n  o.writeBack()\n  w.writeBack()\n}\n`,
      })
    ).toEqual(["/v/core.ts:4"])
  })

  it("lets only the verdict oracle, among tests, write back to the store", () => {
    const store = "/v/store/object-store.ts"
    const from = (path: string) =>
      `import type { ObjectStore, Writer } from "${path}"\nexport const a = (o: ObjectStore) => o.writeBack()\nexport const b = (w: Writer) => w.writeBack()\n`
    const sources = {
      [store]: `export interface ObjectStore { writeBack(): void }\nexport interface Writer { writeBack(): void }\n`,
      "/v/store/core.ts": from("./object-store.ts"),
      "/v/store/__tests__/other.test.ts": from("../object-store.ts"),
      "/v/store/__tests__/verdict-oracle.ts": from("../object-store.ts"),
    }
    const found = (owner: string, allowed: readonly string[]) =>
      memberCalls(
        inlineProgram(sources),
        Object.keys(sources),
        [owner, "writeBack"],
        store,
        allowed.map((f) => `/v/${f}`),
        (f) => f
      )
    expect(found("ObjectStore", STORE_WRITE_BACK)).toEqual([
      "/v/store/core.ts:2",
      "/v/store/__tests__/other.test.ts:2",
    ])
    expect(found("Writer", WRITER_WRITE_BACK)).toEqual([
      "/v/store/core.ts:3",
      "/v/store/__tests__/other.test.ts:3",
      "/v/store/__tests__/verdict-oracle.ts:3",
    ])
  })
})

describe("receiver writes go through Writer.apply", () => {
  it("no file of src/data uses the internal patch/remove of writer.ts", () => {
    // Тести теж: запис у сховище повз шлюз і в них — обхід.
    const { program, files } = dataProgram({ tests: true })
    const writerFile = join(DATA, WRITER)
    expect(files).toContain(writerFile)
    // Внутрішні функції існують у writer.ts: інакше гард нічого не доводить.
    const own = program
      .getSourceFile(writerFile)!
      .statements.filter(
        (s): s is ts.FunctionDeclaration =>
          ts.isFunctionDeclaration(s) &&
          s.name !== undefined &&
          INTERNAL.has(s.name.text)
      )
    expect(own).toHaveLength(INTERNAL.size)
    // Без експорту внутрішніх: інакше посилання-значення (`const f =
    // removeKeys`) в іншому файлі обійшло б перевірку викликів нижче.
    for (const s of own)
      expect(ts.getCombinedModifierFlags(s) & ts.ModifierFlags.Export).toBe(0)
    expect(reexportedInternals(program, writerFile)).toEqual([])
    expect(
      outsideUses(program, files, writerFile, (f) => relative(DATA, f))
    ).toEqual([])
    // Результат власного запису пише лише журнал, а
    // сховище його бачить лише через `Writer.writeBack`.
    expect(
      memberCalls(
        program,
        files,
        ["Writer", "writeBack"],
        join(DATA, "store/types.ts"),
        WRITER_WRITE_BACK.map((f) => join(DATA, f)),
        (f) => relative(DATA, f)
      )
    ).toEqual([])
    expect(
      memberCalls(
        program,
        files,
        ["ObjectStore", "writeBack"],
        join(DATA, "store/object-store.ts"),
        STORE_WRITE_BACK.map((f) => join(DATA, f)),
        (f) => relative(DATA, f)
      )
    ).toEqual([])
    const members = writerMembers(program, join(DATA, "store/types.ts"))
    expect(members).toContain("apply")
    expect(members).toContain("writeBack")
    expect(members).not.toContain("patch")
    expect(members).not.toContain("remove")
  }, 60_000)
})
