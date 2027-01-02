import { beforeAll, describe, expect, it } from "vitest"
import {
  compile,
  loadSqlParser,
  type CompiledModel,
  type SqlParser,
} from "simetra/compiler"
import {
  catalogFromSnapshot,
  type CatalogColumn,
  type CatalogTable,
} from "simetra/model"
import {
  columnTakers,
  ApplyDbError,
  futureRows,
  groupRows,
  withOwnTypes,
  type ApplyTransaction,
  type GroupMove,
  type GroupTable,
  type RowCheck,
} from "simetra/schema"
import {
  catalog,
  metaFiles,
  numerator,
  project,
  uuid,
} from "../../../compiler/__tests__/helpers"

/**
 * Форма звірки рядків групи (спека промоції §8.2): які перевірки дає бажаний
 * каталог і що саме кожна читає. Чи бачить вона потрібні рядки, судить DB-тест
 * `move-group-rows`.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const column = (
  name: string,
  type: string,
  over: Partial<CatalogColumn> = {}
): CatalogColumn => ({ name, type, notNull: false, ...over })
const table = (
  name: string,
  columns: CatalogColumn[],
  over: Partial<CatalogTable> = {}
): CatalogTable => ({
  schema: "app",
  name,
  rowLevelSecurity: "off",
  columns,
  primaryKey: { name: `${name}_pkey`, columns: ["id"] },
  uniques: [],
  checks: [],
  foreignKeys: [],
  indexes: [],
  ...over,
})
const ID = column("id", "uuid", { notNull: true })
const foreignKey = (
  name: string,
  columns: string[],
  target: string,
  to: string[]
): CatalogTable["foreignKeys"][number] => ({
  name,
  columns,
  references: { schema: "app", table: target, columns: to },
  onDelete: "noAction",
  onUpdate: "noAction",
  deferrable: "no",
})

const moved = (
  from: string,
  to: string,
  over: Partial<GroupTable> = {}
): GroupTable => ({
  id: to,
  schema: "app",
  from,
  to,
  primaryKey: { from: `${from}_pkey`, to: `${to}_pkey` },
  key: ["id"],
  kept: [{ from: "id", to: "id" }],
  deferred: [],
  computed: [],
  joins: [],
  ...over,
})

const NO_MODEL = {
  physical: { tables: [], enumTypes: [] },
  contracts: { numbering: [], registers: [] },
  objects: [],
  folders: [],
  project: { timezone: "UTC" },
} as unknown as CompiledModel

const rowsOf = (
  tables: GroupTable[],
  desired: CatalogTable[],
  live: CatalogTable[],
  model: CompiledModel = NO_MODEL,
  renumbered: string[] = []
) =>
  groupRows({
    move: { tables },
    live: { tables: live },
    desired: { tables: desired },
    model,
    renumbered: new Set(renumbered),
    takers: columnTakers({ tables }, live, parse),
    parse,
  })
const brief = (checks: readonly RowCheck[]) =>
  checks.map((c) => [c.kind, c.table.name, c.columns.join(), c.rule, c.data])
const only = (checks: readonly RowCheck[], kind: RowCheck["kind"]) => {
  const found = checks.filter((c) => c.kind === kind)
  expect(found).toHaveLength(1)
  return found[0]!
}

const ITEMS = table("items", [ID, column("title", "text"), column("n", "text")])
const KEEP = [
  { from: "id", to: "id" },
  { from: "title", to: "name" },
]
/** `f` — рядок таблиці `items` у майбутньому вигляді з однією колонкою `name`. */
const NAME_ROW = (source = "app.items AS t", where = "") =>
  `(SELECT pg_catalog.jsonb_build_object('id', t.id) AS simetra_key, pg_catalog.jsonb_build_object('name', t.title) AS simetra_was, t.title AS name FROM ${source}${where}) AS f`

describe("computed values", () => {
  const size = {
    column: "size",
    type: "integer",
    expression: "n::numeric",
    own: { type: "numeric", compare: "value" as const },
  }
  const join = {
    alias: "p",
    schema: "app",
    table: "parents",
    on: [{ column: "id", expression: "items.title" }],
    readers: ["size"],
  }
  const desired = [
    table("item", [ID, column("name", "text"), column("size", "integer")]),
  ]
  const build = (over: Partial<GroupTable>) =>
    rowsOf(
      [moved("items", "item", { kept: KEEP, computed: [size], ...over })],
      desired,
      [ITEMS]
    )

  it("loss, unfit and a join without a row read the values of the step", () => {
    const { checks } = build({ joins: [join] })
    expect(brief(checks)).toEqual([
      ["loss", "items", "size", undefined, "compute"],
      ["unfit", "items", "size", undefined, "compute"],
      ["missingJoin", "items", "size", "p", "compute"],
    ])
    const head = "SELECT pg_catalog.jsonb_build_object('id', d.k1) AS key, "
    const fit =
      "NOT coalesce(pg_catalog.jsonb_exists_any(d.u, ARRAY['size']), false)"
    expect(checks.map((c) => c.sql)).toEqual([
      `${head}pg_catalog.jsonb_build_object('size', d.r1) AS was FROM pg_temp.simetra_fill_1 AS d WHERE d.v1::numeric IS DISTINCT FROM d.r1 AND ${fit}`,
      `${head}pg_catalog.jsonb_build_object('size', d.u OPERATOR(pg_catalog.->) 'size' OPERATOR(pg_catalog.->) 'was') AS was FROM pg_temp.simetra_fill_1 AS d WHERE (d.u OPERATOR(pg_catalog.->) 'size') IS NOT NULL`,
      `${head}d.j1 AS was FROM pg_temp.simetra_fill_1 AS d WHERE d.j1 IS NOT NULL`,
    ])
  })

  it("the query for a person holds the computation instead of the temporary table", () => {
    const { checks } = build({})
    const computed =
      "(\nSELECT items.id AS k1, ((\nn::numeric\n)::integer) AS v1, (\nn::numeric\n)::numeric AS r1, NULL::pg_catalog.jsonb AS u FROM app.items AS items\n)"
    expect(checks[0]!.rest).toBe(
      checks[0]!.sql.replace("pg_temp.simetra_fill_1", computed)
    )
    // Запиту, що падає на першому ж рядку, людині не дають
    expect(only(checks, "unfit").rest).toBeNull()
  })

  it.each([
    [
      "text",
      "text",
      "d.v1::pg_catalog.text IS DISTINCT FROM d.r1::pg_catalog.text",
    ],
    [
      "text",
      "text[]",
      "d.v1::pg_catalog.text[] IS DISTINCT FROM d.r1::pg_catalog.text[]",
    ],
    [
      "number",
      "integer",
      "d.v1::pg_catalog.numeric IS DISTINCT FROM d.r1::pg_catalog.text::pg_catalog.numeric",
    ],
    [
      "digits",
      "integer",
      "(d.v1::pg_catalog.numeric IS DISTINCT FROM d.r1::pg_catalog.text::pg_catalog.numeric OR d.r1::pg_catalog.text ~ '^[[:space:]]*[+-]?0[0-9]')",
    ],
  ] as const)("compares by %s for %s", (compare, type, where) => {
    const { checks } = build({
      computed: [{ ...size, type, own: { type: "x", compare } }],
    })
    expect(only(checks, "loss").sql).toContain(` WHERE ${where} AND NOT `)
  })

  it("has no loss without an own type and nothing for a line number", () => {
    const same = { column: "size", type: "integer", expression: "n" }
    expect(brief(build({ computed: [same] }).checks).map((c) => c[0])).toEqual([
      "unfit",
    ])
    expect(build({ computed: [{ ...same, overRows: true }] }).checks).toEqual(
      []
    )
  })

  it("recounts row by row: a failure marks its own value only, the line number is set at once", () => {
    const line = {
      column: "line",
      type: "integer",
      expression: "row_number() OVER ()",
      overRows: true as const,
    }
    const { byRow } = build({
      computed: [size, { column: "note", type: "text", expression: "n" }, line],
      joins: [join],
    })
    expect(byRow[0]).toMatch(
      /^CREATE TEMP TABLE simetra_fill_1 ON COMMIT DROP AS SELECT [\s\S]* WITH NO DATA$/
    )
    const body = byRow[1]!
    const from = "FROM app.items AS items"
    const joined = `${from} LEFT JOIN app.parents AS p ON p.id OPERATOR(pg_catalog.=) (\nitems.title\n)`
    const own = "WHERE items.id OPERATOR(pg_catalog.=) simetra_row.k1;"
    expect(body).toContain(
      `SELECT (\nn::numeric\n), ((\nn::numeric\n)::integer) INTO simetra_row.r1, simetra_row.v1 ${joined} ${own}`
    )
    // Збій чужого з'єднання цього значення не стосується
    expect(body).toContain(
      `SELECT ((\nn\n)::text) INTO simetra_row.v2 ${from} ${own}`
    )
    expect(body).toContain("UPDATE pg_temp.simetra_fill_1 AS d SET v3 = s.v")
    expect(body).not.toContain("INTO simetra_row.v3")
    // Збій самої бази вадою рядка не стає
    const catches = body.split("EXCEPTION WHEN OTHERS THEN\n").slice(1)
    expect(catches).toHaveLength(6)
    for (const c of catches)
      expect(
        c.startsWith("IF SQLSTATE ~ '^(40|53|55|57|58|XX)' THEN RAISE; END IF;")
      ).toBe(true)
  })
})

describe("the desired state", () => {
  const build = (
    columns: CatalogColumn[],
    over: Partial<CatalogTable> = {},
    move: Partial<GroupTable> = {},
    live: CatalogTable[] = [ITEMS]
  ) =>
    rowsOf(
      [moved("items", "item", { kept: KEEP, ...move })],
      [table("item", [ID, ...columns], over)],
      live
    ).checks
  const NAME = column("name", "text")

  it("empty: a required column that nothing fills", () => {
    const required = (name: string, over: Partial<CatalogColumn> = {}) =>
      column(name, "text", { notNull: true, ...over })
    const checks = build([
      required("name"),
      required("added"),
      required("filled", { default: "'x'::text" }),
      column("free", "text"),
    ])
    expect(brief(checks).map((c) => c.slice(0, 3))).toEqual([
      ["empty", "items", "name"],
      ["empty", "items", "added"],
    ])
    expect(checks[0]!.sql).toBe(
      `SELECT f.simetra_key AS key, f.simetra_was AS was FROM ${NAME_ROW()} WHERE f.name IS NULL`
    )
    // Колонки ще немає: її значення — те, яке дасть `ADD COLUMN`
    expect(checks[1]!.sql).toContain(
      "(NULL)::text AS added FROM app.items AS t"
    )
    // Що стара колонка вже тримає, того не питають
    const held = table("items", [
      ID,
      column("title", "text", { notNull: true }),
    ])
    expect(build([required("name")], {}, {}, [held])).toEqual([])
  })

  it("empty and violation: each CHECK has one kind and the settings of a write", () => {
    const checks = build(
      [NAME, column("posted", "boolean", { default: "true" })],
      {
        checks: [
          { name: "item_name_nonempty", expression: `name !~ '^\\s*$'::text` },
          {
            name: "item_name_required",
            expression: "NOT posted OR name IS NOT NULL",
          },
          { name: "item_name_format", expression: "name ~ 'x'::text" },
        ],
      }
    )
    expect(brief(checks)).toEqual([
      ["empty", "items", "name", "item_name_nonempty", "write"],
      ["empty", "items", "name", "item_name_required", "write"],
      ["violation", "items", "name", "item_name_format", "write"],
    ])
    expect(checks[2]!.sql).toBe(
      `SELECT f.simetra_key AS key, f.simetra_was AS was FROM ${NAME_ROW()} WHERE (name ~ 'x'::text) IS FALSE`
    )
    // Типове значення, яке дасть двигун, судиться разом із рядком
    expect(checks[1]!.sql).toContain("(true)::boolean AS posted")
  })

  it("a CHECK over a generated column reads its expression", () => {
    const [check] = build(
      [
        NAME,
        column("search", "text", {
          generated: { expression: "lower(name)" },
        }),
      ],
      { checks: [{ name: "c", expression: "search <> 'x'::text" }] }
    )
    expect(check!.sql).toContain(
      `FROM (SELECT g.*, (lower(name))::text AS search FROM (SELECT `
    )
    expect(check!.sql).toContain(
      "t.title AS name FROM app.items AS t) AS g) AS f"
    )
    expect(check!.sql).not.toContain("NULL")
  })

  it("duplicate: NULL, a predicate and an expression count as the index counts them", () => {
    const index = (
      name: string,
      over: Partial<CatalogTable["indexes"][number]>
    ): CatalogTable["indexes"][number] => ({
      name,
      unique: true,
      method: "btree",
      keys: [{ column: "name" }],
      include: [],
      nullsNotDistinct: false,
      ...over,
    })
    const checks = build(
      [
        NAME,
        column("zone", "integer", { default: "1" }),
        column("none", "text"),
      ],
      {
        uniques: [
          // Порожня в кожному рядку колонка збігу не дає
          { name: "empty", columns: ["none"], nullsNotDistinct: false },
          { name: "u", columns: ["zone", "name"], nullsNotDistinct: false },
          { name: "wide", columns: ["zone", "id"], nullsNotDistinct: false },
          { name: "nulls", columns: ["name"], nullsNotDistinct: true },
        ],
        indexes: [
          index("lowered", {
            keys: [{ expression: "lower(name)" }],
            where: "(zone > 1)",
          }),
          index("plain", { unique: false }),
        ],
      }
    )
    // `wide` ширша за ключ, який лишається: збігу в ній бути не може
    expect(brief(checks)).toEqual([
      ["duplicate", "items", "zone,name", "u", "compute"],
      ["duplicate", "items", "name", "nulls", "compute"],
      ["duplicate", "items", "name,zone", "lowered", "write"],
    ])
    const tail = (sql: string) => sql.slice(sql.indexOf("pg_catalog.count"))
    const end = (sql: string) => sql.slice(sql.lastIndexOf(") AS f") + 6)
    expect(tail(checks[0]!.sql)).toMatch(
      /^pg_catalog\.count\(\*\) OVER \(PARTITION BY zone, name\) AS same /
    )
    expect(checks.map((c) => end(c.sql))).toEqual([
      " WHERE zone IS NOT NULL AND name IS NOT NULL) AS s WHERE s.same > 1",
      ") AS s WHERE s.same > 1",
      " WHERE (lower(name)) IS NOT NULL AND ((zone > 1))) AS s WHERE s.same > 1",
    ])
  })

  it("duplicate: a primary key that changes", () => {
    const checks = build(
      [NAME],
      { primaryKey: { name: "item_pkey", columns: ["name"] } },
      { primaryKey: { from: "items_pkey", to: null } }
    )
    expect(brief(checks)).toEqual([
      ["duplicate", "items", "name", "item_pkey", "compute"],
    ])
  })
})

describe("a catalog of folders", () => {
  const guard = (name: string) => ({
    fn: { schema: "app", name },
    insert: `${name}_insert`,
    update: `${name}_update`,
  })
  const folders = [
    {
      objectId: "item",
      table: { schema: "app", name: "item" },
      key: "id",
      folder: "is_folder",
      parent: "parent",
      attributes: [
        { attributeId: "a", columns: ["size"], check: "item_size_folder" },
      ],
      guard: guard("tree"),
      sections: [
        {
          table: { schema: "app", name: "line" },
          parent: "owner",
          guard: guard("lines"),
        },
      ],
    },
  ]
  const model = { ...NO_MODEL, folders } as unknown as CompiledModel
  const LIVE = [
    table("items", [ID, column("grp", "boolean"), column("up", "uuid")]),
    table("rows", [ID, column("item", "uuid")]),
  ]
  const desired = [
    table(
      "item",
      [
        ID,
        column("is_folder", "boolean"),
        column("parent", "uuid"),
        column("size", "integer", { default: "5" }),
      ],
      {
        checks: [
          {
            name: "item_size_folder",
            expression: "NOT is_folder OR size IS NULL",
          },
        ],
      }
    ),
    table("line", [ID, column("owner", "uuid")]),
  ]
  const keep = (from: string, to: string) => ({ from, to })
  const build = () =>
    rowsOf(
      [
        moved("items", "item", {
          kept: [
            keep("id", "id"),
            keep("grp", "is_folder"),
            keep("up", "parent"),
          ],
        }),
        moved("rows", "line", {
          kept: [keep("id", "id"), keep("item", "owner")],
        }),
      ],
      desired,
      LIVE,
      model
    ).checks

  it("a parent that is an item and a line of a folder are violations", () => {
    const checks = build()
    const [parent, attribute, lines] = checks as [RowCheck, RowCheck, RowCheck]
    expect(brief(checks)).toEqual([
      ["violation", "items", "parent", "tree_insert", "compute"],
      ["violation", "items", "is_folder,size", "item_size_folder", "write"],
      ["violation", "rows", "owner", "lines_insert", "compute"],
    ])
    expect(parent.sql).toMatch(
      / AS o ON o\.id = t\.parent WHERE NOT o\.is_folder$/
    )
    expect(parent.sql).toContain(
      "t.up AS parent FROM app.items AS t) AS t JOIN "
    )
    expect(lines.sql).toMatch(/ AS o ON o\.id = t\.owner WHERE o\.is_folder$/)
    // План знімає з груп типове значення нової колонки ще до обмеження
    expect(attribute.sql).toContain(
      "CASE WHEN t.grp THEN NULL ELSE (5)::integer END AS size"
    )
  })
})

describe("references", () => {
  const LINES = table("rows", [ID, column("item", "uuid")])
  const lines = moved("rows", "line", {
    kept: [
      { from: "id", to: "id" },
      { from: "item", to: "parent" },
    ],
    ownerScope: {
      column: "org",
      type: "uuid",
      parent: "parent",
      owner: { schema: "app", table: "item", key: "id", column: "org" },
    },
  })
  const items = moved("items", "item", {
    computed: [{ column: "org", type: "uuid", expression: "n" }],
  })
  const ITEM = table("item", [ID, column("org", "uuid")])
  const line = (foreignKeys: CatalogTable["foreignKeys"]) =>
    table("line", [ID, column("org", "uuid"), column("parent", "uuid")], {
      foreignKeys,
    })

  it("a table of the group is read as it will be, with the scope of its owner", () => {
    const { checks } = rowsOf(
      [items, lines],
      [
        ITEM,
        line([foreignKey("fk", ["org", "parent"], "item", ["org", "id"])]),
      ],
      [ITEMS, LINES]
    )
    const check = only(checks, "missingReference")
    const owner = (columns: string) =>
      `(SELECT ${columns} FROM app.items AS t JOIN pg_temp.simetra_fill_1 AS d ON t.id OPERATOR(pg_catalog.=) d.k1 WHERE NOT coalesce(pg_catalog.jsonb_exists_any(d.u, ARRAY['org']), false))`
    expect(check.sql).toBe(
      `SELECT f.simetra_key AS key, f.simetra_was AS was FROM (SELECT pg_catalog.jsonb_build_object('id', t.id) AS simetra_key, pg_catalog.jsonb_build_object('org', o.org, 'parent', t.item) AS simetra_was, o.org AS org, t.item AS parent FROM app.rows AS t LEFT JOIN ${owner("t.id AS id, d.v1 AS org")} AS o ON o.id OPERATOR(pg_catalog.=) t.item) AS f WHERE f.org IS NOT NULL AND f.parent IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${owner("d.v1 AS org, t.id AS id")} AS r WHERE r.org OPERATOR(pg_catalog.=) f.org AND r.id OPERATOR(pg_catalog.=) f.parent)`
    )
  })

  it("a table outside is read live; a table of this plan is empty and not read", () => {
    const check = (live: CatalogTable[]) =>
      only(
        rowsOf(
          [items, lines],
          [
            ITEM,
            {
              // `none` додасть двигун, порожньою: посилання в ній немає
              ...line([
                foreignKey("fk", ["parent"], "other", ["id"]),
                foreignKey("none_fk", ["none"], "other", ["id"]),
              ]),
              columns: [
                ID,
                column("org", "uuid"),
                column("parent", "uuid"),
                column("none", "uuid"),
              ],
            },
            table("other", [ID]),
          ],
          [ITEMS, LINES, ...live]
        ).checks,
        "missingReference"
      ).sql
    expect(check([table("other", [ID])])).toContain(
      " AND NOT EXISTS (SELECT 1 FROM (SELECT t.id AS id FROM app.other AS t) AS r WHERE "
    )
    const created = check([])
    expect(created.endsWith(" WHERE f.parent IS NOT NULL")).toBe(true)
    expect(created).not.toContain("other")
  })

  it("a table outside the model is not judged: the engine key meets its rows", () => {
    const provider = {
      ...foreignKey("user_fk", ["org"], "user", ["id"]),
      references: { schema: "better_auth", table: "user", columns: ["id"] },
    }
    const { checks } = rowsOf(
      [items, lines],
      [ITEM, line([provider, foreignKey("fk", ["parent"], "item", ["id"])])],
      [ITEMS, LINES]
    )
    expect(only(checks, "missingReference").rule).toBe("fk")
  })

  it("a new table under a name the group frees is empty", () => {
    const { checks } = rowsOf(
      [lines],
      [
        line([foreignKey("fk", ["parent"], "rows", ["id"])]),
        // Цей самий план створює її на місці старої
        LINES,
        table("item", [ID, column("org", "uuid")]),
      ],
      [LINES]
    )
    expect(
      only(checks, "missingReference").sql.endsWith(
        " WHERE f.parent IS NOT NULL"
      )
    ).toBe(true)
  })

  it("a key from outside is judged only where the plan places it", () => {
    const outside = (columns: string[], to: string[], target = "item") =>
      table("log", [ID, column("org", "uuid"), column("item", "uuid")], {
        foreignKeys: [foreignKey("log_fk", columns, target, to)],
      })
    const checks = (desired: CatalogTable, live: CatalogTable) =>
      brief(rowsOf([items], [ITEM, desired], [ITEMS, live]).checks).filter(
        (c) => c[0] === "missingReference"
      )
    const held = outside(["item"], ["id"], "items")
    expect(checks(outside(["item"], ["id"]), held)).toEqual([])
    expect(checks(outside(["org", "item"], ["org", "id"]), held)).toEqual([
      ["missingReference", "log", "org,item", "log_fk", "compute"],
    ])
  })

  it("the map of names is a parameter: the same rows are read the other way", () => {
    const back: GroupMove = {
      tables: [
        moved("item", "items", {
          kept: [
            { from: "id", to: "id" },
            { from: "name", to: "title" },
          ],
        }),
      ],
    }
    const rows = futureRows({
      move: back,
      live: { tables: [table("item", [ID, column("name", "text")])] },
      desired: { tables: [ITEMS] },
      folders: [],
      values: "filled",
      parse,
    })
    expect(rows({ schema: "app", name: "items" }, ["title"])).toBe(
      "(SELECT t.name AS title FROM app.item AS t)"
    )
  })
})

describe("numbers", () => {
  const shared = { numerator: { kind: "Numerator", name: "Codes" } }
  const kinds = async (numbering: Record<string, unknown> = {}) => {
    const r = await compile(
      metaFiles({
        "project.meta.json": { ...project(), defaultSchema: "app" },
        "numerators/Codes/Codes.meta.json": numerator("Codes", {
          id: uuid(3),
          numberType: "String",
          numberLength: 5,
          numberPeriodicity: "None",
          ...numbering,
        }),
        ...Object.fromEntries(
          ["Item", "Peer", "Own"].map((name, i) => [
            `catalogs/${name}/${name}.meta.json`,
            catalog(name, {
              id: uuid(10 + i),
              ...(name === "Own" ? {} : shared),
            }),
          ])
        ),
      })
    )
    if (r.model === undefined) throw new Error(JSON.stringify(r.diagnostics))
    return r.model
  }
  const build = async (o: {
    numbering?: Record<string, unknown>
    registry?: boolean
    renumbered?: string[]
  }) => {
    const model = await kinds(o.numbering)
    const desired = catalogFromSnapshot(model.physical).tables
    const live = desired.filter(
      (t) => o.registry !== false || t.name !== "numbers"
    )
    const item = desired.find((t) => t.name === "item")!
    return rowsOf(
      [
        moved("item", "item", {
          id: uuid(10),
          kept: item.columns.map((c) => ({ from: c.name, to: c.name })),
        }),
      ],
      desired,
      live,
      model,
      o.renumbered
    ).checks.filter((c) => c.columns.join() === "code")
  }

  it("meet each other and the registry of the objects outside the group", async () => {
    const [duplicate, last] = await build({})
    expect(duplicate).toMatchObject({
      kind: "duplicate",
      rule: "item_number_unique",
    })
    // Об'єкт із власним нумератором сюди не потрапляє, об'єкт групи — теж:
    // його рядки реєстру план перебудує
    expect(duplicate!.sql).toContain(
      ` UNION ALL SELECT object, row_id, numerator, scope, period, number, uniq FROM simetra.numbers WHERE object IN ('${uuid(11)}')) AS n(`
    )
    expect(duplicate!.sql).toContain(
      "OVER (PARTITION BY n.numerator, n.scope, n.period, n.number) AS same"
    )
    expect(duplicate!.sql).toContain(
      `WHERE s.object = '${uuid(10)}' AND s.same > 1`
    )
    expect(last).toMatchObject({ kind: "violation", length: 5 })
    expect(last!.sql).toContain(
      "pg_catalog.char_length(((x.m)[2]::numeric + 1)::text) > 5 - pg_catalog.char_length((x.m)[1])"
    )
  })

  it("take an object the plan renumbers from its table, not from the registry", async () => {
    const [duplicate] = await build({ renumbered: [uuid(11)] })
    expect(duplicate!.sql).not.toContain("simetra.numbers")
    expect(duplicate!.sql).toMatch(
      new RegExp(
        `UNION ALL SELECT '${uuid(11)}'::uuid, t\\.id, .* FROM app\\.peer AS t\\)`
      )
    )
  })

  it("does not read a registry that this plan creates", async () => {
    const [duplicate] = await build({ registry: false })
    expect(duplicate!.sql).not.toContain("simetra.numbers")
  })

  it("asks only what the numerator holds", async () => {
    expect(
      (await build({ numbering: { unique: false, autonumber: false } })).map(
        (c) => c.kind
      )
    ).toEqual([])
  })
})

describe("own types", () => {
  /** Відповідає типом `type`; проба рівності падає з `sqlstate`. */
  const own = async (
    type: string,
    target: string,
    o: { category?: string; sqlstate?: string } = {}
  ) => {
    const tx: ApplyTransaction = {
      query: <R extends Record<string, unknown>>(
        sql: string,
        params?: unknown[]
      ) => {
        if (sql.includes("FILTER") && o.sqlstate !== undefined)
          return Promise.reject(new ApplyDbError("no", o.sqlstate))
        const rows = sql.includes("AS s(name, i)")
          ? (params![0] as string[]).map(() => ({ value: "" }))
          : sql.includes("pg_typeof")
            ? [{ type, category: o.category ?? "N" }]
            : []
        return Promise.resolve(rows as unknown as R[])
      },
      extract: () => Promise.reject(new Error("not used")),
    }
    const computed = [{ column: "v", type: target, expression: "n" }]
    const move = await withOwnTypes(tx, {
      tables: [moved("items", "item", { computed })],
    })
    return move.tables[0]!.computed[0]!.own?.compare
  }

  it.each([
    ["numeric", "integer", "value"],
    // Обрізаний рядок у власний тип назад не приводиться
    ["date", "character varying(4)", "text"],
    ["date[]", "character varying(4)[]", "text"],
    ["double precision", "numeric(10,2)", "number"],
    ["integer", "integer", undefined],
    ["json", "jsonb", undefined],
  ])("%s into %s compares by %s", async (type, target, expected) => {
    expect(await own(type, target)).toBe(expected)
  })

  it("keeps the leading zeros of a text in sight, also in an array", async () => {
    const text = { category: "S" }
    expect(await own("bpchar", "integer", text)).toBe("digits")
    expect(await own("text[]", "numeric(6,2)[]", text)).toBe("digits")
    expect(await own("text", "date", text)).toBe("value")
  })

  it("falls back to text without an equality or a cast back, and only then", async () => {
    for (const sqlstate of ["42883", "42846"])
      expect(await own("jsonb", "integer", { sqlstate })).toBe("text")
    await expect(
      own("jsonb", "integer", { sqlstate: "42501" })
    ).rejects.toMatchObject({ sqlstate: "42501" })
  })
})
