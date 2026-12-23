import { beforeAll, describe, expect, it } from "vitest"
import type { PhysicalTable } from "simetra/model"
import { isRepairError, repairKeys } from "../diagnostics"
import type { PlatformFormSource } from "../sql/closed-forms"
import { HEAD_BUILTINS } from "../sql/head-builtins"
import { pinnedSettingsClause } from "../sql/head-settings"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import {
  checkPolicyFunctionHeads,
  policyFunctions,
  type PolicyFunctionsInput,
} from "../sql/policy-functions"
import { readSqlUnits } from "../sql/units"
import { compile } from "simetra/compiler"
import {
  DOCS_GRANT,
  POLICY_DEBT,
  POLICY_FUNCTION,
  POLICY_SQL,
  READ_POLICY,
  policyFiles,
} from "./fixtures/policy-function"
import { rightsFiles } from "./fixtures/rights"
import { acceptDebt, catalog, customTable, uuid } from "./helpers"

let parse: SqlParser
let plpgsql: PlpgsqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
  plpgsql = await loadPlpgsqlParser()
})

/** FK знімка: колонки таблиці → колонки таблиці `public.<table>`. */
type Fk = [columns: string[], table: string, references: string[]]

/** Прийнята таблиця знімка: колонки `uuid`, якщо тип не названо. */
function table(
  name: string,
  columns: readonly (string | [string, string])[],
  rowLevelSecurity: PhysicalTable["rowLevelSecurity"] = "off",
  schema = "public",
  foreignKeys: readonly Fk[] = []
): PhysicalTable {
  const cols = columns.map((c): [string, string] =>
    typeof c === "string" ? [c, "uuid"] : c
  )
  return {
    schema,
    name,
    origin: { objectId: `00000000-0000-4000-8000-${name.padStart(12, "0")}` },
    rowLevelSecurity,
    columns: cols.map(([n, type]) => ({
      name: n,
      type,
      notNull: true,
      origin: {},
    })),
    primaryKey: { name: `${name}_pkey`, columns: [cols[0]![0]] },
    uniques: [],
    checks: [],
    foreignKeys: foreignKeys.map(([fkColumns, target, references], i) => ({
      name: `${name}_fk${i}`,
      columns: fkColumns,
      references: { schema: "public", table: target, columns: references },
      onDelete: "noAction",
      onUpdate: "noAction",
      deferrable: "no",
    })),
    indexes: [],
  }
}

function uniqueIndex(
  name: string,
  columns: readonly string[],
  where?: string
): PhysicalTable["indexes"][number] {
  return {
    name,
    unique: true,
    method: "btree",
    keys: columns.map((column) => ({ column })),
    include: [],
    ...(where === undefined ? {} : { where }),
    nullsNotDistinct: false,
  }
}

function withoutKey(source: PhysicalTable): PhysicalTable {
  const keyless = { ...source }
  delete keyless.primaryKey
  return keyless
}

/** `docs` — корінь; `items` — з носіями посилання; решта — інші форми ключа. */
const TABLES = [
  table("docs", ["id", "team_id", "owner_id", ["status", "text"]], "enabled"),
  table("members", ["id", "team_id", "user_id"]),
  table("items", ["id", "doc_id", "parent_id"], "enabled", "public", [
    [["doc_id"], "docs", ["id"]],
    [["parent_id"], "items", ["id"]],
  ]),
  // Ключ, що водночас FK на `docs`.
  table("doc_meta", ["id"], "enabled", "public", [[["id"], "docs", ["id"]]]),
  // Тип ключа називає домен чи сире ім'я каталогу: текст типу — не `uuid`.
  table("domain_keys", [["id", "public.row_id"], "doc_id"], "enabled"),
  table("raw_keys", [["id", '"UUID"'], "doc_id"], "enabled"),
  table("catalog_keys", [["id", "pg_catalog.uuid"], "doc_id"], "enabled"),
  // Складений ключ: `tenant_id` — посилання, `id` називає рядок.
  {
    ...table("cards", ["tenant_id", "id"], "enabled", "public", [
      [["tenant_id"], "docs", ["id"]],
    ]),
    primaryKey: { name: "cards_pkey", columns: ["tenant_id", "id"] },
  },
  // Таблиця-зв'язка: кожна частина ключа — посилання, одна — у складеному FK.
  {
    ...table("pairs", ["doc_id", "team_id", "kind_id"], "enabled", "public", [
      [["doc_id"], "docs", ["id"]],
      [["team_id", "kind_id"], "docs", ["team_id", "id"]],
    ]),
    primaryKey: { name: "pairs_pkey", columns: ["doc_id", "team_id"] },
  },
  // Таблиця 1:1: пара — і ключ, і складене посилання на батька.
  {
    ...table("details", ["team_id", "id"], "enabled", "public", [
      [["team_id", "id"], "docs", ["team_id", "id"]],
    ]),
    primaryKey: { name: "details_pkey", columns: ["team_id", "id"] },
  },
  // Одноколонкова унікальність називає рядок так само, як ключ.
  {
    ...table(
      "uniques",
      ["id", "code_id", "slug_id", "doc_id", "part_id", "pair_a", "pair_b"],
      "enabled",
      "public",
      [[["doc_id"], "docs", ["id"]]]
    ),
    uniques: [
      { name: "u_code", columns: ["code_id"], nullsNotDistinct: false },
      { name: "u_doc", columns: ["doc_id"], nullsNotDistinct: false },
      {
        name: "u_pair",
        columns: ["pair_a", "pair_b"],
        nullsNotDistinct: false,
      },
    ],
    indexes: [
      uniqueIndex("u_slug", ["slug_id"]),
      uniqueIndex("u_part", ["part_id"], "part_id IS NOT NULL"),
      uniqueIndex("u_pair_index", ["pair_a", "pair_b"]),
      { ...uniqueIndex("plain", ["pair_b"]), unique: false },
    ],
  },
  withoutKey(
    table("keyless", ["row_id", "doc_id"], "enabled", "public", [
      [["doc_id"], "docs", ["id"]],
    ])
  ),
]

/** Налаштування сесії, які корінь голови фіксує в оболонці (`sql.head-settings`). */
const PINNED = pinnedSettingsClause()
const SHELL = `STABLE SECURITY DEFINER SET search_path = '' ${PINNED}`
const JOIN = "FROM public.docs d JOIN public.members m ON m.team_id = d.team_id"
const ACTOR = "m.user_id = (SELECT simetra.current_user_id())"

/** Функція `sets.f` у формі функції політики, якщо не перевизначено. */
function fn(
  body = `SELECT d.id ${JOIN} WHERE ${ACTOR}`,
  {
    name = "sets.f",
    args = "",
    returns = "SETOF uuid",
    language = "sql",
    shell = SHELL,
  }: {
    name?: string
    args?: string
    returns?: string
    language?: string
    shell?: string
  } = {}
): string {
  return `CREATE FUNCTION ${name}(${args}) RETURNS ${returns} LANGUAGE ${language} ${shell} AS $$ ${body} $$;\n`
}

/** Тіло з додатковими кон'юнктами після прив'язки до актора. */
const where = (...extra: string[]) =>
  fn(`SELECT d.id ${JOIN} WHERE ${[ACTOR, ...extra].join(" AND ")}`)

const policy = (
  using = "id IN (SELECT sets.f())",
  { name = "docs_read", on = "docs", cmd = "SELECT", to = "simetra_user" } = {}
) =>
  `CREATE POLICY ${name} ON public.${on} FOR ${cmd} TO ${to} USING (${using});\n`

const POLICY = policy()

type Options = Partial<
  Pick<PolicyFunctionsInput, "forms" | "declared" | "kindTables">
>

function input(sql: string, options: Options = {}): PolicyFunctionsInput {
  const read = readSqlUnits(
    [{ file: "sql/public/debt.sql", text: sql, schema: "public" }],
    parse,
    []
  )
  expect(read.diagnostics).toEqual([])
  return {
    units: read.units,
    tables: TABLES,
    forms: [],
    declared: [],
    kindTables: { bySchema: new Map() },
    parse,
    ...options,
  }
}

/** Діагностики як [функція, причина, решта причин]. */
function judged(sql: string, options?: Options) {
  const result = policyFunctions(input(sql, options))
  return {
    diagnostics: result.diagnostics.map((d) => [
      d.code,
      `${d.params?.schema}.${d.params?.name}`,
      d.params?.reason,
      d.params?.detail,
    ]),
    functions: result.functions.map((f) => ({
      function: `${f.function.schema}.${f.function.name}`,
      callers: f.callers.map((c) => c.identity),
      purposes: f.purposes,
      externalRoles: f.externalRoles,
    })),
  }
}

const refused = (reason: string, detail?: string) => ({
  diagnostics: [["sql.policy-helper-correlated", "sets.f", reason, detail]],
  functions: [],
})

const accepted = ({
  callers = ["docs.docs_read"],
  purposes = ["user"],
  externalRoles = [] as string[],
} = {}) => ({
  diagnostics: [],
  functions: [
    {
      function: "sets.f",
      callers: callers.map((c) => `policy:public.${c}`),
      purposes,
      externalRoles,
    },
  ],
})

const DIMENSION: PlatformFormSource[] = [
  { function: { schema: "sets", name: "f" }, form: "dimension" },
]

describe("policyFunctions: the form", () => {
  // Кожна причина §5.8 — свій рядок; мутація перевірки причини лишає
  // функцію формою, і рядок червоніє.
  it.each<{ name: string; sql: string; reason: string; detail?: string }>([
    {
      name: "a parameter",
      sql:
        fn(undefined, { args: "p uuid" }) +
        policy("id IN (SELECT sets.f(team_id))"),
      reason: "parameters",
    },
    // Запис атрибута — виклик `f(docs)`: пропущена функція лишилася б без суду.
    {
      name: "a call written as an attribute",
      sql:
        fn(undefined, { args: "d public.docs" }) +
        policy("EXISTS (SELECT 1 WHERE docs.f IS NOT NULL)"),
      reason: "parameters",
    },
    {
      name: "a call inside a chain of attributes, with a DEFAULT parameter",
      sql:
        fn(undefined, { args: "d public.docs, n int DEFAULT 1" }) +
        policy("(docs).f[1] IS NOT NULL"),
      reason: "parameters",
    },
    {
      name: "plpgsql",
      sql:
        fn(`BEGIN RETURN QUERY SELECT d.id ${JOIN} WHERE ${ACTOR}; END`, {
          language: "plpgsql",
        }) + POLICY,
      reason: "language",
    },
    {
      name: "VOLATILE",
      sql:
        fn(undefined, { shell: SHELL.replace("STABLE", "VOLATILE") }) + POLICY,
      reason: "volatility",
    },
    {
      name: "boolean",
      sql: fn(undefined, { returns: "boolean" }) + POLICY,
      reason: "returns",
    },
    {
      name: "one uuid instead of a set",
      sql: fn(undefined, { returns: "uuid" }) + POLICY,
      reason: "returns",
    },
    {
      name: "several reasons in the order of the spec",
      sql:
        fn(undefined, {
          args: "p uuid",
          shell: SHELL.replace("STABLE", "VOLATILE"),
        }) +
        policy("id IN (SELECT sets.f(team_id))", { cmd: "ALL", to: "PUBLIC" }) +
        "GRANT USAGE ON SCHEMA sets TO simetra_user;\n",
      reason: "parameters",
      detail:
        "volatility, openSchema (grant:grant:schema:sets:simetra_user:usage), checkOwnKey, policyRoles",
    },
  ])("refuses $name", ({ sql, reason, detail }) => {
    expect(judged(sql)).toEqual(refused(reason, detail))
  })

  // ADR-0194: доказів нешкідливості прямого виклику немає — зміст функції й
  // `USING`, межі таблиці та її гранти судить лише автор.
  it.each<{ name: string; sql: string; callers?: string[] }>([
    { name: "a set atom over the key in USING", sql: fn() + POLICY },
    {
      name: "a body that is not bound to the actor and returns another key",
      sql: fn("SELECT m.user_id FROM public.members m") + POLICY,
    },
    {
      name: "any expression in USING",
      sql:
        fn() +
        policy(
          "status = 'open' AND EXISTS (SELECT 1 FROM sets.f() k WHERE k = id)"
        ),
    },
    {
      name: "a RESTRICTIVE bound the body does not repeat",
      sql:
        fn() +
        POLICY +
        "CREATE POLICY lim ON public.docs AS RESTRICTIVE FOR SELECT TO simetra_user USING (status = 'open');\n",
    },
    {
      name: "policies on tables with nothing in common",
      sql: fn() + POLICY + policy(undefined, { name: "m_read", on: "members" }),
      callers: ["docs.docs_read", "members.m_read"],
    },
  ])("accepts $name", ({ sql, callers }) => {
    expect(judged(sql)).toEqual(accepted({ callers }))
  })
})

describe("policyFunctions: the roles in TO", () => {
  it.each<{
    to: string
    purposes?: string[]
    externalRoles?: string[]
  }>([
    { to: "simetra_user, simetra_command", purposes: ["user", "command"] },
    { to: "simetra_user, app_bridge", externalRoles: ["app_bridge"] },
    { to: "app_bridge", purposes: [], externalRoles: ["app_bridge"] },
  ])("derives EXECUTE for $to", ({ to, purposes, externalRoles }) => {
    expect(judged(fn() + policy(undefined, { to }))).toEqual(
      accepted({ purposes, externalRoles })
    )
  })

  // `EXECUTE` однієї функції — об'єднання `TO` усіх її політик.
  const second = (to: string) =>
    policy("team_id IN (SELECT sets.f())", { name: "docs_team", to })

  it("unites the roles of every calling policy", () => {
    expect(
      judged(fn() + POLICY + second("simetra_command, app_bridge"))
    ).toEqual(
      accepted({
        callers: ["docs.docs_read", "docs.docs_team"],
        purposes: ["user", "command"],
        externalRoles: ["app_bridge"],
      })
    )
  })

  it("refuses an unfit role of the second calling policy", () => {
    expect(judged(fn() + POLICY + second("simetra_anon"))).toEqual(
      refused("policyRoles")
    )
  })

  it.each([
    "PUBLIC",
    "CURRENT_USER",
    "simetra_user, simetra_anon",
    "simetra_user, simetra_signal_consumer",
    "simetra_user, simetra_owner",
    "simetra_user, pg_monitor",
  ])("refuses TO %s", (to) => {
    expect(judged(fn() + policy(undefined, { to }))).toEqual(
      refused("policyRoles")
    )
  })
})

// Ефективна перевірка нового рядка: `WITH CHECK`, а для `ALL`/`UPDATE` без
// нього — `USING` (спека декларацій функцій §5.8).
describe("policyFunctions: checkOwnKey", () => {
  const rule = (on: string, cmd: string, clauses: string) =>
    `CREATE POLICY p ON public.${on} FOR ${cmd} TO simetra_user ${clauses};\n`
  const KEY = "id IN (SELECT sets.f())"
  const CARRIER = "doc_id IN (SELECT sets.f())"

  it.each<{ name: string; on?: string; cmd?: string; clauses: string }>([
    { name: "INSERT WITH CHECK", clauses: `WITH CHECK (${KEY})` },
    {
      name: "FOR ALL without WITH CHECK",
      cmd: "ALL",
      clauses: `USING (${KEY})`,
    },
    {
      name: "FOR UPDATE without WITH CHECK",
      cmd: "UPDATE",
      clauses: `USING (${KEY})`,
    },
    {
      name: "AND in FOR ALL without WITH CHECK",
      cmd: "ALL",
      clauses: `USING (doc_id IS NOT NULL AND ${KEY})`,
    },
    { name: "AND", clauses: `WITH CHECK (doc_id IS NOT NULL AND ${KEY})` },
    {
      name: "OR beside a proven atom",
      clauses: `WITH CHECK (${CARRIER} OR ${KEY})`,
    },
    { name: "NOT", clauses: `WITH CHECK (NOT (${KEY}))` },
    { name: "IS TRUE", clauses: `WITH CHECK ((${KEY}) IS TRUE)` },
    {
      name: "nested AND, NOT and IS TRUE",
      clauses: `WITH CHECK (doc_id IS NOT NULL AND NOT ((${KEY}) IS TRUE))`,
    },
    {
      name: "CASE",
      clauses: `WITH CHECK (CASE WHEN ${KEY} THEN true ELSE false END)`,
    },
    {
      name: "the key qualified by the table",
      clauses: "WITH CHECK (items.id IN (SELECT sets.f()))",
    },
    {
      name: "the key qualified by the schema",
      clauses: "WITH CHECK (public.items.id IN (SELECT sets.f()))",
    },
    {
      name: "= ANY (ARRAY(...)) over the key",
      clauses: "WITH CHECK (id = ANY (ARRAY(SELECT sets.f())))",
    },
    {
      name: "a key that is also a foreign key",
      on: "doc_meta",
      clauses: `WITH CHECK (${KEY})`,
    },
    {
      name: "a key of a domain type",
      on: "domain_keys",
      clauses: "WITH CHECK (id IN (SELECT sets.f()))",
    },
    {
      name: "a key of a raw type",
      on: "raw_keys",
      clauses: "WITH CHECK (id IN (SELECT sets.f()))",
    },
    {
      name: "a key of a qualified catalog type",
      on: "catalog_keys",
      clauses: "WITH CHECK (id IN (SELECT sets.f()))",
    },
    {
      name: "a part of a composite key that is no reference",
      on: "cards",
      clauses: "WITH CHECK (id IN (SELECT sets.f()))",
    },
    {
      name: "a unique column",
      on: "uniques",
      clauses: "WITH CHECK (code_id IN (SELECT sets.f()))",
    },
    {
      name: "a column of a full unique index",
      on: "uniques",
      clauses: "WITH CHECK (slug_id IN (SELECT sets.f()))",
    },
    {
      name: "a column of a table without a primary key",
      on: "keyless",
      clauses: "WITH CHECK (row_id IN (SELECT sets.f()))",
    },
    // Нерозпізнана форма: ключ видно не завжди, тож відмова без його пошуку.
    {
      name: "EXISTS over the function",
      clauses:
        "WITH CHECK (EXISTS (SELECT 1 FROM sets.f() k WHERE k = items.id))",
    },
    {
      name: "an atom inside a subquery that returns to the key",
      clauses:
        "WITH CHECK (EXISTS (SELECT 1 FROM public.items x WHERE doc_id IN (SELECT sets.f()) AND x.id = items.id))",
    },
    {
      name: "a cast of another column",
      clauses: "WITH CHECK (doc_id::uuid IN (SELECT sets.f()))",
    },
    {
      name: "a call without the schema",
      clauses: "WITH CHECK (doc_id IN (SELECT f()))",
    },
    {
      name: "an atom that filters the set",
      clauses: "WITH CHECK (doc_id IN (SELECT sets.f() OFFSET 1))",
    },
    {
      name: "a column of another table",
      clauses: "WITH CHECK (docs.doc_id IN (SELECT sets.f()))",
    },
    {
      name: "an unknown column",
      clauses: "WITH CHECK (nope IN (SELECT sets.f()))",
    },
  ])("refuses $name", ({ on = "items", cmd = "INSERT", clauses }) => {
    expect(judged(fn() + rule(on, cmd, clauses))).toEqual(
      refused("checkOwnKey")
    )
  })

  it.each<{ name: string; on?: string; cmd?: string; clauses: string }>([
    { name: "an atom over a reference", clauses: `WITH CHECK (${CARRIER})` },
    {
      name: "the reference qualified by the table, as an array",
      clauses: "WITH CHECK (items.doc_id = ANY (ARRAY(SELECT sets.f())))",
    },
    {
      name: "the reference qualified by the schema",
      clauses: "WITH CHECK (public.items.doc_id IN (SELECT sets.f() AS f))",
    },
    {
      name: "an atom over a self-reference beside the key",
      clauses: "WITH CHECK (parent_id IN (SELECT sets.f()) AND id IS NOT NULL)",
    },
    {
      name: "a proven atom under NOT and IS TRUE",
      clauses: `WITH CHECK (NOT ((${CARRIER}) IS TRUE))`,
    },
    {
      name: "a reference in a composite key",
      on: "cards",
      clauses: "WITH CHECK (tenant_id IN (SELECT sets.f()))",
    },
    {
      name: "a reference in the key of a link table",
      on: "pairs",
      clauses: "WITH CHECK (doc_id IN (SELECT sets.f()))",
    },
    {
      name: "a part of a composite reference in the key of a link table",
      on: "pairs",
      clauses: "WITH CHECK (team_id IN (SELECT sets.f()))",
    },
    {
      name: "the id of a 1:1 table with a composite reference",
      on: "details",
      clauses: "WITH CHECK (id IN (SELECT sets.f()))",
    },
    {
      name: "the team of a 1:1 table with a composite reference",
      on: "details",
      clauses: "WITH CHECK (team_id IN (SELECT sets.f()))",
    },
    {
      name: "a unique reference",
      on: "uniques",
      clauses: "WITH CHECK (doc_id IN (SELECT sets.f()))",
    },
    {
      name: "a column of a partial unique index",
      on: "uniques",
      clauses: "WITH CHECK (part_id IN (SELECT sets.f()))",
    },
    {
      name: "a column of a composite uniqueness",
      on: "uniques",
      clauses: "WITH CHECK (pair_a IN (SELECT sets.f()))",
    },
    {
      name: "a column of an index that is not unique",
      on: "uniques",
      clauses: "WITH CHECK (pair_b IN (SELECT sets.f()))",
    },
    {
      name: "a reference in a table without a primary key",
      on: "keyless",
      clauses: "WITH CHECK (doc_id IN (SELECT sets.f()))",
    },
    {
      name: "the key in USING beside a WITH CHECK without the function",
      cmd: "ALL",
      clauses: `USING (${KEY}) WITH CHECK (doc_id IS NOT NULL)`,
    },
    {
      name: "the key in FOR DELETE",
      cmd: "DELETE",
      clauses: `USING (${KEY})`,
    },
  ])("accepts $name", ({ on = "items", cmd = "INSERT", clauses }) => {
    expect(judged(fn() + rule(on, cmd, clauses))).toEqual(
      accepted({ callers: [`${on}.p`] })
    )
  })

  it("refuses only the function called over the key", () => {
    const { diagnostics, functions } = judged(
      fn() +
        fn(undefined, { name: "sets.g" }) +
        rule(
          "items",
          "INSERT",
          `WITH CHECK (${CARRIER} OR id IN (SELECT sets.g()))`
        )
    )
    expect(diagnostics).toEqual([
      ["sql.policy-helper-correlated", "sets.g", "checkOwnKey", undefined],
    ])
    expect(functions.map((f) => f.function)).toEqual(["sets.f"])
  })
})

// Закрита схема (ADR-0194, рішення 2). Кожен рядок додає до прийнятої бази
// рівно одну обставину.
describe("policyFunctions: the closed schema", () => {
  const BASE = fn() + POLICY
  const HELPER =
    "CREATE FUNCTION sets.h() RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT NULL::uuid $$;\n"
  const declaredHelper = (callers: ("user" | "command")[]): Options => ({
    declared: [
      {
        declaration: { id: "", function: { name: "h" }, callers },
        file: "",
        pointer: "",
        unit: input(HELPER).units[0]!,
        key: { schema: "sets", name: "h" },
      },
    ],
  })

  it.each<{
    name: string
    sql?: string
    options?: () => Options
    openedBy: string
  }>([
    {
      name: "a grant of USAGE",
      sql: "GRANT USAGE ON SCHEMA sets TO simetra_user;",
      openedBy: "grant:grant:schema:sets:simetra_user:usage",
    },
    {
      name: "a grant of ALL to an external role",
      sql: "GRANT ALL ON SCHEMA sets TO app_bridge;",
      openedBy: "grant:grant:schema:sets:app_bridge:all",
    },
    {
      name: "a grant of USAGE to PUBLIC on several schemas",
      sql: "GRANT USAGE ON SCHEMA app, sets TO PUBLIC;",
      openedBy: "grant:grant:schema:app,sets:public:usage",
    },
    {
      name: "a granted and revoked USAGE",
      sql: "GRANT USAGE ON SCHEMA sets TO simetra_user;\nREVOKE USAGE ON SCHEMA sets FROM simetra_user;",
      openedBy: "grant:grant:schema:sets:simetra_user:usage",
    },
    {
      name: "default privileges on schemas",
      sql: "ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO simetra_user;",
      openedBy: "defaultPrivileges:::schema:grant:simetra_user:usage",
    },
    {
      name: "a grant on a table or a view",
      sql: "GRANT SELECT ON TABLE sets.v TO simetra_user;",
      openedBy: "grant:grant:table:sets.v:simetra_user:select",
    },
    {
      name: "a grant on a sequence",
      sql: "GRANT USAGE ON SEQUENCE sets.s TO simetra_command;",
      openedBy: "grant:grant:sequence:sets.s:simetra_command:usage",
    },
    {
      name: "a grant on a type",
      sql: "GRANT USAGE ON TYPE sets.mood TO simetra_user;",
      openedBy: "grant:grant:type:sets.mood:simetra_user:usage",
    },
    {
      name: "a grant on a neighbour function",
      sql: `${HELPER}GRANT EXECUTE ON FUNCTION sets.h() TO simetra_user;`,
      openedBy: "grant:grant:function:sets.h():simetra_user:execute",
    },
    {
      name: "a function declared with a caller",
      sql: HELPER,
      options: () => declaredHelper(["user"]),
      openedBy: "function:sets.h()",
    },
    {
      name: "the set function of a scope kind",
      options: () => ({
        forms: [
          { function: { schema: "sets", name: "orgs" }, form: "setFunction" },
        ],
      }),
      openedBy: "function:sets.orgs()",
    },
    // Ролі з `EXECUTE` вони не мають, але їх кличе згенерований SQL.
    {
      name: "the values function of a dimension",
      options: () => ({
        forms: [
          { function: { schema: "sets", name: "dims" }, form: "dimension" },
        ],
      }),
      openedBy: "function:sets.dims()",
    },
    {
      name: "the handler of a subscription",
      options: () => ({
        forms: [
          {
            function: { schema: "sets", name: "handler" },
            form: "subscriptionHandler",
          },
        ],
      }),
      openedBy: "function:sets.handler()",
    },
    {
      name: "a table of a kind",
      options: () => ({
        kindTables: { bySchema: new Map([["sets", ["sets.item"]]]) },
      }),
      openedBy: "table:sets.item",
    },
  ])("$name opens the schema", ({ sql = "", options, openedBy }) => {
    expect(judged(BASE + sql, options?.())).toEqual(
      refused("openSchema", openedBy)
    )
  })

  it.each<{ name: string; sql?: string; options?: () => Options }>([
    {
      name: "CREATE on the schema",
      sql: "GRANT CREATE ON SCHEMA sets TO simetra_user;",
    },
    {
      name: "a grant to the owner",
      sql: "GRANT USAGE ON SCHEMA sets TO simetra_owner;\nGRANT SELECT ON TABLE sets.v TO simetra_owner;",
    },
    {
      name: "a revoke",
      sql: "REVOKE ALL ON SCHEMA sets FROM PUBLIC;\nREVOKE ALL ON TABLE sets.v FROM simetra_user;",
    },
    {
      name: "a grant in another schema",
      sql: "GRANT USAGE ON SCHEMA app TO simetra_user;\nGRANT SELECT ON TABLE app.v TO simetra_user;",
    },
    {
      name: "revoked default privileges on schemas",
      sql: "ALTER DEFAULT PRIVILEGES REVOKE USAGE ON SCHEMAS FROM simetra_user;",
    },
    // Без `USAGE` такий привілей нічого не дає, тож схеми не відкриває.
    {
      name: "default privileges on sequences",
      sql: "ALTER DEFAULT PRIVILEGES IN SCHEMA sets GRANT USAGE ON SEQUENCES TO simetra_user;",
    },
    {
      name: "a neighbour function with the default EXECUTE of PUBLIC",
      sql: HELPER,
    },
    {
      name: "a neighbour function declared without callers",
      sql: HELPER,
      options: () => declaredHelper([]),
    },
    {
      name: "a grant on the policy function itself",
      sql: "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;",
    },
  ])("$name does not open it", ({ sql = "", options }) => {
    expect(judged(BASE + sql, options?.())).toEqual(accepted())
  })

  it("public is never closed", () => {
    expect(
      judged(
        fn(undefined, { name: "public.f" }) +
          policy("id IN (SELECT public.f())")
      ).diagnostics
    ).toEqual([
      [
        "sql.policy-helper-correlated",
        "public.f",
        "openSchema",
        "schema:public",
      ],
    ])
  })

  // Перелік схем рахується до відмов: інакше одна відхилена функція з грантом
  // робила б відхиленими всіх сусідок.
  it("a refused policy function with a grant does not open its schema", () => {
    const { diagnostics, functions } = judged(
      BASE +
        fn(undefined, {
          name: "sets.g",
          shell: SHELL.replace("STABLE", "VOLATILE"),
        }) +
        policy("id IN (SELECT sets.g())", { name: "g_read" }) +
        "GRANT EXECUTE ON FUNCTION sets.g() TO simetra_user;\n"
    )
    expect(diagnostics).toEqual([
      ["sql.policy-helper-correlated", "sets.g", "volatility", undefined],
    ])
    expect(functions.map((f) => f.function)).toEqual(["sets.f"])
  })

  it("names the first openers and counts the rest", () => {
    const kindTables = {
      bySchema: new Map([
        ["sets", [1, 2, 3, 4, 5, 6, 7].map((n) => `sets.t${n}`)],
      ]),
    }
    expect(
      judged(fn() + policy(undefined, { cmd: "ALL" }), { kindTables })
    ).toEqual(
      refused(
        "openSchema",
        "table:sets.t1, table:sets.t2, table:sets.t3, table:sets.t4, table:sets.t5, +2; checkOwnKey"
      )
    )
  })
})

describe("policyFunctions: recognition", () => {
  it("skips an invoker function and another platform form", () => {
    const forms: PlatformFormSource[] = [
      { function: { schema: "sets", name: "f" }, form: "setFunction" },
    ]
    const none = { diagnostics: [], functions: [] }
    expect(judged(fn() + POLICY, { forms })).toEqual(none)
    expect(
      judged(fn(undefined, { shell: "STABLE SET search_path = ''" }) + POLICY)
    ).toEqual(none)
  })

  // Виклик функції значень із політики судить `checkFunctionCallers`; форму
  // `SETOF text` й відкриту схему ремонтувати не треба.
  it.each<{ name: string; sql: string }>([
    { name: "in the form of a policy function", sql: fn() + POLICY },
    {
      name: "in its own form, in an open schema",
      sql:
        fn("SELECT d.status FROM public.docs d", {
          returns: "SETOF text",
          shell: `STABLE SET search_path = '' ${PINNED}`,
        }) +
        policy(undefined, { cmd: "ALL", to: "PUBLIC" }) +
        "GRANT USAGE ON SCHEMA sets TO simetra_user;\n",
    },
  ])("skips a values function of a dimension $name", ({ sql }) => {
    expect(judged(sql, { forms: DIMENSION })).toEqual({
      diagnostics: [],
      functions: [],
    })
  })

  it("is a repair-class error keyed by the function", () => {
    const { diagnostics } = policyFunctions(
      input(fn() + policy(undefined, { to: "PUBLIC" }))
    )
    expect(diagnostics.map(isRepairError)).toEqual([true])
    expect(repairKeys(diagnostics)).toEqual([
      { code: "sql.policy-helper-correlated", schema: "sets", name: "f" },
    ])
  })
})

describe("checkPolicyFunctionHeads", () => {
  it("judges the head of a policy function with Rule 3", () => {
    const base = input(where("pg_catalog.inet_client_addr() IS NULL") + POLICY)
    const { functions, diagnostics } = policyFunctions(base)
    expect(diagnostics).toEqual([])
    const scope = {
      units: base.units,
      readable: new Map(TABLES.map((t) => [`${t.schema}.${t.name}`, t])),
      expressions: new Map(),
      trusted: new Set(["simetra.current_user_id"]),
      foreign: new Set<string>(),
      builtins: new Set(HEAD_BUILTINS),
      wrappers: new Map(),
      scopeSets: new Map(),
      parse,
      plpgsql,
    }
    expect(
      checkPolicyFunctionHeads(functions, scope).map((d) => [
        d.code,
        d.params?.construct,
        d.params?.detail,
      ])
    ).toEqual([["sql.head-not-allowed", "call", "pg_catalog.inet_client_addr"]])
  })

  it("requires the pinned session settings in the shell of a policy function", () => {
    const base = input(
      fn(undefined, {
        shell: `STABLE SECURITY DEFINER SET search_path = '' ${PINNED.replace("'UTC'", "'Europe/Kyiv'")}`,
      }) + POLICY
    )
    const { functions } = policyFunctions(base)
    const scope = {
      units: base.units,
      readable: new Map(TABLES.map((t) => [`${t.schema}.${t.name}`, t])),
      expressions: new Map(),
      trusted: new Set(["simetra.current_user_id"]),
      foreign: new Set<string>(),
      builtins: new Set(HEAD_BUILTINS),
      wrappers: new Map(),
      scopeSets: new Map(),
      parse,
      plpgsql,
    }
    const diagnostics = checkPolicyFunctionHeads(functions, scope)
    expect(
      diagnostics.map((d) => [
        d.code,
        d.params?.setting ?? d.params?.detail,
        d.params?.actual,
      ])
    ).toEqual([["sql.head-settings", "TimeZone", "Europe/Kyiv"]])
    expect(repairKeys(diagnostics)).toEqual([
      { code: "sql.head-settings", schema: "sets", name: "f" },
    ])
  })
  // Порядку одиниць компілятор не моделює: окремий `ALTER FUNCTION`, що
  // зачіпає зафіксоване налаштування, — проблема оболонки й з тим самим
  // значенням.
  it("refuses a separate ALTER FUNCTION of a pinned setting", () => {
    const base = input(
      fn() + "ALTER FUNCTION sets.f() SET TimeZone = 'UTC';\n" + POLICY
    )
    const { functions } = policyFunctions(base)
    const scope = {
      units: base.units,
      readable: new Map(TABLES.map((t) => [`${t.schema}.${t.name}`, t])),
      expressions: new Map(),
      trusted: new Set(["simetra.current_user_id"]),
      foreign: new Set<string>(),
      builtins: new Set(HEAD_BUILTINS),
      wrappers: new Map(),
      scopeSets: new Map(),
      parse,
      plpgsql,
    }
    expect(
      checkPolicyFunctionHeads(functions, scope).map((d) => [
        d.code,
        d.params?.setting,
        d.params?.problem,
      ])
    ).toEqual([["sql.head-settings", "TimeZone", "alter"]])
  })
})

describe("policy functions in a compile", () => {
  // Розпізнавач і суддя голів стоять у конвеєрі: форма, налаштування сесії
  // кореня й дозвільний перелік голови судяться на справжній компіляції.
  const compiled = async (fn: string) =>
    (
      await compile(
        policyFiles(fn + READ_POLICY() + DOCS_GRANT(), POLICY_DEBT())
      )
    ).diagnostics.map((d) => [d.code, d.params?.function ?? d.params?.head])

  it("a function outside the form is sql.policy-helper-correlated", async () => {
    expect(
      await compiled(
        POLICY_FUNCTION({ shell: SHELL.replace("STABLE", "VOLATILE") })
      )
    ).toEqual([["sql.policy-helper-correlated", "sets.f"]])
  })

  it("a policy function without the pinned session settings is sql.head-settings", async () => {
    expect(
      await compiled(
        POLICY_FUNCTION({
          shell: "STABLE SECURITY DEFINER SET search_path = ''",
        })
      )
    ).toEqual([["sql.head-settings", "sets.f"]])
  })

  it("a policy function head that reads the connection is sql.head-not-allowed", async () => {
    expect(
      await compiled(
        POLICY_FUNCTION({
          where: ["pg_catalog.inet_client_addr() IS NOT NULL"],
        })
      )
    ).toEqual([["sql.head-not-allowed", "sets.f"]])
  })

  // Факти схеми, яких суддя сам не бачить, дає конвеєр: об'єкти видів і
  // декларації.
  it("a table of a kind and a declared function open the schema of a policy function", async () => {
    const files = policyFiles(
      POLICY_FUNCTION() +
        READ_POLICY() +
        DOCS_GRANT() +
        "CREATE FUNCTION sets.h() RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT NULL::uuid $$;\n",
      POLICY_DEBT()
    )
    files.set(
      POLICY_SQL.replace(/\.sql$/, ".functions.json"),
      JSON.stringify({
        functions: [
          {
            id: uuid(7031),
            function: { schema: "sets", name: "h" },
            callers: ["user"],
          },
        ],
      })
    )
    files.set(
      "catalogs/Item/Item.meta.json",
      JSON.stringify(
        catalog("Item", { schema: "sets", scope: "none", physicalName: "item" })
      )
    )
    expect(
      (await compile(files)).diagnostics.map((d) => [
        d.code,
        d.params?.reason,
        d.params?.detail,
      ])
    ).toEqual([
      [
        "sql.policy-helper-correlated",
        "openSchema",
        "function:sets.h(), table:sets.item",
      ],
    ])
  })

  // Форми метаданих теж дає конвеєр: функція значень виміру відкриває свою
  // схему, а сама політиці не служить.
  it.each([
    [
      "f",
      [
        "sql.policy-helper-correlated",
        "sets.f",
        "openSchema",
        "function:sets.dims()",
      ],
    ],
    [
      "dims",
      ["sql.dimension-values-direct-call", "sets.dims", undefined, undefined],
    ],
  ])(
    "a policy beside the values function of a dimension calls sets.%s",
    async (called, refusal) => {
      const debt = policyFiles(
        POLICY_FUNCTION() +
          POLICY_FUNCTION({ name: "dims" }) +
          READ_POLICY(undefined, { fn: called }) +
          DOCS_GRANT()
      )
      const files = rightsFiles({
        "project.meta.json": {
          accessDimensions: [
            {
              id: uuid(7061),
              name: "region",
              target: { kind: "Catalog", name: "Region" },
              values: { function: { schema: "sets", name: "dims" } },
            },
          ],
        },
      })
      files.set(POLICY_SQL, debt.get(POLICY_SQL)!)
      for (const table of ["Docs", "Members"]) {
        const file = `custom-tables/${table}/${table}.meta.json`
        files.set(
          file,
          JSON.stringify({ ...JSON.parse(debt.get(file)!), scope: "none" })
        )
      }
      expect(
        (await compile(await acceptDebt(files))).diagnostics.map((d) => [
          d.code,
          d.params?.function ?? d.params?.call,
          d.params?.reason,
          d.params?.detail,
        ])
      ).toEqual([refusal])
    }
  )

  // Прийнята таблиця — не об'єкт виду: без гранту нею користується лише власник.
  it("an adopted table without a grant leaves the schema closed", async () => {
    const files = policyFiles(
      POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT(),
      POLICY_DEBT()
    )
    files.set(
      "custom-tables/Notes/Notes.meta.json",
      JSON.stringify(
        customTable("Notes", {
          schema: "sets",
          physicalName: "notes",
          columns: [
            {
              id: uuid(7041),
              name: "id",
              physicalName: "id",
              type: "UUID",
              notNull: true,
            },
          ],
          primaryKey: { name: "notes_pkey", columns: ["id"] },
        })
      )
    )
    const result = await compile(files)
    expect(result.diagnostics).toEqual([])
    expect(result.model!.physical.tables).toContainEqual(
      expect.objectContaining({ schema: "sets", name: "notes" })
    )
  })
})
