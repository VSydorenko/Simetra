import { beforeAll, describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { SQL_UNIT_CLASSES, type SqlUnitClass } from "simetra/model"
import { isRepairError, repairKeys, type Diagnostic } from "../diagnostics"
import type { PlatformFormSource } from "../sql/closed-forms"
import { checkClosedFunctionCalls } from "../sql/closed-function-calls"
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
 * Спека декларацій функцій §5.8, ADR-0194, рішення 3: функцію політики
 * кличуть лише дослівні політики й інші функції політик, а функція з правами
 * викликача поза закритою схемою не кличе жодної функції цієї схеми.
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
  forms?: PlatformFormSource[]
}

function judge(sql: string, { objects = [], forms = [] }: Extra = {}) {
  const read = readSqlUnits(
    [{ file: "sql/public/x.sql", text: sql, schema: "public" }],
    parse,
    []
  )
  expect(read.diagnostics).toEqual([])
  const { units } = read
  const policies = policyFunctions({
    units,
    tables: [],
    forms,
    kindTables: [],
    declared: [],
    parse,
  })
  const diagnostics = checkClosedFunctionCalls({
    units,
    objects,
    defaultSchema: "public",
    policies,
    parse,
    plpgsql,
  })
  return { units, policies, diagnostics }
}

/** Відмови як [хто кличе, кого кличуть, чим є той, кого кличуть]. */
const seen = (diagnostics: readonly Diagnostic[]) =>
  diagnostics.map((d) => [d.params?.unit, d.params?.function, d.params?.target])

const calls = (sql: string, extra?: Extra) =>
  seen(judge(sql, extra).diagnostics)

const W = "function:public.w()"

describe("checkClosedFunctionCalls: every class of SQL units", () => {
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
    grant: { sql: "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;" },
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

  it.each(SQL_UNIT_CLASSES)("%s", (cls) => {
    const { sql, caller, objects } = CASES[cls]
    const { units, policies, diagnostics } = judge(BASE + sql, { objects })
    if (objects === undefined)
      expect(units.slice(2).map((u) => u.class)).toContain(cls)
    expect(policies.functions.map((f) => f.unit.identity)).toEqual([
      "function:sets.f()",
    ])
    expect(seen(diagnostics)).toEqual(
      caller === undefined ? [] : [[caller, "sets.f", "policy"]]
    )
  })
})

describe("checkClosedFunctionCalls: the forms of a call", () => {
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
    {
      name: "a function in the same schema",
      sql: routine("SELECT sets.f()", {
        name: "sets.w",
        options: `SECURITY DEFINER ${EMPTY_PATH}`,
      }),
      caller: "function:sets.w()",
    },
  ])("refuses $name", ({ sql, caller = W }) => {
    expect(calls(BASE + sql)).toEqual([[caller, "sets.f", "policy"]])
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
    ).toEqual([["aggregate:public.a(uuid)", "sets.f", "policy"]])
  })

  it("refuses an aggregate component written as a string", () => {
    expect(
      calls(
        `${NOW}CREATE AGGREGATE public.a(uuid) (SFUNC = 'now', STYPE = uuid);`
      )
    ).toEqual([["aggregate:public.a(uuid)", "sets.now", "policy"]])
  })

  // Прийнята функція параметрів не має, тож записом `x.f` кличуть лише
  // відхилену функцію з одним аргументом.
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
      ["view:public.v", "sets.g", "policy"],
      ["function:public.open()", "sets.g", "policy"],
    ])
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
      ["function:public.named()", "sets.now", "policy"],
      ["function:public.altered()", "sets.now", "policy"],
      ["view:public.v", "sets.now", "policy"],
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
    expect(calls(NOW + sql)).toEqual([[caller, "sets.now", "policy"]])
  })

  it("names the builtin only where an unqualified name matched it", () => {
    const { diagnostics } = judge(
      BASE +
        NOW +
        "CREATE VIEW public.a AS SELECT now() AS n;\n" +
        "CREATE VIEW public.b AS SELECT sets.now() AS n;\n" +
        "CREATE MATERIALIZED VIEW public.c AS SELECT sets.f() AS n;\n"
    )
    expect(diagnostics.map((d) => [d.params?.unit, d.params?.builtin])).toEqual(
      [
        ["view:public.a", "now"],
        ["view:public.b", undefined],
        ["materializedView:public.c", undefined],
      ]
    )
  })

  // Фільтр публікації іншого судді не має, тож тут судиться й невбудоване ім'я.
  it("refuses an unqualified call in the row filter of a publication", () => {
    expect(
      calls(
        `${BASE}ALTER PUBLICATION p ADD TABLE public.docs WHERE (id IN (SELECT f()));`
      )
    ).toEqual([["publication:p:add:public.docs", "sets.f", "policy"]])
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
      [W, "sets.f", "policy"],
      [W, "sets.g", "policy"],
    ])
  })
})

describe("checkClosedFunctionCalls: who may call", () => {
  const VOLATILE = POLICY_SHELL.replace("STABLE", "VOLATILE")
  const G_READ = READ_POLICY(undefined, { name: "g_read", fn: "g" })
  const CALLS_F = ["d.id IN (SELECT sets.f())"]

  it("another policy function, accepted or refused, may call", () => {
    for (const shell of [POLICY_SHELL, VOLATILE])
      expect(
        calls(
          BASE + POLICY_FUNCTION({ name: "g", shell, where: CALLS_F }) + G_READ
        )
      ).toEqual([])
  })

  it("a refused policy function is as closed as an accepted one", () => {
    const { policies, diagnostics } = judge(
      POLICY_FUNCTION({ shell: VOLATILE }) +
        READ_POLICY() +
        "CREATE VIEW public.v AS SELECT sets.f() AS id;"
    )
    expect(policies.refused.map((r) => r.identity)).toEqual([
      "function:sets.f()",
    ])
    expect(seen(diagnostics)).toEqual([["view:public.v", "sets.f", "policy"]])
  })

  // Функція значень виміру — інша форма платформи: політика кличе її
  // помилково, тож ні закритою, ні дозволеним викликачем вона не стає.
  it("a values function of a dimension is neither closed nor a caller", () => {
    const forms: PlatformFormSource[] = [
      { function: { schema: "sets", name: "g" }, form: "dimension" },
    ]
    expect(
      calls(
        BASE +
          POLICY_FUNCTION({ name: "g", where: CALLS_F }) +
          G_READ +
          "CREATE VIEW public.v AS SELECT sets.g() AS id;",
        { forms }
      )
    ).toEqual([["function:sets.g()", "sets.f", "policy"]])
  })
})

describe("checkClosedFunctionCalls: a caller without USAGE", () => {
  const CALL = "SELECT sets.h()"

  it.each<{ name: string; sql: string; caller?: string }>([
    { name: "an invoker function", sql: routine(CALL) },
    {
      name: "an invoker procedure",
      sql: `CREATE PROCEDURE public.p() LANGUAGE plpgsql ${EMPTY_PATH} AS $$ BEGIN PERFORM sets.h(); END $$;`,
      caller: "procedure:public.p()",
    },
    {
      name: "a definer function made SECURITY INVOKER by ALTER",
      sql: `${routine(CALL, { options: `SECURITY DEFINER ${EMPTY_PATH}` })}ALTER FUNCTION public.w() SECURITY INVOKER;`,
    },
    {
      name: "a function that ALTER makes both DEFINER and INVOKER",
      sql: `${routine(CALL)}ALTER FUNCTION public.w() SECURITY DEFINER;\nALTER FUNCTION public.w() SECURITY INVOKER;`,
    },
    {
      name: "an invoker trigger function",
      sql: routine("BEGIN PERFORM sets.h(); RETURN NEW; END", {
        language: "plpgsql",
        returns: "trigger",
      }),
    },
  ])("refuses the call of a helper from $name", ({ sql, caller = W }) => {
    expect(calls(BASE + HELPER + sql)).toEqual([[caller, "sets.h", "helper"]])
  })

  it.each<{ name: string; sql: string }>([
    {
      name: "a definer function",
      sql: routine(CALL, { options: `SECURITY DEFINER ${EMPTY_PATH}` }),
    },
    {
      name: "a function made SECURITY DEFINER by ALTER",
      sql: `${routine(CALL)}ALTER FUNCTION public.w() SECURITY DEFINER;`,
    },
    {
      name: "a function of the same schema",
      sql: routine(CALL, { name: "sets.w" }),
    },
    { name: "a view", sql: `CREATE VIEW public.v AS ${CALL} AS id;` },
    // Ім'я зв'язано під час створення: схеми викликач уже не називає.
    {
      name: "BEGIN ATOMIC of an invoker function",
      sql: `CREATE FUNCTION public.w() RETURNS uuid LANGUAGE sql ${EMPTY_PATH} BEGIN ATOMIC ${CALL}; END;`,
    },
    {
      name: "the default of a parameter of an invoker function",
      sql: `CREATE FUNCTION public.w(p uuid DEFAULT sets.h()) RETURNS uuid LANGUAGE sql ${EMPTY_PATH} AS $$ SELECT p $$;`,
    },
  ])("lets $name call a helper", ({ sql }) => {
    expect(calls(BASE + HELPER + sql)).toEqual([])
  })

  it("does not judge a schema that is open or holds no policy function", () => {
    const open = "GRANT USAGE ON SCHEMA sets TO simetra_user;\n"
    const other = routine("SELECT NULL::uuid", { name: "tools.h" })
    expect(calls(BASE + HELPER + open + routine(CALL))).toEqual([])
    expect(calls(BASE + other + routine("SELECT tools.h()"))).toEqual([])
  })

  it("closes the schema of a policy function refused for its form", () => {
    expect(
      calls(
        POLICY_FUNCTION({ shell: POLICY_SHELL.replace("STABLE", "VOLATILE") }) +
          READ_POLICY() +
          HELPER +
          routine(CALL)
      )
    ).toEqual([[W, "sets.h", "helper"]])
  })

  // Порада про SECURITY DEFINER відкрила б функцію політики, тож вона перша.
  it("names a policy function as such, also for an invoker trigger function", () => {
    expect(
      calls(
        BASE +
          HELPER +
          routine("BEGIN PERFORM sets.f(), sets.h(); RETURN NEW; END", {
            language: "plpgsql",
            returns: "trigger",
          })
      )
    ).toEqual([
      [W, "sets.f", "policy"],
      [W, "sets.h", "helper"],
    ])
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

  // Зв'язане ім'я схема вже не захищає: подання чи тригер виконує допоміжну
  // definer-функцію й для ролі без `USAGE`. Її тримає суддя definer-функцій,
  // який винятку для закритої схеми не робить.
  const DEFINER_HELPER = routine("SELECT d.id FROM public.docs d LIMIT 1", {
    name: "sets.h",
    returns: "uuid",
    options: `STABLE SECURITY DEFINER ${EMPTY_PATH}`,
  })
  const DOCS_CHECK = { checks: [{ name: "c", expression: "sets.h() <> id" }] }
  it.each<{ name: string; sql?: string; field?: Record<string, unknown> }>([
    { name: "called by nothing" },
    {
      name: "called by a view",
      sql: "CREATE VIEW public.v WITH (security_invoker = true) AS SELECT sets.h() AS id;\n",
    },
    {
      name: "called by a trigger",
      sql:
        routine("BEGIN RETURN NEW; END", {
          name: "public.t",
          language: "plpgsql",
          returns: "trigger",
          options: `VOLATILE ${EMPTY_PATH}`,
        }) +
        "CREATE TRIGGER t BEFORE INSERT ON public.docs FOR EACH ROW WHEN (NEW.id = sets.h()) EXECUTE FUNCTION public.t();\n",
    },
    { name: "called by CHECK of an adopted table", field: DOCS_CHECK },
    // Роль запиту кличе функцію зі своїми правами, а та — допоміжну.
    {
      name: "called by BEGIN ATOMIC of an invoker function",
      sql: `CREATE FUNCTION public.w() RETURNS uuid LANGUAGE sql STABLE ${EMPTY_PATH} BEGIN ATOMIC SELECT sets.h(); END;\n`,
    },
    {
      name: "called by the default of a parameter of an invoker function",
      sql: `CREATE FUNCTION public.w(p uuid DEFAULT sets.h()) RETURNS uuid LANGUAGE sql STABLE ${EMPTY_PATH} AS $$ SELECT p $$;\n`,
    },
  ])(
    "refuses a definer helper of the closed schema that PUBLIC may execute, $name",
    async ({ sql = "", field = {} }) => {
      const { diagnostics } = await compiled(
        DEFINER_HELPER + sql,
        editDocs((table) => Object.assign(table, field))
      )
      expect(
        errors(diagnostics).map((d) => [d.code, d.params?.function])
      ).toEqual([["sql.definer-caller-unchecked", "sets.h"]])
    }
  )

  it("warns of a view that reads past row level security through a helper of the closed schema", async () => {
    const { diagnostics } = await compiled(
      DEFINER_HELPER +
        "REVOKE EXECUTE ON FUNCTION sets.h() FROM PUBLIC;\n" +
        "CREATE VIEW public.v AS SELECT sets.h() AS id;\n" +
        "GRANT SELECT ON TABLE public.v TO simetra_user;\n"
    )
    expect(errors(diagnostics)).toEqual([])
    expect(
      diagnostics
        .filter((d) => d.code === "sql.definer-reads-rls")
        .map((d) => [d.params?.object, d.params?.tables])
    ).toEqual([["public.v", "public.docs"]])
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
