import { beforeAll, describe, expect, it } from "vitest"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { reachableUnits, unitReads } from "../sql/reads"
import { generatedUnit, type VerbatimUnit } from "../sql/units"

let parse: SqlParser
let plpgsql: PlpgsqlParser
beforeAll(async () => {
  ;[parse, plpgsql] = await Promise.all([loadSqlParser(), loadPlpgsqlParser()])
})

const unitOf = (sql: string): VerbatimUnit => ({
  ...generatedUnit(sql, "public", parse),
  file: "sql/public/f.sql",
  line: 1,
})

const SHELL = "STABLE SECURITY DEFINER SET search_path = ''"
const sqlFn = (body: string) =>
  `CREATE FUNCTION public.f() RETURNS SETOF uuid LANGUAGE sql ${SHELL} AS $$ ${body} $$`
const plpgsqlFn = (body: string) =>
  `CREATE FUNCTION public.f() RETURNS void LANGUAGE plpgsql ${SHELL} AS $$ DECLARE v uuid; q text; BEGIN ${body} END $$`

const readsOf = (sql: string) => {
  const unit = unitOf(sql)
  return unitReads(unit, [unit], parse, plpgsql)
}

describe("unitReads", () => {
  it("returns the relations and the proc calls of one parse", () => {
    const sql = plpgsqlFn(
      "SELECT m.id INTO v FROM public.member m WHERE public.allowed(m.id); EXECUTE 'SELECT 1 FROM public.grants'; IF public.flag() THEN RETURN; END IF;"
    )
    const unit = unitOf(sql)
    const reads = unitReads(unit, [unit], parse, plpgsql)
    expect(reads.relations).toEqual([
      { schema: "public", name: "member" },
      { schema: "public", name: "grants" },
    ])
    expect(reads.calls).toEqual([
      { schema: "public", name: "allowed" },
      { schema: "public", name: "flag" },
    ])
    expect(reads.complete).toBe(true)
    // Дерева кожного прочитаного оператора — для суду форми SELECT.
    expect(reads.statements).toHaveLength(3)
  })

  // Некваліфіковане ім'я з порожнім шляхом — лише вбудоване, як в обході.
  it("drops an unqualified call under an empty search_path", () => {
    expect(readsOf(sqlFn("SELECT gen_random_uuid()")).calls).toEqual([])
  })

  it.each([
    ["a non-literal EXECUTE", plpgsqlFn("EXECUTE q INTO v;")],
    [
      "another language",
      `CREATE FUNCTION public.f() RETURNS SETOF uuid LANGUAGE plperl ${SHELL} AS $$ return; $$`,
    ],
    ["an unparsable sql body", sqlFn("SELEC id FROM public.member")],
    ["an unparsable plpgsql body", plpgsqlFn("SELEC 1;")],
  ])("marks %s as an incomplete parse", (_, sql) => {
    expect(readsOf(sql).complete).toBe(false)
  })

  it("reads a statement unit as one complete tree", () => {
    const reads = readsOf(
      "CREATE VIEW public.v AS SELECT m.id FROM public.member m"
    )
    expect(reads).toMatchObject({
      relations: [{ schema: "public", name: "member" }],
      complete: true,
    })
    expect(reads.statements).toHaveLength(1)
  })
})

describe("reachableUnits", () => {
  const reached = (target: string) => {
    const view = unitOf(
      "CREATE VIEW public.v AS SELECT (d).g[1] AS g FROM public.docs d"
    )
    return reachableUnits(view, [view, unitOf(target)], parse, plpgsql).map(
      (u) => u.identity
    )
  }

  // Запис `(d).g[1]` — виклик `g(d)`: читач, що його не бачить, пропускає тіло.
  it.each([
    [
      "a function with a DEFAULT parameter",
      `CREATE FUNCTION public.g(d public.docs, n int DEFAULT 1) RETURNS uuid[] LANGUAGE sql ${SHELL} AS $$ SELECT NULL $$`,
      ["function:public.g(public.docs,int4)"],
    ],
    [
      "an aggregate",
      "CREATE AGGREGATE public.g(public.docs) (SFUNC = public.s, STYPE = uuid[])",
      ["aggregate:public.g(public.docs)"],
    ],
    [
      "no function without parameters",
      `CREATE FUNCTION public.g() RETURNS uuid[] LANGUAGE sql ${SHELL} AS $$ SELECT NULL $$`,
      [],
    ],
  ])("reaches through a chain of names %s", (_, target, expected) => {
    expect(reached(target)).toEqual(expected)
  })
})
