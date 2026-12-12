import { describe, expect, it } from "vitest"
import { pinnedSettingsClause } from "../sql/head-settings"
import {
  CHECKLIST_TABLE,
  COMMENT_COUNTER_FILE,
  COUNT_COMMENT_SQL_FILE,
  PROJECT_CATALOG_FILE,
  TASK_FILE,
  TEAM_KIND_ID,
  TASK_NOTE_FILE,
  catalog,
  compiledPolicyDomain,
  dimensionFunction,
  promotableTaskNote,
  refAttribute,
  teamScopeKind,
  type Layer,
} from "./fixtures/rights"
import { customTable, uuid } from "./helpers"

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
   * Одиниця боргу (`sql-debt.json`) поза досяжним агентом (#725): прямий
   * виклик — попередження боргу `sql.debt-scope-set-call`, а не помилка.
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

  // Виняток боргу — лише поза досяжним агентом (#725): дослівна політика
  // боргу на таблиці з RLS, яку читає голова, — ланка голови, і там прямий
  // виклик — помилка без винятку боргу.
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

// --- Досяжне агентом: замикання обходу від ядер команд (#725) ---------------

const NOTE_LINK_FILE = "catalogs/NoteLink/NoteLink.meta.json"
const MIRROR_FILE = "custom-tables/ChecklistMirror/ChecklistMirror.meta.json"
const TAIL_FILE = "custom-tables/MirrorTail/MirrorTail.meta.json"

/** Довідник з `Ref` на прийняту `TaskNote`: ціль перевірки посилання ядра. */
const noteLink = (): Layer => ({
  [NOTE_LINK_FILE]: catalog(uuid(9701), "NoteLink", "note_link", {
    attributes: [
      refAttribute(9702, "note", "note_id", {
        kind: "CustomTable",
        name: "TaskNote",
      }),
    ],
  }),
})

const uuidColumn = (id: number, physicalName: string) => ({
  id: uuid(id),
  name: physicalName,
  physicalName,
  type: "UUID",
  notNull: true,
})

/**
 * Прийнята таблиця з FK `references` і `ON DELETE CASCADE`: видалення рядка
 * цілі видаляє її рядки посеред транзакції, що видаляє.
 */
const cascading = (
  file: string,
  id: number,
  name: string,
  physicalName: string,
  references: Record<string, unknown>
): Layer => ({
  [file]: customTable(name, {
    id: uuid(id),
    physicalName,
    scope: "none",
    columns: [uuidColumn(id + 1, "id"), uuidColumn(id + 2, "parent")],
    primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
    foreignKeys: [
      {
        name: `${physicalName}_parent_fk`,
        columns: ["parent"],
        references,
        onDelete: "cascade",
      },
    ],
  }),
})

/**
 * `checklist_mirror` — каскад з таблиці ТЧ `Task` формою `external`. Рядки ТЧ
 * і самі видаляються каскадом з `public.task`, тож ланцюжок починає вона.
 */
const mirror = (): Layer =>
  cascading(MIRROR_FILE, 9710, "ChecklistMirror", "checklist_mirror", {
    external: { schema: "public", table: CHECKLIST_TABLE, columns: ["id"] },
  })

/** `mirror_tail` — каскад з `checklist_mirror` формою `object`. */
const tail = (): Layer =>
  cascading(TAIL_FILE, 9720, "MirrorTail", "mirror_tail", {
    object: { kind: "CustomTable", name: "ChecklistMirror" },
    columns: ["id"],
  })

/** Боргова тригерна функція `name` на `table`, що читає множину `set`. */
const trigger = (table: string, name: string, set: string) =>
  `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM ${set}; RETURN OLD; END $$;\n` +
  `CREATE TRIGGER ${name} AFTER DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.${name}();\n`

interface ReachCase {
  name: string
  sql: (set: string) => Record<string, string>
  layers: Layer[]
  /** Файл об'єкта кореневої таблиці й ланцюжок від неї. */
  file: string
  chain: string
  /** Одиниця боргу з прямим викликом і її попередження. */
  debt: { file: string; unit: string }
}

const REACH: ReachCase[] = [
  {
    name: "a policy of an adopted table that a kind's Ref targets",
    sql: (set) => ({
      [SHARED]: `CREATE POLICY team_notes ON public.task_notes FOR SELECT USING (org_id IN (SELECT t.v FROM ${set} AS t(v)));\n`,
    }),
    layers: [RLS_ON, noteLink()],
    file: TASK_NOTE_FILE,
    chain: "public.task_notes → policy:public.task_notes.team_notes",
    debt: { file: SHARED, unit: "policy:public.task_notes.team_notes" },
  },
  {
    name: "a trigger of a table with an external-FK cascade onto a tabular section table",
    sql: (set) => ({
      [SHARED]: trigger("checklist_mirror", "mirror_gone", set),
    }),
    layers: [mirror()],
    file: TASK_FILE,
    chain: `public.task → public.${CHECKLIST_TABLE} → public.checklist_mirror → trigger:public.checklist_mirror.mirror_gone → public.mirror_gone`,
    debt: { file: SHARED, unit: "function:public.mirror_gone()" },
  },
  {
    name: "a trigger at the far end of an adopted-to-adopted cascade chain",
    sql: (set) => ({ [SHARED]: trigger("mirror_tail", "tail_gone", set) }),
    layers: [mirror(), tail()],
    file: TASK_FILE,
    chain: `public.task → public.${CHECKLIST_TABLE} → public.checklist_mirror → public.mirror_tail → trigger:public.mirror_tail.tail_gone → public.tail_gone`,
    debt: { file: SHARED, unit: "function:public.tail_gone()" },
  },
]

describe("sql.scope-set-direct-call: debt reachable by an agent is no exception (#725)", () => {
  it.each(REACH)(
    "$name: a direct call is refused along the chain from the root table",
    async (form) => {
      expect(await findings(form.sql(DIRECT), form.layers)).toEqual([
        {
          code: "sql.scope-set-direct-call",
          severity: "error",
          file: form.file,
          unit: form.chain,
          call: "public.team_ids",
          kind: TEAM_KIND_ID,
        },
        {
          code: "sql.debt-scope-set-call",
          severity: "warning",
          file: form.debt.file,
          unit: form.debt.unit,
          call: "public.team_ids",
          kind: TEAM_KIND_ID,
        },
      ])
    }
  )

  // Крок досяжності судить лише прямий виклик множини: тригер таблиці, яку
  // читає голова, форму голови (`plpgsql`, запис) не проходить і не мусить.
  it("a trigger of a table a head reads is not judged by the head form", async () => {
    expect(
      await findings(
        {
          [PROJECT_MODULE]: `CREATE FUNCTION public.project_notes() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT n.id FROM public.task_notes n $$;\n`,
          // Читання налаштування голова не робить (`setting`), борг — може.
          [SHARED]: trigger(
            "task_notes",
            "notes_gone",
            "current_setting('application_name')"
          ),
        },
        []
      )
    ).toEqual([])
  })

  it.each(REACH)(
    "$name: the same SQL through the wrapper compiles",
    async (form) => {
      expect(await findings(form.sql(WRAPPER), form.layers)).toEqual([])
    }
  )
})
