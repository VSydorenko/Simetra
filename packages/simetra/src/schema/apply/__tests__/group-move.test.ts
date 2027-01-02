import { beforeAll, describe, expect, it } from "vitest"
import {
  compile,
  loadSqlParser,
  renderMessage,
  type CompiledModel,
  type SqlParser,
} from "simetra/compiler"
import { catalogFromSnapshot, type CatalogTable } from "simetra/model"
import {
  buildGroupMove,
  columnTakers,
  groupMoveSteps,
  readGroupRules,
  readLiveColumns,
  type GroupDescription,
  type GroupJoin,
  type GroupMove,
  type GroupRule,
  type GroupTable,
  type IdentityOptions,
  type LiveColumn,
} from "simetra/schema"
import {
  acceptDebt,
  catalog,
  customTable,
  metaFiles,
  organization,
  project,
  scopedProject,
  uuid,
} from "../../../compiler/__tests__/helpers"
import { compiledPolicyDomain } from "../../../compiler/__tests__/fixtures/rights"

/**
 * Перехід групи прийнятих таблиць (спека промоції §5): доля кожної колонки й
 * кроки 1–5 дослівно. Знімки до й після — зі справжнього компілятора; сам
 * запит правил і виконання кроків доводить DB-тест групи.
 */

type Json = Record<string, unknown>
const col = (
  n: number,
  name: string,
  type: string | Json,
  rest: Json = {}
) => ({
  id: uuid(n),
  name,
  physicalName: name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
  ...(typeof type === "string" ? { type } : type),
  ...rest,
})
const idCol = (n: number) => col(n, "id", "UUID", { notNull: true })
const foreignKey = (name: string, column: string, target: string) => ({
  name,
  columns: [column],
  references: {
    object: { kind: "CustomTable", name: target },
    columns: ["id"],
  },
})
const old = (name: string, physicalName: string, n: number, rest: Json) =>
  customTable(name, {
    id: uuid(n),
    physicalName,
    kindLabel: physicalName,
    primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
    ...rest,
  })
const kind = (name: string, physicalName: string, n: number, rest: Json) =>
  catalog(name, {
    id: uuid(n),
    physicalName,
    kindLabel: physicalName,
    numbering: false,
    descriptionLength: 100,
    ...rest,
  })

const files = (objects: Json[], head: Json = {}) => ({
  "project.meta.json": { ...project(), ...head, defaultSchema: "app" },
  ...Object.fromEntries(
    objects.map((o) => {
      const dir =
        o.kind === "Catalog"
          ? "catalogs"
          : o.kind === "CustomTable"
            ? "custom-tables"
            : "information-registers"
      return [`${dir}/${String(o.name)}/${String(o.name)}.meta.json`, o]
    })
  ),
})

async function compiled(objects: Json[], head?: Json): Promise<CompiledModel> {
  const r = await compile(await acceptDebt(metaFiles(files(objects, head))))
  if (r.model === undefined)
    throw new Error(r.diagnostics.map((d) => `${d.code}: ${d.message}`).join())
  return r.model
}

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

interface Models {
  before: CompiledModel
  after: CompiledModel
}

function build(
  { before, after }: Models,
  tables: GroupDescription["tables"],
  reshape: (tables: CatalogTable[]) => CatalogTable[] = (t) => t,
  facts: Record<string, LiveColumn> = {}
) {
  const live = reshape(catalogFromSnapshot(before.physical).tables)
  return buildGroupMove({
    group: { tables },
    before: before.physical,
    after: after.physical,
    catalog: { tables: live },
    columns: new Map(
      live.flatMap((t) =>
        t.columns.map((c) => [
          JSON.stringify([t.schema, t.name, c.name]),
          facts[c.name] ?? {},
        ])
      )
    ),
    parse,
  })
}

function moved(...args: Parameters<typeof build>): GroupMove {
  const r = build(...args)
  if (!r.ok) throw new Error(r.diagnostics.map((d) => d.message).join())
  return r.move
}
const only = (move: GroupMove): GroupTable => move.tables[0]!

type Rule = Record<string, unknown>
const rule = (kind: string, table: string, name: string): Rule => ({
  kind,
  schema: "app",
  table,
  name,
  toSchema: null,
  toTable: null,
  onPrimaryKey: null,
})
const key = (
  table: string,
  name: string,
  toTable: string,
  onPrimaryKey = true
): Rule => ({
  ...rule("foreignKey", table, name),
  toSchema: "app",
  toTable,
  onPrimaryKey,
})

const steps = (move: GroupMove, rules: Rule[] = []) =>
  groupMoveSteps(rules as unknown as GroupRule[], move)
const sql = (move: GroupMove, rules?: Rule[]) =>
  steps(move, rules).map((s) => s.sql)
const at = (name: string) => ({ schema: "app", name })

/** Прийнята `goods` стає довідником `good`. */
const goods = async (
  columns: Json[],
  attributes: Json[],
  physicalName = "good"
): Promise<Models> => ({
  before: await compiled([
    old("Good", "goods", 1, { columns: [idCol(10), ...columns] }),
  ]),
  after: await compiled([kind("Good", physicalName, 1, { attributes })]),
})
const TITLE = col(11, "title", "Text", { notNull: true })
const ID = { column: "id", expression: "id" }
const DESCRIPTION = { column: "description", expression: "goods.title" }

describe("the fate of a column", () => {
  it("keeps a bare column of the same type and defers the rest", async () => {
    const models = await goods(
      [
        TITLE,
        col(12, "code", "Text"),
        col(13, "price", { type: "Numeric", precision: 12, scale: 3 }),
        col(14, "note", "Text"),
        col(15, "shade", "Text"),
        col(16, "legacy", "Integer"),
      ],
      [
        col(12, "sku", "Text"),
        col(13, "price", { type: "Numeric", precision: 10, scale: 2 }),
        col(17, "first", "Text"),
        col(18, "second", "Text"),
        col(19, "tint", "Text"),
      ]
    )
    const table = only(
      moved(models, [
        {
          table: at("goods"),
          values: [
            // Порядок опису інший за порядок колонок виду
            { column: "tint", expression: "lower(shade) || code" },
            { column: "second", expression: "note" },
            { column: "first", expression: "goods.note" },
            { column: "price", expression: "price" },
            { column: "sku", expression: "code" },
            DESCRIPTION,
            ID,
          ],
        },
      ])
    )
    expect(table.kept).toEqual([
      { from: "id", to: "id" },
      // Читання виразом `tint` долі не міняє
      { from: "code", to: "sku" },
    ])
    expect(table.deferred.map((c) => [c.from, c.to, c.type, c.use])).toEqual([
      ["title", "simetra_old_title", "text", "taken"],
      ["price", "simetra_old_price", "numeric(12,3)", "taken"],
      ["note", "simetra_old_note", "text", "taken"],
      ["shade", "simetra_old_shade", "text", "read"],
      ["legacy", "simetra_old_legacy", "integer", "unused"],
    ])
    expect(table.computed).toEqual([
      {
        column: "description",
        type: "character varying(100)",
        expression: "goods.title",
      },
      { column: "price", type: "numeric(10,2)", expression: "price" },
      { column: "first", type: "text", expression: "goods.note" },
      { column: "second", type: "text", expression: "note" },
      { column: "tint", type: "text", expression: "lower(shade) || code" },
    ])
  })

  it("reads a column of the own table only", async () => {
    const models = await goods(
      [TITLE, col(12, "zone", "Text"), col(13, "code", "Text")],
      [col(17, "area", "Text")]
    )
    const table = only(
      moved(models, [
        {
          table: at("goods"),
          values: [ID, DESCRIPTION, { column: "area", expression: "z.code" }],
          joins: [
            {
              alias: "z",
              schema: "app",
              table: "zones",
              on: [{ column: "name", expression: "goods.zone" }],
            },
          ],
        },
      ])
    )
    expect(table.kept).toEqual([{ from: "id", to: "id" }])
    // `z.code` — колонка джерела, а не однойменна своя; `zone` читає з'єднання
    expect(table.deferred.map((c) => [c.from, c.use])).toEqual([
      ["title", "taken"],
      ["zone", "read"],
      ["code", "unused"],
    ])
  })

  const join = (
    alias: string,
    table: string,
    expression: string
  ): GroupJoin => ({
    alias,
    schema: "app",
    table,
    on: [{ column: "name", expression }],
  })
  it.each([
    ["a column", "z.phone", ["read", "read", "unused"]],
    ["a bare column of the source", "phone", ["read", "read", "unused"]],
    ["the whole row", "z::text", ["read", "read", "read"]],
    ["every column", "app.show(z.*)", ["read", "read", "read"]],
    ["nothing of it", "goods.zone", ["unused", "read", "unused"]],
    // Голе ім'я — спершу колонка джерела, далі псевдонім
    [
      "a bare column named as an earlier alias",
      "phone",
      ["read", "read", "unused"],
      { before: [join("phone", "anchors", "goods.zone")] },
    ],
    [
      "a column that only the next join reads",
      "goods.zone",
      ["unused", "read", "read"],
      { after: [join("y", "anchors", "z.spare")] },
    ],
  ] as [
    string,
    string,
    string[],
    { before?: GroupJoin[]; after?: GroupJoin[] }?,
  ][])(
    "sees what another table of the group reads through a join: %s",
    async (_, expression, uses, { before = [], after = [] } = {}) => {
      const zone = [
        { ...TITLE, id: uuid(21) },
        col(22, "phone", "Text", { notNull: true }),
        col(23, "name", "Text"),
        col(24, "spare", "Text"),
      ]
      const models: Models = {
        before: await compiled([
          old("Good", "goods", 1, {
            columns: [idCol(10), TITLE, col(12, "zone", "Text")],
          }),
          old("Zone", "zones", 2, { columns: [idCol(20), ...zone] }),
          old("Anchor", "anchors", 3, {
            columns: [idCol(30), col(31, "name", "Text")],
          }),
        ]),
        after: await compiled([
          kind("Good", "good", 1, { attributes: [col(17, "contact", "Text")] }),
          kind("Zone", "zone", 2, {}),
        ]),
      }
      const move = moved(models, [
        {
          table: at("goods"),
          values: [ID, DESCRIPTION, { column: "contact", expression }],
          joins: [...before, join("z", "zones", "goods.zone"), ...after],
        },
        {
          table: at("zones"),
          values: [ID, { column: "description", expression: "zones.title" }],
        },
      ])
      const zones = move.tables.find((t) => t.from === "zones")!
      expect(zones.deferred.map((c) => [c.from, c.use])).toEqual([
        ["title", "taken"],
        ["phone", uses[0]],
        ["name", uses[1]],
        ["spare", uses[2]],
      ])
    }
  )

  it("names the attributes that read a join, also through a later join", async () => {
    const models = await goods(
      [TITLE, col(12, "zone", "Text")],
      [col(17, "area", "Text"), col(18, "land", "Text"), col(19, "own", "Text")]
    )
    const join = (alias: string, expression: string) => ({
      alias,
      schema: "app",
      table: "goods",
      on: [{ column: "title", expression }],
    })
    const table = only(
      moved(models, [
        {
          table: at("goods"),
          values: [
            ID,
            DESCRIPTION,
            { column: "area", expression: "upper(a.title)" },
            { column: "land", expression: "b.title" },
            { column: "own", expression: "upper(goods.zone)" },
          ],
          joins: [
            join("a", "goods.zone"),
            join("b", "a.zone"),
            join("c", "zone"),
          ],
        },
      ])
    )
    expect(table.joins.map((j) => [j.alias, j.readers])).toEqual([
      ["a", ["area", "land"]],
      ["b", ["land"]],
      ["c", []],
    ])
  })

  it("keeps the primary key in place when another attribute takes it too", async () => {
    const models = await goods([TITLE], [col(17, "oldId", "UUID")])
    const table = only(
      moved(models, [
        {
          table: at("goods"),
          values: [{ column: "old_id", expression: "id" }, DESCRIPTION, ID],
        },
      ])
    )
    expect(table.primaryKey).toEqual({ from: "goods_pkey", to: "good_pkey" })
    expect(table.kept).toEqual([{ from: "id", to: "id" }])
    expect(table.computed.map((c) => c.column)).toEqual([
      "description",
      "old_id",
    ])
  })

  const OPTIONS: IdentityOptions = {
    start: "100",
    increment: "5",
    min: "1",
    max: "9999",
    cache: "3",
    cycle: true,
  }
  it("releases what a deferred column holds and keeps the released values", async () => {
    const models = await goods(
      [
        TITLE,
        col(12, "base", "Integer"),
        col(13, "total", "Integer"),
        col(14, "serial", "Integer"),
      ],
      [col(13, "total", "Integer")]
    )
    const holds: Record<string, Partial<CatalogTable["columns"][number]>> = {
      title: { type: "app.label", default: "'none'::text" },
      base: {
        type: "app.amount",
        collation: { schema: "pg_catalog", name: "C" },
      },
      total: { notNull: true, generated: { expression: "base * 2" } },
      serial: {
        notNull: true,
        identity: { generation: "always", sequence: "goods_serial_seq" },
      },
    }
    const move = moved(
      models,
      [
        {
          table: at("goods"),
          values: [ID, DESCRIPTION, { column: "total", expression: "total" }],
        },
      ],
      (tables) =>
        tables.map((t) => ({
          ...t,
          columns: t.columns.map((c) => ({ ...c, ...holds[c.name] })),
        })),
      {
        title: { domainBase: "text" },
        base: { domainBase: "character varying(50)" },
        serial: { identity: OPTIONS },
      }
    )
    // Обчислювана колонка на місці не лишається, хоч її беруть голою
    expect(only(move).kept).toEqual([{ from: "id", to: "id" }])
    expect(
      only(move).deferred.map((c) => [c.from, c.type, c.releases])
    ).toEqual([
      [
        "title",
        "text",
        { default: "'none'::text", domain: "app.label", notNull: true },
      ],
      ["base", "character varying(50)", { domain: "app.amount" }],
      ["total", "integer", { expression: "base * 2", notNull: true }],
      [
        "serial",
        "integer",
        {
          identity: {
            generation: "always",
            sequence: "goods_serial_seq",
            ...OPTIONS,
          },
          notNull: true,
        },
      ],
    ])
    const released = steps(move).filter((s) => s.sql.includes("ALTER COLUMN"))
    expect(released.map((s) => s.sql)).toEqual([
      // `base` читає обчислювана `total`: спершу зникає вираз, далі міняється тип
      "ALTER TABLE app.good ALTER COLUMN simetra_old_total DROP EXPRESSION",
      "ALTER TABLE app.good ALTER COLUMN simetra_old_serial DROP IDENTITY",
      "ALTER TABLE app.good ALTER COLUMN simetra_old_title DROP DEFAULT",
      'ALTER TABLE app.good ALTER COLUMN simetra_old_title TYPE text, ALTER COLUMN simetra_old_base TYPE character varying(50) COLLATE pg_catalog."C"',
      "ALTER TABLE app.good ALTER COLUMN simetra_old_title DROP NOT NULL",
      "ALTER TABLE app.good ALTER COLUMN simetra_old_total DROP NOT NULL",
      "ALTER TABLE app.good ALTER COLUMN simetra_old_serial DROP NOT NULL",
    ])
    expect(released.map((s) => [s.class, s.rewriteRisk])[3]).toEqual([
      "tableRewrite",
      true,
    ])
  })

  it("does not build without the live facts of a deferred column", async () => {
    const models = await goods([TITLE], [])
    expect(() =>
      buildGroupMove({
        group: { tables: [{ table: at("goods"), values: [ID, DESCRIPTION] }] },
        before: models.before.physical,
        after: models.after.physical,
        catalog: catalogFromSnapshot(models.before.physical),
        columns: new Map(),
        parse,
      })
    ).toThrow(/live column goods\.title/)
  })

  it("reads the live facts under a path that qualifies every type", async () => {
    const asked: string[] = []
    const none = {
      schema: "app",
      table: "goods",
      domainBase: null,
      domains: null,
      start: null,
      increment: null,
      min: null,
      max: null,
      cache: null,
      cycle: null,
    }
    const facts = await readLiveColumns(
      {
        query: <R extends Record<string, unknown>>(sql: string) => {
          asked.push(sql)
          const rows = sql.includes("pg_attribute")
            ? [
                { ...none, column: "id" },
                { ...none, column: "code", domainBase: "text" },
                { ...none, column: "n", ...OPTIONS },
              ]
            : []
          return Promise.resolve(rows as unknown as R[])
        },
        extract: () => Promise.reject(new Error("not used")),
      },
      [at("goods")]
    )
    expect([...facts]).toEqual([
      ['["app","goods","id"]', {}],
      ['["app","goods","code"]', { domainBase: "text" }],
      ['["app","goods","n"]', { identity: OPTIONS }],
    ])
    expect(asked.map((s) => s.trim().split(/\s+/)[0])).toEqual([
      "SAVEPOINT",
      "SELECT",
      "WITH",
      "ROLLBACK",
      "RELEASE",
    ])
    expect(asked[1]).toContain("'search_path', 'pg_catalog, pg_temp', true")
  })
})

describe("the name of a deferred column", () => {
  const LONG = "a".repeat(60)
  it("clips a long name, numbers a taken one and leaves an earlier one", async () => {
    const models = await goods(
      [
        TITLE,
        col(12, "price", "Integer"),
        { ...col(13, "one", "Text"), physicalName: `${LONG}x` },
        { ...col(14, "two", "Text"), physicalName: `${LONG}y` },
        { ...col(15, "three", "Text"), physicalName: "є".repeat(30) },
      ],
      []
    )
    const table = only(
      moved(
        models,
        [{ table: at("goods"), values: [ID, DESCRIPTION] }],
        // Після повернення база ще тримає колонки, яких модель не знає
        (tables) =>
          tables.map((t) => ({
            ...t,
            columns: [
              ...t.columns,
              { name: "simetra_old_title", type: "text", notNull: false },
              { name: "simetra_old_price", type: "text", notNull: false },
            ],
          }))
      )
    )
    const names = table.deferred.map((c) => c.to)
    expect(names).toEqual([
      "simetra_old_title_1",
      "simetra_old_price_1",
      `simetra_old_${"a".repeat(51)}`,
      `simetra_old_${"a".repeat(49)}_1`,
      `simetra_old_${"є".repeat(25)}`,
      "simetra_old_title",
      "simetra_old_price",
    ])
    for (const name of names)
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63)
  })
})

/** Рядки з власником: `items` + `item_rows` → довідник `item` з ТЧ `lines`. */
const SCOPED = {
  ...scopedProject(),
  scopeKinds: scopedProject().scopeKinds.slice(0, 1),
}
const FOLDER = old("Folder", "folders", 2, {
  scope: "none",
  columns: [idCol(20), col(21, "orgId", "UUID", { notNull: true })],
})
const ROW_KEY = foreignKey("item_rows_item_fk", "itemId", "Item")
async function items(
  foreignKeys: Json[] = [ROW_KEY],
  rows = "a_rows"
): Promise<Models> {
  const root = organization({ id: uuid(3) })
  return {
    before: await compiled(
      [
        root,
        FOLDER,
        old("Item", "items", 4, {
          scope: "none",
          columns: [
            idCol(40),
            TITLE,
            col(42, "folderId", "UUID", { notNull: true }),
          ],
        }),
        old("ItemRow", rows, 5, {
          scope: "none",
          columns: [
            idCol(50),
            col(51, "itemId", "UUID", { notNull: true }),
            col(52, "sort", "Integer"),
            col(53, "note", "Text"),
          ],
          foreignKeys,
        }),
      ],
      SCOPED
    ),
    after: await compiled(
      [
        root,
        FOLDER,
        kind("Item", "item", 4, {
          scope: "org",
          tabularSections: [
            {
              id: uuid(5),
              name: "lines",
              physicalName: "item_lines",
              attributes: [col(53, "note", "Text")],
            },
          ],
        }),
      ],
      SCOPED
    ),
  }
}
const ITEMS = {
  table: at("items"),
  values: [
    ID,
    { column: "description", expression: "title" },
    { column: "org_id", expression: "f.org_id" },
  ],
  joins: [
    {
      alias: "f",
      schema: "app",
      table: "folders",
      on: [{ column: "id", expression: "items.folder_id" }],
    },
  ],
}
const ROWS = {
  table: at("a_rows"),
  values: [ID, { column: "note", expression: "note" }],
  order: [{ column: "sort", direction: "desc" as const }],
}

describe("a tabular section", () => {
  it("derives the owner, the scope and the line number; the owner is written first", async () => {
    const models = await items()
    // Назва рядків стоїть раніше за назву власника
    const move = moved(models, [ROWS, ITEMS])
    expect(move.tables.map((t) => [t.id, t.from, t.to])).toEqual([
      [uuid(4), "items", "item"],
      [uuid(5), "a_rows", "item_lines"],
    ])
    expect(move.tables[1]).toMatchObject({
      kept: [
        { from: "id", to: "id" },
        { from: "item_id", to: "parent_id" },
        { from: "note", to: "note" },
      ],
      ownerScope: {
        column: "org_id",
        type: "uuid",
        parent: "parent_id",
        owner: { schema: "app", table: "item", key: "id", column: "org_id" },
      },
    })
    const all = steps(move, [
      rule("policy", "items", "p"),
      key("a_rows", "item_rows_item_fk", "items"),
    ])
    expect(all.map((s) => s.sql)).toEqual([
      "CREATE TEMP TABLE simetra_fill_1 ON COMMIT DROP AS SELECT items.id AS k1, ((\nf.org_id\n)::uuid) AS v1, ((\ntitle\n)::character varying(100)) AS v2, CASE WHEN f.id IS NULL AND (\nitems.folder_id\n) IS NOT NULL THEN pg_catalog.jsonb_build_object('id', (\nitems.folder_id\n)) END AS j1, NULL::pg_catalog.jsonb AS u FROM app.items AS items LEFT JOIN app.folders AS f ON f.id OPERATOR(pg_catalog.=) (\nitems.folder_id\n)",
      "CREATE TEMP TABLE simetra_fill_2 ON COMMIT DROP AS SELECT a_rows.id AS k1, ((\npg_catalog.row_number() OVER (PARTITION BY (\na_rows.item_id\n) ORDER BY a_rows.sort DESC NULLS LAST, a_rows.id)\n)::integer) AS v1, NULL::pg_catalog.jsonb AS u FROM app.a_rows AS a_rows",
      "DROP POLICY p ON app.items",
      "ALTER TABLE app.a_rows DROP CONSTRAINT item_rows_item_fk",
      "ALTER TABLE app.items RENAME TO item",
      "ALTER TABLE app.a_rows RENAME TO item_lines",
      "ALTER TABLE app.item RENAME CONSTRAINT items_pkey TO item_pkey",
      "ALTER TABLE app.item_lines RENAME CONSTRAINT a_rows_pkey TO item_lines_pkey",
      "ALTER TABLE app.item RENAME COLUMN title TO simetra_old_title",
      "ALTER TABLE app.item RENAME COLUMN folder_id TO simetra_old_folder_id",
      "ALTER TABLE app.item ALTER COLUMN simetra_old_title DROP NOT NULL",
      "ALTER TABLE app.item ALTER COLUMN simetra_old_folder_id DROP NOT NULL",
      "ALTER TABLE app.item_lines RENAME COLUMN sort TO simetra_old_sort",
      "ALTER TABLE app.item_lines RENAME COLUMN item_id TO parent_id",
      "ALTER TABLE app.item ADD COLUMN org_id uuid",
      "ALTER TABLE app.item ADD COLUMN description character varying(100)",
      "ALTER TABLE app.item_lines ADD COLUMN line_number integer",
      "ALTER TABLE app.item_lines ADD COLUMN org_id uuid",
      "UPDATE app.item AS t SET org_id = d.v1, description = d.v2 FROM pg_temp.simetra_fill_1 AS d WHERE t.id OPERATOR(pg_catalog.=) d.k1",
      "UPDATE app.item_lines AS t SET line_number = d.v1, org_id = (SELECT o.org_id FROM app.item AS o WHERE o.id OPERATOR(pg_catalog.=) t.parent_id) FROM pg_temp.simetra_fill_2 AS d WHERE t.id OPERATOR(pg_catalog.=) d.k1",
      "SET CONSTRAINTS ALL IMMEDIATE",
    ])
    expect(new Set(all.map((s) => s.origin))).toEqual(new Set(["group"]))
    // Замки — у старих назвах; `share` — лише джерело поза групою
    expect(
      all
        .filter((s) => s.class === "dataStep")
        .map((s) => [s.data, s.lockClass, s.lockedTables])
    ).toEqual([
      ["compute", "share", [at("folders")]],
      ["compute", "share", []],
      ["write", "accessExclusive", [at("items")]],
      ["write", "accessExclusive", [at("a_rows")]],
    ])
    expect(all.at(-1)).toMatchObject({ lockClass: "none", lockedTables: [] })
  })

  it("the order of tables does not change the steps", async () => {
    const models = await items()
    expect(steps(moved(models, [ITEMS, ROWS]))).toEqual(
      steps(moved(models, [ROWS, ITEMS]))
    )
  })

  it("reads a source of the group in its old name and does not lock it twice", async () => {
    const [items_, rows] = steps(
      moved(await items(), [
        ITEMS,
        {
          ...ROWS,
          values: [ID, { column: "note", expression: "i.title" }],
          joins: [
            {
              alias: "i",
              schema: "app",
              table: "items",
              on: [{ column: "id", expression: "item_id" }],
            },
          ],
        },
      ])
    ).filter((s) => s.data === "compute")
    expect(items_!.lockedTables).toEqual([at("folders")])
    expect(rows!.sql).toContain(
      " FROM app.a_rows AS a_rows LEFT JOIN app.items AS i ON i.id OPERATOR(pg_catalog.=) (\nitem_id\n)"
    )
    expect(rows!.lockedTables).toEqual([])
  })

  it("takes the scope by the owner the same update writes", async () => {
    const models = await items([])
    const move = moved(models, [
      ITEMS,
      {
        ...ROWS,
        values: [
          ...ROWS.values,
          { column: "parent_id", expression: "coalesce(item_id, id)" },
        ],
      },
    ])
    const write = sql(move).find((s) => s.startsWith("UPDATE app.item_lines"))
    expect(write).toBe(
      "UPDATE app.item_lines AS t SET parent_id = d.v1, line_number = d.v2, org_id = (SELECT o.org_id FROM app.item AS o WHERE o.id OPERATOR(pg_catalog.=) d.v1) FROM pg_temp.simetra_fill_2 AS d WHERE t.id OPERATOR(pg_catalog.=) d.k1"
    )
  })

  const owner = { column: "parent_id", expression: "item_id" }
  it.each([
    ["one key", true, [ROW_KEY]],
    ["no key", false, []],
    [
      "two keys",
      false,
      [ROW_KEY, foreignKey("item_rows_other_fk", "id", "Item")],
    ],
  ])(
    "the owner reference with %s to the owner: refused = %s",
    async (_, refused, keys) => {
      const models = await items(keys)
      const given = { ...ROWS, values: [...ROWS.values, owner] }
      const r = build(models, [ITEMS, given])
      expect(r.ok).toBe(!refused)
      if (!r.ok)
        expect(r.diagnostics).toMatchObject([
          {
            code: "promote.owner-value-derived",
            severity: "error",
            params: {
              table: "app.a_rows",
              column: "parent_id",
              value: "owner",
            },
          },
        ])
      // Без єдиного ключа опис мусить назвати власника сам
      else expect(() => build(models, [ITEMS, ROWS])).toThrow(/owner reference/)
    }
  )

  it("refuses a scope and a line number in the description", async () => {
    const r = build(await items(), [
      ITEMS,
      {
        ...ROWS,
        values: [
          ...ROWS.values,
          { column: "org_id", expression: "id" },
          { column: "line_number", expression: "sort" },
        ],
      },
    ])
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.diagnostics.map((d) => d.params)).toEqual([
      { table: "app.a_rows", column: "org_id", value: "scope" },
      { table: "app.a_rows", column: "line_number", value: "lineNumber" },
    ])
    const hint = (i: number) =>
      renderMessage({
        code: "promote.owner-value-derived",
        params: r.diagnostics[i]!.params!,
      }).hint
    expect(hint(0)).toContain("Remove the value")
    expect(hint(1)).toContain("name the order of the rows")
  })

  it.each([
    ["a carrier copy", "TaskComment", 6050, "task_id_assignee_id"],
    ["a search column", "TaskComment", 6050, "description_search"],
    ["a recorder guard", "TaskHours", 6530, "recorder_posted"],
    ["a computed recorder guard", "TaskHours", 6530, "rec_task_report"],
  ])("refuses a value for %s", async (_, name, id, column) => {
    const { model } = await compiledPolicyDomain({})
    const models: Models = {
      before: await compiled([
        old(name, "olds", id, {
          schema: "public",
          columns: [idCol(90), col(91, "watcher", "UUID")],
        }),
      ]),
      after: model!,
    }
    // Голе ім'я: колонку перейменувало б, і старе значення затерла б копія
    const r = build(models, [
      {
        table: { schema: "public", name: "olds" },
        values: [{ column, expression: "watcher" }],
      },
    ])
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.diagnostics).toMatchObject([
      {
        code: "promote.owner-value-derived",
        params: { table: "public.olds", column, value: "platform" },
      },
    ])
    expect(r.diagnostics[0]!.message).toContain("belongs to no attribute")
  })

  it("a row of a scope root carries the scope in the owner reference", async () => {
    const lines = {
      tabularSections: [
        {
          id: uuid(5),
          name: "lines",
          physicalName: "organization_lines",
          attributes: [],
        },
      ],
    }
    const models: Models = {
      before: await compiled(
        [
          organization({ id: uuid(3) }),
          old("OrgRow", "org_rows", 5, {
            scope: "none",
            columns: [idCol(50), col(51, "orgId", "UUID")],
          }),
        ],
        SCOPED
      ),
      after: await compiled([organization({ id: uuid(3), ...lines })], SCOPED),
    }
    // Власника в групі немає: його таблиця вже є видом
    const table = only(
      moved(models, [
        {
          table: at("org_rows"),
          values: [ID, { column: "parent_id", expression: "org_id" }],
        },
      ])
    )
    expect(table.ownerScope).toBeUndefined()
    expect(table.kept).toContainEqual({ from: "org_id", to: "parent_id" })
  })
})

describe("names", () => {
  it("swaps two tables, their keys and two columns through a temporary name", async () => {
    const column = [TITLE, col(12, "code", "Text"), col(13, "note", "Text")]
    const attributes = [col(12, "note", "Text"), col(13, "code", "Text")]
    const models: Models = {
      before: await compiled([
        old("Left", "a", 1, { columns: [idCol(10), ...column] }),
        old("Right", "b", 2, {
          columns: [idCol(20), col(21, "title", "Text")],
        }),
      ]),
      after: await compiled([
        kind("Left", "b", 1, { attributes }),
        kind("Right", "a", 2, {}),
      ]),
    }
    const move = moved(models, [
      {
        table: at("b"),
        values: [ID, { column: "description", expression: "title" }],
      },
      {
        table: at("a"),
        values: [
          ID,
          { column: "description", expression: "title" },
          { column: "note", expression: "code" },
          { column: "code", expression: "note" },
        ],
      },
    ])
    const all = steps(move).filter((s) => s.sql.includes("RENAME"))
    expect(all.map((s) => s.sql)).toEqual([
      "ALTER TABLE app.a RENAME TO simetra_tmp_1",
      "ALTER TABLE app.b RENAME TO a",
      "ALTER TABLE app.simetra_tmp_1 RENAME TO b",
      "ALTER TABLE app.b RENAME CONSTRAINT a_pkey TO simetra_tmp_2",
      "ALTER TABLE app.a RENAME CONSTRAINT b_pkey TO a_pkey",
      "ALTER TABLE app.b RENAME CONSTRAINT simetra_tmp_2 TO b_pkey",
      "ALTER TABLE app.b RENAME COLUMN title TO simetra_old_title",
      "ALTER TABLE app.b RENAME COLUMN code TO simetra_tmp_1",
      "ALTER TABLE app.b RENAME COLUMN note TO code",
      "ALTER TABLE app.b RENAME COLUMN simetra_tmp_1 TO note",
      "ALTER TABLE app.a RENAME COLUMN title TO simetra_old_title",
    ])
    // Стара назва таблиці, а не нова назва сусіда
    expect(all.map((s) => s.lockedTables[0]!.name)).toEqual(
      "a b a a b a a a a a b".split(" ")
    )
  })

  it("a temporary name avoids the names of the table", async () => {
    const taken = { ...col(14, "busy", "Text"), physicalName: "simetra_tmp_1" }
    const models = await goods(
      [TITLE, col(12, "code", "Text"), col(13, "note", "Text"), taken],
      [col(12, "note", "Text"), col(13, "code", "Text"), taken]
    )
    const all = sql(
      moved(models, [
        {
          table: at("goods"),
          values: [
            ID,
            DESCRIPTION,
            { column: "note", expression: "code" },
            { column: "code", expression: "note" },
            { column: "simetra_tmp_1", expression: "simetra_tmp_1" },
          ],
        },
      ])
    )
    expect(all).toContain(
      "ALTER TABLE app.good RENAME COLUMN code TO simetra_tmp_2"
    )
  })
})

describe("old rules", () => {
  /** `rates` стає регістром: ключем стають виміри. */
  async function register(): Promise<GroupMove> {
    const models: Models = {
      before: await compiled([
        old("Rate", "rates", 1, {
          columns: [
            idCol(10),
            col(11, "currency", "Text", { notNull: true }),
            col(12, "zone", "Integer", { notNull: true }),
          ],
          primaryKey: { name: "rates_pkey", columns: ["id", "zone"] },
        }),
      ]),
      after: await compiled([
        {
          id: uuid(1),
          kind: "InformationRegister",
          name: "Rate",
          physicalName: "rate",
          kindLabel: "rates",
          dimensions: [
            col(11, "currency", { type: "String", length: 3 }),
            col(12, "zone", "Integer"),
          ],
          resources: [col(13, "value", "Integer")],
        },
      ]),
    }
    return moved(models, [
      {
        table: at("rates"),
        values: [
          { column: "zone", expression: "zone" },
          { column: "currency", expression: "currency" },
          { column: "value", expression: "zone + 1" },
        ],
      },
    ])
  }

  it("a changed key goes, and the old composite key still finds the row", async () => {
    const move = await register()
    expect(only(move).primaryKey).toEqual({ from: "rates_pkey", to: null })
    const all = sql(move, [key("audits", "audits_rate_fk", "rates")])
    expect(all[0]).toContain("SELECT rates.id AS k1, rates.zone AS k2, ")
    expect(all.slice(1, 4)).toEqual([
      // Ключ ззовні стоїть на знятому первинному
      "ALTER TABLE app.audits DROP CONSTRAINT audits_rate_fk",
      "ALTER TABLE app.rates DROP CONSTRAINT rates_pkey",
      "ALTER TABLE app.rates RENAME TO rate",
    ])
    // Опубліковану таблицю без ключа `UPDATE` не прийняв би
    expect(all.slice(-4).map((s) => s.replace(/ SET .*/, ""))).toEqual([
      "ALTER TABLE app.rate REPLICA IDENTITY FULL",
      "UPDATE app.rate AS t",
      "SET CONSTRAINTS ALL IMMEDIATE",
      "ALTER TABLE app.rate REPLICA IDENTITY DEFAULT",
    ])
    expect(all.at(-3)).toMatch(
      / WHERE t\.simetra_old_id OPERATOR\(pg_catalog\.=\) d\.k1 AND t\.zone OPERATOR\(pg_catalog\.=\) d\.k2$/
    )
  })

  const replica = (
    table: string,
    mode: string,
    onPrimaryKey: boolean | null
  ) => ({
    ...rule("replicaIdentity", table, mode),
    onPrimaryKey,
  })
  it("leaves a chosen replica identity and a table it does not write", async () => {
    const move = await register()
    const identity = async (m: GroupMove, rules: Rule[] = []) =>
      sql(m, rules).filter((s) => s.includes("REPLICA IDENTITY"))
    expect(await identity(move)).toHaveLength(2)
    // `FULL` і `NOTHING` — вибір застосунку, хоч ключ і знято
    for (const mode of ["f", "n"])
      expect(await identity(move, [replica("rates", mode, null)])).toEqual([])
    const silent = { tables: [{ ...only(move), computed: [] }] }
    expect(await identity(silent)).toEqual([])
  })

  it("an identity on a dropped index becomes the default one with the drop", async () => {
    const kept = moved(await items(), [ITEMS, ROWS])
    const all = steps(kept, [
      rule("index", "items", "items_code"),
      replica("items", "i", false),
      // Індекс первинного ключа лишається
      replica("a_rows", "i", true),
    ])
    const drop = all.findIndex((s) => s.sql === "DROP INDEX app.items_code")
    expect(all[drop + 1]).toMatchObject({
      sql: "ALTER TABLE app.items REPLICA IDENTITY DEFAULT",
      lockedTables: [at("items")],
    })
    expect(all.filter((s) => s.sql.includes("REPLICA"))).toHaveLength(1)
    // Знятий первинний ключ теж був індексом форми
    expect(
      sql(await register(), [replica("rates", "i", true)]).filter((s) =>
        s.includes("REPLICA")
      )
    ).toEqual([
      "ALTER TABLE app.rates REPLICA IDENTITY DEFAULT",
      "ALTER TABLE app.rate REPLICA IDENTITY FULL",
      "ALTER TABLE app.rate REPLICA IDENTITY DEFAULT",
    ])
  })

  it("drops every rule; foreign keys of the group go before what they stand on", async () => {
    const models = await items()
    const all = steps(moved(models, [ITEMS, ROWS]), [
      rule("index", "items", "i"),
      rule("constraint", "items", "u"),
      key("a_rows", "f_in", "items"),
      key("items", "f_out", "folders"),
      key("items", "f_cycle", "a_rows", false),
      key("items", "f_self", "items"),
      key("outside", "o_unique", "items", false),
      key("outside", "o_primary", "items"),
      rule("rule", "a_rows", "r"),
      rule("trigger", "items", "t"),
      rule("policy", "items", "P x"),
    ])
    const drops = all.slice(
      2,
      all.findIndex((s) => s.sql.includes("RENAME"))
    )
    expect(
      drops.map((s) => [s.sql, s.lockedTables.map((t) => t.name).join()])
    ).toEqual([
      ["DROP RULE r ON app.a_rows", "a_rows"],
      ['DROP POLICY "P x" ON app.items', "items"],
      ["DROP TRIGGER t ON app.items", "items"],
      ["ALTER TABLE app.a_rows DROP CONSTRAINT f_in", "a_rows,items"],
      ["ALTER TABLE app.items DROP CONSTRAINT f_cycle", "items,a_rows"],
      ["ALTER TABLE app.items DROP CONSTRAINT f_out", "items,folders"],
      ["ALTER TABLE app.items DROP CONSTRAINT f_self", "items"],
      // `o_primary` лишається: первинний ключ той самий
      ["ALTER TABLE app.outside DROP CONSTRAINT o_unique", "outside,items"],
      ["DROP INDEX app.i", "items"],
      ["ALTER TABLE app.items DROP CONSTRAINT u", "items"],
    ])
    expect(new Set(drops.map((s) => `${s.class}/${s.lockClass}`))).toEqual(
      new Set(["catalogOnly/accessExclusive"])
    )
  })

  it("asks the catalog for the tables in their old names", async () => {
    const asked: unknown[] = []
    const texts: string[] = []
    const move = moved(await items(), [ITEMS, ROWS])
    await readGroupRules(
      {
        query: (text: string, params?: readonly unknown[]) => {
          texts.push(text)
          asked.push(JSON.parse(String(params?.[0])))
          return Promise.resolve([])
        },
        extract: () => Promise.reject(new Error("not used")),
      },
      move.tables.map((t) => at(t.from))
    )
    expect(asked).toEqual([[at("items"), at("a_rows")]])
    // Ключ партиції ззовні Postgres знімає лише разом із ключем її таблиці
    expect(texts[0]).toMatch(/contype = 'f'[^U]*conparentid = 0/)
  })
})

it.each<[string, string, object]>([
  ["one column", "items.rank DESC NULLS LAST, ", { lineNumber: "line" }],
  // За двома колонками номер кожної з них не тримає
  ["two columns", "items.rank ASC NULLS LAST, items.note ASC NULLS LAST, ", {}],
  ["no column", "", {}],
])(
  "names the new columns that hold the rule of an old one; rows go by %s",
  (_, order, rank) => {
    const column = (name: string, expression: string, rest = {}) => ({
      column: name,
      type: "text",
      expression,
      ...rest,
    })
    const old = (from: string) => ({
      from,
      to: `simetra_old_${from}`,
      type: "text",
      use: "read" as const,
      releases: {},
    })
    const takers = columnTakers(
      {
        tables: [
          {
            id: uuid(1),
            schema: "app",
            from: "items",
            to: "item",
            primaryKey: { from: "items_pkey", to: "item_pkey" },
            key: ["id"],
            kept: [{ from: "title", to: "name" }],
            deferred: [old("note"), old("rank"), old("idle")],
            computed: [
              column("copy", "(items.title)"),
              column("note", "note"),
              column("upper", "upper(title) || title"),
              // Дві колонки, чужий рядок, рядок цілим, нічого — жодна не тримає
              column("both", "title || note"),
              column("foreign", "rank || f.name"),
              column("whole", "items::text"),
              column("constant", "'x'"),
              // Після порядку опису завжди йде старий ключ
              column(
                "line",
                `row_number() OVER (PARTITION BY (note) ORDER BY ${order}items.id)`,
                { overRows: true }
              ),
            ],
            joins: [
              {
                alias: "f",
                schema: "app",
                table: "folders",
                on: [{ column: "id", expression: "rank" }],
                readers: ["foreign"],
              },
            ],
          },
        ],
      },
      [],
      parse
    )
    expect(Object.fromEntries(takers)).toEqual({
      '["app","items","title"]': { bare: ["name", "copy"], only: ["upper"] },
      '["app","items","note"]': { bare: ["note"], only: [] },
      '["app","items","rank"]': { bare: [], only: [], ...rank },
      '["app","items","idle"]': { bare: [], only: [] },
    })
  }
)
