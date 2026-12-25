import pg from "pg"
import { describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
} from "simetra/model"
import {
  foreignExecute,
  foreignExecuteDiagnostic,
  type ApplyTransaction,
  type ForeignExecuteRow,
  type ForeignFunctionRow,
} from "simetra/schema"
import {
  asSessionLogin,
  rollbackDatabase,
  runTag,
  testDatabaseName,
  testRoleName,
  testSuperuserUrl,
  withRollback,
} from "./connection"

/**
 * Перепис `EXECUTE` (спека `2026-12-25-sql-origin-design.md` §5.1). DB-рівень:
 * дієве право, членства й функції, які Postgres кличе без звірки, бачить лише
 * сервер. Об'єкти створює суперкористувач стеку (ролі, члени розширень,
 * функції `internal`) у відкатній транзакції, а перепис читає роль без
 * `SUPERUSER`: інакше кожна функція мала б рядок суперкористувача.
 */

const OWNER = PROVIDER_OWNER_ROLES
/** Літерал, а не `SUBJECT_ROLES` коду: перелік суб'єктів і є предмет тесту. */
const CLUSTER_SUBJECTS = [
  "simetra_anon",
  "simetra_auth",
  "simetra_command",
  "simetra_files",
  "simetra_signal_consumer",
  "simetra_user",
]

const SETUP = `
  CREATE SCHEMA fx_app;
  CREATE SCHEMA fx_ops;
  GRANT USAGE ON SCHEMA fx_app, fx_ops TO PUBLIC;
`
/** Функція поза текою, закрита для всіх, крім власника. */
const closed = (name: string, owner: string, extra = ""): string => `
  CREATE FUNCTION fx_ops.${name}() RETURNS integer LANGUAGE sql ${extra} AS 'SELECT 1';
  REVOKE EXECUTE ON FUNCTION fx_ops.${name}() FROM PUBLIC;
  ALTER FUNCTION fx_ops.${name}() OWNER TO ${owner};`

const txOf = (client: pg.Client): Promise<ApplyTransaction> =>
  rollbackDatabase(client).transaction({ url: "" }, "rollback", (tx) =>
    Promise.resolve(tx)
  )

/** Увесь перепис від ролі `applier`: база стеку своїх функцій поза текою не має. */
const census = (
  client: pg.Client,
  applier: string = OWNER
): Promise<ForeignExecuteRow[]> =>
  asSessionLogin(client, applier, async () =>
    foreignExecute(await txOf(client), ["fx_app"])
  )

const facts = (rows: readonly ForeignExecuteRow[]) =>
  rows
    .filter((r): r is ForeignFunctionRow => r.kind === "function")
    .map((r) => [r.function, r.subject, r.source, r.via])

/** Виконує `fn` суперкористувачем з ролями `labels`; роль без прав і членств. */
const scenario = (
  labels: readonly string[],
  fn: (client: pg.Client, roles: string[]) => Promise<void>
): Promise<void> =>
  withRollback(async (client) => {
    const roles = labels.map((l) => testRoleName(l))
    for (const role of roles) await client.query(`CREATE ROLE ${role} NOLOGIN`)
    await client.query(SETUP)
    await fn(client, roles)
  }, testSuperuserUrl())

describe("subjects of the census", () => {
  it("counts the platform, request and provider login roles, the owners and the role that applies", () =>
    scenario(
      [
        ...["t", "part", "fdw", "mat", "v", "f", "agg", "platform", "applier"],
        ...["stranger", "ext"],
      ],
      async (client, roles) => {
        const [t, part, fdw, mat, v, f, agg, platform, applier, stranger, ext] =
          roles
        expect(
          [
            ...Object.values(PLATFORM_ROLES),
            ...Object.values(PROVIDER_API_ROLES),
            ...PROVIDER_LOGIN_ROLES,
          ].sort()
        ).toEqual(CLUSTER_SUBJECTS)
        await client.query(`
          ${closed("probe", stranger!)}
          GRANT EXECUTE ON FUNCTION fx_ops.probe() TO PUBLIC;
          -- Схему платформи перепис додає сам: виклик її не називає
          CREATE SCHEMA simetra;
          CREATE FUNCTION simetra.f() RETURNS integer LANGUAGE sql AS 'SELECT 1';
          ALTER FUNCTION simetra.f() OWNER TO ${platform};
          CREATE TABLE fx_app.t (id integer);
          CREATE TABLE fx_app.part (id integer) PARTITION BY RANGE (id);
          CREATE FOREIGN DATA WRAPPER ${fdw};
          CREATE SERVER ${fdw} FOREIGN DATA WRAPPER ${fdw};
          CREATE FOREIGN TABLE fx_app.fdw (id integer) SERVER ${fdw};
          CREATE MATERIALIZED VIEW fx_app.mat AS SELECT 1 AS x;
          CREATE VIEW fx_app.v AS SELECT 1 AS x;
          CREATE FUNCTION fx_app.f() RETURNS integer LANGUAGE sql AS 'SELECT 1';
          CREATE AGGREGATE fx_app.agg(integer) (SFUNC = int4pl, STYPE = integer);
          CREATE TABLE fx_app.ext_t (id integer);
          CREATE FUNCTION fx_app.ext_f() RETURNS integer LANGUAGE sql AS 'SELECT 1';
          ALTER TABLE fx_app.t OWNER TO ${t};
          ALTER TABLE fx_app.part OWNER TO ${part};
          GRANT USAGE ON FOREIGN SERVER ${fdw} TO ${fdw};
          ALTER FOREIGN TABLE fx_app.fdw OWNER TO ${fdw};
          ALTER MATERIALIZED VIEW fx_app.mat OWNER TO ${mat};
          ALTER VIEW fx_app.v OWNER TO ${v};
          ALTER FUNCTION fx_app.f() OWNER TO ${f};
          ALTER AGGREGATE fx_app.agg(integer) OWNER TO ${agg};
          ALTER TABLE fx_app.ext_t OWNER TO ${ext};
          ALTER FUNCTION fx_app.ext_f() OWNER TO ${ext};
          ALTER EXTENSION plpgsql ADD TABLE fx_app.ext_t;
          ALTER EXTENSION plpgsql ADD FUNCTION fx_app.ext_f();`)
        const rows = facts(await census(client, applier))
        expect(rows.map(([, subject]) => subject).sort()).toEqual(
          [
            ...CLUSTER_SUBJECTS,
            ...[t, part, fdw, mat, v, f, agg, platform, applier],
          ].sort()
        )
        expect(new Set(rows.map(([, , source]) => source))).toEqual(
          new Set(["public"])
        )
      }
    ))
})

describe("sources of the right", () => {
  it("names each source, and a membership without INHERIT gives none", () =>
    scenario(
      ["stranger", "applier", "group", "middle", "switched"],
      async (client, [stranger, applier, group, middle, switched]) => {
        await client.query(`
          GRANT ${group} TO ${middle} WITH INHERIT TRUE;
          GRANT ${middle} TO ${applier} WITH INHERIT TRUE;
          GRANT ${switched} TO ${applier} WITH INHERIT FALSE, SET TRUE;
          ${["grant", "member", "switched", "own", "none"].map((n) => closed(`by_${n}`, n === "own" ? applier! : stranger!, n === "own" ? "SECURITY DEFINER" : "")).join("")}
          GRANT EXECUTE ON FUNCTION fx_ops.by_grant() TO ${applier};
          GRANT EXECUTE ON FUNCTION fx_ops.by_member() TO ${group};
          GRANT EXECUTE ON FUNCTION fx_ops.by_switched() TO ${switched};`)
        const rows = await census(client, applier)
        expect(facts(rows)).toEqual([
          ["fx_ops.by_grant()", applier, "grant", null],
          ["fx_ops.by_member()", applier, "membership", middle],
          ["fx_ops.by_own()", applier, "owner", null],
        ])
        expect(rows.map((r) => r.kind === "function" && r.definer)).toEqual([
          false,
          false,
          true,
        ])
      }
    ))

  it("reports every source of one subject", () =>
    scenario(["stranger", "applier"], async (client, [stranger, applier]) => {
      await client.query(`
        ${closed("both", stranger!)}
        GRANT EXECUTE ON FUNCTION fx_ops.both() TO PUBLIC, ${applier};`)
      const rows = facts(await census(client, applier))
      expect(
        rows.filter(([, subject]) => subject === applier).map((r) => r[2])
      ).toEqual(["grant", "public"])
    }))

  it("follows the implicit membership of the database owner, also through a role", () =>
    scenario(["stranger", "applier"], async (client, [stranger, applier]) => {
      const { rows: db } = await client.query<{ owner: string }>(
        `SELECT o.rolname AS owner FROM pg_catalog.pg_database d
         JOIN pg_catalog.pg_roles o ON o.oid = d.datdba
         WHERE d.datname = pg_catalog.current_database()`
      )
      expect(db[0]!.owner).toBe(OWNER)
      await client.query(`
        GRANT ${OWNER} TO ${applier} WITH INHERIT TRUE;
        ${closed("by_dbo", stranger!)}
        GRANT EXECUTE ON FUNCTION fx_ops.by_dbo() TO pg_database_owner;`)
      for (const role of [OWNER, applier!])
        expect(facts(await census(client, role))).toEqual([
          ["fx_ops.by_dbo()", role, "pg_database_owner", null],
        ])
    }))

  it("counts a superuser without a grant", () =>
    scenario(["stranger", "su"], async (client, [stranger, su]) => {
      await client.query(`
        ALTER ROLE ${su} SUPERUSER;
        CREATE TABLE fx_app.t (id integer);
        ALTER TABLE fx_app.t OWNER TO ${su};
        ${closed("shut", stranger!)}`)
      expect(facts(await census(client))).toEqual([
        ["fx_ops.shut()", su, "superuser", null],
      ])
    }))

  // Виведення читає знімок, а `has_function_privilege` — свіжий каталог, тож
  // стару мить тримає `REPEATABLE READ`: так розходяться обидва боки звірки
  it.each([
    ["only the server sees the right", "GRANT"],
    ["only the derivation sees the right", "REVOKE"],
  ])("refuses a disagreement: %s", async (name, change) => {
    const database = testDatabaseName("census")
    const applier = testRoleName("applier")
    const admin = new pg.Client({ connectionString: testSuperuserUrl() })
    await admin.connect()
    const url = new URL(testSuperuserUrl())
    url.pathname = `/${database}`
    const other = new pg.Client({ connectionString: url.toString() })
    const reader = new pg.Client({ connectionString: url.toString() })
    try {
      await admin.query(
        `CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0`
      )
      await admin.query(`CREATE ROLE ${applier} NOLOGIN`)
      await other.connect()
      await reader.connect()
      const grant = `GRANT EXECUTE ON FUNCTION fx_ops.probe() TO ${applier}`
      await other.query(`${SETUP} ${closed("probe", "CURRENT_USER")}
        ${change === "GRANT" ? "" : grant}`)
      await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
      await reader.query("SELECT FROM pg_catalog.pg_proc LIMIT 1")
      await other.query(
        change === "GRANT"
          ? grant
          : `REVOKE EXECUTE ON FUNCTION fx_ops.probe() FROM ${applier}`
      )
      expect(facts(await census(reader, applier))).toEqual([
        ["fx_ops.probe()", applier, "underived", null],
      ])
    } finally {
      await reader.end()
      await other.end()
      await admin.query(
        `DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`
      )
      await admin.query(`DROP ROLE IF EXISTS ${applier}`)
      await admin.end()
    }
  })
})

describe("functions outside the folder", () => {
  it("counts every kind of function; a member of an extension and the inside of a range are not outside", () =>
    scenario(["stranger", "applier"], async (client, [stranger, applier]) => {
      await client.query(`
        CREATE FUNCTION fx_ops.plain(p numeric) RETURNS integer LANGUAGE sql AS 'SELECT 1';
        CREATE PROCEDURE fx_ops."Proc"(p integer) LANGUAGE sql AS 'SELECT 1';
        CREATE AGGREGATE fx_ops.agg(integer) (SFUNC = int4pl, STYPE = integer);
        CREATE FUNCTION fx_ops.win() RETURNS bigint LANGUAGE internal WINDOW AS 'window_row_number';
        CREATE FUNCTION fx_ops.ext() RETURNS integer LANGUAGE sql AS 'SELECT 1';
        ALTER EXTENSION plpgsql ADD FUNCTION fx_ops.ext();
        CREATE TYPE fx_ops.rng AS RANGE (SUBTYPE = integer);
        CREATE FUNCTION fx_app.inside() RETURNS integer LANGUAGE sql AS 'SELECT 1';
        ALTER FUNCTION fx_app.inside() OWNER TO ${stranger};
        ALTER ROUTINE fx_ops.plain(numeric) OWNER TO ${stranger};
        ALTER ROUTINE fx_ops."Proc"(integer) OWNER TO ${stranger};
        ALTER ROUTINE fx_ops.agg(integer) OWNER TO ${stranger};
        ALTER ROUTINE fx_ops.win() OWNER TO ${stranger};`)
      const rows = await census(client, applier)
      expect([...new Set(facts(rows).map((r) => r[0]))]).toEqual([
        'fx_ops."Proc"(integer)',
        "fx_ops.agg(integer)",
        "fx_ops.plain(numeric)",
        "fx_ops.win()",
      ])
      expect(rows.filter((r) => r.kind !== "function")).toEqual([])
    }))
})

describe("functions of a temporary schema", () => {
  // Функція належить іншій сесії, доки та жива; тут вистачає власної
  it("are counted", () =>
    scenario(["stranger", "applier"], async (client, [stranger, applier]) => {
      await client.query(`
        CREATE FUNCTION pg_temp.probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';
        REVOKE EXECUTE ON FUNCTION pg_temp.probe() FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION pg_temp.probe() TO ${applier};
        ALTER FUNCTION pg_temp.probe() OWNER TO ${stranger};`)
      const { rows } = await client.query<{ schema: string }>(
        "SELECT pg_my_temp_schema()::regnamespace::text AS schema"
      )
      expect(rows[0]!.schema).toMatch(/^pg_temp_\d+$/)
      expect(facts(await census(client, applier))).toEqual([
        [`${rows[0]!.schema}.probe()`, applier, "grant", null],
      ])
    }))
})

/** Функція, що лишає слід, який відкат не стирає, — `NOTICE`. */
const loud = (name: string, args: string, returns: string, body: string) => `
  CREATE FUNCTION fx_ops.${name}(${args}) RETURNS ${returns} LANGUAGE plpgsql IMMUTABLE
    AS $f$ BEGIN RAISE NOTICE 'hit:${name}'; RETURN ${body}; END $f$;
  REVOKE EXECUTE ON FUNCTION fx_ops.${name}(${args}) FROM PUBLIC;`

/** Імена функцій, що виконались під час `sql` від ролі `role`. */
async function hits(client: pg.Client, role: string, sql: string) {
  const seen = new Set<string>()
  const listen = (m: { message?: string }) => {
    if (m.message?.startsWith("hit:")) seen.add(m.message.slice(4))
  }
  client.on("notice", listen)
  // Планувальник кличе функцію до звірки права, тож далі запит може впасти
  await asSessionLogin(client, role, () => client.query(sql)).catch(() => {})
  client.off("notice", listen)
  return [...seen]
}

const cannotExecute = async (client: pg.Client, role: string, fn: string) =>
  expect(
    (
      await client.query(
        "SELECT pg_catalog.has_function_privilege($1, $2, 'EXECUTE') AS can",
        [role, fn]
      )
    ).rows
  ).toEqual([{ can: false }])

const calls = (rows: readonly ForeignExecuteRow[]) =>
  rows.flatMap((r) => (r.kind === "function" ? [] : [[r.object, r.function]]))

describe("functions Postgres calls without a check of EXECUTE", () => {
  it("refuses a range by subtype_diff and by canonical; subtype_diff runs without EXECUTE", () =>
    scenario(["applier"], async (client, [applier]) => {
      await client.query(`
        ${loud("diff", "a integer, b integer", "double precision", "a - b")}
        CREATE TYPE fx_ops.rng AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = fx_ops.diff);
        CREATE TYPE fx_ops.fine AS RANGE (SUBTYPE = integer, SUBTYPE_DIFF = pg_catalog.int4range_subdiff);
        CREATE TYPE fx_ops.canon;
        CREATE FUNCTION fx_ops.canonical(fx_ops.canon) RETURNS fx_ops.canon
          LANGUAGE internal IMMUTABLE STRICT AS 'int4range_canonical';
        REVOKE EXECUTE ON FUNCTION fx_ops.canonical(fx_ops.canon) FROM PUBLIC;
        CREATE TYPE fx_ops.canon AS RANGE (SUBTYPE = integer, CANONICAL = fx_ops.canonical);
        CREATE TABLE fx_app.item (r fx_ops.rng);
        INSERT INTO fx_app.item SELECT fx_ops.rng(g, g + 2) FROM generate_series(1, 500) g;
        ALTER TABLE fx_app.item OWNER TO ${applier};`)
      await cannotExecute(client, applier!, "fx_ops.diff(integer,integer)")
      expect(await hits(client, applier!, "ANALYZE fx_app.item")).toEqual([
        "diff",
      ])
      const rows = await census(client, applier)
      expect(calls(rows)).toEqual([
        ["fx_ops.canon", "fx_ops.canonical(fx_ops.canon)"],
        ["fx_ops.rng", "fx_ops.diff(integer,integer)"],
      ])
      expect(facts(rows)).toEqual([])
    }))

  it.each([
    ["its function", "FUNCTION = fx_ops.f, RESTRICT = eqsel", "f"],
    [
      "its function with JOIN only",
      "FUNCTION = fx_ops.f, JOIN = eqjoinsel",
      "",
    ],
    [
      "the function of its commutator",
      "FUNCTION = pg_catalog.int4gt, RESTRICT = scalargtsel, COMMUTATOR = OPERATOR(fx_ops.<<<)",
      "f",
    ],
    [
      "the function of its negator",
      "FUNCTION = pg_catalog.int4ne, RESTRICT = neqsel, NEGATOR = OPERATOR(fx_ops.<<<)",
      "f",
    ],
  ])("refuses an operator with an estimator by %s", (name, form, ran) =>
    scenario(["applier"], async (client, [applier]) => {
      await client.query(`
        ${loud("f", "a integer, b integer", "boolean", "a = b")}
        CREATE OPERATOR fx_ops.<<< (LEFTARG = integer, RIGHTARG = integer, FUNCTION = fx_ops.f);
        CREATE OPERATOR fx_ops.=== (LEFTARG = integer, RIGHTARG = integer, ${form});
        CREATE TABLE fx_app.item AS SELECT 1 AS x FROM generate_series(1, 500);
        ANALYZE fx_app.item;
        ALTER TABLE fx_app.item OWNER TO ${applier};`)
      await cannotExecute(client, applier!, "fx_ops.f(integer,integer)")
      expect(
        await hits(
          client,
          applier!,
          `SELECT count(*) FROM fx_app.item WHERE ${name.includes("commutator") ? "1 OPERATOR(fx_ops.===) x" : "x OPERATOR(fx_ops.===) 1"}`
        )
      ).toEqual(ran === "" ? [] : [ran])
      const rows = await census(client, applier)
      // Оператор без функції оцінки судить рядок «функція»
      expect(calls(rows)).toEqual([
        ["fx_ops.===(integer,integer)", "fx_ops.f(integer,integer)"],
      ])
      const hint = foreignExecuteDiagnostic(rows, "error")!.params!.operators
      await client.query(String(hint))
      expect(calls(await census(client, applier))).toEqual([])
    })
  )

  it.each([
    ["RESTRICT", "eqsel", "internal, oid, internal, integer"],
    ["JOIN", "eqjoinsel", "internal, oid, internal, smallint, internal"],
  ])("refuses an operator by its %s estimator", (slot, builtin, args) =>
    scenario(["applier"], async (client, [applier]) => {
      await client.query(`
        CREATE FUNCTION fx_ops.est(${args}) RETURNS double precision
          LANGUAGE internal STABLE STRICT AS '${builtin}';
        REVOKE EXECUTE ON FUNCTION fx_ops.est(${args}) FROM PUBLIC;
        CREATE OPERATOR fx_ops.=== (LEFTARG = integer, RIGHTARG = integer,
          FUNCTION = pg_catalog.int4eq, ${slot} = fx_ops.est);`)
      const rows = calls(await census(client, applier))
      expect(rows.map(([object]) => object)).toEqual([
        "fx_ops.===(integer,integer)",
      ])
    })
  )

  /** Тип поза текою, що належить `owner`, і функція його приведення до числа. */
  const level = (owner: string) => `
    CREATE TYPE fx_ops.lvl AS ENUM ('a');
    ${loud("lvl_int", "l fx_ops.lvl", "integer", "1")}
    CREATE CAST (fx_ops.lvl AS integer) WITH FUNCTION fx_ops.lvl_int(fx_ops.lvl) AS IMPLICIT;
    ALTER TYPE fx_ops.lvl OWNER TO ${owner};`

  it("refuses a cast by its function, with EXECUTE closed to every role", () =>
    scenario(["stranger", "applier"], async (client, [stranger, applier]) => {
      await client.query(`
        ${level(stranger!)}
        ${loud("int_lvl", "i integer", "fx_ops.lvl", "'a'::fx_ops.lvl")}
        CREATE CAST (integer AS fx_ops.lvl) WITH FUNCTION fx_ops.int_lvl(integer);
        -- Без функції, з функцією теки й розширення рядка немає
        CREATE CAST (fx_ops.lvl AS varchar) WITH INOUT;
        CREATE FUNCTION fx_app.lvl_big(fx_ops.lvl) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
        ALTER FUNCTION fx_app.lvl_big(fx_ops.lvl) OWNER TO ${applier};
        CREATE CAST (fx_ops.lvl AS bigint) WITH FUNCTION fx_app.lvl_big(fx_ops.lvl);
        CREATE FUNCTION fx_ops.ext(fx_ops.lvl) RETURNS smallint LANGUAGE sql AS 'SELECT 1::smallint';
        ALTER EXTENSION plpgsql ADD FUNCTION fx_ops.ext(fx_ops.lvl);
        CREATE CAST (fx_ops.lvl AS smallint) WITH FUNCTION fx_ops.ext(fx_ops.lvl);`)
      // Власник — того з типів, що не вбудований: він приведення й видаляє
      expect(await census(client, applier)).toEqual([
        {
          kind: "cast",
          object: "(fx_ops.lvl AS integer)",
          owner: stranger,
          function: "fx_ops.lvl_int(fx_ops.lvl)",
        },
        {
          kind: "cast",
          object: "(integer AS fx_ops.lvl)",
          owner: stranger,
          function: "fx_ops.int_lvl(integer)",
        },
      ])
    }))

  it("refuses the cast of a foreign key whose parent is outside and not owned by a subject", () =>
    scenario(["stranger", "applier"], async (client, [stranger, applier]) => {
      await client.query(`
        ${level(stranger!)}
        CREATE TABLE fx_ops.parent (id integer PRIMARY KEY);
        CREATE TABLE fx_app.child (l fx_ops.lvl REFERENCES fx_ops.parent (id));
        ALTER TABLE fx_ops.parent OWNER TO ${stranger};
        ALTER TABLE fx_app.child OWNER TO ${applier};`)
      const rows = await census(client, applier)
      expect(facts(rows)).toEqual([])
      expect(calls(rows)).toEqual([
        ["(fx_ops.lvl AS integer)", "fx_ops.lvl_int(fx_ops.lvl)"],
      ])
      expect(foreignExecuteDiagnostic(rows, "error")!.params!.casts).toBe(
        "DROP CAST (fx_ops.lvl AS integer);"
      )
    }))
})

type Verdict =
  | "row of the census"
  | "held by EXECUTE"
  | "only a superuser creates it"
  | "outside the boundary (a reaction)"

/** Колонка каталогу з функцією → вердикт; причини — спека §5.1, та сама таблиця. */
const VERDICTS: Record<string, Verdict> = {
  "pg_cast.castfunc": "row of the census",
  "pg_range.rngcanonical": "row of the census",
  "pg_range.rngsubdiff": "row of the census",
  "pg_operator.oprcode": "row of the census",
  "pg_operator.oprrest": "row of the census",
  "pg_operator.oprjoin": "row of the census",
  "pg_aggregate.aggfnoid": "held by EXECUTE",
  "pg_aggregate.aggtransfn": "held by EXECUTE",
  "pg_aggregate.aggfinalfn": "held by EXECUTE",
  "pg_aggregate.aggcombinefn": "held by EXECUTE",
  "pg_aggregate.aggserialfn": "held by EXECUTE",
  "pg_aggregate.aggdeserialfn": "held by EXECUTE",
  "pg_aggregate.aggmtransfn": "held by EXECUTE",
  "pg_aggregate.aggminvtransfn": "held by EXECUTE",
  "pg_aggregate.aggmfinalfn": "held by EXECUTE",
  "pg_am.amhandler": "only a superuser creates it",
  "pg_amproc.amproc": "only a superuser creates it",
  "pg_type.typinput": "only a superuser creates it",
  "pg_type.typoutput": "only a superuser creates it",
  "pg_type.typreceive": "only a superuser creates it",
  "pg_type.typsend": "only a superuser creates it",
  "pg_type.typmodin": "only a superuser creates it",
  "pg_type.typmodout": "only a superuser creates it",
  "pg_type.typanalyze": "only a superuser creates it",
  "pg_type.typsubscript": "only a superuser creates it",
  "pg_proc.prosupport": "only a superuser creates it",
  "pg_language.lanplcallfoid": "only a superuser creates it",
  "pg_language.laninline": "only a superuser creates it",
  "pg_language.lanvalidator": "only a superuser creates it",
  "pg_foreign_data_wrapper.fdwhandler": "only a superuser creates it",
  "pg_foreign_data_wrapper.fdwvalidator": "only a superuser creates it",
  "pg_ts_parser.prsstart": "only a superuser creates it",
  "pg_ts_parser.prstoken": "only a superuser creates it",
  "pg_ts_parser.prsend": "only a superuser creates it",
  "pg_ts_parser.prsheadline": "only a superuser creates it",
  "pg_ts_parser.prslextype": "only a superuser creates it",
  "pg_ts_template.tmplinit": "only a superuser creates it",
  "pg_ts_template.tmpllexize": "only a superuser creates it",
  "pg_conversion.conproc": "only a superuser creates it",
  "pg_transform.trffromsql": "only a superuser creates it",
  "pg_transform.trftosql": "only a superuser creates it",
  "pg_event_trigger.evtfoid": "outside the boundary (a reaction)",
  "pg_trigger.tgfoid": "outside the boundary (a reaction)",
}

describe("columns of the catalog that name a function", () => {
  // Нова колонка — новий спосіб дійти до функції: спершу вердикт у спеці
  it("each has a verdict, and no verdict is left without a column", () =>
    scenario([], async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT k.fktable::text || '.' || c.name AS name
         FROM pg_catalog.pg_get_catalog_foreign_keys() k, unnest(k.fkcols) c(name)
         WHERE k.pktable = 'pg_catalog.pg_proc'::regclass`
      )
      expect(rows.map((r) => r.name).sort()).toEqual(
        Object.keys(VERDICTS).sort()
      )
    }))
})

describe("the commands of the refusal", () => {
  it("empty the census when they are run", () =>
    scenario(
      ["stranger", "applier", "group", "grantor", "fresh"],
      async (client, [stranger, applier, group, grantor, fresh]) => {
        await client.query(`
          GRANT ${group}, ${OWNER} TO ${applier} WITH INHERIT TRUE;
          ${["grant", "member", "own", "dbo", "dbo_own"].map((n) => closed(`by_${n}`, n === "own" ? applier! : n === "dbo_own" ? "pg_database_owner" : stranger!)).join("")}
          CREATE PROCEDURE fx_ops.proc() LANGUAGE sql AS 'SELECT 1';
          CREATE AGGREGATE fx_ops.agg(integer) (SFUNC = int4pl, STYPE = integer);
          ALTER ROUTINE fx_ops.proc() OWNER TO ${stranger};
          ALTER ROUTINE fx_ops.agg(integer) OWNER TO ${applier};
          GRANT EXECUTE ON FUNCTION fx_ops.by_member() TO ${group};
          GRANT EXECUTE ON FUNCTION fx_ops.by_dbo() TO pg_database_owner;
          GRANT EXECUTE ON FUNCTION fx_ops.by_grant() TO ${grantor} WITH GRANT OPTION;`)
        await asSessionLogin(client, grantor!, () =>
          client.query(
            `GRANT EXECUTE ON FUNCTION fx_ops.by_grant() TO ${applier}`
          )
        )
        const { params } = foreignExecuteDiagnostic(
          await census(client, applier),
          "error"
        )!
        // Обидва виходи власника бази справді серед команд, які йдуть нижче
        expect(params!.grants).toContain(
          "ON ROUTINE fx_ops.by_dbo() FROM pg_database_owner;"
        )
        expect(params!.owners).toContain("ROUTINE fx_ops.by_dbo_own() ")
        for (const key of ["public", "grants", "memberships", "owners"]) {
          expect(params![key], key).not.toBe("")
          await client.query(
            String(params![key])
              .replaceAll("<role of that program>", stranger!)
              .replaceAll("<new owner>", fresh!)
          )
        }
        expect(await census(client, applier)).toEqual([])
      }
    ))

  // Роль із такою назвою не можна зафіксувати на стеку: прибиральник не впізнав
  // би її як свою. Тож тут судить сам перепис, а не `plan`, який відкрив би
  // іншу сесію; `plan` після виходів — `foreign-execute-exits.db.test.ts`
  it("hit the named objects when every name needs quotes and the path leads to namesakes", () =>
    scenario([], async (client) => {
      const role = (label: string) => `${label}.${runTag()} "Q's"`
      const names = ["Applier", "Owner", "Group", "Grantor", "Heir"].map(role)
      const applier = names[0]!
      const [app, owner, group, grantor, heir] = names.map(quoteIdent)
      const fn = (schema: string, name: string) =>
        `${quoteIdent(schema)}.${quoteIdent(`${name}.it's "now"`)}`
      const functions = ["Open", "Grant", "Member", "Own"]
      for (const name of names)
        await client.query(`CREATE ROLE ${quoteIdent(name)} NOLOGIN`)
      for (const schema of ['Ops."x"', "namesakes"]) {
        await client.query(`
          CREATE SCHEMA ${quoteIdent(schema)};
          GRANT USAGE ON SCHEMA ${quoteIdent(schema)} TO PUBLIC;`)
        for (const name of functions)
          await client.query(`
            CREATE FUNCTION ${fn(schema, name)}() RETURNS integer LANGUAGE sql AS 'SELECT 1';
            REVOKE EXECUTE ON FUNCTION ${fn(schema, name)}() FROM PUBLIC;
            ALTER FUNCTION ${fn(schema, name)}() OWNER TO ${owner};`)
      }
      const target = (name: string) => fn('Ops."x"', name)
      await client.query(`
        GRANT EXECUTE ON FUNCTION ${target("Open")}() TO PUBLIC;
        GRANT EXECUTE ON FUNCTION ${target("Grant")}() TO ${grantor} WITH GRANT OPTION;
        GRANT EXECUTE ON FUNCTION ${target("Member")}() TO ${group};
        GRANT ${group} TO ${grantor} WITH ADMIN TRUE;
        GRANT ${group} TO ${app} WITH INHERIT TRUE GRANTED BY ${grantor};
        ALTER FUNCTION ${target("Own")}() OWNER TO ${app};`)
      await asSessionLogin(client, names[3]!, () =>
        client.query(`GRANT EXECUTE ON FUNCTION ${target("Grant")}() TO ${app}`)
      )
      const rows = await census(client, applier)
      expect(
        facts(rows)
          .filter(([, subject]) => subject === app)
          .map(([, , source]) => source)
          .sort()
      ).toEqual(["grant", "membership", "owner", "public"])
      const { params } = foreignExecuteDiagnostic(rows, "error")!
      await client.query("SET LOCAL search_path = namesakes")
      for (const key of ["public", "grants", "memberships", "owners"])
        await client.query(
          String(params![key])
            .replaceAll("<role of that program>", heir!)
            .replaceAll("<new owner>", heir!)
        )
      expect(await census(client, applier)).toEqual([])
    }))
})
