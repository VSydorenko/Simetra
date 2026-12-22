import { loadSqlParser } from "simetra/compiler"
import type { CatalogDifference, CatalogModel } from "simetra/model"
import { describe, expect, it } from "vitest"
import { promotionDriftRefusal } from "../promotion"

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
})
