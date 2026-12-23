import { beforeAll, describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  SQL_UNIT_CLASSES,
  projectSchema,
  type SqlUnitClass,
} from "simetra/model"
import { isRepairError, repairKeys, type Diagnostic } from "../diagnostics"
import { staticFormSources } from "../sql/closed-forms"
import { checkFunctionCallers } from "../sql/function-callers"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { policyFunctions } from "../sql/policy-functions"
import { readSqlUnits } from "../sql/units"
import type { ParsedObject } from "../stages/files"
import {
  DOCS_GRANT,
  POLICY_FUNCTION,
  POLICY_SHELL,
  READ_POLICY,
  policyFiles,
} from "./fixtures/policy-function"
import { acceptDebt, metaFiles, salesDocument, uuid } from "./helpers"

/*
 * Спека декларацій функцій §5.8, ADR-0194, рішення 3: функцію закритої схеми
 * кличуть лише дослівні політики й функції тієї самої схеми, а функцію
 * множини скоупу чи значень виміру — ніхто.
 */

let parse: SqlParser
let plpgsql: PlpgsqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
  plpgsql = await loadPlpgsqlParser()
})

const EMPTY_PATH = "SET search_path = ''"
/** Прийнята функція політики `sets.f` і політика, що її кличе. */
const BASE = POLICY_FUNCTION() + READ_POLICY()

const routine = (
  body: string,
  {
    name = "public.w",
    language = "sql",
    options = EMPTY_PATH,
    returns = "SETOF uuid",
  } = {}
) =>
  `CREATE FUNCTION ${name}() RETURNS ${returns} LANGUAGE ${language} ${options} AS $$ ${body} $$;\n`

/** Функція політики, що ділить ім'я з вбудованою `now()`. */
const NOW =
  POLICY_FUNCTION({ name: "now" }) +
  READ_POLICY(undefined, { name: "now_read", fn: "now" })

const HELPER = routine("SELECT NULL::uuid", { name: "sets.h" })

interface Extra {
  objects?: ParsedObject[]
  /** Поля `project.meta.json`: з них — і форми платформи, і функції множини. */
  project?: Record<string, unknown>
}

/** Проєкт, вимір якого бере значення з `sets.<name>`. */
const dimension = (name: string) => ({
  accessDimensions: [
    {
      id: uuid(7061),
      name: "region",
      target: { kind: "Catalog", name: "Region" },
      values: { function: { schema: "sets", name } },
    },
  ],
})

/** Проєкт, вид скоупу якого бере множину з `sets.<name>`. */
const scopeKind = (name: string) => ({
  scopeKinds: [
    {
      id: uuid(7062),
      name: "team",
      physicalName: "team_id",
      root: { external: { schema: "public", table: "teams", column: "id" } },
      setFunction: { schema: "sets", name },
    },
  ],
})

function judge(
  sql: string,
  { objects = [], project: fields = {} }: Extra = {}
) {
  const read = readSqlUnits(
    [{ file: "sql/public/x.sql", text: sql, schema: "public" }],
    parse,
    []
  )
  expect(read.diagnostics).toEqual([])
  const { units } = read
  const project = projectSchema.parse({ name: "App", ...fields })
  const policies = policyFunctions({
    units,
    tables: [],
    forms: staticFormSources([], project),
    kindTables: { bySchema: new Map() },
    declared: [],
    parse,
  })
  const diagnostics = checkFunctionCallers({
    units,
    objects,
    project,
    policies,
    parse,
    plpgsql,
  })
  return { units, policies, diagnostics }
}

/** Відмови як [хто кличе, кого кличуть]. */
const seen = (diagnostics: readonly Diagnostic[]) =>
  diagnostics.map((d) => [d.params?.unit, d.params?.function ?? d.params?.call])

const calls = (sql: string, extra?: Extra) =>
  seen(judge(sql, extra).diagnostics)

const W = "function:public.w()"

describe("checkFunctionCallers: every class of SQL units", () => {
  const MOVEMENTS: ParsedObject[] = [
    {
      kind: "Document",
      name: "Sale",
      file: "documents/Sale/Sale.meta.json",
      data: {},
      movementBlocks: [
        {
          file: "documents/Sale/Sale.sql",
          register: "Stock",
          sql: "SELECT now(), k FROM sets.f() k ORDER BY 1",
          line: 4,
        },
      ],
    },
  ]
  // Повнота за типом, а очікуваний викликач — літерал, а не таблиця класів
  // судді: новий клас без рядка тут — помилка `tsc`.
  const CASES: Record<
    SqlUnitClass,
    { sql: string; caller?: string; objects?: ParsedObject[] }
  > = {
    function: { sql: routine("SELECT sets.f()"), caller: W },
    procedure: {
      sql: `CREATE PROCEDURE public.p() LANGUAGE plpgsql ${EMPTY_PATH} AS $$ BEGIN PERFORM sets.f(); END $$;`,
      caller: "procedure:public.p()",
    },
    aggregate: {
      sql: "CREATE AGGREGATE public.a(uuid) (SFUNC = sets.f, STYPE = uuid);",
      caller: "aggregate:public.a(uuid)",
    },
    trigger: {
      sql: "CREATE TRIGGER t BEFORE INSERT ON public.docs FOR EACH ROW EXECUTE FUNCTION sets.f();",
      caller: "trigger:public.docs.t",
    },
    view: {
      sql: "CREATE VIEW public.v WITH (security_invoker = true) AS SELECT sets.f() AS id;",
      caller: "view:public.v",
    },
    materializedView: {
      sql: "CREATE MATERIALIZED VIEW public.v AS SELECT k FROM sets.f() k;",
      caller: "materializedView:public.v",
    },
    domain: {
      sql: "CREATE DOMAIN public.d AS uuid DEFAULT sets.f();",
      caller: "domain:public.d",
    },
    publication: {
      sql: "ALTER PUBLICATION p ADD TABLE public.docs WHERE (id IN (SELECT sets.f()));",
      caller: "publication:p:add:public.docs",
    },
    movementQuery: {
      sql: "",
      objects: MOVEMENTS,
      caller: "the movement query into Stock",
    },
    policy: { sql: READ_POLICY(undefined, { name: "docs_write" }) },
    // `GRANT` на сусіда відкрив би схему.
    grant: { sql: "REVOKE EXECUTE ON FUNCTION sets.f() FROM PUBLIC;" },
    defaultPrivileges: {
      sql: "ALTER DEFAULT PRIVILEGES IN SCHEMA sets REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;",
    },
    comment: { sql: "COMMENT ON FUNCTION sets.f() IS 'keys';" },
    extension: { sql: "CREATE EXTENSION pgcrypto;" },
    sequence: { sql: "CREATE SEQUENCE sets.s;" },
    sequenceOwnedBy: { sql: "ALTER SEQUENCE sets.s OWNED BY public.docs.id;" },
    replicaIdentity: { sql: "ALTER TABLE public.docs REPLICA IDENTITY FULL;" },
    functionSettings: { sql: "ALTER FUNCTION sets.f() SET TimeZone = 'UTC';" },
  }

  const CALLEES = ["f", "h"] as const
  it.each(
    SQL_UNIT_CLASSES.flatMap((cls) => CALLEES.map((callee) => [cls, callee]))
  )("%s calls sets.%s", (cls, callee) => {
    const row = CASES[cls as SqlUnitClass]
    const { caller } = row
    // Сусід `sets.h` функцією політики не є: правило дивиться лише на схему.
    const to = (text: string) => text.replaceAll("sets.f(", `sets.${callee}(`)
    const sql = to(row.sql).replace("SFUNC = sets.f", `SFUNC = sets.${callee}`)
    const objects = row.objects?.map((o) => ({
      ...o,
      movementBlocks: o.movementBlocks?.map((b) => ({ ...b, sql: to(b.sql) })),
    }))
    const { units, policies, diagnostics } = judge(BASE + HELPER + sql, {
      objects,
    })
    if (objects === undefined)
      expect(units.slice(3).map((u) => u.class)).toContain(cls)
    expect(policies.functions.map((f) => f.unit.identity)).toEqual([
      "function:sets.f()",
    ])
    expect(seen(diagnostics)).toEqual(
      caller === undefined ? [] : [[caller, `sets.${callee}`]]
    )
  })

  // Функцій політик тут немає, а сусід у схемі функції множини прав не дає.
  it.each(
    SQL_UNIT_CLASSES.flatMap((cls) =>
      [
        { set: dimension("f"), code: "sql.dimension-values-direct-call" },
        { set: scopeKind("f"), code: "sql.scope-set-direct-call" },
      ].map((row) => ({ cls, ...row }))
    )
  )("$cls calls a set function: $code", ({ cls, set, code }) => {
    const { sql, objects, caller } = CASES[cls]
    const { units, policies, diagnostics } = judge(POLICY_FUNCTION() + sql, {
      objects,
      project: set,
    })
    if (objects === undefined)
      expect(units.slice(1).map((u) => u.class)).toContain(cls)
    expect(policies.candidates).toEqual([])
    const by = cls === "policy" ? "policy:public.docs.docs_write" : caller
    expect(
      diagnostics.map((d) => [d.code, d.params?.unit, d.params?.call])
    ).toEqual(by === undefined ? [] : [[code, by, "sets.f"]])
  })
})

describe("checkFunctionCallers: the forms of a call", () => {
  const definer = (body: string) =>
    routine(body, { options: `SECURITY DEFINER ${EMPTY_PATH}` })
  const pl = (body: string) =>
    routine(`BEGIN ${body} END`, { language: "plpgsql", returns: "void" })

  it.each<{ name: string; sql: string; caller?: string }>([
    { name: "a definer function", sql: definer("SELECT sets.f()") },
    {
      name: "a subquery",
      sql: routine("SELECT 1 WHERE EXISTS (SELECT sets.f())"),
    },
    {
      name: "BEGIN ATOMIC",
      sql: `CREATE FUNCTION public.w() RETURNS SETOF uuid LANGUAGE sql ${EMPTY_PATH} BEGIN ATOMIC SELECT sets.f(); END;`,
    },
    {
      name: "BEGIN ATOMIC without the schema, bound by the path of the session",
      sql: `CREATE FUNCTION public.w() RETURNS SETOF uuid LANGUAGE sql ${EMPTY_PATH} BEGIN ATOMIC SELECT f(); END;`,
    },
    {
      name: "the default of a parameter",
      sql: `CREATE FUNCTION public.w(p uuid DEFAULT sets.f()) RETURNS uuid LANGUAGE sql ${EMPTY_PATH} AS $$ SELECT p $$;`,
      caller: "function:public.w(uuid)",
    },
    { name: "a plpgsql statement", sql: pl("PERFORM sets.f();") },
    {
      name: "a plpgsql expression",
      sql: pl("IF EXISTS (SELECT sets.f()) THEN NULL; END IF;"),
    },
    { name: "literal dynamic text", sql: pl("EXECUTE 'SELECT sets.f()';") },
    { name: "a DO block", sql: pl("DO $x$ BEGIN PERFORM sets.f(); END $x$;") },
    {
      name: "WHEN of a trigger",
      sql: "CREATE TRIGGER t BEFORE INSERT ON public.docs FOR EACH ROW WHEN (NEW.id = sets.f()) EXECUTE FUNCTION public.t();",
      caller: "trigger:public.docs.t",
    },
    {
      name: "CHECK of a domain",
      sql: "CREATE DOMAIN public.d AS uuid CHECK (VALUE = sets.f());",
      caller: "domain:public.d",
    },
  ])("refuses $name", ({ sql, caller = W }) => {
    expect(calls(BASE + sql)).toEqual([[caller, "sets.f"]])
  })

  it.each([
    "SFUNC = sets.f, STYPE = uuid",
    "SFUNC1 = sets.f, STYPE = uuid",
    "SFUNC = public.s, STYPE = uuid, FINALFUNC = sets.f",
    "SFUNC = public.s, STYPE = uuid, COMBINEFUNC = sets.f",
    "SFUNC = public.s, STYPE = internal, SERIALFUNC = sets.f",
    "SFUNC = public.s, STYPE = internal, DESERIALFUNC = sets.f",
    "SFUNC = public.s, STYPE = uuid, MSFUNC = sets.f, MSTYPE = uuid",
    "SFUNC = public.s, STYPE = uuid, MINVFUNC = sets.f, MSTYPE = uuid",
    "SFUNC = public.s, STYPE = uuid, MFINALFUNC = sets.f, MSTYPE = uuid",
  ])("refuses the aggregate component %s", (options) => {
    expect(
      calls(`${BASE}CREATE AGGREGATE public.a(uuid) (${options});`)
    ).toEqual([["aggregate:public.a(uuid)", "sets.f"]])
  })

  it("refuses an aggregate component written as a string", () => {
    expect(
      calls(
        `${NOW}CREATE AGGREGATE public.a(uuid) (SFUNC = 'now', STYPE = uuid);`
      )
    ).toEqual([["aggregate:public.a(uuid)", "sets.now"]])
  })

  // Записом `x.f` кличуть функцію, що має параметр: відхилену функцію політики
  // (прийнята параметрів не має) чи допоміжну функцію закритої схеми.
  const ONE_ARGUMENT =
    `CREATE FUNCTION sets.g(d public.docs) RETURNS SETOF uuid LANGUAGE sql ${POLICY_SHELL} AS $$ SELECT d.id $$;\n` +
    "CREATE POLICY g_read ON public.docs FOR SELECT TO simetra_user USING (id IN (SELECT sets.g(docs)));\n"

  it("refuses x.f where the path can reach the schema", () => {
    const body = "SELECT d.g FROM public.docs d"
    const sql =
      ONE_ARGUMENT +
      `CREATE VIEW public.v AS ${body};\n` +
      routine(body, {
        name: "public.open",
        options: "SET search_path = sets",
      }) +
      routine(body, { name: "public.shut" })
    expect(calls(sql)).toEqual([
      ["view:public.v", "sets.g"],
      ["function:public.open()", "sets.g"],
    ])
  })

  /**
   * Допоміжна функція закритої схеми, яку політика не кличе: діагностику дає
   * лише суддя викликів. `row` і `keys` — складений тип і масив, після яких
   * запис має ще ланку.
   */
  const helper = (args: string, returns = "uuid") =>
    `CREATE FUNCTION sets.g(${args}) RETURNS ${returns} LANGUAGE sql STABLE ${EMPTY_PATH} AS $$ SELECT NULL $$;\n`
  const KEYS = helper("d public.docs", "uuid[]")
  const ROW = helper("d public.docs", "public.docs")
  const viewOf = (target: string) =>
    `CREATE VIEW public.v AS SELECT ${target} FROM public.docs d;`
  const V = "view:public.v"
  const ON_SETS = "SECURITY DEFINER SET search_path = sets"
  const trigger = (body: string) =>
    `CREATE FUNCTION public.w() RETURNS trigger LANGUAGE plpgsql ${ON_SETS} AS $$ BEGIN ${body} RETURN NEW; END $$;`

  // Кожну форму Postgres виконує як виклик `g(d)` (проба на PG 17): після
  // імені функції в ланцюжку може стояти ще індекс, поле чи зірочка, а решту
  // параметрів доповнюють `DEFAULT` і `VARIADIC`.
  it.each<{ name: string; sql: string; caller?: string }>([
    { name: "(d).g[1]", sql: KEYS + viewOf("(d).g[1]"), caller: V },
    { name: "d.g[1]", sql: KEYS + viewOf("d.g[1]"), caller: V },
    { name: "(d).g.id", sql: ROW + viewOf("(d).g.id"), caller: V },
    { name: "(d).g.*", sql: ROW + viewOf("(d).g.*"), caller: V },
    {
      name: "(NEW).g[1] in a definer trigger function",
      sql: KEYS + trigger("NEW.id := (NEW).g[1];"),
    },
    {
      name: "p.g.* over a parameter",
      sql: `${ROW}CREATE FUNCTION public.w(p public.docs) RETURNS uuid LANGUAGE sql ${ON_SETS} AS $$ SELECT x.id FROM (SELECT p.g.*) x $$;`,
      caller: "function:public.w(public.docs)",
    },
    {
      name: "d.g with a DEFAULT for the second parameter",
      sql: helper("d public.docs, n int DEFAULT 1") + viewOf("d.g"),
      caller: V,
    },
    {
      name: "d.g of a VARIADIC parameter",
      sql: helper("VARIADIC d public.docs[]") + viewOf("d.g"),
      caller: V,
    },
    {
      name: "d.g of an aggregate",
      sql:
        "CREATE AGGREGATE sets.g(public.docs) (SFUNC = sets.s, STYPE = uuid);\n" +
        viewOf("d.g"),
      caller: V,
    },
  ])("refuses $name", ({ sql, caller = W }) => {
    expect(calls(BASE + sql)).toEqual([[caller, "sets.g"]])
  })

  it("lets a chain share its names with a function without parameters", () => {
    expect(
      calls(
        BASE +
          helper("OUT a uuid, OUT b uuid", "record") +
          viewOf("d.g, (d).g[1], (d).g.id, (d).g.*")
      )
    ).toEqual([])
  })

  it("lets an alias share its name with a closed function", () => {
    expect(
      calls(
        `${BASE}${KEYS}CREATE VIEW public.v AS SELECT g.id FROM public.docs g;`
      )
    ).toEqual([])
  })

  // Функції без параметрів записом `x.f` не викликати: `d.f` — колонка.
  it("lets a column share its name with a policy function without parameters", () => {
    expect(
      calls(`${BASE}CREATE VIEW public.v AS SELECT d.f FROM public.docs d;`)
    ).toEqual([])
  })

  // Ім'я вбудованої перелік тіла пропускає, а шлях функції може поставити
  // закриту схему перед `pg_catalog`.
  it("refuses an unqualified call by a name shared with a builtin", () => {
    const by = (options: string, name: string) =>
      routine("SELECT now()", { name, options })
    expect(
      calls(
        NOW +
          by("SET search_path = sets, pg_catalog", "public.named") +
          by(EMPTY_PATH, "public.altered") +
          "ALTER FUNCTION public.altered() SET search_path = sets, pg_catalog;\n" +
          by(EMPTY_PATH, "public.shut") +
          "CREATE VIEW public.v AS SELECT now() AS n, pg_catalog.now() AS m;\n"
      )
    ).toEqual([
      ["function:public.named()", "sets.now"],
      ["function:public.altered()", "sets.now"],
      ["view:public.v", "sets.now"],
    ])
  })

  // Значення параметра й тіло `BEGIN ATOMIC` зв'язує шлях сесії, хай який шлях
  // має сама функція; ім'я вбудованої їхній дозвільний перелік пропускає.
  it.each<{ name: string; sql: string; caller?: string }>([
    {
      name: "the default of a parameter under an empty path",
      sql: `CREATE FUNCTION public.w(p timestamptz DEFAULT now()) RETURNS int LANGUAGE sql ${EMPTY_PATH} AS $$ SELECT 1 $$;`,
      caller: "function:public.w(timestamptz)",
    },
    {
      name: "BEGIN ATOMIC under a path of its own",
      sql: "CREATE FUNCTION public.w() RETURNS timestamptz LANGUAGE sql SET search_path = sets, pg_catalog BEGIN ATOMIC SELECT now(); END;",
    },
  ])("refuses a name shared with a builtin in $name", ({ sql, caller = W }) => {
    expect(calls(NOW + sql)).toEqual([[caller, "sets.now"]])
  })

  it("names the builtin only where an unqualified name matched it", () => {
    const { diagnostics } = judge(
      BASE +
        NOW +
        "CREATE VIEW public.a AS SELECT now() AS n;\n" +
        "CREATE VIEW public.b AS SELECT sets.now() AS n;\n" +
        "CREATE MATERIALIZED VIEW public.c AS SELECT sets.f() AS n;\n"
    )
    expect(diagnostics.map((d) => [d.params?.unit, d.params?.bare])).toEqual([
      ["view:public.a", "builtin"],
      ["view:public.b", undefined],
      ["materializedView:public.c", undefined],
    ])
  })

  // Відоме обмеження (спека §5.8): колонка `team_id` і закрита функція з тим
  // самим іменем і параметром. Тип параметра збігу не знімає, тож підказка
  // називає вихід.
  it("refuses a column read that shares its name with a closed function and names the way out", () => {
    const view = "CREATE VIEW public.v AS SELECT d.team_id FROM public.docs d;"
    const { diagnostics } = judge(
      `${BASE}CREATE FUNCTION sets.team_id(p uuid) RETURNS uuid LANGUAGE sql STABLE ${EMPTY_PATH} AS $$ SELECT p $$;\n${view}`
    )
    expect(seen(diagnostics)).toEqual([[V, "sets.team_id"]])
    expect(diagnostics[0]!.params?.bare).toBe("attribute")
    expect(diagnostics[0]!.hint).toContain("rename the function")
    expect(calls(BASE + view)).toEqual([])
  })

  // Фільтр публікації іншого судді не має, тож тут судиться й невбудоване ім'я.
  it("refuses an unqualified call in the row filter of a publication", () => {
    expect(
      calls(
        `${BASE}ALTER PUBLICATION p ADD TABLE public.docs WHERE (id IN (SELECT f()));`
      )
    ).toEqual([["publication:p:add:public.docs", "sets.f"]])
  })

  it("names each called function once per caller", () => {
    expect(
      calls(
        BASE +
          POLICY_FUNCTION({ name: "g" }) +
          READ_POLICY(undefined, { name: "g_read", fn: "g" }) +
          routine("SELECT sets.f() UNION SELECT sets.g() UNION SELECT sets.f()")
      )
    ).toEqual([
      [W, "sets.f"],
      [W, "sets.g"],
    ])
  })
})

describe("checkFunctionCallers: who may call", () => {
  const VOLATILE = POLICY_SHELL.replace("STABLE", "VOLATILE")
  const G_READ = READ_POLICY(undefined, { name: "g_read", fn: "g" })
  const CALLS_F = ["d.id IN (SELECT sets.f())"]
  const CALLS_H = ["d.id IN (SELECT sets.h())"]
  const by = (name: string, body: string, security = "") =>
    routine(body, { name, options: `${security} ${EMPTY_PATH}` })

  it.each<{ name: string; sql: string }>([
    {
      name: "a policy function calls another one",
      sql: BASE + POLICY_FUNCTION({ name: "g", where: CALLS_F }) + G_READ,
    },
    {
      name: "a refused policy function calls another one",
      sql:
        BASE +
        POLICY_FUNCTION({ name: "g", shell: VOLATILE, where: CALLS_F }) +
        G_READ,
    },
    {
      name: "a neighbour calls a policy function",
      sql: BASE + by("sets.w", "SELECT sets.f()"),
    },
    {
      name: "a definer neighbour calls a policy function",
      sql: BASE + by("sets.w", "SELECT sets.f()", "SECURITY DEFINER"),
    },
    {
      name: "a policy function calls a neighbour",
      sql: POLICY_FUNCTION({ where: CALLS_H }) + READ_POLICY() + HELPER,
    },
    {
      name: "a neighbour calls a neighbour",
      sql: BASE + HELPER + by("sets.w", "SELECT sets.h()"),
    },
  ])("allowed: $name of the same closed schema", ({ sql }) => {
    const { policies, diagnostics } = judge(sql)
    expect([...policies.closedSchemas]).toEqual(["sets"])
    expect(seen(diagnostics)).toEqual([])
  })

  // `more` — друга закрита схема: власна функція політики й сусід.
  it("refuses a function of another closed schema, a policy function too", () => {
    const { policies, diagnostics } = judge(
      BASE +
        HELPER +
        POLICY_FUNCTION({ name: "g", where: [...CALLS_F, ...CALLS_H] }).replace(
          "FUNCTION sets.g",
          "FUNCTION more.g"
        ) +
        G_READ.replace("sets.g", "more.g") +
        by("more.w", "SELECT sets.h()", "SECURITY DEFINER")
    )
    expect([...policies.closedSchemas].sort()).toEqual(["more", "sets"])
    expect(seen(diagnostics)).toEqual([
      ["function:more.g()", "sets.f"],
      ["function:more.g()", "sets.h"],
      ["function:more.w()", "sets.h"],
    ])
  })

  it("refuses a view, a trigger and a procedure of the same schema", () => {
    expect(
      calls(
        BASE +
          "CREATE VIEW sets.v AS SELECT sets.f() AS id;\n" +
          `CREATE PROCEDURE sets.p() LANGUAGE plpgsql ${EMPTY_PATH} AS $$ BEGIN PERFORM sets.f(); END $$;\n` +
          "CREATE TRIGGER t BEFORE INSERT ON sets.x FOR EACH ROW EXECUTE FUNCTION sets.f();"
      )
    ).toEqual([
      ["view:sets.v", "sets.f"],
      ["procedure:sets.p()", "sets.f"],
      ["trigger:sets.x.t", "sets.f"],
    ])
  })

  it("closes the schema of a policy function refused for its form", () => {
    const { policies, diagnostics } = judge(
      POLICY_FUNCTION({ shell: VOLATILE }) +
        READ_POLICY() +
        HELPER +
        "CREATE VIEW public.v AS SELECT sets.f() AS f, sets.h() AS h;"
    )
    expect(policies.refused.map((r) => r.identity)).toEqual([
      "function:sets.f()",
    ])
    expect(seen(diagnostics)).toEqual([
      ["view:public.v", "sets.f"],
      ["view:public.v", "sets.h"],
    ])
  })

  // Схему відкрито: сусід вільний, а функцію політики судять одразу, щоб
  // після перенесення її в закриту схему не було другої хвилі помилок.
  it("judges only the policy function of an open schema", () => {
    expect(
      calls(
        BASE +
          HELPER +
          "GRANT USAGE ON SCHEMA sets TO simetra_user;\n" +
          routine("SELECT sets.f() UNION SELECT sets.h()")
      )
    ).toEqual([[W, "sets.f"]])
  })

  // Ім'я збігається з сусідом закритої схеми: судить схема, яку названо.
  it("lets only another policy function of an open schema call its policy function", () => {
    const inPublic = (sql: string) => sql.replaceAll("sets.", "public.")
    const { policies, diagnostics } = judge(
      inPublic(
        BASE +
          POLICY_FUNCTION({ name: "g", where: CALLS_F }) +
          G_READ +
          routine("SELECT sets.f()")
      )
    )
    expect([...policies.closedSchemas]).toEqual([])
    expect(seen(diagnostics)).toEqual([[W, "public.f"]])
  })

  it("does not judge a schema that holds no policy function", () => {
    const other = routine("SELECT NULL::uuid", { name: "tools.h" })
    expect(calls(BASE + HELPER + other + routine("SELECT tools.h()"))).toEqual(
      []
    )
  })

  it("closes a procedure and an aggregate of the schema too", () => {
    expect(
      calls(
        BASE +
          `CREATE PROCEDURE sets.p() LANGUAGE sql ${EMPTY_PATH} AS $$ SELECT 1 $$;\n` +
          "CREATE AGGREGATE sets.a(uuid) (SFUNC = public.s, STYPE = uuid);\n" +
          `CREATE PROCEDURE public.q() LANGUAGE plpgsql ${EMPTY_PATH} AS $$ BEGIN CALL sets.p(); END $$;\n` +
          "CREATE VIEW public.v AS SELECT sets.a(d.id) AS id FROM public.docs d;"
      )
    ).toEqual([
      ["procedure:public.q()", "sets.p"],
      ["view:public.v", "sets.a"],
    ])
  })

  // Функцію значень виміру кличе лише платформа: політика й подання — ні, а
  // дозволеним викликачем функції політики вона не стає.
  it("a values function of a dimension has no caller and is none", () => {
    expect(
      calls(
        BASE +
          POLICY_FUNCTION({ name: "g", where: CALLS_F }) +
          G_READ +
          "CREATE VIEW public.v AS SELECT sets.g() AS id;",
        { project: dimension("g") }
      )
    ).toEqual([
      ["function:sets.g()", "sets.f"],
      ["policy:public.docs.g_read", "sets.g"],
      ["view:public.v", "sets.g"],
    ])
  })

  it.each([dimension("now"), scopeKind("now")])(
    "names the builtin when a set function shares its name",
    (project) => {
      const { diagnostics } = judge(
        POLICY_FUNCTION({ name: "now" }) +
          "CREATE VIEW public.v AS SELECT now() AS t;",
        { project }
      )
      expect(diagnostics.map((d) => d.params?.bare)).toEqual(["builtin"])
      expect(diagnostics[0]!.hint).toContain(
        "write pg_catalog.now if you mean the builtin"
      )
    }
  )

  it("does not judge a call of an ordinary function", () => {
    expect(
      calls(POLICY_FUNCTION() + HELPER + routine("SELECT sets.h()"), {
        project: dimension("f"),
      })
    ).toEqual([])
  })
})

describe("closed function calls in a compile", () => {
  const compiled = async (
    sql: string,
    edit: (files: Map<string, string>) => void = () => {},
    options: { repair?: true } = {}
  ) => {
    const files = policyFiles(BASE + DOCS_GRANT() + sql)
    edit(files)
    return compile(await acceptDebt(files), options)
  }
  const errors = (diagnostics: readonly Diagnostic[]) =>
    diagnostics.filter((d) => d.severity === "error")
  const codes = (diagnostics: readonly Diagnostic[]) =>
    errors(diagnostics).map((d) => d.code)

  const DOCS = "custom-tables/Docs/Docs.meta.json"
  const editDocs =
    (edit: (table: Record<string, unknown>) => void) =>
    (files: Map<string, string>) => {
      const table = JSON.parse(files.get(DOCS)!) as Record<string, unknown>
      edit(table)
      files.set(DOCS, JSON.stringify(table))
    }

  it("accepts the function called only by its policy", async () => {
    expect(errors((await compiled("")).diagnostics)).toEqual([])
  })

  it("is a repair-class error keyed by the called function", async () => {
    const sql = `${HELPER}CREATE VIEW public.v AS SELECT sets.f() AS id;\n`
    const strict = errors((await compiled(sql)).diagnostics)
    expect(strict.map((d) => d.code)).toEqual(["sql.closed-function-call"])
    expect(strict.map(isRepairError)).toEqual([true])
    expect(repairKeys(strict)).toEqual([
      { code: "sql.closed-function-call", schema: "sets", name: "f" },
    ])
    const repair = await compiled(sql, undefined, { repair: true })
    expect(repair.ok).toBe(false)
    expect(repair.model).toBeDefined()
  })

  it.each<{ name: string; pointer: string; field: Record<string, unknown> }>([
    {
      name: "CHECK",
      pointer: "/checks/0/expression",
      field: { checks: [{ name: "c", expression: "sets.f() IS NOT NULL" }] },
    },
    {
      name: "an index predicate",
      pointer: "/indexes/0/where",
      field: {
        indexes: [
          { name: "i", keys: [{ column: "id" }], where: "sets.f() IS NULL" },
        ],
      },
    },
  ])("refuses $name of an adopted table", async ({ pointer, field }) => {
    const { diagnostics } = await compiled(
      "",
      editDocs((table) => Object.assign(table, field))
    )
    expect(
      errors(diagnostics).map((d) => [
        d.code,
        d.file,
        d.pointer,
        d.params?.unit,
      ])
    ).toEqual([["sql.closed-function-call", DOCS, pointer, "public.docs"]])
  })

  const addColumn = (field: Record<string, unknown>) =>
    editDocs((table) =>
      (table.columns as unknown[]).push({
        id: uuid(7003),
        name: "extra",
        physicalName: "extra",
        type: "UUID",
        ...field,
      })
    )

  it.each<{
    name: string
    field: Record<string, unknown>
    pointer: string
    code: string
    fn?: string
  }>([
    {
      name: "a generated column",
      field: { generated: { expression: "sets.f()" } },
      pointer: "/columns/2/generated/expression",
      code: "sql.closed-function-call",
      fn: "sets.f",
    },
    {
      name: "a generated column with a name shared with a builtin",
      field: { generated: { expression: "now()" } },
      pointer: "/columns/2/generated/expression",
      code: "sql.closed-function-call",
      fn: "sets.now",
    },
    // Дозвільний перелік виразу відмовляє сам; друга помилка — шум.
    {
      name: "a generated column with an unqualified call",
      field: { generated: { expression: "f()" } },
      pointer: "/columns/2/generated/expression",
      code: "sql.expression-call-not-allowed",
    },
    {
      name: "a default with a name shared with a builtin",
      field: { default: "now()" },
      pointer: "/columns/2/default",
      code: "sql.closed-function-call",
      fn: "sets.now",
    },
  ])("refuses $name of an adopted table", async (row) => {
    const { diagnostics } = await compiled(NOW, addColumn(row.field))
    expect(
      errors(diagnostics)
        .filter((d) => d.file === DOCS)
        .map((d) => [
          d.code,
          d.pointer,
          d.code === "sql.closed-function-call"
            ? d.params?.function
            : undefined,
        ])
    ).toEqual([[row.code, row.pointer, row.fn]])
  })

  it("refuses a movement query block of a document", async () => {
    const { diagnostics } = await compiled("", (files) => {
      const sale = metaFiles({
        ...salesDocument({}, { posting: undefined }),
        "documents/Sale/Sale.sql":
          "-- @movements Stock\nSELECT now(), 'Expense', (SELECT k FROM sets.f() k), 1 ORDER BY 1\n-- @end\n",
      })
      for (const [file, text] of sale) files.set(file, text)
    })
    expect(
      errors(diagnostics).map((d) => [d.code, d.file, d.params?.line])
    ).toEqual([["sql.closed-function-call", "documents/Sale/Sale.sql", 1]])
  })

  it.each([
    { fields: dimension("s"), code: "sql.dimension-values-direct-call" },
    { fields: scopeKind("s"), code: "sql.scope-set-direct-call" },
  ])(
    "$code in a movement query and an expression of an adopted table",
    async ({ fields, code }) => {
      const files = policyFiles(POLICY_FUNCTION({ name: "s" }))
      const sale = metaFiles({
        ...salesDocument({}, { posting: undefined }),
        "documents/Sale/Sale.sql":
          "-- @movements Stock\nSELECT now(), 'Expense', (SELECT k FROM sets.s() k), 1 ORDER BY 1\n-- @end\n",
      })
      for (const [file, text] of sale) files.set(file, text)
      editDocs((table) =>
        Object.assign(table, {
          checks: [{ name: "c", expression: "sets.s() IS NOT NULL" }],
        })
      )(files)
      files.set(
        "project.meta.json",
        JSON.stringify({
          ...JSON.parse(files.get("project.meta.json")!),
          ...fields,
        })
      )
      const { diagnostics } = await compile(await acceptDebt(files))
      expect(
        errors(diagnostics)
          .filter((d) => d.params?.call === "sets.s")
          .map((d) => [d.code, d.file, d.pointer, d.params?.unit])
      ).toEqual([
        [code, DOCS, "/checks/0/expression", "public.docs"],
        [code, "documents/Sale/Sale.sql", "", "the movement query into Stock"],
      ])
    }
  )

  // Винятку для закритої схеми суддя definer-функцій не робить: `PUBLIC` на
  // сусідній definer-функції — помилка, хоч її ніхто й не кличе.
  it("refuses a definer neighbour that PUBLIC may execute", async () => {
    const { diagnostics } = await compiled(
      routine("SELECT d.id FROM public.docs d LIMIT 1", {
        name: "sets.h",
        returns: "uuid",
        options: `STABLE SECURITY DEFINER ${EMPTY_PATH}`,
      })
    )
    expect(
      errors(diagnostics).map((d) => [d.code, d.params?.function])
    ).toEqual([["sql.definer-caller-unchecked", "sets.h"]])
  })

  // Одна причина — одна діагностика: виклик без схеми й текст, зібраний з
  // частин, уже відмовляє дозвільний перелік тіла чи виразу.
  it.each<{ name: string; sql: string; code: string }>([
    {
      name: "an unqualified call with the schema in SET search_path",
      sql: routine("SELECT f()", { options: "SET search_path = sets" }),
      code: "sql.function-body-statement",
    },
    {
      name: "an unqualified default of a parameter",
      sql: `CREATE FUNCTION public.w(p uuid DEFAULT f()) RETURNS uuid LANGUAGE sql ${EMPTY_PATH} AS $$ SELECT p $$;`,
      code: "sql.function-body-statement",
    },
    {
      name: "dynamic text built of parts",
      sql: routine("BEGIN EXECUTE 'SELECT sets.' || 'f()'; END", {
        language: "plpgsql",
        returns: "void",
      }),
      code: "sql.function-body-statement",
    },
    {
      name: "an unqualified call in a view",
      sql: "CREATE VIEW public.v AS SELECT f() AS id;",
      code: "sql.expression-call-not-allowed",
    },
  ])("leaves $name to its own judge", async ({ sql, code }) => {
    expect(codes((await compiled(sql)).diagnostics)).toEqual([code])
  })
})
