import {
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
} from "simetra/model"
import {
  OBJECT_ID,
  catalogEntryAttribute,
  catalogEntryRegister,
} from "../../../model/runtime/__tests__/entries"

const id = (n: number) => `00000000-0000-4000-8000-000000000${n}`

const column = (
  id: string,
  name: string,
  over: Partial<CatalogEntryAttribute>
) => catalogEntryAttribute({ id, name, column: name, ...over })

/**
 * Регістр, у який пише `Catalog.Task`: порядок колонок — фізичний, тож показ
 * мусить скласти свій.
 */
function register(
  n: number,
  name: string,
  over: Partial<CatalogEntryRegister>
): CatalogEntryRegister {
  const own = id(n)
  const standard = (
    logicalName: string,
    attribute: Partial<CatalogEntryAttribute>
  ) => column(standardElementId(own, { logicalName }), logicalName, attribute)
  const quantity = column(id(n + 1), "quantity", { type: "Numeric", scale: 3 })
  const goods = column(id(n + 2), "goods", {
    type: "Ref",
    ref: { object: OBJECT_ID, constraint: "goods_fkey" },
  })
  const note = column(id(n + 3), "note", { type: "String" })
  return catalogEntryRegister({
    ...{ id: own, name, kindLabel: name.toLowerCase() },
    fields: [
      { ...quantity, role: "resource" },
      { ...note, role: "attribute" },
      { ...goods, role: "dimension" },
    ],
    movements: {
      columns: [
        standard("period", { type: "DateTime" }),
        standard("recorder", {
          type: "UUID",
          pair: {
            typeColumn: "recorder_type",
            targets: [
              { object: { kind: "Catalog", name: "Task" }, label: "task" },
            ],
          },
        }),
        standard("lineNumber", { type: "Integer" }),
        standard("active", { type: "Boolean" }),
        ...(over.registerType === "Turnover"
          ? []
          : [standard("movementType", { type: "Text" })]),
        column(id(n + 4), "org", { type: "UUID", service: true }),
        ...[quantity, note, goods],
      ],
      key: ["recorder_type", "recorder", "lineNumber"],
    },
    virtualTables: [],
    ...over,
  })
}

export const STOCK = register(410, "Stock", {
  title: { uk: "Залишки товарів", en: "Stock of goods" },
})
export const SALES = register(420, "Sales", { registerType: "Turnover" })
const WRITTEN = register(430, "DocPrices", { registerType: "Turnover" })
/** Підлеглий регістр відомостей: виду руху немає, зріз несе реєстратора. */
export const DOC_PRICES: CatalogEntryRegister = {
  ...WRITTEN,
  kind: "InformationRegister",
  registerType: undefined,
  periodicity: "Recorder",
  virtualTables: [
    {
      kind: "sliceLast",
      parameters: ["at", "recorder", "inclusive"],
      columns: WRITTEN.movements!.columns,
      key: ["org", "goods"],
    },
  ],
}

const PRICES_ID = id(450)
const PRICE_COLUMNS = [
  column(standardElementId(PRICES_ID, { logicalName: "period" }), "period", {
    ...{ type: "DateTime", notNull: true },
  }),
  column(id(451), "goods", {
    type: "Ref",
    ref: { object: OBJECT_ID, constraint: "prices_goods_fkey" },
  }),
  column(id(452), "price", { type: "Numeric", scale: 2 }),
]

/** Незалежний регістр відомостей: ціни товарів за днем. */
export const PRICES = catalogEntryRegister({
  ...{ id: PRICES_ID, kind: "InformationRegister", name: "Prices" },
  ...{ kindLabel: "prices", registerType: undefined, periodicity: "Day" },
  title: { uk: "Ціни", en: "Prices" },
  fields: [
    { ...PRICE_COLUMNS[1]!, role: "dimension" },
    { ...PRICE_COLUMNS[2]!, role: "resource" },
  ],
  movements: undefined,
  records: { columns: PRICE_COLUMNS, key: ["goods", "period"] },
  virtualTables: [
    {
      kind: "sliceLast",
      parameters: ["at"],
      columns: PRICE_COLUMNS,
      key: ["goods"],
    },
  ],
})
