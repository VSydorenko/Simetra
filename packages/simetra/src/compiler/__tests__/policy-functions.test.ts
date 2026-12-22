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
  READ_POLICY,
  policyFiles,
} from "./fixtures/policy-function"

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

/** T — `docs` під RLS; `members` і `flags` без RLS; `secrets` під RLS. */
const TABLES = [
  table("docs", ["id", "team_id", "owner_id", ["status", "text"]], "enabled"),
  table("members", ["id", "team_id", "user_id"]),
  table("flags", ["id"]),
  table("secrets", ["id"], "enabled"),
  table("codes", [["code", "text"]]),
  table("notes", ["id", "owner_id"], "enabled", "app"),
  // P з носіями посилання (ADR-0178): `doc_id` — носій на `docs`,
  // `parent_id` — FK на себе; решта — по одній умові носія, якої немає.
  table(
    "items",
    [
      "id",
      "doc_id",
      "parent_id",
      "owner_id",
      "loose_id",
      "pair_id",
      "pair_team",
      "owner_ref",
      "dual_id",
      "both_id",
    ],
    "enabled",
    "public",
    [
      [["doc_id"], "docs", ["id"]],
      [["parent_id"], "items", ["id"]],
      [["pair_id", "pair_team"], "docs", ["id", "team_id"]],
      [["owner_ref"], "docs", ["owner_id"]],
      [["dual_id"], "docs", ["id"]],
      [["dual_id"], "flags", ["id"]],
      // Складений FK названо першим: порядок у знімку вибору не міняє.
      [["both_id", "pair_team"], "docs", ["id", "team_id"]],
      [["both_id"], "docs", ["id"]],
    ]
  ),
  // Ключ, що водночас FK на `docs`.
  table("doc_meta", ["id"], "enabled", "public", [[["id"], "docs", ["id"]]]),
]

/** Налаштування сесії, які корінь голови фіксує в оболонці (`sql.head-settings`). */
const PINNED = pinnedSettingsClause()
const SHELL = `STABLE SECURITY DEFINER SET search_path = '' ${PINNED}`
const JOIN = "FROM public.docs d JOIN public.members m ON m.team_id = d.team_id"
const ACTOR = "m.user_id = (SELECT simetra.current_user_id())"

/** Функція `public.f` у формі функції політики, якщо не перевизначено. */
function fn(
  body = `SELECT d.id ${JOIN} WHERE ${ACTOR}`,
  {
    args = "",
    returns = "SETOF uuid",
    language = "sql",
    shell = SHELL,
  }: { args?: string; returns?: string; language?: string; shell?: string } = {}
): string {
  return `CREATE FUNCTION public.f(${args}) RETURNS ${returns} LANGUAGE ${language} ${shell} AS $$ ${body} $$;\n`
}

/** Тіло з додатковими кон'юнктами після прив'язки до актора. */
const where = (...extra: string[]) =>
  fn(`SELECT d.id ${JOIN} WHERE ${[ACTOR, ...extra].join(" AND ")}`)

const policy = (
  using = "id IN (SELECT public.f())",
  { name = "docs_read", on = "docs", cmd = "SELECT", to = "simetra_user" } = {}
) =>
  `CREATE POLICY ${name} ON public.${on} FOR ${cmd} TO ${to} USING (${using});\n`

const restrictive = (using: string, to = "simetra_user") =>
  `CREATE POLICY lim ON public.docs AS RESTRICTIVE FOR SELECT TO ${to} USING (${using});\n`

const GRANT = "GRANT SELECT ON TABLE public.docs TO simetra_user;\n"
const POLICY = policy()

function input(
  sql: string,
  { forms = [] }: { forms?: PlatformFormSource[] } = {}
): PolicyFunctionsInput {
  const read = readSqlUnits(
    [{ file: "sql/public/debt.sql", text: sql, schema: "public" }],
    parse,
    []
  )
  expect(read.diagnostics).toEqual([])
  return {
    units: read.units,
    tables: TABLES,
    forms,
    membershipFunctions: new Set(),
    parse,
    plpgsql,
  }
}

/** Діагностики як [функція, причина, решта причин]. */
function judged(sql: string, options?: Parameters<typeof input>[1]) {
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
      table: `${f.table.schema}.${f.table.name}`,
      callers: f.callers.map((c) => c.identity),
      purposes: f.purposes,
      ...(f.externalRoles.length === 0
        ? {}
        : { externalRoles: f.externalRoles }),
    })),
  }
}

const refused = (reason: string, detail?: string) => ({
  diagnostics: [["sql.policy-helper-correlated", "public.f", reason, detail]],
  functions: [],
})

const accepted = (purposes: string[] = ["user"]) => ({
  diagnostics: [],
  functions: [
    {
      function: "public.f",
      table: "public.docs",
      callers: ["policy:public.docs.docs_read"],
      purposes,
    },
  ],
})

describe("policyFunctions: the form", () => {
  it("accepts the key of T bound to the actor through a join chain", () => {
    expect(judged(fn() + POLICY + GRANT)).toEqual(accepted())
  })

  // Р-980-1: каталог друкує `( SELECT f() AS f)`; псевдонім цілі — та сама
  // форма С9, будь-яка інша зміна цілі чи підзапиту — ні.
  it.each([
    "id IN ( SELECT public.f() AS f)",
    "id = ANY (ARRAY( SELECT public.f() AS f))",
  ])("accepts the set atom with an aliased target: %s", (using) => {
    expect(judged(fn() + policy(using) + GRANT)).toEqual(accepted())
  })

  it.each([
    "id IN (SELECT (public.f())[1])",
    "id IN (SELECT public.f()::uuid)",
    "id IN (SELECT public.f() HAVING true)",
    "id IN (SELECT public.f() OFFSET 1)",
    "id IN (SELECT DISTINCT public.f())",
  ])("refuses the set atom outside the С9 form: %s", (using) => {
    expect(judged(fn() + policy(using) + GRANT).functions).toEqual([])
  })

  // Кожна причина §5.8 — свій рядок; мутація перевірки причини лишає
  // функцію формою, і рядок червоніє.
  it.each<{ name: string; sql: string; reason: string; detail?: string }>([
    // parameters, language, volatility, returns
    {
      name: "a parameter",
      sql:
        fn(undefined, { args: "p uuid" }) +
        policy("id IN (SELECT public.f(team_id))") +
        GRANT,
      reason: "parameters",
      // Виклик з аргументом — не атом, тож атома над ключем T з функцією
      // немає й `readsDirectly` не виконано (ADR-0178 §4).
      detail: "policyShape, policyRoles",
    },
    {
      name: "plpgsql",
      sql:
        fn(`BEGIN RETURN QUERY SELECT d.id ${JOIN} WHERE ${ACTOR}; END`, {
          language: "plpgsql",
        }) +
        POLICY +
        GRANT,
      reason: "language",
    },
    {
      name: "VOLATILE",
      sql:
        fn(undefined, {
          shell: "VOLATILE SECURITY DEFINER SET search_path = ''",
        }) +
        POLICY +
        GRANT,
      reason: "volatility",
    },
    {
      name: "boolean",
      sql: fn(undefined, { returns: "boolean" }) + POLICY + GRANT,
      reason: "returns",
    },
    // outputKey
    {
      name: "ids of co-members through a self-join of memberships",
      sql:
        fn(
          `SELECT m2.user_id FROM public.members m1 JOIN public.members m2 ON m2.team_id = m1.team_id WHERE m1.user_id = (SELECT simetra.current_user_id())`
        ) +
        POLICY +
        GRANT,
      reason: "outputKey",
    },
    {
      name: "calling policies on several tables",
      sql:
        fn() +
        POLICY +
        policy(undefined, { name: "flags_read", on: "flags" }) +
        GRANT,
      reason: "outputKey",
      // Обидва атоми — над ключем своєї таблиці, тобто форма атома; відмова —
      // різні таблиці атомів (`outputKey`), без таблиці T ролі не читають T.
      detail: "policyRoles",
    },
    {
      name: "an output column of another input than T",
      sql: fn(`SELECT m.user_id ${JOIN} WHERE ${ACTOR}`) + POLICY + GRANT,
      reason: "outputKey",
    },
    {
      name: "T twice in FROM",
      sql:
        fn(
          `SELECT d.id ${JOIN} JOIN public.docs d2 ON d2.id = d.id WHERE ${ACTOR}`
        ) +
        POLICY +
        GRANT,
      reason: "outputKey",
    },
    {
      name: "the key of T is not uuid",
      sql:
        fn(
          `SELECT c.code FROM public.codes c JOIN public.members m ON m.id = c.code WHERE ${ACTOR}`
        ) +
        policy("code IN (SELECT public.f())", { on: "codes" }) +
        "GRANT SELECT ON TABLE public.codes TO simetra_user;\n",
      reason: "outputKey",
      // Ключ не `uuid` — атом не над ключем, тож і `readsDirectly` немає.
      detail: "policyShape, policyRoles",
    },
    // restrictiveBound
    {
      name: "a missing bound",
      sql: fn() + POLICY + GRANT + restrictive("status = 'open'"),
      reason: "restrictiveBound",
    },
    {
      name: "a missing bound TO PUBLIC",
      sql: fn() + POLICY + GRANT + restrictive("status = 'open'", "PUBLIC"),
      reason: "restrictiveBound",
    },
    {
      name: "a missing bound of an unknown role",
      sql: fn() + POLICY + GRANT + restrictive("status = 'open'", "app_admin"),
      reason: "restrictiveBound",
    },
    {
      name: "a bound with current_user",
      sql:
        where("d.status <> current_user") +
        POLICY +
        GRANT +
        restrictive("status <> current_user"),
      reason: "restrictiveBound",
    },
    {
      name: "a bound with pg_has_role",
      sql:
        where("pg_catalog.pg_has_role('staff', 'member')") +
        POLICY +
        GRANT +
        restrictive("pg_catalog.pg_has_role('staff', 'member')"),
      reason: "restrictiveBound",
    },
    {
      name: "a bound that reads a table under RLS",
      sql:
        where("d.team_id IN (SELECT s.id FROM public.secrets s)") +
        POLICY +
        GRANT +
        restrictive("team_id IN (SELECT s.id FROM public.secrets s)"),
      reason: "restrictiveBound",
    },
    {
      name: "a bound that reads a security_invoker view",
      sql:
        "CREATE VIEW public.v WITH (security_invoker = true) AS SELECT f.id FROM public.flags f;\n" +
        where("d.team_id IN (SELECT v.id FROM public.v v)") +
        POLICY +
        GRANT +
        restrictive("team_id IN (SELECT v.id FROM public.v v)"),
      reason: "restrictiveBound",
    },
    {
      name: "a bound that reaches pg_has_role through an invoker function",
      sql:
        "CREATE FUNCTION public.is_staff() RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT pg_catalog.pg_has_role('staff', 'member') $$;\n" +
        where("public.is_staff()") +
        POLICY +
        GRANT +
        restrictive("public.is_staff()"),
      reason: "restrictiveBound",
    },
    // Псевдонім зі списком колонок перейменовує колонки за позицією:
    // `d(leak_id, id)` дає `d.id` значення колонки `team_id`.
    {
      name: "an alias column list on T in the body",
      sql:
        fn(
          `SELECT d.id FROM public.docs AS d(leak_id, id) JOIN public.members m ON m.team_id = d.id WHERE ${ACTOR}`
        ) +
        POLICY +
        GRANT,
      reason: "outputKey",
    },
    {
      name: "a bound matched only through an alias column list",
      sql:
        where(
          "d.team_id IN (SELECT m2.team_id FROM public.members AS m2(id, user_id, team_id))"
        ) +
        POLICY +
        GRANT +
        restrictive("team_id IN (SELECT m2.team_id FROM public.members m2)"),
      reason: "restrictiveBound",
    },
    {
      name: "a bound over ONLY matched by a body conjunct without ONLY",
      sql:
        where("d.team_id IN (SELECT x.id FROM public.flags x)") +
        POLICY +
        GRANT +
        restrictive("team_id IN (SELECT x.id FROM ONLY public.flags x)"),
      reason: "restrictiveBound",
    },
    // actorUnbound
    {
      name: "<>",
      sql:
        fn(
          `SELECT d.id ${JOIN} WHERE m.user_id <> (SELECT simetra.current_user_id())`
        ) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "OR true",
      sql: fn(`SELECT d.id ${JOIN} WHERE ${ACTOR} OR true`) + POLICY + GRANT,
      reason: "actorUnbound",
    },
    {
      name: "a cross join without a chain",
      sql:
        fn(`SELECT d.id FROM public.docs d, public.members m WHERE ${ACTOR}`) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "UNION",
      sql:
        fn(
          `SELECT d.id ${JOIN} WHERE ${ACTOR} UNION SELECT d.id FROM public.docs d`
        ) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "a derived table",
      sql:
        fn(
          `SELECT d.id FROM (SELECT x.id, x.team_id FROM public.docs x) d JOIN public.members m ON m.team_id = d.team_id WHERE ${ACTOR}`
        ) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "WITH",
      sql:
        fn(`WITH w AS (SELECT 1) SELECT d.id ${JOIN} WHERE ${ACTOR}`) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "a set-returning function in FROM",
      sql:
        fn(
          `SELECT d.id ${JOIN}, pg_catalog.generate_series(1, 2) g WHERE ${ACTOR}`
        ) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "an outer join",
      sql:
        fn(
          `SELECT d.id FROM public.docs d LEFT JOIN public.members m ON m.team_id = d.team_id WHERE ${ACTOR}`
        ) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "an expression in the output",
      sql: fn(`SELECT d.id::uuid ${JOIN} WHERE ${ACTOR}`) + POLICY + GRANT,
      reason: "actorUnbound",
    },
    {
      name: "= auth.role()",
      sql:
        fn(`SELECT d.id ${JOIN} WHERE m.user_id = auth.role()`) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    {
      name: "a raw claim read",
      sql:
        fn(
          `SELECT d.id ${JOIN} WHERE m.user_id = (pg_catalog.current_setting('request.jwt.claims', true)::json->>'sub')::uuid`
        ) +
        POLICY +
        GRANT,
      reason: "actorUnbound",
    },
    // policyShape
    {
      name: "AND of atoms",
      sql:
        fn() +
        policy("id IN (SELECT public.f()) AND id IN (SELECT public.f())") +
        GRANT,
      reason: "policyShape",
      // Єдиний `USING` не має атома над ключем T з функцією верхнього рівня,
      // тож роль T сама не читає (`readsDirectly`, ADR-0178 §4).
      detail: "policyRoles",
    },
    {
      name: "NOT",
      sql: fn() + policy("NOT (id IN (SELECT public.f()))") + GRANT,
      reason: "policyShape",
      // Як і `AND`: атома над ключем T верхнього рівня немає.
      detail: "policyRoles",
    },
    {
      name: "a foreign condition",
      sql:
        fn() + policy("id IN (SELECT public.f()) OR status = 'open'") + GRANT,
      reason: "policyShape",
    },
    {
      name: "an atom over a column that is not the key",
      sql: fn() + policy("team_id IN (SELECT public.f())") + GRANT,
      reason: "policyShape",
      // Колонка не ключ і не носій: атома над ключем T немає.
      detail: "policyRoles",
    },
    // policyRoles
    {
      name: "TO PUBLIC",
      sql: fn() + policy(undefined, { to: "PUBLIC" }) + GRANT,
      reason: "policyRoles",
    },
    {
      name: "TO a role without a session",
      sql:
        fn() +
        policy(undefined, { to: "simetra_anon" }) +
        "GRANT SELECT ON TABLE public.docs TO simetra_anon;\n",
      reason: "policyRoles",
    },
    // Був `FOR UPDATE`: тепер його `USING` — ще й ефективна перевірка, і
    // перша причина — `checkOwnKey`; `FOR DELETE` лишає кейсу його намір.
    {
      name: "the only caller FOR DELETE beside a narrower SELECT",
      sql:
        fn() +
        policy(undefined, { name: "docs_write", cmd: "DELETE" }) +
        policy("status = 'open'") +
        GRANT,
      reason: "policyRoles",
    },
    // `USING` політики `FOR UPDATE` відбирає рядки під зміну, а не дає їх
    // читати: роль, що лише оновлює, T сама не читає.
    {
      name: "the only caller FOR UPDATE with a check without the function beside a narrower SELECT",
      sql:
        fn() +
        "CREATE POLICY docs_write ON public.docs FOR UPDATE TO simetra_user USING (id IN (SELECT public.f())) WITH CHECK (owner_id = (SELECT simetra.current_user_id()));\n" +
        policy("status = 'open'") +
        GRANT,
      reason: "policyRoles",
    },
    {
      name: "a role only in FOR ALL … WITH CHECK",
      sql:
        fn() +
        "CREATE POLICY docs_all ON public.docs FOR ALL TO simetra_user USING (true) WITH CHECK (id IN (SELECT public.f()));\n" +
        GRANT,
      // Атом над ключем у `WITH CHECK` тепер ще й `checkOwnKey` (перша
      // причина); намір кейсу — роль без виклику в `USING` — тримає `detail`.
      reason: "checkOwnKey",
      detail: "policyRoles",
    },
    {
      name: "a role without SELECT on T",
      sql: fn() + POLICY,
      reason: "policyRoles",
    },
    {
      name: "a role whose SELECT on T is revoked",
      sql:
        fn() +
        POLICY +
        GRANT +
        "REVOKE SELECT ON TABLE public.docs FROM simetra_user;\n",
      reason: "policyRoles",
    },
    // Умови `readsDirectly`: кожна окремо відсутня — `EXECUTE` немає.
    {
      name: "a caller that is only RESTRICTIVE (no row for the role)",
      sql:
        fn() +
        "CREATE POLICY docs_r ON public.docs AS RESTRICTIVE FOR SELECT TO simetra_user USING (id IN (SELECT public.f()));\n" +
        GRANT,
      reason: "restrictiveBound",
      detail: "policyRoles",
    },
    {
      // Та сама RESTRICTIVE-політика поруч із PERMISSIVE: ролі вистачає,
      // лишається лише межа, якої немає в `WHERE`.
      name: "a RESTRICTIVE caller beside a PERMISSIVE one",
      sql:
        fn() +
        POLICY +
        "CREATE POLICY docs_r ON public.docs AS RESTRICTIVE FOR SELECT TO simetra_user USING (id IN (SELECT public.f()));\n" +
        GRANT,
      reason: "restrictiveBound",
    },
    {
      name: "a role with only a column-level SELECT on T",
      sql:
        fn() +
        POLICY +
        "GRANT SELECT (id) ON TABLE public.docs TO simetra_user;\n",
      reason: "policyRoles",
    },
    {
      name: "a role whose USAGE on the public schema is revoked from PUBLIC",
      sql:
        fn() + POLICY + GRANT + "REVOKE USAGE ON SCHEMA public FROM PUBLIC;\n",
      reason: "policyRoles",
    },
    {
      name: "a second role without SELECT on T (simetra_command)",
      sql:
        fn() +
        policy(undefined, { to: "simetra_user, simetra_command" }) +
        GRANT,
      reason: "policyRoles",
    },
  ])("refuses $name", ({ sql, reason, detail }) => {
    expect(judged(sql)).toEqual(refused(reason, detail))
  })

  // Позитивні пари: заборонене в межі червоніє за вмістом, а не за
  // нерозпізнаною формою порівняння.
  it.each<{ name: string; sql: string }>([
    {
      name: "the bound in WHERE",
      sql:
        where("d.status = 'open'") +
        POLICY +
        GRANT +
        restrictive("status = 'open'"),
    },
    {
      name: "the bound TO PUBLIC in WHERE, qualified by the table",
      sql:
        where("d.status = 'open'") +
        POLICY +
        GRANT +
        restrictive("docs.status = 'open'", "PUBLIC"),
    },
    {
      name: "a bound of another profile role (simetra_anon) left out",
      sql:
        fn() + POLICY + GRANT + restrictive("status = 'open'", "simetra_anon"),
    },
    {
      name: "a bound reading a table without RLS",
      sql:
        where("d.team_id IN (SELECT s.id FROM public.flags s)") +
        POLICY +
        GRANT +
        restrictive("team_id IN (SELECT x.id FROM public.flags x)"),
    },
    {
      name: "a bound through an invoker function without forbidden calls",
      sql:
        "CREATE FUNCTION public.is_open() RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT true $$;\n" +
        where("public.is_open()") +
        POLICY +
        GRANT +
        restrictive("public.is_open()"),
    },
    {
      name: "an OR of atoms over policy functions",
      sql:
        fn() +
        "CREATE FUNCTION public.g() RETURNS SETOF uuid LANGUAGE sql " +
        SHELL +
        ` AS $$ SELECT d.id FROM public.docs d WHERE d.owner_id = simetra.current_user_id() $$;\n` +
        policy(
          "id IN (SELECT public.f()) OR id = ANY (ARRAY(SELECT public.g()))"
        ) +
        GRANT,
    },
    {
      name: "the actor equality written the other way round",
      sql:
        fn(`SELECT d.id ${JOIN} WHERE simetra.current_user_id() = m.user_id`) +
        POLICY +
        GRANT,
    },
  ])("accepts $name", ({ sql }) => {
    const { diagnostics, functions } = judged(sql)
    expect(diagnostics).toEqual([])
    expect(functions.map((f) => f.function)).toContain("public.f")
  })

  it("binds the actor through a scope set function", () => {
    const sql =
      fn(
        `SELECT d.id FROM public.docs d WHERE d.team_id IN (SELECT public.team_ids())`
      ) +
      POLICY +
      GRANT
    const forms: PlatformFormSource[] = [
      { function: { schema: "public", name: "team_ids" }, form: "setFunction" },
    ]
    expect(judged(sql, { forms })).toEqual(accepted())
    expect(judged(sql)).toEqual(refused("actorUnbound"))
  })

  it("takes simetra.current_user_id() and not auth.uid()", () => {
    expect(judged(fn() + POLICY + GRANT)).toEqual(accepted())
    expect(
      judged(
        fn(`SELECT d.id ${JOIN} WHERE m.user_id = (SELECT auth.uid())`) +
          POLICY +
          GRANT
      )
    ).toEqual(refused("actorUnbound"))
  })

  it.each<{ name: string; sql: string }>([
    {
      name: "a revoked grant option of SELECT",
      sql:
        fn() +
        POLICY +
        GRANT +
        "REVOKE GRANT OPTION FOR SELECT ON TABLE public.docs FROM simetra_user;\n",
    },
    {
      name: "a column-level revoke of SELECT",
      sql:
        fn() +
        POLICY +
        GRANT +
        "REVOKE SELECT (status) ON TABLE public.docs FROM simetra_user;\n",
    },
    {
      name: "a revoked grant option of USAGE on the schema",
      sql:
        fn() +
        POLICY +
        GRANT +
        "REVOKE GRANT OPTION FOR USAGE ON SCHEMA public FROM PUBLIC;\n",
    },
  ])("keeps EXECUTE with $name", ({ sql }) => {
    expect(judged(sql)).toEqual(accepted())
  })

  // USAGE на схему T поза `public` — лише дослівним грантом.
  describe("USAGE on the schema of T", () => {
    const notes =
      fn(
        `SELECT n.id FROM app.notes n WHERE n.owner_id = (SELECT simetra.current_user_id())`
      ) +
      "CREATE POLICY notes_read ON app.notes FOR SELECT TO simetra_user USING (id IN (SELECT public.f()));\n" +
      "GRANT SELECT ON TABLE app.notes TO simetra_user;\n"
    const usage = "GRANT USAGE ON SCHEMA app TO simetra_user;\n"
    const kept = {
      diagnostics: [],
      functions: [
        {
          function: "public.f",
          table: "app.notes",
          callers: ["policy:app.notes.notes_read"],
          purposes: ["user"],
        },
      ],
    }
    it.each<{ name: string; sql: string; expected: unknown }>([
      { name: "granted to the role", sql: notes + usage, expected: kept },
      {
        name: "granted to PUBLIC",
        sql: notes + "GRANT USAGE ON SCHEMA app TO PUBLIC;\n",
        expected: kept,
      },
      { name: "not granted", sql: notes, expected: refused("policyRoles") },
      {
        name: "granted and revoked",
        sql: notes + usage + "REVOKE USAGE ON SCHEMA app FROM simetra_user;\n",
        expected: refused("policyRoles"),
      },
    ])("$name", ({ sql, expected }) => {
      expect(judged(sql)).toEqual(expected)
    })
  })

  it("derives the purposes of every reading caller role with SELECT on T", () => {
    expect(
      judged(
        fn() +
          policy(undefined, { to: "simetra_user, simetra_command" }) +
          "GRANT SELECT ON TABLE public.docs TO simetra_user, simetra_command;\n"
      )
    ).toEqual(accepted(["user", "command"]))
  })
})

// Атом множини над ключем P чи носієм посилання на C, ефективна перевірка й
// `readsDirectly` лише з атомом над ключем C (спека декларацій функцій §5.8,
// ADR-0178). Кожен негативний кейс відрізняється від прийнятої бази `f` над
// `docs` однією умовою.
describe("policyFunctions: the set atom", () => {
  /** Функція політики `public.<name>` над ключем `items`. */
  const itemsFn = (name: string) =>
    fn(
      "SELECT i.id FROM public.items i WHERE i.owner_id = (SELECT simetra.current_user_id())"
    ).replace("public.f(", `public.${name}(`)
  const onItems = (
    name: string,
    cmd: string,
    clauses: string,
    to = "simetra_user"
  ) => `CREATE POLICY ${name} ON public.items FOR ${cmd} TO ${to} ${clauses};\n`
  const onDocs = (name: string, cmd: string, clauses: string) =>
    `CREATE POLICY ${name} ON public.docs FOR ${cmd} TO simetra_user ${clauses};\n`
  const ITEMS_GRANT = "GRANT SELECT ON TABLE public.items TO simetra_user;\n"
  const ITEMS_READ = onItems(
    "items_read",
    "SELECT",
    "USING (id IN (SELECT public.g()))"
  )
  /** `f` над ключем `docs` з політикою читання `docs`: прийнята база. */
  const BASE = fn() + POLICY + GRANT
  const COMMAND_GRANT =
    "GRANT SELECT ON TABLE public.docs TO simetra_command;\n"
  const verdict = (name: string, on: string, callers: string[]) => ({
    function: `public.${name}`,
    table: `public.${on}`,
    callers: callers.map((c) => `policy:public.${c}`),
    purposes: ["user"],
  })
  const refusal = (name: string, reason: string) => [
    "sql.policy-helper-correlated",
    `public.${name}`,
    reason,
    undefined,
  ]

  it("accepts carrier atoms in INSERT, UPDATE and SELECT, with EXECUTE only by the roles that read C", () => {
    expect(
      judged(
        BASE +
          onItems(
            "items_ins",
            "INSERT",
            "WITH CHECK (doc_id IN (SELECT public.f()))"
          ) +
          onItems(
            "items_upd",
            "UPDATE",
            "USING (doc_id IN (SELECT public.f())) WITH CHECK (items.doc_id = ANY (ARRAY(SELECT public.f())))"
          ) +
          onItems(
            "items_sel",
            "SELECT",
            "USING (public.items.doc_id IN (SELECT public.f()))"
          )
      )
    ).toEqual({
      diagnostics: [],
      functions: [
        verdict("f", "docs", [
          "docs.docs_read",
          "items.items_ins",
          "items.items_upd",
          "items.items_sel",
        ]),
      ],
    })
  })

  it("takes a column with one single-column foreign key and a composite one as a carrier", () => {
    expect(
      judged(
        BASE +
          onItems(
            "items_sel",
            "SELECT",
            "USING (both_id IN (SELECT public.f()))"
          )
      )
    ).toEqual({
      diagnostics: [],
      functions: [verdict("f", "docs", ["docs.docs_read", "items.items_sel"])],
    })
  })

  // Носій — лише колонка з рівно одним одноколонковим FK зі знімка, на
  // первинний ключ C; X — колонка, не вираз.
  it.each<{ name: string; using: string }>([
    { name: "a uuid column without a foreign key", using: "loose_id" },
    { name: "a column of a multi-column foreign key", using: "pair_id" },
    { name: "a foreign key to a unique non-key column", using: "owner_ref" },
    { name: "a column with foreign keys to two tables", using: "dual_id" },
    { name: "a cast of the carrier", using: "doc_id::uuid" },
  ])("refuses an atom over $name", ({ using }) => {
    expect(
      judged(
        BASE +
          onItems(
            "items_sel",
            "SELECT",
            `USING (${using} IN (SELECT public.f()))`
          )
      )
    ).toEqual(refused("policyShape"))
  })

  it("takes a key that is also a foreign key as the key", () => {
    expect(
      judged(
        BASE +
          "CREATE POLICY meta_ins ON public.doc_meta FOR INSERT TO simetra_user WITH CHECK (id IN (SELECT public.f()));\n"
      )
    ).toEqual(refused("outputKey", "checkOwnKey, policyRoles"))
  })

  // Без розпізнаного атома T — запасна таблиця викликачів, і тіло над іншою
  // таблицею не має її входу; причина — форма атома, а не вивід функції,
  // тож підказка «розділіть функцію» була б хибним ремонтом.
  it("refuses an atom over a non-carrier column of another table as policyShape first", () => {
    expect(
      judged(
        fn() +
          GRANT +
          ITEMS_GRANT +
          onItems(
            "items_sel",
            "SELECT",
            "USING (loose_id IN (SELECT public.f()))"
          )
      )
    ).toEqual(refused("policyShape", "policyRoles"))
  })

  it("refuses atoms of one function that name two tables", () => {
    expect(
      judged(
        BASE +
          onItems(
            "items_sel",
            "SELECT",
            "USING (parent_id IN (SELECT public.f()))"
          )
      )
    ).toEqual(refused("outputKey", "policyRoles"))
  })

  // Ефективна перевірка: `WITH CHECK`, а для `ALL`/`UPDATE` без нього —
  // `USING`; атом над ключем P у ній — `checkOwnKey`.
  it.each<{ name: string; sql: string }>([
    {
      name: "FOR ALL USING (<key atom>) without WITH CHECK",
      sql:
        fn() +
        onDocs("docs_all", "ALL", "USING (id IN (SELECT public.f()))") +
        GRANT,
    },
    {
      name: "FOR UPDATE USING (<key atom>) without WITH CHECK",
      sql:
        BASE +
        onDocs("docs_upd", "UPDATE", "USING (id IN (SELECT public.f()))"),
    },
    {
      name: "FOR INSERT WITH CHECK (<key atom>)",
      sql:
        BASE +
        onDocs("docs_ins", "INSERT", "WITH CHECK (id IN (SELECT public.f()))"),
    },
  ])("refuses $name as checkOwnKey", ({ sql }) => {
    expect(judged(sql)).toEqual(refused("checkOwnKey"))
  })

  it.each<{ name: string; sql: string; callers: string[] }>([
    {
      name: "FOR DELETE USING (<key atom>): USING is no check",
      sql:
        BASE +
        onDocs("docs_del", "DELETE", "USING (id IN (SELECT public.f()))"),
      callers: ["docs.docs_read", "docs.docs_del"],
    },
    // Межа судді, не рекомендована форма: вираз без функції політики не
    // судиться, тож ефективна перевірка тут — лише `WITH CHECK`.
    {
      name: "FOR UPDATE USING (<key atom>) WITH CHECK (<no policy function>)",
      sql:
        BASE +
        onDocs(
          "docs_upd",
          "UPDATE",
          "USING (id IN (SELECT public.f())) WITH CHECK (owner_id = (SELECT simetra.current_user_id()))"
        ),
      callers: ["docs.docs_read", "docs.docs_upd"],
    },
    {
      name: "FOR ALL USING (<key atom>) WITH CHECK (<owner bound to the actor>)",
      sql:
        fn() +
        onDocs(
          "docs_all",
          "ALL",
          "USING (id IN (SELECT public.f())) WITH CHECK (owner_id = (SELECT simetra.current_user_id()))"
        ) +
        GRANT,
      callers: ["docs.docs_all"],
    },
  ])("accepts $name", ({ sql, callers }) => {
    expect(judged(sql)).toEqual({
      diagnostics: [],
      functions: [verdict("f", "docs", callers)],
    })
  })

  it("refuses only the function of a key atom in a check beside a carrier atom", () => {
    expect(
      judged(
        BASE +
          itemsFn("g") +
          ITEMS_READ +
          ITEMS_GRANT +
          onItems(
            "items_ins",
            "INSERT",
            "WITH CHECK (id IN (SELECT public.g()) OR doc_id IN (SELECT public.f()))"
          )
      )
    ).toEqual({
      diagnostics: [refusal("g", "checkOwnKey")],
      functions: [verdict("f", "docs", ["docs.docs_read", "items.items_ins"])],
    })
  })

  it("refuses a key atom in a check beside a self-carrier atom of the same function", () => {
    expect(
      judged(
        itemsFn("g") +
          ITEMS_READ +
          ITEMS_GRANT +
          onItems(
            "items_upd",
            "UPDATE",
            "USING (id IN (SELECT public.g())) WITH CHECK (id IN (SELECT public.g()) OR parent_id IN (SELECT public.g()))"
          )
      )
    ).toEqual({ diagnostics: [refusal("g", "checkOwnKey")], functions: [] })
  })

  it("accepts a self-carrier atom in a check", () => {
    expect(
      judged(
        itemsFn("g") +
          ITEMS_READ +
          ITEMS_GRANT +
          onItems(
            "items_upd",
            "UPDATE",
            "USING (id IN (SELECT public.g())) WITH CHECK (parent_id IN (SELECT public.g()))"
          )
      )
    ).toEqual({
      diagnostics: [],
      functions: [
        verdict("g", "items", ["items.items_read", "items.items_upd"]),
      ],
    })
  })

  // `readsDirectly`: політика читання C з атомом над ключем C саме з цією
  // функцією; атом над носієм на себе показує дітей, а не рядки функції.
  it("refuses a sole reading policy with a self-carrier atom as policyRoles", () => {
    expect(
      judged(
        itemsFn("g") +
          ITEMS_GRANT +
          onItems(
            "items_read",
            "SELECT",
            "USING (parent_id IN (SELECT public.g()))"
          )
      )
    ).toEqual({ diagnostics: [refusal("g", "policyRoles")], functions: [] })
  })

  it("does not count a key atom of another function in the same USING", () => {
    expect(
      judged(
        itemsFn("k") +
          itemsFn("g") +
          ITEMS_GRANT +
          onItems(
            "items_read",
            "SELECT",
            "USING (id IN (SELECT public.k()) OR parent_id IN (SELECT public.g()))"
          )
      )
    ).toEqual({
      diagnostics: [refusal("g", "policyRoles")],
      functions: [verdict("k", "items", ["items.items_read"])],
    })
  })

  // `public."x.g"` і `"public.x".g` — різні функції Postgres; склеєне через
  // `.` ім'я без лапок дало б обом `public.x.g`, і атом над ключем однієї
  // зарахувався б другій.
  it("does not count a key atom of a function whose dotted name collides", () => {
    const result = policyFunctions(
      input(
        itemsFn('"x.g"') +
          itemsFn("g").replace("public.g(", '"public.x".g(') +
          ITEMS_GRANT +
          onItems(
            "items_read",
            "SELECT",
            'USING (id IN (SELECT public."x.g"()) OR parent_id IN (SELECT "public.x".g()))'
          )
      )
    )
    expect(
      result.diagnostics.map((d) => [
        d.params?.schema,
        d.params?.name,
        d.params?.reason,
      ])
    ).toEqual([["public.x", "g", "policyRoles"]])
    expect(
      result.functions.map((f) => [f.function.schema, f.function.name])
    ).toEqual([["public", "x.g"]])
  })

  it("refuses a role that only writes P with a carrier atom and does not read C", () => {
    expect(
      judged(
        BASE +
          COMMAND_GRANT +
          onItems(
            "items_ins",
            "INSERT",
            "WITH CHECK (doc_id IN (SELECT public.f()))",
            "simetra_command"
          )
      )
    ).toEqual(refused("policyRoles"))
  })

  // Атом над носієм у читанні P показує рядки P, що посилаються на рядки
  // функції, а не самі рядки C: роль без читання C прямий виклик не отримує.
  it("refuses a role that reads P with a carrier atom and does not read C", () => {
    expect(
      judged(
        BASE +
          COMMAND_GRANT +
          "GRANT SELECT ON TABLE public.items TO simetra_command;\n" +
          onItems(
            "items_sel",
            "SELECT",
            "USING (doc_id IN (SELECT public.f()))",
            "simetra_command"
          )
      )
    ).toEqual(refused("policyRoles"))
  })

  // Діагностика, не доказ безпеки: межа C `TO` ролі лише політики на P
  // застосовна до функції, як і межа ролі будь-якого викликача.
  it("applies a RESTRICTIVE bound of C to a role of a caller on P", () => {
    expect(
      judged(
        BASE +
          COMMAND_GRANT +
          onItems(
            "items_ins",
            "INSERT",
            "WITH CHECK (doc_id IN (SELECT public.f()))",
            "simetra_command"
          ) +
          restrictive("status = 'open'", "simetra_command")
      )
    ).toEqual(refused("restrictiveBound", "policyRoles"))
  })
})

// Доказ включенням (§5.8, ADR-0178 §4): `f` кличе лише політика запису P,
// тож власної бази не має, а читання T доводить `g` — функція політики
// читання T, яку `f` звужує.
describe("policyFunctions: proof by inclusion", () => {
  const named = (name: string, body: string) =>
    fn(body).replace("public.f(", `public.${name}(`)
  /** `g` — функція читання `docs`: база доказу. */
  const READ = named("g", `SELECT d.id ${JOIN} WHERE ${ACTOR}`)
  const reads = (name: string, to = "simetra_user") =>
    policy(`id IN (SELECT public.${name}())`, { name: `read_${name}`, to })
  const INSERT = `CREATE POLICY items_ins ON public.items FOR INSERT TO simetra_user WITH CHECK (doc_id IN (SELECT public.f()));\n`
  const NESTED = "d.id IN (SELECT public.g())"
  const COMMAND_GRANT =
    "GRANT SELECT ON TABLE public.docs TO simetra_command;\n"
  const names = (sql: string) => {
    const { diagnostics, functions } = judged(sql)
    return { diagnostics, functions: functions.map((f) => f.function) }
  }
  const reasons = (sql: string) =>
    judged(sql).diagnostics.map(([, name, reason, detail]) =>
      [name, reason, detail].filter((p) => p !== undefined).join(" ")
    )

  it.each<{ name: string; body: string }>([
    { name: "IN", body: `SELECT d.id ${JOIN} WHERE ${ACTOR} AND ${NESTED}` },
    {
      name: "= ANY (ARRAY(…))",
      body: `SELECT d.id ${JOIN} WHERE ${ACTOR} AND d.id = ANY (ARRAY(SELECT public.g()))`,
    },
    {
      name: "the first conjunct, a bare column and no other actor binding",
      body: `SELECT id FROM public.docs WHERE id IN (SELECT public.g()) AND status = 'open'`,
    },
  ])("accepts a function that narrows a reading one: $name", ({ body }) => {
    expect(names(READ + reads("g") + fn(body) + INSERT + GRANT)).toEqual({
      diagnostics: [],
      functions: ["public.g", "public.f"],
    })
  })

  it("accepts a chain of two links", () => {
    expect(
      names(
        READ +
          reads("g") +
          named("h", `SELECT d.id FROM public.docs d WHERE ${NESTED}`) +
          `CREATE POLICY items_del ON public.items FOR DELETE TO simetra_user USING (doc_id IN (SELECT public.h()));\n` +
          fn(
            "SELECT d.id FROM public.docs d WHERE d.id IN (SELECT public.h())"
          ) +
          INSERT +
          GRANT
      )
    ).toEqual({
      diagnostics: [],
      functions: ["public.g", "public.h", "public.f"],
    })
  })

  it.each<{ name: string; sql: string; expected: string[] }>([
    {
      name: "without the nested atom",
      sql: READ + reads("g") + fn() + INSERT + GRANT,
      expected: ["public.f policyRoles"],
    },
    {
      name: "when g reads T only for another role",
      sql:
        READ +
        reads("g", "simetra_command") +
        where(NESTED) +
        INSERT +
        GRANT +
        COMMAND_GRANT,
      expected: ["public.f policyRoles"],
    },
    {
      name: "when the atom is under OR",
      sql:
        READ +
        reads("g") +
        where(`(${NESTED} OR d.status = 'open')`) +
        INSERT +
        GRANT,
      expected: ["public.f policyRoles"],
    },
    {
      name: "when the atom is in ON, not in WHERE",
      sql:
        READ +
        reads("g") +
        fn(`SELECT d.id ${JOIN} AND ${NESTED} WHERE ${ACTOR}`) +
        INSERT +
        GRANT,
      expected: ["public.f policyRoles"],
    },
    {
      name: "when the atom is over another column of T",
      sql:
        READ +
        reads("g") +
        where("d.owner_id IN (SELECT public.g())") +
        INSERT +
        GRANT,
      expected: ["public.f policyRoles"],
    },
    {
      name: "when the atom is over a column of another input",
      sql:
        READ +
        reads("g") +
        where("m.id IN (SELECT public.g())") +
        INSERT +
        GRANT,
      expected: ["public.f policyRoles"],
    },
    {
      name: "when g is a policy function of another table",
      sql:
        named(
          "g",
          "SELECT i.id FROM public.items i WHERE i.owner_id = (SELECT simetra.current_user_id())"
        ) +
        policy("id IN (SELECT public.g())", { name: "read_g", on: "items" }) +
        "GRANT SELECT ON TABLE public.items TO simetra_user;\n" +
        where(NESTED) +
        INSERT +
        GRANT,
      expected: ["public.f policyRoles"],
    },
    {
      name: "when g itself is outside the form",
      sql:
        named("g", `SELECT d.id ${JOIN} WHERE ${ACTOR}`).replace(
          "STABLE",
          "VOLATILE"
        ) +
        reads("g") +
        where(NESTED) +
        INSERT +
        GRANT,
      expected: ["public.g volatility", "public.f policyRoles"],
    },
    {
      name: "when the functions form a cycle and none has a base",
      sql:
        named(
          "g",
          `SELECT d.id ${JOIN} WHERE ${ACTOR} AND d.id IN (SELECT public.f())`
        ) +
        `CREATE POLICY items_del ON public.items FOR DELETE TO simetra_user USING (doc_id IN (SELECT public.g()));\n` +
        where(NESTED) +
        INSERT +
        GRANT,
      expected: ["public.g policyRoles", "public.f policyRoles"],
    },
    {
      name: "when f lacks a RESTRICTIVE bound of T that g carries",
      sql:
        named("g", `SELECT d.id ${JOIN} WHERE ${ACTOR} AND d.status = 'open'`) +
        reads("g") +
        where(NESTED) +
        INSERT +
        GRANT +
        restrictive("status = 'open'"),
      expected: ["public.f restrictiveBound"],
    },
  ])("refuses $name", ({ sql, expected }) => {
    expect(reasons(sql).sort()).toEqual(expected.sort())
  })

  // Прив'язка до актора доводить зв'язок з актором, а не право читати рядок:
  // `docs` — будь-яка T, чиї ключі прямий виклик віддав би через спільну
  // команду (для таблиці користувачів — id співчленів).
  it("refuses keys reached through a shared membership, even beside an atom of another function not over the key of T", () => {
    const shared = `SELECT d.id FROM public.docs d JOIN public.members m2 ON m2.user_id = d.id JOIN public.members m ON m.team_id = m2.team_id WHERE ${ACTOR}`
    expect(
      reasons(
        READ +
          reads("g") +
          fn(`${shared} AND m2.id IN (SELECT public.g())`) +
          INSERT +
          GRANT
      )
    ).toEqual(["public.f policyRoles"])
  })
})

// ADR-0160: зовнішня роль у `TO` дозволена, але `EXECUTE` дістає лише з тими
// самими доказами, що й роль запиту: інакше прямий виклик віддав би їй ключі
// рядків, яких вона не читає.
describe("policyFunctions: an external role in TO", () => {
  const BOTH = policy(undefined, { to: "simetra_user, app_bridge" })
  const READS = "GRANT SELECT ON TABLE public.docs TO app_bridge;\n"

  it("derives EXECUTE for it beside the query role", () => {
    const { diagnostics, functions } = judged(fn() + BOTH + GRANT + READS)
    expect(diagnostics).toEqual([])
    expect(functions).toEqual([
      expect.objectContaining({
        purposes: ["user"],
        externalRoles: ["app_bridge"],
      }),
    ])
  })

  it.each([
    ["without SELECT on T", fn() + BOTH + GRANT],
    [
      "that only a policy over a narrower condition lets read T",
      fn() +
        POLICY +
        policy(undefined, { name: "w", cmd: "DELETE", to: "app_bridge" }) +
        policy("status = 'open'", { name: "r", to: "app_bridge" }) +
        GRANT +
        READS,
    ],
    [
      "that is a predefined pg_ role",
      fn() +
        policy(undefined, { to: "simetra_user, pg_monitor" }) +
        GRANT +
        "GRANT SELECT ON TABLE public.docs TO pg_monitor;\n",
    ],
  ])("refuses a role %s", (_case, sql) => {
    expect(judged(sql)).toEqual(refused("policyRoles"))
  })
})

describe("policyFunctions: recognition", () => {
  it("skips an invoker function and another platform form", () => {
    const forms: PlatformFormSource[] = [
      { function: { schema: "public", name: "f" }, form: "setFunction" },
    ]
    expect(judged(fn() + POLICY + GRANT, { forms })).toEqual({
      diagnostics: [],
      functions: [],
    })
    expect(
      judged(fn(undefined, { shell: "STABLE SET search_path = ''" }) + POLICY)
    ).toEqual({ diagnostics: [], functions: [] })
  })

  it("refuses a policy that calls a values function of a dimension", () => {
    const forms: PlatformFormSource[] = [
      { function: { schema: "public", name: "f" }, form: "dimension" },
    ]
    expect(judged(fn() + POLICY + GRANT, { forms })).toEqual(
      refused("policyShape")
    )
  })

  it("refuses a values function of a dimension in its own shape (SETOF text, invoker)", () => {
    const forms: PlatformFormSource[] = [
      { function: { schema: "public", name: "f" }, form: "dimension" },
    ]
    const values = fn("SELECT r.code FROM public.codes r", {
      returns: "SETOF text",
      shell: `STABLE SET search_path = '' ${PINNED}`,
    })
    expect(
      judged(values + policy("id IN (SELECT public.f())") + GRANT, { forms })
    ).toEqual(refused("policyShape"))
  })

  // Вердикт межі запам'ятовується: спільна ланка, вже відмовлена для однієї
  // функції політики, не проходить для другої.
  it("refuses every policy function whose bound reaches the same refused helper", () => {
    const g = fn(
      `SELECT d.id ${JOIN} WHERE ${ACTOR} AND d.team_id IN (SELECT public.vis())`
    ).replace("public.f(", "public.g(")
    const sql =
      "CREATE FUNCTION public.vis() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT s.id FROM public.secrets s $$;\n" +
      where("d.team_id IN (SELECT public.vis())") +
      g +
      policy("id IN (SELECT public.f()) OR id IN (SELECT public.g())") +
      GRANT +
      restrictive("team_id IN (SELECT public.vis())")
    expect(judged(sql).diagnostics).toEqual([
      [
        "sql.policy-helper-correlated",
        "public.f",
        "restrictiveBound",
        undefined,
      ],
      [
        "sql.policy-helper-correlated",
        "public.g",
        "restrictiveBound",
        undefined,
      ],
    ])
  })

  // Цикл ланок межі — fail-closed: ланка, якої обхід досяг удруге під час
  // її ж обходу, не проходить, тож тимчасового вердикту, що міг би
  // залишитися за іншою ланкою циклу, немає. Порядок кандидатів неважливий.
  it.each(["f first", "g first"])(
    "refuses both policy functions whose bounds reach a cycle of helpers (%s)",
    (order) => {
      const helpers =
        "CREATE FUNCTION public.a() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT public.b(); SELECT s.id FROM public.secrets s $$;\n" +
        "CREATE FUNCTION public.b() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT public.a() $$;\n"
      const g =
        fn(
          `SELECT s.id FROM public.secrets s JOIN public.members m ON m.id = s.id WHERE ${ACTOR} AND s.id IN (SELECT public.b())`
        ).replace("public.f(", "public.g(") +
        "CREATE POLICY secrets_read ON public.secrets FOR SELECT TO simetra_user USING (id IN (SELECT public.g()));\n" +
        "GRANT SELECT ON TABLE public.secrets TO simetra_user;\n" +
        "CREATE POLICY secrets_lim ON public.secrets AS RESTRICTIVE FOR SELECT TO simetra_user USING (id IN (SELECT public.b()));\n"
      const f =
        where("d.team_id IN (SELECT public.a())") +
        POLICY +
        GRANT +
        restrictive("team_id IN (SELECT public.a())")
      const sql = helpers + (order === "f first" ? f + g : g + f)
      expect(
        judged(sql)
          .diagnostics.map((d) => [d[1], d[2], d[3]])
          .sort()
      ).toEqual([
        ["public.f", "restrictiveBound", undefined],
        ["public.g", "restrictiveBound", undefined],
      ])
    }
  )

  it("is a repair-class error keyed by the function", () => {
    const { diagnostics } = policyFunctions(input(fn() + POLICY))
    expect(diagnostics.map(isRepairError)).toEqual([true])
    expect(repairKeys(diagnostics)).toEqual([
      { code: "sql.policy-helper-correlated", schema: "public", name: "f" },
    ])
  })
})

describe("checkPolicyFunctionHeads", () => {
  it("judges the head of a policy function with Rule 3", () => {
    const base = input(
      where("pg_catalog.inet_client_addr() IS NULL") + POLICY + GRANT
    )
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
      }) +
        POLICY +
        GRANT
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
      { code: "sql.head-settings", schema: "public", name: "f" },
    ])
  })
  // Порядку одиниць компілятор не моделює: окремий `ALTER FUNCTION`, що
  // зачіпає зафіксоване налаштування, — проблема оболонки й з тим самим
  // значенням.
  it("refuses a separate ALTER FUNCTION of a pinned setting", () => {
    const base = input(
      fn() +
        "ALTER FUNCTION public.f() SET TimeZone = 'UTC';\n" +
        POLICY +
        GRANT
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
    ).toEqual([["sql.policy-helper-correlated", "public.f"]])
  })

  it("a policy function without the pinned session settings is sql.head-settings", async () => {
    expect(
      await compiled(
        POLICY_FUNCTION({
          shell: "STABLE SECURITY DEFINER SET search_path = ''",
        })
      )
    ).toEqual([["sql.head-settings", "public.f"]])
  })

  it("a policy function head that reads the connection is sql.head-not-allowed", async () => {
    expect(
      await compiled(
        POLICY_FUNCTION({
          where: ["pg_catalog.inet_client_addr() IS NOT NULL"],
        })
      )
    ).toEqual([["sql.head-not-allowed", "public.f"]])
  })
})
