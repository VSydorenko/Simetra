import { beforeAll, describe, expect, it } from "vitest"
import type { PhysicalTable } from "simetra/model"
import { deferredExposure, type DeferredDependent } from "../deferred-exposure"
import { catalogSignatureKey, identityKey } from "../sql/identity"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { readSqlUnits } from "../sql/units"
import { project } from "./helpers"

/**
 * Сторож відкладених колонок (спека промоції §6). Права й залежності — входом:
 * їхні запити доводить DB-рівень (`move-group-rights.db.test.ts`).
 */
let parse: SqlParser
let plpgsql: PlpgsqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
  plpgsql = await loadPlpgsqlParser()
})

const FILE = "sql/app/reads.sql"
const table = (name: string, columns: string[]) =>
  ({
    schema: "app",
    name,
    columns: columns.map((c) => ({ name: c, type: "text", notNull: false })),
  }) as unknown as PhysicalTable
const TABLES = [
  table("notice", ["id", "Title"]),
  table("plain", ["id"]),
  table("lines", ["id"]),
]
const DEFERRED = [
  { schema: "app", table: "notice", columns: ["simetra_old_secret"] },
]

function judge(
  sql: string,
  o: {
    /** Кому відкрито об'єкт за ім'ям; решта закрита. */
    open?: Record<string, string[]>
    readers?: Parameters<typeof deferredExposure>[0]["readers"]
    dependents?: DeferredDependent[]
    deferred?: typeof DEFERRED
    /** Одиниці платформи: без файлу. */
    platform?: string
  } = {}
) {
  const read = (text: string) => {
    const r = readSqlUnits([{ file: FILE, text, schema: "app" }], parse, [])
    expect(r.diagnostics).toEqual([])
    return r.units
  }
  const open = o.open ?? { f: ["public"], v: ["public"] }
  return deferredExposure({
    model: {
      sqlUnits: [
        ...read(sql).map((u) => ({ ...u, module: "app" })),
        ...read(o.platform ?? "").map((u) => ({
          ...u,
          module: "app",
          file: undefined,
          line: undefined,
        })),
      ],
      objects: [],
      physical: { tables: TABLES, enumTypes: [] },
      project: project() as never,
    },
    deferred: o.deferred ?? DEFERRED,
    readers: o.readers ?? (({ name }) => open[name] ?? []),
    dependents: o.dependents ?? [],
    parse,
    plpgsql,
  })
}
const DEFINER = "SECURITY DEFINER SET search_path = ''"
const sqlFn = (body: string, returns = "text", options = DEFINER, name = "f") =>
  `CREATE FUNCTION app.${name}() RETURNS ${returns} LANGUAGE sql ${options} AS $$ ${body} $$;`
const plFn = (body: string, declare = "", returns = "text", name = "f") =>
  `CREATE FUNCTION app.${name}() RETURNS ${returns} LANGUAGE plpgsql ${DEFINER} AS $$ DECLARE ${declare} BEGIN ${body} END $$;`
const view = (query: string, options = "", name = "v") =>
  `CREATE VIEW app.${name}${options} AS ${query};`

const whats = (r: ReturnType<typeof judge>) =>
  r.exposed.flatMap((e) =>
    e.reached.flatMap((x) => x.places.map((p) => p.what))
  )
const refused = (r: ReturnType<typeof judge>) => r.exposed.map((e) => e.object)

describe("deferredExposure: what touches a deferred column", () => {
  it.each([
    [
      "a star",
      sqlFn("SELECT n::text FROM (SELECT * FROM app.notice) n"),
      "row",
    ],
    [
      "a star over the table next to an unknown source",
      sqlFn(
        "SELECT x::text FROM (SELECT * FROM app.notice, jsonb_each('{}'::jsonb)) x"
      ),
      "row",
    ],
    ...[
      "app.notice n, jsonb_each('{}'::jsonb) e",
      "app.notice n CROSS JOIN LATERAL jsonb_array_elements('[]'::jsonb) e",
      "app.notice n, app.other() e",
      "app.notice n, app.low e",
      "app.notice n, auth.users e",
      "app.plain p, auth.users e, app.notice n",
    ].map(
      (from) =>
        [
          `a whole row value from ${from}`,
          sqlFn(`SELECT to_jsonb(n)::text FROM ${from}`),
          "row",
        ] as const
    ),
    [
      "a whole row value next to a CTE with unknown columns",
      sqlFn(
        "WITH e AS (SELECT * FROM jsonb_each('{}'::jsonb) e) SELECT to_jsonb(n)::text FROM app.notice n, e"
      ),
      "row",
    ],
    [
      "a whole row value under an unknown outer source",
      sqlFn(
        "SELECT (SELECT to_jsonb(n)::text FROM app.notice n LIMIT 1) FROM jsonb_each('{}'::jsonb) e"
      ),
      "row",
    ],
    [
      "a whole row value of the outer query",
      sqlFn(
        "SELECT (SELECT to_jsonb(n)::text FROM jsonb_each('{}'::jsonb) e) FROM app.notice n"
      ),
      "row",
    ],
    [
      "a whole row value by the table name",
      sqlFn(
        "SELECT to_jsonb(notice)::text FROM app.notice, jsonb_each('{}'::jsonb) e"
      ),
      "row",
    ],
    [
      "a whole row value of a join alias",
      sqlFn(
        "SELECT to_jsonb(j)::text FROM (jsonb_each('{}'::jsonb) e CROSS JOIN app.notice n) j"
      ),
      "row",
    ],
    [
      "a function of a join alias next to an unknown source",
      sqlFn(
        "SELECT j.to_jsonb::text FROM (app.notice n CROSS JOIN auth.users u) j"
      ),
      "unproven",
    ],
    [
      "a function of a join alias over known sources",
      sqlFn(
        "SELECT j.to_jsonb::text FROM (app.notice n CROSS JOIN app.lines l) j"
      ),
      "unproven",
    ],
    [
      "the column by an alias of the same name",
      sqlFn(
        "SELECT to_jsonb(simetra_old_secret)::text FROM app.notice simetra_old_secret, jsonb_each('{}'::jsonb) e"
      ),
      "column",
    ],
    [
      "a whole row value in RETURN",
      plFn(
        "RETURN (SELECT to_jsonb(n)::text FROM app.notice n, jsonb_each('{}'::jsonb) e);"
      ),
      "row",
    ],
    [
      "a record of the table next to an unknown source",
      plFn(
        "RETURN (SELECT to_jsonb(r)::text FROM jsonb_each('{}'::jsonb) e);",
        "r app.notice%ROWTYPE;"
      ),
      "row",
    ],
    [
      "a view with a whole row value next to an unknown source",
      view(
        "SELECT to_jsonb(n) AS n FROM app.notice n, jsonb_each('{}'::jsonb) e"
      ),
      "row",
    ],
    ...["INTERSECT", "EXCEPT", "UNION"].map(
      (op) =>
        [
          `a star that ${op} compares under EXISTS`,
          sqlFn(
            `SELECT 'x' WHERE EXISTS (SELECT * FROM app.notice ${op} SELECT '1', '2', '3')`
          ),
          "row",
        ] as const
    ),
    [
      "a star that INTERSECT compares under PERFORM",
      plFn(
        "PERFORM * FROM app.notice INTERSECT SELECT '1', '2', '3'; RETURN FOUND::text;"
      ),
      "row",
    ],
    [
      "a table whose path a separate ALTER FUNCTION sets",
      `${sqlFn("SELECT to_jsonb(n)::text FROM notice n")} ALTER FUNCTION app.f() SET search_path = app;`,
      "unproven",
    ],
    [
      "a whole row value",
      sqlFn("SELECT to_jsonb(n)::text FROM app.notice n"),
      "row",
    ],
    [
      "the row type in RETURNS",
      `CREATE FUNCTION app.f() RETURNS SETOF app.notice LANGUAGE plpgsql ${DEFINER} AS $$ BEGIN RETURN; END $$;`,
      "row",
    ],
    [
      "SELECT * INTO a record",
      plFn("SELECT * INTO r FROM app.notice; RETURN r.id;", "r record;"),
      "row",
    ],
    [
      "SELECT * INTO %ROWTYPE",
      plFn(
        "SELECT * INTO r FROM app.notice; RETURN r.id;",
        "r app.notice%ROWTYPE;"
      ),
      "row",
    ],
    [
      "FOR … IN SELECT *",
      plFn(
        "FOR r IN SELECT * FROM app.notice LOOP RETURN r.id; END LOOP;",
        "r record;"
      ),
      "row",
    ],
    [
      "FOR %ROWTYPE IN SELECT *",
      plFn(
        "FOR r IN SELECT * FROM app.notice LOOP RETURN r.id; END LOOP;",
        "r app.notice%ROWTYPE;"
      ),
      "row",
    ],
    [
      "an OUT record",
      "CREATE FUNCTION app.f(OUT o record) LANGUAGE plpgsql " +
        DEFINER +
        " AS $$ BEGIN SELECT * INTO o FROM app.notice; END $$;",
      "row",
    ],
    [
      "the bare column",
      sqlFn("SELECT simetra_old_secret FROM app.notice"),
      "column",
    ],
    [
      "the qualified column",
      sqlFn('SELECT n."simetra_old_secret" FROM app.notice n'),
      "column",
    ],
    [
      "a field of %ROWTYPE",
      plFn("RETURN r.simetra_old_secret;", "r app.notice%ROWTYPE;"),
      "column",
    ],
    [
      "SQL built at run time",
      plFn("EXECUTE 'SELECT 1' || ''; RETURN '';"),
      "unproven",
    ],
    [
      "a table the path decides",
      sqlFn("SELECT id FROM notice", "text", "SECURITY DEFINER"),
      "unproven",
    ],
    ["a view with a star", view("SELECT * FROM app.notice"), "row"],
    [
      "a view with a whole row value",
      view("SELECT to_jsonb(n) AS n FROM app.notice n"),
      "row",
    ],
    [
      "a view with the column",
      view("SELECT simetra_old_secret AS s FROM app.notice"),
      "column",
    ],
    [
      "a materialized view with a star",
      "CREATE MATERIALIZED VIEW app.v AS SELECT * FROM app.notice;",
      "row",
    ],
  ] as const)("refuses %s", (_name, sql, what) => {
    const r = judge(sql)
    expect(r.exposed).toHaveLength(1)
    expect(new Set(whats(r))).toContain(what)
    expect(r.others).toEqual([])
  })

  it.each([
    [
      "a function that names model columns",
      sqlFn('SELECT n."Title" FROM app.notice n WHERE id IS NOT NULL'),
    ],
    [
      "a named record",
      plFn(
        'SELECT id, "Title" INTO r FROM app.notice; RETURN r.id;',
        "r record;"
      ),
    ],
    [
      "a view that names model columns",
      view('SELECT id, "Title" FROM app.notice'),
    ],
    [
      "a view under WITH",
      view("WITH n AS (SELECT id FROM app.notice) SELECT id FROM n"),
    ],
    [
      "a named column of a join alias next to an unknown source",
      sqlFn('SELECT j."Title" FROM (app.notice n CROSS JOIN auth.users u) j'),
    ],
    [
      "EXISTS over UNION ALL",
      sqlFn(
        "SELECT 'x' WHERE EXISTS (SELECT * FROM app.notice UNION ALL SELECT '1', '2', '3')"
      ),
    ],
    [
      "a star over another table",
      sqlFn("SELECT p::text FROM (SELECT * FROM app.plain) p"),
    ],
    ["count(*)", sqlFn("SELECT count(*)::text FROM app.notice")],
    [
      "EXISTS (SELECT *)",
      sqlFn(
        "SELECT 'x' WHERE EXISTS (SELECT * FROM app.notice WHERE id = '1')"
      ),
    ],
    [
      "EXISTS (SELECT n.*) in a condition",
      plFn(
        "IF EXISTS (SELECT n.* FROM app.notice n) THEN RETURN 'x'; END IF; RETURN '';"
      ),
    ],
    [
      "a star over functions and relations that are judged on their own",
      `${sqlFn("SELECT id FROM app.plain", "SETOF text", DEFINER, "clean")} ${view("SELECT id FROM app.plain", "", "low")} ${sqlFn("SELECT x::text || to_jsonb(u.*)::text FROM (SELECT * FROM app.clean(), app.low, auth.users, jsonb_each('{}'::jsonb)) x, auth.users u")}`,
    ],
    [
      "a sequence and a relation named by a string",
      sqlFn("SELECT nextval('app.seq')::text || 'app.other'::regclass::text"),
    ],
  ])("lets through %s", (_name, sql) => {
    expect(judge(sql)).toEqual({ exposed: [], others: [] })
  })

  it("takes the dependency of the base where the text shows nothing", () => {
    const r = judge(view("SELECT id FROM app.notice"), {
      dependents: [
        {
          space: "relation",
          schema: "app",
          name: "v",
          table: "notice",
          column: "simetra_old_secret",
        },
      ],
    })
    expect(whats(r)).toEqual(["column"])
  })

  it("ties a dependency to the overload, or to every one when none matches", () => {
    const two = `CREATE FUNCTION app.f(x uuid) RETURNS text LANGUAGE sql ${DEFINER} AS $$ SELECT 'a' $$;
      CREATE FUNCTION app.f(x text) RETURNS text LANGUAGE sql ${DEFINER} AS $$ SELECT 'b' $$;`
    const on = (key: string) =>
      refused(
        judge(two, {
          dependents: [
            {
              space: "function",
              schema: "app",
              name: "f",
              key,
              table: "notice",
              column: "simetra_old_secret",
            },
          ],
        })
      ).sort()
    expect(on("app.f(text)")).toEqual(["app.f(text)"])
    expect(on("app.f(extensions.citext)")).toEqual([
      "app.f(text)",
      "app.f(uuid)",
    ])
  })

  it("reads a signature of the catalog as the key of its unit", () => {
    const sql = `CREATE FUNCTION app."F"(x varchar(10), y int[], z timestamptz, s app."State", n numeric(5, 2)) RETURNS text LANGUAGE sql ${DEFINER} AS $$ SELECT 'a' $$;`
    const r = readSqlUnits(
      [{ file: FILE, text: sql, schema: "app" }],
      parse,
      []
    )
    expect(
      catalogSignatureKey(
        'app."F"(character varying,integer[],timestamp with time zone,app."State",numeric)',
        parse
      )
    ).toBe(identityKey(r.units[0]!.identity))
  })

  it.each([
    ["app.f(uuid)", "app.f(text)"],
    ["app.f(text)", "app.f(uuid)"],
  ])("open %s does not open %s", (open, closed) => {
    const body = `RETURNS text LANGUAGE sql ${DEFINER} AS $$ SELECT to_jsonb(n)::text FROM app.notice n $$;`
    const r = judge(
      `CREATE FUNCTION app.f(x uuid) ${body} CREATE FUNCTION app.f(x text) ${body}`,
      { readers: ({ key }) => (key === open ? ["PUBLIC"] : []) }
    )
    expect([refused(r), r.others.map((o) => o.object)]).toEqual([
      [open],
      [closed],
    ])
  })

  it.each([
    ["an upper-case name", "SELECT N::text FROM APP.NOTICE N"],
    ["a name with escapes", 'SELECT n::text FROM app.U&"n\\006ftice" n'],
    [
      "another table in a comment",
      "SELECT n::text FROM app.notice n -- lines\n",
    ],
    ["a table without a schema", "SELECT id FROM notice"],
  ])("gives only the columns of the table for %s", (_name, body) => {
    const r = judge(sqlFn(body), {
      deferred: [
        ...DEFERRED,
        { schema: "app", table: "lines", columns: ["simetra_old_x"] },
      ],
    })
    expect(r.exposed[0]!.reached[0]!.tables).toEqual([
      { table: "app.notice", columns: 'id, "Title"' },
    ])
  })

  it("gives the columns of every table where the place names none", () => {
    const r = judge(plFn("EXECUTE 'SELECT 1' || ''; RETURN '';"))
    expect(r.exposed[0]!.reached[0]!.tables).toHaveLength(1)
  })

  it("asks nothing without deferred columns", () => {
    expect(
      judge(sqlFn("SELECT to_jsonb(n)::text FROM app.notice n"), {
        deferred: [],
        readers: () => {
          throw new Error("asked")
        },
      })
    ).toEqual({ exposed: [], others: [] })
  })
})

describe("deferredExposure: who reads with the rights of the owner", () => {
  const LEAK = "SELECT to_jsonb(n)::text FROM app.notice n"
  const INVOKER = "SET search_path = ''"
  const other = (r: ReturnType<typeof judge>) => r.others.map((o) => o.object)

  it.each([
    ["an invoker function", sqlFn(LEAK, "text", INVOKER), "app.f()"],
    [
      "a view of the caller",
      view(LEAK, " WITH (security_invoker = true)"),
      "app.v",
    ],
    [
      "a trigger function",
      "CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql " +
        DEFINER +
        " AS $$ BEGIN PERFORM to_jsonb(NEW); RETURN NEW; END $$; CREATE TRIGGER t AFTER INSERT ON app.notice FOR EACH ROW EXECUTE FUNCTION app.f();",
      "app.f()",
    ],
  ])("only names %s", (_name, sql, object) => {
    const r = judge(sql)
    expect(r.exposed).toEqual([])
    expect(other(r)).toEqual([object])
  })

  it("knows the row of a trigger by the table the trigger is on", () => {
    const on = (table: string) =>
      judge(
        `CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql ${DEFINER} AS $$ BEGIN PERFORM to_jsonb(NEW); RETURN NEW; END $$; CREATE TRIGGER t AFTER INSERT ON app.${table} FOR EACH ROW EXECUTE FUNCTION app.f();`
      ).others.flatMap((o) => o.places.map((x) => x.what))
    expect([on("notice"), on("plain")]).toEqual([["row"], []])
  })

  it("only names a function that no role outside the platform can call", () => {
    const r = judge(sqlFn(LEAK), { open: {} })
    expect([refused(r), other(r)]).toEqual([[], ["app.f()"]])
  })

  it("sees SECURITY DEFINER of a separate ALTER FUNCTION", () => {
    const r = judge(
      `${sqlFn(LEAK, "text", INVOKER)} ALTER FUNCTION app.f() SECURITY DEFINER;`
    )
    expect(refused(r)).toEqual(["app.f()"])
  })

  it("judges an aggregate by its own readers and its component", () => {
    const r = judge(
      `CREATE FUNCTION app.step(s text, x text) RETURNS text LANGUAGE sql ${DEFINER} AS $$ ${LEAK} $$;
       CREATE AGGREGATE app.agg(text) (SFUNC = app.step, STYPE = text);`,
      { open: { agg: ["guest"] } }
    )
    expect(r.exposed).toMatchObject([
      {
        object: "app.agg(text)",
        roles: ["guest"],
        reached: [{ path: ["app.agg(text)", "app.step(text,text)"] }],
      },
    ])
  })

  it.each([
    [
      "definer → invoker",
      `${sqlFn(LEAK, "text", INVOKER, "low")} ${sqlFn("SELECT app.low()")}`,
      ["app.f()", "app.low()"],
    ],
    [
      "materialized view → closed function",
      `${sqlFn(LEAK, "text", DEFINER, "low")} CREATE MATERIALIZED VIEW app.v AS SELECT app.low() AS x;`,
      ["app.v", "app.low()"],
    ],
    [
      "function → view → function",
      `${sqlFn(LEAK, "text", INVOKER, "low")} ${view("SELECT app.low() AS x", "", "mid")} ${sqlFn("SELECT x FROM app.mid")}`,
      ["app.f()", "app.mid", "app.low()"],
    ],
  ])("follows %s and names the path", (_name, sql, path) => {
    const r = judge(sql)
    expect(r.exposed.flatMap((e) => e.reached.map((x) => x.path))).toEqual([
      path,
    ])
    expect(r.others).toEqual([])
  })

  it("does not judge the bodies of the platform, and goes through them", () => {
    const alone = judge("", { platform: sqlFn(LEAK) })
    expect(alone).toEqual({ exposed: [], others: [] })
    const through = judge(
      `${sqlFn(LEAK, "text", INVOKER, "low")} ${sqlFn("SELECT app.core()")}`,
      { platform: sqlFn("SELECT app.low()", "text", INVOKER, "core") }
    )
    expect(through.exposed[0]!.reached[0]!.path).toEqual([
      "app.f()",
      "app.core()",
      "app.low()",
    ])
  })

  it("names every place of the file at once, the readers and the columns to paste", () => {
    const r = judge(
      `-- a comment
CREATE FUNCTION app.f() RETURNS text LANGUAGE plpgsql ${DEFINER} AS $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM app.notice;
  RETURN (SELECT simetra_old_secret FROM app.notice);
END $$;`,
      { open: { f: ["zeta", "alpha"] } }
    )
    expect(r.exposed).toEqual([
      {
        object: "app.f()",
        file: FILE,
        line: 2,
        roles: ["alpha", "zeta"],
        reached: [
          {
            object: "app.f()",
            path: ["app.f()"],
            places: [
              { file: FILE, line: 5, what: "row" },
              { file: FILE, line: 6, what: "column" },
            ],
            tables: [{ table: "app.notice", columns: 'id, "Title"' }],
          },
        ],
      },
    ])
  })
})
