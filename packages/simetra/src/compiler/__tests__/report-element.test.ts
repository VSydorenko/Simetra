import { describe, expect, it } from "vitest"
import {
  applyChanges,
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  renameElement,
} from "simetra/compiler"
import {
  reportFieldColumns,
  reportSettingsRefusals,
  reportVariantSettings,
} from "simetra/model"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { PATH_FIELD, reportPathFiles } from "./fixtures/report-path"
import { uuid } from "./helpers"

// Елемент `report` форми: імена стають `id`, а поле мусить називати запис форми.
// Звіт повної фікстури: без функцій прав каталог звітів не має.

const ITEM = "catalogs/Item/Item.meta.json"
const LABEL = "catalogs/Label/Label.meta.json"
const REPORT = "reports/StockFlow/StockFlow.meta.json"

type Json = Record<string, unknown>
interface Named {
  id: string
  name: string
}

/** Повна фікстура, де форма `file` закінчується звітом про залишки. */
function files(element: Json, file = ITEM, found = kitchenSink()) {
  const object = JSON.parse(found.get(file)!) as {
    attributes?: { name: string; required?: boolean }[]
  }
  const elements = [
    { type: "field", attribute: "description" },
    ...(object.attributes ?? [])
      .filter(({ required }) => required === true)
      .map(({ name }) => ({ type: "field", attribute: name })),
    {
      ...{ type: "report", id: uuid(701_000), field: "item" },
      report: { kind: "Report", name: "StockFlow" },
      ...element,
    },
  ]
  found.set(
    file,
    JSON.stringify({ ...object, presentation: { form: { elements } } })
  )
  return found
}

const errors = (diagnostics: readonly { severity: string }[]) =>
  diagnostics.filter(({ severity }) => severity === "error")
/** Відмови самого елемента: решта форми тут не предмет. */
const refusals = async (element: Json, file?: string) =>
  errors((await compile(files(element, file))).diagnostics) as unknown[]

describe("a report on the form of an object", () => {
  it("goes to the client by ids", async () => {
    const title = { en: "Stock here" }
    const found = files({ variant: "range", title })
    const { model, diagnostics } = await compile(found)
    expect(errors(diagnostics)).toEqual([])
    const client = buildClientCatalog(buildRuntimeCatalog(model!), model!)
    const { id: item } = JSON.parse(found.get(ITEM)!) as Named
    const declared = JSON.parse(found.get(REPORT)!) as Named & {
      fields: Named[]
      variants: Named[]
    }
    const idOf = (list: Named[], name: string) =>
      list.find((one) => one.name === name)!.id
    const { form } = client.interface!.objects.find(({ id }) => id === item)!
    expect(form.elements.at(-1)).toEqual({
      ...{ type: "report", id: uuid(701_000), title, movable: true },
      report: declared.id,
      field: idOf(declared.fields, "item"),
      variant: idOf(declared.variants, "range"),
    })
  })

  it.each([
    ["an unknown field", { field: "shop" }, "report.name-unknown", "field"],
    ["an unknown variant", { variant: "x" }, "report.name-unknown", "variant"],
    [
      "what is not a report",
      { report: { kind: "Catalog", name: "Item" } },
      "interface.target-kind",
      "report",
    ],
  ])("refuses %s", async (_, element, code, key) => {
    expect(await refusals(element)).toMatchObject([
      { code, file: ITEM, pointer: expect.stringContaining(`/${key}`) },
    ])
  })

  // Закріпити можна лише посилання на об'єкт цієї форми.
  it.each([
    ["the carrier of the scope", ITEM, "company", "item"],
    ["a reference to another object", LABEL, "item", ""],
  ])("refuses %s and names what fits", async (_, file, field, fields) => {
    expect(await refusals({ field }, file)).toMatchObject([
      {
        ...{ code: "form.report-field-target", file },
        pointer: expect.stringMatching(/\/field$/),
        params: { report: "StockFlow", field, fields },
      },
    ])
  })

  // Мутація: звірено вимір, а не реквізит, який поле бере.
  describe("with a field through a reference", () => {
    const ORG = "catalogs/Organization/Organization.meta.json"
    const through = (attribute: string, file: string) =>
      compile(
        files({ field: "through" }, file, reportPathFiles(["item", attribute]))
      )

    it.each([
      ["the group of an item on the item", "parent", ITEM],
      ["the organization of an item on the organization", "itemOrg", ORG],
    ])("%s: the card holds the field to its record", async (_, name, file) => {
      const { model, diagnostics } = await through(name, file)
      expect(errors(diagnostics)).toEqual([])
      const client = buildClientCatalog(buildRuntimeCatalog(model!), model!)
      const { id } = JSON.parse(kitchenSink().get(file)!) as Named
      const { form } = client.interface!.objects.find((o) => o.id === id)!
      const element = form.elements.at(-1)!
      if (element.type !== "report") throw new Error("not a report")
      expect(element.field).toBe(PATH_FIELD)
      // Те, що картка кладе у відбір (`ui/card/card-report.ts`): `id` запису.
      const report = client.reports!.find((r) => r.id === element.report)!
      const columns = reportFieldColumns(
        report,
        client.registers!.find((r) => r.id === report.sources[0]!.register)!,
        client.objects
      )
      expect(columns.get(element.field)!.ref!.object).toBe(id)
      const where = {
        ...{ attribute: element.field, op: "eq" as const, value: uuid(1) },
      }
      const settings = {
        ...reportVariantSettings(report.variants[0]!),
        filters: [{ where }],
      }
      expect(
        reportSettingsRefusals(report, settings, {
          ...{ columns, recorderAvailable: true, sortLanguage: "en" },
        })
      ).toEqual([])
    })

    it.each([
      ["a value of an item", "itemSku", ITEM, "item"],
      ["the organization of an item", "itemOrg", ITEM, "item"],
      ["the group of an item", "parent", ORG, ""],
    ])(
      "refuses %s where it is no such record",
      async (_, name, file, fields) => {
        const { diagnostics } = await through(name, file)
        expect(errors(diagnostics)).toMatchObject([
          {
            ...{ code: "form.report-field-target", file },
            params: { field: "through", fields },
          },
        ])
      }
    )
  })

  it("a renamed field is renamed on the form", async () => {
    const before = files({})
    const { diagnostics, changes } = await renameElement(before, {
      target: { kind: "Report", name: "StockFlow", element: ["item"] },
      newName: "product",
    })
    expect(errors(diagnostics)).toEqual([])
    const after = applyChanges(before, changes).get(ITEM)!
    const { presentation } = JSON.parse(after) as {
      presentation: { form: { elements: Json[] } }
    }
    expect(presentation.form.elements.at(-1)!.field).toBe("product")
  })
})
