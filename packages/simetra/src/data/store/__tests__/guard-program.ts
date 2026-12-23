import { readdirSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"

/*
 * Програми TypeScript для тестів-стражів: виробничі джерела `data` і вигаданий
 * світ самотестів. Правила тримає кожен страж сам.
 */

export const DATA = join(import.meta.dirname, "..", "..")
export const STORE = join(DATA, "store")

const BASE_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
}

/**
 * Виробничі джерела `data` однією програмою; `tests` додає теки `__tests__` —
 * для правила, яке тримають і тести.
 */
export function dataProgram({ tests = false } = {}): {
  readonly program: ts.Program
  readonly files: readonly string[]
} {
  const files = readdirSync(DATA, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => join(e.parentPath, e.name))
    .filter((f) => tests || !f.includes("/__tests__/"))
  const program = ts.createProgram(files, {
    ...BASE_OPTIONS,
    lib: ["lib.es2022.d.ts"],
  })
  return { program, files }
}

/** Програма з текстів у пам'яті, під `/v/`, без бібліотеки мови. */
export function inlineProgram(sources: Record<string, string>) {
  const options = { ...BASE_OPTIONS, noLib: true }
  const host = ts.createCompilerHost(options, true)
  const files = new Map(
    Object.entries(sources).map(([name, text]) => [
      name,
      ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true),
    ])
  )
  const original = host.getSourceFile.bind(host)
  host.getSourceFile = (file, ...rest) =>
    files.get(file) ?? original(file, ...rest)
  host.fileExists = (file) => files.has(file)
  host.readFile = (file) => sources[file]
  host.directoryExists = (dir) =>
    [...files.keys()].some((file) => file.startsWith(join(dir, "/")))
  host.realpath = (path) => path
  return ts.createProgram([...files.keys()], options, host)
}
