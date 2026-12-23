import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"

/*
 * Страж «кожна властивість бере сид і число прогонів з `property-run.ts`»
 * (`.agents/skills/writing-tests/references/stacks-and-ci.md`). Без нього нова
 * властивість на випадковому сиді знову червонила б чужий PR.
 *
 * Ціль — виклик, чий підпис оголошено в `fast-check` (`assert`, `check`,
 * `sample`, `statistics`), тож псевдонім імпорту, простір імен і деструктуризація
 * його не ховають. Дозволено лише параметри, чиї `seed` і `numRuns` оголошує
 * `PropertyRun`, і повтор із власними `seed` та `path`.
 *
 * Межа гарантії: файли, де є текст `fast-check`. Страж ловить випадкову
 * регресію, а не навмисний обхід: приведення типу (`as any`, `as PropertyRun`),
 * `require` без типів чи власна обгортка в чужому модулі йому не видні.
 */

const REPO = fileURLToPath(new URL("../../..", import.meta.url))
const HELPER = join(REPO, "packages/simetra/test/property-run.ts")
/** Місце параметрів у виклику кожної функції, що запускає властивість. */
const RUNNERS: Readonly<Record<string, number>> = {
  assert: 1,
  check: 1,
  sample: 1,
  statistics: 2,
}
const RULE =
  "property-run.unseeded: a fast-check run does not take its seed from the switch. " +
  "Rule: the blocking CI gives one answer for one commit, so every property runs on a pinned seed and only CORE_MODEL_SEED moves it. " +
  "Fix: call fc.assert(property, { ...propertyRun(name, { seed, runs }) }) with propertyRun of packages/simetra/test/property-run.ts; " +
  "a replay of a counterexample gives its own `seed` and `path`."

interface Scan {
  /** Викликів `fast-check` у файлі. */
  readonly targets: number
  readonly red: readonly string[]
}

const slash = (path: string) => path.replaceAll("\\", "/")

function scan(files: ReadonlyMap<string, string | undefined>) {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: ["node"],
  }
  const host = ts.createCompilerHost(options)
  const { getSourceFile, fileExists } = host
  host.getSourceFile = (name, version, ...rest) => {
    const text = files.get(name)
    return text === undefined
      ? getSourceFile.call(host, name, version, ...rest)
      : ts.createSourceFile(name, text, version, true)
  }
  host.fileExists = (name) =>
    files.get(name) !== undefined || fileExists.call(host, name)
  const program = ts.createProgram([...files.keys()], options, host)
  const checker = program.getTypeChecker()

  /** Функція `fast-check`, яку означає вираз. */
  const runnerOf = (node: ts.Node): string | undefined => {
    for (const { declaration } of checker
      .getTypeAtLocation(node)
      .getCallSignatures()) {
      if (declaration === undefined || !ts.isFunctionDeclaration(declaration))
        continue
      const name = declaration.name?.text
      if (
        name !== undefined &&
        Object.hasOwn(RUNNERS, name) &&
        declaration.getSourceFile().fileName.includes("/node_modules/") &&
        declaration.getSourceFile().fileName.includes("fast-check")
      )
        return name
    }
    return undefined
  }

  const ofFastCheck = (symbol: ts.Symbol | undefined) =>
    symbol !== undefined &&
    (symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol
    ).declarations?.some((d) =>
      d.getSourceFile().fileName.includes("/node_modules/fast-check/")
    ) === true

  const own = (type: ts.Type, name: string) => {
    const symbol = type.getProperty(name)
    return symbol === undefined || symbol.flags & ts.SymbolFlags.Optional
      ? undefined
      : symbol
  }
  const ofHelper = (type: ts.Type, name: string) => {
    const declarations = own(type, name)?.declarations ?? []
    return (
      declarations.length > 0 &&
      declarations.every(
        (d) =>
          slash(d.getSourceFile().fileName) === slash(HELPER) &&
          ts.isInterfaceDeclaration(d.parent) &&
          d.parent.name.text === "PropertyRun"
      )
    )
  }
  const has = (type: ts.Type, name: string, flag: ts.TypeFlags) => {
    const symbol = own(type, name)
    if (symbol === undefined) return false
    const of = checker.getTypeOfSymbol(symbol)
    return (of.isUnion() ? of.types : [of]).every((t) => t.flags & flag)
  }
  const seeded = (type: ts.Type): boolean =>
    type.isUnion()
      ? type.types.every(seeded)
      : (ofHelper(type, "seed") && ofHelper(type, "numRuns")) ||
        (has(type, "seed", ts.TypeFlags.NumberLike) &&
          has(type, "path", ts.TypeFlags.StringLike))

  const scanFile = (file: ts.SourceFile): Scan => {
    let targets = 0
    const red: string[] = []
    const refuse = (node: ts.Node, why: string) => {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
      red.push(`${slash(relative(REPO, file.fileName))}:${line + 1}: ${why}`)
    }
    const visit = (node: ts.Node): void => {
      if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) return
      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === "fast-check"
      ) {
        refuse(node, "re-exports fast-check past the guard")
        return
      }
      // Модуль, що віддає `fc` далі, сховав би виклики файлів без тексту
      // `fast-check`.
      if (
        (ts.isExportSpecifier(node) || ts.isExportAssignment(node)) &&
        ofFastCheck(
          ts.isExportSpecifier(node)
            ? checker.getExportSpecifierLocalTargetSymbol(node)
            : checker.getSymbolAtLocation(node.expression)
        )
      )
        refuse(node, "re-exports fast-check past the guard")
      const named =
        ts.isIdentifier(node) &&
        ts.isPropertyAccessExpression(node.parent) &&
        node.parent.name === node
      if (
        !named &&
        (ts.isIdentifier(node) ||
          ts.isPropertyAccessExpression(node) ||
          ts.isElementAccessExpression(node))
      ) {
        const runner = runnerOf(node)
        if (runner !== undefined) {
          targets++
          let at: ts.Node = node
          while (ts.isParenthesizedExpression(at.parent)) at = at.parent
          const call = at.parent
          if (!ts.isCallExpression(call) || call.expression !== at)
            refuse(node, `${runner} is taken as a value, not called`)
          else {
            const params = call.arguments[RUNNERS[runner]!]
            if (
              params === undefined ||
              !seeded(checker.getTypeAtLocation(params))
            )
              refuse(node, `${runner} without the seed of propertyRun`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
    return { targets, red }
  }
  return new Map(
    [...files.keys()].map((name) => [
      name,
      scanFile(program.getSourceFile(name)!),
    ])
  )
}

const FC = 'import fc from "fast-check"\n'
const USE = 'import { fixedRun, propertyRun } from "./property-run"\n'
const PROPERTY = "fc.property(fc.nat(), () => true)"
const RUN = 'propertyRun("x", { seed: 1, runs: 1 })'

/** Обхід → чому він червоний. */
const BYPASSES: Readonly<Record<string, string>> = {
  "no parameters": `${FC}fc.assert(${PROPERTY})`,
  "an own object without `seed`": `${FC}fc.assert(${PROPERTY}, { numRuns: 5 })`,
  "an own seed without `path`": `${FC}fc.assert(${PROPERTY}, { seed: 1, numRuns: 5 })`,
  "an object held in a variable": `${FC}const params = { numRuns: 5 }\nfc.assert(${PROPERTY}, params)`,
  "an aliased default import": `import q from "fast-check"\nq.assert(q.property(q.nat(), () => true), { numRuns: 5 })`,
  "an aliased named import": `import { assert as verify, nat, property } from "fast-check"\nverify(property(nat(), () => true))`,
  "a namespace import": `import * as all from "fast-check"\nall.assert(all.property(all.nat(), () => true))`,
  "a destructured `assert`": `${FC}const { assert: verify } = fc\nverify(${PROPERTY})`,
  "a variable that holds `assert`": `${FC}const verify = fc.assert\nverify(${PROPERTY})`,
  "a call through an index": `${FC}fc["assert"](${PROPERTY})`,
  "a bound `assert`": `${FC}fc.assert.bind(undefined)`,
  "`fc.check`": `${FC}fc.check(${PROPERTY}, { numRuns: 5 })`,
  "`fc.sample` without a seed": `${FC}fc.sample(fc.nat(), 5)`,
  "`fc.statistics` without a seed": `${FC}fc.statistics(fc.nat(), String, { numRuns: 5 })`,
  "a seed that overrides the helper": `${FC}${USE}fc.assert(${PROPERTY}, { ...${RUN}, seed: undefined })`,
  "runs that override the helper": `${FC}${USE}fc.assert(${PROPERTY}, { ...${RUN}, numRuns: 5 })`,
  "the helper on one branch only": `${FC}${USE}fc.assert(${PROPERTY}, Math.random() > 1 ? ${RUN} : {})`,
  "a re-export": `export { assert } from "fast-check"`,
  "a re-export of the import": `${FC}export { fc }`,
  "a re-export as the default": `${FC}export default fc`,
}
const ALLOWED: Readonly<Record<string, string>> = {
  "the helper alone": `${FC}${USE}fc.assert(${PROPERTY}, ${RUN})`,
  "the helper with other parameters": `${FC}${USE}fc.assert(${PROPERTY}, { ...${RUN}, endOnFailure: true })`,
  "a run fixed on its seed": `${FC}${USE}fc.check(${PROPERTY}, fixedRun(1, 1))`,
  "a replay by its own seed and path": `${FC}fc.assert(${PROPERTY}, { seed: 1, path: "0:1" })`,
}

const fixture = (group: string, index: number) =>
  slash(join(REPO, `packages/simetra/test/__${group}-${index}.ts`))

describe("every fast-check run takes its seed from the switch", () => {
  let found: ReadonlyMap<string, Scan>
  let repo: readonly string[]

  beforeAll(() => {
    repo = execFileSync(
      "git",
      [
        ...["ls-files", "--cached", "--others", "--exclude-standard", "--"],
        ...["packages/**/*.ts", "packages/**/*.tsx", "packages/**/*.mts"],
      ],
      { cwd: REPO, encoding: "utf8" }
    )
      .trim()
      .split("\n")
      .map((path) => slash(join(REPO, path)))
      .filter((path) => {
        try {
          return readFileSync(path, "utf8").includes("fast-check")
        } catch {
          // Файл видалено, але індекс git його ще має.
          return false
        }
      })
    const files = new Map<string, string | undefined>(
      repo.map((path) => [path, undefined])
    )
    for (const [group, cases] of [
      ["bypass", BYPASSES],
      ["allowed", ALLOWED],
    ] as const)
      Object.values(cases).forEach((text, i) =>
        files.set(fixture(group, i), text)
      )
    found = scan(files)
  }, 120_000)

  it("sees the properties of the repo", () => {
    const seen = repo.filter((path) => found.get(path)!.targets > 0)
    expect(seen.map((path) => slash(relative(dirname(HELPER), path)))).toEqual(
      expect.arrayContaining([
        "../src/data/store/__tests__/model.test.ts",
        "../src/ui/model/__tests__/draft.test.ts",
        "db/filter-equivalence.db.test.ts",
      ])
    )
  })

  it("has no run past the switch", () => {
    expect(
      repo.flatMap((path) => found.get(path)!.red),
      RULE
    ).toEqual([])
  })

  it.each(Object.keys(BYPASSES).map((name, i) => [name, i] as const))(
    "refuses %s",
    (_, i) => {
      expect(found.get(fixture("bypass", i))!.red).not.toEqual([])
    }
  )

  it.each(Object.keys(ALLOWED).map((name, i) => [name, i] as const))(
    "allows %s",
    (_, i) => {
      const { targets, red } = found.get(fixture("allowed", i))!
      expect(targets).toBeGreaterThan(0)
      expect(red).toEqual([])
    }
  )
})
