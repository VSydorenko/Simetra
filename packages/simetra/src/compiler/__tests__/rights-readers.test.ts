import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { RIGHTS_READERS } from "../rights/reader-table"
import type {
  Judgement,
  ObservedRelation,
  ReaderObservation,
  ReaderRow,
  RowShape,
} from "../rights/reader-types"
import { classificationProblems, observeReaders } from "../rights/readers"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { loadPlpgsqlParser, type PlpgsqlParser } from "../sql/plpgsql"
import { generatedUnit, type SqlUnit } from "../sql/units"
import {
  DIMENSION_SQL,
  INVITATIONS,
  ORG_ASSIGNMENTS_FILE,
  ORG_ROLES_FILE,
  PROJECT_FILE,
  ROLE_FILE,
  actorSnapshotDomain,
  adminRoles,
  adoptedSnapshotDomain,
  adoptedSourcesDomain,
  cappedRoles,
  commandCoreLayer,
  compileRights,
  dimensionFunction,
  policyDomain,
  secondScopeKind,
  signalTopicDomain,
  without,
  writeRoles,
  type Layer,
} from "./fixtures/rights"

const PRINCIPALS: Layer = {
  [PROJECT_FILE]: {
    database: { provider: "postgres" },
    principals: { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 },
  },
}

const FIXTURES: [string, () => Map<string, string>][] = [
  [
    "policy",
    () =>
      policyDomain(
        adminRoles(),
        commandCoreLayer(),
        writeRoles(),
        cappedRoles(),
        secondScopeKind(),
        INVITATIONS,
        PRINCIPALS
      ),
  ],
  ["adopted", () => adoptedSourcesDomain(PRINCIPALS)],
  // Функції прав без довідників прав: знімка немає, тож політика кличе
  // дослівну функцію множини напряму (`scopeSetCall`).
  [
    "directBoundary",
    () =>
      adoptedSourcesDomain(
        without(
          ORG_ROLES_FILE,
          ORG_ASSIGNMENTS_FILE,
          ROLE_FILE("OrgAdmin"),
          ROLE_FILE("OrgMember"),
          ROLE_FILE("TaskEditors"),
          ROLE_FILE("TaskReaders")
        )
      ),
  ],
  ["actorSnapshot", () => actorSnapshotDomain(adminRoles())],
  ["adoptedSnapshot", () => adoptedSnapshotDomain()],
  ["signal", () => signalTopicDomain()],
  [
    "dimension",
    () => {
      const files = policyDomain(dimensionFunction())
      files.set("sql/public/region.sql", DIMENSION_SQL)
      return files
    },
  ],
]

let parse: SqlParser
let plpgsql: PlpgsqlParser
const models = new Map<string, CompiledModel>()
const byModel = new Map<string, ReaderObservation[]>()
const observations: ReaderObservation[] = []
beforeAll(async () => {
  ;[parse, plpgsql] = await Promise.all([loadSqlParser(), loadPlpgsqlParser()])
  for (const [name, build] of FIXTURES) {
    const result = await compileRights(build())
    expect(result.model, name).toBeDefined()
    models.set(name, result.model!)
    const seen = observeReaders(result.model!, parse, plpgsql)
    byModel.set(name, seen)
    observations.push(...seen)
  }
}, 300_000)

/** Суд відношень читача `reader` моделі `model`: `таблиця=суд`. */
function judged(model: string, reader: string): string[] {
  const found = byModel.get(model)!.filter((o) => o.reader === reader)
  expect(found, `${model}: ${reader}`).not.toEqual([])
  return [
    ...new Set(
      found.flatMap((o) =>
        o.keys.serviceLevel!.relations.map(
          (r) => `${r.name}=${r.judgedBy ?? r.role ?? "unjudged"}`
        )
      )
    ),
  ].sort()
}

const relation = (
  name: string,
  judgedBy?: Judgement,
  role?: RowShape
): ObservedRelation => ({
  name,
  ...(judgedBy === undefined ? {} : { judgedBy }),
  ...(role === undefined ? {} : { role }),
})

const reader = (
  key: string,
  relations: ObservedRelation[],
  complete = true
): ReaderObservation => ({
  reader: key,
  identity: `function:${key}`,
  complete,
  keys: { serviceLevel: { relations } },
})

describe("rights readers", () => {
  it("classifies every reader of the fixture union", () => {
    expect(classificationProblems(observations, RIGHTS_READERS)).toEqual([])
  })

  // Об'єднання вмикає кожен умовний генератор, що читає членство,
  // призначення чи межу: без його одиниць страж мовчки не бачив би читачів.
  it.each(["signal", "rightsSignal", "rightsClientSnapshot", "invitations"])(
    "the union carries units of the %s generator",
    (generator) => {
      expect(
        [...models.values()].some((m) =>
          m.sqlUnits.some((u) => u.generator === generator)
        )
      ).toBe(true)
    }
  )

  it.each([
    "signal:function:signal_topic_allowed(text,bool)",
    "rightsSignal:function:public.<table>_simetra_rights_signal()",
    "rightsClientSnapshot:function:rights_client_snapshot()",
    "catalogCommand:function:invitation_put(uuid,bytea)",
    "catalogCommand:function:principal_provision(uuid,uuid,text,text)",
    "app:setFunction",
  ])("the union observes the reader %s", (key) => {
    expect(observations.some((o) => o.reader === key)).toBe(true)
  })

  // Обхід знаходить відомих читачів із відомим судом, а не порожньо.
  it("judges known readers relation by relation", () => {
    expect(judged("adopted", "rights:function:rights_mine_live()")).toEqual([
      "public.global_grant=fact",
      "public.org_role_assignments=memberJoin",
      "public.role_grant=memberJoin",
    ])
    expect(
      judged("adopted", "rights:function:rights_my_scopes_live()")
    ).toEqual(["public.membership=fact"])
    expect(
      judged("policy", "rights:function:rights_who(text,text,uuid,uuid)")
    ).toEqual([
      "public.global_role_assignments=writeRule",
      "public.org_member=writeRule",
      "public.team_member=writeRule",
    ])
    expect(
      judged(
        "policy",
        "rightsGuards:function:public.<membership>_simetra_rights_members_insert()"
      )
    ).toEqual([
      // Перехідна таблиця тригера — рядки довідника членства (правило запису).
      "public.org_member=writeRule",
      "public.org_role_assignments=memberJoin",
      "public.team_member=writeRule",
      "public.team_role_assignments=memberJoin",
    ])
    expect(
      judged(
        "directBoundary",
        "access:policy:public.<table>.<table>_scope_read"
      )
    ).toEqual(["public.org_ids=serviceScope"])
    expect(
      judged("signal", "rights:function:rights_scope_set_live(uuid)")
    ).toEqual(["public.org_ids=boundaryPlumbing"])
    expect(
      judged(
        "policy",
        "catalogCommand:function:public.<scopeAssignments>_delete(uuid,int8)"
      )
    ).toEqual([
      "public.org_role_assignments=key",
      "public.team_role_assignments=key",
    ])
  })

  // Неповний розбір — читач, поки не має рядка (fail-closed): одиниця з
  // нелітеральним `EXECUTE` нічого не читає видимо, але не пропускається.
  it("treats a unit with an incomplete parse as an unclassified reader", () => {
    const model = models.get("policy")!
    const unit = generatedUnit(
      "CREATE FUNCTION simetra.rights_dynamic() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ DECLARE q text; BEGIN EXECUTE q; END $$",
      "simetra",
      parse
    )
    const seen = observeReaders(
      {
        ...model,
        sqlUnits: [
          ...model.sqlUnits,
          { ...unit, module: "", generator: "rights" },
        ],
      },
      parse,
      plpgsql
    )
    expect(
      classificationProblems(seen, RIGHTS_READERS).filter((p) =>
        p.includes("rights_dynamic")
      )
    ).toEqual([
      "unclassified reader rights:function:rights_dynamic() (serviceLevel): function:simetra.rights_dynamic() []",
    ])
  })
})

/** Пробна функція прав над моделлю `model`: суд її відношень. */
function probe(model: string, body: string, args = ""): string[] {
  return observeProbe(
    model,
    `CREATE FUNCTION simetra.rights_probe(${args}) RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$ ${body} $$`,
    "rights"
  )
}

/**
 * Пробна одиниця `sql` генератора `generator` над моделлю: одиниця моделі з
 * тією самою ідентичністю замінюється (іменовані форми прив'язані до ключа
 * читача).
 */
function observeProbe(
  model: string,
  sql: string,
  generator: SqlUnit["generator"]
): string[] {
  const m = models.get(model)!
  const unit = generatedUnit(sql, "simetra", parse)
  const seen = observeReaders(
    {
      ...m,
      sqlUnits: [
        ...m.sqlUnits.filter((u) => u.identity !== unit.identity),
        { ...unit, module: "", generator },
      ],
    },
    parse,
    plpgsql
  )
  return seen
    .filter((o) => o.identity === unit.identity)
    .flatMap((o) =>
      o.keys.serviceLevel!.relations.map(
        (r) => `${r.name}=${r.judgedBy ?? r.role ?? "unjudged"}`
      )
    )
}

/** Тіло `rights_tx_check` з одним оператором — для іменованих форм. */
const txCheck = (statement: string) =>
  `CREATE FUNCTION simetra.rights_tx_check() RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ DECLARE v_pending record; BEGIN ${statement}; END $$`

/** Предикат рівня факту глобального рівня над `user` — форма моделі з таблицею факту. */
const fact = (user: string, kinds = "'machine', 'system'") =>
  `NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = ${user} AND su.user_kind IN (${kinds})) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = ${user} AND f.scope_kind_id IS NULL))`

const ORG = "'00000000-0000-4000-8000-000000006001'::uuid"

// Діри стража, знайдені рев'ю: кожна форма червона, контроль поруч — зелений
// тією самою перевіркою, тож червоне не з іншої причини.
describe("rights readers: false-green forms", () => {
  it.each<[string, string, string, string[]]>([
    [
      "a member join in the ON of a LEFT JOIN",
      "SELECT a.id FROM public.org_role_assignments a LEFT JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject",
      "SELECT a.id FROM public.org_role_assignments a JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject",
      ["public.org_role_assignments=memberJoin"],
    ],
    [
      "a fact predicate in the ON of a LEFT JOIN",
      `SELECT src.id FROM public.global_grant src LEFT JOIN public.users u ON u.id = src.member_id AND ${fact("src.member_id")}`,
      `SELECT src.id FROM public.global_grant src WHERE ${fact("src.member_id")}`,
      ["public.global_grant=fact"],
    ],
    [
      "a service-scope wrap in the ON of a LEFT JOIN",
      `SELECT s.v FROM public.org_ids() AS s(v) LEFT JOIN public.task t ON simetra.rights_service_scope(${ORG}, s.v)`,
      `SELECT s.v FROM public.org_ids() AS s(v) WHERE simetra.rights_service_scope(${ORG}, s.v)`,
      ["public.org_ids=serviceScope"],
    ],
    [
      "a fact predicate of a non-service kind set",
      `SELECT src.id FROM public.global_grant src WHERE ${fact("src.member_id", "'human'")}`,
      `SELECT src.id FROM public.global_grant src WHERE ${fact("src.member_id")}`,
      ["public.global_grant=fact"],
    ],
    [
      "a fact predicate with NOT IN service kinds",
      `SELECT src.id FROM public.global_grant src WHERE ${fact("src.member_id").replace(" IN (", " NOT IN (")}`,
      `SELECT src.id FROM public.global_grant src WHERE ${fact("src.member_id")}`,
      ["public.global_grant=fact"],
    ],
    [
      "a CTE with a column list at definition",
      "WITH my(member, x) AS (SELECT s.member, s.scope FROM simetra.rights_my_scopes_live() s) SELECT a.id FROM public.org_role_assignments a JOIN my m ON m.member = a.subject",
      "WITH my AS (SELECT s.member FROM simetra.rights_my_scopes_live() s) SELECT a.id FROM public.org_role_assignments a JOIN my m ON m.member = a.subject",
      ["public.org_role_assignments=memberJoin"],
    ],
    [
      "a CTE with a column list at use",
      "WITH my AS (SELECT s.member, s.scope FROM simetra.rights_my_scopes_live() s) SELECT a.id FROM public.org_role_assignments a JOIN my AS m(scope, member) ON m.member = a.subject",
      "WITH my AS (SELECT s.member FROM simetra.rights_my_scopes_live() s) SELECT a.id FROM public.org_role_assignments a JOIN my m ON m.member = a.subject",
      ["public.org_role_assignments=memberJoin"],
    ],
    [
      "a CTE that renames another column to member",
      "WITH my_scopes AS (SELECT s.scope AS member FROM simetra.rights_my_scopes_live() s) SELECT a.id FROM public.org_role_assignments a JOIN my_scopes m ON m.member = a.subject",
      "WITH my_scopes AS (SELECT s.member FROM simetra.rights_my_scopes_live() s) SELECT a.id FROM public.org_role_assignments a JOIN my_scopes m ON m.member = a.subject",
      ["public.org_role_assignments=memberJoin"],
    ],
    [
      "a member set renamed by a column-alias list",
      "SELECT a.id FROM public.org_role_assignments a JOIN simetra.rights_my_scopes_live() AS s(member, scope, x) ON s.member = a.subject",
      "SELECT a.id FROM public.org_role_assignments a JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject",
      ["public.org_role_assignments=memberJoin"],
    ],
  ])("judges nothing for %s", (_, red, green, judged) => {
    expect(probe("adopted", red)).not.toEqual(expect.arrayContaining(judged))
    expect(probe("adopted", green)).toEqual(judged)
  })

  // Роль рядка — лише фільтр ключем, суб'єктом чи кастомною роллю, рівний
  // параметру, змінній чи сталій; і лише на ключі таблиці, а суб'єкт і
  // кастомна роль — лише на каталозі призначень рівня скоупу.
  it.each<[string, string, string]>([
    [
      "an unfiltered subquery",
      "SELECT r.id FROM public.org_role_assignments r WHERE r.id = ANY (ARRAY(SELECT x.id FROM public.org_role_assignments x))",
      "p_id uuid",
    ],
    [
      "a scalar subquery",
      "SELECT r.id FROM public.org_role_assignments r WHERE r.id = (SELECT x.id FROM public.org_role_assignments x LIMIT 1)",
      "p_id uuid",
    ],
    [
      "an unqualified tautology",
      "SELECT r.id FROM public.org_role_assignments r WHERE r.subject = subject",
      "p_id uuid",
    ],
    [
      "a global source read by a user parameter",
      "SELECT g.id FROM public.global_grant g WHERE g.member_id = p_id",
      "p_id uuid",
    ],
  ])("gives no row role to %s", (_, body, args) => {
    expect(
      probe("adopted", body, args).filter((r) => !r.endsWith("=unjudged"))
    ).toEqual([])
  })

  it("gives the key role to a filter by a parameter", () => {
    expect(
      probe(
        "adopted",
        "SELECT r.id FROM public.org_role_assignments r WHERE r.id = rights_probe.p_id",
        "p_id uuid"
      )
    ).toEqual(["public.org_role_assignments=key"])
  })
})

const ROW = "public.org_role_assignments"
const KEY_ROW = `${ROW}=key`

// Закрита граматика ролі рядка: кожна прийнята форма й її збурення в одній
// точці — оператор, колонка, вид правого боку, полярність. Збурена форма
// ролі не має.
describe("rights readers: row role grammar", () => {
  const BASES: [string, string, string, string][] = [
    ["key = parameter", "r.id = rights_probe.p_id", "p_id uuid", "key"],
    [
      "key = ANY (array parameter)",
      "r.id = ANY (rights_probe.p_ids)",
      "p_ids uuid[]",
      "key",
    ],
    [
      "subject IN (parameter)",
      "r.subject IN (rights_probe.p_id)",
      "p_id uuid",
      "member",
    ],
    [
      "custom_role = constant",
      "r.custom_role = '00000000-0000-0000-0000-000000000001'::uuid",
      "",
      "pending",
    ],
  ]
  const query = (where: string) =>
    `SELECT r.id FROM public.org_role_assignments r WHERE ${where}`

  it.each(BASES)("accepts %s", (_, where, args, role) => {
    expect(probe("adopted", query(where), args)).toEqual([`${ROW}=${role}`])
  })

  const perturbations: [string, (where: string) => string][] = [
    [
      "<>",
      (w) => w.replace(/ = | IN /, (m) => (m === " IN " ? " NOT IN " : " <> ")),
    ],
    ["another column", (w) => w.replace(/^r\.\w+/, "r.org_id")],
    [
      "a function call",
      (w) =>
        w.replace(/(rights_probe\.p_ids?|'[^']+'::uuid)/, "public.all_ids()"),
    ],
    [
      "a subquery",
      (w) =>
        w.replace(
          /(rights_probe\.p_ids?|'[^']+'::uuid)/,
          "(SELECT x.id FROM public.task x LIMIT 1)"
        ),
    ],
    [
      "an unknown name",
      (w) => w.replace(/(rights_probe\.p_ids?|'[^']+'::uuid)/, "subject"),
    ],
    ["NOT (…)", (w) => `NOT (${w})`],
    ["… OR true", (w) => `(${w} OR true)`],
    ["(…) IS NOT TRUE", (w) => `(${w}) IS NOT TRUE`],
  ]
  it.each(
    BASES.flatMap(([base, where, args]) =>
      perturbations.map(
        ([name, perturb]) => [base, name, perturb(where), args] as const
      )
    )
  )("rejects %s perturbed by %s", (_, __, where, args) => {
    expect(
      probe(
        "adopted",
        query(where),
        `${args}, p_id uuid`.replace(/^, /, "")
      ).filter((r) => !r.endsWith("=unjudged"))
    ).toEqual([])
  })

  it("rejects a relation alias that shadows a parameter", () => {
    expect(
      probe(
        "adopted",
        "SELECT p_id.id FROM public.org_role_assignments p_id WHERE p_id.id = p_id.id",
        "p_id uuid"
      )
    ).toEqual([`${ROW}=unjudged`])
  })
})

// Іменовані форми `rights_tx_check` (спека прав §7): лише у своєму читачі
// й відношенні `l`, лише дослівним деревом.
describe("rights readers: named forms of rights_tx_check", () => {
  const MEMBER =
    "PERFORM 1 FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT a.id FROM public.org_role_assignments a WHERE a.subject = v_pending.key))"
  const ISSUE =
    "PERFORM 1 FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(i.assignments) e WHERE i.member = v_pending.key))"

  it("accepts the provision member's assignments", () => {
    expect(observeProbe("adopted", txCheck(MEMBER), "rightsGuards")).toEqual([
      `${ROW}=key`,
      `${ROW}=member`,
    ])
  })

  it("accepts the invitation issue set", () => {
    expect(observeProbe("adopted", txCheck(ISSUE), "rightsGuards")).toEqual([
      `${ROW}=key`,
    ])
  })

  it.each([
    [
      "<> in the member filter",
      MEMBER.replace("a.subject = ", "a.subject <> "),
    ],
    [
      "a function in the subquery FROM",
      MEMBER.replace(
        "FROM public.org_role_assignments a",
        "FROM public.org_role_ids() a"
      ),
    ],
    [
      "another relation alias",
      MEMBER.replaceAll("l.id", "m.id").replace(" l ", " m "),
    ],
    [
      "<> in the invitation filter",
      ISSUE.replace("i.member = ", "i.member <> "),
    ],
    [
      "a filter by status",
      ISSUE.replace("i.member = v_pending.key", "i.status = 'pending'"),
    ],
    [
      "= ANY (function)",
      "PERFORM 1 FROM public.org_role_assignments l WHERE l.id = ANY (public.all_ids())",
    ],
    [
      "an unrelated LATERAL",
      ISSUE.replace(
        "jsonb_array_elements(i.assignments)",
        "jsonb_array_elements(i.other)"
      ),
    ],
  ])("rejects %s", (_, statement) => {
    expect(
      observeProbe("adopted", txCheck(statement), "rightsGuards").filter((r) =>
        r.endsWith("=key")
      )
    ).toEqual([])
  })

  it("is bound to its reader", () => {
    expect(
      probe(
        "adopted",
        "SELECT l.id FROM public.org_role_assignments l WHERE l.id = ANY (ARRAY(SELECT a.id FROM public.org_role_assignments a WHERE a.subject = rights_probe.p_id))",
        "p_id uuid"
      )
    ).toEqual([`${ROW}=unjudged`, `${ROW}=member`])
  })
})

/** Пробна plpgsql-функція `name` генератора `generator` з оголошеннями й оператором. */
const plpgsqlProbe = (
  statement: string,
  declare = "v_id uuid;",
  name = "rights_probe()",
  head = ""
) =>
  `CREATE FUNCTION simetra.${name} RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ ${head}DECLARE ${declare} BEGIN ${statement}; END $$`

// Загальні відмови моделі загроз (спека прав §7): зовнішнє ім'я, яке
// зв'язує запит, параметр sql без кваліфікації, `use_column`, перелік
// колонок таблиці, з'єднання чи CTE. Контроль — та сама форма без відмови.
describe("rights readers: general refusals", () => {
  const BASE = "PERFORM 1 FROM public.org_role_assignments r"
  const KEY = `${ROW}=key`
  it("accepts a key filter by a plpgsql variable", () => {
    expect(
      observeProbe(
        "adopted",
        plpgsqlProbe(`${BASE} WHERE r.id = v_id`),
        "rights"
      )
    ).toEqual([KEY])
  })

  it.each<[string, string, string?, string?]>([
    [
      "a variable named like a column",
      `${BASE} WHERE r.id = archetype`,
      "archetype uuid;",
    ],
    [
      "a variable named like a subselect alias",
      `${BASE} CROSS JOIN (SELECT 1) v_id WHERE r.id = v_id`,
    ],
    [
      "a variable named like a VALUES alias",
      `${BASE} CROSS JOIN (VALUES (1)) v_id WHERE r.id = v_id`,
    ],
    [
      "a variable named like a join alias",
      `${BASE} CROSS JOIN (public.task t CROSS JOIN public.project p) AS v_id WHERE r.id = v_id`,
    ],
    [
      "a variable named like a function alias",
      `${BASE} CROSS JOIN generate_series(1, 1) AS v_id WHERE r.id = v_id`,
    ],
    [
      "a variable named like a function column",
      `${BASE} CROSS JOIN generate_series(1, 1) AS g(v_id) WHERE r.id = v_id`,
    ],
    [
      "#variable_conflict use_column",
      `${BASE} WHERE r.id = v_id`,
      "v_id uuid;",
      "#variable_conflict use_column\n",
    ],
  ])("refuses %s", (_, statement, declare = "v_id uuid;", head = "") => {
    expect(
      observeProbe(
        "adopted",
        plpgsqlProbe(statement, declare, "rights_probe()", head),
        "rights"
      )
    ).not.toContain(KEY)
  })

  it("refuses an unqualified parameter in LANGUAGE sql", () => {
    expect(
      probe(
        "adopted",
        "SELECT r.id FROM public.org_role_assignments r WHERE r.id = p_id",
        "p_id uuid"
      )
    ).toEqual([`${ROW}=unjudged`])
  })

  it.each<[string, string, string, number]>([
    [
      "a column alias list on a table",
      "SELECT a.id FROM public.org_role_assignments AS a(x, subject) JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject",
      "SELECT a.id FROM public.org_role_assignments a JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject",
      1,
    ],
    [
      "a column alias list on a join",
      "SELECT j.id FROM (public.org_role_assignments a JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject) AS j(x, id)",
      "SELECT a.id FROM (public.org_role_assignments a JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject)",
      1,
    ],
    [
      "a subselect with swapped column aliases",
      "SELECT r.id FROM (SELECT a.subject, a.id FROM public.org_role_assignments a) AS r(id, subject) JOIN simetra.rights_my_scopes_live() s ON s.member = r.subject",
      "SELECT a.id FROM public.org_role_assignments a JOIN simetra.rights_my_scopes_live() s ON s.member = a.subject",
      1,
    ],
    [
      // Найближчий `WITH` затіняє дальній: внутрішня CTE з тим самим ім'ям —
      // не множина учасників, хоч зовнішня нею є.
      "an inner CTE shadowing an outer member set",
      "WITH my AS (SELECT s.member FROM simetra.rights_my_scopes_live() s) SELECT x.id FROM (WITH my AS (SELECT a.id AS member FROM public.org_role_assignments a) SELECT b.id FROM public.org_role_assignments b JOIN my m ON m.member = b.subject) x",
      "WITH my AS (SELECT s.member FROM simetra.rights_my_scopes_live() s) SELECT x.id FROM (SELECT b.id FROM public.org_role_assignments b JOIN my m ON m.member = b.subject) x",
      2,
    ],
  ])("judges nothing under %s", (_, red, green, reads) => {
    expect(probe("adopted", red)).toEqual(
      Array<string>(reads).fill(`${ROW}=unjudged`)
    )
    expect(probe("adopted", green)).toEqual([`${ROW}=memberJoin`])
  })
})

// Іменована форма `invitation_accept`: набір видачі зі змінної
// `v_assignments` — для відношень `l` і `a`, лише дослівним деревом.
describe("rights readers: named form of invitation_accept", () => {
  const accept = (alias: string, statement?: string) =>
    plpgsqlProbe(
      statement ??
        `PERFORM 1 FROM public.org_role_assignments ${alias} WHERE ${alias}.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))`,
      "v_assignments jsonb; v_other jsonb;",
      "invitation_accept(p_hash bytea)"
    )
  const seen = (sql: string) => observeProbe("adopted", sql, "catalogCommand")

  it.each(["l", "a"])("accepts the issue set for %s", (alias) => {
    expect(seen(accept(alias))).toEqual([KEY_ROW])
  })

  const base = (alias: string) =>
    `PERFORM 1 FROM public.org_role_assignments ${alias} WHERE ${alias}.id = ANY (ARRAY(SELECT (e.value ->> 'id')::uuid FROM jsonb_array_elements(v_assignments) e))`
  it.each(
    ["l", "a"].flatMap((alias) =>
      (
        [
          [
            "another variable",
            (s: string) => s.replace("(v_assignments)", "(v_other)"),
          ],
          ["<>", (s: string) => s.replace(".id = ANY", ".id <> ANY")],
          [
            "a filter in the subquery",
            (s: string) => s.replace(" e))", " e WHERE true))"),
          ],
          ["another field", (s: string) => s.replace("'id'", "'key'")],
          [
            "another function",
            (s: string) => s.replace("jsonb_array_elements", "jsonb_each"),
          ],
          [
            "a column alias list",
            (s: string) => s.replace(" e))", " e(value)))"),
          ],
          [
            "a relation alias that shadows the variable",
            (s: string) =>
              s.replace(
                " WHERE ",
                " CROSS JOIN public.task v_assignments WHERE "
              ),
          ],
        ] as const
      ).map(([name, perturb]) => [alias, name, perturb(base(alias))] as const)
    )
  )("rejects %s perturbed by %s", (alias, _, statement) => {
    expect(seen(accept(alias, statement))).not.toContain(KEY_ROW)
  })

  it("is bound to its reader", () => {
    expect(
      observeProbe(
        "adopted",
        plpgsqlProbe(base("l"), "v_assignments jsonb;"),
        "rights"
      )
    ).not.toContain(KEY_ROW)
  })
})

/** Предикат рівня факту джерела членства `org` над `s` — з рівнем `level`. */
const sourceFact = (level: string) =>
  `NOT (EXISTS (SELECT 1 FROM public.users su WHERE su.id = s.user_id AND su.user_kind IN ('machine', 'system')) AND NOT EXISTS (SELECT 1 FROM simetra.service_users f WHERE f.user_id = s.user_id AND ${level}))`

const OTHER_KIND = "'00000000-0000-4000-8000-000000006008'::uuid"

// Знахідки Codex групи (А): вид межі, вид рівня факту, форма винятку читача.
describe("rights readers: kinds and reader-level shapes", () => {
  it.each<[string, string, string]>([
    [
      "a service-scope wrap of another scope kind",
      `SELECT s.v FROM public.org_ids() AS s(v) WHERE simetra.rights_service_scope(${OTHER_KIND}, s.v)`,
      "public.org_ids=unjudged",
    ],
    [
      "a source fact predicate without the scope kind",
      `SELECT s.id FROM public.membership s WHERE ${sourceFact("f.scope = s.org_id")}`,
      "public.membership=unjudged",
    ],
    [
      "a source fact predicate of another scope kind",
      `SELECT s.id FROM public.membership s WHERE ${sourceFact(`f.scope_kind_id = ${OTHER_KIND} AND f.scope = s.org_id`)}`,
      "public.membership=unjudged",
    ],
  ])("judges nothing for %s", (_, body, expected) => {
    expect(probe("adopted", body)).toEqual([expected])
  })

  it("judges a source fact predicate of its own scope kind", () => {
    expect(
      probe(
        "adopted",
        `SELECT s.id FROM public.membership s WHERE ${sourceFact(`f.scope_kind_id = ${ORG} AND f.scope = s.org_id`)}`
      )
    ).toEqual(["public.membership=fact"])
  })

  // Виняток читача — лише повний розбір і відношення форми причини: сигнал
  // не читає прийнятих джерел призначень.
  const signal = (statement: string) => {
    const m = models.get("adopted")!
    const unit = generatedUnit(
      `CREATE FUNCTION public.org_role_assignments_simetra_rights_signal() RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$ DECLARE q text; BEGIN ${statement}; RETURN NULL; END $$`,
      "public",
      parse
    )
    const seen = observeReaders(
      {
        ...m,
        sqlUnits: [
          ...m.sqlUnits.filter((u) => u.identity !== unit.identity),
          { ...unit, module: "", generator: "rightsSignal" },
        ],
      },
      parse,
      plpgsql
    )
    return classificationProblems(seen, RIGHTS_READERS).filter((p) =>
      p.includes("org_role_assignments_simetra_rights_signal")
    )
  }

  it.each<[string, string, string]>([
    [
      "an assignment source read",
      "PERFORM 1 FROM public.global_grant g",
      "public.global_grant is outside the shape of signalFanOut",
    ],
    ["a non-literal EXECUTE", "EXECUTE q", "incomplete parse"],
  ])("refuses signalFanOut over %s", (_, statement, problem) => {
    expect(signal(`PERFORM 1 FROM public.membership m; ${statement}`)).toEqual([
      expect.stringContaining(problem),
    ])
    expect(signal("PERFORM 1 FROM public.membership m")).toEqual([])
  })
})

describe("classificationProblems", () => {
  const R = "rights:function:rights_x()"
  it.each<[string, ReaderObservation[], ReaderRow[], string[]]>([
    [
      "a reader without a row",
      [reader(R, [relation("public.m", "writeRule")])],
      [],
      [
        `unclassified reader ${R} (serviceLevel): function:${R} [public.m=writeRule]`,
      ],
    ],
    [
      "a row without a reader",
      [],
      [{ reader: R, verdicts: { serviceLevel: { class: "writeJudged" } } }],
      [`stale row ${R}: no reader in any model`],
    ],
    [
      "a verdict outside the key's domain",
      [{ reader: R, identity: "x", complete: true, keys: {} }],
      [{ reader: R, verdicts: { serviceLevel: { class: "writeJudged" } } }],
      [`${R}: serviceLevel verdict outside the key's domain`],
    ],
    [
      "an unjudged relation",
      [reader(R, [relation("public.s"), relation("public.m", "writeRule")])],
      [{ reader: R, verdicts: { serviceLevel: { class: "readJudged" } } }],
      [
        `${R} (function:${R}): public.s is not judged (readJudged)`,
        `${R}: readJudged reads only write-judged tables`,
      ],
    ],
    [
      "writeJudged over a read-time relation",
      [reader(R, [relation("public.s", "fact")])],
      [{ reader: R, verdicts: { serviceLevel: { class: "writeJudged" } } }],
      [`${R} (function:${R}): public.s judged by fact, not a write rule`],
    ],
    [
      "an incomplete parse",
      [reader(R, [relation("public.s", "fact")], false)],
      [{ reader: R, verdicts: { serviceLevel: { class: "readJudged" } } }],
      [`${R} (function:${R}): incomplete parse`],
    ],
    [
      "a relation exemption over a relation without the row role",
      [reader(R, [relation("public.a"), relation("public.s", "fact")])],
      [
        {
          reader: R,
          verdicts: {
            serviceLevel: { class: "readJudged", relations: ["rowUnderCheck"] },
          },
        },
      ],
      [
        `${R} (function:${R}): public.a is not judged (readJudged)`,
        `${R}: relation exemption rowUnderCheck matches no relation`,
      ],
    ],
    [
      "a reference reason over an assignment row filtered by subject",
      [reader(R, [relation("public.a", undefined, "member")])],
      [
        {
          reader: R,
          verdicts: {
            serviceLevel: {
              class: "writeJudged",
              relations: ["referenceUnderRls"],
            },
          },
        },
      ],
      [
        `${R} (function:${R}): public.a is not judged (writeJudged)`,
        `${R}: relation exemption referenceUnderRls matches no relation`,
      ],
    ],
    [
      "a relation-level reason on the whole reader",
      [reader(R, [relation("public.a")])],
      [
        {
          reader: R,
          verdicts: {
            serviceLevel: {
              class: "exempt",
              reason: "rowUnderCheck" as "appBoundary",
            },
          },
        },
      ],
      [`${R}: rowUnderCheck is not a reader-level reason`],
    ],
  ])("is red on %s", (_, seen, rows, problems) => {
    expect(classificationProblems(seen, rows)).toEqual(problems)
  })
})
