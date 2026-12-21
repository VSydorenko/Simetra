import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { ESLint } from "eslint"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"
import { compile, emitEntityTypes } from "simetra/compiler"
import {
  expectClean,
  attribute,
  catalog,
  customTable,
  document,
  metaFiles,
  organization,
  project,
  salesDocument,
  scopedProject,
  uuid,
} from "./helpers"
import { compileRights, withRoles } from "./fixtures/rights"

const PACKAGE_ROOT = fileURLToPath(new URL("../../../", import.meta.url))

async function emit(entries: Record<string, unknown>): Promise<string> {
  const result = await compile(metaFiles(entries))
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  return emitEntityTypes(result.model!)
}

/** Тіло простору імен виходу: від `export declare namespace` до його `}`. */
function namespaceOf(code: string, name: string): string {
  const match = new RegExp(
    `export declare namespace ${name} \\{\\n[\\s\\S]*?\\n\\}`
  ).exec(code)
  expect(match, `namespace ${name}`).not.toBeNull()
  return match![0]
}

/**
 * Фрагмент виходу: один інтерфейс (`Catalogs.Item`) разом з його JSDoc, без
 * відступу простору імен — так знімки читаються як звичайний код.
 */
function block(code: string, path: string): string {
  const [namespace, name, section] = path.split(".") as [
    string,
    string,
    string | undefined,
  ]
  // Без рядків `export declare namespace … {` і `}`: інакше шапка склеїться
  // з першим інтерфейсом.
  const body = namespaceOf(code, namespace).split("\n").slice(1, -1)
  const dedent = (lines: string[], width: number) =>
    lines
      .map((line) => line.slice(width))
      .join("\n")
      .trim()
  if (section !== undefined) {
    // ТЧ — вкладений простір імен: інтерфейс на глибині 4 пробіли.
    const start = body.findIndex(
      (line) => line === `    export interface ${section} {`
    )
    expect(start, `interface ${path}`).toBeGreaterThanOrEqual(0)
    let from = start
    while (from > 0 && /^ {4}(\/\*\*| \*)/.test(body[from - 1]!)) from -= 1
    const end = body.indexOf("    }", start)
    return dedent(body.slice(from, end + 1), 4)
  }
  const found = body
    .join("\n")
    .split("\n\n")
    .find((b) => b.includes(`  export interface ${name} {`))
  expect(found, `interface ${path}`).toBeDefined()
  return dedent(found!.split("\n"), 2)
}

/** Споживач без прив'язки до видів: у фікстурі може не бути довідників. */
const ANY_CONSUMER = [
  'import type * as Entities from "./entities"',
  "export type Shared = Entities.Json",
].join("\n")

/** Споживач з контракту: простір імен довідників і узагальнений аліас. */
const CATALOG_CONSUMER = [
  'import type { Catalogs } from "./entities"',
  "type UseModule<T> = T",
  "export type X = UseModule<Catalogs.Item>",
].join("\n")

/** Розібрані файли реального lib, спільні для всіх перевірок типів файлу. */
const LIB_SOURCES = new Map<string, ts.SourceFile>()

/**
 * Перевірка типів згенерованого `.d.ts` разом із тестовим споживачем у
 * пам'яті: суворі прапорці споживача (isolatedModules, verbatimModuleSyntax),
 * реальний lib. Заглушка споживача живе лише тут.
 */
function diagnosticsOf(
  code: string,
  consumer = ANY_CONSUMER,
  extra: Record<string, string> = {}
): string[] {
  const files = new Map([
    ["/virtual/entities.d.ts", code],
    ["/virtual/consumer.ts", consumer],
    ...Object.entries(extra).map(
      ([name, text]) => [join("/virtual", name), text] as [string, string]
    ),
  ])
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    isolatedModules: true,
    verbatimModuleSyntax: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  }
  const host = ts.createCompilerHost(options)
  const { getSourceFile, fileExists, readFile } = host
  host.getSourceFile = (name, languageVersion, ...rest) => {
    if (files.has(name))
      return ts.createSourceFile(name, files.get(name)!, languageVersion)
    // Розбір реального lib — секунди; без кешу кожен виклик платить його
    // наново, а перший тест упирається в таймаут під навантаженням.
    let source = LIB_SOURCES.get(name)
    if (!source) {
      source = getSourceFile.call(host, name, languageVersion, ...rest)
      if (source) LIB_SOURCES.set(name, source)
    }
    return source
  }
  host.fileExists = (name) => files.has(name) || fileExists.call(host, name)
  // Без цього розв'язання модуля не бачить віртуальної теки.
  host.directoryExists = () => true
  host.readFile = (name) => files.get(name) ?? readFile.call(host, name)
  const program = ts.createProgram(["/virtual/consumer.ts"], options, host)
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
}

// Кожен тест перевіряє типи згенерованих оголошень справжньою програмою
// TypeScript — секунди навіть із кешем lib; під паралельним навантаженням
// повного набору в CI типові 5 с вичерпуються, хоча тест не повільнішає.
describe("emitEntityTypes", { timeout: 30_000 }, () => {
  // Холодний розбір lib — у хуку з власним таймаутом, а не в першому тесті.
  beforeAll(() => {
    diagnosticsOf("export {}")
  })

  it("catalog interface with standard attributes and jsdoc", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        title: { uk: "Номенклатура", en: "Item" },
        description: { uk: "Товари й послуги" },
        attributes: [
          attribute("sku", {
            type: "String",
            length: 20,
            required: true,
            title: { uk: "Артикул" },
          }),
          attribute("note", { type: "Text" }),
        ],
      }),
    })
    expect(code.startsWith("// Generated by simetra — do not edit\n")).toBe(
      true
    )
    expect(code).toContain("export declare namespace Catalogs {")
    expect(code).toContain("export type Json = ")
    expect(code).not.toMatch(/eslint/)
    expect(diagnosticsOf(code, CATALOG_CONSUMER)).toEqual([])
    expect(block(code, "Catalogs.Item")).toMatchInlineSnapshot(`
      "/**
       * Item
       *
       * Товари й послуги
       */
      export interface Item {
        /** Reference */
        ref: string
        /** Code */
        code: string | null
        /** Description */
        description: string
        /** Deletion mark */
        deletionMark: boolean
        /** Predefined name */
        predefinedName: string | null
        /** Version */
        version: number
        /** Created at */
        createdAt: string
        /** Updated at */
        updatedAt: string
        /** Артикул */
        sku: string
        note: string | null
      }"
    `)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("numeric is a string, bigint a bigint and the version a number", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        attributes: [
          attribute("price", { type: "Numeric", precision: 15, scale: 2 }),
          attribute("big", { type: "BigInt", required: true }),
          attribute("count", { type: "Integer", required: true }),
          attribute("payload", { type: "Json" }),
        ],
      }),
    })
    expect(block(code, "Catalogs.Item")).toMatchInlineSnapshot(`
      "export interface Item {
        /** Reference */
        ref: string
        /** Code */
        code: string | null
        /** Description */
        description: string
        /** Deletion mark */
        deletionMark: boolean
        /** Predefined name */
        predefinedName: string | null
        /** Version */
        version: number
        /** Created at */
        createdAt: string
        /** Updated at */
        updatedAt: string
        price: string | null
        big: bigint
        count: number
        payload: Json_ | null
      }"
    `)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("enumeration reference resolves to a named type", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "enumerations/Status/Status.meta.json": {
        id: uuid(1),
        kind: "Enumeration",
        name: "Status",
        physicalName: "status",
        values: [
          { id: uuid(2), name: "Draft", physicalName: "draft" },
          { id: uuid(3), name: "Done", physicalName: "done" },
        ],
      },
      "catalogs/Task/Task.meta.json": catalog("Task", {
        attributes: [
          attribute("status", {
            type: "Ref",
            ref: { kind: "Enumeration", name: "Status" },
            required: true,
          }),
          attribute("history", {
            type: "Ref",
            ref: { kind: "Enumeration", name: "Status" },
            array: true,
          }),
          attribute("related", {
            type: "Ref",
            allowedTypes: [
              { kind: "Catalog", name: "Task" },
              { kind: "Catalog", name: "Item" },
            ],
          }),
        ],
      }),
      "catalogs/Item/Item.meta.json": catalog("Item"),
    })
    expect(code).not.toContain("interface Status")
    expect(namespaceOf(code, "Enumerations")).toMatchInlineSnapshot(`
      "export declare namespace Enumerations {
        export type Status = "Draft" | "Done"
      }"
    `)
    expect(code).toContain("type Enumerations_Status = Enumerations.Status")
    expect(block(code, "Catalogs.Task")).toMatchInlineSnapshot(`
      "export interface Task {
        /** Reference */
        ref: string
        /** Code */
        code: string | null
        /** Description */
        description: string
        /** Deletion mark */
        deletionMark: boolean
        /** Predefined name */
        predefinedName: string | null
        /** Version */
        version: number
        /** Created at */
        createdAt: string
        /** Updated at */
        updatedAt: string
        status: Enumerations_Status
        history: Enumerations_Status[] | null
        related: { type: "Catalog.Task" | "Catalog.Item"; id: string } | null
      }"
    `)
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs, Enumerations } from "./entities"',
          'export const ok: Catalogs.Task["status"] = "Draft"',
          "export const same: Enumerations.Status = 'Done'",
          "// @ts-expect-error not a value of the enumeration",
          'export const bad: Catalogs.Task["status"] = "Other"',
          "// @ts-expect-error history is an array of values",
          'export const worse: Catalogs.Task["history"] = "Draft"',
        ].join("\n")
      )
    ).toEqual([])
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("enumeration type documents itself and its values", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "enumerations/Status/Status.meta.json": {
        id: uuid(1),
        kind: "Enumeration",
        name: "Status",
        physicalName: "status",
        title: { uk: "Статус", en: "Status" },
        description: { en: "Lifecycle of a task" },
        values: [
          {
            id: uuid(2),
            name: "Draft",
            physicalName: "draft",
            title: { uk: "Чернетка", en: "Draft copy" },
          },
          { id: uuid(3), name: "Done", physicalName: "done" },
          {
            id: uuid(4),
            name: "Dropped",
            physicalName: "dropped",
            title: { uk: "Скасовано" },
          },
        ],
      },
      "enumerations/Empty/Empty.meta.json": {
        id: uuid(5),
        kind: "Enumeration",
        name: "Empty",
        physicalName: "empty",
      },
    })
    expect(namespaceOf(code, "Enumerations")).toMatchInlineSnapshot(`
      "export declare namespace Enumerations {
        export type Empty = never

        /**
         * Status
         *
         * Lifecycle of a task
         *
         * Values:
         * - \`Draft\`: Draft copy
         * - \`Done\`
         * - \`Dropped\`: Скасовано
         */
        export type Status = "Draft" | "Done" | "Dropped"
      }"
    `)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("enumerations sit after documents and pg enums last", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "enumerations/Status/Status.meta.json": {
        id: uuid(1),
        kind: "Enumeration",
        name: "Status",
        physicalName: "status",
      },
      "pg-enums/Mood/Mood.meta.json": {
        id: uuid(2),
        kind: "PgEnum",
        name: "Mood",
        physicalName: "mood",
        values: ["happy"],
      },
      "catalogs/Item/Item.meta.json": catalog("Item"),
      "documents/Sale/Sale.meta.json": document("Sale"),
      "custom-tables/Log/Log.meta.json": customTable("Log", {
        scope: "none",
        columns: [
          {
            id: uuid(10),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
        ],
      }),
    })
    const order = [...code.matchAll(/export declare namespace (\w+)/g)].map(
      (m) => m[1]
    )
    expect(order).toEqual([
      "Catalogs",
      "Documents",
      "Enumerations",
      "CustomTables",
      "PgEnums",
    ])
  })

  it("enumeration named like a namespace or Json does not break resolution", async () => {
    const enumeration = (id: number, name: string) => ({
      id: uuid(id),
      kind: "Enumeration",
      name,
      physicalName: name.toLowerCase(),
      values: [{ id: uuid(id + 100), name: "On", physicalName: "on" }],
    })
    const code = await emit({
      "project.meta.json": project(),
      "enumerations/Json/Json.meta.json": enumeration(1, "Json"),
      "enumerations/Enumerations/Enumerations.meta.json": enumeration(
        2,
        "Enumerations"
      ),
      "enumerations/Catalogs/Catalogs.meta.json": enumeration(3, "Catalogs"),
      "catalogs/Doc/Doc.meta.json": catalog("Doc", {
        attributes: [
          attribute("payload", { type: "Json" }),
          attribute("a", {
            type: "Ref",
            ref: { kind: "Enumeration", name: "Json" },
          }),
          attribute("b", {
            type: "Ref",
            ref: { kind: "Enumeration", name: "Enumerations" },
          }),
          attribute("c", {
            type: "Ref",
            ref: { kind: "Enumeration", name: "Catalogs" },
          }),
        ],
      }),
    })
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs } from "./entities"',
          "export const ok: Catalogs.Doc['payload'] = 42",
          "// @ts-expect-error undefined is not Json",
          "export const bad: Catalogs.Doc['payload'] = undefined",
          "export const a: Catalogs.Doc['a'] = 'On'",
          "// @ts-expect-error a number is not an enumeration value",
          "export const a2: Catalogs.Doc['a'] = 42",
          "export const b: Catalogs.Doc['b'] = 'On'",
          "// @ts-expect-error an object is not an enumeration value",
          "export const b2: Catalogs.Doc['b'] = {}",
          "export const c: Catalogs.Doc['c'] = 'On'",
          "// @ts-expect-error a number is not an enumeration value",
          "export const c2: Catalogs.Doc['c'] = 1",
        ].join("\n")
      )
    ).toEqual([])
  })

  it("pg enum named like a namespace or Json does not break resolution", async () => {
    const pgEnum = (id: number, name: string) => ({
      id: uuid(id),
      kind: "PgEnum",
      name,
      // `json` — ключове слово Postgres (COL_NAME), тож ім'я беруть із суфіксом
      physicalName: name === "Json" ? "json_" : name.toLowerCase(),
      values: ["on"],
    })
    const column = (id: number, name: string) => ({
      id: uuid(id),
      name,
      physicalName: name,
      type: "PgEnum",
      enum: { kind: "PgEnum", name: name === "a" ? "Json" : "PgEnums" },
    })
    const code = await emit({
      "project.meta.json": project(),
      "pg-enums/Json/Json.meta.json": pgEnum(1, "Json"),
      "pg-enums/PgEnums/PgEnums.meta.json": pgEnum(2, "PgEnums"),
      "custom-tables/Log/Log.meta.json": customTable("Log", {
        scope: "none",
        columns: [
          column(10, "a"),
          column(11, "b"),
          {
            id: uuid(12),
            name: "payload",
            physicalName: "payload",
            type: "Json",
          },
        ],
      }),
    })
    expect(
      diagnosticsOf(
        code,
        [
          'import type { CustomTables } from "./entities"',
          'export const a: CustomTables.Log["a"] = "on"',
          "// @ts-expect-error a number is not a label",
          'export const a2: CustomTables.Log["a"] = 1',
          'export const b: CustomTables.Log["b"] = "on"',
          "// @ts-expect-error a number is not a label",
          'export const b2: CustomTables.Log["b"] = 1',
          'export const p: CustomTables.Log["payload"] = 42',
          "// @ts-expect-error undefined is not Json",
          'export const p2: CustomTables.Log["payload"] = undefined',
        ].join("\n")
      )
    ).toEqual([])
  })

  it("scope field and file header carry titles as jsdoc", async () => {
    const entries = {
      ...scopedProject(),
      title: { uk: "Тестовий застосунок", en: "Test app" },
    }
    entries.scopeKinds[0]!.title = { uk: "Організація", en: "Organization" }
    const code = await emit({
      "project.meta.json": entries,
      "catalogs/Organization/Organization.meta.json": organization(),
      "catalogs/Item/Item.meta.json": catalog("Item", { scope: "org" }),
    })
    expect(code.split("\n").slice(0, 10).join("\n")).toMatchInlineSnapshot(`
      "// Generated by simetra — do not edit

      /**
       * Test app
       *
       * @packageDocumentation
       */

      /** Any JSON value. */
      export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }"
    `)
    expect(block(code, "Catalogs.Item")).toContain(
      "  /**\n   * Organization\n   *\n   * Value of the `org` scope kind.\n   */\n  org: string"
    )
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("tabular section interface and array field", async () => {
    const code = await emit({
      "project.meta.json": project(),
      ...salesDocument(),
    })
    expect(block(code, "Documents.Sale")).toMatchInlineSnapshot(`
      "export interface Sale {
        /** Reference */
        ref: string
        /** Number */
        number: string | null
        /** Date */
        date: string
        /** Posted */
        posted: boolean
        /** Posted at */
        postedAt: string | null
        /** Deletion mark */
        deletionMark: boolean
        /** Version */
        version: number
        /** Created at */
        createdAt: string
        /** Updated at */
        updatedAt: string
        tabularSections: {
          goods: Documents_Sale_Goods[]
        }
      }"
    `)
    expect(block(code, "Documents.Sale.Goods")).toMatchInlineSnapshot(`
      "export interface Goods {
        /** Reference */
        ref: string
        /** Owning object */
        parent: string
        /** Line number */
        lineNumber: number
        item: string | null
        qty: string | null
        amount: string | null
      }"
    `)
    // Регістр: рухи є, похідних таблиць підсумків і оборотів немає.
    expect(block(code, "AccumulationRegisters.Stock")).toMatchInlineSnapshot(`
      "export interface Stock {
        /** Period */
        period: string
        /** Recorder */
        recorder: { type: "Document.Sale"; id: string }
        /** Line number */
        lineNumber: number
        /** Active */
        active: boolean
        /** Movement type */
        movementType: string
        item: string | null
        qty: string
      }"
    `)
    expect(code).not.toMatch(/Totals|Turnovers/)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("required document attribute is nullable", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        numbering: { numberPeriodicity: "Month" },
        attributes: [
          attribute("customer", { type: "String", length: 10, required: true }),
        ],
      }),
    })
    expect(block(code, "Documents.Invoice")).toMatchInlineSnapshot(`
      "export interface Invoice {
        /** Reference */
        ref: string
        /** Number */
        number: string | null
        /** Date */
        date: string
        /** Posted */
        posted: boolean
        /** Posted at */
        postedAt: string | null
        /** Deletion mark */
        deletionMark: boolean
        /** Version */
        version: number
        /** Created at */
        createdAt: string
        /** Updated at */
        updatedAt: string
        customer: string | null
      }"
    `)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("a generated column of a custom table is readonly", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "custom-tables/Totals/Totals.meta.json": customTable("Totals", {
        scope: "none",
        columns: [
          {
            id: uuid(20),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          {
            id: uuid(21),
            name: "price",
            physicalName: "price",
            type: "Integer",
            notNull: true,
          },
          {
            id: uuid(22),
            name: "double",
            physicalName: "double",
            type: "Integer",
            generated: { expression: "(price * 2)" },
          },
        ],
      }),
    })
    expect(code).toMatch(/readonly double: number/)
    expect(code).not.toMatch(/readonly price/)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("standard tabular section of the roles catalog is emitted like a file section", async () => {
    const result = await compileRights(withRoles())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const code = emitEntityTypes(result.model!)
    // `block` бере перший інтерфейс ТЧ з таким іменем, тож знімки — для
    // глобальних «Ролей» (за абеткою перші); скоуплені — поле-масив.
    expect(block(code, "Catalogs.GlobalRoles")).toMatchInlineSnapshot(`
      "export interface GlobalRoles {
        /** Reference */
        ref: string
        /** Code */
        code: string | null
        /** Description */
        description: string
        /** Deletion mark */
        deletionMark: boolean
        /** Archetype */
        archetype: string
        /** Order */
        order: number | null
        /** Predefined name */
        predefinedName: string | null
        /** Version */
        version: number
        /** Created at */
        createdAt: string
        /** Updated at */
        updatedAt: string
        tabularSections: {
          /** Delta */
          delta: Catalogs_GlobalRoles_Delta[]
        }
      }"
    `)
    expect(block(code, "Catalogs.GlobalRoles.Delta")).toMatchInlineSnapshot(`
      "/** Delta */
      export interface Delta {
        /** Reference */
        ref: string
        /** Owning object */
        parent: string
        /** Line number */
        lineNumber: number
        /** Object */
        object: string
        /** Action */
        action: string
        /** Extent */
        extent: string
        /** Access dimension */
        dimension: string | null
        /** Effect */
        effect: string
      }"
    `)
    expect(block(code, "Catalogs.OrgRoles")).toContain(
      "delta: Catalogs_OrgRoles_Delta[]"
    )
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("overridden standard attribute title replaces the kind title", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        standardAttributeOverrides: {
          code: { title: { en: "Article" } },
        },
      }),
    })
    const item = block(code, "Catalogs.Item")
    expect(item).toContain("/** Article */\n  code: string | null")
    expect(item).not.toContain("/** Code */")
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("section standard overrides feed the section interface jsdoc", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        tabularSections: [
          {
            id: uuid(801),
            name: "rows",
            physicalName: "rows",
            standardAttributeOverrides: {
              lineNumber: { description: { en: "Starts at one" } },
            },
          },
        ],
      }),
    })
    expect(block(code, "Catalogs.Item.Rows")).toContain(
      "   * Line number\n   *\n   * Starts at one"
    )
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("snake_case project uses snake_case fields", async () => {
    const code = await emit({
      "project.meta.json": project({ naming: { attributeCase: "snake_case" } }),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        attributes: [attribute("unit_price", { type: "Integer" })],
      }),
    })
    expect(block(code, "Catalogs.Item")).toMatchInlineSnapshot(`
      "export interface Item {
        /** Reference */
        ref: string
        /** Code */
        code: string | null
        /** Description */
        description: string
        /** Deletion mark */
        deletion_mark: boolean
        /** Predefined name */
        predefined_name: string | null
        /** Version */
        version: number
        /** Created at */
        created_at: string
        /** Updated at */
        updated_at: string
        unit_price: number | null
      }"
    `)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("scoped object has scope field", async () => {
    const code = await emit({
      "project.meta.json": scopedProject(),
      "catalogs/Organization/Organization.meta.json": organization(),
      "catalogs/Item/Item.meta.json": catalog("Item", { scope: "org" }),
    })
    expect(block(code, "Catalogs.Item")).toMatchInlineSnapshot(`
      "export interface Item {
        /** Reference */
        ref: string
        /** Value of the \`org\` scope kind. */
        org: string
        /** Code */
        code: string | null
        /** Description */
        description: string
        /** Deletion mark */
        deletionMark: boolean
        /** Predefined name */
        predefinedName: string | null
        /** Version */
        version: number
        /** Created at */
        createdAt: string
        /** Updated at */
        updatedAt: string
      }"
    `)
    // Корінь скоуп-колонки не має: його скоуп — власний ключ.
    expect(block(code, "Catalogs.Organization")).not.toContain("  org:")
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("custom table maps pg enum, raw and nullable columns", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "pg-enums/Mood/Mood.meta.json": {
        id: uuid(1),
        kind: "PgEnum",
        name: "Mood",
        physicalName: "mood",
        values: ["happy", "sad"],
      },
      "custom-tables/Log/Log.meta.json": customTable("Log", {
        scope: "none",
        columns: [
          {
            id: uuid(10),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          {
            id: uuid(11),
            name: "mood",
            physicalName: "mood",
            type: "PgEnum",
            enum: { kind: "PgEnum", name: "Mood" },
          },
          {
            id: uuid(12),
            name: "blob",
            physicalName: "blob",
            type: "Raw",
            pgType: "tsvector",
          },
        ],
      }),
    })
    expect(block(code, "CustomTables.Log")).toMatchInlineSnapshot(`
      "export interface Log {
        id: string
        mood: PgEnums_Mood | null
        blob: unknown
      }"
    `)
    expect(code).not.toContain("interface Mood")
    expect(namespaceOf(code, "PgEnums")).toMatchInlineSnapshot(`
      "export declare namespace PgEnums {
        /**
         * Values:
         * - \`happy\`
         * - \`sad\`
         */
        export type Mood = "happy" | "sad"
      }"
    `)
    expect(code).toContain("type PgEnums_Mood = PgEnums.Mood")
    expect(
      diagnosticsOf(
        code,
        [
          'import type { CustomTables, PgEnums } from "./entities"',
          'export const ok: CustomTables.Log["mood"] = "happy"',
          "export const same: PgEnums.Mood = 'sad'",
          "// @ts-expect-error not a label of the enum",
          'export const bad: CustomTables.Log["mood"] = "angry"',
        ].join("\n")
      )
    ).toEqual([])
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("same logical name in two kinds lives in two namespaces", async () => {
    const entries = {
      "project.meta.json": project(),
      "catalogs/Item/Item.meta.json": catalog("Item"),
      "documents/Item/Item.meta.json": document("Item", {
        physicalName: "item_doc",
        kindLabel: "item_doc",
      }),
    }
    const code = await emit(entries)
    expect(namespaceOf(code, "Catalogs")).toContain("export interface Item {")
    expect(namespaceOf(code, "Documents")).toContain("export interface Item {")
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs, Documents } from "./entities"',
          "export type A = Catalogs.Item",
          "export type B = Documents.Item",
        ].join("\n")
      )
    ).toEqual([])

    // Новий об'єкт не перейменовує й не зсуває чужі інтерфейси.
    const more = await emit({
      ...entries,
      "catalogs/Another/Another.meta.json": catalog("Another"),
    })
    expect(block(more, "Catalogs.Item")).toBe(block(code, "Catalogs.Item"))
    expect(namespaceOf(more, "Documents")).toBe(namespaceOf(code, "Documents"))
    const names = (text: string) =>
      [...text.matchAll(/export interface (\w+)/g)].map((m) => m[1])
    expect(names(namespaceOf(more, "Catalogs"))).toEqual(["Another", "Item"])
  })

  it("predefined items get a union in the Predefined namespace beside a tabular section named predefined", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        title: { en: "Currency" },
        predefinedItems: [
          { id: uuid(2), name: "Uah", physicalName: "uah" },
          {
            id: uuid(3),
            name: "Usd",
            physicalName: "usd",
            description: { en: "US dollar" },
          },
        ],
        tabularSections: [
          {
            id: uuid(4),
            name: "predefined",
            physicalName: "currency_presets",
            attributes: [attribute("note")],
          },
        ],
      }),
      "catalogs/Plain/Plain.meta.json": catalog("Plain"),
    })
    expect(namespaceOf(code, "Predefined")).toMatchInlineSnapshot(`
      "export declare namespace Predefined {
        /**
         * Predefined items of {@link Catalogs.Currency}.
         *
         * Items:
         * - \`Uah\`
         * - \`Usd\`: US dollar
         */
        export type Currency = "Uah" | "Usd"
      }"
    `)
    expect(block(code, "Catalogs.Currency").split("\n").slice(0, 6).join("\n"))
      .toMatchInlineSnapshot(`
        "/**
         * Currency
         *
         * Predefined items: {@link Predefined.Currency}.
         */
        export interface Currency {"
      `)
    expect(block(code, "Catalogs.Currency.Predefined")).toContain(
      "export interface Predefined {"
    )
    expect(namespaceOf(code, "Predefined")).not.toContain("Plain")
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs, Predefined } from "./entities"',
          'export const item: Predefined.Currency = "Usd"',
          "export type Row = Catalogs.Currency.Predefined",
        ].join("\n")
      )
    ).toEqual([])
  })

  it("constant exposes only its value", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "constants/Rate/Rate.meta.json": {
        id: uuid(901),
        kind: "Constant",
        name: "Rate",
        physicalName: "rate",
        kindLabel: "rate",
        type: "Numeric",
        precision: 9,
        scale: 4,
        title: { en: "Default rate" },
      },
    })
    expect(block(code, "Constants.Rate")).toMatchInlineSnapshot(`
      "/** Default rate */
      export interface Rate {
        /** Value */
        value: string | null
      }"
    `)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("degenerate information register hides its singleton key", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "information-registers/Settings/Settings.meta.json": {
        id: uuid(902),
        kind: "InformationRegister",
        name: "Settings",
        physicalName: "settings",
        kindLabel: "settings",
        resources: [attribute("capacity", { type: "Integer", required: true })],
      },
    })
    expect(block(code, "InformationRegisters.Settings")).toMatchInlineSnapshot(`
      "export interface Settings {
        capacity: number
      }"
    `)
    expect(code).not.toContain("singleton")
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("polymorphic ref array keeps the element shape", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Item/Item.meta.json": catalog("Item"),
      "catalogs/Link/Link.meta.json": catalog("Link", {
        attributes: [
          attribute("targets", {
            type: "Ref",
            array: true,
            allowedTypes: [
              { kind: "Catalog", name: "Item" },
              { kind: "Catalog", name: "Link" },
            ],
          }),
        ],
      }),
    })
    expect(block(code, "Catalogs.Link")).toContain(
      'targets: ({ type: "Catalog.Item" | "Catalog.Link"; id: string })[] | null'
    )
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("comment terminator in a title or description is escaped", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        title: { en: "Item */ evil" },
        description: { en: "line one\nline */ two" },
        attributes: [
          attribute("note", { type: "Text", title: { en: "a */ b" } }),
        ],
      }),
    })
    expect(block(code, "Catalogs.Item").split("\n").slice(0, 5))
      .toMatchInlineSnapshot(`
        [
          "/**",
          " * Item *\\/ evil",
          " *",
          " * line one",
          " * line *\\/ two",
        ]
      `)
    expect(diagnosticsOf(code)).toEqual([])
  })

  it("generated declarations pass the repo lint without directives", async () => {
    const code = await emit({
      "project.meta.json": project(),
      ...salesDocument(),
    })
    const eslint = new ESLint({ cwd: PACKAGE_ROOT })
    const [result] = await eslint.lintText(code, {
      filePath: join(PACKAGE_ROOT, "src", "entities.d.ts"),
    })
    expect(result!.messages).toEqual([])
  })

  it("an object named Json does not shadow the shared Json", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Json/Json.meta.json": catalog("Json", {
        physicalName: "json_",
      }),
      "catalogs/Doc/Doc.meta.json": catalog("Doc", {
        attributes: [attribute("payload", { type: "Json" })],
      }),
    })
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs } from "./entities"',
          // Число — валідний Json, але не довідник `Json`.
          "export const ok: Catalogs.Doc['payload'] = 42",
          "// @ts-expect-error undefined is not Json",
          "export const bad: Catalogs.Doc['payload'] = undefined",
        ].join("\n")
      )
    ).toEqual([])
  })

  // Згенерований файл з `simetra/model` не імпортує: тип T0 — справжнє
  // джерело `rich-text.ts` поруч у програмі, і обидва типи присвоюються один
  // одному. Довідник `RichTextDocument` перевіряє псевдонім.
  it("RichText is the embedded RichTextDocument, the same as the T0 type", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/RichTextDocument/RichTextDocument.meta.json": catalog(
        "RichTextDocument",
        { physicalName: "rich_text_document" }
      ),
      "catalogs/Doc/Doc.meta.json": catalog("Doc", {
        attributes: [attribute("body", { type: "RichText" })],
      }),
    })
    expect(block(code, "Catalogs.Doc")).toContain(
      "body: RichTextDocument_ | null"
    )
    const model = readFileSync(
      join(PACKAGE_ROOT, "src/model/runtime/rich-text.ts"),
      "utf8"
    )
    expect(
      diagnosticsOf(
        code,
        [
          'import type * as G from "./entities"',
          'import type { Catalogs, RichTextDocument as Generated } from "./entities"',
          'import type * as M from "./model"',
          'import type { RichTextDocument as Model } from "./model"',
          // Взаємна присвоюваність не бачить зниклого необов'язкового члена,
          // тож тип порівнюється на точну рівність.
          "type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends",
          "  (<T>() => T extends B ? 1 : 2) ? true : false",
          "type Same<A, B> = Equal<A, B> extends true ? true : never",
          "export const sameDocument: Same<G.RichTextDocument, M.RichTextDocument> = true",
          "export const sameNode: Same<G.RichTextNode, M.RichTextNode> = true",
          "export const sameMark: Same<G.RichTextMark, M.RichTextMark> = true",
          "export const sameAttr: Same<G.RichTextAttrValue, M.RichTextAttrValue> = true",
          "declare const generated: Generated",
          "declare const model: Model",
          "export const toModel: Model = generated",
          "export const toGenerated: Generated = model",
          "export const field: Catalogs.Doc['body'] = model",
          "// @ts-expect-error a number is not a document",
          "export const bad: Catalogs.Doc['body'] = 42",
        ].join("\n"),
        { "model.ts": model }
      )
    ).toEqual([])
  })

  it("an object named like its own namespace does not shadow section references", async () => {
    const code = await emit({
      "project.meta.json": project(),
      "catalogs/Catalogs/Catalogs.meta.json": catalog("Catalogs", {
        tabularSections: [
          {
            id: uuid(810),
            name: "rows",
            physicalName: "rows",
            attributes: [attribute("qty", { type: "Integer" })],
          },
        ],
      }),
      "documents/Sale/Sale.meta.json": document("Sale"),
    })
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs } from "./entities"',
          "type Row = Catalogs.Catalogs['tabularSections']['rows'][number]",
          "export const ok: Row = { ref: 'a', parent: 'b', lineNumber: 1, qty: 1 }",
          "// @ts-expect-error a row has no code field",
          "export const bad: Row = { code: 'x' }",
        ].join("\n")
      )
    ).toEqual([])
  })

  it("a section and a same-named flat object stay distinct types", async () => {
    const entries = salesDocument()
    const code = await emit({
      "project.meta.json": project(),
      ...entries,
      "documents/SaleGoods/SaleGoods.meta.json": document("SaleGoods"),
    })
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Documents } from "./entities"',
          "export const a: keyof Documents.Sale.Goods = 'parent'",
          "// @ts-expect-error a document has no parent",
          "export const b: keyof Documents.SaleGoods = 'parent'",
          "export const c: keyof Documents.SaleGoods = 'posted'",
          "// @ts-expect-error a section row has no posted",
          "export const d: keyof Documents.Sale.Goods = 'posted'",
        ].join("\n")
      )
    ).toEqual([])
  })

  it("snake_case section name becomes PascalCase", async () => {
    const code = await emit({
      "project.meta.json": project({ naming: { attributeCase: "snake_case" } }),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        tabularSections: [
          {
            id: uuid(820),
            name: "price_list",
            physicalName: "price_list",
          },
        ],
      }),
    })
    expect(block(code, "Catalogs.Item.PriceList")).toContain(
      "export interface PriceList {"
    )
    expect(block(code, "Catalogs.Item")).toContain(
      "price_list: Catalogs_Item_PriceList[]"
    )
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs } from "./entities"',
          "export const ok: Catalogs.Item.PriceList[] = []",
          "// @ts-expect-error not a number",
          "export const bad: Catalogs.Item['tabularSections']['price_list'] = 1",
        ].join("\n")
      )
    ).toEqual([])
  })

  it("aliases are module-private and wrong shapes are rejected", async () => {
    const code = await emit({
      "project.meta.json": project(),
      ...salesDocument(),
    })
    expect(code).toContain("type Documents_Sale_Goods = Documents.Sale.Goods")
    expect(
      diagnosticsOf(
        code,
        [
          'import type { Catalogs, Documents } from "./entities"',
          "// @ts-expect-error aliases are not exported",
          'import type { Documents_Sale_Goods } from "./entities"',
          "// @ts-expect-error an empty object is not an item",
          "export const bad: Catalogs.Item = {}",
          "// @ts-expect-error goods is an array of rows",
          "export const worse: Documents.Sale['tabularSections']['goods'] = 1",
        ].join("\n")
      )
    ).toEqual([])
  })

  // Справжній `module.ts` T0 проти згенерованого виходу: ключ ТЧ T0 і
  // кодоген називають окремо, тож розбіжність видно лише разом.
  it.each(["camelCase", "snake_case"])(
    "the row of module events has tabular sections only where the runtime gives them: %s",
    async (attributeCase) => {
      const code = await emit({
        "project.meta.json": project({ naming: { attributeCase } }),
        ...salesDocument(
          {},
          {
            attributes: [
              attribute("tags", { type: "String", length: 9, array: true }),
              attribute("extra", { type: "Json" }),
              attribute("links", {
                type: "Ref",
                array: true,
                required: true,
                allowedTypes: [
                  { kind: "Catalog", name: "Item" },
                  { kind: "Document", name: "Sale" },
                ],
              }),
            ],
          }
        ),
      })
      const model = readFileSync(
        join(PACKAGE_ROOT, "src/model/runtime/module.ts"),
        "utf8"
      )
      expect(
        diagnosticsOf(
          code,
          [
            'import type { Documents } from "./entities"',
            'import type { ObjectModule } from "./module"',
            "export const sale: ObjectModule<Documents.Sale> = {",
            "  beforeWrite({ draft }) {",
            "    void draft.values?.links",
            "    // @ts-expect-error a section is not a value",
            "    void draft.values?.tabularSections",
            "    return draft",
            "  },",
            "  onWrite({ row }) {",
            "    void [row.number, row.tags, row.extra, row.links?.[0]?.id]",
            "    void row.tabularSections?.goods?.[0]?.qty",
            "    // @ts-expect-error the phase may not have written the section",
            "    void row.tabularSections?.goods.length",
            "    // @ts-expect-error sections are under tabularSections",
            "    void row.goods",
            "  },",
            "  posting({ row }) {",
            "    void [row.number, row.tags, row.extra, row.links?.[0]?.id]",
            "    // @ts-expect-error the row has no sections",
            "    void row.goods",
            "    // @ts-expect-error the row has no sections",
            "    void row.tabularSections",
            "  },",
            "  undoPosting({ row }) {",
            "    void row.number",
            "    // @ts-expect-error the row has no sections",
            "    void row.goods",
            "    // @ts-expect-error the row has no sections",
            "    void row.tabularSections",
            "  },",
            "}",
          ].join("\n"),
          {
            "module.ts": model,
            // Сусіди `module.ts` тестові не потрібні: його рядки від них не
            // залежать
            "operation.d.ts":
              "export type ObjectOperation = string\nexport type Operation = { action: string }",
            "read.d.ts":
              "export type ServerReadQuery = object\nexport type ReadResultOf<Q> = Q",
            "../schemas/metadata-ref.d.ts":
              "export type MetadataRef = { kind: string; name: string }",
          }
        )
      ).toEqual([])
    }
  )

  it("deterministic", async () => {
    const entries = {
      "project.meta.json": project(),
      ...salesDocument(),
    }
    const reversed = Object.fromEntries(Object.entries(entries).reverse())
    expect(await emit(reversed)).toBe(await emit(entries))
  })
})
