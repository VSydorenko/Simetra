import { beforeAll, expect, it } from "vitest"
import { compile, loadSqlParser, type SqlParser } from "simetra/compiler"
import {
  catalogFromSnapshot,
  type CatalogModel,
  type CatalogTable,
  type PhysicalSnapshot,
  type PhysicalTable,
} from "simetra/model"
import {
  judgeGroupRules,
  type EquivalenceObject,
  type GroupRule,
  type KeyFacts,
  type LostRule,
  type UniqueExit,
} from "simetra/schema"
import {
  attribute,
  catalog,
  metaFiles,
  organization,
  project,
  scopedProject,
} from "../../../compiler/__tests__/helpers"

type Json = Record<string, unknown>

/**
 * Порада рядка про унікальність на справжніх таблицях компілятора (спека
 * промоції §8.1): `exit` першого плану стає метаданими, і другий план або рядка
 * вже не має, або лишає його — рівно так, як каже порада. Походження колонок і
 * форму ключа дає `compile`, а не тест.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const DEFAULT = 'pg_catalog."default"'
/** Старі колонки й нові, які беруть їх голими. */
const TAKEN = {
  code: "sku",
  kind: "variant",
  org: "org_id",
  owner: "owner_id",
  parent: "parent_id",
} as const
type Old = keyof typeof TAKEN
const typeOf = (column: string) =>
  ["code", "kind", "sku", "variant"].includes(column) ? "text" : "uuid"

const facts = (
  keys: { column?: string; expression?: string }[],
  rest: Partial<KeyFacts>
): KeyFacts => ({
  type: "u",
  definition: "UNIQUE",
  columns: keys.flatMap((k) => k.column ?? []),
  keys: keys.map((k) => {
    const text = k.column === undefined || typeOf(k.column) === "text"
    return {
      column: k.column ?? null,
      opclass: `pg_catalog.${text ? "text" : "uuid"}_ops`,
      collation: text ? DEFAULT : null,
    }
  }),
  unique: true,
  nullsNotDistinct: false,
  predicate: null,
  deferrable: false,
  deferred: false,
  valid: true,
  ready: true,
  ...rest,
})
const rule = (table: string, name: string, f: KeyFacts) =>
  ({
    schema: "public",
    table,
    name,
    toSchema: null,
    toTable: null,
    onPrimaryKey: null,
    kind: f.type === "i" ? "index" : "constraint",
    facts: f,
  }) as GroupRule
const indexObject = (
  name: string,
  keys: string[],
  where: string | null
): EquivalenceObject => ({
  kind: "index",
  schema: "public",
  table: "good",
  name,
  key: JSON.stringify(["btree", true, false, 1, keys, [], [], [], [], where]),
  valid: true,
})
/** Друк колонки ключа чи виразу так, як його дає Postgres. */
const printed = (k: { column?: string; expression?: string }) =>
  k.column ?? k.expression!

/** `lower` — останній ключ старого правила стоїть під `lower()`. */
interface Case {
  keys: Old[]
  lower?: true
}
function lostOn(physical: PhysicalSnapshot, o: Case): LostRule[] {
  const good = physical.tables.find(
    (t): t is PhysicalTable => t.name === "good"
  )!
  const now = new Set(good.columns.map((c) => c.name))
  const old = (Object.keys(TAKEN) as Old[]).filter((c) => now.has(TAKEN[c]))
  const source: CatalogTable = {
    schema: "public",
    name: "goods",
    rowLevelSecurity: "off",
    columns: old.map((name) => ({ name, type: typeOf(name), notNull: false })),
    uniques: [],
    checks: [],
    foreignKeys: [],
    indexes: [],
  }
  const was = o.keys.map((column, i) =>
    o.lower === true && i === o.keys.length - 1
      ? { expression: `lower(${column})` }
      : { column }
  )
  const replay = was.map((k) =>
    k.column === undefined ? `lower(${TAKEN.code})` : TAKEN[k.column]
  )
  const indexes = good.indexes.filter((i) => i.unique)
  const desired: CatalogModel = { ...catalogFromSnapshot(physical), units: [] }
  return judgeGroupRules({
    move: {
      tables: [
        {
          id: "o1",
          schema: "public",
          from: "goods",
          to: "good",
          primaryKey: { from: "goods_pkey", to: "good_pkey" },
          key: [],
          kept: old.map((from) => ({ from, to: TAKEN[from] })),
          deferred: [],
          computed: [],
          joins: [],
        },
      ],
    },
    rules: [
      rule(
        "goods",
        "k",
        facts(was, {
          type: "i",
          columns: o.keys,
          definition: `CREATE UNIQUE INDEX k ON public.goods USING btree (${was.map(printed).join(", ")})`,
        })
      ),
    ],
    columns: new Map(
      old.map((name) => [JSON.stringify(["public", "goods", name]), {}])
    ),
    takers: new Map(
      old.map((name) => [
        JSON.stringify(["public", "goods", name]),
        { bare: [TAKEN[name]], only: [] },
      ])
    ),
    replay: [
      {
        rule: { kind: "index", schema: "public", table: "goods", name: "k" },
        variants: [
          { status: "object", object: indexObject("k", replay, null) },
        ],
      },
    ],
    source: { tables: [source], enumTypes: [] },
    scope: { schemas: ["public"] },
    desired,
    desiredRules: {
      rules: [
        ...good.uniques.map((u) =>
          rule(
            "good",
            u.name,
            facts(
              u.columns.map((column) => ({ column })),
              { nullsNotDistinct: u.nullsNotDistinct }
            )
          )
        ),
        ...indexes.map((i) =>
          rule(
            "good",
            i.name,
            facts(
              i.keys.map((k) => ("column" in k ? k : { expression: "x" })),
              {
                type: "i",
                nullsNotDistinct: i.nullsNotDistinct,
                predicate: i.where ?? null,
              }
            )
          )
        ),
      ],
      objects: indexes.map((i) =>
        indexObject(i.name, i.keys.map(printed), i.where ?? null)
      ),
    },
    physical,
    attributeCase: "snake_case",
    parse,
  }).lost.filter((r) => r.kind === "unique")
}

const KINDS: Record<string, { files?: Json; object?: Json }> = {
  plain: {},
  scoped: {
    files: {
      "project.meta.json": scopedProject(),
      "catalogs/Organization/Organization.meta.json": organization(),
    },
    object: { scope: "org" },
  },
  owned: {
    files: { "catalogs/A/A.meta.json": catalog("A") },
    object: { owners: [{ kind: "Catalog", name: "A" }] },
  },
  tree: { object: { hierarchyType: "ItemsOnly" } },
}
async function physicalOf(
  kind: string,
  unique: Json = {}
): Promise<PhysicalSnapshot> {
  const { files, object } = KINDS[kind]!
  const result = await compile(
    metaFiles({
      "project.meta.json": project(),
      ...files,
      "catalogs/Good/Good.meta.json": catalog("Good", {
        ...object,
        attributes: [
          attribute("sku", { type: "Text", ...unique }),
          attribute("variant", { type: "Text" }),
        ],
      }),
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!.physical
}

it.each<[string, string, Case, UniqueExit, goes: boolean]>([
  [
    "a column",
    "plain",
    { keys: ["code"] },
    { form: "unique", column: "code" },
    true,
  ],
  [
    "lower()",
    "plain",
    { keys: ["code"], lower: true },
    { form: "unique", column: "code", ignoreCase: true },
    true,
  ],
  [
    "two columns",
    "plain",
    { keys: ["code", "kind"] },
    { form: "unique", column: "code", over: ["code", "kind"], stricter: true },
    true,
  ],
  [
    "a column",
    "scoped",
    { keys: ["code"] },
    { form: "scope", column: "code" },
    false,
  ],
  [
    "lower()",
    "scoped",
    { keys: ["code"], lower: true },
    { form: "scope", column: "code", ignoreCase: true },
    false,
  ],
  [
    "the scope and a column",
    "scoped",
    { keys: ["org", "code"] },
    { form: "unique", column: "code", over: ["org", "code"] },
    true,
  ],
  [
    "the scope and lower()",
    "scoped",
    { keys: ["org", "code"], lower: true },
    { form: "unique", column: "code", ignoreCase: true, over: ["org", "code"] },
    true,
  ],
  [
    "the scope and two columns",
    "scoped",
    { keys: ["org", "code", "kind"] },
    {
      form: "unique",
      column: "code",
      over: ["org", "code", "kind"],
      stricter: true,
    },
    true,
  ],
  [
    "the owner and a column",
    "owned",
    { keys: ["owner", "code"] },
    { form: "withinOwner", column: "code", over: ["owner", "code"] },
    true,
  ],
  [
    "the parent and a column",
    "tree",
    { keys: ["parent", "code"] },
    { form: "withinParent", column: "code", over: ["parent", "code"] },
    false,
  ],
])("%s of a %s catalog", async (_name, kind, old, exit, goes) => {
  const lost = lostOn(await physicalOf(kind), old)
  expect(lost).toEqual([
    expect.objectContaining({ consequence: "valuesMayRepeat", exit }),
  ])
  // Метадані за порадою: `sku` бере `code`
  if (exit.form === "none") throw new Error("no advice to follow")
  const within = { withinOwner: "owner", withinParent: "parent" } as const
  const advised = await physicalOf(kind, {
    unique: exit.ignoreCase === true ? "ignoreCase" : true,
    ...(exit.form === "withinOwner" || exit.form === "withinParent"
      ? { uniqueWithin: within[exit.form] }
      : {}),
  })
  expect(lostOn(advised, old)).toHaveLength(goes ? 0 : 1)
})
