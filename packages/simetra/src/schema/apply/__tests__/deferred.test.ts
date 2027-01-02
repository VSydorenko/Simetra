import { beforeAll, describe, expect, it } from "vitest"
import {
  canonicalSnapshot,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import {
  catalogFromSnapshot,
  type CatalogColumn,
  type CatalogEnumType,
} from "simetra/model"
import {
  deferredColumns,
  desiredForApply,
  NO_DEFERRED,
  renderApplyState,
  renderDesiredState,
  type ApplyState,
  type DeferredColumns,
  type GroupMove,
  type GroupTable,
} from "simetra/schema"
import {
  attribute,
  catalog,
  customTable,
  metaFiles,
  project,
  uuid,
} from "../../../compiler/__tests__/helpers"

/**
 * Відкладені колонки бажаного стану (спека промоції §5): звідки береться
 * перелік і що він міняє в бажаному SQL. Хто справді читає колонку й чи
 * переживає вона план, доводить `deferred-columns.db.test.ts` дизайнера.
 */

type Json = Record<string, unknown>
const kind = (name: string, physicalName: string, n: number, rest: Json = {}) =>
  catalog(name, {
    id: uuid(n),
    physicalName,
    kindLabel: physicalName,
    numbering: false,
    ...rest,
  })

async function compiled(...objects: Json[]): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({
      "project.meta.json": { ...project(), defaultSchema: "app" },
      ...Object.fromEntries(
        objects.map((o) => {
          const name = o.name as string
          return [
            o.kind === "CustomTable"
              ? `custom-tables/${name}/${name}.meta.json`
              : `catalogs/${name}/${name}.meta.json`,
            o,
          ]
        })
      ),
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const column = (
  name: string,
  type = "text",
  rest: Partial<CatalogColumn> = {}
) => ({ name, type, notNull: false, ...rest }) satisfies CatalogColumn

type Settled = Exclude<ApplyState, { status: "corrupt" }>

/** Стан, у якому каталог marker має колонки понад застосований знімок. */
function applied(
  model: CompiledModel,
  extra: Record<string, CatalogColumn[]>,
  enumTypes: CatalogEnumType[] = []
): Settled {
  const snapshot = catalogFromSnapshot(model.physical)
  return {
    status: "applied",
    rowVersionEpoch: true,
    marker: {
      snapshot: canonicalSnapshot(model),
      catalog: {
        tables: snapshot.tables.map((t) => ({
          ...t,
          columns: [...t.columns, ...(extra[t.name] ?? [])],
        })),
        enumTypes: [...snapshot.enumTypes, ...enumTypes],
        units: [],
      },
    } as unknown as Extract<ApplyState, { status: "applied" }>["marker"],
  }
}

const listed = (d: DeferredColumns) =>
  d.columns.map((c) => `${c.schema}.${c.table}.${c.column.name}`)

const party = kind("Party", "party", 9201)
const unit = kind("Unit", "unit", 9301)
const oldTable = customTable("Client", {
  id: uuid(9401),
  physicalName: "clients",
  columns: [
    {
      id: uuid(9402),
      name: "id",
      physicalName: "id",
      type: "UUID",
      notNull: true,
    },
  ],
  primaryKey: { name: "clients_pkey", columns: ["id"] },
})
const newTable = kind("Client", "client", 9401)

const move = (deferred: GroupTable["deferred"]): GroupMove => ({
  tables: [
    {
      id: uuid(9401),
      schema: "app",
      from: "clients",
      to: "client",
      primaryKey: { from: "clients_pkey", to: "client_pkey" },
      key: ["id"],
      kept: [{ from: "id", to: "id" }],
      deferred,
      computed: [],
      joins: [],
    },
  ],
})

let both: CompiledModel
let before: CompiledModel
let after: CompiledModel
beforeAll(async () => {
  both = await compiled(party, unit)
  before = await compiled(party, unit, oldTable)
  after = await compiled(party, unit, newTable)
})

describe("deferredColumns", () => {
  it("a target without moved tables has none", () => {
    expect(deferredColumns({ status: "fresh" }, both, undefined)).toEqual(
      NO_DEFERRED
    )
    expect(deferredColumns(applied(both, {}), both, undefined)).toEqual(
      NO_DEFERRED
    )
  })

  it("joins the marker for tables outside the group with the group's own list", () => {
    // Друга група після першої: «party» перенесено раніше, «clients» — зараз
    const state = applied(before, {
      party: [column("simetra_old_code")],
      clients: [column("simetra_old_tax", "text", { comment: "Tax number" })],
    })
    const group = move([
      {
        from: "simetra_old_tax",
        to: "simetra_old_tax",
        type: "text",
        use: "unused",
        releases: {},
      },
      {
        from: "title",
        to: "simetra_old_title",
        type: "character varying(40)",
        collation: { name: "C" },
        use: "taken",
        releases: { notNull: true },
      },
    ])
    expect(deferredColumns(state, after, group)).toEqual({
      columns: [
        {
          schema: "app",
          table: "party",
          column: column("simetra_old_code"),
        },
        {
          schema: "app",
          table: "client",
          unused: true,
          column: column("simetra_old_tax", "text", { comment: "Tax number" }),
        },
        {
          schema: "app",
          table: "client",
          was: "title",
          column: column("simetra_old_title", "character varying(40)", {
            collation: { name: "C" },
          }),
        },
      ],
      enumTypes: [],
    })
  })

  it("a group table that keeps its name is listed once, by the group", () => {
    // Marker ще описує стару форму таблиці під тією самою назвою
    const state = applied(both, { unit: [column("simetra_old_code")] })
    const [table] = move([
      {
        from: "simetra_old_code",
        to: "simetra_old_code",
        type: "text",
        use: "unused",
        releases: {},
      },
    ]).tables
    const group = { tables: [{ ...table!, from: "unit", to: "unit" }] }
    expect(listed(deferredColumns(state, both, group))).toEqual([
      "app.unit.simetra_old_code",
    ])
  })

  it("a dropped table and a column the model describes again give none", async () => {
    const state = applied(both, {
      party: [column("simetra_old_code"), column("code_again")],
      unit: [column("simetra_old_code")],
    })
    const desired = await compiled(
      kind("Party", "party", 9201, {
        attributes: [
          attribute("codeAgain", {
            id: uuid(9202),
            physicalName: "code_again",
            type: "Text",
          }),
        ],
      })
    )
    expect(listed(deferredColumns(state, desired, undefined))).toEqual([
      "app.party.simetra_old_code",
    ])
  })

  it("an attribute removed from the model is not deferred: the plan drops it", async () => {
    const wide = await compiled(
      kind("Party", "party", 9201, {
        attributes: [attribute("note", { id: uuid(9203), type: "Text" })],
      }),
      unit
    )
    expect(deferredColumns(applied(wide, {}), both, undefined)).toEqual(
      NO_DEFERRED
    )
  })

  it("keeps the enum type only a deferred column still holds", () => {
    const status = { schema: "app", name: "status", values: ["new", "done"] }
    const free = { schema: "app", name: "free", values: ["x"] }
    const state = applied(
      both,
      { party: [column("simetra_old_status", "app.status[]")] },
      [free, status]
    )
    expect(deferredColumns(state, both, undefined).enumTypes).toEqual([status])
    const describing = {
      physical: {
        ...both.physical,
        enumTypes: [{ ...status, origin: { objectId: uuid(9501) } }],
      },
    }
    expect(deferredColumns(state, describing, undefined).enumTypes).toEqual([])
  })
})

describe("desiredForApply", () => {
  const plain = (model: CompiledModel) =>
    `${renderDesiredState(model).sql}\n\n${renderApplyState(model)}`
  /** Гранти читання таблиці; звірка дослівна, бо оракул — текст гранту. */
  const selects = (sql: string, table: string) =>
    sql
      .split("\n")
      .filter((l) =>
        new RegExp(`^GRANT SELECT.* ON TABLE app\\.${table} `).test(l)
      )

  it("without deferred columns the SQL is the model's, byte for byte", async () => {
    expect((await desiredForApply(both, NO_DEFERRED)).sql).toBe(plain(both))
  })

  it("adds the column to its table and opens the model's columns only to readers", async () => {
    const model = await compiled(
      kind("Party", "party", 9201, { publicRead: "anon" }),
      unit
    )
    const { sql } = await desiredForApply(model, {
      columns: [
        {
          schema: "app",
          table: "party",
          column: column("simetra_old_status", "app.status", {
            comment: "Old",
          }),
        },
      ],
      enumTypes: [{ schema: "app", name: "status", values: ["new"] }],
    })
    const create = sql.slice(sql.indexOf("CREATE TABLE app.party ("))
    expect(create.slice(0, create.indexOf(");"))).toContain(
      "\n  simetra_old_status app.status"
    )
    expect(sql.indexOf("CREATE TYPE app.status AS ENUM ('new');")).toBeLessThan(
      sql.indexOf("CREATE TABLE app.party (")
    )
    expect(sql).toContain(
      "COMMENT ON COLUMN app.party.simetra_old_status IS 'Old';"
    )
    const columns = model.physical.tables
      .find((t) => t.name === "party")!
      .columns.map((c) => c.name)
      .join(", ")
    expect(columns).toContain("description")
    expect(selects(sql, "party").sort()).toEqual([
      `GRANT SELECT (${columns}) ON TABLE app.party TO simetra_anon;`,
      `GRANT SELECT (${columns}) ON TABLE app.party TO simetra_user;`,
      "GRANT SELECT ON TABLE app.party TO simetra_command;",
    ])
    // Сусідня таблиця — дослівно та сама
    expect(selects(sql, "unit")).toEqual(selects(plain(model), "unit"))
    expect(selects(sql, "unit")).toContain(
      "GRANT SELECT ON TABLE app.unit TO simetra_user;"
    )
    // Табличний `REVOKE` знімає й колонкові гранти, тож мусить іти раніше
    expect(
      sql.indexOf("REVOKE ALL ON TABLE app.party FROM simetra_user;")
    ).toBeLessThan(sql.indexOf(`GRANT SELECT (${columns}) ON TABLE app.party`))
  })

  it("a table whose grants the application writes is an error, not a silent gap", async () => {
    await expect(
      desiredForApply(before, {
        columns: [
          {
            schema: "app",
            table: "clients",
            column: column("simetra_old_code"),
          },
        ],
        enumTypes: [],
      })
    ).rejects.toThrow(/app\.clients has columns outside the model/)
  })
})
