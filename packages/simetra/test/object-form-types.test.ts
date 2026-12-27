import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { compile, emitEntityTypes } from "simetra/compiler"
import {
  attribute,
  catalog,
  document,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "../src/compiler/__tests__/helpers"
import { typeDiagnostics } from "./typecheck"

/** Віртуальна тека поруч із `src`: споживач імпортує справжній `ui/model`. */
const DIR = fileURLToPath(new URL("./__virtual__/", import.meta.url))

async function entitiesFile(): Promise<string> {
  const result = await compile(
    metaFiles({
      "project.meta.json": project(),
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        attributes: [
          attribute("comment", { type: "String", length: 100 }),
          attribute("total", { type: "Numeric", precision: 10, scale: 2 }),
        ],
        tabularSections: [
          {
            id: uuid(1),
            name: "lines",
            physicalName: "invoice_lines",
            attributes: [
              attribute("quantity", { type: "Integer" }),
              attribute("amount", {
                type: "Numeric",
                precision: 10,
                scale: 2,
              }),
            ],
          },
        ],
      }),
      // Об'єкт без ТЧ: його типи форми теж мають складатися.
      "catalogs/Party/Party.meta.json": catalog("Party", {
        attributes: [attribute("vip")],
      }),
    })
  )
  expectClean(result)
  return emitEntityTypes(result.model!)
}

let entities = ""

function codesOf(lines: string[]): number[] {
  const consumer = [
    'import { defineObjectForm, type ObjectForms } from "simetra/ui/model"',
    'import type { Catalogs, Documents } from "./entities"',
    ...lines,
  ].join("\n")
  const root = join(DIR, "consumer.ts")
  return typeDiagnostics(
    new Map([
      [join(DIR, "entities.d.ts"), entities],
      [root, consumer],
    ]),
    root
  ).map((d) => d.code)
}

const form = (body: string, entity = "Documents.Invoice") =>
  `export const form = defineObjectForm<${entity}>({ ${body} })`

const NOT_ASSIGNABLE = 2322
const ARGUMENT_NOT_ASSIGNABLE = 2345

// Кожна перевірка типів — справжня програма TypeScript (секунди з кешем lib).
describe("object form types", { timeout: 30_000 }, () => {
  beforeAll(async () => {
    entities = await entitiesFile()
    codesOf([])
  }, 60_000)

  it("a handler over the generated entity type typechecks", () => {
    expect(
      codesOf([
        form(`change({ change, draft }) {
          if (change.type === "rebase") return
          if (change.type === "field") {
            if (draft.get(change.field) === "") draft.set(change.field, null)
            return
          }
          if (change.type === "cell" && change.attribute === "quantity") {
            const row = change.rowId
            for (const line of draft.lines(change.section)) {
              if (line.id !== row) continue
              const quantity: number | null | undefined = line.get("quantity")
              if (quantity != null) line.set("amount", String(quantity))
            }
          }
          let total = 0
          for (const line of draft.lines("lines")) {
            total += Number(line.get("amount") ?? 0)
          }
          draft.set("total", String(total))
        }`),
        // Стерта форма вкладається в мапу генерованої реєстрації.
        "export const forms: ObjectForms = {",
        '  "Document.Invoice": () => Promise.resolve({ default: form }),',
        "}",
      ])
    ).toEqual([])
  })

  it("an entity without tabular sections typechecks", () => {
    expect(
      codesOf([
        form(
          `change({ change, draft }) {
            if (change.type === "field") draft.set("vip", draft.get("vip") ?? true)
          }`,
          "Catalogs.Party"
        ),
      ])
    ).toEqual([])
  })

  it.each([
    ["an unknown field", 'draft.get("nope")'],
    ["an unknown section", 'draft.lines("nope")'],
    ["an unknown line attribute", 'draft.lines("lines")[0]!.get("nope")'],
    ["the sections as a field", 'draft.get("tabularSections")'],
  ])("refuses %s", (_, statement) => {
    expect(codesOf([form(`change({ draft }) { ${statement} }`)])).toEqual([
      ARGUMENT_NOT_ASSIGNABLE,
    ])
  })

  it("refuses a value of another type", () => {
    expect(
      codesOf([form('change({ draft }) { draft.set("total", true) }')])
    ).toEqual([ARGUMENT_NOT_ASSIGNABLE])
  })

  it.each([
    ["an async method", "async change() {}"],
    ["an async function", "change: async () => {}"],
    ["a promise", "change: () => Promise.resolve()"],
  ])("refuses %s as the handler", (_, body) => {
    expect(codesOf([form(body)])).toEqual([NOT_ASSIGNABLE])
  })

  it("has no key besides change", () => {
    expect(codesOf([form("change() {}, fieldStates() {}")])).toEqual([2353])
  })
})
