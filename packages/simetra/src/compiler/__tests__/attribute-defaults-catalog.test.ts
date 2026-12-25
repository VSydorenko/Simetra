import { beforeAll, describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  type CompiledModel,
} from "simetra/compiler"
import {
  LOGICAL_TYPES,
  attributeDefaults,
  attributeSchema,
  encodeItemValue,
  sameFieldValue,
  type CatalogEntry,
} from "simetra/model"
import {
  PROJECT_CATALOG_FILE,
  STATUS_FILE,
  compileRights,
  policyDomain,
  statusEnumeration,
} from "./fixtures/rights"
import { expectClean, uuid } from "./helpers"

/*
 * Типове значення, яке дає форма, проти того, що поставила б база: метадані →
 * `DEFAULT` генератора й клієнтський каталог. `stored` — літерал: як
 * клієнт прочитає значення, яке Postgres збереже за цим `DEFAULT`.
 */
interface Case {
  readonly of: Readonly<Record<string, unknown>> & { readonly type: string }
  readonly sql: string
  readonly stored: unknown
}
const numeric = { type: "Numeric", precision: 30, scale: 10 }
const UPPER = "00000000-0000-4000-8000-0000000000AB"
const SCALARS: readonly Case[] = [
  { of: { ...numeric, defaultValue: 0 }, sql: "0", stored: "0.0000000000" },
  { of: { ...numeric, defaultValue: -0 }, sql: "0", stored: "0.0000000000" },
  { of: { ...numeric, defaultValue: 1 }, sql: "1", stored: "1.0000000000" },
  {
    of: { ...numeric, defaultValue: 1e-7 },
    sql: "1e-7",
    stored: "0.0000001000",
  },
  {
    of: { ...numeric, defaultValue: -12.5 },
    sql: "-12.5",
    stored: "-12.5000000000",
  },
  {
    of: { ...numeric, defaultValue: "+7.50" },
    sql: "'+7.50'",
    stored: "7.5000000000",
  },
  {
    of: { type: "Numeric", defaultValue: 1e21 },
    sql: "1e+21",
    stored: "1000000000000000000000",
  },
  { of: { type: "BigInt", defaultValue: 0 }, sql: "0", stored: 0n },
  { of: { type: "BigInt", defaultValue: -3 }, sql: "-3", stored: -3n },
  {
    of: { type: "BigInt", defaultValue: 9007199254740991 },
    sql: "9007199254740991",
    stored: 9007199254740991n,
  },
  {
    of: { type: "BigInt", defaultValue: "9223372036854775807" },
    sql: "'9223372036854775807'",
    stored: 9223372036854775807n,
  },
  { of: { type: "Integer", defaultValue: -5 }, sql: "-5", stored: -5 },
  { of: { type: "SmallInt", defaultValue: 0 }, sql: "0", stored: 0 },
  { of: { type: "Boolean", defaultValue: false }, sql: "false", stored: false },
  {
    of: { type: "String", length: 10, defaultValue: "it's" },
    sql: "'it''s'",
    stored: "it's",
  },
  { of: { type: "Text", defaultValue: "7" }, sql: "'7'", stored: "7" },
  {
    of: { type: "Date", defaultValue: "2026-10-01" },
    sql: "'2026-10-01'",
    stored: "2026-10-01",
  },
  {
    of: { type: "DateTime", defaultValue: "2026-10-01T02:00:00+02:00" },
    sql: "'2026-10-01T02:00:00+02:00'",
    stored: "2026-10-01T00:00:00.000000Z",
  },
  {
    of: { type: "UUID", defaultValue: UPPER },
    sql: `'${UPPER}'`,
    stored: UPPER.toLowerCase(),
  },
  {
    // У метаданих і формі — логічне ім'я, у колонці — мітка.
    of: {
      type: "Ref",
      ref: { kind: "Enumeration", name: "Status" },
      defaultValue: "Open",
    },
    sql: "'open'",
    stored: "Open",
  },
  {
    of: { type: "Json", defaultValue: { empty: "object" } },
    sql: "'{}'::jsonb",
    stored: {},
  },
  {
    of: { type: "Json", defaultValue: { empty: "array" } },
    sql: "'[]'::jsonb",
    stored: [],
  },
]

const parameters = (type: string) => ({
  ...(type === "String" ? { length: 5 } : {}),
  ...(type === "Ref" ? { ref: { kind: "Enumeration", name: "Status" } } : {}),
})
const element = (of: object) => ({
  id: uuid(7900),
  name: "a",
  physicalName: "a",
  ...of,
})
const accepts = (of: object) => attributeSchema.safeParse(element(of)).success
/** Типи, чий масив схема приймає з порожнім типовим. */
const ARRAYS: readonly Case[] = LOGICAL_TYPES.map((type) => ({
  type,
  ...parameters(type),
  array: true,
  defaultValue: { empty: true },
}))
  .filter(accepts)
  .map((of) => ({ of, sql: "'{}'", stored: [] }))
/** Форма не дає: кодек не бере жодного масиву пар, типове ставить база. */
const NOT_GIVEN: Case = {
  of: {
    type: "Ref",
    array: true,
    allowedTypes: [
      { kind: "Catalog", name: "Region" },
      { kind: "Catalog", name: "TaskComment" },
    ],
    defaultValue: { empty: true },
  },
  sql: "'{}'",
  stored: undefined,
}
const CASES = [...SCALARS, ...ARRAYS, NOT_GIVEN]

const attributes = (from: number, prefix: string) =>
  CASES.map(({ of }, i) => ({
    ...of,
    id: uuid(from + i),
    name: `${prefix}${i}`,
    physicalName: `${prefix}_${i}`,
  }))

let model: CompiledModel
let entry: CatalogEntry
beforeAll(async () => {
  const result = await compileRights(
    policyDomain({
      [STATUS_FILE]: statusEnumeration(),
      [PROJECT_CATALOG_FILE]: {
        attributes: attributes(7900, "h"),
        tabularSections: [
          {
            id: uuid(7899),
            name: "lines",
            physicalName: "project_lines",
            attributes: attributes(8000, "l"),
          },
        ],
      },
    })
  )
  expectClean(result)
  model = result.model!
  entry = buildClientCatalog(buildRuntimeCatalog(model), model).objects.find(
    (o) => o.name === "Project"
  )!
})

describe("a default value of the form against the DEFAULT of the column", () => {
  // Без цього новий тип із типовим значенням мовчки лишився б поза таблицею.
  it("the table has every type the schema takes a default of", () => {
    const literals = [1, true, "a", "2026-10-01", "2026-10-01T00:00:00Z", UPPER]
    const taken = LOGICAL_TYPES.filter((type) =>
      [
        ...literals,
        ...[true, "object", "array"].map((empty) => ({ empty })),
      ].some((defaultValue) =>
        accepts({ type, ...parameters(type), defaultValue })
      )
    )
    expect(new Set(SCALARS.map(({ of }) => of.type))).toEqual(new Set(taken))
    expect(ARRAYS.length).toBeGreaterThan(0)
  })

  it.each(
    CASES.flatMap(({ of, sql, stored }, i) =>
      [
        ["header", "h", "project"],
        ["line", "l", "project_lines"],
      ].map(
        ([where, prefix, table]) =>
          [
            `${where}: ${JSON.stringify(of)}`,
            {
              name: `${prefix}${i}`,
              column: `${prefix}_${i}`,
              table,
              sql,
              stored,
            },
          ] as const
      )
    )
  )("%s", (_, { name, column, table, sql, stored }) => {
    expect(
      model.physical.tables
        .find((t) => t.name === table)!
        .columns.find((c) => c.name === column || c.name === `${column}_id`)!
        .default
    ).toBe(sql)
    const owner =
      table === "project"
        ? entry
        : entry.tabularSections.find((s) => s.name === "lines")!
    const attribute = owner.attributes.find((a) => a.name === name)!
    const defaults = attributeDefaults(owner.attributes)
    if (stored === undefined) {
      expect(attribute).toMatchObject({
        insert: true,
        defaultValue: { empty: true },
      })
      expect(defaults).not.toHaveProperty(name)
      return
    }
    const value = defaults[name]
    expect(encodeItemValue(attribute, value, name, "attribute")).toHaveProperty(
      "value"
    )
    expect(sameFieldValue(attribute, value, stored)).toBe(true)
  })
})
