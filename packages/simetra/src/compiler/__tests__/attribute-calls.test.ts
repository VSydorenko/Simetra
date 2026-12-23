import { describe, expect, it } from "vitest"
import type { CompileResult } from "../index"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  withSql,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer, reportNoteBlock } from "./fixtures/posting-k3"
import { callableAsAttribute } from "../sql/attribute-names"
import { acceptDebt, uuid } from "./helpers"

/**
 * Запис `x.f` судиться так само, як виклик `f(x)`, у кожній формі, яку
 * Postgres зв'язує під час створення (`docs/architecture/application-sql.md`
 * «Виклики функцій платформи»).
 */

const FILE = "sql/public/probe.sql"
const TABLE_FILE = "custom-tables/Probe/Probe.meta.json"
const DECLARATIONS = "sql/public/probe.functions.json"

const base = () => {
  const block = reportNoteBlock()
  return withSql(
    policyDomain(
      writeRoles(),
      commandCoreLayer(),
      postingK3Layer(),
      block.layer
    ),
    block
  )
}

const table = (at: {
  column?: object
  table?: object
}): Record<string, string> => ({
  [TABLE_FILE]: JSON.stringify({
    id: uuid(98990),
    kind: "CustomTable",
    name: "Probe",
    physicalName: "probe",
    kindLabel: "probe",
    scope: "none",
    columns: [
      {
        id: uuid(98991),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
      {
        id: uuid(98992),
        name: "flag",
        physicalName: "flag",
        type: "Boolean",
        ...at.column,
      },
    ],
    primaryKey: { columns: ["id"] },
    ...at.table,
  }),
})

const inner = (body: string): Record<string, string> => ({
  [FILE]: `CREATE FUNCTION public.inner_fn(p uuid) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' ${body};\n`,
  [DECLARATIONS]: JSON.stringify({
    functions: [
      { id: uuid(98998), function: { name: "inner_fn" }, callers: [] },
    ],
  }),
})
const ID = "'00000000-0000-4000-8000-000000000001'::uuid"

/** Місце → файли з виразом; `x` — значення `uuid`, видиме у виразі. */
const PLACES: [
  place: string,
  x: string,
  files: (expression: string) => Record<string, string>,
][] = [
  [
    "a view",
    "i.id",
    (e) => ({
      [FILE]: `CREATE VIEW public.probe_v AS SELECT ${e} AS flag FROM public.task_report i;\n`,
    }),
  ],
  ["a BEGIN ATOMIC body", "p", (e) => inner(`BEGIN ATOMIC SELECT ${e}; END`)],
  ["a RETURN body", "p", (e) => inner(`RETURN ${e}`)],
  [
    "an argument default",
    ID,
    (e) => ({
      [FILE]: `CREATE FUNCTION public.probe_fn(p boolean DEFAULT (${e})) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS 'SELECT p';\n`,
    }),
  ],
  ["a column default", ID, (e) => table({ column: { default: `(${e})` } })],
  [
    "a table check",
    "id",
    (e) => table({ table: { checks: [{ name: "probe_c", expression: e }] } }),
  ],
  [
    "an index key",
    "id",
    (e) =>
      table({
        table: {
          indexes: [{ name: "probe_i", keys: [{ expression: `(${e})` }] }],
        },
      }),
  ],
]
const CALLEES: [schema: string, name: string][] = [
  ["public", "task_report_unpost_movements"],
  ["simetra", "rights_visible_users_of"],
]

const compiled = async (
  files: Record<string, string>
): Promise<CompileResult> => {
  const all = new Map(base())
  for (const [path, content] of Object.entries(files)) all.set(path, content)
  return compileRights(await acceptDebt(all))
}
const errors = ({ diagnostics }: CompileResult) =>
  diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [
      d.code,
      d.file,
      d.pointer,
      d.params?.function ?? d.params?.call,
    ])

describe("x.f is judged as the call f(x)", () => {
  it.each(
    PLACES.flatMap(([place, x, files]) =>
      CALLEES.map(
        ([schema, name]) =>
          [place, `${schema}.${name}`, x, name, files] as const
      )
    )
  )("%s: %s", async (_place, qualified, x, name, files) => {
    const direct = errors(await compiled(files(`${qualified}(${x}) IS NULL`)))
    const attribute = errors(await compiled(files(`(${x}).${name} IS NULL`)))
    expect(direct).toHaveLength(1)
    expect(direct[0]![3]).toBe(qualified)
    expect(attribute).toEqual(direct)
  })

  // Перелік — з самої моделі: нова згенерована функція потрапляє сюди сама.
  // Групи нарізно: прямий виклик функції платформи спиняє компіляцію раніше, ніж
  // судяться згенеровані.
  it.each([
    ["the platform", true, "simetra.rights_visible_users_of"],
    ["the application", false, "public.task_report_task_hours_movements"],
  ])(
    "a view gives every generated function of %s the same verdict in both forms",
    async (_group, platform, sample) => {
      const { model } = await compileRights(base())
      const names = model!.sqlUnits
        .filter(
          (u) =>
            u.generator !== undefined &&
            ["function", "movementQuery"].includes(u.class) &&
            (u.schema === "simetra") === platform &&
            callableAsAttribute(u)
        )
        .map((u) => [u.schema, u.name] as const)
      const view = async (
        expression: (schema: string, name: string) => string
      ) =>
        errors(
          await compiled({
            [FILE]: names
              .map(
                ([schema, name], i) =>
                  `CREATE VIEW public.probe_${i} AS SELECT ${expression(schema, name)} IS NULL AS flag FROM public.task_report i;`
              )
              .join("\n"),
          })
        )
          .map(([code, , , callee]) => `${String(code)} ${String(callee)}`)
          .sort()
      const direct = await view((schema, name) => `${schema}.${name}(i.id)`)
      expect(direct).toContain(`sql.platform-function-call ${sample}`)
      expect(await view((_, name) => `(i.id).${name}`)).toEqual(direct)
    }
  )

  it.each(PLACES)(
    "%s: a column no function is named after is clean",
    async (_place, x, files) => {
      expect(
        errors(await compiled(files(`(${x}).plain_column IS NULL`)))
      ).toEqual([])
    }
  )

  it.each([
    // Кілька обов'язкових параметрів чи жодного: запис `x.f` нею не буває.
    ["a function with several required parameters", "task_report_save"],
    ["a function without parameters", "command_current"],
    // Функцію членства SQL застосунку кличе й прямо.
    ["a generated function that only reads", "org_member_my_member"],
  ])("clean: a view column named like %s", async (_, name) => {
    const view = `CREATE VIEW public.probe_v AS SELECT i.${name} FROM (SELECT 1 AS ${name}) i;\n`
    expect(errors(await compiled({ [FILE]: view }))).toEqual([])
  })

  it("a column with the name of such a function is refused, and the hint names the way out", async () => {
    const { diagnostics } = await compiled({
      [FILE]:
        "CREATE VIEW public.probe_v AS SELECT i.rights_visible_users_of FROM (SELECT 1 AS rights_visible_users_of) i;\n",
    })
    const [refusal] = diagnostics.filter((d) => d.severity === "error")
    expect(refusal!.code).toBe("sql.platform-function-call")
    expect(refusal!.params?.attribute).toBe("rights_visible_users_of")
    expect(refusal!.hint).toContain("rename it or its alias")
  })

  // За абеткою `a_fn` стояла б першою: порядок тримає лише ребро.
  it("a function called as x.f is created before its caller", async () => {
    const { model } = await compiled({
      [FILE]: `CREATE FUNCTION public.a_fn(p uuid) RETURNS boolean LANGUAGE sql STABLE BEGIN ATOMIC SELECT (p).z_fn; END;
CREATE FUNCTION public.z_fn(p uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS 'SELECT p IS NULL';
`,
    })
    const at = (identity: string) =>
      model!.creationOrder.findIndex(
        (n) => n.type === "unit" && n.identity === identity
      )
    expect(at("function:public.z_fn(uuid)")).toBeGreaterThanOrEqual(0)
    expect(at("function:public.a_fn(uuid)")).toBeGreaterThan(
      at("function:public.z_fn(uuid)")
    )
  })

  it("a column named like a function over the same view makes no cycle", async () => {
    const result = await compiled({
      [FILE]: `CREATE VIEW public.a_view AS SELECT i.z_fn FROM (SELECT 1 AS z_fn) i;
CREATE FUNCTION public.z_fn(p uuid) RETURNS bigint LANGUAGE sql STABLE SET search_path = '' AS 'SELECT count(*) FROM public.a_view';
`,
    })
    expect(errors(result)).toEqual([])
  })
})

describe("x.f is judged as the call of a builtin", () => {
  const TEXT = "'SELECT 1'::text"
  const body = (language: string, expression: string) => ({
    [FILE]: `CREATE FUNCTION public.probe_fn() RETURNS boolean LANGUAGE ${language} VOLATILE SET search_path = '' AS $$ ${
      language === "sql"
        ? `SELECT ${expression}`
        : `BEGIN RETURN ${expression}; END`
    } $$;\n`,
  })
  // Значення не залежить від місця: вбудована `pg_catalog` видима скрізь.
  const EVERYWHERE: [string, (e: string) => Record<string, string>][] = [
    ...PLACES.map(
      ([place, , files]) => [place, files] as [string, typeof files]
    ),
    ["a text body in SQL", (e) => body("sql", e)],
    ["a text body in plpgsql", (e) => body("plpgsql", e)],
    [
      "a policy",
      (e) => ({
        ...table({ table: { rowLevelSecurity: "enabled" } }),
        [FILE]: `CREATE POLICY probe_p ON public.probe FOR SELECT TO simetra_user USING (${e});\n`,
      }),
    ],
    ["a movement query", (e) => movementQuery(`${e}`)],
  ]

  it.each(EVERYWHERE)("%s", async (_place, files) => {
    const direct = errors(await compiled(files(`ts_stat(${TEXT}) IS NULL`)))
    expect(direct).toHaveLength(1)
    expect(errors(await compiled(files(`(${TEXT}).ts_stat IS NULL`)))).toEqual(
      direct
    )
    expect(errors(await compiled(files(`(${TEXT}).lower IS NULL`)))).toEqual([])
  })

  // `NEW` і `OLD` — рядок лише у функції тригера; деінде це звичайні назви.
  it.each(["new", "old"])("an alias named %s", async (alias) => {
    const from = `FROM unnest(ARRAY[1.0::float8]) ${alias}`
    const view = errors(
      await compiled({
        [FILE]: `CREATE VIEW public.probe_v AS SELECT ${alias}.pg_sleep IS NULL AS flag ${from};\n`,
      })
    )
    expect(view).toEqual([
      ["sql.expression-call-not-allowed", FILE, "", "pg_sleep"],
    ])
    const query = errors(
      await compiled(
        movementQuery(`EXISTS (SELECT ${alias}.age IS NULL ${from})`)
      )
    )
    expect(query.map(([code]) => code)).toEqual(["sql.head-not-allowed"])
  })

  it.each(["sql", "plpgsql"])(
    "a session builtin in a text body in %s",
    async (language) => {
      const direct = errors(
        await compiled(body(language, "pg_advisory_lock(1::bigint) IS NULL"))
      )
      expect(direct[0]![0]).toBe("sql.function-body-session-builtin")
      expect(
        errors(
          await compiled(body(language, "(1::bigint).pg_advisory_lock IS NULL"))
        )
      ).toEqual(direct)
    }
  )
})

const REPORT_FILE = "documents/TaskReport/TaskReport.meta.json"
/** Запит рухів регістра `ReportNote`; `condition` — умова `WHERE`. */
function movementQuery(
  condition: string,
  from = "public.task_report d"
): Record<string, string> {
  return {
    "documents/TaskReport/TaskReport.sql": `-- @movements ReportNote
SELECT 'x'::text AS note FROM ${from} WHERE d.id = p_document_id AND ${condition} ORDER BY 1
-- @end
`,
  }
}

describe("x.f in a movement query: a column of a table of the query wins", () => {
  /** Документ з реквізитами `names`. */
  const withFields = async (
    names: readonly string[],
    files: Record<string, string>
  ) => {
    const all = new Map(base())
    const meta = JSON.parse(all.get(REPORT_FILE)!) as { attributes?: object[] }
    all.set(
      REPORT_FILE,
      JSON.stringify({
        ...meta,
        attributes: [
          ...(meta.attributes ?? []),
          ...names.map((name, i) => ({
            id: uuid(98900 + i),
            name: name.replace(/_(.)/g, (_, c: string) => c.toUpperCase()),
            physicalName: name,
            type: "Integer",
          })),
        ],
      })
    )
    for (const [path, content] of Object.entries(files)) all.set(path, content)
    const { diagnostics } = await compileRights(await acceptDebt(all))
    return diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => [d.code, d.params?.construct, d.params?.detail])
  }
  const refused = (name: string, construct = "call") => [
    ["sql.head-not-allowed", construct, name],
  ]

  it("the fields money and age of the document are read as columns", async () => {
    expect(
      await withFields(
        ["money", "age"],
        movementQuery("d.money > 0 AND d.age > 0")
      )
    ).toEqual([])
  })

  it.each([
    ["no table of the query has the column", [], "d.date.age IS NULL", "age"],
    // Імена, які відмовляють і вирази, і VOLATILE — колонка не рятує.
    [
      "a name refused everywhere",
      ["pg_relation_filepath"],
      "d.pg_relation_filepath > 0",
      "pg_relation_filepath",
    ],
    [
      "a volatile builtin",
      ["pg_advisory_xact_lock"],
      "d.pg_advisory_xact_lock > 0",
      "pg_advisory_xact_lock",
    ],
  ] as const)("refused: %s", async (_name, fields, condition, name) => {
    expect(await withFields(fields, movementQuery(condition))).toEqual(
      refused(name)
    )
  })

  it("a column of a subquery is refused, and the hint names the alias", async () => {
    const files = new Map(base())
    for (const [path, content] of Object.entries(
      movementQuery("d.age > 0", "(SELECT p_document_id AS id, 1 AS age) d")
    ))
      files.set(path, content)
    const { diagnostics } = await compileRights(files)
    const [refusal] = diagnostics.filter((d) => d.severity === "error")
    expect(refusal!.params?.detail).toBe("age")
    expect(refusal!.hint).toContain("its alias")
  })

  it("a cast to a reg type as x.f is refused like the cast", async () => {
    const direct = await withFields(
      [],
      movementQuery("'x'::text::regrole IS NULL")
    )
    expect(direct).toEqual(refused("::regrole"))
    expect(
      await withFields([], movementQuery("('x'::text).regrole IS NULL"))
    ).toEqual(direct)
  })

  it("a setting read as x.f is refused like a hidden name", async () => {
    expect(
      await withFields(
        [],
        movementQuery("('role'::text).current_setting IS NULL")
      )
    ).toEqual(refused("current_setting", "setting"))
  })
})
