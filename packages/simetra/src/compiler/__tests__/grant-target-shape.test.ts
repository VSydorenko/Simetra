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

type Reason = "unqualified" | "typeReference" | "argumentType"

// Ціль дослівного GRANT/REVOKE без схеми, з %TYPE чи з типом аргументу без
// схеми поза каталогом: ключ цілі брав би схему файлу чи лишав тип як є, а
// Postgres розв'язує ім'я за сесією (спека П2 §8.3, Р-980-8, Р-980-9).
// Остання колонка — ціль, яку називає повідомлення.
const REFUSED: [string, string, Reason, string][] = [
  [
    "function",
    "GRANT EXECUTE ON FUNCTION f(uuid) TO r;",
    "unqualified",
    "f(uuid)",
  ],
  [
    "function, no arguments",
    "GRANT EXECUTE ON FUNCTION f TO r;",
    "unqualified",
    "f",
  ],
  [
    "procedure",
    "GRANT EXECUTE ON PROCEDURE p(uuid) TO r;",
    "unqualified",
    "p(uuid)",
  ],
  [
    "routine",
    "GRANT EXECUTE ON ROUTINE f(uuid) TO r;",
    "unqualified",
    "f(uuid)",
  ],
  ["table", "GRANT SELECT ON v TO r;", "unqualified", "v"],
  [
    "explicit TABLE keyword",
    "GRANT SELECT ON TABLE v TO r;",
    "unqualified",
    "v",
  ],
  ["sequence", "GRANT USAGE ON SEQUENCE sq TO r;", "unqualified", "sq"],
  ["type", "GRANT USAGE ON TYPE t TO r;", "unqualified", "t"],
  ["domain", "GRANT USAGE ON DOMAIN d TO r;", "unqualified", "d"],
  [
    "second target of a list",
    "GRANT SELECT ON s.a, b TO r;",
    "unqualified",
    "b",
  ],
  [
    "REVOKE of a function",
    "REVOKE EXECUTE ON FUNCTION f(uuid) FROM r;",
    "unqualified",
    "f(uuid)",
  ],
  ["REVOKE of a relation", "REVOKE SELECT ON v FROM r;", "unqualified", "v"],
  [
    "%TYPE in a function signature",
    "GRANT EXECUTE ON FUNCTION s.f(s.t.c%TYPE) TO r;",
    "typeReference",
    "s.f(s.t.c%type)",
  ],
  [
    "%TYPE in a procedure signature",
    "GRANT EXECUTE ON PROCEDURE s.p(s.t.c%TYPE) TO r;",
    "typeReference",
    "s.p(s.t.c%type)",
  ],
  [
    "REVOKE with %TYPE",
    "REVOKE EXECUTE ON FUNCTION s.f(s.t.c%TYPE) FROM r;",
    "typeReference",
    "s.f(s.t.c%type)",
  ],
  [
    "argument type outside the catalog without a schema",
    "GRANT EXECUTE ON FUNCTION s.f(citext) TO r;",
    "argumentType",
    "s.f(citext)",
  ],
  [
    "argument type without a schema after a catalog one",
    "GRANT EXECUTE ON FUNCTION s.f(int, citext) TO r;",
    "argumentType",
    "s.f(int4, citext)",
  ],
  [
    "array of an argument type without a schema",
    "GRANT EXECUTE ON PROCEDURE s.p(citext[]) TO r;",
    "argumentType",
    "s.p(citext[])",
  ],
  [
    "REVOKE with an argument type without a schema",
    "REVOKE EXECUTE ON FUNCTION s.f(citext) FROM r;",
    "argumentType",
    "s.f(citext)",
  ],
  [
    // `_x` — масив лише для типів каталогу: ім'я користувача — просто ім'я.
    "user type named like a catalog array",
    "GRANT EXECUTE ON FUNCTION s.f(_item) TO r;",
    "argumentType",
    "s.f(_item)",
  ],
  [
    "argument type without a schema in the second target of a list",
    "GRANT EXECUTE ON FUNCTION s.f(public.citext), s.g(citext) TO r;",
    "argumentType",
    "s.g(citext)",
  ],
]

describe("sql.grant-target-unqualified", () => {
  it.each(REFUSED)("refuses %s", (_form, sql, reason, target) => {
    const { refusals } = read(sql)
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toMatchObject({
      code: CODE,
      severity: "error",
      params: {
        line: 1,
        reason,
        statement: sql.startsWith("REVOKE") ? "REVOKE" : "GRANT",
        target,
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

  // Вбудований тип каталогу (перелік `pg_catalog`, псевдотипи теж) не
  // залежить від шляху сесії: синоніми, модифікатор, масив і назва з
  // ключовими словами — та сама форма.
  it.each([
    "public.citext",
    "int",
    "int4",
    "varchar(10)",
    "int[]",
    "_int4",
    "timestamp with time zone",
    "text",
    '"char"',
    "pg_catalog.text",
    "anyelement",
    "anyarray",
    "pg_catalog.anyelement",
  ])("accepts the argument type %s", (type) => {
    const sql = `GRANT EXECUTE ON FUNCTION s.f(${type}) TO r;\nREVOKE EXECUTE ON FUNCTION s.f(${type}) FROM r;`
    const { units, refusals } = read(sql)
    expect(refusals).toEqual([])
    expect(units).toHaveLength(2)
  })

  it("names the line of the offending statement", () => {
    const { refusals } = read(
      "GRANT SELECT ON s.a TO r;\n\nGRANT SELECT ON b TO r;"
    )
    expect(refusals.map((d) => d.params?.line)).toEqual([3])
  })
})
