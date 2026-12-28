import {
  catalogIndex,
  filterCollator,
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type CatalogEntryReport,
  type CatalogIndex,
  type ReportCell,
  type ReportKeyPart,
  type ReportResultPart,
} from "simetra/model"
import {
  RECORDER_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogEntryRegister,
  withPeriods,
} from "../../../model/runtime/__tests__/entries"
import { OBJECTS } from "../../../data/store/__tests__/core-support"
import { named } from "../../../data/store/__tests__/result-support"
import type { PartSettings, SheetContext } from "../sheet-part"

/*
 * Підставні результати звіту «Продажі»: клієнт, товар і склад; кількість і сума.
 * Дерево рахує сам приклад, тож підсумки сходяться, як у відповіді сервера.
 */

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
export const CLIENT = id(11)
export const PRODUCT = id(12)
export const STORE = id(13)
export const QUANTITY = id(21)
export const SUM = id(22)
const PRICE = id(23)
const RESOURCE = { quantity: id(31), sum: id(32) }

const base = catalogEntryRegister()
const COLUMNS = [
  catalogEntryAttribute({ name: "client", type: "Ref" }),
  catalogEntryAttribute({ name: "product", type: "Ref" }),
  catalogEntryAttribute({ name: "store", type: "String" }),
  catalogEntryAttribute({
    ...{ name: "quantity", type: "Numeric", scale: 3 },
    id: RESOURCE.quantity,
  }),
  catalogEntryAttribute({
    ...{ name: "sum", type: "Numeric", scale: 2 },
    id: RESOURCE.sum,
  }),
]
/** Регістр приклада з цими колонками. */
export const registerOf = (columns: CatalogEntryAttribute[]) =>
  withPeriods({ ...base, movements: { ...base.movements!, columns } })
const register = registerOf(COLUMNS)

const field = (of: string, name: string, title: string) => ({
  ...{ id: of, name, title: { en: title } },
  from: [{ source: id(2), attribute: name }],
})
export const REPORT: CatalogEntryReport = {
  ...{ id: id(1), name: "Sales", kindLabel: "sales_report" },
  readHash: "a".repeat(64),
  quickSettings: "panel",
  sources: [{ id: id(2), name: "sales", register: register.id }],
  fields: [
    field(CLIENT, "client", "Client"),
    field(PRODUCT, "product", "Product"),
    field(STORE, "store", "Store"),
  ],
  measures: [
    ...(["quantity", "sum"] as const).map((name) => ({
      ...{ id: name === "sum" ? SUM : QUANTITY, name, source: id(2) },
      ...{ title: { en: name === "sum" ? "Sum" : "Quantity" } },
      ...{ resource: RESOURCE[name], value: "turnover" },
    })),
    {
      ...{ id: PRICE, name: "price", title: { en: "Price" }, scale: 2 },
      formula: { type: "number", value: "1" },
    },
  ],
  variants: [],
}

/** Довідник із представленням: лише такий запис форма вміє вибрати. */
export const TARGET = catalogEntry({
  ...{ id: id(43), kind: "Catalog", name: "Buyer", kindLabel: "buyer" },
  presentation: { attribute: "title" },
})
export const RUNTIME_OBJECTS = [
  TARGET,
  ...OBJECTS,
  catalogEntry({
    ...{ id: RECORDER_ID, kind: "Document", name: "Doc", kindLabel: "doc" },
  }),
]
/**
 * Прикладу аркуша бракує колонок, без яких рантайм каталогу не прийме; поля звіту
 * рантайм судить за справжніми.
 */
export const runtimeRegister = (
  sheet: CatalogEntryRegister
): CatalogEntryRegister => {
  const base = named.movements!
  const own = sheet
    .movements!.columns.filter(
      ({ name }) => !base.columns.some((one) => one.name === name)
    )
    .map((one) => ({ ...one, column: one.name }))
  return withPeriods({
    ...named,
    movements: { ...base, columns: [...base.columns, ...own] },
  })
}

const presentation = { attribute: "title" }
export const catalog: CatalogIndex = catalogIndex(
  [
    catalogEntry({ id: id(41), kind: "Catalog", name: "Client", presentation }),
    catalogEntry({
      id: id(42),
      kind: "Catalog",
      name: "Product",
      presentation,
    }),
    catalogEntry({ id: id(44), kind: "Document", name: "Sale" }),
  ],
  [register]
)

export const context = (over: Partial<SheetContext> = {}): SheetContext => ({
  ...{ report: REPORT, catalog, format: [] },
  view: { layout: "steps", total: "bottom" },
  collator: filterCollator("en"),
  options: { locale: "en", timezone: "Europe/Kyiv" },
  title: ({ title, name }) => title?.en ?? name,
  recordName: ({ entry, key, presentation, date, ofPair }) =>
    [ofPair ? entry.name : "", presentation ?? key, date ?? ""]
      .filter((one) => one !== "")
      .join(" "),
  ...over,
})

/** Продаж: клієнт, товар, склад, кількість; сума — кількість × 10. */
export type Sale = readonly [string, string, string, number]
export const SALES: readonly Sale[] = [
  ["Master", "Anchor", "North", 40],
  ["Master", "Anchor", "South", 125],
  ["Master", "Bolt", "South", 15],
  ["Vector", "Anchor", "North", 15],
  ["Vector", "Bolt", "North", 1240],
]

type Field = string
const PLACE: Readonly<Record<Field, 0 | 1 | 2>> = {
  ...{ [CLIENT]: 0, [PRODUCT]: 1, [STORE]: 2 },
}
const KIND: Partial<Record<string, string>> = {
  [CLIENT]: "Client",
  [PRODUCT]: "Product",
}

export function keyPart(of: Field, name: string): ReportKeyPart {
  const kind = KIND[of]
  if (kind === undefined)
    return { field: of, value: { type: "value", value: name } }
  // Однакове ім'я — той самий запис: ключ виводиться з літер.
  const code = [...name].reduce((sum, c) => sum * 31 + c.codePointAt(0)!, 7)
  return {
    field: of,
    value: {
      ...{ type: "ref", id: id(code % 1e11), presentation: name },
      ref: { kind: "Catalog", name: kind },
    },
  }
}

const MEASURE: Record<string, (sales: readonly Sale[]) => ReportCell> = {
  [QUANTITY]: (sales) => ({
    value: `${sales.reduce((all, [, , , n]) => all + n, 0)}.000`,
  }),
  [SUM]: (sales) => ({
    value: `${sales.reduce((all, [, , , n]) => all + n, 0) * 10}.00`,
  }),
  [PRICE]: () => ({ value: "10.00" }),
}
export { PRICE }
export const PERIOD = standardElementId(REPORT.id, { logicalName: "period" })
export const RECORDER = standardElementId(REPORT.id, {
  logicalName: "recorder",
})

interface Node {
  readonly key: ReportKeyPart[]
  readonly sales: readonly Sale[]
}
/** Дерево плоско: батько перед дітьми, підсумок перший — як віддає сервер. */
function tree(fields: readonly Field[], sales: readonly Sale[]): Node[] {
  const under = (node: Node, level: number): Node[] => {
    const of = fields[level]
    if (of === undefined) return [node]
    const names = [...new Set(node.sales.map((sale) => sale[PLACE[of]!]))]
    return [
      node,
      ...names.flatMap((name) =>
        under(
          {
            key: [...node.key, keyPart(of, String(name))],
            sales: node.sales.filter((sale) => sale[PLACE[of]!] === name),
          },
          level + 1
        )
      ),
    ]
  }
  return under({ key: [], sales }, 0)
}

/** The settings and the result of one part, as the server would answer. */
export function part(
  rows: readonly (readonly Field[])[],
  cols: readonly (readonly Field[])[] = [],
  measures: string[] = [QUANTITY, SUM],
  sales: readonly Sale[] = SALES
): { settings: PartSettings; result: ReportResultPart } {
  const blocksOf = (blocks: readonly (readonly Field[])[]) =>
    blocks.map((fields) => ({ groups: fields.map((of) => ({ field: of })) }))
  const heads = (cols.length === 0 ? [[]] : cols).flatMap((fields, block) =>
    tree(fields, sales).map((node) => ({ ...node, block }))
  )
  const columns = heads.flatMap(({ key, block, sales: under }) =>
    measures.map((measure) => ({ key, block, measure, under: new Set(under) }))
  )
  return {
    settings: {
      rows: blocksOf(rows),
      ...(cols.length === 0 ? {} : { cols: blocksOf(cols) }),
      measures,
    },
    result: {
      columns: columns.map(({ key, block, measure }, i) => ({
        ...{ id: `c${i}`, measure, block, path: key },
      })),
      rows: rows.flatMap((fields, block) =>
        tree(fields, sales).map((node) => ({
          ...{ block, level: node.key.length, key: node.key },
          cells: columns.map(({ measure, under }): ReportCell => {
            const both = node.sales.filter((sale) => under.has(sale))
            return both.length === 0 && under.size > 0
              ? { missing: "none" }
              : MEASURE[measure]!(both)
          }),
        }))
      ),
    },
  }
}
