import {
  catalogIndex,
  filterCollator,
  reportNodeFields,
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type CatalogEntryReport,
  type CatalogIndex,
  type ReportCell,
  type ReportKeyPart,
  type ReportNode,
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
import { nested } from "../../../model/__tests__/report-tree"
import type { PartSettings, SheetContext } from "../sheet-part"

/*
 * Підставні результати звіту «Продажі»: клієнт, товар і склад; кількість і сума.
 * Дерево рахує сам приклад, тож підсумки сходяться, як у відповіді сервера.
 */

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
export const CLIENT = id(11)
export const PRODUCT = id(12)
export const STORE = id(13)
/** The dimension that refers to {@link TARGET}, and the title there. */
export const BUYER = id(45)
export const BUYER_TITLE = id(111)
export const QUANTITY = id(21)
export const SUM = id(22)
const PRICE = id(23)
const RESOURCE = { quantity: id(31), sum: id(32) }

const base = catalogEntryRegister()
const COLUMNS = [
  catalogEntryAttribute({ id: id(51), name: "client", type: "Ref" }),
  catalogEntryAttribute({ id: id(52), name: "product", type: "Ref" }),
  catalogEntryAttribute({ id: id(53), name: "store", type: "String" }),
  // Лише для шляхів через посилання: рядків за ним приклад не має.
  catalogEntryAttribute({
    ...{ id: BUYER, name: "buyer", type: "Ref", column: "buyer" },
    ref: { object: id(43), constraint: "buyer" },
  }),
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
  withPeriods({
    ...base,
    movements: { ...base.movements!, columns },
    // Виміри, з яких людина складає звіт; показники — ресурси.
    fields: columns.map((one) => ({
      ...one,
      role: one.type === "Numeric" ? "resource" : "dimension",
    })),
  })
const register = registerOf(COLUMNS)

const field = (of: string, name: string, title: string) => ({
  ...{ id: of, name, title: { en: title } },
  from: [
    {
      ...{ source: id(2), attribute: name },
      dimension: COLUMNS.find((one) => one.name === name)!.id!,
    },
  ],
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
    fields: [...named.fields, ...sheet.fields.filter(({ id }) => id === BUYER)],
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

interface Line {
  readonly node: readonly number[]
  readonly key: ReportKeyPart[]
  readonly sales: readonly Sale[]
}
/** Обхід дерева: батько перед дітьми, підсумок перший — як віддає сервер. */
function linesOf(nodes: readonly ReportNode[], sales: readonly Sale[]): Line[] {
  const under = (line: Line, inside: readonly ReportNode[]): Line[] => [
    line,
    ...inside.flatMap((one, i) => {
      const fields = reportNodeFields(one).map(({ field: of }) => of)
      const namesOf = (sale: Sale) => fields.map((of) => sale[PLACE[of]!])
      const textOf = (sale: Sale) => JSON.stringify(namesOf(sale))
      return [...new Set(line.sales.map(textOf))].flatMap((text) => {
        const sales = line.sales.filter((sale) => textOf(sale) === text)
        const own = namesOf(sales[0]!).map((name, n) =>
          keyPart(fields[n]!, name)
        )
        return under(
          { node: [...line.node, i], key: [...line.key, ...own], sales },
          one.rows ?? []
        )
      })
    }),
  ]
  return under({ node: [], key: [], sales }, nodes)
}

/** Гілка — поля одне в одному; дерево із сусідами — вузлами. */
type Side = readonly (readonly Field[] | ReportNode)[]
const treeOf = (side: Side): ReportNode[] =>
  side.flatMap((one) =>
    "field" in one ? [one] : nested(...one.map((field) => ({ field })))
  )

/** The settings and the result of one part, as the server would answer. */
export function part(
  rowSide: Side,
  colSide: Side = [],
  measures: string[] = [QUANTITY, SUM],
  sales: readonly Sale[] = SALES
): { settings: PartSettings; result: ReportResultPart } {
  const [rows, cols] = [treeOf(rowSide), treeOf(colSide)]
  const valuesOf = (key: readonly ReportKeyPart[]) =>
    key.map(({ value }) => value)
  const columns = linesOf(cols, sales).flatMap(({ node, key, sales: under }) =>
    measures.map((measure) => ({ node, key, measure, under: new Set(under) }))
  )
  return {
    settings: {
      ...{ rows, ...(cols.length === 0 ? {} : { cols }) },
      measures,
    },
    result: {
      columns: columns.map(({ node, key, measure }, i) => ({
        ...{ id: `c${i}`, measure, node: [...node], path: valuesOf(key) },
      })),
      rows: linesOf(rows, sales).map((line) => ({
        ...{ node: [...line.node], key: valuesOf(line.key) },
        cells: columns.map(({ measure, under }): ReportCell => {
          const both = line.sales.filter((sale) => under.has(sale))
          return both.length === 0 && under.size > 0
            ? { missing: "none" }
            : MEASURE[measure]!(both)
        }),
      })),
    },
  }
}
