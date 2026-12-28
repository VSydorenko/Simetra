import {
  runtimeCatalogSchema,
  standardElementId,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import {
  SUBJECT,
  attributeOf,
  branch,
  catalog,
  client,
  commandObject,
  sample,
} from "./fixtures"

/*
 * Каталог тестів `fill`: документ із датою, парою, перерахуванням, `BigInt` і
 * ТЧ, довідник із групами, об'єкт без події й корінь скоупу.
 */

const admit = (name: string) => ({ schema: "public", name: `${name}_admit` })

const attribute = (
  name: string,
  type: RuntimeAttribute["type"],
  extra: Partial<RuntimeAttribute> = {}
): RuntimeAttribute => ({
  name,
  column: `${name}_col`,
  pgType: "text",
  castType: "text",
  type,
  required: false,
  insert: true,
  update: true,
  ...extra,
})

const company = client.attributes.find((a) => a.name === "company")!

export const LINES = "00000000-0000-4000-8000-000000000061"

export const order: RuntimeObject = commandObject({
  name: "Order",
  kind: "Document",
  table: "order",
  admit: admit("order"),
  filling: { whenChanged: [{ attribute: "date" }] },
  attributes: [
    company,
    attribute("date", "DateTime", { autotime: true, notNull: true }),
    attribute("price", "Numeric", {
      precision: 12,
      scale: 2,
      notNull: true,
      defaultValue: 0,
    }),
    attribute("total", "BigInt"),
    { ...attributeOf("status"), defaultValue: "Open" },
    SUBJECT,
    attribute("note", "Text", { maxBytes: 20 }),
    attribute("posted", "Boolean", { insert: false, update: false }),
    attribute("secret", "Text", { service: true, defaultValue: "s" }),
  ],
  tabularSections: [
    {
      ...sample.tabularSections[0]!,
      id: LINES,
      table: { schema: "public", name: "order_lines" },
      attributes: [
        attribute("qty", "Integer"),
        attribute("cost", "Numeric", { precision: 12, scale: 2 }),
      ],
    },
  ],
})

const FOLDERS_ID = "00000000-0000-4000-8000-000000000062"
export const goods: RuntimeObject = commandObject({
  id: FOLDERS_ID,
  name: "Goods",
  table: "goods",
  admit: admit("goods"),
  filling: {},
  scopeKindId: undefined,
  scopeColumn: undefined,
  attributes: [
    attribute("code", "String", { defaultValue: "new" }),
    attribute("isFolder", "Boolean", {
      id: standardElementId(FOLDERS_ID, { logicalName: "isFolder" }),
      update: false,
    }),
  ],
})

/** Об'єкт без події: допуск є, хука немає. */
export const plain: RuntimeObject = commandObject({
  name: "Plain",
  table: "plain",
  admit: admit("plain"),
  scopeKindId: undefined,
  scopeColumn: undefined,
  attributes: [attribute("code", "String", { defaultValue: "new" })],
})

/** Корінь скоупу з ТЧ. */
export const root: RuntimeObject = {
  ...branch,
  admit: admit("branch"),
  filling: {},
}

export const fillCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...catalog,
  objects: [order, goods, plain, root],
})
