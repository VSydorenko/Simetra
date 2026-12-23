import fc from "fast-check"
import type { Node } from "libpg-query"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import { dirname } from "node:path"
import { describe, expect, it } from "vitest"
import { quoteIdent } from "simetra/model"
import {
  compile,
  grantRoles,
  splitIdentity,
  type CompileResult,
} from "simetra/compiler"
import {
  STOCK_FILE,
  acceptDebt,
  customTable,
  document,
  metaFiles,
  project,
  salesDocument,
  withoutAccess,
  withoutMechanics,
  withoutTotals,
} from "./helpers"
import { identityKey } from "../sql/identity"
import { OBJTYPE_RULES } from "../sql/objtype"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { functionSignatureSql, generatedUnit, readSqlUnits } from "../sql/units"
import { budgetFor, propertyRun } from "../../../test/property-run"

const MISC = "sql/public/misc.sql"

/**
 * Компілює проєкт з одним спільним `.sql` (плюс додаткові файли). Предмет
 * тестів — класи й ідентичності одиниць, а не ратчет боргу, тож увесь борг
 * фікстури прийнято.
 */
async function compileSql(
  sql: string,
  extra: Record<string, unknown> = {}
): Promise<CompileResult> {
  const result = await compile(
    await acceptDebt(
      metaFiles({ "project.meta.json": project(), [MISC]: sql, ...extra })
    )
  )
  return result
}

function texts(nodes: readonly Node[] | undefined): string[] {
  return (nodes ?? []).map((n) => ("String" in n ? (n.String.sval ?? "") : ""))
}

async function identities(sql: string): Promise<string[]> {
  const result = await compileSql(sql)
  expect(result.diagnostics).toEqual([])
  return withoutMechanics(result.model!.sqlUnits).map((unit) => unit.identity)
}

describe("sql units", () => {
  // Класи одиниць закриті (`docs/architecture/application-sql.md`
  // «Хто судить і коли»). Кожна форма — окремий рядок і окремий файл-вхід, тож
  // відмову форми не маскує сусідня. `params` — що діагностика додає до імені
  // вузла (деталь, ознака).
  const CLOSED_FORMS: Array<{
    form: string
    sql: string
    statement: string
    params?: Record<string, string>
  }> = [
    {
      form: "CREATE RULE",
      sql: "CREATE RULE r AS ON INSERT TO public.t DO NOTHING;",
      statement: "RuleStmt",
    },
    {
      form: "GRANT role TO role",
      sql: "GRANT simetra_anon TO simetra_user;",
      statement: "GrantRoleStmt",
    },
    {
      form: "ALTER GROUP ADD USER",
      sql: "ALTER GROUP g ADD USER u;",
      statement: "AlterRoleStmt",
    },
    { form: "CREATE ROLE", sql: "CREATE ROLE r;", statement: "CreateRoleStmt" },
    {
      form: "ALTER ROLE",
      sql: "ALTER ROLE r SUPERUSER;",
      statement: "AlterRoleStmt",
    },
    {
      form: "CREATE OPERATOR",
      sql: "CREATE OPERATOR === (LEFTARG = int, RIGHTARG = int, FUNCTION = int4eq);",
      statement: "DefineStmt",
    },
    {
      form: "CREATE CAST",
      sql: "CREATE CAST (int AS text) WITH INOUT;",
      statement: "CreateCastStmt",
    },
    {
      form: "CREATE TYPE (enum)",
      sql: "CREATE TYPE e AS ENUM ('a');",
      statement: "CreateEnumStmt",
    },
    {
      form: "CREATE TYPE (composite)",
      sql: "CREATE TYPE c AS (a int);",
      statement: "CompositeTypeStmt",
    },
    {
      form: "CREATE CONVERSION",
      sql: "CREATE CONVERSION cv FOR 'UTF8' TO 'LATIN1' FROM utf8_to_iso8859_1;",
      statement: "CreateConversionStmt",
    },
    {
      form: "CREATE TRANSFORM",
      sql: "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION f(internal));",
      statement: "CreateTransformStmt",
    },
    {
      form: "CREATE LANGUAGE",
      sql: "CREATE LANGUAGE plx HANDLER public.h;",
      statement: "CreatePLangStmt",
    },
    {
      form: "CREATE EVENT TRIGGER",
      sql: "CREATE EVENT TRIGGER et ON ddl_command_start EXECUTE FUNCTION public.f();",
      statement: "CreateEventTrigStmt",
    },
    {
      form: "CREATE INDEX",
      sql: "CREATE INDEX i ON t (id);",
      statement: "IndexStmt",
    },
    {
      form: "CREATE TABLE",
      sql: "CREATE TABLE t (id uuid);",
      statement: "CreateStmt",
    },
    {
      form: "ALTER TABLE ADD COLUMN",
      sql: "ALTER TABLE public.t ADD COLUMN c int;",
      statement: "AlterTableStmt",
      params: { detail: "only REPLICA IDENTITY is allowed" },
    },
    {
      form: "ALTER TABLE ENABLE RLS",
      sql: "ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;",
      statement: "AlterTableStmt",
      params: { feature: "rowLevelSecurity" },
    },
    {
      form: "ALTER TABLE row rule next to another command",
      sql: "ALTER TABLE public.t ADD CONSTRAINT c CHECK (a > 0), ADD COLUMN d int;",
      statement: "AlterTableStmt",
      params: { detail: "only REPLICA IDENTITY is allowed" },
    },
    {
      form: "ALTER TABLE OWNER TO",
      sql: "ALTER TABLE public.t OWNER TO r;",
      statement: "AlterTableStmt",
      params: { detail: "only REPLICA IDENTITY is allowed" },
    },
    {
      form: "ALTER VIEW",
      sql: "ALTER VIEW public.v SET (security_invoker = false);",
      statement: "AlterTableStmt",
      params: { detail: "only REPLICA IDENTITY is allowed" },
    },
    {
      // Гард objtype: REPLICA IDENTITY лишається дозволеною лише для таблиці.
      form: "ALTER VIEW REPLICA IDENTITY",
      sql: "ALTER VIEW public.v REPLICA IDENTITY FULL;",
      statement: "AlterTableStmt",
      params: { detail: "only REPLICA IDENTITY is allowed" },
    },
    {
      form: "ALTER FUNCTION OWNER TO",
      sql: "ALTER FUNCTION public.f() OWNER TO r;",
      statement: "AlterOwnerStmt",
    },
    {
      form: "ALTER SEQUENCE other than OWNED BY",
      sql: "ALTER SEQUENCE public.s RESTART;",
      statement: "AlterSeqStmt",
      params: { detail: "only OWNED BY is allowed" },
    },
    {
      form: "REASSIGN OWNED",
      sql: "REASSIGN OWNED BY a TO b;",
      statement: "ReassignOwnedStmt",
    },
    { form: "DROP", sql: "DROP TABLE t;", statement: "DropStmt" },
    { form: "DO", sql: "DO $$ BEGIN NULL; END $$;", statement: "DoStmt" },
    {
      form: "INSERT",
      sql: "INSERT INTO t VALUES (gen_random_uuid());",
      statement: "InsertStmt",
    },
    { form: "UPDATE", sql: "UPDATE t SET a = 1;", statement: "UpdateStmt" },
    { form: "DELETE", sql: "DELETE FROM t;", statement: "DeleteStmt" },
    {
      form: "MERGE",
      sql: "MERGE INTO t USING (SELECT 1 AS x) s ON false WHEN NOT MATCHED THEN DO NOTHING;",
      statement: "MergeStmt",
    },
    { form: "COPY", sql: "COPY t FROM STDIN;", statement: "CopyStmt" },
    {
      form: "GRANT ALL ... IN SCHEMA",
      sql: "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO simetra_anon;",
      statement: "GrantStmt",
      params: { detail: "allInSchema" },
    },
    {
      form: "REVOKE ALL ... IN SCHEMA",
      sql: "REVOKE SELECT ON ALL TABLES IN SCHEMA public FROM simetra_anon;",
      statement: "GrantStmt",
      params: { detail: "allInSchema" },
    },
    {
      form: "CREATE PUBLICATION",
      sql: "CREATE PUBLICATION pub FOR TABLE t;",
      statement: "CreatePublicationStmt",
      params: { feature: "publication" },
    },
  ]

  it.each(CLOSED_FORMS)(
    "closed form $form is not allowed",
    async ({ sql, statement, params }) => {
      const result = await compileSql(sql)
      const refused = result.diagnostics.filter(
        (d) => d.code === "sql.statement-not-allowed"
      )
      expect(refused).toEqual([
        expect.objectContaining({
          params: expect.objectContaining({ statement, line: 1, ...params }),
        }),
      ])
    }
  )

  it("closed forms are refused statement by statement, in source order", async () => {
    const result = await compileSql(
      "CREATE TABLE t (id uuid);\nDROP TABLE t;\nINSERT INTO t VALUES (1);"
    )
    expect(result.ok).toBe(false)
    expect(
      result.diagnostics.map((d) => [
        d.code,
        d.params?.statement,
        d.params?.line,
      ])
    ).toEqual([
      ["sql.statement-not-allowed", "CreateStmt", 1],
      ["sql.statement-not-allowed", "DropStmt", 2],
      ["sql.statement-not-allowed", "InsertStmt", 3],
    ])
  })

  it("ENABLE RLS refusal names the feature without internal node names", async () => {
    const result = await compileSql(
      "ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;"
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        hint: expect.stringContaining("rowLevelSecurity"),
      }),
    ])
    expect(result.diagnostics[0]!.message).not.toContain("AT_")
    expect(result.diagnostics[0]!.message).not.toMatch(/got\s*$/)
  })

  it("CREATE PUBLICATION refusal points to ALTER PUBLICATION", async () => {
    const result = await compileSql("CREATE PUBLICATION pub FOR TABLE t;")
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        hint: expect.stringContaining("ALTER PUBLICATION"),
      }),
    ])
  })

  it("function identity includes argument types", async () => {
    const result = await compileSql(
      "CREATE FUNCTION public.f(a uuid, b text) RETURNS int LANGUAGE sql AS $$ select 1 $$;"
    )
    expect(result.diagnostics).toEqual([])
    const [unit] = withoutMechanics(result.model!.sqlUnits)
    expect(unit).toMatchObject({
      class: "function",
      identity: "function:public.f(uuid,text)",
      schema: "public",
      name: "f",
      file: MISC,
      module: "TestApp",
    })
    expect(unit!.sql).toBe(
      "CREATE FUNCTION public.f(a uuid, b text) RETURNS int LANGUAGE sql AS $$ select 1 $$"
    )
  })

  it("unqualified names take the schema of the folder; OUT parameters are not part of the identity", async () => {
    expect(
      await identities(
        "CREATE FUNCTION g(x int, OUT y text) LANGUAGE sql AS $$ select '' $$;\n" +
          "CREATE PROCEDURE p(a text[]) LANGUAGE sql AS $$ select 1 $$;"
      )
    ).toEqual(["function:public.g(int4)", "procedure:public.p(text[])"])
  })

  it("f(int) and f(int4) are one function", async () => {
    const result = await compileSql(
      "CREATE FUNCTION f(a int) RETURNS int LANGUAGE sql AS $$ select 1 $$;\n" +
        "CREATE FUNCTION f(b int4) RETURNS int LANGUAGE sql AS $$ select 2 $$;"
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({
          identity: "function:public.f(int4)",
          line: 2,
        }),
      }),
    ])
  })

  it("f(uuid) and f(pg_catalog.uuid) are one function", async () => {
    const result = await compileSql(
      "CREATE FUNCTION f(a uuid) RETURNS int LANGUAGE sql AS $$ select 1 $$;\n" +
        "CREATE FUNCTION f(a pg_catalog.uuid) RETURNS int LANGUAGE sql AS $$ select 2 $$;"
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({
          identity: "function:public.f(uuid)",
        }),
      }),
    ])
  })

  // Кожна пара — два написання одного типу `pg_proc`; третій стовпець —
  // канонічна форма в ідентичності.
  it.each([
    ["int4", "integer", "int4"],
    ["int", "pg_catalog.int4", "int4"],
    ["smallint", "int2", "int2"],
    ["bigint", "int8", "int8"],
    ["boolean", "bool", "bool"],
    ["real", "float4", "float4"],
    ["float(10)", "float4", "float4"],
    ["float", "float8", "float8"],
    ["double precision", "float8", "float8"],
    ["decimal", "numeric", '"numeric"'],
    ["dec", "numeric", '"numeric"'],
    ["timestamp with time zone", "timestamptz", "timestamptz"],
    ["timestamp without time zone", "pg_catalog.timestamp", '"timestamp"'],
    ["time with time zone", "timetz", "timetz"],
    ["time without time zone", "pg_catalog.time", '"time"'],
    ["character varying", "varchar", '"varchar"'],
    ["char varying", "pg_catalog.varchar", '"varchar"'],
    ["national character varying", "varchar", '"varchar"'],
    ["character", "bpchar", "bpchar"],
    ["char", "bpchar", "bpchar"],
    ["nchar", "bpchar", "bpchar"],
    ["bit varying", "varbit", "varbit"],
    ["bit", '"bit"', '"bit"'],
    ["json", '"json"', '"json"'],
    ["interval", '"interval"', '"interval"'],
    // Модифікатор типу не входить у тип функції.
    ["varchar(10)", "character varying", '"varchar"'],
    ["numeric(10,2)", "numeric", '"numeric"'],
    ["char(5)", "bpchar", "bpchar"],
    ["timestamp(3) with time zone", "timestamptz", "timestamptz"],
    ["time(2)", "time", '"time"'],
    ["bit(3)", '"bit"', '"bit"'],
    ["interval day to second", '"interval"', '"interval"'],
    // Масив — один тип незалежно від написання й кількості вимірів.
    ["int[]", "_int4", "int4[]"],
    ["integer[]", "int4[]", "int4[]"],
    ["integer array", "pg_catalog._int4", "int4[]"],
    ["int[][]", "int4[3]", "int4[]"],
    ["varchar(10)[]", "_varchar", '"varchar"[]'],
    ["_int4[]", "int[]", "int4[]"],
  ])("f(%s) and f(%s) are one function", async (first, second, canonical) => {
    const result = await compileSql(
      `CREATE FUNCTION f(a ${first}) RETURNS int LANGUAGE sql AS $$ select 1 $$;\n` +
        `CREATE FUNCTION f(a ${second}) RETURNS int LANGUAGE sql AS $$ select 2 $$;`
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({
          identity: `function:public.f(${canonical})`,
        }),
      }),
    ])
  })

  it("distinct types stay distinct: quoted char, user types and their schemas", async () => {
    expect(
      await identities(
        [
          'CREATE FUNCTION f(a "char") RETURNS int LANGUAGE sql AS $$ select 1 $$;',
          "CREATE FUNCTION f(a char) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
          "CREATE FUNCTION f(a item) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
          "CREATE FUNCTION f(a other.item) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
        ].join("\n")
      )
    ).toEqual([
      'function:public.f("char")',
      "function:public.f(bpchar)",
      "function:public.f(item)",
      "function:public.f(other.item)",
    ])
  })

  it("_x is an array only for catalog types; a user type named _x is a name", async () => {
    expect(
      await identities(
        [
          "CREATE FUNCTION f(a public._item) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
          "CREATE FUNCTION f(a public.item[]) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
          "CREATE FUNCTION f(a _item) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
        ].join("\n")
      )
    ).toEqual([
      "function:public.f(_item)",
      "function:public.f(public._item)",
      "function:public.f(public.item[])",
    ])
  })

  // Псевдотип — тип каталогу: грант без схеми й зі схемою `pg_catalog`
  // ключується тією самою сигнатурою, що й функція (Р-980-9).
  it("a pseudo-type of the catalog keys the grant like the function", async () => {
    expect(
      await identities(
        [
          "CREATE FUNCTION f(a anyelement) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
          "GRANT EXECUTE ON FUNCTION public.f(anyelement) TO simetra_anon;",
          "GRANT EXECUTE ON FUNCTION public.f(pg_catalog.anyelement) TO simetra_user;",
        ].join("\n")
      )
    ).toEqual([
      "function:public.f(anyelement)",
      "grant:grant:function:public.f(anyelement):simetra_anon:execute",
      "grant:grant:function:public.f(anyelement):simetra_user:execute",
    ])
  })

  it("%type argument keeps its column reference", async () => {
    expect(
      await identities(
        "CREATE FUNCTION f(a t.c%type) RETURNS int LANGUAGE sql AS $$ select 1 $$;"
      )
    ).toEqual(["function:public.f(t.c%type)"])
  })

  // Кожна частина імені в ідентичності — за
  // `quoteIdent`, тож пара, що відрізняється лише межею лапок, — дві одиниці
  // без `sql.unit-duplicate` і без `sql.namespace-conflict`.
  const FN = "RETURNS int LANGUAGE sql AS $$ select 1 $$;"
  const TRIGGER_FN =
    "CREATE FUNCTION public.h() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;"
  it.each([
    {
      form: "function name",
      sql: [
        `CREATE FUNCTION "a.b".c() ${FN}`,
        `CREATE FUNCTION a."b.c"() ${FN}`,
      ],
      expected: ['function:"a.b".c()', 'function:a."b.c"()'],
    },
    {
      // `f("a,b")` — один аргумент, а не два
      form: "function argument",
      sql: [
        `CREATE FUNCTION f(x "a,b") ${FN}`,
        `CREATE FUNCTION f(x a, y b) ${FN}`,
      ],
      expected: ['function:public.f("a,b")', "function:public.f(a,b)"],
    },
    {
      form: "function argument type",
      sql: [
        `CREATE FUNCTION f(x "a.b".c) ${FN}`,
        `CREATE FUNCTION f(x a."b.c") ${FN}`,
      ],
      expected: ['function:public.f("a.b".c)', 'function:public.f(a."b.c")'],
    },
    {
      form: "aggregate",
      sql: [
        'CREATE AGGREGATE "a.b".agg(int4) (SFUNC = int4pl, STYPE = int);',
        'CREATE AGGREGATE a."b.agg"(int4) (SFUNC = int4pl, STYPE = int);',
      ],
      expected: ['aggregate:"a.b".agg(int4)', 'aggregate:a."b.agg"(int4)'],
    },
    {
      form: "view",
      sql: [
        'CREATE VIEW "a.b".c AS SELECT 1;',
        'CREATE VIEW a."b.c" AS SELECT 1;',
      ],
      expected: ['view:"a.b".c', 'view:a."b.c"'],
    },
    {
      form: "trigger",
      sql: [
        TRIGGER_FN,
        'CREATE TRIGGER "t.x" AFTER INSERT ON public.a FOR EACH ROW EXECUTE FUNCTION public.h();',
        'CREATE TRIGGER x AFTER INSERT ON public."a.t" FOR EACH ROW EXECUTE FUNCTION public.h();',
      ],
      expected: [
        "function:public.h()",
        'trigger:public."a.t".x',
        'trigger:public.a."t.x"',
      ],
    },
    {
      form: "policy",
      sql: [
        'CREATE POLICY "p.x" ON storage.o FOR SELECT USING (true);',
        'CREATE POLICY x ON storage."o.p" FOR SELECT USING (true);',
      ],
      expected: ['policy:storage."o.p".x', 'policy:storage.o."p.x"'],
    },
    {
      form: "grant",
      sql: [
        'GRANT SELECT ON "a.b".c TO simetra_anon;',
        'GRANT SELECT ON a."b.c" TO simetra_anon;',
      ],
      expected: [
        'grant:grant:table:"a.b".c:simetra_anon:select',
        'grant:grant:table:a."b.c":simetra_anon:select',
      ],
    },
    {
      form: "comment",
      sql: [
        `COMMENT ON TABLE "a.b".c IS 'x';`,
        `COMMENT ON TABLE a."b.c" IS 'x';`,
      ],
      expected: ['comment:table:"a.b".c', 'comment:table:a."b.c"'],
    },
    {
      form: "default privileges",
      sql: [
        'ALTER DEFAULT PRIVILEGES FOR ROLE "r,s" IN SCHEMA "a,b" GRANT SELECT ON TABLES TO simetra_anon;',
        "ALTER DEFAULT PRIVILEGES FOR ROLE r, s IN SCHEMA a, b GRANT SELECT ON TABLES TO simetra_anon;",
      ],
      expected: [
        'defaultPrivileges:"r,s":"a,b":table:grant:simetra_anon:select',
        "defaultPrivileges:r,s:a,b:table:grant:simetra_anon:select",
      ],
    },
    {
      // Частини `%type` — теж за `quoteIdent`: `"T".c%type` ≠ `t.c%type`
      form: "%type of mixed case",
      sql: [
        `CREATE FUNCTION f(x "T".c%type) ${FN}`,
        `CREATE FUNCTION f(x t.c%type) ${FN}`,
      ],
      expected: [
        'function:public.f("T".c%type)',
        "function:public.f(t.c%type)",
      ],
    },
  ])(
    "$form: names that differ only by the quote boundary are two units",
    async ({ sql, expected }) => {
      expect(await identities(sql.join("\n"))).toEqual(expected)
    }
  )

  // Ключ функції — валідний підпис SQL: Postgres розбирає його назад як
  // `ObjectWithArgs` з тими самими частинами імені й типів, тож грант за
  // ключем цілить рівно в цю функцію.
  it(
    "a function key parses back to the same name and type parts",
    async () => {
      const parse = await loadSqlParser()
      const part = fc.oneof(
        fc.string({
          unit: fc.constantFrom(...'aZ_9$.,:"() %[]ї'),
          minLength: 1,
          maxLength: 8,
        }),
        fc.constantFrom(
          "int",
          "char",
          "numeric",
          "Time",
          "double",
          "setof",
          "array"
        )
      )
      // Тип з двох частин поза `pg_catalog`: однокомпонентне ім'я каталогу
      // `_x` канонізується в масив `x[]`, тож частини навмисно інші
      const type = fc
        .tuple(part, part)
        .filter(([schema]) => schema !== "pg_catalog")
      fc.assert(
        fc.property(
          part,
          part,
          fc.array(type, { maxLength: 3 }),
          (schema, name, types) => {
            const unit = generatedUnit(
              `CREATE FUNCTION ${quoteIdent(schema)}.${quoteIdent(name)}(${types.map(([s, t], i) => `a${i} ${quoteIdent(s)}.${quoteIdent(t)}`).join(", ")}) ${FN}`,
              "public",
              parse
            )
            for (const signature of [
              identityKey(unit.identity),
              functionSignatureSql(unit),
            ]) {
              const parsed = parse(
                `GRANT EXECUTE ON FUNCTION ${signature} TO simetra_anon;`
              )
              const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
              const target =
                stmt !== undefined && "GrantStmt" in stmt
                  ? stmt.GrantStmt.objects?.[0]
                  : undefined
              const fn =
                target !== undefined && "ObjectWithArgs" in target
                  ? target.ObjectWithArgs
                  : undefined
              expect({
                name: texts(fn?.objname),
                types: (fn?.objargs ?? []).map((a) =>
                  "TypeName" in a ? texts(a.TypeName.names) : []
                ),
              }).toEqual({ name: [schema, name], types })
            }
          }
        ),
        propertyRun("sql-units/function key", { seed: 1, runs: 300 })
      )
    },
    budgetFor(20_000, 300)
  )

  it("unqualified domain type takes the schema of the domain: f(item) and f(public.item) are one function", async () => {
    const result = await compileSql(
      [
        "CREATE DOMAIN item AS text;",
        "CREATE FUNCTION f(a item) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
        "CREATE FUNCTION f(a public.item) RETURNS int LANGUAGE sql AS $$ select 2 $$;",
      ].join("\n")
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({
          identity: "function:public.f(public.item)",
          line: 3,
        }),
      }),
    ])
  })

  it("unqualified type known in one schema takes that schema, not the file's", async () => {
    const result = await compileSql("", {
      "sql/a/f.sql":
        "CREATE FUNCTION f(a item) RETURNS int LANGUAGE sql AS $$ select 1 $$;\n" +
        "GRANT EXECUTE ON FUNCTION a.f(b.item) TO simetra_anon;",
      "sql/b/item.sql": "CREATE DOMAIN item AS text;",
    })
    expect(result.diagnostics).toEqual([])
    expect(
      withoutMechanics(result.model!.sqlUnits).map((u) => u.identity)
    ).toEqual(
      expect.arrayContaining([
        "function:a.f(b.item)",
        "grant:grant:function:a.f(b.item):simetra_anon:execute",
      ])
    )
  })

  it("unqualified type known in several schemas takes the schema of the unit", async () => {
    const result = await compileSql("", {
      "sql/a/f.sql":
        "CREATE DOMAIN item AS text;\n" +
        "CREATE FUNCTION f(a item) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
      "sql/b/item.sql": "CREATE DOMAIN item AS text;",
    })
    expect(result.diagnostics).toEqual([])
    expect(
      withoutMechanics(result.model!.sqlUnits).map((u) => u.identity)
    ).toContain("function:a.f(a.item)")
  })

  it("unqualified type unknown to the model stays as written", async () => {
    expect(
      await identities(
        "CREATE FUNCTION f(a citext, b vector) RETURNS int LANGUAGE sql AS $$ select 1 $$;"
      )
    ).toEqual(["function:public.f(citext,vector)"])
  })

  it("unqualified enum type of the model takes its schema", async () => {
    const result = await compileSql(
      "CREATE FUNCTION f(a mood) RETURNS int LANGUAGE sql AS $$ select 1 $$;\n" +
        "CREATE FUNCTION f(a x.mood) RETURNS int LANGUAGE sql AS $$ select 2 $$;",
      {
        "pg-enums/Mood/Mood.meta.json": {
          id: "00000000-0000-4000-8000-000000000077",
          kind: "PgEnum",
          name: "Mood",
          physicalName: "mood",
          schema: "x",
          values: ["happy"],
        },
      }
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({
          identity: "function:public.f(x.mood)",
        }),
      }),
    ])
  })

  it("built-in type targets are canonical like signature arguments", async () => {
    // Вбудований тип — завжди `pg_catalog`, тож `int`, `int4` і
    // `pg_catalog.int4` — одна ціль; файлова схема йому не належить.
    for (const sql of [
      "COMMENT ON TYPE int IS 'x';",
      "COMMENT ON TYPE int4 IS 'x';",
      "COMMENT ON TYPE pg_catalog.int4 IS 'x';",
    ]) {
      expect(await identities(sql), sql).toEqual(["comment:type:int4"])
    }
    expect(
      await identities("GRANT USAGE ON TYPE pg_catalog.int4 TO simetra_anon;")
    ).toEqual(["grant:grant:type:int4:simetra_anon:usage"])
  })

  it("user type targets follow the signature rule: model-known are qualified", async () => {
    expect(
      await identities(
        "CREATE DOMAIN d AS text;\n" +
          "COMMENT ON TYPE d IS 'x';\n" +
          "COMMENT ON DOMAIN other.d IS 'x';\n" +
          "COMMENT ON TYPE ext_t IS 'x';"
      )
    ).toEqual([
      "comment:domain:other.d",
      "comment:type:ext_t",
      "comment:type:public.d",
      "domain:public.d",
    ])
  })

  it("comment on a cast keeps the boundary between its two types and canonicalizes them", async () => {
    expect(
      await identities(
        "COMMENT ON CAST (a.b AS c) IS 'x';\n" +
          "COMMENT ON CAST (a AS b.c) IS 'x';\n" +
          "COMMENT ON CAST (int AS text) IS 'x';"
      )
    ).toEqual([
      "comment:cast:(a).(b.c)",
      "comment:cast:(a.b).(c)",
      "comment:cast:(int4).(text)",
    ])
  })

  it("comment on a domain constraint resolves the domain like a type target", async () => {
    // Домен в іншій схемі файлу — відомий моделі, тож береться його схема, а
    // не схема файлу з коментарем.
    const result = await compileSql("", {
      "sql/a/x.sql":
        "CREATE DOMAIN d AS text CONSTRAINT c CHECK (VALUE <> '');",
      "sql/b/y.sql": "COMMENT ON CONSTRAINT c ON DOMAIN d IS 'x';",
    })
    expect(result.diagnostics).toEqual([])
    expect(
      withoutMechanics(result.model!.sqlUnits).map((u) => u.identity)
    ).toContain("comment:domconstraint:a.d.c")
  })

  it("a table row type argument has one identity however it is written", async () => {
    const tables = {
      "custom-tables/Codes/Codes.meta.json": customTable("Codes"),
    }
    const fn = (arg: string) =>
      `CREATE FUNCTION f(r ${arg}) RETURNS int LANGUAGE sql AS $$ select 1 $$;`
    const result = await compileSql(
      `${fn("codes")}\n${fn("public.codes")}`,
      tables
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({
          identity: "function:public.f(public.codes)",
        }),
      }),
    ])
  })

  it("a same-named table in two schemas resolves to the schema of the unit", async () => {
    const result = await compileSql(
      "CREATE FUNCTION f(r codes) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
      {
        "custom-tables/Codes/Codes.meta.json": customTable("Codes"),
        "custom-tables/Other/Other.meta.json": customTable("Other", {
          physicalName: "codes",
          schema: "other",
        }),
      }
    )
    expect(result.diagnostics).toEqual([])
    expect(
      withoutMechanics(result.model!.sqlUnits).map((u) => u.identity)
    ).toEqual(["function:public.f(public.codes)"])
  })

  it("aggregate, function settings, grant and comment name a signature canonically", async () => {
    expect(
      await identities(
        [
          "CREATE AGGREGATE agg(integer) (SFUNC = int4pl, STYPE = int);",
          // `ALTER FUNCTION` судиться лише над функцією моделі.
          "CREATE FUNCTION f(integer, varchar(5)) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;",
          "ALTER FUNCTION public.f(integer, varchar(5)) SET search_path = '';",
          "GRANT EXECUTE ON FUNCTION public.f(int, character varying) TO simetra_anon;",
          "COMMENT ON FUNCTION f(pg_catalog.int4, pg_catalog.varchar) IS 'x';",
        ].join("\n")
      )
    ).toEqual([
      "aggregate:public.agg(int4)",
      'comment:function:public.f(int4,"varchar")',
      'function:public.f(int4,"varchar")',
      'functionSettings:public.f(int4,"varchar")',
      'grant:grant:function:public.f(int4,"varchar"):simetra_anon:execute',
    ])
  })

  it("trigger and policy identity include table", async () => {
    expect(
      await identities(
        // Тригер кличе функцію моделі: дозвільний перелік виразів інших не знає.
        "CREATE FUNCTION public.h() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;\n" +
          "CREATE TRIGGER trg_x AFTER INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION public.h();\n" +
          "CREATE POLICY p ON storage.objects FOR SELECT USING (true);"
      )
    ).toEqual([
      "function:public.h()",
      "policy:storage.objects.p",
      "trigger:public.orders.trg_x",
    ])
  })

  it("grants with different privileges are different units", async () => {
    expect(
      await identities(
        "GRANT SELECT ON public.t TO simetra_user;\n" +
          "GRANT INSERT ON public.t TO simetra_user;"
      )
    ).toEqual([
      "grant:grant:table:public.t:simetra_user:insert",
      "grant:grant:table:public.t:simetra_user:select",
    ])
  })

  // Опція гранту — частина атома привілею (`*`, як в `aclitem` Postgres):
  // грант, що відрізняється лише нею, — інша одиниця, так само відкликання
  // самої опції (#277)
  it("the grant option is part of each privilege atom", async () => {
    expect(
      await identities(
        [
          "GRANT SELECT ON public.t TO simetra_user;",
          "GRANT INSERT (a, b), SELECT ON public.t TO simetra_anon WITH GRANT OPTION;",
          "REVOKE SELECT ON public.t FROM simetra_anon;",
          "REVOKE GRANT OPTION FOR UPDATE ON public.t FROM simetra_anon;",
        ].join("\n")
      )
    ).toEqual([
      "grant:grant:table:public.t:simetra_anon:insert(a,b)*,select*",
      "grant:grant:table:public.t:simetra_user:select",
      "grant:revoke:table:public.t:simetra_anon:select",
      "grant:revoke:table:public.t:simetra_anon:update*",
    ])
  })

  // Ім'я ролі в ідентичності — за правилом `quoteIdent`: кома чи двокрапка
  // в імені не ділять ролі, а `grantRoles` повертає імена каталогу
  it("quotes role names in the grant identity", async () => {
    const [identity] = await identities(
      'GRANT SELECT ON public.t TO "a,b", "x:""y""", PUBLIC;'
    )
    expect(identity).toBe(
      'grant:grant:table:public.t:"a,b","x:""y""",public:select'
    )
    const roles = splitIdentity(identity!, ":")[4]!
    expect(grantRoles(roles)).toEqual(["a,b", 'x:"y"', "public"])
  })

  it("two ALTER PUBLICATION ADD TABLE for different tables are different units", async () => {
    expect(
      await identities(
        "ALTER PUBLICATION supabase_realtime ADD TABLE t1;\n" +
          "ALTER PUBLICATION supabase_realtime ADD TABLE t2;"
      )
    ).toEqual([
      "publication:supabase_realtime:add:public.t1",
      "publication:supabase_realtime:add:public.t2",
    ])
  })

  it("user function colliding with a movement wrapper gives one diagnostic", async () => {
    const result = await compileSql(
      "CREATE FUNCTION public.sale_stock_movements(p uuid) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
      salesDocument()
    )
    expect(result.ok).toBe(false)
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        file: MISC,
        params: expect.objectContaining({
          identity: "function:public.sale_stock_movements(uuid)",
          line: 1,
        }),
      }),
    ])
  })

  it("user function on pg_catalog.uuid collides with a movement wrapper", async () => {
    const result = await compileSql(
      "CREATE FUNCTION public.sale_stock_movements(p pg_catalog.uuid) RETURNS int LANGUAGE sql AS $$ select 1 $$;",
      salesDocument()
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({
          identity: "function:public.sale_stock_movements(uuid)",
        }),
      }),
    ])
  })

  it("accepted-schema dump compiles", async () => {
    const result = await compileSql(
      [
        "CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA extensions;",
        "CREATE SEQUENCE s;",
        "ALTER SEQUENCE s OWNED BY t.c;",
        "CREATE DOMAIN d AS text;",
        "ALTER PUBLICATION supabase_realtime ADD TABLE t;",
        "CREATE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
        'CREATE TRIGGER on_auth_user AFTER INSERT ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();',
        "CREATE POLICY p ON storage.objects FOR SELECT USING (bucket_id = 'avatars');",
      ].join("\n")
    )
    // Розширення в схемі провайдера, а тригер кличе функцію моделі: фікстура
    // проходить правила виразів і розширень
    // (`docs/architecture/application-sql.md` «Виклики функцій платформи»,
    // «Розширення»).
    expect(result.diagnostics).toEqual([])
    expect(
      withoutMechanics(result.model!.sqlUnits).map((u) => u.identity)
    ).toEqual([
      "domain:public.d",
      "extension:pgcrypto",
      "function:public.handle_new_user()",
      "policy:storage.objects.p",
      "publication:supabase_realtime:add:public.t",
      "sequence:public.s",
      "sequenceOwnedBy:public.s",
      'trigger:better_auth."user".on_auth_user',
    ])
  })

  it("same-named grants on domains in two schemas are two units", async () => {
    const sql = (schema: string) =>
      `CREATE DOMAIN d AS text;\nGRANT USAGE ON DOMAIN ${schema}.d TO simetra_anon;`
    const result = await compileSql("", {
      "sql/a/x.sql": sql("a"),
      "sql/b/x.sql": sql("b"),
    })
    expect(result.diagnostics).toEqual([])
    expect(
      withoutMechanics(result.model!.sqlUnits).map((u) => u.identity)
    ).toEqual(
      expect.arrayContaining([
        "grant:grant:domain:a.d:simetra_anon:usage",
        "grant:grant:domain:b.d:simetra_anon:usage",
      ])
    )
  })

  it("comments on same-named domain constraints in two schemas are two units", async () => {
    const sql =
      "CREATE DOMAIN d AS text CONSTRAINT c CHECK (VALUE <> '');\n" +
      "COMMENT ON CONSTRAINT c ON DOMAIN d IS 'x';"
    const result = await compileSql("", {
      "sql/a/x.sql": sql,
      "sql/b/x.sql": sql,
    })
    expect(result.diagnostics).toEqual([])
    expect(
      withoutMechanics(result.model!.sqlUnits).map((u) => u.identity)
    ).toEqual(
      expect.arrayContaining([
        "comment:domconstraint:a.d.c",
        "comment:domconstraint:b.d.c",
      ])
    )
  })

  it("duplicate unit", async () => {
    const result = await compileSql(
      "CREATE VIEW v AS SELECT 1;\n\n-- ще раз\nCREATE OR REPLACE VIEW public.v AS SELECT 2;"
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        file: MISC,
        params: expect.objectContaining({ identity: "view:public.v", line: 4 }),
      }),
    ])
  })

  it("parse error has line and column", async () => {
    // Перед помилкою на тому самому рядку — кирилиця (2 байти) і 😀 (4 байти,
    // 2 одиниці UTF-16, 1 кодова точка): `;` — 33-тя колонка в UTF-16, а не
    // 32 (кодові точки) і не 36 (байти).
    const result = await compileSql(
      "CREATE VIEW v AS SELECT 'ї';\n-- коментар 😀\nCREATE VIEW w AS SELECT 'ї😀' + ;"
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.parse",
        file: MISC,
        pointer: "",
        params: expect.objectContaining({ line: 3, column: 33 }),
      }),
    ])
  })

  it("statement start after multi-byte text keeps its text and line", async () => {
    // `stmt_location` — байти UTF-8: без перекладу в індекс UTF-16 текст і
    // рядок другого оператора зсунулися б.
    const text =
      "CREATE VIEW a AS SELECT 'ї😀';\n-- ї 😀\n/* 😀 */ CREATE VIEW b AS SELECT 'ї😀 ї';"
    const valid = await compileSql(text)
    expect(valid.diagnostics).toEqual([])
    expect(withoutMechanics(valid.model!.sqlUnits).map((u) => u.sql)).toEqual([
      "CREATE VIEW a AS SELECT 'ї😀'",
      "CREATE VIEW b AS SELECT 'ї😀 ї'",
    ])
    const duplicate = await compileSql(
      `${text}\n/* ї😀 */ CREATE OR REPLACE VIEW b AS SELECT 3;`
    )
    expect(duplicate.diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.unit-duplicate",
        params: expect.objectContaining({ identity: "view:public.b", line: 4 }),
      }),
    ])
  })

  it("tree has no locations", async () => {
    const result = await compileSql(
      "CREATE VIEW v AS SELECT a.x + 1 FROM public.t a WHERE a.y = 'z';"
    )
    const [unit] = withoutMechanics(result.model!.sqlUnits)
    const text = JSON.stringify(unit!.tree)
    expect(text).toContain("ViewStmt")
    expect(text).not.toContain('"location"')
    expect(text).not.toContain("stmt_location")
    expect(text).not.toContain("stmt_len")
  })

  it("formatting does not change the tree", async () => {
    const a = await compileSql("CREATE VIEW v AS SELECT 1;")
    const b = await compileSql("\n\n  create   view v as\n  select 1 ;")
    expect(withoutMechanics(a.model!.sqlUnits)[0]!.tree).toEqual(
      withoutMechanics(b.model!.sqlUnits)[0]!.tree
    )
  })

  it("object sql belongs to its object and leaves movement blocks out", async () => {
    const entries = salesDocument({}, { posting: undefined })
    const sale = entries["documents/Sale/Sale.meta.json"] as { id: string }
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        ...entries,
        "documents/Sale/Sale.sql":
          "CREATE FUNCTION sale_total(p uuid) RETURNS numeric LANGUAGE sql STABLE SET search_path = '' AS $$ select 0 $$;\n" +
          "-- @movements Stock\nSELECT now(), 'Expense', null::uuid, 1 ORDER BY 1\n-- @end\n",
      })
    )
    expect(result.diagnostics).toEqual([])
    // Гранти таблиць виду (генератор `access`) звіряє access-units.test.ts,
    // підсумки регістра (генератор `totals`) — totals-units.test.ts.
    const units = withoutTotals(
      withoutMechanics(withoutAccess(result.model!.sqlUnits))
    )
    expect(units.map((u) => [u.class, u.identity])).toEqual([
      ["movementQuery", "function:public.sale_stock_movements(uuid)"],
      ["function", "function:public.sale_total(uuid)"],
      // Функція модуля без декларації — `REVOKE` від `PUBLIC` і ролей API
      // (спека декларацій функцій §5.1).
      ...["public", "simetra_anon", "simetra_user"].map((role) => [
        "grant",
        `grant:revoke:function:public.sale_total(uuid):${role}:execute`,
      ]),
    ])
    expect(units[1]).toMatchObject({
      file: "documents/Sale/Sale.sql",
      ownerObjectId: sale.id,
    })
  })

  it("contract function colliding with a user function is physical.function-duplicate", async () => {
    const result = await compileSql(
      "CREATE FUNCTION public.sale_post(p uuid) RETURNS void LANGUAGE sql AS $$ select $$;",
      salesDocument()
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "physical.function-duplicate",
        file: "documents/Sale/Sale.meta.json",
        params: expect.objectContaining({ name: "sale_post" }),
      }),
    ])
  })

  it("movement query wrappers are units", async () => {
    const entries = salesDocument()
    const sale = entries["documents/Sale/Sale.meta.json"] as { id: string }
    const stock = entries[STOCK_FILE] as { id: string }
    const result = await compile(
      metaFiles({ "project.meta.json": project(), ...entries })
    )
    expect(result.diagnostics).toEqual([])
    const [unit] = withoutMechanics(result.model!.sqlUnits)
    expect(unit).toMatchObject({
      class: "movementQuery",
      identity: "function:public.sale_stock_movements(uuid)",
      schema: "public",
      name: "sale_stock_movements",
      ownerObjectId: sale.id,
      documentId: sale.id,
      registerId: stock.id,
      source: "constructor",
      module: "TestApp",
    })
    expect(unit!.file).toBeUndefined()
    expect(JSON.stringify(unit!.tree)).toContain("CreateFunctionStmt")
  })

  it("compile is async", () => {
    const pending = compile(
      metaFiles({
        "project.meta.json": project(),
        "documents/D/D.meta.json": document("D"),
      })
    )
    expect(pending).toBeInstanceOf(Promise)
    return pending
  })
})

// Ворота `objtype` (спека П2 §8.3): грант і коментар на об'єкт кластера —
// відмова, а не одиниця. Предмет — таблиця `objtype`, тому читаємо одиниці
// напряму (без решти стадій компілятора).
describe("objtype gate", () => {
  async function read(sql: string) {
    return readSqlUnits(
      [{ file: MISC, text: sql, schema: "public" }],
      await loadSqlParser(),
      []
    )
  }

  const CLUSTER_GRANTS = [
    "GRANT CONNECT ON DATABASE app_db TO app_writer;",
    "REVOKE CONNECT ON DATABASE app_db FROM app_writer;",
    "GRANT CREATE ON TABLESPACE ts TO app_writer;",
    "REVOKE CREATE ON TABLESPACE ts FROM app_writer;",
    "GRANT SET ON PARAMETER work_mem TO app_writer;",
    "REVOKE SET ON PARAMETER work_mem FROM app_writer;",
    "GRANT SELECT ON LARGE OBJECT 1234 TO app_writer;",
    "REVOKE SELECT ON LARGE OBJECT 1234 FROM app_writer;",
  ]

  // І-1
  it.each(CLUSTER_GRANTS)("cluster-level grant is refused: %s", async (sql) => {
    const { units, diagnostics } = await read(sql)
    expect(units).toEqual([])
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.statement-not-allowed",
        params: expect.objectContaining({
          statement: "GrantStmt",
          line: 1,
          detail: "clusterObject",
        }),
      }),
    ])
  })

  const CLUSTER_COMMENTS = [
    "COMMENT ON ROLE app_writer IS 'x';",
    "COMMENT ON DATABASE app_db IS 'x';",
    "COMMENT ON TABLESPACE ts IS 'x';",
    "COMMENT ON SUBSCRIPTION sub IS 'x';",
    "COMMENT ON LARGE OBJECT 1234 IS 'x';",
  ]

  // І-2
  it.each(CLUSTER_COMMENTS)(
    "cluster-level comment is refused: %s",
    async (sql) => {
      const { units, diagnostics } = await read(sql)
      expect(units).toEqual([])
      expect(diagnostics).toEqual([
        expect.objectContaining({
          code: "sql.statement-not-allowed",
          params: expect.objectContaining({
            statement: "CommentStmt",
            line: 1,
            detail: "clusterObject",
          }),
        }),
      ])
    }
  )

  // Порада про `CONNECT` і логіни — лише для бази; решта об'єктів кластера
  // просто поза бажаним станом бази застосунку.
  it.each([
    ["GRANT CONNECT ON DATABASE app_db TO app_writer;", true],
    ["COMMENT ON DATABASE app_db IS 'x';", true],
    ["GRANT CREATE ON TABLESPACE ts TO app_writer;", false],
    ["GRANT SET ON PARAMETER work_mem TO app_writer;", false],
    ["GRANT SELECT ON LARGE OBJECT 1234 TO app_writer;", false],
    ["COMMENT ON ROLE app_writer IS 'x';", false],
    ["COMMENT ON SUBSCRIPTION sub IS 'x';", false],
  ])(
    "cluster-object hint for %s names the operator document: %s",
    async (sql, database) => {
      const { diagnostics } = await read(sql)
      const hint = String(diagnostics[0]?.hint)
      expect(hint.includes("docs/external-writer.md")).toBe(database)
      expect(hint.includes("outside the desired state")).toBe(!database)
    }
  )

  const DATABASE_GRANTS = [
    "GRANT SELECT ON TABLE public.t TO app_writer;",
    "GRANT SELECT ON public.v TO app_writer;",
    "GRANT USAGE ON SEQUENCE public.s TO app_writer;",
    "GRANT EXECUTE ON FUNCTION public.f() TO app_writer;",
    "GRANT EXECUTE ON PROCEDURE public.p() TO app_writer;",
    "GRANT EXECUTE ON ROUTINE public.f() TO app_writer;",
    "GRANT USAGE ON SCHEMA public TO app_writer;",
    "GRANT USAGE ON TYPE public.ty TO app_writer;",
    "GRANT USAGE ON DOMAIN public.d TO app_writer;",
    "GRANT USAGE ON LANGUAGE plpgsql TO app_writer;",
    "GRANT USAGE ON FOREIGN DATA WRAPPER w TO app_writer;",
    "GRANT USAGE ON FOREIGN SERVER srv TO app_writer;",
  ]

  it.each(DATABASE_GRANTS)(
    "database-level grant stays a unit: %s",
    async (sql) => {
      const { units, diagnostics } = await read(sql)
      expect(diagnostics).toEqual([])
      expect(units.map((u) => u.class)).toEqual(["grant"])
    }
  )

  it("database-level comments stay units; the identity is unchanged", async () => {
    const { units, diagnostics } = await read(
      "COMMENT ON TABLE public.t IS 'x';\n" +
        "COMMENT ON COLUMN public.t.c IS 'x';\n" +
        "COMMENT ON SCHEMA public IS 'x';\n" +
        "COMMENT ON EXTENSION e IS 'x';\n" +
        "COMMENT ON SERVER srv IS 'x';"
    )
    expect(diagnostics).toEqual([])
    expect(units.map((u) => u.identity)).toEqual([
      "comment:table:public.t",
      "comment:column:public.t.c",
      "comment:schema:public",
      "comment:extension:e",
      "comment:foreign_server:srv",
    ])
  })

  // І-3. Справжній розбирач завжди заповнює `objtype`, тож fail-closed
  // перевіряємо підставним розбирачем.
  function stub(stmt: unknown, text: string): SqlParser {
    return () => ({
      ok: true,
      statements: [{ stmt: stmt as never, start: 0, end: text.length }],
    })
  }

  it.each([
    [
      "GrantStmt",
      { GrantStmt: { is_grant: true, objtype: "OBJECT_FUTURE_KIND" } },
    ],
    ["GrantStmt", { GrantStmt: { is_grant: true } }],
    [
      "CommentStmt",
      { CommentStmt: { objtype: "OBJECT_FUTURE_KIND", comment: "x" } },
    ],
    ["CommentStmt", { CommentStmt: { comment: "x" } }],
  ])("%s with an unknown or missing objtype is refused", (name, stmt) => {
    const text = "GRANT x;"
    const { units, diagnostics } = readSqlUnits(
      [{ file: MISC, text, schema: "public" }],
      stub(stmt, text),
      []
    )
    expect(units).toEqual([])
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "sql.statement-not-allowed",
        params: expect.objectContaining({
          statement: name,
          detail: "unknownObjectType",
        }),
      }),
    ])
  })

  // І-4. Перелік читаємо з опублікованих оголошень розбирача: `@pgsql/types`
  // не пряма залежність, тож шукаємо його від каталогу `libpg-query`.
  it("the table covers exactly the parser's ObjectType values", () => {
    const parserRequire = createRequire(import.meta.url)
    const libpgDir = dirname(parserRequire.resolve("libpg-query/package.json"))
    const enums = createRequire(`${libpgDir}/package.json`).resolve(
      "@pgsql/types/enums.d.ts"
    )
    const source = readFileSync(enums, "utf8")
    const declaration = /export type ObjectType =([^;]*);/.exec(source)
    expect(declaration).not.toBeNull()
    const published = [...declaration![1]!.matchAll(/"(OBJECT_\w+)"/g)].map(
      (m) => m[1]!
    )
    expect(published.length).toBeGreaterThan(40)
    expect(Object.keys(OBJTYPE_RULES).sort()).toEqual([...published].sort())
  })
})
