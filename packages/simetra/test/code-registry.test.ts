import { fileURLToPath } from "node:url"
import { join } from "node:path"
import ts from "typescript"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { compile, emitInterfaceNames } from "simetra/compiler"
import {
  defineInterfaceCode,
  type InterfaceCodeImport,
} from "../src/ui/registry"
import {
  expectClean,
  metaFiles,
  project,
  uuid,
} from "../src/compiler/__tests__/helpers"
import { typeDiagnostics } from "./typecheck"

/** Віртуальна тека поруч із `src`: споживач імпортує справжній реєстр. */
const DIR = fileURLToPath(new URL("./__virtual__/", import.meta.url))

async function namesFile(declared: boolean): Promise<string> {
  const entries: Record<string, unknown> = {
    "project.meta.json": project({
      ...(declared && {
        interface: {
          handlers: ["print", "approve"],
          listViews: ["board"],
          pages: ["home"],
        },
      }),
    }),
    ...(declared && {
      // Імена підсистем коду не реєструють: повна реєстрація їх не називає.
      "subsystems/Menu/Menu.meta.json": {
        id: uuid(2),
        kind: "Subsystem",
        name: "Menu",
      },
      "interface-components/Panel/Panel.meta.json": {
        id: uuid(1),
        kind: "InterfaceComponent",
        name: "Panel",
      },
    }),
  }
  const result = await compile(metaFiles(entries))
  expectClean(result, { allow: ["interface.not-shown-yet"] })
  return emitInterfaceNames(result.model!)
}

/** Помилки TypeScript споживача разом зі згенерованим файлом. */
function diagnosticsOf(names: string, lines: string[]) {
  const consumer = [
    'import { defineInterfaceCode } from "../../src/ui/registry"',
    'import type { InterfaceCodeNames } from "./interface-names"',
    "const load = () => Promise.resolve({})",
    ...lines,
  ].join("\n")
  const root = join(DIR, "consumer.ts")
  return typeDiagnostics(
    new Map([
      [join(DIR, "interface-names.d.ts"), names],
      [root, consumer],
    ]),
    root
  )
}

const codesOf = (names: string, lines: string[]): number[] =>
  diagnosticsOf(names, lines).map((d) => d.code)

const registered = (maps: string) =>
  `export const code = defineInterfaceCode<InterfaceCodeNames>()(${maps})`

const COMPLETE = {
  components: "{ Panel: load }",
  handlers: "{ print: load, approve: load }",
  listViews: "{ board: load }",
  pages: "{ home: load }",
}

const maps = (override: Partial<Record<string, string>> = {}) =>
  `{ ${Object.entries({ ...COMPLETE, ...override })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ")} }`

const MISSING_PROPERTY = 2741
const EXCESS_PROPERTY = 2353
// Зайвий ключ, схожий на оголошений («did you mean»).
const MISSPELT_PROPERTY = 2561
const ARGUMENT_NOT_ASSIGNABLE = 2345
const NOT_ASSIGNABLE = 2322

// Кожна перевірка типів — справжня програма TypeScript (секунди з кешем lib).
describe("interface code registry types", { timeout: 30_000 }, () => {
  let names = ""
  let empty = ""
  beforeAll(async () => {
    names = await namesFile(true)
    empty = await namesFile(false)
    codesOf(names, [])
  }, 60_000)

  it("a complete registry typechecks with the generated file", () => {
    expect(
      codesOf(names, [
        registered(maps()),
        'export const found = code.lookup("handlers", "print")',
      ])
    ).toEqual([])
  })

  it.each([
    ["a missing name", { handlers: "{ print: load }" }, [MISSING_PROPERTY]],
    ["a missing list", { pages: undefined }, [ARGUMENT_NOT_ASSIGNABLE]],
    [
      "an extra name",
      { pages: "{ home: load, about: load }" },
      [EXCESS_PROPERTY],
    ],
    [
      "the built-in table view",
      { listViews: "{ board: load, table: load }" },
      [EXCESS_PROPERTY],
    ],
    ["an extra list", { page: "{ home: load }" }, [MISSPELT_PROPERTY]],
    [
      "a name under the wrong kind",
      { handlers: "{ print: load, approve: load, home: load }" },
      [EXCESS_PROPERTY],
    ],
    ["not a lazy import", { pages: "{ home: 1 }" }, [NOT_ASSIGNABLE]],
  ])("refuses %s", (_, override, codes) => {
    expect(codesOf(names, [registered(maps(override))])).toEqual(codes)
  })

  it("refuses a lookup of a name of another kind", () => {
    expect(
      codesOf(names, [
        registered(maps()),
        'export const found = code.lookup("pages", "print")',
      ])
    ).toEqual([ARGUMENT_NOT_ASSIGNABLE])
  })

  // Без імен перевіряти нема з чим: виклик мовчки прийняв би будь-яке.
  it.each([
    ["no type argument", "defineInterfaceCode()"],
    ["the constraint as the type argument", "defineInterfaceCode<Base>()"],
    ["one list of any string", "defineInterfaceCode<OneWide>()"],
  ])("refuses %s", (_, factory) => {
    const found = diagnosticsOf(names, [
      'import type { InterfaceCodeNames as Base } from "../../src/ui/registry"',
      "interface OneWide { components: never; handlers: string; listViews: never; pages: never }",
      `export const code = ${factory}(${maps()})`,
    ])
    expect(found.map((d) => d.code)).toEqual([ARGUMENT_NOT_ASSIGNABLE])
    // Повідомлення компілятора TS обрізає довгий літерал: код і виправлення
    // мусять уціліти.
    const message = ts.flattenDiagnosticMessageText(found[0]!.messageText, " ")
    expect(message).toContain("ui.code-names-missing")
    expect(message).toContain("defineInterfaceCode<InterfaceCodeNames>()")
  })

  it("empty lists need no key and accept no name", () => {
    expect(codesOf(empty, [registered("{}")])).toEqual([])
    expect(codesOf(empty, [registered("{ handlers: {} }")])).toEqual([])
    expect(
      codesOf(empty, [registered("{ handlers: { print: load } }")])
    ).toEqual([NOT_ASSIGNABLE])
  })
})

describe("defineInterfaceCode lookup", () => {
  interface Names {
    components: "Panel"
    handlers: "print"
    listViews: never
    pages: "home"
  }
  const load = vi.fn<InterfaceCodeImport>()
  const print = vi.fn<InterfaceCodeImport>()
  const code = defineInterfaceCode<Names>()({
    components: { Panel: load },
    handlers: { print },
    pages: { home: load },
  })
  // Виклик з нетипізованого коду.
  const untyped = code.lookup as (kind: string, name: string) => unknown

  it("returns the registered import without calling it", () => {
    expect(code.lookup("handlers", "print")).toBe(print)
    expect(code.lookup("components", "Panel")).toBe(load)
    expect(print).not.toHaveBeenCalled()
  })

  it.each([
    ["an unknown name", "handlers", "approve"],
    ["a name of another kind", "pages", "print"],
    ["an inherited member", "handlers", "constructor"],
    ["a list without registrations", "listViews", "board"],
    ["an unknown kind", "widgets", "print"],
    ["an inherited member as the kind", "constructor", "name"],
  ])("refuses %s", (_, kind, name) => {
    expect(() => untyped(kind, name)).toThrow(TypeError)
    expect(() => untyped(kind, name)).toThrow(/\(ui\.code-not-registered\)$/)
  })
})
