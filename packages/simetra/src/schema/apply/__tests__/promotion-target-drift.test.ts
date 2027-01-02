import { loadSqlParser } from "simetra/compiler"
import type { CatalogDifference, CatalogModel } from "simetra/model"
import { describe, expect, it } from "vitest"
import { promotionDriftRefusal } from "../promotion"
import { groupDriftRefusal } from "../group-plan"

const parse = await loadSqlParser()

const EMPTY: CatalogModel = { tables: [], enumTypes: [], units: [] }
const FILE = "plans/x.promotion.json"

const grant = (n: number) => ({
  class: "grant" as const,
  identity: `grant:grant:table:app.t${n}:writer_${n}:insert`,
  schema: "",
  name: `table:app.t${n}`,
  sql: `GRANT INSERT ON TABLE app.t${n} TO writer_${n};`,
})
const difference = (path: string): CatalogDifference => ({
  path,
  kind: "extra",
  detail: "",
})

const refusal = (
  over: Partial<Parameters<typeof promotionDriftRefusal>[0]["verdict"]>,
  live: CatalogModel = EMPTY
) =>
  promotionDriftRefusal({
    verdict: {
      ok: true,
      fromHash: "0",
      drift: { reason: "drift", sections: ["acl"], paths: [] },
      proven: false,
      differences: [],
      diagnostics: [],
      ...over,
    },
    tables: [{ schema: "app", name: "t1" }],
    applied: EMPTY,
    live,
    parse,
    file: FILE,
  })

describe("promotionDriftRefusal", () => {
  it("passes only a target proven equal", () => {
    expect(refusal({ drift: null, proven: true })).toBeUndefined()
    // Дрейфу не видно, бо відбитки непорівнянні: рівності не доведено
    expect(refusal({ drift: null })?.params).toEqual({
      file: FILE,
      cause: "unverified",
    })
  })

  it("lists the grants first, names their roles and counts what it omits", () => {
    const grants = [grant(1), grant(2)]
    const found = refusal(
      {
        differences: [
          ...Array.from({ length: 30 }, (_, i) =>
            difference(`tables.app.a${i}`)
          ),
          ...grants.map((g) => difference(`units.${g.identity}`)),
        ],
      },
      { ...EMPTY, units: grants }
    )
    const params = found!.params!
    expect(String(params.objects).split(", ").slice(0, 3)).toEqual([
      ...grants.map((g) => `units.${g.identity}`),
      "tables.app.a0",
    ])
    expect(params).toMatchObject({
      omitted: 12,
      roles: "writer_1, writer_2",
      elsewhere: "no",
    })
    expect(found!.message).toContain("12 more")
  })

  it("does not claim the difference is elsewhere when only a fingerprint section shows it", () => {
    const params = refusal({})!.params
    expect(params).toMatchObject({
      cause: "drift",
      sections: "acl",
      objects: "",
      elsewhere: "no",
    })
  })

  const unit = (
    cls: CatalogModel["units"][number]["class"],
    identity: string,
    sql: string,
    name = ""
  ) => ({ class: cls, identity, schema: name === "" ? "" : "app", name, sql })

  // Відмова не сміє казати неправду: чия різниця і які ролі названо
  it.each([
    {
      name: "a function that shares the name of the table",
      unit: unit(
        "grant",
        "grant:grant:function:app.t1():reader:execute",
        "GRANT EXECUTE ON FUNCTION app.t1() TO reader;"
      ),
      expected: { elsewhere: "yes", roles: "reader" },
    },
    {
      name: "default privileges on sequences",
      unit: unit(
        "defaultPrivileges",
        "defaultPrivileges:x",
        "ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE ON SEQUENCES TO reader;"
      ),
      expected: { elsewhere: "yes", roles: "reader" },
    },
    {
      name: "default privileges on tables",
      unit: unit(
        "defaultPrivileges",
        "defaultPrivileges:y",
        "ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT INSERT ON TABLES TO writer;"
      ),
      expected: { elsewhere: "no", roles: "writer" },
    },
    {
      name: "a grant on a schema",
      unit: unit(
        "grant",
        "grant:grant:schema:app:reader:usage",
        "GRANT USAGE ON SCHEMA app TO reader;"
      ),
      expected: { elsewhere: "yes", roles: "reader" },
    },
    {
      name: "a role whose name holds a comma",
      unit: unit(
        "grant",
        'grant:grant:table:app.t1:"batch, etl":insert',
        'GRANT INSERT ON TABLE app.t1 TO "batch, etl";'
      ),
      expected: { elsewhere: "no", roles: '"batch, etl"' },
    },
    {
      name: "the replica identity of the table",
      unit: unit(
        "replicaIdentity",
        "replicaIdentity:app.t1",
        "ALTER TABLE app.t1 REPLICA IDENTITY FULL;",
        "t1"
      ),
      expected: { elsewhere: "no", roles: "" },
    },
  ])("says the truth about $name", ({ unit: u, expected }) => {
    expect(
      refusal(
        { differences: [difference(`units.${u.identity}`)] },
        { ...EMPTY, units: [u] }
      )!.params
    ).toMatchObject(expected)
  })
})

describe("groupDriftRefusal", () => {
  const judge = (paths: string[], proven = false) =>
    groupDriftRefusal({
      verdict: {
        ok: true,
        fromHash: "0",
        drift: { reason: "drift", sections: ["columns"], paths: [] },
        proven,
        differences: paths.map(difference),
        diagnostics: [],
      },
      tables: [{ schema: "app", name: "t1" }],
      applied: EMPTY,
      live: EMPTY,
      parse,
    })

  it("judges only the tables of the group", () => {
    expect(judge([], true)).toBeUndefined()
    expect(judge(["tables.app.t10", "tables.app.t2.columns.a"])).toBeUndefined()
    const found = judge(["tables.app.t2", "tables.app.t1.columns.a"])
    expect(found).toMatchObject({
      code: "plan.promotion-drift",
      params: { objects: "tables.app.t1.columns.a", elsewhere: "no" },
    })
    expect(found!.message).not.toContain("undefined")
  })

  it("refuses a difference that names no object: it may be in the group", () => {
    expect(judge([])?.params).toMatchObject({ cause: "drift", objects: "" })
    const unread = groupDriftRefusal({
      verdict: {
        ok: true,
        fromHash: "0",
        drift: null,
        proven: false,
        differences: [],
        diagnostics: [],
      },
      tables: [],
      applied: EMPTY,
      live: EMPTY,
      parse,
    })
    expect(unread?.params).toEqual({ cause: "unverified" })
    expect(unread!.message).not.toContain("undefined")
  })
})
