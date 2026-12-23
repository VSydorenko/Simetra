import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  diagnostic,
  repairKeys,
  type Diagnostic,
  type DiagnosticParams,
  type RuleCode,
} from "../diagnostics"
import { pinnedSettingsClause } from "../sql/head-settings"
import {
  CHECKLIST_TABLE,
  COMMENT_COUNTER_FILE,
  COUNT_COMMENT_SQL_FILE,
  PROJECT_CATALOG_FILE,
  TEAM_KIND_ID,
  TASK_NOTE_FILE,
  catalog,
  compiledPolicyDomain,
  dimensionFunction,
  policyDomain,
  promotableTaskNote,
  refAttribute,
  teamScopeKind,
  type Layer,
} from "./fixtures/rights"
import { policyFiles } from "./fixtures/policy-function"
import {
  SCOPE_FUNCTIONS_FILE,
  acceptDebt,
  customTable,
  project,
  uuid,
} from "./helpers"

/*
 * Р-F1-10 (`docs/architecture/application-sql.md` «Виклики функцій платформи»):
 * SQL застосунку кличе дослівну функцію множини виду лише через обгортку
 * `simetra.rights_scope_set` — закріплення скоупу й знімок актора звужують лише
 * її. Кожна форма, борг включно, — прямий виклик дає одну помилку
 * `sql.scope-set-direct-call` на місці виклику (`checkFunctionCallers`), той
 * самий SQL через обгортку — без помилок. Функції значень виміру обгортки не
 * мають: їхній прямий виклик — `sql.dimension-values-direct-call`.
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
}

const FORMS: Form[] = [
  {
    name: "closed module function (head)",
    sql: (set) => ({ [PROJECT_MODULE]: query("public.project_teams", set) }),
    file: PROJECT_MODULE,
    unit: "function:public.project_teams()",
  },
  {
    name: "subscription handler (head)",
    sql: (set) => ({
      [COUNT_COMMENT_SQL_FILE]: `CREATE FUNCTION public.count_comment() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN PERFORM ${set}; RETURN NEW; END $$;`,
    }),
    file: COUNT_COMMENT_SQL_FILE,
    unit: "function:public.count_comment()",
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
    unit: "function:public.region_ids()",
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
    unit: "domain:public.team_ref",
  },
  {
    name: "view (expression unit)",
    sql: (set) => ({
      [SHARED]: `CREATE VIEW public.my_teams WITH (security_invoker = true) AS SELECT t.v FROM ${set} AS t(v);\n`,
    }),
    file: SHARED,
    unit: "view:public.my_teams",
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
  },
  {
    name: "policy function in a closed schema",
    sql: (set) => ({
      [SHARED]:
        query("sets.mine", set, `STABLE SECURITY DEFINER ${PINNED}`) +
        `CREATE POLICY team_notes ON public.task_notes FOR SELECT TO simetra_user USING (org_id IN (SELECT sets.mine()));\n`,
    }),
    layers: () => [RLS_ON],
    file: SHARED,
    unit: "function:sets.mine()",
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
  },
]

/** Відмова прямого виклику `public.team_ids` на місці виклику. */
const refusal = (file: string, unit: string) => ({
  code: "sql.scope-set-direct-call",
  file,
  unit,
  call: "public.team_ids",
  kind: TEAM_KIND_ID,
})

/** Помилки компіляції; у відмов прямого виклику — ще й місце. */
async function findings(
  sql: Record<string, string>,
  layers: Layer[],
  options: { repair?: true } = {}
) {
  // Функцію множини `public.team_ids` дає фікстура (`SCOPE_FUNCTIONS_FILE`).
  const result = await compiledPolicyDomain(
    sql,
    [teamScopeKind(), promotableTaskNote(), ...layers],
    options
  )
  return result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => ({
      code: d.code,
      file: d.file,
      ...(d.code === "sql.scope-set-direct-call"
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
    "$name: a direct call is refused where it stands",
    async (form) => {
      expect(await errorsOf(form, DIRECT)).toEqual([
        refusal(form.file, form.unit),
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
      `If this call passes arguments, it means an overload of public.team_ids, not the function itself: give the overload another name and call it by that name. Otherwise: Call ${WRAPPER} instead: the scope pin and the actor snapshot narrow only that call. An external role cannot execute it: a policy with such a role in TO calls a policy function in a closed schema, and that function calls ${WRAPPER}. If adding the scope kind was refused with this error, nothing was written: write the kind into project.meta.json yourself with "id": "${TEAM_KIND_ID}", remove the record of public.team_ids from its .functions.json, if there is one, and make the replacements.`,
    ])
  })

  // Заміна з порожнім id не компілювалася б: спершу id дає `simetra fix`.
  it("a kind without an id: the hint asks for simetra fix and prints no replacement", async () => {
    const kinds = (
      teamScopeKind()["project.meta.json"] as {
        scopeKinds: Record<string, unknown>[]
      }
    ).scopeKinds.map(({ id, ...kind }) =>
      id === TEAM_KIND_ID ? kind : { id, ...kind }
    )
    const result = await compiledPolicyDomain(
      { [PROJECT_MODULE]: query("public.project_teams", DIRECT) },
      [{ "project.meta.json": { scopeKinds: kinds } }, promotableTaskNote()]
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "sql.scope-set-direct-call")
        .map((d) => d.hint)
    ).toEqual([
      "If this call passes arguments, it means an overload of public.team_ids, not the function itself: give the overload another name and call it by that name. Otherwise: Run simetra fix to assign ids. Then compile again: the replacement carries the id of the kind.",
    ])
  })

  it.each(FORMS)(
    "$name: the same SQL through the wrapper compiles",
    async (form) => {
      expect(await errorsOf(form, WRAPPER)).toEqual([])
    }
  )
})

// --- Борг, який виконує транзакція агента (#725) -----------------------------

const NOTE_LINK_FILE = "catalogs/NoteLink/NoteLink.meta.json"
const MIRROR_FILE = "custom-tables/ChecklistMirror/ChecklistMirror.meta.json"
const TAIL_FILE = "custom-tables/MirrorTail/MirrorTail.meta.json"

const TASK_NOTE_REF = { kind: "CustomTable", name: "TaskNote" }

/** Довідник з `Ref` на прийняту `TaskNote`: ціль перевірки посилання ядра. */
const noteLink = (): Layer => ({
  [NOTE_LINK_FILE]: catalog(uuid(9701), "NoteLink", "note_link", {
    attributes: [refAttribute(9702, "note", "note_id", TASK_NOTE_REF)],
  }),
})

/** Те саме поліморфним `Ref` (`allowedTypes`). */
const noteLinkPolymorphic = (): Layer => ({
  [NOTE_LINK_FILE]: catalog(uuid(9701), "NoteLink", "note_link", {
    attributes: [
      {
        id: uuid(9702),
        name: "note",
        physicalName: "note_id",
        type: "Ref",
        allowedTypes: [TASK_NOTE_REF, { kind: "Document", name: "Task" }],
      },
    ],
  }),
})

const uuidColumn = (
  id: number,
  physicalName: string,
  rest: Record<string, unknown> = { notNull: true }
) => ({
  id: uuid(id),
  name: physicalName,
  physicalName,
  type: "UUID",
  ...rest,
})

/** Дії FK і `DEFAULT` колонки `parent` таблиці з каскадом. */
interface Cascade {
  action?: { onDelete?: string; onUpdate?: string }
  parentDefault?: string
}

/**
 * Прийнята таблиця з FK `references` і каскадною дією (`ON DELETE CASCADE`
 * за замовчуванням): зміна рядка цілі змінює її рядки посеред транзакції, що
 * змінює. `parent` без `NOT NULL`, щоб `SET NULL` був можливий.
 */
const cascading = (
  file: string,
  id: number,
  name: string,
  physicalName: string,
  references: Record<string, unknown>,
  { action = { onDelete: "cascade" }, parentDefault }: Cascade = {}
): Layer => ({
  [file]: customTable(name, {
    id: uuid(id),
    physicalName,
    scope: "none",
    columns: [
      uuidColumn(id + 1, "id"),
      uuidColumn(
        id + 2,
        "parent",
        parentDefault === undefined ? {} : { default: parentDefault }
      ),
    ],
    primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
    foreignKeys: [
      {
        name: `${physicalName}_parent_fk`,
        columns: ["parent"],
        references,
        ...action,
      },
    ],
  }),
})

/**
 * `checklist_mirror` — каскад з таблиці ТЧ `Task` формою `external`. Рядки ТЧ
 * і самі видаляються каскадом з `public.task`, тож ланцюжок починає вона.
 */
const mirror = (cascade: Cascade = {}): Layer =>
  cascading(
    MIRROR_FILE,
    9710,
    "ChecklistMirror",
    "checklist_mirror",
    { external: { schema: "public", table: CHECKLIST_TABLE, columns: ["id"] } },
    cascade
  )

const LOG_FILE = "custom-tables/MirrorLog/MirrorLog.meta.json"

/** `mirror_log`: `DEFAULT` колонки `team` — боргова функція `team_pick`. */
const mirrorLog = (): Layer => ({
  [LOG_FILE]: customTable("MirrorLog", {
    id: uuid(9730),
    physicalName: "mirror_log",
    scope: "none",
    columns: [
      uuidColumn(9731, "id"),
      uuidColumn(9732, "team", { default: "public.team_pick()" }),
    ],
    primaryKey: { name: "mirror_log_pkey", columns: ["id"] },
  }),
})

const DOMAIN_LOG_FILE = "custom-tables/DomainLog/DomainLog.meta.json"

/** `domain_log`: колонка `team` типу Raw — домен `team_ref` з `DEFAULT`. */
const domainLog = (): Layer => ({
  [DOMAIN_LOG_FILE]: customTable("DomainLog", {
    id: uuid(9740),
    physicalName: "domain_log",
    scope: "none",
    columns: [
      uuidColumn(9741, "id"),
      {
        id: uuid(9742),
        name: "team",
        physicalName: "team",
        type: "Raw",
        pgType: "public.team_ref",
      },
    ],
    primaryKey: { name: "domain_log_pkey", columns: ["id"] },
  }),
})

/** Боргова функція одного значення множини `set` (тіло без волатильності). */
const pick = (set: string) =>
  `CREATE FUNCTION public.team_pick() RETURNS uuid LANGUAGE sql AS $$ SELECT t.v FROM ${set} AS t(v) LIMIT 1 $$;\n`

/** Агрегат `team_agg`, складова якого — боргова функція, що читає `set`. */
const aggregate = (set: string) =>
  `CREATE FUNCTION public.team_step(acc uuid, v uuid) RETURNS uuid LANGUAGE sql AS $$ SELECT coalesce(acc, v, (SELECT t.v FROM ${set} AS t(v) LIMIT 1)) $$;\n` +
  `CREATE AGGREGATE public.team_agg(uuid) (SFUNC = public.team_step, STYPE = uuid);\n`

/** Тригер `name` на `table`, функція якого виконує `body`. */
const triggerDoing = (table: string, name: string, body: string) =>
  `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body}; RETURN OLD; END $$;\n` +
  `CREATE TRIGGER ${name} AFTER DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.${name}();\n`

/** `mirror_tail` — каскад з `checklist_mirror` формою `object`. */
const tail = (): Layer =>
  cascading(TAIL_FILE, 9720, "MirrorTail", "mirror_tail", {
    object: { kind: "CustomTable", name: "ChecklistMirror" },
    columns: ["id"],
  })

/** Боргова тригерна функція `name` на `table`, що читає множину `set`. */
const trigger = (table: string, name: string, set: string) =>
  triggerDoing(table, name, `PERFORM ${set}`)

interface ReachCase {
  name: string
  sql: (set: string) => Record<string, string>
  layers: Layer[]
  /** Одиниця боргу з прямим викликом. */
  unit: string
}

const REACH: ReachCase[] = [
  {
    name: "a policy of an adopted table that a kind's Ref targets",
    sql: (set) => ({
      [SHARED]: `CREATE POLICY team_notes ON public.task_notes FOR SELECT USING (org_id IN (SELECT t.v FROM ${set} AS t(v)));\n`,
    }),
    layers: [RLS_ON, noteLink()],
    unit: "policy:public.task_notes.team_notes",
  },
  {
    name: "a trigger of a table with an external-FK cascade onto a tabular section table",
    sql: (set) => ({
      [SHARED]: trigger("checklist_mirror", "mirror_gone", set),
    }),
    layers: [mirror()],
    unit: "function:public.mirror_gone()",
  },
  {
    name: "a trigger of a table with an external-FK SET NULL onto a tabular section table",
    sql: (set) => ({
      [SHARED]: trigger("checklist_mirror", "mirror_gone", set),
    }),
    layers: [mirror({ action: { onDelete: "setNull" } })],
    unit: "function:public.mirror_gone()",
  },
  {
    name: "a trigger of a table with an external-FK ON UPDATE CASCADE onto a tabular section table",
    sql: (set) => ({
      [SHARED]: trigger("checklist_mirror", "mirror_gone", set),
    }),
    layers: [mirror({ action: { onUpdate: "cascade" } })],
    unit: "function:public.mirror_gone()",
  },
  {
    name: "a policy of an adopted table that a kind's polymorphic Ref targets",
    sql: (set) => ({
      [SHARED]: `CREATE POLICY team_notes ON public.task_notes FOR SELECT USING (org_id IN (SELECT t.v FROM ${set} AS t(v)));\n`,
    }),
    layers: [RLS_ON, noteLinkPolymorphic()],
    unit: "policy:public.task_notes.team_notes",
  },
  {
    name: "an aggregate whose SFUNC reads the set, called by a reached policy",
    sql: (set) => ({
      [SHARED]:
        aggregate(set) +
        `CREATE POLICY team_notes ON public.task_notes FOR SELECT USING ((SELECT public.team_agg(v.x) FROM (VALUES (org_id)) AS v(x)) IS NOT NULL);\n`,
    }),
    layers: [RLS_ON, noteLink()],
    unit: "function:public.team_step(uuid,uuid)",
  },
  {
    name: "an aggregate whose SFUNC reads the set, called by a trigger of a cascaded table",
    sql: (set) => ({
      [SHARED]:
        aggregate(set) +
        triggerDoing(
          "checklist_mirror",
          "mirror_agg",
          "PERFORM public.team_agg(OLD.id)"
        ),
    }),
    layers: [mirror()],
    unit: "function:public.team_step(uuid,uuid)",
  },
  {
    name: "a DEFAULT of a table with an external-FK SET DEFAULT onto a tabular section table",
    sql: (set) => ({ [SHARED]: pick(set) }),
    layers: [
      mirror({
        action: { onDelete: "setDefault" },
        parentDefault: "public.team_pick()",
      }),
    ],
    unit: "function:public.team_pick()",
  },
  {
    name: "a DEFAULT of a table a reached trigger inserts into",
    sql: (set) => ({
      [SHARED]:
        pick(set) +
        triggerDoing(
          "checklist_mirror",
          "mirror_logged",
          "INSERT INTO public.mirror_log (id) VALUES (OLD.id)"
        ),
    }),
    layers: [mirror(), mirrorLog()],
    unit: "function:public.team_pick()",
  },
  {
    name: "a domain DEFAULT of a column type of a table a reached trigger inserts into",
    sql: (set) => ({
      [SHARED]:
        pick(set) +
        `CREATE DOMAIN public.team_ref AS uuid DEFAULT public.team_pick();\n` +
        triggerDoing(
          "checklist_mirror",
          "mirror_domain",
          "INSERT INTO public.domain_log (id) VALUES (OLD.id)"
        ),
    }),
    layers: [mirror(), domainLog()],
    unit: "function:public.team_pick()",
  },
  // `DEFAULT` базового домену діє на колонці типу похідного домену без
  // власного `DEFAULT`; ланцюжок називає домен колонки, базовий — його крок.
  {
    name: "a DEFAULT of the base domain of a column type of a table a reached trigger inserts into",
    sql: (set) => ({
      [SHARED]:
        pick(set) +
        `CREATE DOMAIN public.team_base AS uuid DEFAULT public.team_pick();\n` +
        `CREATE DOMAIN public.team_ref AS public.team_base;\n` +
        triggerDoing(
          "checklist_mirror",
          "mirror_domain",
          "INSERT INTO public.domain_log (id) VALUES (OLD.id)"
        ),
    }),
    layers: [mirror(), domainLog()],
    unit: "function:public.team_pick()",
  },
  // Некваліфікований базовий тип збігається з доменом будь-якої схеми — і з
  // самим собою: обхід не зациклюється й доходить до однойменного домену.
  {
    name: "a DEFAULT of an unqualified base domain named like the column domain",
    sql: (set) => ({
      [SHARED]:
        pick(set) +
        `CREATE DOMAIN extensions.team_ref AS uuid DEFAULT public.team_pick();\n` +
        `CREATE DOMAIN public.team_ref AS team_ref;\n` +
        triggerDoing(
          "checklist_mirror",
          "mirror_domain",
          "INSERT INTO public.domain_log (id) VALUES (OLD.id)"
        ),
    }),
    layers: [mirror(), domainLog()],
    unit: "function:public.team_pick()",
  },
  {
    name: "a trigger at the far end of an adopted-to-adopted cascade chain",
    sql: (set) => ({ [SHARED]: trigger("mirror_tail", "tail_gone", set) }),
    layers: [mirror(), tail()],
    unit: "function:public.tail_gone()",
  },
]

describe("sql.scope-set-direct-call: debt reachable by an agent is no exception (#725)", () => {
  it.each(REACH)(
    "$name: a direct call is refused where it stands",
    async (form) => {
      expect(await findings(form.sql(DIRECT), form.layers)).toEqual([
        refusal(SHARED, form.unit),
      ])
    }
  )

  // Читання таблиці головою не робить її тригер ланкою: форму голови
  // (`plpgsql`, запис) він не проходить і не мусить.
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

  it("a call reached by a head and by a command core is one error where it stands", async () => {
    expect(
      await findings(
        {
          [PROJECT_MODULE]: `CREATE FUNCTION public.project_notes() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT n.id FROM public.task_notes n $$;\n`,
          [SHARED]: `CREATE POLICY team_notes ON public.task_notes FOR SELECT USING (org_id IN (SELECT t.v FROM ${DIRECT} AS t(v)));\n`,
        },
        [RLS_ON, noteLink()]
      )
    ).toEqual([refusal(SHARED, "policy:public.task_notes.team_notes")])
  })

  it.each(REACH)(
    "$name: the same SQL through the wrapper compiles",
    async (form) => {
      expect(await findings(form.sql(WRAPPER), form.layers)).toEqual([])
    }
  )
})

// Режим ремонту рання помилка не спиняє, тож місце бачать і судді голів, доменів
// та функцій політик: другої помилки на той самий виклик вони не додають.
describe("sql.scope-set-direct-call in repair mode: one error per call site", () => {
  it.each([
    ...FORMS.map(({ name, sql, layers, file, unit }) => ({
      name,
      sql: sql(DIRECT),
      layers: layers?.(DIRECT) ?? [],
      expected: refusal(file, unit),
    })),
    ...REACH.map(({ name, sql, layers, unit }) => ({
      name,
      sql: sql(DIRECT),
      layers,
      expected: refusal(SHARED, unit),
    })),
  ])("$name", async ({ sql, layers, expected }) => {
    expect(await findings(sql, layers, { repair: true })).toEqual([expected])
  })
})

// Тіло функції множини судиться як власний корінь: його вади не лягають на
// голову, що її кличе, інакше режим ремонту лишався б без моделі.
describe("a head calling a set function is not charged with its body", () => {
  const ORG_ASSIGNMENTS = "public.org_role_assignments"
  const teamIds = (body: string, pinned = PINNED) =>
    `CREATE FUNCTION public.team_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${pinned} AS $$ ${body} $$;\n`

  it.each([
    {
      name: "a body that reads a rights table",
      set: teamIds(`SELECT a.id FROM ${ORG_ASSIGNMENTS} a`),
      own: [],
    },
    {
      name: "a shell with another TimeZone",
      set: teamIds(
        "SELECT NULL::uuid",
        PINNED.replace("'UTC'", "'Europe/Kyiv'")
      ),
      own: [{ code: "sql.head-settings", file: SCOPE_FUNCTIONS_FILE }],
    },
  ])("$name", async ({ set, own }) => {
    const sql = {
      [SHARED]: query(
        "public.region_ids",
        DIRECT,
        `STABLE SECURITY DEFINER ${PINNED}`
      ),
      [SCOPE_FUNCTIONS_FILE]: set,
    }
    const layers = [dimensionFunction()]
    const all = [teamScopeKind(), promotableTaskNote(), ...layers]
    expect(await findings(sql, layers, { repair: true })).toEqual([
      ...own,
      refusal(SHARED, "function:public.region_ids()"),
    ])
    expect(
      (await compiledPolicyDomain(sql, all, { repair: true })).model
    ).toBeDefined()
    expect((await compiledPolicyDomain(sql, all)).model).toBeUndefined()
  })

  // Запис `r.team_ids` кличе перевантаження з параметром: місце відмовляє
  // збирач, а тіло перевантаження голові не належить.
  it("an overload called as a column: r.team_ids", async () => {
    const sql = {
      [SHARED]:
        `CREATE FUNCTION public.region_ids() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' ${PINNED} AS $$ SELECT t.v FROM public.region_teams t $$;\n` +
        "CREATE VIEW public.region_teams WITH (security_invoker = true) AS SELECT r.team_ids AS v FROM public.region r;\n" +
        `CREATE FUNCTION public.team_ids(r public.region) RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT a.id FROM ${ORG_ASSIGNMENTS} a $$;\n`,
    }
    const layers = [dimensionFunction()]
    expect(await findings(sql, layers, { repair: true })).toEqual([
      refusal(SHARED, "view:public.region_teams"),
    ])
    expect(
      (
        await compiledPolicyDomain(
          sql,
          [teamScopeKind(), promotableTaskNote(), ...layers],
          { repair: true }
        )
      ).model
    ).toBeDefined()
  })
})

// Відоме обмеження (спека декларацій функцій §5.8): функцію впізнають за
// схемою й іменем, а не за підписом, тож виклик перевантаження теж відмовлено.
describe("an overload of a set function shares its refusal", () => {
  const overload = (name: string) => ({
    [SHARED]:
      `CREATE FUNCTION public.${name}(p_id uuid) RETURNS uuid LANGUAGE sql STABLE SET search_path = '' AS $$ SELECT p_id $$;\n` +
      `CREATE VIEW public.region_teams WITH (security_invoker = true) AS SELECT public.${name}(r.id) AS v FROM public.region r;\n`,
  })

  it.each([
    {
      name: "the same name is refused",
      fn: "team_ids",
      expected: [refusal(SHARED, "view:public.region_teams")],
    },
    { name: "another name compiles", fn: "team_of", expected: [] },
  ])("$name", async ({ fn, expected }) => {
    expect(await findings(overload(fn), [])).toEqual(expected)
  })

  // Заміна з підказки змінила б зміст виклику з аргументами.
  it.each<{ code: RuleCode; params: DiagnosticParams }>([
    {
      code: "sql.scope-set-direct-call",
      params: { kind: TEAM_KIND_ID, wrapper: WRAPPER },
    },
    {
      code: "sql.dimension-values-direct-call",
      params: { dimension: "region" },
    },
  ])(
    "$code: the hint names another name as the way out",
    ({ code, params }) => {
      const { hint } = diagnostic(code, SHARED, "", {
        unit: "view:public.v",
        call: "public.f",
        name: "f",
        ...params,
      })
      expect(hint).toContain(
        "an overload of public.f, not the function itself: give the overload another name"
      )
    }
  )
})

/*
 * Збирач знає функцію множини, лише коли вона є в SQL. Поки її немає, кликати
 * нічого, а проєкт відмовляє помилка поза класом ремонту; щойно вона з'явиться,
 * ті самі місця відмовляє збирач.
 */
describe("a set function the metadata names but no file creates", () => {
  const CALLS = {
    [SHARED]: `CREATE DOMAIN public.team_ref AS uuid CHECK (VALUE IS DISTINCT FROM ${DIRECT});\n`,
  }
  const layers = [mirror({ parentDefault: DIRECT })]

  it("is refused as missing, without a model in repair mode either", async () => {
    // Без `DEFAULT` таблиці: його виклик відмовив би й перелік виразів, і
    // відсутність моделі не доводила б, що її прибирає саме ця помилка.
    const result = await compiledPolicyDomain(
      { ...CALLS, [SCOPE_FUNCTIONS_FILE]: "" },
      [teamScopeKind(), promotableTaskNote()],
      { repair: true }
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => d.code)
    ).toEqual(["scope.set-function-missing"])
    expect(result.model).toBeUndefined()
  })

  it("once created, is refused at both call sites", async () => {
    expect(await findings(CALLS, layers)).toEqual([
      refusal(MIRROR_FILE, "public.checklist_mirror"),
      refusal(SHARED, "domain:public.team_ref"),
    ])
  })
})

describe("a set function has no allowed caller", () => {
  const TEAM_IDS = (set: string) =>
    query("public.team_ids", set, `STABLE SECURITY DEFINER ${PINNED}`)

  // Сусід, що сам є функцією політики у відкритій схемі, іншу функцію політики
  // тієї самої схеми кликати може, а функцію множини — ні.
  it("refuses a policy function of the same schema", async () => {
    expect(
      await findings(
        {
          [SHARED]:
            query("public.mine", DIRECT, `STABLE SECURITY DEFINER ${PINNED}`) +
            `CREATE POLICY team_notes ON public.task_notes FOR SELECT TO simetra_user USING (org_id IN (SELECT public.mine()));\n`,
        },
        [RLS_ON]
      )
    ).toEqual([
      { code: "sql.policy-helper-correlated", file: SHARED },
      refusal(SHARED, "function:public.mine()"),
    ])
  })

  it("refuses the set function itself", async () => {
    expect(
      await findings({ [SCOPE_FUNCTIONS_FILE]: TEAM_IDS(DIRECT) }, [])
    ).toEqual([refusal(SCOPE_FUNCTIONS_FILE, "function:public.team_ids()")])
  })

  it("refuses another set function", async () => {
    const org: Layer = {
      "project.meta.json": {
        scopeKinds: [
          ...(teamScopeKind()["project.meta.json"] as { scopeKinds: object[] })
            .scopeKinds,
          {
            id: uuid(9750),
            name: "crew",
            physicalName: "crew_id",
            root: {
              external: { schema: "public", table: "crews", column: "id" },
            },
            setFunction: { schema: "public", name: "crew_ids" },
          },
        ],
      },
    }
    expect(
      await findings(
        {
          [SCOPE_FUNCTIONS_FILE]:
            TEAM_IDS("(VALUES (NULL::uuid))") +
            query(
              "public.crew_ids",
              DIRECT,
              `STABLE SECURITY DEFINER ${PINNED}`
            ),
        },
        [org]
      )
    ).toEqual([refusal(SCOPE_FUNCTIONS_FILE, "function:public.crew_ids()")])
  })
})

/*
 * Проєкт лише з виміром: видів скоупу немає, функцій політик теж, тож збирач
 * мусить судити з самих метаданих.
 */
describe("sql.dimension-values-direct-call: a project with a dimension only", () => {
  const DIMS = query(
    "tools.dims",
    "public.docs",
    `STABLE SECURITY DEFINER ${PINNED}`
  )
    .replace("t.v", "t.id")
    .replace("AS t(v)", "t")
  const dimensionOnly = async (
    sql: string,
    options: { repair?: true } = {},
    dims = DIMS
  ) => {
    const files = policyFiles(dims + sql)
    files.set(
      "project.meta.json",
      JSON.stringify(
        project({
          accessDimensions: [
            {
              id: uuid(7061),
              name: "region",
              target: { kind: "Catalog", name: "Users" },
              values: { function: { schema: "tools", name: "dims" } },
            },
          ],
        })
      )
    )
    return compile(await acceptDebt(files), options)
  }
  const errors = (diagnostics: readonly Diagnostic[]) =>
    diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => [d.code, d.params?.unit, d.params?.call, d.params?.dimension])
  const POLICY = `CREATE POLICY docs_read ON public.docs FOR SELECT TO simetra_user USING (id IN (SELECT tools.dims()));\n`

  it("compiles without a direct call", async () => {
    expect(errors((await dimensionOnly("")).diagnostics)).toEqual([])
  })

  it.each([
    { name: "a policy", sql: POLICY, unit: "policy:public.docs.docs_read" },
    {
      name: "a definer function",
      sql:
        query("tools.w", "tools.dims()", "STABLE SECURITY DEFINER") +
        "REVOKE EXECUTE ON FUNCTION tools.w() FROM PUBLIC, simetra_anon, simetra_user;\n",
      unit: "function:tools.w()",
    },
    {
      // Голова: обхід у тіло `tools.dims` не заходить, відмовляє лише збирач.
      name: "a policy function (head)",
      sql:
        query(
          "sets.mine",
          "tools.dims()",
          `STABLE SECURITY DEFINER ${PINNED}`
        ) + POLICY.replace("tools.dims()", "sets.mine()"),
      unit: "function:sets.mine()",
    },
    {
      name: "a view",
      sql: "CREATE VIEW public.v WITH (security_invoker = true) AS SELECT d.v FROM tools.dims() AS d(v);\n",
      unit: "view:public.v",
    },
  ])("refuses $name", async ({ sql, unit }) => {
    expect(errors((await dimensionOnly(sql)).diagnostics)).toEqual([
      ["sql.dimension-values-direct-call", unit, "tools.dims", "region"],
    ])
  })

  it("a missing values function leaves no model in repair mode", async () => {
    const { diagnostics, model } = await dimensionOnly("", { repair: true }, "")
    expect(errors(diagnostics).map(([code]) => code)).toEqual([
      "rights.dimension-function-missing",
    ])
    expect(model).toBeUndefined()
  })

  it("is a repair-class error keyed by the called function", async () => {
    const strict = await dimensionOnly(POLICY)
    expect(repairKeys(strict.diagnostics)).toEqual([
      {
        code: "sql.dimension-values-direct-call",
        schema: "tools",
        name: "dims",
      },
    ])
    expect(strict.model).toBeUndefined()
    const repair = await dimensionOnly(POLICY, { repair: true })
    expect(repair.ok).toBe(false)
    expect(repair.model).toBeDefined()
  })
})

describe("sql.scope-set-direct-call: the repair class", () => {
  it("is keyed by the called function, and repair returns the model", async () => {
    const files = await acceptDebt(
      new Map([
        ...policyDomain(teamScopeKind(), promotableTaskNote()),
        [SHARED, pick(DIRECT)],
      ])
    )
    const strict = await compile(files)
    expect(repairKeys(strict.diagnostics)).toEqual([
      { code: "sql.scope-set-direct-call", schema: "public", name: "team_ids" },
    ])
    expect(strict.model).toBeUndefined()
    const repair = await compile(files, { repair: true })
    expect(repair.ok).toBe(false)
    expect(repair.model).toBeDefined()
  })

  // Голову в режимі ремонту судить і стадія 5: ключ лишається один.
  it("keeps the key when a head makes the call", async () => {
    const files = await acceptDebt(
      new Map([
        ...policyDomain(teamScopeKind(), promotableTaskNote()),
        [PROJECT_MODULE, query("public.project_teams", DIRECT)],
      ])
    )
    const { diagnostics } = await compile(files, { repair: true })
    expect(repairKeys(diagnostics)).toEqual([
      { code: "sql.scope-set-direct-call", schema: "public", name: "team_ids" },
    ])
  })
})

// Виклик без схеми вже відмовляє суддя тіла, виразу чи голови; збирач другої
// помилки не додає.
describe("an unqualified call of a set function is left to its own judge", () => {
  it.each([
    {
      name: "a function body",
      sql: {
        [SHARED]: `CREATE FUNCTION public.w() RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = public AS $$ SELECT team_ids() $$;\n`,
      },
      code: "sql.function-body-statement",
    },
    {
      name: "a view",
      sql: {
        [SHARED]:
          "CREATE VIEW public.v WITH (security_invoker = true) AS SELECT team_ids() AS id;\n",
      },
      code: "sql.expression-call-not-allowed",
    },
    {
      name: "CHECK of a domain",
      sql: {
        [SHARED]:
          "CREATE DOMAIN public.team_ref AS uuid CHECK (VALUE IS DISTINCT FROM team_ids());\n",
      },
      code: "sql.domain-check-not-allowed",
    },
    {
      name: "a head with an empty path",
      sql: { [PROJECT_MODULE]: query("public.project_teams", "team_ids()") },
      code: "sql.head-not-allowed",
    },
  ])("$name", async ({ sql, code }) => {
    expect((await findings(sql, [])).map((d) => d.code)).toEqual([code])
  })
})
