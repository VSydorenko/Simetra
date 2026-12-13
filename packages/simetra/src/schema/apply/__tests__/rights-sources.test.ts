import { beforeAll, describe, expect, it } from "vitest"
import {
  compile,
  canonicalSnapshot,
  loadSqlParser,
  withoutLocations,
  type AssignmentSourceContract,
  type CompiledModel,
  type SqlParser,
} from "simetra/compiler"
import type { ApplyTransaction } from "../port"
import {
  noRightsFacts,
  objectRefs,
  RIGHTS_SOURCE_LIMIT,
  readRightsSourceFacts,
  rightsCatalogEntries,
  rightsSourceDiagnostics,
  rightsSourceInput,
  unknownKeysQuery,
  type RightsSourceFacts,
} from "../rights-sources"
import {
  ADOPTED_LEAD_KEY,
  ADOPTED_MEMBER_KEY,
  ADOPTED_SUPPORT_KEY,
  adoptedSourcesDomain,
  GLOBAL_ADMIN_ID,
  type Layer,
  MEMBER_FILE,
  catalog,
  refAttribute,
  ORG_ADMIN_ID,
  ORG_ASSIGNMENTS_FILE,
  ORG_KIND_ID,
  ORGANIZATION_FILE,
  polymorphicGrants,
  regimeArcs,
  USERS_FILE,
  rightsFiles,
  SUPPORT_ID,
  withRoles,
} from "../../../compiler/__tests__/fixtures/rights"
import { uuid } from "../../../compiler/__tests__/helpers"
import { snakeCaseTwin } from "../../../compiler/__tests__/fixtures/snake-case"

let parse: SqlParser
let adopted: CompiledModel
let poly: CompiledModel
beforeAll(async () => {
  parse = await loadSqlParser()
  adopted = (await compile(adoptedSourcesDomain())).model!
  poly = (await compile(adoptedSourcesDomain(polymorphicGrants()))).model!
})

const sourceNamed = (
  model: CompiledModel,
  name: string
): AssignmentSourceContract => {
  const found = model.contracts.assignmentSources.find((s) => s.name === name)
  if (found === undefined) throw new Error(`no source ${name}`)
  return found
}

/** SQL як дерево без позицій: форма запиту, а не пробіли. */
function tree(sql: string): unknown {
  const parsed = parse(sql)
  if (!parsed.ok) throw new Error(`SQL does not parse: ${sql}`)
  expect(parsed.statements).toHaveLength(1)
  return withoutLocations(parsed.statements[0]!.stmt)
}

const tables = (n: number) =>
  Array.from({ length: n }, (_, i) => `public.t${String(i).padStart(2, "0")}`)

/** Вхід читача з моделі; `applied` — модель застосованого знімка. */
const inputOf = (model: CompiledModel, applied?: CompiledModel) =>
  rightsSourceInput(
    model.contracts,
    model.physical,
    model.project.naming.attributeCase,
    objectRefs(model.objects),
    applied === undefined ? undefined : canonicalSnapshot(applied)
  )

describe("rightsSourceDiagnostics", () => {
  it.each([
    {
      case: "a table the apply role cannot read past RLS",
      facts: {
        owners: [
          { table: "public.membership", owned: true },
          { table: "public.role_grant", owned: false },
        ],
        unknownKeys: [],
      },
      refusal: { tables: "public.role_grant" },
      warnings: [],
    },
    {
      case: "more refused tables than the limit",
      facts: {
        owners: tables(25).map((table) => ({ table, owned: false })),
        unknownKeys: [],
      },
      refusal: {
        tables: [...tables(RIGHTS_SOURCE_LIMIT), "… (+5)"].join(", "),
      },
      warnings: [],
    },
    {
      case: "every table readable",
      facts: {
        owners: tables(3).map((table) => ({ table, owned: true })),
        unknownKeys: [{ source: "grants", keys: [], more: 0 }],
      },
      refusal: undefined,
      warnings: [],
    },
    {
      case: "unknown keys",
      facts: {
        owners: [{ table: "public.role_grant", owned: true }],
        unknownKeys: [
          { source: "grants", keys: ["boss", "chief"], more: 3 },
          { source: "globalGrants", keys: ["root"], more: 0 },
        ],
      },
      refusal: undefined,
      warnings: [
        { source: "grants", keys: "boss, chief", more: 3 },
        { source: "globalGrants", keys: "root", more: 0 },
      ],
    },
  ] satisfies {
    case: string
    facts: Pick<RightsSourceFacts, "owners" | "unknownKeys">
    refusal: Record<string, string> | undefined
    warnings: Record<string, string | number>[]
  }[])("$case", ({ facts, refusal, warnings }) => {
    const result = rightsSourceDiagnostics({ ...facts, ...noRightsFacts() })
    if (refusal === undefined) expect(result.refusal).toBeUndefined()
    else
      expect(result.refusal).toMatchObject({
        code: "plan.rights-source-access",
        severity: "error",
        params: refusal,
      })
    expect(result.warnings.map((w) => [w.code, w.severity, w.params])).toEqual(
      warnings.map((params) => [
        "plan.rights-source-unknown-keys",
        "warning",
        params,
      ])
    )
  })

  it.each([
    { before: 1, after: 0, refused: true },
    { before: 0, after: 0, refused: false },
    { before: 2, after: 1, refused: false },
  ])(
    "fullAccess holders $before to $after (refused: $refused)",
    ({ before, after, refused }) => {
      const result = rightsSourceDiagnostics({
        ...noRightsFacts(),
        owners: [],
        unknownKeys: [],
        fullAccess: [{ scope: "global", before, after }],
      })
      expect(result.refusal?.code === "plan.rights-full-access-lost").toBe(
        refused
      )
      if (refused) expect(result.refusal?.params).toEqual({ scopes: "global" })
    }
  )

  it("names at most the limit of lost scopes and counts the rest", () => {
    // Тенантів може бути тисячі: відмова називає першу двадцятку, решту — числом
    const scopes = tables(25).map((scope) => `scope:${scope}`)
    const result = rightsSourceDiagnostics({
      ...noRightsFacts(),
      owners: [],
      unknownKeys: [],
      fullAccess: scopes.map((scope) => ({ scope, before: 1, after: 0 })),
    })
    expect(result.refusal).toMatchObject({
      code: "plan.rights-full-access-lost",
      params: {
        scopes: [...scopes.slice(0, RIGHTS_SOURCE_LIMIT), "… (+5)"].join(", "),
      },
    })
  })
})

describe("readRightsSourceFacts", () => {
  /**
   * Фейкова ціль: `present` — таблиці, які бачить `to_regclass`, з фактом
   * доступу; `missingColumns` — колонки, яких `pg_attribute` не має. Журнал —
   * кожен запит із параметрами.
   */
  function fakeTarget(o: {
    present: Partial<Record<string, boolean>>
    missingColumns?: string[]
    unknownKeys?: { unknown_key: string; total: string }[]
    previousRoles?: {
      role_id: string
      storage: string
      storage_id: string | null
    }[]
    rows?: Record<string, Record<string, unknown>[]>
    holders?: Record<string, Record<string, unknown>[]>
  }) {
    const log: { sql: string; params: readonly unknown[] }[] = []
    const answer = (sql: string, params: readonly unknown[]): unknown[] => {
      if (sql.includes("current_setting(s.name)"))
        return (params[0] as string[]).map(() => ({ value: "on" }))
      if (sql.includes("AS source_owned")) {
        const [schemas, names] = params as [string[], string[]]
        return schemas.flatMap((schema, i) => {
          const owned = o.present[`${schema}.${names[i]}`]
          return owned === undefined
            ? []
            : [
                {
                  table_schema: schema,
                  table_name: names[i],
                  source_owned: owned,
                },
              ]
        })
      }
      if (sql.includes("AS source_column")) {
        const [schemas, names, columns] = params as [
          string[],
          string[],
          string[],
        ]
        return schemas
          .map((schema, i) => ({
            table_schema: schema,
            table_name: names[i],
            source_column: columns[i],
          }))
          .filter(
            (c) =>
              !(o.missingColumns ?? []).includes(
                `${c.table_schema}.${c.table_name}.${c.source_column}`
              )
          )
      }
      if (sql.includes("AS unknown_key"))
        return o.unknownKeys ?? [{ unknown_key: "stale", total: "1" }]
      if (
        sql.includes("AS present") &&
        sql.includes("rights_full_access_roles")
      )
        return [{ present: o.previousRoles !== undefined }]
      if (sql.includes("FROM simetra.rights_full_access_roles()"))
        return o.previousRoles ?? []
      if (sql.includes(" AS actor,") && sql.includes(" AS archetype")) {
        const table = /FROM ([a-z_]+\.[a-z_]+)/.exec(sql)?.[1]
        return table === undefined ? [] : (o.holders?.[table] ?? [])
      }
      const table = /FROM ([a-z_]+\.[a-z_]+)/.exec(sql)?.[1]
      if (table !== undefined) return o.rows?.[table] ?? []
      return []
    }
    const tx: ApplyTransaction = {
      query: async <R extends Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = []
      ) => {
        log.push({ sql, params })
        return answer(sql, params) as R[]
      },
      extract: () => Promise.reject(new Error("no extract expected")),
    }
    return { tx, log }
  }

  it.each([
    {
      case: "a missing table",
      present: { "public.membership": true, "public.role_grant": true },
      missingColumns: [],
      read: ["grants"],
    },
    {
      case: "an unowned table",
      present: {
        "public.membership": true,
        "public.role_grant": true,
        "public.global_grant": false,
      },
      missingColumns: [],
      read: ["grants"],
    },
    {
      case: "a missing column",
      present: {
        "public.membership": true,
        "public.role_grant": true,
        "public.global_grant": true,
      },
      missingColumns: ["public.role_grant.role_key"],
      read: ["globalGrants"],
    },
    {
      // З'єднання `sr` з недоступною таблицею ролей впало б `42501`
      case: "an unowned role table",
      poly: true,
      present: {
        "public.membership": true,
        "public.role_grant": true,
        "public.global_grant": true,
        "public.poly_grants": true,
        "public.source_roles": false,
      },
      missingColumns: [],
      read: ["grants", "globalGrants"],
    },
    {
      case: "a missing role table",
      poly: true,
      present: {
        "public.membership": true,
        "public.role_grant": true,
        "public.global_grant": true,
        "public.poly_grants": true,
      },
      missingColumns: [],
      read: ["grants", "globalGrants"],
    },
  ])(
    "reads data with row security off and skips $case",
    async ({ present, missingColumns, read, ...o }) => {
      const model = "poly" in o && o.poly ? poly : adopted
      // Дані — лише під `row_security = off` (на RLS без
      // обходу — гучна помилка, не тихий нуль); таблиці, якої немає, чи якій
      // відмовлено, і колонки, якої ще немає, не читаються.
      const target = fakeTarget({ present, missingColumns })
      const input = inputOf(model)
      const facts = await readRightsSourceFacts(target.tx, input)

      const setConfig = target.log.findIndex(
        (q) =>
          q.sql.includes("set_config") &&
          JSON.stringify(q.params) ===
            JSON.stringify([["row_security"], ["off"]])
      )
      const reads = target.log
        .map((q, i) => ({ ...q, i }))
        .filter((q) => q.sql.includes("AS unknown_key"))
      expect(setConfig).toBeGreaterThanOrEqual(0)
      expect(reads).toHaveLength(read.length)
      for (const q of reads) expect(q.i).toBeGreaterThan(setConfig)
      expect(reads.map((q) => q.sql)).toEqual(
        read.map((name) => unknownKeysQuery(sourceNamed(model, name)).sql)
      )
      expect(facts.unknownKeys.map((u) => u.source)).toEqual(read)
      expect(facts.owners).toEqual(
        Object.entries(present).map(([table, owned]) => ({ table, owned }))
      )
    }
  )

  it("counts unknown keys past the limit from the window total", async () => {
    // Запит повертає не більше ліміту рядків, а `total` — усі невідомі ключі.
    const keys = Array.from({ length: RIGHTS_SOURCE_LIMIT }, (_, i) => `k${i}`)
    const target = fakeTarget({
      present: { "public.membership": true, "public.role_grant": true },
      unknownKeys: keys.map((unknown_key) => ({ unknown_key, total: "25" })),
    })
    const facts = await readRightsSourceFacts(target.tx, inputOf(adopted))
    expect(facts.unknownKeys).toEqual([
      { source: "grants", keys, more: 25 - RIGHTS_SOURCE_LIMIT },
    ])
  })

  it("refuses a table in a schema the apply role cannot use instead of missing it", async () => {
    // `to_regclass` на схемі без `USAGE` кидає сирий `42501`, тож
    // таблицю шукають за іменем у каталозі, а `USAGE` на схемі — частина
    // доступу: така таблиця — відмова, а не відсутня (фейк відповідає за
    // ціль, тож форма запиту перевіряється тут же).
    const target = fakeTarget({
      present: {
        "public.membership": true,
        "public.role_grant": true,
        "public.global_grant": false,
      },
    })
    const facts = await readRightsSourceFacts(target.tx, inputOf(adopted))
    const catalog = target.log.filter(
      (q) =>
        q.sql.includes("AS source_owned") || q.sql.includes("AS source_column")
    )
    expect(catalog).toHaveLength(2)
    for (const q of catalog) expect(q.sql).not.toContain("to_regclass")
    expect(catalog[0]!.sql).toContain(
      "pg_catalog.has_schema_privilege(CURRENT_USER, n.oid, 'USAGE')"
    )
    expect(rightsSourceDiagnostics(facts).refusal).toMatchObject({
      code: "plan.rights-source-access",
      params: { tables: "public.global_grant" },
    })
  })

  it("passes the known keys of the source as a parameter", async () => {
    const target = fakeTarget({
      present: {
        "public.membership": true,
        "public.role_grant": true,
        "public.global_grant": true,
      },
    })
    const facts = await readRightsSourceFacts(target.tx, inputOf(adopted))
    expect(
      target.log
        .filter((q) => q.sql.includes("AS unknown_key"))
        .map((q) => q.params)
    ).toEqual([[[ADOPTED_LEAD_KEY]], [[ADOPTED_SUPPORT_KEY]]])
    expect(facts.unknownKeys).toEqual([
      { source: "grants", keys: ["stale"], more: 0 },
      { source: "globalGrants", keys: ["stale"], more: 0 },
    ])
  })

  it("reads existing fullAccess holders and skips the refusal on a fresh target", async () => {
    const model = (await compile(withRoles())).model!
    const input = inputOf(model)
    const present = Object.fromEntries(
      input.tables.map((table) => [`${table.schema}.${table.name}`, true])
    )
    const assignment = {
      id: "assignment-1",
      scope: null,
      archetype: GLOBAL_ADMIN_ID,
      custom_role: null,
      deleted: false,
    }
    const rows = { "public.global_role_assignments": [assignment] }
    const old = [
      { role_id: GLOBAL_ADMIN_ID, storage: "global", storage_id: null },
    ]
    const holders = {
      "public.global_role_assignments": [
        {
          scope: "00000000-0000-0000-0000-000000000000",
          actor: "user-1",
          archetype: GLOBAL_ADMIN_ID,
        },
      ],
    }
    const target = fakeTarget({ present, previousRoles: old, rows, holders })
    const facts = await readRightsSourceFacts(target.tx, {
      ...input,
      desiredRoles: input.desiredRoles.map((role) => ({
        ...role,
        fullAccess: false,
      })),
    })
    expect(facts.fullAccess).toContainEqual({
      scope: "global",
      before: 1,
      after: 0,
    })
    expect(rightsSourceDiagnostics(facts).refusal?.code).toBe(
      "plan.rights-full-access-lost"
    )
    const invalidUser = await readRightsSourceFacts(
      fakeTarget({ present, previousRoles: old, rows }).tx,
      input
    )
    expect(invalidUser.fullAccess).toEqual([])
    const fresh = await readRightsSourceFacts(
      fakeTarget({ present, rows }).tx,
      input
    )
    expect(fresh.fullAccess).toEqual([])
    expect(rightsSourceDiagnostics(fresh).refusal).toBeUndefined()
  })

  it("does not call the simetra schema when no rights catalog is readable", async () => {
    // Чужа роль застосування не має `USAGE` на схемі `simetra`: виклик функції
    // архетипів дав би сирий `42501` замість відмови доступу до таблиць.
    const model = (await compile(withRoles())).model!
    const input = inputOf(model)
    const present = Object.fromEntries(
      input.tables.map((table) => [`${table.schema}.${table.name}`, false])
    )
    const old = [
      { role_id: GLOBAL_ADMIN_ID, storage: "global", storage_id: null },
    ]
    const target = fakeTarget({ present, previousRoles: old })
    const facts = await readRightsSourceFacts(target.tx, input)
    expect(
      target.log.filter((q) => q.sql.includes("rights_full_access_roles"))
    ).toEqual([])
    expect(rightsSourceDiagnostics(facts).refusal?.code).toBe(
      "plan.rights-source-access"
    )
  })

  /** Рядок довідника ролей чи призначень, як його читає `catalogSql`. */
  const catalogRow = (
    id: string,
    o: {
      archetype?: string
      customRole?: string
      scope?: string
      deleted?: boolean
      version?: string
    } = {}
  ) => ({
    id,
    scope: o.scope ?? null,
    archetype: o.archetype ?? null,
    custom_role: o.customRole ?? null,
    deleted: o.deleted ?? false,
    // `bigint` приходить з `pg` рядком
    version: o.version ?? "1",
  })
  const deltaRow = (
    id: string,
    parent: string,
    row: { object: string; action: string; extent: string }
  ) => ({ id, parent, dimension: null, ...row })
  const OUTSIDE = { object: "unknown", action: "read", extent: "any" }

  it("finds orphan roles, assignments and deltas with versions by row ID", async () => {
    const model = (await compile(withRoles())).model!
    const input = inputOf(model)
    const present = Object.fromEntries(
      input.tables.map((table) => [`${table.schema}.${table.name}`, true])
    )
    const inDomain = input.domain.find((row) => row.roleId === SUPPORT_ID)!
    const rows = {
      "public.global_roles": [
        // Архетип зник з метаданих
        catalogRow("role-gone", { archetype: GLOBAL_ADMIN_ID, version: "3" }),
        // Архетип змінив рівень: роль скоупу в глобальному довіднику
        catalogRow("role-moved", { archetype: ORG_ADMIN_ID }),
        catalogRow("role-live", { archetype: SUPPORT_ID, version: "7" }),
        catalogRow("role-marked", { archetype: "removed", deleted: true }),
      ],
      "public.global_roles_delta": [
        deltaRow("delta-of-orphan", "role-gone", OUTSIDE),
        deltaRow("delta-outside", "role-live", OUTSIDE),
        deltaRow("delta-inside", "role-live", inDomain),
        deltaRow("delta-of-marked", "role-marked", OUTSIDE),
      ],
      "public.global_role_assignments": [
        catalogRow("assign-orphan", { customRole: "role-gone", version: "2" }),
        catalogRow("assign-orphan-marked", {
          customRole: "role-gone",
          deleted: true,
        }),
        catalogRow("assign-live", { customRole: "role-live" }),
        catalogRow("assign-direct-gone", { archetype: "removed" }),
        catalogRow("assign-direct-live", { archetype: SUPPORT_ID }),
      ],
      "public.org_role_assignments": [
        catalogRow("assign-org-gone", {
          archetype: "removed",
          scope: "org-1",
          version: "4",
        }),
      ],
    }
    const facts = await readRightsSourceFacts(
      fakeTarget({ present, rows }).tx,
      {
        ...input,
        desiredRoles: input.desiredRoles.filter(
          (role) => role.id !== GLOBAL_ADMIN_ID
        ),
      }
    )
    const roles = { kind: "Catalog", name: "GlobalRoles" }
    const assignments = { kind: "Catalog", name: "GlobalRoleAssignments" }
    expect(facts.orphans).toEqual({
      roles: [
        { object: roles, id: "role-gone", version: 3 },
        { object: roles, id: "role-moved", version: 1 },
      ],
      assignments: [
        { object: assignments, id: "assign-direct-gone", version: 1 },
        {
          object: { kind: "Catalog", name: "OrgRoleAssignments" },
          id: "assign-org-gone",
          version: 4,
          scope: "org-1",
        },
        {
          object: assignments,
          id: "assign-orphan",
          version: 2,
          role: "role-gone",
        },
      ],
      // Дельта ролі-сироти йде з її позначкою, а не окремим рядком
      deltas: [
        { object: roles, role: "role-live", id: "delta-outside", version: 7 },
      ],
    })
    expect(facts.droppedOrphans).toEqual({ customRoles: [], assignments: [] })
  })

  it("rightsOrphans stays complete past the warning limit", async () => {
    // Ліміт обрізає лише текст попередження: пакет очистки будують з повного
    // переліку
    const model = (await compile(withRoles())).model!
    const input = inputOf(model)
    const present = Object.fromEntries(
      input.tables.map((table) => [`${table.schema}.${table.name}`, true])
    )
    const ids = Array.from(
      { length: RIGHTS_SOURCE_LIMIT + 5 },
      (_, i) => `role-${String(i).padStart(2, "0")}`
    )
    const rows = {
      "public.global_roles": ids.map((id) =>
        catalogRow(id, { archetype: "removed" })
      ),
    }
    const facts = await readRightsSourceFacts(
      fakeTarget({ present, rows }).tx,
      input
    )
    expect(facts.orphans.roles.map((role) => role.id)).toEqual(ids)
    expect(rightsSourceDiagnostics(facts).warnings).toMatchObject([
      {
        code: "plan.rights-orphans",
        severity: "warning",
        params: {
          customRoles: ids.slice(0, RIGHTS_SOURCE_LIMIT).join(", "),
          assignments: "",
          more: 5,
        },
      },
    ])
  })

  it("uses the applied catalog when desired metadata removes all rights catalogs", async () => {
    const old = (await compile(withRoles())).model!
    const desired = (await compile(rightsFiles())).model!
    const input = inputOf(desired, old)
    const present = Object.fromEntries(
      input.tables.map((table) => [`${table.schema}.${table.name}`, true])
    )
    const previousRoles = [
      { role_id: GLOBAL_ADMIN_ID, storage: "global", storage_id: null },
    ]
    const rows = {
      "public.global_role_assignments": [
        {
          id: "a1",
          scope: null,
          archetype: GLOBAL_ADMIN_ID,
          custom_role: null,
          deleted: false,
        },
      ],
    }
    const holders = {
      "public.global_role_assignments": [
        {
          scope: "00000000-0000-0000-0000-000000000000",
          actor: "user-1",
          archetype: GLOBAL_ADMIN_ID,
        },
      ],
    }
    const occupied = await readRightsSourceFacts(
      fakeTarget({ present, previousRoles, rows, holders }).tx,
      input
    )
    expect(occupied.fullAccess).toContainEqual({
      scope: "global",
      before: 1,
      after: 0,
    })
    expect(rightsSourceDiagnostics(occupied).refusal?.code).toBe(
      "plan.rights-full-access-lost"
    )
    // Довідника призначень немає в бажаній моделі: план знімає його таблицю
    // з рядками, тож сироту називає лише попередження
    expect(occupied.orphans).toEqual(noRightsFacts().orphans)
    expect(
      rightsSourceDiagnostics(occupied).warnings.find(
        (w) => w.code === "plan.rights-orphans"
      )?.params
    ).toEqual({ customRoles: "", assignments: "a1", more: 0 })
    const empty = await readRightsSourceFacts(
      fakeTarget({ present, previousRoles }).tx,
      input
    )
    expect(rightsSourceDiagnostics(empty).refusal).toBeUndefined()
  })

  it.each([
    { case: "the same tables", layer: {} as Layer, after: 1, refused: false },
    {
      // Те саме фізичне ім'я, інший об'єкт: рядки носія зникнуть з таблицею
      case: "an assignments catalog replaced by a new object",
      layer: { [ORG_ASSIGNMENTS_FILE]: { id: uuid(6990) } },
      after: 0,
      refused: true,
    },
    {
      case: "a membership catalog replaced by a new object",
      layer: { [MEMBER_FILE]: { id: uuid(6991) } },
      after: 0,
      refused: true,
    },
    {
      case: "a users catalog replaced by a new object",
      layer: { [USERS_FILE]: { id: uuid(6992) } },
      after: 0,
      refused: true,
    },
  ])(
    "counts a fullAccess holder after the plan only from kept tables: $case",
    async ({ layer, after, refused }) => {
      // Носій «після» — лише з таблиць, що лишаються тією самою
      // таблицею за походженням, а не за іменем.
      const old = (await compile(withRoles())).model!
      const desired = (await compile(withRoles(layer))).model!
      const input = inputOf(desired, old)
      const facts = await readRightsSourceFacts(
        fakeTarget(orgHolder(input)).tx,
        input
      )
      expect(facts.fullAccess).toEqual([
        { scope: `scope:${ORG_KIND_ID}:org-1`, before: 1, after },
      ])
      expect(rightsSourceDiagnostics(facts).refusal?.code).toBe(
        refused ? "plan.rights-full-access-lost" : undefined
      )
    }
  )

  it("skips the fullAccess check of a level whose scope root object is removed", async () => {
    // План знімає таблицю коренів, а з нею кожен скоуп рівня — як на
    // COMMIT, коли корінь видалено, перевірки для такого скоупу немає, навіть
    // коли зникає й таблиця призначень.
    const old = (await compile(withRoles())).model!
    const desired = (
      await compile(
        withRoles({
          [ORGANIZATION_FILE]: { id: uuid(6993) },
          [ORG_ASSIGNMENTS_FILE]: { id: uuid(6990) },
        })
      )
    ).model!
    const input = inputOf(desired, old)
    const facts = await readRightsSourceFacts(
      fakeTarget(orgHolder(input)).tx,
      input
    )
    expect(facts.fullAccess).toEqual([])
    expect(rightsSourceDiagnostics(facts).refusal).toBeUndefined()
  })

  /** Ціль з одним прямим носієм `OrgAdmin` у скоупі `org-1`. */
  function orgHolder(input: ReturnType<typeof rightsSourceInput>) {
    return {
      present: Object.fromEntries(
        input.tables.map((table) => [`${table.schema}.${table.name}`, true])
      ),
      previousRoles: [
        { role_id: ORG_ADMIN_ID, storage: "scope", storage_id: ORG_KIND_ID },
      ],
      holders: {
        "public.org_role_assignments": [
          { scope: "org-1", actor: "user-1", archetype: ORG_ADMIN_ID },
        ],
      },
    }
  }
})

describe("unknownKeysQuery", () => {
  const LIST = (key: string, from: string, where: string) =>
    `SELECT k.key AS unknown_key, pg_catalog.count(*) OVER () AS total FROM (SELECT DISTINCT ${key}::text AS key FROM ${from} WHERE ${key} IS NOT NULL${where} AND NOT (${key}::text = ANY ($1::text[]))) k ORDER BY k.key COLLATE "C" LIMIT ${RIGHTS_SOURCE_LIMIT}`

  it("the keys query reads the role table through the same join and conditions", () => {
    // Те саме з'єднання й ті самі умови, що в `rights_mine` (DB-кейс
    // `poly-plan-keys` у test/db/rights-sources.db.test.ts).
    const query = unknownKeysQuery(sourceNamed(poly, "polyGrants"))
    expect(tree(query.sql)).toEqual(
      tree(
        LIST(
          "sr.key",
          "public.poly_grants src JOIN public.source_roles sr ON sr.id = src.role_id AND sr.org_id IS NULL",
          " AND src.scope_type = 'org'"
        )
      )
    )
    const roles = { schema: "public", name: "source_roles" }
    const grants = { schema: "public", name: "poly_grants" }
    expect(query.columns).toEqual([
      { table: grants, column: "role_id" },
      { table: grants, column: "scope_type" },
      { table: roles, column: "id" },
      { table: roles, column: "key" },
      { table: roles, column: "org_id" },
    ])
  })

  it.each([
    { case: "without an active column", active: undefined, where: "" },
    {
      case: "with a mapped active column",
      active: "is_active",
      where: " AND src.is_active IS TRUE",
    },
  ])(
    "a key column source reads the key directly ($case)",
    ({ active, where }) => {
      const source = {
        ...sourceNamed(adopted, "grants"),
        ...(active === undefined ? {} : { active }),
      }
      const query = unknownKeysQuery(source)
      expect(tree(query.sql)).toEqual(
        tree(LIST("src.role_key", "public.role_grant src", where))
      )
      const table = { schema: "public", name: "role_grant" }
      expect(query.columns).toEqual([
        { table, column: "role_key" },
        ...(active === undefined ? [] : [{ table, column: active }]),
      ])
    }
  )
})

describe("rightsSourceInput", () => {
  it("checks the owner of a role table", () => {
    // Таблиця ролей підлягає тій самій перевірці доступу.
    const input = inputOf(poly)
    const names = input.tables.map((t) => `${t.schema}.${t.name}`)
    expect([...names].sort()).toEqual(
      [
        "public.global_grant",
        "public.membership",
        "public.poly_grants",
        "public.role_grant",
        "public.source_roles",
      ].sort()
    )
    expect(
      input.assignments.map((a) => [a.source.name, [...a.keys].sort()])
    ).toEqual([
      ["grants", [ADOPTED_LEAD_KEY]],
      ["globalGrants", [ADOPTED_SUPPORT_KEY]],
      ["polyGrants", [ADOPTED_MEMBER_KEY]],
      ["polyContainerGrants", [ADOPTED_LEAD_KEY]],
    ])
  })
})

// Носії прийнятого джерела членства читають факт рівня службових користувачів
// (спека М9 §5.2): без нього на цілі носіїв не читають, як без решти таблиць.
describe("rights source input of service users", () => {
  it("names the service users fact among the holder tables of an adopted membership level", () => {
    const holderTables = (model: CompiledModel) =>
      Object.fromEntries(
        inputOf(model).catalogs.map((c) => [
          c.level.level === "scope" ? c.level.scopeKindId : "global",
          c.holderTables.map((t) => `${t.schema}.${t.name}`),
        ])
      )
    expect(holderTables(adopted)[ORG_KIND_ID]).toEqual([
      "public.membership",
      "public.users",
      "simetra.service_users",
    ])
  })
})

describe("rights source input of a snake_case project", () => {
  // Колонки довідників прав несуть `origin.standard` у стилі свого знімка
  // `custom_role` у snake_case. Фізичні імена від стилю не залежать,
  // тож вхід читача мусить збігтися з camelCase.
  it("reads the catalog columns by the desired model's styled names", async () => {
    const camel = (await compile(withRoles())).model!
    const snake = (await compile(snakeCaseTwin(withRoles()))).model!
    const input = (model: CompiledModel) => inputOf(model).catalogs
    expect(input(snake)).toEqual(input(camel))
  })

  it("reads the applied snapshot by its own style, not the desired one", async () => {
    const camel = (await compile(withRoles())).model!
    const snake = (await compile(snakeCaseTwin(withRoles()))).model!
    const input = inputOf(snake, camel)
    expect(input.catalogs).toEqual(inputOf(camel, camel).catalogs)
  })

  it("applied snake_case, desired snake_case", async () => {
    const camel = (await compile(withRoles())).model!
    const snake = (await compile(snakeCaseTwin(withRoles()))).model!
    expect(inputOf(snake, snake).catalogs).toEqual(
      inputOf(camel, camel).catalogs
    )
  })
})

describe("rightsCatalogEntries: controls of the rule", () => {
  const model = async (files: ReadonlyMap<string, string>) => {
    const result = await compile(files)
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return result.model!
  }
  const snapshot = (m: CompiledModel) =>
    JSON.parse(JSON.stringify(canonicalSnapshot(m))) as unknown

  it("passes a membership catalog that is a new object", async () => {
    // Вид `org` проміжної моделі дуги членства — без членства; новий
    // довідник членства з новим id рядків до правила запису не має
    const files = regimeArcs()[0]!.intermediate()
    const applied = await model(files)
    files.set(
      "catalogs/NewMember/NewMember.meta.json",
      JSON.stringify(
        catalog(uuid(6990), "NewMember", "new_member", {
          membership: { user: "user" },
          attributes: [
            refAttribute(6991, "user", "user_id", {
              kind: "Catalog",
              name: "Users",
            }),
          ],
        })
      )
    )
    const desired = await model(files)
    expect(desired.contracts.membership.map((m) => m.objectId)).toEqual([
      uuid(6990),
    ])
    expect(rightsCatalogEntries(desired, snapshot(applied))).toEqual([])
  })

  it("leaves catalogs that already were membership and role assignments", async () => {
    const m = await model(withRoles())
    expect(m.contracts.membership.length).toBeGreaterThan(0)
    expect(m.contracts.rightsCatalogs.length).toBeGreaterThan(0)
    expect(rightsCatalogEntries(m, snapshot(m))).toEqual([])
  })

  it("has nothing to refuse on the first apply", async () => {
    const m = await model(withRoles())
    expect(rightsCatalogEntries(m, undefined)).toEqual([])
  })
})
