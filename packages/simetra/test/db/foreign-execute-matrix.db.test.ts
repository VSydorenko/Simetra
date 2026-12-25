import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
} from "simetra/model"
import { foreignExecute } from "simetra/schema"
import {
  rollbackDatabase,
  superuserClient,
  testDatabaseName,
  testRoleName,
  testSuperuserUrl,
  withSessionOptions,
} from "./connection"

/**
 * Матриця рядка «функція» перепису `EXECUTE` (спека
 * `2026-12-25-sql-origin-design.md` §5.1): місце × спосіб × суб'єкт. Доводить
 * інваріант «без рядка „функція“ функція поза текою не виконується» і контроль
 * до нього: з правом суб'єкта вона виконується в кожній клітинці. Самі рядки
 * перепису, діапазон, приведення й оператор з функцією оцінки —
 * `foreign-execute.db.test.ts`.
 *
 * DB-рівень: де Postgres звіряє `EXECUTE`, знає лише сервер. База одна на
 * файл, і стани різняться тільки грантом. Кожен виклик — нова сесія: інакше
 * відповідав би кеш планів. Ознака — `NOTICE`: відкат її не стирає.
 */

const APPLIER = PROVIDER_OWNER_ROLES
/** Власник об'єктів теки: окремий від ролі, що застосовує, бо той обходить RLS. */
const FOLDER = testRoleName("matrix_folder")
/** Власник функцій поза текою; суб'єктом не є. */
const STRANGER = testRoleName("matrix_stranger")
const CALLERS = [
  ...Object.values(PLATFORM_ROLES),
  ...Object.values(PROVIDER_API_ROLES),
  ...PROVIDER_LOGIN_ROLES,
]
const SUBJECTS = [...CALLERS, FOLDER, APPLIER]

const loud = (name: string, args: string, returns: string, body: string) => `
  CREATE FUNCTION ops.${name}(${args}) RETURNS ${returns} LANGUAGE plpgsql IMMUTABLE
    AS $f$ BEGIN RAISE NOTICE 'hit:${name}'; RETURN ${body}; END $f$;`

const OUTSIDE = `
  ${loud("hit", "p integer", "boolean", "true")}
  ${loud("eq", "a integer, b integer", "boolean", "a = b")}
  CREATE OPERATOR ops.=== (LEFTARG = integer, RIGHTARG = integer, FUNCTION = ops.eq);
  CREATE DOMAIN ops.dom AS integer CHECK (ops.hit(VALUE));
  CREATE TABLE ops.t (x integer);
  INSERT INTO ops.t VALUES (1);
  CREATE VIEW ops.v AS SELECT x FROM ops.t WHERE ops.hit(x);
  ${loud("step", "s integer, v integer", "integer", "s")}
  ${loud("fin", "s integer", "integer", "s")}
  CREATE TYPE ops.lvl AS ENUM ('a', 'b');
  ${loud("lvl_int", "l ops.lvl", "integer", "1")}
  ${loud("lvl_json", "l ops.lvl", "json", "'1'::json")}
  CREATE CAST (ops.lvl AS integer) WITH FUNCTION ops.lvl_int(ops.lvl) AS IMPLICIT;
  CREATE CAST (ops.lvl AS json) WITH FUNCTION ops.lvl_json(ops.lvl);`

const INSIDE = `
  CREATE DOMAIN app.dom AS integer CHECK (ops.hit(VALUE));
  CREATE TABLE app.log (r boolean);`

/** Спосіб дістатися функції: вираз `boolean` над цілим `e` і функція, що має піти. */
const WAYS: Record<string, { sql: (e: string) => string; runs: string }> = {
  "direct call": { sql: (e) => `ops.hit(${e})`, runs: "hit" },
  "operator without an estimator": {
    sql: (e) => `(${e} OPERATOR(ops.===) ${e})`,
    runs: "eq",
  },
  "cast to a domain outside": {
    sql: (e) => `((${e})::ops.dom IS NOT NULL)`,
    runs: "hit",
  },
  "cast to a domain of the folder": {
    sql: (e) => `((${e})::app.dom IS NOT NULL)`,
    runs: "hit",
  },
  "view outside": {
    sql: () => "(EXISTS (SELECT 1 FROM ops.v))",
    runs: "hit",
  },
}

interface Place {
  /** Чиє право діє: того, хто виконує запит, чи власника об'єкта теки. */
  right: "caller" | "owner"
  build: (name: string, way: (e: string) => string) => string
  run: (name: string) => string
  /** Postgres не приймає тут підзапиту, а без нього подання не назвати. */
  noSubquery?: true
}

const insert = (t: string) => `INSERT INTO app.${t} (id) VALUES (2)`
const body = (language: "sql" | "plpgsql", security: string) => ({
  build: (f: string, way: (e: string) => string) =>
    `CREATE FUNCTION app.${f}(p integer) RETURNS boolean LANGUAGE ${language} STABLE SECURITY ${security}
       SET search_path = '' AS $b$ ${
         language === "sql"
           ? `SELECT ${way("p")}`
           : `BEGIN RETURN ${way("p")}; END`
       } $b$`,
  run: (f: string) => `SELECT app.${f}(1)`,
})

const PLACES: Record<string, Place> = {
  "sql body": { right: "caller", ...body("sql", "INVOKER") },
  "plpgsql body": { right: "caller", ...body("plpgsql", "INVOKER") },
  "sql body, definer": { right: "owner", ...body("sql", "DEFINER") },
  "plpgsql body, definer": { right: "owner", ...body("plpgsql", "DEFINER") },
  policy: {
    right: "caller",
    // `FORCE`: без нього власник таблиці політики не обчислює
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer); INSERT INTO app.${t} VALUES (1);
       ALTER TABLE app.${t} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
       CREATE POLICY p ON app.${t} USING (${way("id")})`,
    run: (t) => `SELECT * FROM app.${t}`,
  },
  CHECK: {
    right: "caller",
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer, CHECK (${way("id")}))`,
    run: insert,
    noSubquery: true,
  },
  DEFAULT: {
    right: "caller",
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer, r boolean DEFAULT ${way("1")})`,
    run: insert,
    noSubquery: true,
  },
  "generated column": {
    right: "caller",
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer, r boolean GENERATED ALWAYS AS (${way("id")}) STORED)`,
    run: insert,
    noSubquery: true,
  },
  index: {
    right: "caller",
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer); CREATE INDEX ON app.${t} ((${way("id")}))`,
    run: insert,
    noSubquery: true,
  },
  partition: {
    right: "caller",
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer) PARTITION BY LIST ((${way("id")}));
       CREATE TABLE app.${t}_rest PARTITION OF app.${t} DEFAULT`,
    run: insert,
    noSubquery: true,
  },
  rule: {
    right: "caller",
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer);
       CREATE RULE r AS ON INSERT TO app.${t} DO ALSO INSERT INTO app.log VALUES (${way("NEW.id")})`,
    run: insert,
  },
  view: {
    right: "caller",
    build: (t, way) =>
      `CREATE VIEW app.${t} AS SELECT ${way("x")} AS r FROM (VALUES (1)) s (x)`,
    run: (t) => `SELECT * FROM app.${t}`,
  },
  statistics: {
    right: "owner",
    build: (t, way) =>
      `CREATE TABLE app.${t} (id integer); INSERT INTO app.${t} SELECT generate_series(1, 10);
       CREATE STATISTICS app.${t}_s ON (${way("id")}), id FROM app.${t}`,
    run: (t) => `ANALYZE app.${t}`,
    noSubquery: true,
  },
}

interface Cell {
  right: Place["right"]
  build: string
  run: string
  runs: string
}

const isImpossible = (place: string, way: string) =>
  PLACES[place]!.noSubquery === true && way === "view outside"

const GRID = Object.entries(PLACES).flatMap(([place, p], i) =>
  Object.entries(WAYS).map(([way, w], j) => ({
    place,
    way,
    cell: {
      right: p.right,
      build: p.build(`c${i}_${j}`, w.sql),
      run: p.run(`c${i}_${j}`),
      runs: w.runs,
    } satisfies Cell,
  }))
)

/** Клітинки, де функцію кличе не вираз теки, а сам Postgres за об'єктом. */
const SINGLE: Record<string, Cell> = {
  "step of an aggregate": {
    right: "owner",
    build:
      "CREATE AGGREGATE app.by_step(integer) (SFUNC = ops.step, STYPE = integer, INITCOND = 0)",
    run: "SELECT app.by_step(1)",
    runs: "step",
  },
  "final function of an aggregate": {
    right: "owner",
    build:
      "CREATE AGGREGATE app.by_fin(integer) (SFUNC = int4pl, STYPE = integer, INITCOND = 0, FINALFUNC = ops.fin)",
    run: "SELECT app.by_fin(1)",
    runs: "fin",
  },
  // Клітинки з приведенням тримає ще й рядок `cast`, незалежно від сервера: він
  // суб'єктів не має, тож у переписі стоїть і тоді, коли `EXECUTE` закрито
  "cast in a foreign key, insert": {
    right: "owner",
    build: `CREATE TABLE app.parent (id integer PRIMARY KEY); INSERT INTO app.parent VALUES (1);
       CREATE TABLE app.child (l ops.lvl REFERENCES app.parent (id))`,
    run: "INSERT INTO app.child VALUES ('a')",
    runs: "lvl_int",
  },
  // Старе й нове значення порівнює сам тригер ключа, ще від того, хто пише
  "cast in a foreign key, update": {
    right: "caller",
    build: `CREATE TABLE app.moved (l ops.lvl REFERENCES app.parent (id)); INSERT INTO app.moved VALUES ('a')`,
    run: "UPDATE app.moved SET l = 'b'",
    runs: "lvl_int",
  },
  "cast to json of a column": {
    right: "caller",
    build: `CREATE TABLE app.levels (l ops.lvl); INSERT INTO app.levels VALUES ('a')`,
    run: "SELECT to_jsonb(i) FROM app.levels i",
    runs: "lvl_json",
  },
}

const CELLS: Record<string, Cell> = {
  ...Object.fromEntries(
    GRID.filter((g) => !isImpossible(g.place, g.way)).map((g) => [
      `${g.place}: ${g.way}`,
      g.cell,
    ])
  ),
  ...SINGLE,
}

/** Рядки приведень `OUTSIDE`: від `EXECUTE` вони не залежать. */
const CASTS = [
  ["cast", "(ops.lvl AS integer)", "ops.lvl_int(ops.lvl)"],
  ["cast", "(ops.lvl AS json)", "ops.lvl_json(ops.lvl)"],
]

const database = testDatabaseName("matrix")

/** Виконує `sql` у новій сесії ролі `role`: функції, що пішли, і код помилки. */
async function call(role: string, sql: string) {
  const url = new URL(testSuperuserUrl())
  url.pathname = `/${database}`
  const client = new pg.Client({
    connectionString: withSessionOptions(url.toString(), `-c role=${role}`),
  })
  const hits = new Set<string>()
  client.on("notice", (m) => {
    if (m.message?.startsWith("hit:") === true) hits.add(m.message.slice(4))
  })
  await client.connect()
  try {
    const code = await client.query(sql).then(
      () => "ok",
      (e: { code?: string }) => String(e.code)
    )
    return { hits: [...hits], code }
  } finally {
    await client.end()
  }
}

/** Виконує клітинки, право в яких діє для `subject`; кілька сесій водночас. */
async function runCells(subject: string) {
  const queue = Object.entries(CELLS).filter(
    ([, cell]) => cell.right === "caller" || subject === FOLDER
  )
  const seen: Record<string, { hits: string[]; code: string }> = {}
  const worker = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const [name, cell] = next
      // Клітинку з правом власника виконує чужа роль: своє право їй не поможе;
      // `ANALYZE` чужої таблиці вона не має
      const role =
        cell.right === "owner" && !cell.run.startsWith("ANALYZE")
          ? PLATFORM_ROLES.command
          : subject
      seen[name] = await call(role, cell.run)
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker))
  return seen
}

describe("the census against the calls Postgres makes", () => {
  let admin: pg.Client
  beforeAll(async () => {
    const stack = await superuserClient()
    try {
      await stack.query(
        `CREATE ROLE ${FOLDER} NOLOGIN; CREATE ROLE ${STRANGER} NOLOGIN`
      )
      await stack.query(
        `CREATE DATABASE ${quoteIdent(database)} OWNER ${APPLIER} TEMPLATE template0`
      )
    } finally {
      await stack.end()
    }
    admin = await superuserClient(database)
    const everyone = SUBJECTS.join(", ")
    await admin.query(`
      CREATE SCHEMA app AUTHORIZATION ${FOLDER};
      CREATE SCHEMA ops AUTHORIZATION ${STRANGER};
      GRANT USAGE ON SCHEMA app, ops TO ${everyone};
      ${OUTSIDE}`)
    await admin.query(`GRANT SELECT ON ops.v TO ${everyone}`)
    for (const build of [
      INSIDE,
      ...Object.values(CELLS).map((cell) => cell.build),
      `GRANT ALL ON ALL TABLES IN SCHEMA app TO ${everyone}`,
    ])
      expect({ build, ...(await call(FOLDER, build)) }).toMatchObject({
        code: "ok",
      })
    const { rows } = await admin.query<{ f: string }>(
      "SELECT oid::regprocedure::text AS f FROM pg_proc WHERE pronamespace = 'ops'::regnamespace"
    )
    expect(rows).toHaveLength(6)
    for (const { f } of rows)
      await admin.query(
        `REVOKE EXECUTE ON ROUTINE ${f} FROM PUBLIC; ALTER ROUTINE ${f} OWNER TO ${STRANGER}`
      )
  }, 120_000)

  afterAll(async () => {
    await admin?.end()
    const stack = await superuserClient()
    try {
      await stack.query(
        `DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`
      )
      await stack.query(`DROP ROLE IF EXISTS ${FOLDER}, ${STRANGER}`)
    } finally {
      await stack.end()
    }
  })

  /** Суб'єкти перепису, який читає роль, що застосовує. */
  const census = async (): Promise<unknown[]> => {
    const url = new URL(testSuperuserUrl())
    url.pathname = `/${database}`
    const client = new pg.Client({
      connectionString: withSessionOptions(
        url.toString(),
        `-c role=${APPLIER}`
      ),
    })
    await client.connect()
    try {
      await client.query("BEGIN READ ONLY")
      const rows = await rollbackDatabase(client).transaction(
        { url: "" },
        "rollback",
        (tx) => foreignExecute(tx, ["app"])
      )
      return rows.map((r) =>
        r.kind === "function"
          ? [r.function, r.subject, r.source]
          : [r.kind, r.object, r.function]
      )
    } finally {
      await client.end()
    }
  }

  it.each(SUBJECTS)(
    "%s: a function runs in every cell with the right and in none without a function row",
    async (subject) => {
      await admin.query(
        `GRANT EXECUTE ON ALL ROUTINES IN SCHEMA ops TO ${subject}`
      )
      expect(await census()).toEqual([
        ...CASTS,
        ...[
          "ops.eq(integer,integer)",
          "ops.fin(integer)",
          "ops.hit(integer)",
          "ops.lvl_int(ops.lvl)",
          "ops.lvl_json(ops.lvl)",
          "ops.step(integer,integer)",
        ].map((f) => [f, subject, "grant"]),
      ])
      const open = await runCells(subject)
      await admin.query(
        `REVOKE EXECUTE ON ALL ROUTINES IN SCHEMA ops FROM ${subject}`
      )
      expect(await census()).toEqual(CASTS)
      const closed = await runCells(subject)

      // Неможливі клітинки: роль, що застосовує, має `BYPASSRLS`, тож політики
      // Postgres від неї не обчислює, і права там не питає
      const skipped = (name: string) =>
        subject === APPLIER && name.startsWith("policy: ")
      const names = Object.keys(open)
      expect(names.filter(skipped)).toHaveLength(subject === APPLIER ? 5 : 0)
      expect(open).toEqual(
        Object.fromEntries(
          names.map((name) => [
            name,
            { hits: skipped(name) ? [] : [CELLS[name]!.runs], code: "ok" },
          ])
        )
      )
      expect(closed).toEqual(
        Object.fromEntries(
          names.map((name) => [
            name,
            { hits: [], code: skipped(name) ? "ok" : "42501" },
          ])
        )
      )
    },
    60_000
  )

  // Подання називають лише підзапитом, а цим місцям Postgres його не дозволяє
  it.each(
    GRID.filter((g) => isImpossible(g.place, g.way)).map((g) => [
      g.place,
      g.cell.build,
    ])
  )("has no cell for a view outside in: %s", async (_place, build) => {
    expect(await call(FOLDER, build)).toEqual({ hits: [], code: "0A000" })
  })
})
