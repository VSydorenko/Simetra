import { beforeAll, describe, expect, it } from "vitest"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { readSqlUnits } from "../sql/units"

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const CODE = "sql.grant-target-unqualified"

function read(sql: string) {
  const { units, diagnostics } = readSqlUnits(
    [{ file: "sql/app/g.sql", text: sql, schema: "app" }],
    parse,
    []
  )
  return { units, refusals: diagnostics.filter((d) => d.code === CODE) }
}

// Ціль дослівного GRANT/REVOKE без схеми чи з %TYPE: ключ цілі брав би схему
// файлу, а Postgres розв'язує ім'я за сесією (спека П2 §8.3, Р-980-8).
const REFUSED: [string, string, "unqualified" | "typeReference"][] = [
  ["function", "GRANT EXECUTE ON FUNCTION f(uuid) TO r;", "unqualified"],
  [
    "function, no arguments",
    "GRANT EXECUTE ON FUNCTION f TO r;",
    "unqualified",
  ],
  ["procedure", "GRANT EXECUTE ON PROCEDURE p(uuid) TO r;", "unqualified"],
  ["routine", "GRANT EXECUTE ON ROUTINE f(uuid) TO r;", "unqualified"],
  ["table", "GRANT SELECT ON v TO r;", "unqualified"],
  ["explicit TABLE keyword", "GRANT SELECT ON TABLE v TO r;", "unqualified"],
  ["sequence", "GRANT USAGE ON SEQUENCE sq TO r;", "unqualified"],
  ["type", "GRANT USAGE ON TYPE t TO r;", "unqualified"],
  ["domain", "GRANT USAGE ON DOMAIN d TO r;", "unqualified"],
  ["second target of a list", "GRANT SELECT ON s.a, b TO r;", "unqualified"],
  [
    "REVOKE of a function",
    "REVOKE EXECUTE ON FUNCTION f(uuid) FROM r;",
    "unqualified",
  ],
  ["REVOKE of a relation", "REVOKE SELECT ON v FROM r;", "unqualified"],
  [
    "%TYPE in a function signature",
    "GRANT EXECUTE ON FUNCTION s.f(s.t.c%TYPE) TO r;",
    "typeReference",
  ],
  [
    "%TYPE in a procedure signature",
    "GRANT EXECUTE ON PROCEDURE s.p(s.t.c%TYPE) TO r;",
    "typeReference",
  ],
  [
    "REVOKE with %TYPE",
    "REVOKE EXECUTE ON FUNCTION s.f(s.t.c%TYPE) FROM r;",
    "typeReference",
  ],
]

describe("sql.grant-target-unqualified", () => {
  it.each(REFUSED)("refuses %s", (_form, sql, reason) => {
    const { refusals } = read(sql)
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toMatchObject({
      code: CODE,
      severity: "error",
      params: {
        line: 1,
        reason,
        statement: sql.startsWith("REVOKE") ? "REVOKE" : "GRANT",
      },
    })
  })

  it("accepts qualified targets, every form", () => {
    const { units, refusals } = read(
      [
        "GRANT EXECUTE ON FUNCTION s.f(uuid) TO r;",
        "GRANT EXECUTE ON FUNCTION s.g TO r;",
        "GRANT EXECUTE ON PROCEDURE s.p(uuid) TO r;",
        "GRANT EXECUTE ON ROUTINE s.f(uuid) TO r;",
        "GRANT SELECT ON s.a, s.b TO r;",
        "GRANT USAGE ON SEQUENCE s.sq TO r;",
        "GRANT USAGE ON TYPE s.t TO r;",
        "GRANT USAGE ON DOMAIN s.d TO r;",
        "REVOKE SELECT ON s.a FROM r;",
      ].join("\n")
    )
    expect(refusals).toEqual([])
    expect(units).toHaveLength(9)
  })

  it("names the line of the offending statement", () => {
    const { refusals } = read(
      "GRANT SELECT ON s.a TO r;\n\nGRANT SELECT ON b TO r;"
    )
    expect(refusals.map((d) => d.params?.line)).toEqual([3])
  })
})
