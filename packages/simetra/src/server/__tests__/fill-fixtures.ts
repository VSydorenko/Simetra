import {
  runtimeCatalogSchema,
  standardElementId,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import type { Answer } from "./fake-database"
import {
  COMPANY,
  ID,
  OTHER,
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
  // Джерелом заповнення замовлення оголошує лише «Просте»
  objects: [{ ...order, basedOn: [plain.id] }, goods, plain, root],
})

/** Ключ першого рядка ТЧ збереженого документа. */
export const ROW = "77777777-7777-4777-8777-777777777777"

/** Рядок бази документа: момент із зсувом і цілі текстом, як їх дає ядро. */
const STORED = {
  id: ID,
  version: 3,
  company_id: COMPANY,
  date_col: "2026-05-01T12:00:00+00:00",
  price_col: "10.00",
  total_col: "9007199254740993",
  status_col: "closed",
  subject_type: "region",
  subject_col: OTHER,
  note_col: "old",
  posted_col: true,
  secret_col: "s",
}
const storedLines = [
  { id: ROW, parent_id: ID, line_number: 1, qty_col: 2, cost_col: "5.00" },
  { id: OTHER, parent_id: ID, line_number: 2, qty_col: 7, cost_col: null },
]
/** Відповідь бази на читання збереженого рядка об'єкта каталогу. */
export const storedAnswer = (text: string): Answer | undefined =>
  text.includes('"public"."order" t')
    ? {
        rows: [
          {
            row: JSON.stringify(STORED),
            tabular: JSON.stringify({ order_lines: storedLines }),
          },
        ],
      }
    : text.includes('"public"."goods" t')
      ? {
          rows: [
            {
              row: JSON.stringify({
                id: ID,
                version: 1,
                code_col: "F",
                isFolder_col: true,
              }),
            },
          ],
        }
      : text.includes('"public"."branch" t')
        ? {
            rows: [
              {
                row: JSON.stringify({ id: ID, version: 1, code: "B" }),
                tabular: JSON.stringify({ sample_lines: [] }),
              },
            ],
          }
        : undefined
