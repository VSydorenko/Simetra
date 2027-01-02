import { beforeAll, describe, expect, it } from "vitest"
import { loadSqlParser, type SqlParser } from "simetra/compiler"
import type {
  CatalogColumn,
  CatalogModel,
  CatalogTable,
  PhysicalSnapshot,
} from "simetra/model"
import {
  judgeGroupRules,
  type EquivalenceObject,
  type ForeignKeyFacts,
  type GroupMove,
  type GroupRule,
  type KeyFacts,
  type LiveColumn,
  type ReactionFacts,
  type ReplayOutcome,
  type RuleFindings,
  type RuleReplay,
  type UniqueExit,
} from "simetra/schema"

/**
 * Суд старих правил групи (спека промоції §8.1): на кожен рядок таблиці —
 * замінено, слабше, зникло. Кожен випадок відходить від заміненого одним
 * фактом: інакше зняту перевірку прикрила б сусідня. Тексти — форми, які
 * друкує Postgres; справжні факти — у DB-тесті правил групи.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const TEXT = "text"
const VARCHAR = "character varying(20)"
const DEFAULT = 'pg_catalog."default"'
const C = { schema: "pg_catalog", name: "C" }

/** Стара колонка `goods` та її доля. */
interface Old extends Partial<CatalogColumn> {
  live?: LiveColumn
  bare?: string[]
  only?: string[]
  lineNumber?: string
  kept?: true
  /** Читає вираз над кількома колонками, з'єднання чи порядок рядків. */
  read?: true
}

interface World {
  old: Record<string, Old>
  now?: Record<string, Partial<CatalogColumn>>
  rules?: GroupRule[]
  replay?: RuleReplay[]
  /** Правила бажаної `good`; `CHECK` — лише текстом. */
  desired?: GroupRule[]
  checks?: string[]
  objects?: EquivalenceObject[]
  triggers?: string[]
  key?: string[]
  keyStays?: false
  /** `good` — таблиця рядків ТЧ. */
  section?: true
  /** Таблиці поза групою: що бачить модель цілі й що лишає бажаний стан. */
  others?: { source: string[]; desired: string[] }
  /** Походження бажаних колонок; без нього `now` — власний реквізит. */
  origins?: Record<
    string,
    PhysicalSnapshot["tables"][number]["columns"][number]["origin"]
  >
}

const columns = (of: Record<string, Partial<CatalogColumn>>): CatalogColumn[] =>
  Object.entries(of).map(([name, c]) => ({
    name,
    type: TEXT,
    notNull: false,
    ...c,
  }))
const table = (
  name: string,
  of: Record<string, Partial<CatalogColumn>>
): CatalogTable => ({
  schema: "app",
  name,
  rowLevelSecurity: "none" as never,
  columns: columns(of),
  uniques: [],
  checks: [],
  foreignKeys: [],
  indexes: [],
})

/** Бажана таблиця виду: `id` — її ключ, як його каже фізична модель. */
const physicalOf = ({
  section,
  now = {},
  origins = {},
}: World): Pick<PhysicalSnapshot, "tables"> => ({
  tables: [
    {
      ...table("good", {}),
      origin: {
        objectId: "o1",
        ...(section === true ? { tabularSectionId: "s1" } : {}),
      },
      columns: [
        {
          name: "id",
          type: "uuid",
          notNull: true,
          origin: { standard: "ref" },
        },
        { name: "code", type: TEXT, notNull: false, origin: {} },
        ...(section === true
          ? [
              {
                name: "parent_id",
                type: "uuid",
                notNull: true,
                origin: { standard: "parent" as const },
              },
            ]
          : []),
        ...columns(now)
          .filter((x) => !["id", "code", "parent_id"].includes(x.name))
          .map((x) => ({
            ...x,
            origin: origins[x.name] ?? { elementId: x.name },
          })),
      ],
      primaryKey: { name: "good_pkey", columns: ["id"] },
      checks: [],
    },
  ],
})

function judge(w: World): RuleFindings {
  const old = Object.entries(w.old)
  const move: GroupMove = {
    tables: [
      {
        id: "o1",
        schema: "app",
        from: "goods",
        to: "good",
        primaryKey: {
          from: "goods_pkey",
          to: w.keyStays === false ? null : "good_pkey",
        },
        key: w.key ?? [],
        kept: old.flatMap(([from, c]) =>
          c.kept === true ? [{ from, to: c.bare![0]! }] : []
        ),
        deferred: old.flatMap(([from, c]) =>
          c.kept === true
            ? []
            : [
                {
                  from,
                  to: `simetra_old_${from}`,
                  type: c.type ?? TEXT,
                  use:
                    c.bare !== undefined
                      ? ("taken" as const)
                      : c.only !== undefined ||
                          c.lineNumber !== undefined ||
                          c.read === true
                        ? ("read" as const)
                        : ("unused" as const),
                  releases: {},
                },
              ]
        ),
        computed: [],
        joins: [],
      },
    ],
  }
  const model = (t: CatalogTable, others: string[] = []): CatalogModel => ({
    tables: [t, ...others.map((name) => table(name, {}))],
    enumTypes: [{ schema: "app", name: "stage", values: ["a", "b"] }],
    units: [],
  })
  return judgeGroupRules({
    move,
    rules: w.rules ?? [],
    columns: new Map(
      old.map(([name, c]) => [
        JSON.stringify(["app", "goods", name]),
        c.live ?? {},
      ])
    ),
    takers: new Map(
      old.map(([name, c]) => [
        JSON.stringify(["app", "goods", name]),
        {
          bare: c.bare ?? [],
          only: c.only ?? [],
          ...(c.lineNumber === undefined ? {} : { lineNumber: c.lineNumber }),
        },
      ])
    ),
    replay: w.replay ?? [],
    source: model(table("goods", w.old), w.others?.source),
    scope: { schemas: ["app"] },
    desired: {
      ...model(table("good", w.now ?? {}), w.others?.desired),
      units: (w.triggers ?? []).map((sql, i) => ({
        class: "trigger",
        identity: `trigger:app.good.t${i}`,
        schema: "app",
        name: `t${i}`,
        sql,
      })),
    },
    desiredRules: {
      rules: w.desired ?? [],
      objects: [
        ...(w.checks ?? []).map((definition, i) =>
          object("constraint", `c${i}`, ["c", definition])
        ),
        ...(w.objects ?? []),
      ],
    },
    physical: physicalOf(w),
    attributeCase: "camelCase",
    parse,
  })
}

const object = (
  kind: EquivalenceObject["kind"],
  name: string,
  parts: unknown[]
): EquivalenceObject => ({
  kind,
  schema: "app",
  table: "good",
  name,
  key: JSON.stringify(parts),
  valid: true,
})

const head = (table: string, name: string) => ({
  schema: "app",
  table,
  name,
  toSchema: null,
  toTable: null,
  onPrimaryKey: null,
})
const stood = (...parts: unknown[]): ReplayOutcome => ({
  status: "object",
  object: object("constraint", "k", parts),
})
const FAILED: ReplayOutcome = { status: "failed", sqlstate: "42883" }
const replayed = (
  kind: "constraint" | "index" | "trigger",
  ...variants: ReplayOutcome[]
): RuleReplay => ({
  rule: { kind, schema: "app", table: "goods", name: "k" },
  variants,
})

/** Єдиний присуд: перелік, а в рядку — наслідок. */
function verdict(f: RuleFindings, kind: string, name = "k"): string {
  const found = (
    [
      "lost",
      "replaced",
      "unclaimed",
      "inactive",
      "outsideKeys",
      "silent",
    ] as const
  ).flatMap((list) =>
    f[list]
      .filter((r) => r.kind === kind && r.name === name)
      .map((r) =>
        "consequence" in r
          ? `${list} ${r.consequence}`
          : "by" in r
            ? `${list} by ${r.by}`
            : list
      )
  )
  return found.join(" + ")
}

/* Унікальність */

const INT = { type: "integer" }
const NUM = { type: "numeric(15,2)" }
const STAGE: Old = { type: "app.stage", live: { enumLabels: ["a", "b"] } }
const key = (
  column: string | null,
  opclass = "text_ops",
  collation: string | null = opclass === "text_ops" ? DEFAULT : null
): KeyFacts["keys"][number] => ({
  column,
  opclass: opclass.includes(".") ? opclass : `pg_catalog.${opclass}`,
  collation,
})
const facts = (
  keys: (string | KeyFacts["keys"][number])[],
  rest: Partial<KeyFacts> = {}
): KeyFacts => {
  const full = keys.map((k) => (typeof k === "string" ? key(k) : k))
  return {
    type: "u",
    definition: "UNIQUE",
    columns: full.flatMap((k) => k.column ?? []),
    keys: full,
    unique: true,
    nullsNotDistinct: false,
    predicate: null,
    deferrable: false,
    deferred: false,
    valid: true,
    ready: true,
    ...rest,
  }
}
const unique = (
  on: "goods" | "good",
  ...args: Parameters<typeof facts>
): GroupRule => {
  const f = facts(...args)
  return {
    ...head(on, "k"),
    kind:
      f.type === "i" ? "index" : f.type === "p" ? "primaryKey" : "constraint",
    facts: f,
  } as GroupRule
}
/** Частини `readEquivalenceObjects` індексу, які читає суд. */
const indexParts = (keys: string[], where: string | null = null) => [
  "btree",
  true,
  false,
  keys.length,
  keys,
  keys.map(() => 0),
  [],
  [],
  [],
  where,
  null,
  [],
]
const index = (keys: string[], where?: string) =>
  object("index", "k", indexParts(keys, where))
const indexStood = (keys: string[], where?: string): ReplayOutcome => ({
  status: "object",
  object: index(keys, where),
})

describe("a unique rule", () => {
  const code: Old = { bare: ["sku"] }
  const two = { code, org: { bare: ["scope"] } satisfies Old }
  const now = { sku: {}, scope: {} }
  const old = (...args: Parameters<typeof facts>) => [unique("goods", ...args)]
  const wanted = (...args: Parameters<typeof facts>) => [
    unique("good", ...args),
  ]
  const nnd = { nullsNotDistinct: true }
  const HELD = "replaced"
  const LOST = "lost valuesMayRepeat"

  it.each<[string, string, World]>([
    [
      "the same key",
      HELD,
      { old: two, now, rules: old(["code"]), desired: wanted(["sku"]) },
    ],
    [
      "a unique index for a constraint",
      HELD,
      {
        old: two,
        now,
        rules: old(["code"]),
        desired: wanted(["sku"], { type: "i" }),
      },
    ],
    [
      "the primary key for a constraint",
      HELD,
      {
        old: two,
        now,
        rules: old(["code"]),
        desired: wanted(["sku"], { type: "p" }),
      },
    ],
    ["no desired rule", LOST, { old: two, now, rules: old(["code"]) }],
    [
      "a desired index that is not unique",
      LOST,
      {
        old: two,
        now,
        rules: old(["code"]),
        desired: wanted(["sku"], { type: "i", unique: false }),
      },
    ],
    [
      "a desired index that is not valid",
      LOST,
      {
        old: two,
        now,
        rules: old(["code"]),
        desired: wanted(["sku"], { valid: false }),
      },
    ],
    [
      "a desired index that is not ready",
      LOST,
      {
        old: two,
        now,
        rules: old(["code"]),
        desired: wanted(["sku"], { ready: false }),
      },
    ],
    [
      "fewer columns",
      HELD,
      { old: two, now, rules: old(["code", "org"]), desired: wanted(["sku"]) },
    ],
    [
      "one column more",
      LOST,
      {
        old: two,
        now,
        rules: old(["code"]),
        desired: wanted(["sku", "scope"]),
      },
    ],
    [
      "the other of two takers",
      HELD,
      {
        old: { code: { bare: ["sku", "scope"] } },
        now,
        rules: old(["code"]),
        desired: wanted(["scope"]),
      },
    ],
    [
      "both takers together",
      LOST,
      {
        old: { code: { bare: ["sku", "scope"] }, org: { bare: ["x"] } },
        now: { ...now, x: {} },
        rules: old(["code", "org"]),
        desired: wanted(["sku", "scope"]),
      },
    ],
    [
      "one column of the key is not taken",
      HELD,
      {
        old: { code, org: { read: true } },
        now,
        rules: old(["code", "org"]),
        desired: wanted(["sku"]),
      },
    ],
    [
      "nobody takes one column of the key",
      HELD,
      {
        old: { code, org: {} },
        now,
        rules: old(["code", "org"]),
        desired: wanted(["sku"]),
      },
    ],
    [
      "nobody takes an INCLUDE column",
      HELD,
      {
        old: { code, legacy: {} },
        now,
        rules: old(["code"], { columns: ["code", "legacy"] }),
        desired: wanted(["sku"]),
      },
    ],
    [
      "nobody takes the column",
      "unclaimed",
      { old: { code: {} }, now, rules: old(["code"]) },
    ],
    [
      "only an expression reads the column",
      LOST,
      { old: { code: { only: ["sku"] } }, now, rules: old(["code"]) },
    ],
    [
      "NULLS NOT DISTINCT on both sides",
      HELD,
      {
        old: two,
        now,
        rules: old(["code"], nnd),
        desired: wanted(["sku"], nnd),
      },
    ],
    [
      "NULLS NOT DISTINCT that the desired state drops",
      LOST,
      {
        old: two,
        now,
        rules: old(["code", "org"], nnd),
        desired: wanted(["sku"]),
      },
    ],
    [
      "NULLS NOT DISTINCT that the desired state adds",
      HELD,
      { old: two, now, rules: old(["code"]), desired: wanted(["sku"], nnd) },
    ],
    [
      "a deferrable rule that becomes immediate",
      HELD,
      {
        old: two,
        now,
        rules: old(["code"], { deferrable: true, deferred: true }),
        desired: wanted(["sku"]),
      },
    ],
    [
      "an immediate rule that becomes deferrable",
      LOST,
      {
        old: two,
        now,
        rules: old(["code"]),
        desired: wanted(["sku"], { deferrable: true }),
      },
    ],
    [
      "a deferrable rule that becomes initially deferred",
      LOST,
      {
        old: two,
        now,
        rules: old(["code"], { deferrable: true }),
        desired: wanted(["sku"], { deferrable: true, deferred: true }),
      },
    ],
    [
      "an index that works although it is not valid",
      LOST,
      { old: two, now, rules: old(["code"], { type: "i", valid: false }) },
    ],
    [
      "an index that is not ready",
      "inactive",
      { old: two, now, rules: old(["code"], { type: "i", ready: false }) },
    ],
  ])("%s → %s", (_, expected, w) => {
    expect(verdict(judge(w), "unique")).toBe(expected)
  })

  // Той самий текст визначення, а рівність інша
  it.each<[string, string, Old, Partial<CatalogColumn>, string, string]>([
    ["varchar to text", HELD, { type: VARCHAR }, {}, "text_ops", "text_ops"],
    ["text to varchar", HELD, {}, { type: VARCHAR }, "text_ops", "text_ops"],
    ["enum to varchar", HELD, STAGE, { type: VARCHAR }, "enum_ops", "text_ops"],
    [
      "char(n) to text",
      LOST,
      { type: "character(3)" },
      {},
      "text_ops",
      "text_ops",
    ],
    [
      "another length",
      HELD,
      { type: VARCHAR },
      { type: "character varying(5)" },
      "text_ops",
      "text_ops",
    ],
    ["integer to numeric", HELD, INT, NUM, "int4_ops", "numeric_ops"],
    ["numeric to integer", HELD, NUM, INT, "numeric_ops", "int4_ops"],
    ["enum to text", HELD, STAGE, {}, "enum_ops", "text_ops"],
    ["integer to text", LOST, INT, {}, "int4_ops", "text_ops"],
    ["uuid to text", LOST, { type: "uuid" }, {}, "uuid_ops", "text_ops"],
    [
      "citext to text",
      LOST,
      { type: "public.citext" },
      {},
      "text_ops",
      "text_ops",
    ],
    [
      "text to an operator class of its own",
      LOST,
      {},
      {},
      "text_ops",
      "text_pattern_ops",
    ],
    [
      "integer with an operator class of its own",
      LOST,
      INT,
      NUM,
      "app.abs_ops",
      "numeric_ops",
    ],
  ])("%s → %s", (_, expected, was, is, oldClass, newClass) => {
    const f = judge({
      old: { code: { ...was, bare: ["sku"] } },
      now: { sku: is },
      rules: old([key("code", oldClass, null)]),
      desired: wanted([key("sku", newClass, null)]),
    })
    expect(verdict(f, "unique")).toBe(expected)
  })

  it("compares the collation of the index, not of the column", () => {
    const f = (collation: string) =>
      verdict(
        judge({
          old: { code: { ...code, live: { collation: C } } },
          now,
          rules: old([key("code", "text_ops", 'pg_catalog."C"')]),
          desired: wanted([key("sku", "text_ops", collation)]),
        }),
        "unique"
      )
    expect(f('pg_catalog."C"')).toBe(HELD)
    expect(f(DEFAULT)).toBe(LOST)
  })

  describe("with an expression or a predicate", () => {
    const indexOn = (keys: string, where = "") =>
      `CREATE UNIQUE INDEX k ON app.goods USING btree (${keys})${where}`
    const lower = (o: {
      old?: Record<string, Old>
      now?: Record<string, Partial<CatalogColumn>>
      variants?: ReplayOutcome[]
      text?: string
      desired?: KeyFacts["keys"]
    }): World => ({
      old: o.old ?? { code: { bare: ["sku"] } },
      now: o.now ?? { sku: {} },
      rules: old([key(null)], {
        type: "i",
        definition: indexOn("lower(code)"),
        columns: ["code"],
      }),
      replay: [
        replayed("index", ...(o.variants ?? [indexStood(["lower(sku)"])])),
      ],
      desired: wanted(o.desired ?? [key(null)], {
        type: "i",
        columns: ["sku"],
      }),
      objects: [index([o.text ?? "lower(sku)"])],
    })
    it.each<[string, string, World]>([
      ["the same expression", HELD, lower({})],
      ["another expression", LOST, lower({ text: "upper(sku)" })],
      [
        "an expression over the whole row",
        LOST,
        (() => {
          const row = lower({
            variants: [indexStood(["app.f(good.*)"])],
            text: "app.f(good.*)",
          })
          return {
            ...row,
            rules: old([key(null)], {
              type: "i",
              definition: indexOn("app.f(goods.*)"),
              columns: ["code"],
            }),
          }
        })(),
      ],
      [
        "an expression that was not replayed",
        LOST,
        { ...lower({}), replay: [] },
      ],
      ["an expression that did not stand", LOST, lower({ variants: [FAILED] })],
      [
        "the expression of the second taker",
        HELD,
        lower({
          old: { code: { bare: ["x", "sku"] } },
          now: { x: {}, sku: {} },
          variants: [indexStood(["lower(x)"]), indexStood(["lower(sku)"])],
        }),
      ],
      [
        "the same expression over another type",
        LOST,
        lower({ old: { code: { type: "public.citext", bare: ["sku"] } } }),
      ],
      [
        "the same expression over another collation of the column",
        LOST,
        lower({ now: { sku: { collation: C } } }),
      ],
      [
        "the same expression with another collation of the index",
        LOST,
        lower({ desired: [key(null, "text_ops", 'pg_catalog."C"')] }),
      ],
      [
        "the same expression with another operator class",
        LOST,
        lower({ desired: [key(null, "text_pattern_ops", DEFAULT)] }),
      ],
    ])("%s → %s", (_, expected, w) => {
      expect(verdict(judge(w), "unique")).toBe(expected)
    })

    /** `UNIQUE (code) WHERE <was>`; `where` — канонічна форма на новому типі. */
    const partial = (o: {
      was: string
      where: string
      desired?: string | null
      sum?: Old
      amount?: Partial<CatalogColumn>
    }): World => ({
      old: {
        code: { bare: ["sku"] },
        sum: { ...INT, bare: ["amount"], ...o.sum },
      },
      now: { sku: {}, amount: o.amount ?? NUM },
      rules: old(["code"], {
        type: "i",
        definition: indexOn("code", ` WHERE ${o.was}`),
        columns: ["code", "sum"],
        predicate: o.was,
      }),
      replay: [replayed("index", indexStood(["sku"], o.where))],
      desired: wanted(["sku"], {
        type: "i",
        predicate: o.desired === undefined ? o.where : o.desired,
      }),
      objects: [
        index(
          ["sku"],
          o.desired === undefined ? o.where : (o.desired ?? undefined)
        ),
      ],
    })
    const POSITIVE = "(amount > (0)::numeric)"
    it.each<[string, string, World]>([
      [
        "a comparison over a wider number",
        HELD,
        partial({ was: "(sum > 0)", where: POSITIVE }),
      ],
      [
        "arithmetic over a wider number",
        LOST,
        partial({
          was: "((sum / 2) > 0)",
          where: "((amount / (2)::numeric) > (0)::numeric)",
        }),
      ],
      [
        "a predicate that the desired state drops",
        HELD,
        partial({ was: "(sum > 0)", where: POSITIVE, desired: null }),
      ],
      [
        "a predicate over a column nobody takes",
        LOST,
        partial({
          was: "(sum > 0)",
          where: POSITIVE,
          sum: { bare: undefined },
        }),
      ],
      [
        "a dropped predicate over a column nobody takes",
        HELD,
        partial({
          was: "(sum > 0)",
          where: POSITIVE,
          desired: null,
          sum: { bare: undefined },
        }),
      ],
      [
        "a predicate over the whole row",
        LOST,
        partial({
          was: "app.fits(goods.*)",
          where: "app.fits(good.*)",
          amount: INT,
        }),
      ],
      [
        "another predicate",
        LOST,
        partial({
          was: "(sum > 0)",
          where: POSITIVE,
          desired: "(amount > (1)::numeric)",
        }),
      ],
    ])("%s → %s", (_, expected, w) => {
      expect(verdict(judge(w), "unique")).toBe(expected)
    })

    it("does not take a partial index whose condition reads the other taker", () => {
      const on = (column: string) =>
        indexStood([column], `(${column} <> ''::text)`)
      const f = (condition: string) =>
        verdict(
          judge({
            old: { code: { bare: ["sku", "alt"] } },
            now: { sku: {}, alt: {} },
            rules: old(["code"], {
              type: "i",
              definition: indexOn("code", " WHERE (code <> ''::text)"),
              predicate: "(code <> ''::text)",
            }),
            replay: [replayed("index", on("sku"), on("alt"))],
            desired: wanted(["alt"], { type: "i", predicate: condition }),
            objects: [index(["alt"], condition)],
          }),
          "unique"
        )
      expect(f("(alt <> ''::text)")).toBe(HELD)
      expect(f("(sku <> ''::text)")).toBe(LOST)
    })

    it("does not take a partial index for a full one", () => {
      const w = partial({ was: "(sum > 0)", where: POSITIVE })
      expect(
        verdict(
          judge({
            ...w,
            rules: old(["code"], { type: "i" }),
            replay: [replayed("index", indexStood(["sku"]))],
          }),
          "unique"
        )
      ).toBe(LOST)
    })
  })

  it("leaves a plain index to the summary of the structure", () => {
    const f = judge({
      old: two,
      now,
      rules: old(["code"], { type: "i", unique: false }),
    })
    expect(verdict(f, "unique")).toBe("")
  })
})

/**
 * Вихід рядка про унікальність. Порада, після якої рядок зникає, доведена судом:
 * `advised` — ключ, який за нею дає компілятор (`addField`), а не той, що
 * перебирає сам `uniqueExit`.
 */
describe("the way to keep a unique rule", () => {
  const SCOPE = { scopeKindId: "k1" }
  const lowered = (column: string, text = `lower(${column})`) => ({
    definition: `CREATE UNIQUE INDEX k ON app.goods USING btree (${text})`,
    type: "i" as const,
    columns: [column],
  })
  const EXPRESSION = key(null)
  const code: Record<string, Old> = { code: { bare: ["sku"] } }
  const org = { org: { type: "uuid", bare: ["org_id"] } }
  const owner = { owner: { type: "uuid", bare: ["owner_id"] } }
  const uuid = (name: string) => key(name, "uuid_ops")
  const scoped = { sku: {}, org_id: { type: "uuid" } }
  const owned = { sku: {}, owner_id: { type: "uuid" } }
  const index = (keys: string[], where?: string) => ({
    replay: [replayed("index", indexStood(keys, where))],
  })
  /** Ключ за порадою; другий елемент — друк виразу індексу. */
  const plain = (...keys: Parameters<typeof facts>[0]) => ({
    desired: [unique("good", keys)],
  })
  const ignoring = (print: string, lead: string[] = []): Partial<World> => ({
    desired: [
      unique("good", [...lead.map((name) => uuid(name)), EXPRESSION], {
        type: "i",
      }),
    ],
    objects: [object("index", "k", indexParts([...lead, print]))],
  })

  it.each<[string, World, UniqueExit, Partial<World>, "replaced" | "lost"]>([
    [
      "one column",
      { old: code, now: { sku: {} }, rules: [unique("goods", ["code"])] },
      { form: "unique", column: "code" },
      plain("sku"),
      "replaced",
    ],
    [
      // `ignoreCase` тут рядка не прибрав би
      "one column, and not without case",
      { old: code, now: { sku: {} }, rules: [unique("goods", ["code"])] },
      { form: "unique", column: "code" },
      ignoring("lower(sku)"),
      "lost",
    ],
    [
      "one column that is not empty",
      {
        old: code,
        now: { sku: {} },
        rules: [
          unique("goods", ["code"], {
            ...lowered("code", "code"),
            definition:
              "CREATE UNIQUE INDEX k ON app.goods USING btree (code) WHERE (code IS NOT NULL)",
            predicate: "(code IS NOT NULL)",
          }),
        ],
        ...index(["sku"], "(sku IS NOT NULL)"),
      },
      { form: "unique", column: "code" },
      plain("sku"),
      "replaced",
    ],
    [
      "lower() of a text",
      {
        old: code,
        now: { sku: {} },
        rules: [unique("goods", [EXPRESSION], lowered("code"))],
        ...index(["lower(sku)"]),
      },
      { form: "unique", column: "code", ignoreCase: true },
      ignoring("lower(sku)"),
      "replaced",
    ],
    [
      "lower() of a varchar",
      {
        old: { code: { type: VARCHAR, bare: ["sku"] } },
        now: { sku: { type: VARCHAR } },
        rules: [
          unique("goods", [EXPRESSION], lowered("code", "lower((code)::text)")),
        ],
        ...index(["lower((sku)::text)"]),
      },
      { form: "unique", column: "code", ignoreCase: true },
      ignoring("lower((sku)::text)"),
      "replaced",
    ],
    [
      "another expression",
      {
        old: code,
        now: { sku: {} },
        rules: [unique("goods", [EXPRESSION], lowered("code", "upper(code)"))],
        ...index(["upper(sku)"]),
      },
      { form: "none", over: ["code"], cause: { reason: "function" } },
      ignoring("lower(sku)"),
      "lost",
    ],
    [
      "one column of a scoped object",
      {
        old: code,
        now: scoped,
        origins: { org_id: SCOPE },
        rules: [unique("goods", ["code"])],
      },
      { form: "scope", column: "code" },
      plain(uuid("org_id"), "sku"),
      "lost",
    ],
    [
      "the scope and a column",
      {
        old: { ...org, ...code },
        now: scoped,
        origins: { org_id: SCOPE },
        rules: [unique("goods", [uuid("org"), "code"])],
      },
      { form: "unique", column: "code", over: ["org", "code"] },
      plain(uuid("org_id"), "sku"),
      "replaced",
    ],
    [
      "the scope and lower()",
      {
        old: { ...org, ...code },
        now: scoped,
        origins: { org_id: SCOPE },
        rules: [
          unique("goods", [uuid("org"), EXPRESSION], {
            ...lowered("code", "org, lower(code)"),
            columns: ["org", "code"],
          }),
        ],
        ...index(["org_id", "lower(sku)"]),
      },
      {
        form: "unique",
        column: "code",
        ignoreCase: true,
        over: ["org", "code"],
      },
      ignoring("lower(sku)", ["org_id"]),
      "replaced",
    ],
    [
      "two columns",
      {
        old: { ...code, kind: { bare: ["kind"] } },
        now: { sku: {}, kind: {} },
        rules: [unique("goods", ["code", "kind"])],
      },
      {
        form: "unique",
        column: "code",
        over: ["code", "kind"],
        stricter: true,
      },
      plain("sku"),
      "replaced",
    ],
    [
      "two columns of a scoped object",
      {
        old: { ...code, kind: { bare: ["kind"] } },
        now: { ...scoped, kind: {} },
        origins: { org_id: SCOPE },
        rules: [unique("goods", ["code", "kind"])],
      },
      { form: "none", over: ["code", "kind"], cause: { reason: "columns" } },
      plain(uuid("org_id"), "sku"),
      "lost",
    ],
    [
      "under a condition",
      {
        old: { ...code, kind: { bare: ["kind"] } },
        now: { sku: {}, kind: {} },
        rules: [
          unique("goods", ["code"], {
            type: "i",
            definition:
              "CREATE UNIQUE INDEX k ON app.goods USING btree (code) WHERE (kind = 'a'::text)",
            columns: ["code", "kind"],
            predicate: "(kind = 'a'::text)",
          }),
        ],
        ...index(["sku"], "(kind = 'a'::text)"),
      },
      { form: "unique", column: "code", stricter: true },
      plain("sku"),
      "replaced",
    ],
    [
      "the owner and a column",
      {
        old: { ...owner, ...code },
        now: owned,
        origins: { owner_id: { standard: "owner" } },
        rules: [unique("goods", [uuid("owner"), "code"])],
      },
      { form: "withinOwner", column: "code", over: ["owner", "code"] },
      plain(uuid("owner_id"), "sku"),
      "replaced",
    ],
    [
      "the parent and a column",
      {
        old: { ...owner, ...code },
        now: owned,
        origins: { owner_id: { standard: "parent" } },
        rules: [unique("goods", [uuid("owner"), "code"])],
      },
      { form: "withinParent", column: "code", over: ["owner", "code"] },
      {
        desired: [
          unique("good", [uuid("owner_id"), "sku"], {
            type: "i",
            nullsNotDistinct: true,
            predicate: "(sku IS NOT NULL)",
          }),
        ],
        objects: [
          object(
            "index",
            "k",
            indexParts(["owner_id", "sku"], "(sku IS NOT NULL)")
          ),
        ],
      },
      "lost",
    ],
    [
      "a column that only a standard attribute takes",
      {
        old: code,
        now: { sku: {} },
        origins: { sku: { standard: "description" } },
        rules: [unique("goods", ["code"])],
      },
      { form: "none", over: ["code"] },
      {},
      "lost",
    ],
    [
      // Рівність чисел у тексті інша
      "a number that becomes text",
      {
        old: { n: { type: "integer", bare: ["sku"] } },
        now: { sku: {} },
        rules: [unique("goods", [key("n", "int4_ops")])],
      },
      {
        form: "none",
        over: ["n"],
        cause: { reason: "otherType", column: "n" },
      },
      plain("sku"),
      "lost",
    ],
    [
      // Поліморфне посилання: `unique` дає ключ із пари
      "half of a pair of columns",
      {
        old: { ref: { type: "uuid", bare: ["ref_id"] } },
        now: { ref_type: {}, ref_id: { type: "uuid" } },
        origins: {
          ref_type: { elementId: "ref" },
          ref_id: { elementId: "ref" },
        },
        rules: [unique("goods", [uuid("ref")])],
      },
      { form: "none", over: ["ref"] },
      plain("ref_type", uuid("ref_id")),
      "lost",
    ],
    [
      "NULLS NOT DISTINCT",
      {
        old: code,
        now: { sku: {} },
        rules: [unique("goods", ["code"], { nullsNotDistinct: true })],
      },
      {
        form: "none",
        over: ["code"],
        cause: { reason: "nullsNotDistinct" },
      },
      plain("sku"),
      "lost",
    ],
  ])("%s", (_, world, exit, advised, then) => {
    const [line] = judge(world).lost
    expect(line).toMatchObject({ consequence: "valuesMayRepeat" })
    expect(line).toHaveProperty("exit", exit)
    expect(judge({ ...world, ...advised }).lost).toHaveLength(
      then === "lost" ? 1 : 0
    )
  })

  const single = (old: World["old"], rules: GroupRule[]): World => ({
    old,
    now: { sku: {} },
    rules,
  })

  it.each<[string, World, object | undefined, World]>([
    [
      "NULLS NOT DISTINCT",
      single(code, [unique("goods", ["code"], { nullsNotDistinct: true })]),
      { reason: "nullsNotDistinct" },
      single(code, [unique("goods", ["code"])]),
    ],
    [
      "a column that only an expression reads",
      single({ code: { only: ["sku"] } }, [unique("goods", ["code"])]),
      { reason: "computed", column: "code" },
      single(code, [unique("goods", ["code"])]),
    ],
    [
      "another type",
      single({ n: { type: "integer", bare: ["sku"] } }, [
        unique("goods", [key("n", "int4_ops")]),
      ]),
      { reason: "otherType", column: "n" },
      single(code, [unique("goods", ["code"])]),
    ],
    [
      "another function",
      single(code, [
        unique("goods", [EXPRESSION], lowered("code", "upper(code)")),
      ]),
      { reason: "function" },
      single(code, [unique("goods", ["code"])]),
    ],
    [
      "several columns of a scoped object",
      {
        old: { ...code, kind: { bare: ["kind"] } },
        now: { ...scoped, kind: {} },
        origins: { org_id: SCOPE },
        rules: [unique("goods", ["code", "kind"])],
      },
      { reason: "columns" },
      {
        old: code,
        now: scoped,
        origins: { org_id: SCOPE },
        rules: [unique("goods", ["code"])],
      },
    ],
    [
      // Дві перешкоди разом: жодна сама порадою не є
      "NULLS NOT DISTINCT over another type",
      single({ n: { type: "integer", bare: ["sku"] } }, [
        unique("goods", [key("n", "int4_ops")], { nullsNotDistinct: true }),
      ]),
      undefined,
      single(code, [unique("goods", ["code"])]),
    ],
  ])(
    "names a cause only when the rule has a way without it: %s",
    (_, world, cause, without) => {
      const [line] = judge(world).lost
      expect(line).toHaveProperty("exit.form", "none")
      expect((line as { exit: { cause?: object } }).exit.cause).toEqual(cause)
      for (const rest of judge(without).lost)
        expect(rest).not.toHaveProperty("exit.form", "none")
    }
  )

  it("says the same of a primary key", () => {
    const world: World = {
      old: code,
      now: { sku: {} },
      rules: [unique("goods", ["code"], { type: "p" })],
    }
    expect(judge(world).lost).toEqual([
      expect.objectContaining({
        consequence: "rowsMayRepeat",
        exit: { form: "unique", column: "code" },
      }),
    ])
  })
})

/* Первинний ключ і `NOT NULL` */

describe("a primary key", () => {
  const w = (
    desired: GroupRule[],
    sku: Partial<CatalogColumn> = {}
  ): World => ({
    old: {
      code: { notNull: true, bare: ["sku"] },
      note: { notNull: true, bare: ["text"] },
    },
    now: { sku, text: {} },
    key: ["code"],
    rules: [unique("goods", ["code"], { type: "p" })],
    desired,
  })
  it.each<[string, string, string, World]>([
    [
      "the key of the kind",
      "replaced",
      "replaced",
      w([unique("good", ["sku"], { type: "p" })], { notNull: true }),
    ],
    [
      "another unique rule",
      "replaced",
      "lost mayBeEmpty",
      w([unique("good", ["sku"])]),
    ],
    // Ключ забороняв і повтори, і порожнє: це два рядки
    ["no unique rule", "lost rowsMayRepeat", "lost mayBeEmpty", w([])],
    [
      "no unique rule, but a mandatory column",
      "lost rowsMayRepeat",
      "replaced",
      w([], { notNull: true }),
    ],
  ])("%s → %s, NOT NULL → %s", (_, pk, notNull, world) => {
    const f = judge(world)
    expect(verdict(f, "primaryKey")).toBe(pk)
    expect(verdict(f, "notNull", "code")).toBe(notNull)
    expect(verdict(f, "notNull", "note")).toBe("lost mayBeEmpty")
  })
})

describe("NOT NULL", () => {
  const MANDATORY = { notNull: true }
  const w = (o: {
    code?: Old
    sku?: Partial<CatalogColumn>
    checks?: string[]
  }): World => ({
    old: { code: { notNull: true, ...(o.code ?? { bare: ["sku"] }) } },
    now: { sku: o.sku ?? {}, other: {} },
    checks: o.checks,
  })
  it.each<[string, string, World]>([
    ["a mandatory column", "replaced", w({ sku: MANDATORY })],
    ["an optional column", "lost mayBeEmpty", w({})],
    ["a row rule", "replaced", w({ checks: ["CHECK ((sku IS NOT NULL))"] })],
    [
      "a row rule of another column",
      "lost mayBeEmpty",
      w({ checks: ["CHECK ((other IS NOT NULL))"] }),
    ],
    [
      "a rule that wants it empty",
      "lost mayBeEmpty",
      w({ checks: ["CHECK ((sku IS NULL))"] }),
    ],
    [
      "a rule of a posted document",
      "lost mayBeEmpty",
      w({ checks: ["CHECK (((NOT posted) OR (sku IS NOT NULL)))"] }),
    ],
    // В5: вираз читає лише цю колонку
    [
      "an expression over this column only, mandatory",
      "replaced",
      w({ code: { only: ["sku"] }, sku: MANDATORY }),
    ],
    [
      "an expression over this column only, optional",
      "lost mayBeEmpty",
      w({ code: { only: ["sku"] } }),
    ],
    [
      "an optional column beside a mandatory expression over it",
      "lost mayBeEmpty",
      w({
        code: { bare: ["other"], only: ["sku"] },
        sku: MANDATORY,
      }),
    ],
    [
      "an expression over several columns",
      "lost mayBeEmpty",
      w({ code: { read: true }, sku: MANDATORY }),
    ],
    ["a column nobody takes", "unclaimed", w({ code: {} })],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "notNull", "code")).toBe(expected)
  })
})

describe("the old order column of tabular rows", () => {
  const ROWS = ["good_id", "line_no"]
  const w = (o: {
    line?: Old
    number?: Partial<CatalogColumn>
    rule?: Parameters<typeof facts>
    section?: false
  }): World => ({
    old: {
      good_id: { type: "uuid", bare: ["parent_id"] },
      line_no: {
        ...INT,
        notNull: true,
        ...(o.line ?? { lineNumber: "line_number" }),
      },
    },
    now: {
      parent_id: { type: "uuid", notNull: true },
      line_number: { ...INT, notNull: true, ...o.number },
      place: INT,
    },
    rules: [unique("goods", ...(o.rule ?? [ROWS]))],
    ...(o.section === false ? {} : { section: true }),
  })
  const HELD = "replaced by lineNumber"
  const LOST = "lost valuesMayRepeat"
  const EMPTY = "lost mayBeEmpty"
  it.each<[string, string, string, World]>([
    ["with the owner", HELD, HELD, w({})],
    ["an index with the owner", HELD, HELD, w({ rule: [ROWS, { type: "i" }] })],
    // `columnTakers` назви номера не дає
    ["one of two order columns", LOST, EMPTY, w({ line: { read: true } })],
    ["without the owner", LOST, HELD, w({ rule: [["line_no"]] })],
    [
      "under a condition",
      LOST,
      HELD,
      w({ rule: [ROWS, { type: "i", predicate: "(line_no > 0)" }] }),
    ],
    ["not a tabular section", LOST, EMPTY, w({ section: false })],
    ["an optional number", LOST, EMPTY, w({ number: { notNull: false } })],
    // Реквізит, що бере стару колонку, номером рядка не стає
    [
      "an attribute that takes the column too",
      LOST,
      EMPTY,
      w({ line: { lineNumber: "line_number", bare: ["place"] } }),
    ],
  ])("%s → UNIQUE %s, NOT NULL %s", (_, rule, notNull, world) => {
    const f = judge(world)
    expect(verdict(f, "unique")).toBe(rule)
    expect(verdict(f, "notNull", "line_no")).toBe(notNull)
  })

  it("holds the primary key of the rows too", () => {
    const f = judge(w({ rule: [ROWS, { type: "p" }] }))
    expect(verdict(f, "primaryKey")).toBe(HELD)
  })

  it("does not hold a CHECK over the old number", () => {
    const f = judge({
      ...w({}),
      rules: [check("CHECK ((line_no > 0))", ["line_no"])],
      replay: [replayed("constraint", stood("c", "CHECK ((line_number > 0))"))],
      checks: ["CHECK ((line_number > 0))"],
    })
    expect(verdict(f, "check")).toBe("lost ruleGone")
  })
})

/* `CHECK`, `EXCLUDE` */

const check = (
  definition: string,
  columns: string[],
  validated = true
): GroupRule => ({
  ...head("goods", "k"),
  kind: "constraint",
  facts: { type: "c", definition, columns, validated },
})

describe("a CHECK", () => {
  const HELD = "replaced"
  const LOST = "lost ruleGone"
  const LENGTH = "CHECK ((length(sku) > 2))"
  const w = (o: {
    definition?: string
    columns?: string[]
    old?: Record<string, Old>
    now?: Record<string, Partial<CatalogColumn>>
    variants?: ReplayOutcome[]
    checks?: string[]
  }): World => ({
    old: o.old ?? { code: { bare: ["sku"] } },
    now: o.now ?? { sku: {} },
    rules: [
      check(
        o.definition ?? "CHECK ((length(code) > 2))",
        o.columns ?? ["code"]
      ),
    ],
    replay: [replayed("constraint", ...(o.variants ?? [stood("c", LENGTH)]))],
    checks: o.checks ?? [LENGTH],
  })
  const number = (was: string, now: string, sum: Old = INT): World =>
    w({
      definition: `CHECK (${was})`,
      columns: ["sum"],
      old: { sum: { ...sum, bare: ["amount"] } },
      now: { amount: NUM },
      variants: [stood("c", `CHECK (${now})`)],
      checks: [`CHECK (${now})`],
    })

  it.each<[string, string, World]>([
    ["the same rule", HELD, w({})],
    [
      "the same rule that was not validated",
      HELD,
      w({ definition: "CHECK ((length(code) > 2)) NOT VALID" }),
    ],
    ["no desired rule", LOST, w({ checks: [] })],
    ["another bound", LOST, w({ checks: ["CHECK ((length(sku) > 1))"] })],
    ["a rule that was not replayed", LOST, { ...w({}), replay: [] }],
    ["a rule that did not stand", LOST, w({ variants: [FAILED] })],
    [
      "the rule of the second taker",
      HELD,
      w({
        old: { code: { bare: ["x", "sku"] } },
        now: { x: {}, sku: {} },
        variants: [stood("c", "CHECK ((length(x) > 2))"), stood("c", LENGTH)],
      }),
    ],
    [
      "varchar to text",
      HELD,
      w({ old: { code: { type: VARCHAR, bare: ["sku"] } } }),
    ],
    [
      "citext to text",
      LOST,
      w({ old: { code: { type: "public.citext", bare: ["sku"] } } }),
    ],
    ["another collation", LOST, w({ now: { sku: { collation: C } } })],
    // Текст рядка цілим той самий, а колонка правила зникла
    [
      "a whole row whose column nobody takes",
      LOST,
      w({
        columns: ["code", "legacy"],
        old: { code: { bare: ["sku"] }, legacy: {} },
      }),
    ],
    ["a column nobody takes", "unclaimed", w({ old: { code: {} } })],
    [
      "a whole row whose every column is taken",
      LOST,
      w({
        definition: "CHECK (app.fits(goods.*))",
        variants: [stood("c", "CHECK (app.fits(good.*))")],
        checks: ["CHECK (app.fits(good.*))"],
      }),
    ],
    [
      "text to varchar",
      HELD,
      w({
        now: { sku: { type: VARCHAR } },
        variants: [stood("c", "CHECK ((length((sku)::text) > 2))")],
        checks: ["CHECK ((length((sku)::text) > 2))"],
      }),
    ],
    ["a rule without columns", LOST, w({ columns: [] })],
    [
      "a comparison over a wider number",
      HELD,
      number("(sum > 0)", "(amount > (0)::numeric)"),
    ],
    [
      "AND, OR, NOT and IS NULL over a wider number",
      HELD,
      number(
        "((sum IS NULL) OR ((sum > 0) AND (NOT (sum = '-5'::integer))))",
        "((amount IS NULL) OR ((amount > (0)::numeric) AND (amount <> '-5'::integer)))"
      ),
    ],
    [
      "arithmetic beside a comparison over a wider number",
      LOST,
      number(
        "((sum > 0) AND ((sum / 2) > 0))",
        "((amount > (0)::numeric) AND ((amount / (2)::numeric) > (0)::numeric))"
      ),
    ],
    [
      "arithmetic over a wider number",
      LOST,
      number("((sum / 2) > 0)", "((amount / (2)::numeric) > (0)::numeric)"),
    ],
    [
      "a function over a wider number",
      LOST,
      number("(app.f(sum) > 0)", "(app.f(amount) > 0)"),
    ],
    [
      "an operator of the application over a wider number",
      LOST,
      number("(sum OPERATOR(app.>) 0)", "(amount OPERATOR(app.>) 0)"),
    ],
    [
      "a comparison over a narrower number",
      LOST,
      w({
        definition: "CHECK ((sum > 0))",
        columns: ["sum"],
        old: { sum: { ...NUM, bare: ["amount"] } },
        now: { amount: INT },
        variants: [stood("c", "CHECK ((amount > 0))")],
        checks: ["CHECK ((amount > 0))"],
      }),
    ],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "check")).toBe(expected)
  })

  describe("over a list of labels", () => {
    const list = (labels: string[], type: string, column: string) =>
      `CHECK ((${column} = ANY (ARRAY[${labels.map((l) => `'${l}'::${type}`).join(", ")}])))`
    const labels = (was: string, now: string, code: Old = {}, sku = {}) =>
      w({
        definition: was,
        old: { code: { ...code, bare: ["sku"] } },
        now: { sku },
        variants: [FAILED],
        checks: [now],
      })
    const AB = list(["a", "b"], TEXT, "sku")
    it.each<[string, string, World]>([
      ["another order", HELD, labels(list(["b", "a"], TEXT, "code"), AB)],
      ["fewer labels", HELD, labels(list(["c", "b", "a"], TEXT, "code"), AB)],
      ["one label more", LOST, labels(list(["a", "c"], TEXT, "code"), AB)],
      [
        "the list of another column",
        LOST,
        labels(list(["a", "b"], TEXT, "code"), list(["a", "b"], TEXT, "other")),
      ],
      [
        "a list that was not validated",
        HELD,
        labels(`${list(["b", "a"], TEXT, "code")} NOT VALID`, AB),
      ],
      [
        "labels of an enum that becomes varchar",
        HELD,
        labels(
          list(["b", "a"], "app.stage", "code"),
          "CHECK (((sku)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[])))",
          STAGE,
          { type: VARCHAR }
        ),
      ],
      [
        "labels of an enum",
        HELD,
        labels(list(["b", "a"], "app.stage", "code"), AB, STAGE),
      ],
      [
        "labels of a domain",
        LOST,
        labels(list(["b", "a"], "app.word", "code"), AB),
      ],
      [
        "a length on a literal",
        LOST,
        labels(
          "CHECK ((code = ANY (ARRAY[('a'::character varying(1))::text, 'b'::text])))",
          AB
        ),
      ],
      [
        "citext",
        LOST,
        labels(list(["b", "a"], TEXT, "code"), AB, { type: "public.citext" }),
      ],
      [
        "an enum to text with a collation of its own",
        LOST,
        labels(list(["b", "a"], "app.stage", "code"), AB, STAGE, {
          collation: C,
        }),
      ],
    ])("%s → %s", (_, expected, world) => {
      expect(verdict(judge(world), "check")).toBe(expected)
    })
  })
})

describe("an EXCLUDE", () => {
  const DEFINITION = "EXCLUDE USING btree (sku WITH =)"
  const w = (o: {
    definition?: string
    code?: Old
    variants?: ReplayOutcome[]
    wanted?: string
  }): World => ({
    old: { code: o.code ?? { bare: ["sku"] } },
    now: { sku: {} },
    rules: [
      unique("goods", ["code"], {
        type: "x",
        unique: false,
        definition: o.definition ?? DEFINITION,
      }),
    ],
    replay: [
      replayed("constraint", ...(o.variants ?? [stood("x", DEFINITION)])),
    ],
    objects: [object("constraint", "x", ["x", o.wanted ?? DEFINITION])],
  })
  it.each<[string, string, World]>([
    ["the same rule", "replaced", w({})],
    [
      "another rule",
      "lost ruleGone",
      w({ wanted: `${DEFINITION} WHERE ((sku <> ''::text))` }),
    ],
    ["a rule that did not stand", "lost ruleGone", w({ variants: [FAILED] })],
    [
      "citext to text",
      "lost ruleGone",
      w({ code: { type: "public.citext", bare: ["sku"] } }),
    ],
    ["a column nobody takes", "unclaimed", w({ code: {} })],
    [
      "a column only an expression reads",
      "lost ruleGone",
      w({ code: { read: true } }),
    ],
    [
      "the whole row",
      "lost ruleGone",
      w({
        definition: "EXCLUDE USING btree (app.f(goods.*) WITH =)",
        variants: [stood("x", "EXCLUDE USING btree (app.f(good.*) WITH =)")],
        wanted: "EXCLUDE USING btree (app.f(good.*) WITH =)",
      }),
    ],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "exclusion")).toBe(expected)
  })
})

/* Зовнішній ключ */

type FkCase = Partial<Omit<ForeignKeyFacts, "pairs">> & {
  pairs?: [string, string][]
  from?: string
  to?: string
  schema?: string
  onPrimaryKey?: boolean
}
const foreignKey = (o: FkCase): GroupRule => {
  const { pairs, from, to, schema, onPrimaryKey, ...rest } = o
  return {
    ...head(from ?? "goods", "k"),
    schema: schema ?? "app",
    kind: "foreignKey",
    toSchema: "app",
    toTable: to ?? "owners",
    onPrimaryKey: onPrimaryKey ?? true,
    facts: {
      definition:
        "FOREIGN KEY (owner_id) REFERENCES app.owners(id) ON DELETE SET NULL",
      pairs: (pairs ?? [["owner_id", "id"]]).map(([a, b]) => ({
        from: a,
        to: b,
      })),
      match: "s",
      onUpdate: "a",
      onDelete: "a",
      deferrable: false,
      deferred: false,
      validated: true,
      ...rest,
    },
  }
}

describe("a foreign key", () => {
  const LINK = "lost linkLost"
  const ACTION = "lost actionChanged"
  const now = { owner: {}, org: {}, id: { type: "uuid" }, code: {} }
  const old: Record<string, Old> = {
    owner_id: { bare: ["owner"] },
    org_id: { bare: ["org"] },
    id: { type: "uuid", bare: ["id"], kept: true },
    sku: { bare: ["code"] },
  }
  const w = (
    was: FkCase,
    wanted?: FkCase,
    rest: Partial<World> = {}
  ): World => ({
    old,
    now,
    rules: [foreignKey(was)],
    desired:
      wanted === undefined
        ? []
        : [
            foreignKey({
              from: "good",
              pairs: [["owner", "id"]],
              ...wanted,
            }),
          ],
    ...rest,
  })
  const org = { ...now, org: { notNull: true } }
  const both = { ...org, owner: { notNull: true } }
  const SCOPED: [string, string][] = [
    ["org", "org_id"],
    ["owner", "id"],
  ]
  const PAIR: [string, string][] = [
    ["org_id", "org_id"],
    ["owner_id", "id"],
  ]
  /** Два бажані ключі тих самих колонок на ту саму таблицю. */
  const beside = (
    was: FkCase,
    first: FkCase,
    second: FkCase,
    columns: World["now"] = org
  ): World => {
    const one = (wanted: FkCase) => w(was, wanted, { now: columns })
    return {
      ...one(first),
      desired: [...one(first).desired!, ...one(second).desired!],
    }
  }
  /** Самопосилання: назви обох боків веде перехід. */
  const self = (was: FkCase, pairs: [string, string][]) =>
    w({ to: "goods", ...was }, { to: "good", pairs })

  it.each<[string, string, World]>([
    ["the same key", "replaced", w({}, {})],
    ["no desired key", LINK, w({})],
    ["a key to another table", LINK, w({}, { to: "others" })],
    ["a key to another column", LINK, w({}, { pairs: [["owner", "code"]] })],
    ["a key of another column", LINK, w({}, { pairs: [["org", "id"]] })],
    // Складений ключ із порожнім скоупом не перевіряє нічого
    [
      "a composite key with a mandatory scope",
      "replaced",
      w({}, { pairs: SCOPED }, { now: org }),
    ],
    ["a composite key with an optional scope", LINK, w({}, { pairs: SCOPED })],
    [
      "a composite key whose scope a row rule makes mandatory",
      "replaced",
      w({}, { pairs: SCOPED }, { checks: ["CHECK ((org IS NOT NULL))"] }),
    ],
    [
      "a simple key for a composite one",
      LINK,
      w({ pairs: PAIR }, {}, { now: both }),
    ],
    ["MATCH FULL on one column", "replaced", w({ match: "f" }, {})],
    [
      "MATCH FULL on several optional columns",
      LINK,
      w({ match: "f", pairs: PAIR }, { pairs: SCOPED }, { now: org }),
    ],
    [
      "MATCH FULL on several mandatory columns",
      "replaced",
      w({ match: "f", pairs: PAIR }, { pairs: SCOPED }, { now: both }),
    ],
    [
      "MATCH FULL on both sides",
      "replaced",
      w({ match: "f", pairs: PAIR }, { match: "f", pairs: SCOPED }),
    ],
    [
      "RESTRICT for NO ACTION",
      "replaced",
      w({ onDelete: "r", onUpdate: "r" }, {}),
    ],
    ["the same cascade", "replaced", w({ onDelete: "c" }, { onDelete: "c" })],
    ["a cascade that goes", ACTION, w({ onDelete: "c" }, {})],
    ["a cascade that comes", ACTION, w({}, { onDelete: "c" })],
    // Діють усі бажані ключі разом, а не найближчий до старого
    ["a cascade of a second key", ACTION, beside({}, {}, { onDelete: "c" })],
    [
      "a cascade of a second key whose scope is optional",
      ACTION,
      beside({}, {}, { onDelete: "c", pairs: SCOPED }, now),
    ],
    ["SET NULL of a second key", ACTION, beside({}, {}, { onDelete: "n" })],
    ["SET DEFAULT of a second key", ACTION, beside({}, {}, { onDelete: "d" })],
    [
      "an update cascade of a second key",
      ACTION,
      beside({}, {}, { onUpdate: "c" }),
    ],
    [
      // Котрий спрацює першим, каже порядок створення, а його факти не несуть
      "a cascade beside a key without an action",
      ACTION,
      beside({ onDelete: "c" }, { onDelete: "c" }, {}),
    ],
    [
      "SET NULL beside a key without an action",
      ACTION,
      beside({ onDelete: "n" }, { onDelete: "n" }, {}),
    ],
    [
      "a cascade beside RESTRICT",
      ACTION,
      beside({ onDelete: "c" }, { onDelete: "c" }, { onDelete: "r" }),
    ],
    [
      "a cascade beside SET NULL",
      ACTION,
      beside({ onDelete: "c" }, { onDelete: "c" }, { onDelete: "n" }),
    ],
    [
      "a cascade of every key",
      "replaced",
      beside({ onDelete: "c" }, { onDelete: "c" }, { onDelete: "c" }),
    ],
    [
      "a cascade only in the key whose scope is optional",
      ACTION,
      beside({ onDelete: "c" }, {}, { onDelete: "c", pairs: SCOPED }, now),
    ],
    [
      "a cascade of a key over a part of the columns",
      ACTION,
      beside({ pairs: PAIR }, { pairs: SCOPED }, { onDelete: "c" }, both),
    ],
    [
      "a key over a part of the columns without an action",
      "replaced",
      beside({ pairs: PAIR }, { pairs: SCOPED }, {}, both),
    ],
    [
      "only a key over a part of the columns",
      LINK,
      w({ pairs: PAIR, onDelete: "c" }, { onDelete: "c" }, { now: both }),
    ],
    ["a cascade without a key", LINK, w({ onDelete: "c" })],
    ["a cascade of an update", ACTION, w({ onUpdate: "c" }, {})],
    ["the same SET NULL", "replaced", w({ onDelete: "n" }, { onDelete: "n" })],
    [
      "SET NULL of one column of a composite key",
      ACTION,
      w(
        {
          onDelete: "n",
          pairs: PAIR,
          definition:
            "FOREIGN KEY (org_id, owner_id) REFERENCES app.owners(org_id, id) ON DELETE SET NULL (owner_id)",
        },
        { onDelete: "n", pairs: SCOPED }
      ),
    ],
    [
      "a key of the group to its own table",
      "replaced",
      self({}, [["owner", "id"]]),
    ],
    // Зміну `id` виду забороняє його тригер
    [
      "an update cascade that comes to the id of a kind",
      "replaced",
      w(
        { to: "goods" },
        { to: "good", pairs: [["owner", "id"]], onUpdate: "c" }
      ),
    ],
    [
      "an update cascade to the id of a kind that becomes RESTRICT",
      "replaced",
      w(
        { to: "goods", onUpdate: "c" },
        { to: "good", pairs: [["owner", "id"]], onUpdate: "r" }
      ),
    ],
    [
      "an update cascade that comes over another column beside the id of a kind",
      ACTION,
      w(
        { to: "goods" },
        {
          to: "good",
          pairs: [
            ["owner", "id"],
            ["org", "code"],
          ],
          onUpdate: "c",
        },
        { now: org }
      ),
    ],
    [
      "an update cascade to the id of a kind",
      "replaced",
      self({ onUpdate: "c" }, [["owner", "id"]]),
    ],
    [
      "an update cascade to another column of a kind",
      ACTION,
      self({ onUpdate: "c", pairs: [["owner_id", "sku"]] }, [
        ["owner", "code"],
      ]),
    ],
    [
      "columns nobody takes",
      "unclaimed",
      w({ onDelete: "n" }, undefined, { old: { owner_id: {} } }),
    ],
    [
      "a cascade over columns nobody takes",
      LINK,
      w({ onDelete: "c" }, undefined, { old: { owner_id: {} } }),
    ],
    [
      "one of two columns nobody takes",
      LINK,
      w({ pairs: PAIR }, undefined, { old: { ...old, org_id: {} } }),
    ],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "foreignKey")).toBe(expected)
  })

  it.each<[string, string, ForeignKeyFacts["onDelete"]]>([
    ["keeps its cascade", "replaced", "c"],
    ["loses its cascade", ACTION, "a"],
  ])(
    "judges a key apart from another reference in the same scope: the first %s → %s",
    (_, expected, onDelete) => {
      // Спільна в них лише колонка скоупу
      const pair = (org: string, column: string): FkCase => ({
        pairs: [
          [org, "org_id"],
          [column, "id"],
        ],
      })
      const wanted = { from: "good" }
      const f = judge({
        old: {
          org_id: { bare: ["org"] },
          parent_id: { bare: ["parent"] },
          analog_id: { bare: ["analog"] },
        },
        now: { org: { notNull: true }, parent: {}, analog: {} },
        rules: [
          foreignKey({ ...pair("org_id", "parent_id"), onDelete: "c" }),
          { ...foreignKey(pair("org_id", "analog_id")), name: "analog" },
        ],
        desired: [
          foreignKey({ ...pair("org", "parent"), ...wanted, onDelete }),
          foreignKey({ ...pair("org", "analog"), ...wanted }),
        ],
      })
      expect(verdict(f, "foreignKey")).toBe(expected)
      expect(verdict(f, "foreignKey", "analog")).toBe("replaced")
    }
  )

  it("judges a key that shares the id of a kind and adds a column of its own", () => {
    const pairs: [string, string][] = [
      ["org", "org"],
      ["owner", "id"],
    ]
    const world = w(
      {
        to: "goods",
        pairs: [
          ["org_id", "org_id"],
          ["owner_id", "id"],
        ],
      },
      { to: "good", pairs },
      { now: both }
    )
    const other = foreignKey({
      from: "good",
      to: "good",
      pairs: [
        ["owner", "id"],
        ["code", "code"],
      ],
      onDelete: "c",
    })
    expect(verdict(judge(world), "foreignKey")).toBe("replaced")
    expect(
      verdict(
        judge({ ...world, desired: [...world.desired!, other] }),
        "foreignKey"
      )
    ).toBe(ACTION)
  })

  it("names each action that changed once, whatever the order of the desired keys", () => {
    const world = w({ onDelete: "c", onUpdate: "c" }, {})
    const other = foreignKey({
      from: "good",
      pairs: [["owner", "id"]],
      onDelete: "n",
    })
    const lost = [
      [...world.desired!, other],
      [other, ...world.desired!],
    ].map((desired) => judge({ ...world, desired }).lost)
    expect(lost[0]).toEqual([
      {
        kind: "foreignKey",
        schema: "app",
        table: "goods",
        name: "k",
        definition:
          "FOREIGN KEY (owner_id) REFERENCES app.owners(id) ON DELETE SET NULL",
        consequence: "actionChanged",
        link: { columns: ["owner_id"], to: { schema: "app", table: "owners" } },
        changes: [
          { on: "delete", was: "c", now: "a" },
          { on: "update", was: "c", now: "a" },
        ],
      },
    ])
    expect(lost[1]).toEqual(lost[0])
  })

  // Порядок колонок — ключа, назви — старі й тоді, коли ціль теж переїжджає
  it("names the columns of the key and its target in old names", () => {
    const world = self({ pairs: PAIR }, [["owner", "code"]])
    expect(judge(world).lost).toEqual([
      expect.objectContaining({
        consequence: "linkLost",
        link: {
          columns: ["org_id", "owner_id"],
          to: { schema: "app", table: "goods" },
        },
      }),
    ])
  })

  describe("from a table outside the group", () => {
    const incoming = (o: FkCase, wanted?: FkCase, rest: Partial<World> = {}) =>
      w(
        { from: "orders", to: "goods", pairs: [["good_id", "id"]], ...o },
        wanted === undefined
          ? undefined
          : {
              from: "orders",
              to: "good",
              pairs: [["good_id", "id"]],
              ...wanted,
            },
        rest
      )
    const outside = { schema: "crm" }
    it.each<[string, string, World, boolean]>([
      ["inside the plan, held", "replaced", incoming({}, {}), true],
      ["inside the plan, gone", LINK, incoming({}), true],
      [
        "inside the plan, another action",
        ACTION,
        incoming({ onDelete: "c" }, {}),
        true,
      ],
      [
        "to a column nobody takes",
        LINK,
        incoming({ pairs: [["good_id", "sku"]] }, undefined, {
          old: { ...old, sku: {} },
        }),
        true,
      ],
      [
        "outside the plan with an action",
        "outsideKeys",
        incoming({ ...outside, onDelete: "c" }),
        false,
      ],
      [
        "outside the plan with an update action",
        "outsideKeys",
        incoming({ ...outside, onUpdate: "n" }),
        false,
      ],
      [
        "outside the plan without an action",
        "silent",
        incoming({ ...outside, onDelete: "r" }),
        false,
      ],
      [
        "outside the plan, not on the primary key",
        LINK,
        incoming({ ...outside, onPrimaryKey: false }),
        true,
      ],
      [
        "outside the plan, on a primary key that goes",
        LINK,
        incoming(outside, undefined, { keyStays: false }),
        true,
      ],
    ])("%s → %s", (_, expected, world, judged) => {
      const f = judge(world)
      expect(verdict(f, "foreignKey")).toBe(expected)
      expect(f.judged.foreignKeys.length > 0).toBe(judged)
    })

    // Один факт — одна згода: видалення таблиці просить свій крок
    it.each<[string, string[], string[], FkCase, string]>([
      ["that the plan drops", ["orders"], [], {}, "tableDropped"],
      [
        "that the plan drops, on a unique rule that goes",
        ["orders"],
        [],
        { onPrimaryKey: false, onDelete: "c" },
        "tableDropped",
      ],
      ["that stays", ["orders"], ["orders"], {}, "lost"],
      ["that the model does not see", [], [], {}, "lost"],
      ["next to one that goes", ["orders", "logs"], ["orders"], {}, "lost"],
    ])("the key of a table %s", (_, source, desired, key, expected) => {
      const f = judge(incoming(key, undefined, { others: { source, desired } }))
      const silent = f.silent.filter((r) => r.kind === "foreignKey")
      expect([
        ...f.lost.map(() => "lost"),
        ...silent.map((r) => r.why),
      ]).toEqual([expected])
      // Окремий крок, що знімає ключ перед таблицею, другої згоди не просить
      expect(f.judged.foreignKeys).toEqual([
        { schema: "app", table: "orders", name: "k" },
      ])
    })

    it("carries the action of a key that stays", () => {
      expect(
        judge(incoming({ ...outside, onDelete: "c" })).outsideKeys
      ).toEqual([
        {
          kind: "foreignKey",
          schema: "crm",
          table: "orders",
          name: "k",
          toSchema: "app",
          toTable: "goods",
          onDelete: "c",
          onUpdate: "a",
        },
      ])
    })
  })
})

/* Вираз, identity, домен, енам */

describe("a computed column", () => {
  const w = (rest: Old = {}): World => ({
    old: {
      twice: {
        ...INT,
        bare: ["total"],
        generated: { expression: "(sum * 2)" },
        ...rest,
      },
    },
    now: { total: INT },
  })
  it.each<[string, string, World]>([
    ["a plain column", "lost notComputed", w()],
    ["a column nobody takes", "unclaimed", w({ bare: undefined })],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "expression", "twice")).toBe(expected)
  })
})

describe("a default value", () => {
  const SERIAL = "nextval('app.goods_no_seq'::regclass)"
  const w = (was: string, rest: Old = {}): World => ({
    old: {
      no: { ...INT, bare: ["number"], notNull: true, default: was, ...rest },
    },
    now: { number: INT },
  })
  const LOST = "lost notComputed"
  it.each<[string, string, World]>([
    ["serial", LOST, w(SERIAL)],
    ["a qualified call", LOST, w(`pg_catalog.${SERIAL}`)],
    ["a call inside a wider expression", LOST, w(`('A'::text || ${SERIAL})`)],
    ["a sequence named as text", LOST, w("nextval(('app.s'::text)::regclass)")],
    ["a column nobody takes", "unclaimed", w(SERIAL, { bare: undefined })],
    // Решта типових значень — кількість у підсумку, а не правило
    ["a constant", "", w("1")],
    ["a function", "", w("app.nextval('x'::text)")],
    ["a literal that only looks like a call", "", w("'nextval(x)'::text")],
  ])("%s → %j", (_, expected, world) => {
    expect(verdict(judge(world), "sequenceDefault", "no")).toBe(expected)
  })

  it("keeps the line of NOT NULL beside it and carries the definition", () => {
    expect(judge(w(SERIAL)).lost.map((r) => [r.kind, r.definition])).toEqual([
      ["notNull", "NOT NULL"],
      ["sequenceDefault", `DEFAULT ${SERIAL}`],
    ])
  })
})

describe("an identity column", () => {
  const w = (rest: Old = {}): World => ({
    old: {
      no: {
        ...INT,
        bare: ["number"],
        identity: { generation: "always", sequence: "s" },
        ...rest,
      },
    },
    now: { number: INT },
  })
  it.each<[string, string, World]>([
    ["a plain column", "lost notComputed", w()],
    ["a column nobody takes", "unclaimed", w({ bare: undefined })],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "identity", "no")).toBe(expected)
  })
})

describe("a domain", () => {
  const LABEL = {
    schema: "app",
    name: "label",
    notNull: true,
    checks: [
      { name: "label_check", definition: "CHECK ((length(VALUE) > 2))" },
    ],
  }
  const WORD = {
    schema: "app",
    name: "word",
    notNull: false,
    checks: [
      {
        name: "word_check",
        definition: "CHECK ((VALUE = ANY (ARRAY['abc'::text, 'bcd'::text])))",
      },
    ],
  }
  const LENGTH = "CHECK ((length(sku) > 2))"
  const replay = (
    link: typeof LABEL,
    ...variants: ReplayOutcome[]
  ): RuleReplay => ({
    rule: {
      kind: "domain",
      schema: "app",
      table: "goods",
      column: "code",
      domain: { schema: "app", name: link.name },
      name: link.checks[0]!.name,
    },
    variants,
  })
  const w = (o: {
    code?: Old
    sku?: Partial<CatalogColumn>
    checks?: string[]
    variants?: ReplayOutcome[]
  }): World => ({
    old: {
      code: {
        type: "app.label",
        live: { domainBase: TEXT, domains: [LABEL, WORD] },
        ...(o.code ?? { bare: ["sku"] }),
      },
    },
    now: { sku: o.sku ?? {}, filled: { notNull: true } },
    replay: [
      replay(LABEL, ...(o.variants ?? [stood("c", LENGTH)])),
      replay(WORD, FAILED),
    ],
    checks: o.checks ?? [],
  })
  const GONE = "lost ruleGone"
  const LIST = "CHECK ((sku = ANY (ARRAY['bcd'::text])))"
  it.each<[string, [string, string, string], World]>([
    ["a plain text column", [GONE, GONE, GONE], w({})],
    [
      "the rules of the column",
      ["replaced", "replaced", "replaced"],
      w({ sku: { notNull: true }, checks: [LENGTH, LIST] }),
    ],
    [
      "an optional column beside a mandatory expression over it",
      [GONE, GONE, GONE],
      w({ code: { bare: ["sku"], only: ["filled"] } }),
    ],
    // Кожна ланка — своє правило
    [
      "the rule of the outer link only",
      [GONE, "replaced", GONE],
      w({ checks: [LENGTH] }),
    ],
    [
      "the rule of the inner link only",
      [GONE, GONE, "replaced"],
      w({ checks: [LIST] }),
    ],
    [
      "a rule that did not stand",
      [GONE, GONE, GONE],
      w({ checks: [LENGTH], variants: [FAILED] }),
    ],
    [
      "the same domain",
      ["replaced", "replaced", "replaced"],
      w({ sku: { type: "app.label" } }),
    ],
    [
      "a column nobody takes",
      ["unclaimed", "unclaimed", "unclaimed"],
      w({ code: {} }),
    ],
    [
      "a column only an expression reads",
      [GONE, GONE, GONE],
      w({ code: { read: true }, checks: [LENGTH, LIST] }),
    ],
  ])("%s → %s", (_, expected, world) => {
    const f = judge(world)
    expect([
      verdict(f, "domain", "app.label"),
      verdict(f, "domain", "label_check"),
      verdict(f, "domain", "word_check"),
    ]).toEqual(expected)
  })
})

describe("an enum", () => {
  const w = (
    code: Old,
    checks: string[],
    sku: Partial<CatalogColumn> = {}
  ) => ({
    old: { code: { ...STAGE, ...code } },
    now: { sku },
    checks,
  })
  const list = (...labels: string[]) => [
    `CHECK ((sku = ANY (ARRAY[${labels.map((l) => `'${l}'::text`).join(", ")}])))`,
  ]
  const taken = { bare: ["sku"] }
  it.each<[string, string, World]>([
    ["the same labels", "replaced", w(taken, list("b", "a"))],
    ["a wider list", "lost anyValue", w(taken, list("a", "b", "c"))],
    ["no list", "lost anyValue", w(taken, [])],
    ["the same enum", "replaced", w(taken, [], { type: "app.stage" })],
    [
      "an expression over the column",
      "lost anyValue",
      w({ only: ["sku"] }, list("a", "b")),
    ],
    ["a column nobody takes", "unclaimed", w({}, [])],
    [
      "a label with a quote",
      "replaced",
      w({ ...taken, live: { enumLabels: ["it's", "b"] } }, list("it''s")),
    ],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "enum", "app.stage")).toBe(expected)
  })
})

it.each<[string, string, Old]>([
  ["stays", "replaced", { kept: true, bare: ["tags"] }],
  ["is copied to a new column", "lost elementsNotProven", { bare: ["tags"] }],
  ["is read by an expression", "lost elementsNotProven", { read: true }],
  ["nobody takes", "unclaimed", {}],
])("an array of an enum that %s → %s", (_, expected, fate) => {
  const type = "app.stage[]"
  const f = judge({
    old: { tags: { type, live: { arrayOf: "enum" }, ...fate } },
    now: { tags: { type } },
  })
  expect(verdict(f, "enum", type)).toBe(expected)
})

/* Тригер, правило перезапису */

const reaction = (
  kind: "trigger" | "rule",
  definition: string,
  enabled: ReactionFacts["enabled"] = "O"
): GroupRule => ({
  ...head("goods", "k"),
  kind,
  facts: { definition, enabled },
})

describe("a trigger", () => {
  const LOST = "lost reactionLost"
  const trigger = (
    table: string,
    o: { event?: string; when?: string; fn?: string; name?: string }
  ) =>
    `CREATE TRIGGER ${o.name ?? "k"} BEFORE ${o.event ?? "UPDATE"} ON app.${table} FOR EACH ROW ${o.when === undefined ? "" : `WHEN (${o.when}) `}EXECUTE FUNCTION ${o.fn ?? "app.touch()"}`
  type Shape = Parameters<typeof trigger>[1]
  const w = (o: {
    was?: Shape
    now?: Shape | null
    enabled?: ReactionFacts["enabled"]
    variants?: ReplayOutcome[]
    code?: Old
    sku?: Partial<CatalogColumn>
  }): World => ({
    old: { code: { bare: ["sku"], ...o.code }, legacy: {} },
    now: { sku: o.sku ?? {} },
    rules: [reaction("trigger", trigger("goods", o.was ?? {}), o.enabled)],
    replay: [
      replayed(
        "trigger",
        ...(o.variants ?? [
          { status: "trigger", definition: trigger("good", o.was ?? {}) },
        ])
      ),
    ],
    triggers:
      o.now === null ? [] : [trigger("good", { ...o.now, name: "sub" })],
  })
  const CHANGED = { when: "(old.sku IS DISTINCT FROM new.sku)" }
  const WHOLE = { when: "(old.* IS DISTINCT FROM new.*)" }
  const FILLED = { when: "(new.sku <> ''::text)" }
  it.each<[string, string, World]>([
    ["a subscription with the same handler", "replaced", w({})],
    ["no subscription", LOST, w({ now: null })],
    ["another handler", LOST, w({ now: { fn: "app.other()" } })],
    [
      "the same name in another schema",
      LOST,
      w({ now: { fn: "crm.touch()" } }),
    ],
    ["another event", LOST, w({ now: { event: "INSERT" } })],
    ["another condition", LOST, w({ was: FILLED, now: CHANGED })],
    ["a condition that the desired state adds", LOST, w({ now: CHANGED })],
    [
      "UPDATE OF the column under whenChanged",
      "replaced",
      w({ was: { event: "UPDATE OF sku" }, now: CHANGED }),
    ],
    ["a definition that did not stand", LOST, w({ variants: [FAILED] })],
    ["a definition that was not replayed", LOST, { ...w({}), replay: [] }],
    ["the same condition", "replaced", w({ was: FILLED, now: FILLED })],
    [
      "the same condition over citext",
      LOST,
      w({ was: FILLED, now: FILLED, code: { type: "public.citext" } }),
    ],
    [
      "the same change of a wider number",
      "replaced",
      w({ was: CHANGED, now: CHANGED, code: INT, sku: NUM }),
    ],
    [
      "the same change of a narrower number",
      LOST,
      w({ was: CHANGED, now: CHANGED, code: NUM, sku: INT }),
    ],
    [
      "the same change of citext",
      LOST,
      w({ was: CHANGED, now: CHANGED, code: { type: "public.citext" } }),
    ],
    [
      "the same change of an enum",
      "replaced",
      w({ was: CHANGED, now: CHANGED, code: STAGE }),
    ],
    [
      "another condition over an enum",
      LOST,
      w({ was: FILLED, now: FILLED, code: STAGE }),
    ],
    // Рядок цілим має вже інший набір колонок
    ["the whole row", LOST, w({ was: WHOLE, now: WHOLE })],
    ["a disabled trigger", "inactive", w({ enabled: "D", now: null })],
    ["a trigger for replicas only", "inactive", w({ enabled: "R" })],
    ["a trigger that fires always", LOST, w({ enabled: "A" })],
  ])("%s → %s", (_, expected, world) => {
    expect(verdict(judge(world), "trigger")).toBe(expected)
  })

  it.each<[string, string, string[]]>([
    ["the service date", "replaced", ["updated_at"]],
    ["another column", LOST, ["sku"]],
  ])("moddatetime of %s → %s", (_, expected, bare) => {
    const definition = (table: string) =>
      trigger(table, { fn: "public.moddatetime('changed')" })
    const f = judge({
      old: { changed: { bare } },
      now: { updated_at: {}, sku: {} },
      rules: [reaction("trigger", definition("goods"))],
      replay: [
        replayed("trigger", {
          status: "trigger",
          definition: definition("good"),
        }),
      ],
      triggers: [
        "CREATE TRIGGER good_simetra_touch BEFORE INSERT OR UPDATE ON app.good FOR EACH ROW EXECUTE FUNCTION simetra.touch()",
      ],
    })
    expect(verdict(f, "trigger")).toBe(expected)
  })

  it("names the old columns that UPDATE OF watched, and only then", () => {
    const narrowed = (was: Shape) =>
      judge(w({ was, now: CHANGED })).replaced.filter(
        (r) => r.kind === "trigger"
      )
    const rule = { kind: "trigger", schema: "app", table: "goods", name: "k" }
    expect(narrowed({ event: "UPDATE OF sku" })).toEqual([
      { ...rule, narrowed: ["code"] },
    ])
    expect(narrowed(CHANGED)).toEqual([rule])
  })

  it("names the function", () => {
    expect(judge(w({ now: null })).lost).toMatchObject([
      { kind: "trigger", reaction: "app.touch" },
    ])
  })
})

it.each<[string, ReactionFacts["enabled"]]>([
  ["lost reactionLost", "O"],
  ["inactive", "D"],
  ["inactive", "R"],
  ["lost reactionLost", "A"],
])("a rewrite rule → %s", (expected, enabled) => {
  const f = judge({
    old: { code: {} },
    rules: [
      reaction(
        "rule",
        "CREATE RULE k AS ON DELETE TO app.goods DO NOTIFY goods",
        enabled
      ),
    ],
  })
  expect(verdict(f, "rule")).toBe(expected)
  expect(f.lost.map((r) => "reaction" in r && r.reaction)).toEqual(
    expected === "inactive" ? [] : ["DELETE"]
  )
})

/* Підсумок і форма присуду */

it.each<[string, string, string[], boolean]>([
  ["character varying(20)", "text", [TEXT], true],
  ["character varying(20)", "a longer one", ["character varying(30)"], true],
  ["character varying(20)", "the same", ["character varying(20)"], false],
  ["character varying(20)", "a shorter one", ["character varying(10)"], false],
  [
    "character varying(20)",
    "a longer and the same",
    ["character varying(30)", VARCHAR],
    false,
  ],
  ["numeric(15,2)", "a wider number", ["numeric(16,2)"], true],
  ["numeric(15,2)", "more digits after the point", ["numeric(16,3)"], true],
  ["numeric(15,2)", "fewer digits before the point", ["numeric(14,2)"], false],
  ["numeric(5,0)", "an integer", ["integer"], true],
  ["text", "a shorter one", [VARCHAR], false],
])("%s to %s: widened — %j, %s", (was, _, now, widened) => {
  const images = now.map((_, i) => `n${i}`)
  const f = judge({
    old: { code: { type: was, bare: images }, unused: { type: was } },
    now: Object.fromEntries(now.map((type, i) => [`n${i}`, { type }])),
  })
  expect(f.widened).toEqual(
    widened
      ? [{ schema: "app", table: "goods", column: "code", was, now: now[0] }]
      : []
  )
})

it("puts every rule in one list, in an order that the facts do not set", () => {
  const rules: GroupRule[] = [
    { ...check("CHECK ((code <> ''::text))", ["code"]), name: "z" },
    { ...check("CHECK ((code <> 'a'::text))", ["code"]), name: "a" },
    { ...head("goods", "p"), kind: "policy", facts: null },
  ]
  const world: World = {
    old: { code: { notNull: true, kept: true, bare: ["sku"] } },
    now: { sku: {} },
    rules,
  }
  const f = judge(world)
  expect(f.lost.map((r) => r.name)).toEqual(["a", "z", "code"])
  expect(judge({ ...world, rules: [...rules].reverse() })).toEqual(f)
  // Крок двигуна називає колонку вже новими назвами
  expect(f.judged.notNull).toEqual([
    {
      schema: "app",
      table: "goods",
      column: "code",
      to: { table: "good", column: "sku" },
    },
  ])
  expect(() => judge({ ...world, rules: [rules[0]!, rules[0]!] })).toThrow(
    "judged twice"
  )
})
