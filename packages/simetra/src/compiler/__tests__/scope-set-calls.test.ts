import { describe, expect, it } from "vitest"
import { pinnedSettingsClause } from "../sql/head-settings"
import {
  COMMENT_COUNTER_FILE,
  COUNT_COMMENT_SQL_FILE,
  PROJECT_CATALOG_FILE,
  TEAM_KIND_ID,
  TASK_NOTE_FILE,
  compiledPolicyDomain,
  dimensionFunction,
  promotableTaskNote,
  teamScopeKind,
  type Layer,
} from "./fixtures/rights"

/*
 * Р-F1-10 (спека прав §5.3): SQL застосунку кличе дослівну функцію множини
 * виду лише через обгортку `simetra.rights_scope_set` — закріплення скоупу й
 * знімок актора звужують лише її. Кожна форма — прямий виклик дає
 * `sql.scope-set-direct-call`, той самий SQL через обгортку — без помилок.
 * Три судді: голови (`Walk.call`), одиниці-вирази (`expressionCallProblem`) і
 * решта тіл, борг включно (`checkScopeSetCalls`).
 */

const SHARED = "sql/public/shared.sql"
const PROJECT_MODULE = PROJECT_CATALOG_FILE.replace(".meta.json", ".sql")
const PINNED = pinnedSettingsClause()
const DIRECT = "public.team_ids()"
/** Виклик обгортки тим самим текстом, що пише межа тенанта (`scopeSetCall`). */
const WRAPPER = `simetra.rights_scope_set('${TEAM_KIND_ID}'::uuid)`

/** Функція-запит `name`, що читає множину виразом `set`. */
const query = (name: string, set: string, options = "STABLE") =>
  `CREATE FUNCTION ${name}() RETURNS SETOF uuid LANGUAGE sql ${options} SET search_path = '' AS $$ SELECT t.v FROM ${set} AS t(v) $$;\n`

const RLS_ON: Layer = { [TASK_NOTE_FILE]: { rowLevelSecurity: "enabled" } }

interface Form {
  name: string
  /** SQL-файли форми з викликом множини `set`. */
  sql: (set: string) => Record<string, string>
  layers?: (set: string) => Layer[]
  /** Файл і одиниця діагностики прямого виклику. */
  file: string
  unit: string
  /**
   * Одиниця боргу (`sql-debt.json`): прямий виклик — попередження боргу
   * `sql.debt-scope-set-call`, а не помилка; агент борг не досягає.
   */
  debt?: true
}

const FORMS: Form[] = [
  {
    name: "closed module function (head)",
    sql: (set) => ({ [PROJECT_MODULE]: query("public.project_teams", set) }),
    file: PROJECT_MODULE,
    unit: "public.project_teams",
  },
  {
    name: "subscription handler (head)",
    sql: (set) => ({
      [COUNT_COMMENT_SQL_FILE]: `CREATE FUNCTION public.count_comment() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN PERFORM ${set}; RETURN NEW; END $$;`,
    }),
    file: COUNT_COMMENT_SQL_FILE,
    unit: "public.count_comment",
  },
  {
    name: "dimension value function body (head)",
    sql: (set) => ({
      [SHARED]: query(
        "public.region_ids",
        set,
        `STABLE SECURITY DEFINER ${PINNED}`
      ),
    }),
    layers: () => [dimensionFunction()],
    file: SHARED,
    unit: "public.region_ids",
  },
  {
    name: "head link",
    sql: (set) => ({
      [SHARED]:
        `CREATE FUNCTION public.region_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED} AS $$ SELECT public.region_link() $$;\n` +
        query("public.region_link", set, `STABLE ${PINNED}`),
    }),
    layers: () => [dimensionFunction()],
    file: SHARED,
    unit: "function:public.region_link()",
  },
  {
    name: "CHECK of a domain (head rule)",
    sql: (set) => ({
      [SHARED]: `CREATE DOMAIN public.team_ref AS uuid CHECK (VALUE IS DISTINCT FROM ${set});\n`,
    }),
    file: SHARED,
    unit: "public.team_ref",
  },
  {
    name: "view (expression unit)",
    sql: (set) => ({
      [SHARED]: `CREATE VIEW public.my_teams WITH (security_invoker = true) AS SELECT t.v FROM ${set} AS t(v);\n`,
    }),
    file: SHARED,
    unit: "view:public.my_teams",
    debt: true,
  },
  {
    name: "CHECK of an adopted table (expression)",
    sql: () => ({}),
    layers: (set) => [
      {
        [COMMENT_COUNTER_FILE]: {
          checks: [
            {
              name: "comment_counter_team",
              expression: `comment_id IS DISTINCT FROM ${set}`,
            },
          ],
        },
      },
    ],
    file: COMMENT_COUNTER_FILE,
    unit: "public.comment_counter",
  },
  {
    name: "CustomTable verbatim policy",
    sql: (set) => ({
      [SHARED]: `CREATE POLICY team_notes ON public.task_notes FOR SELECT USING (org_id IN (SELECT t.v FROM ${set} AS t(v)));\n`,
    }),
    layers: () => [RLS_ON],
    file: SHARED,
    unit: "policy:public.task_notes.team_notes",
    debt: true,
  },
  {
    // Явна волатильність — закрита оболонка: така функція боргом не є.
    name: "closed-shell function of a shared file (not debt)",
    sql: (set) => ({
      [SHARED]: `CREATE FUNCTION public.shared_teams() RETURNS SETOF uuid LANGUAGE sql STABLE AS $$ SELECT t.v FROM ${set} AS t(v) $$;\n`,
    }),
    file: SHARED,
    unit: "function:public.shared_teams()",
  },
  {
    // Без явної волатильності функція поза закритою оболонкою — борг.
    name: "debt function",
    sql: (set) => ({
      [SHARED]: `CREATE FUNCTION public.debt_teams() RETURNS SETOF uuid LANGUAGE sql AS $$ SELECT t.v FROM ${set} AS t(v) $$;\n`,
    }),
    file: SHARED,
    unit: "function:public.debt_teams()",
    debt: true,
  },
]

const SCOPE_SET_CODES = new Set([
  "sql.scope-set-direct-call",
  "sql.debt-scope-set-call",
])

/** Помилки й діагностики правила (зокрема попередження боргу) компіляції. */
async function findings(sql: Record<string, string>, layers: Layer[]) {
  // Функцію множини `public.team_ids` дає фікстура (`SCOPE_FUNCTIONS_FILE`).
  const result = await compiledPolicyDomain(sql, [
    teamScopeKind(),
    promotableTaskNote(),
    ...layers,
  ])
  return result.diagnostics
    .filter((d) => d.severity === "error" || SCOPE_SET_CODES.has(d.code))
    .map((d) => ({
      code: d.code,
      severity: d.severity,
      file: d.file,
      ...(SCOPE_SET_CODES.has(d.code)
        ? {
            unit: d.params?.unit,
            call: d.params?.call,
            kind: d.params?.kind,
          }
        : {}),
    }))
}

const errorsOf = (form: Form, set: string) =>
  findings(form.sql(set), form.layers?.(set) ?? [])

describe("sql.scope-set-direct-call: a verbatim set function only through its wrapper (Р-F1-10)", () => {
  it.each(FORMS)(
    "$name: a direct call is refused, in debt only flagged as debt",
    async (form) => {
      expect(await errorsOf(form, DIRECT)).toEqual([
        {
          code: form.debt
            ? "sql.debt-scope-set-call"
            : "sql.scope-set-direct-call",
          severity: form.debt ? "warning" : "error",
          file: form.file,
          unit: form.unit,
          call: "public.team_ids",
          kind: TEAM_KIND_ID,
        },
      ])
    }
  )

  it("the hint names the wrapper call the tenant boundary writes", async () => {
    const result = await compiledPolicyDomain(
      { [PROJECT_MODULE]: query("public.project_teams", DIRECT) },
      [teamScopeKind(), promotableTaskNote()]
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "sql.scope-set-direct-call")
        .map((d) => d.hint)
    ).toEqual([
      `Call ${WRAPPER} instead: the scope pin and the actor snapshot narrow only that call.`,
    ])
  })

  // Борг агент не досягає лише доти, доки його не читає голова: дослівна
  // політика боргу на таблиці з RLS, яку читає голова, — ланка голови, і там
  // прямий виклик — помилка без винятку боргу.
  it("a head reading a table whose debt policy calls the set function directly is refused", async () => {
    expect(
      await findings(
        {
          [PROJECT_MODULE]: `CREATE FUNCTION public.project_notes() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT n.id FROM public.task_notes n $$;\n`,
          [SHARED]: `CREATE POLICY team_notes ON public.task_notes FOR SELECT USING (org_id IN (SELECT t.v FROM ${DIRECT} AS t(v)));\n`,
        },
        [RLS_ON]
      )
    ).toEqual([
      {
        code: "sql.scope-set-direct-call",
        severity: "error",
        file: PROJECT_MODULE,
        unit: "public.project_notes → policy:public.task_notes.team_notes",
        call: "public.team_ids",
        kind: TEAM_KIND_ID,
      },
      {
        code: "sql.debt-scope-set-call",
        severity: "warning",
        file: SHARED,
        unit: "policy:public.task_notes.team_notes",
        call: "public.team_ids",
        kind: TEAM_KIND_ID,
      },
    ])
  })

  it.each(FORMS)(
    "$name: the same SQL through the wrapper compiles",
    async (form) => {
      expect(await errorsOf(form, WRAPPER)).toEqual([])
    }
  )
})
