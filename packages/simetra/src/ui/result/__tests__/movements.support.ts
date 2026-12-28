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
/** Підлеглий регістр відомостей: виду руху в нього немає. */
export const PRICES = {
  ...register(430, "Prices", { registerType: "Turnover" }),
  kind: "InformationRegister" as const,
  registerType: undefined,
}
