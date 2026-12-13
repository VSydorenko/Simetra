import { describe, expect, it, vi } from "vitest"
import {
  applyChanges,
  canonicalSnapshot,
  compile,
  type CompiledModel,
  MECHANICS_FUNCTION,
  mechanicsTriggerName,
  promoteObject,
  effectsFunctionName,
  effectsTriggerNames,
  IDENTITY_TRIGGERS,
  platformFunctionSignatures,
  type PromotionRecord,
} from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_LOGIN_ROLES,
  quoteIdent,
  type CatalogModel,
  type DatabaseProvider,
} from "simetra/model"
import {
  APPLY_STATE_FORMAT,
  FINGERPRINT_SECTIONS,
  buildPlan,
  desiredForApply,
  identityTriggerLocks,
  planPlatformFunctions,
  type ApplyDatabase,
  type ApplyTransaction,
  type EngineAction,
  type EngineCatalog,
  type PromotionInput,
  type SchemaEngine,
} from "simetra/schema"
import {
  catalog,
  expectClean,
  metaFiles,
  project,
} from "../../../compiler/__tests__/helpers"
import {
  ATTACHMENTS_TABLE,
  CHECKLIST_TABLE,
  TAG_ID,
  adoptedSourcesDomain,
  adminRoles,
  GLOBAL_ADMIN_ID,
  compileRights,
  policyDomain,
  promotableTag,
  promotedRights,
  regimeArcs,
  regimePromoted,
  withRightsData,
  ROLE_FILE,
  rightsFiles,
  tagMapping,
  TASK_FILE,
} from "../../../compiler/__tests__/fixtures/rights"
import {
  COUNTERPARTY_ID,
  counterpartyMapping,
  promotionProject,
} from "../../../compiler/__tests__/fixtures/promotion"
import { uuid } from "../../../compiler/__tests__/helpers"
import { applyDiagnostic } from "../diagnostic"
import { requiredPermissions, type PlanStep } from "../steps"
import type { IdentityTableFacts } from "../plan"

// Фейкова ціль не доходить до готового плану, а шлях з промоцією до дозволів
// — теж: обгортка лише записує кроки, які повернув класифікатор
const classified = vi.hoisted(() => [] as { id: string; sql: string }[][])
vi.mock("../steps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../steps")>()
  return {
    ...actual,
    classifySteps: (...args: Parameters<typeof actual.classifySteps>) => {
      const steps = actual.classifySteps(...args)
      classified.push(steps)
      return steps
    },
  }
})

/**
 * Конвеєр плану на фейковому порті — лише те, що не потребує справжньої
 * бази; решта — у `build-plan.db.test.ts` designer.
 */
describe("planPlatformFunctions", () => {
  // Функцію стану застосування рендерить T2 з фіксованим тілом, тож для
  // перевірки функцій вона платформна, як і функції шару: інакше роль
  // застосування без `EXECUTE` на неї бачила б «сліпу» функцію на кожному плані
  it("adds the apply state functions to the platform functions of the model", async () => {
    const m = (
      await compile(
        metaFiles({
          "project.meta.json": project(),
          "catalogs/Users/Users.meta.json": catalog("Users", {
            role: "users",
            scope: "none",
          }),
        })
      )
    ).model!
    const layer = platformFunctionSignatures(m.sqlUnits)
    expect(layer.length).toBeGreaterThan(0)
    expect(planPlatformFunctions(m)).toEqual(
      [
        ...layer,
        "simetra.applied_snapshot_hash()",
        "simetra.applied_runtime_catalog()",
        "simetra.row_version_epoch()",
        "simetra.reset_row_version_epoch()",
      ].sort()
    )
  })
})

describe("buildPlan", () => {
  // Без функції носіїв на цілі (база до цього запобіжника) «до» невідоме:
  // план не вигадує втрати, а йде далі — запобіжник на COMMIT стане першим
  // носієм цього знання після застосування
  it.each([
    { assigned: true, removeCatalogs: false, holdersFn: true, refusal: true },
    { assigned: false, removeCatalogs: false, holdersFn: true, refusal: false },
    { assigned: true, removeCatalogs: true, holdersFn: true, refusal: true },
    { assigned: false, removeCatalogs: true, holdersFn: true, refusal: false },
    { assigned: true, removeCatalogs: false, holdersFn: false, refusal: false },
  ])(
    "handles removal of fullAccess (assigned: $assigned, catalogs removed: $removeCatalogs, holders function: $holdersFn)",
    async ({ assigned, removeCatalogs, holdersFn, refusal }) => {
      const old = (await compile(policyDomain(adminRoles()))).model!
      const compiledDesired = await compile(
        removeCatalogs
          ? rightsFiles()
          : policyDomain(adminRoles(), {
              [ROLE_FILE("GlobalAdmin")]: { fullAccess: false },
            })
      )
      expect(
        compiledDesired.diagnostics.filter((d) => d.severity === "error")
      ).toEqual([])
      const desired = compiledDesired.model!
      const target = await fakeTarget(old, {
        notCopies: [],
        rights: {
          holdersFn,
          previousRoles: [
            { role_id: GLOBAL_ADMIN_ID, storage: "global", storage_id: null },
          ],
          rows: assigned
            ? {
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
            : {},
          holders: assigned
            ? {
                "public.global_role_assignments": [
                  {
                    scope: "00000000-0000-0000-0000-000000000000",
                    actor: "user-1",
                    archetype: GLOBAL_ADMIN_ID,
                  },
                ],
              }
            : {},
        },
      })
      const outcome = await buildPlan(
        shadowFailing(),
        { reader: target.reader, scratch: emptyScratch },
        desired,
        { target: { url: "postgres://target" } },
        []
      )
      expect(
        outcome.diagnostics.some(
          (d) => d.code === "plan.rights-full-access-lost"
        )
      ).toBe(refusal)
      if (refusal) expect(outcome.status).toBe("refused")
      else
        expect(
          outcome.diagnostics.some((d) => d.code === SHADOW_FAILED.code)
        ).toBe(true)
    }
  )

  it.each([
    ["a role without BYPASSRLS", { bypassrls: false, superuser: false }],
    ["a missing role row (fail-closed)", "none" as const],
  ])(
    "refuses %s before any state read or platform-role check",
    async (_name, owner) => {
      const model = (await compile(policyDomain(adminRoles()))).model!
      const queries: string[] = []
      const target = await fakeTarget(model, {
        notCopies: [],
        owner,
        queries,
      })
      const outcome = await buildPlan(
        fakeEngine([]),
        { reader: target.reader, scratch: emptyScratch },
        model,
        { target: { url: "postgres://target" } },
        []
      )
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [{ code: "plan.owner-not-bypassrls" }],
      })
      // Гейт — останнє читання: далі ні стану застосування, ні ролей платформи
      expect(queries.at(-1)).toContain("AS bypassrls")
      expect(queries.filter((q) => q.includes("AS bypassrls"))).toHaveLength(1)
    }
  )

  // Гейт таблиці ідентичності — у тій самій читальній транзакції,
  // що й гейт власника: відмова до стану, платформних ролей і будь-якої тіні
  it("refuses a plan without the identity table before any state read or platform-role check", async () => {
    const model = (await compile(policyDomain(adminRoles()))).model!
    const queries: string[] = []
    const target = await fakeTarget(model, {
      notCopies: [],
      queries,
      identity: { usage: true, exists: false, trigger: false, triggers: [] },
    })
    const outcome = await buildPlan(
      fakeEngine([]),
      { reader: target.reader, scratch: emptyScratch },
      model,
      { target: { url: "postgres://target" } },
      []
    )
    expect(outcome).toEqual({
      status: "refused",
      diagnostics: [
        expect.objectContaining({
          code: "plan.identity-table-missing",
          params: {
            table: expect.stringContaining(
              PROVIDER_IDENTITY_SOURCES.supabase.table.name
            ),
            reason: "table",
          },
        }),
      ],
    })
    expect(queries.at(-1)).toContain('AS "triggers"')
    // Гейт власника — раніше: роль без BYPASSRLS не дійшла б і до фактів
    const ownerGate = queries.findIndex((q) => q.includes("AS bypassrls"))
    expect(ownerGate).toBeGreaterThanOrEqual(0)
    expect(ownerGate).toBeLessThan(queries.length - 1)
  })

  it("counts only an ordinary or partitioned table as the identity table", async () => {
    const model = (await compile(policyDomain(adminRoles()))).model!
    const queries: string[] = []
    const target = await fakeTarget(model, {
      notCopies: [],
      queries,
      identity: { usage: true, exists: false, trigger: false, triggers: [] },
    })
    await buildPlan(
      fakeEngine([]),
      { reader: target.reader, scratch: emptyScratch },
      model,
      { target: { url: "postgres://target" } },
      []
    )
    // Вид, послідовність чи індекс з тим самим іменем — не таблиця
    expect(queries.find((q) => q.includes('AS "triggers"'))).toMatch(
      /c\.relkind IN \('r', 'p'\)/
    )
  })

  it("reads no identity facts for a model without provision triggers", async () => {
    const compiled = await compile(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Items/Items.meta.json": catalog("Items"),
      })
    )
    expectClean(compiled)
    const model = compiled.model!
    const queries: string[] = []
    const target = await fakeTarget(model, {
      notCopies: [],
      queries,
      // Відмова, якби факти прочитали: тест бачить і запит, і її відсутність
      identity: { usage: false, exists: false, trigger: false, triggers: [] },
    })
    const outcome = await buildPlan(
      shadowFailing(),
      { reader: target.reader, scratch: emptyScratch },
      model,
      { target: { url: "postgres://target" } },
      []
    )
    expect(outcome.diagnostics.map((d) => d.code)).not.toContain(
      "plan.identity-table-missing"
    )
    expect(queries.some((q) => q.includes('AS "triggers"'))).toBe(false)
  })

  it("hands the engine the hashed effects function of a long table and no truncated one", async () => {
    // До хешу ім'я функції ефектів довгої таблиці було іменем її
    // тригера (обрізане алгоритмом Postgres). Сам перехід — DROP старої й
    // CREATE нової — робить двигун: усе в межі схеми, чого немає в бажаному,
    // він прибирає. Тож план мусить дати йому бажаний стан без старого
    // імені й межу, що володіє схемою таблиці
    const table = { schema: "public", name: "e".repeat(60) }
    const fresh = await compileRights(
      policyDomain({ [TASK_FILE]: { physicalName: table.name } })
    )
    expectClean(fresh)
    const desired = fresh.model!
    const hashed = effectsFunctionName(table).name
    const truncated = effectsTriggerNames(table).all
    expect(hashed).not.toBe(truncated)
    // Застосований стан — та сама модель зі старим ім'ям функції в одиницях
    // і в порядку створення
    const renamed = <T>(value: T): T =>
      JSON.parse(JSON.stringify(value).replaceAll(hashed, truncated)) as T
    const applied: CompiledModel = {
      ...desired,
      sqlUnits: renamed(desired.sqlUnits),
      creationOrder: renamed(desired.creationOrder),
    }
    expect(
      applied.sqlUnits.some(
        (u) => u.identity === `function:public.${truncated}()`
      )
    ).toBe(true)
    const target = await fakeTarget(applied, { notCopies: [] })
    const handed: { sql: string; schemas: readonly string[] }[] = []
    const engine = new Proxy(fakeEngine([]), {
      get: (target, name) =>
        name === "withDesiredShadow"
          ? (_o: unknown, sql: string, scope: { schemas: string[] }) => {
              handed.push({ sql, schemas: scope.schemas })
              return Promise.resolve({
                status: "shadow-failed",
                diagnostics: [SHADOW_FAILED],
              })
            }
          : target[name as keyof SchemaEngine],
    })
    await buildPlan(
      engine,
      { reader: target.reader, scratch: emptyScratch },
      desired,
      { target: { url: "postgres://target" } },
      []
    )
    expect(handed).toHaveLength(1)
    const [{ sql, schemas }] = handed as [(typeof handed)[0]]
    expect(sql).toContain(`CREATE OR REPLACE FUNCTION public.${hashed}()`)
    // Тригер зберігає ім'я, але кличе нову функцію: двигун його замінює
    expect(sql).toMatch(
      new RegExp(
        `CREATE TRIGGER ${truncated} [^;]* EXECUTE FUNCTION public\\.${hashed}\\(\\);`
      )
    )
    expect(sql).not.toContain(`public.${truncated}()`)
    expect(schemas).toContain(table.schema)
  })

  it("refuses a server older than Postgres 17 before reading its facts", async () => {
    // Платформна спека §1: Postgres 17 — мінімум; без цієї відмови читання
    // фактів упало б сирим `42703` на `datlocale`
    const compiled = await compile(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Party/Party.meta.json": catalog("Party"),
      })
    )
    expect(compiled.diagnostics).toEqual([])
    const statements: string[] = []
    const tx: ApplyTransaction = {
      query: async <R extends Record<string, unknown>>(sql: string) => {
        statements.push(sql)
        return (sql.includes("server_version_num")
          ? [{ num: 160004, version: "16.4" }]
          : []) as unknown as R[]
      },
      extract: () => Promise.reject(new Error("no extract expected")),
    }
    const reader: ApplyDatabase = {
      statement: () => Promise.reject(new Error("no statement expected")),
      transaction: (_db, _end, fn) => fn(tx),
    }
    const scratch: ApplyDatabase = {
      statement: () => Promise.reject(new Error("no statement expected")),
      transaction: () => Promise.reject(new Error("no copy expected")),
    }
    // Двигун не потрібен: відмова — до будь-якого витягу
    const engine = new Proxy({} as SchemaEngine, {
      get: (_, name) => {
        throw new Error(`no engine call expected: ${String(name)}`)
      },
    })
    const outcome = await buildPlan(
      engine,
      { reader, scratch },
      compiled.model!,
      { target: { url: "postgres://fake" } },
      []
    )
    expect(outcome).toMatchObject({
      status: "refused",
      diagnostics: [
        { code: "apply.server-unsupported", params: { version: "16.4" } },
      ],
    })
    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain("server_version_num")
  })

  it("refuses a separate shadow server on the postgres profile before any database access", async () => {
    // Тіні профілю будують із шаблону кластера цілі. Відмова — до
    // платформних ролей, тож підставний порт не отримує жодного запиту
    const compiled = await compile(
      metaFiles({
        "project.meta.json": project({ database: { provider: "postgres" } }),
        "catalogs/Party/Party.meta.json": catalog("Party"),
      })
    )
    expect(compiled.diagnostics).toEqual([])
    const never = (what: string) => () =>
      Promise.reject(new Error(`no ${what} expected`))
    const reader: ApplyDatabase = {
      statement: never("statement"),
      transaction: never("transaction"),
    }
    const engine = new Proxy({} as SchemaEngine, {
      get: (_, name) => {
        throw new Error(`no engine call expected: ${String(name)}`)
      },
    })
    const outcome = await buildPlan(
      engine,
      { reader, scratch: reader },
      compiled.model!,
      {
        target: { url: "postgres://target" },
        shadowBase: { url: "postgres://shadow" },
      },
      []
    )
    expect(outcome).toMatchObject({
      status: "refused",
      diagnostics: [{ code: "plan.shadow-base-unsupported" }],
    })
  })

  it.each([
    { server: "target", promotions: false },
    { server: "shadow", promotions: false },
    { server: "target", promotions: true },
  ])(
    "refuses a plan when the command role is missing on the $server server (promotion: $promotions)",
    async ({ server, promotions }) => {
      const compiled = await compile(
        metaFiles({
          "project.meta.json": project(),
          "catalogs/Party/Party.meta.json": catalog("Party"),
        })
      )
      const urls = {
        target: "postgres://target",
        shadow: "postgres://shadow",
      }
      // Свіжа ціль Postgres 17; роль команд є лише на іншому сервері, а
      // група споживача сигналів — на обох: відмова — лише за роллю команд
      const role = (name: string) => ({
        name,
        attributes: {},
        memberOf: [],
        members: [],
        requestPath: [],
      })
      const reader: ApplyDatabase = {
        statement: () => Promise.reject(new Error("no statement expected")),
        transaction: (db, _end, fn) =>
          fn({
            query: async <R extends Record<string, unknown>>(
              sql: string,
              params?: unknown[]
            ) =>
              (sql.includes("server_version_num")
                ? [{ num: 170004, version: "17.4", major: 17 }]
                : sql.includes("AS bypassrls")
                  ? [{ bypassrls: true, superuser: false }]
                  : sql.includes("pg_auth_members")
                    ? [
                        ...(db.url !== urls[server as "target" | "shadow"]
                          ? [role(PLATFORM_ROLES.command)]
                          : []),
                        role(PLATFORM_ROLES.signalConsumer),
                      ]
                    : sql.includes("rolname AS name")
                      ? ((params?.[0] ?? []) as string[]).map((name) => ({
                          name,
                        }))
                      : []) as unknown as R[],
            extract: () => Promise.reject(new Error("no extract expected")),
          }),
      }
      const scratch: ApplyDatabase = {
        statement: () => Promise.reject(new Error("no statement expected")),
        transaction: () => Promise.reject(new Error("no copy expected")),
      }
      // Будь-який виклик двигуна — і `withDesiredShadow` — кидає: відмова
      // мусить прийти до тіні й до гілки промоції
      const engine = new Proxy({} as SchemaEngine, {
        get: (_, name) => {
          throw new Error(`no engine call expected: ${String(name)}`)
        },
      })
      // Запис промоції відмова не читає: вона — до розгалуження
      const records: PromotionInput[] = promotions
        ? [{ record: {} as PromotionRecord, file: "plans/x.promotion.json" }]
        : []
      const outcome = await buildPlan(
        engine,
        { reader, scratch },
        compiled.model!,
        { target: { url: urls.target }, shadowBase: { url: urls.shadow } },
        records
      )
      expect(outcome).toMatchObject({
        status: "refused",
        diagnostics: [
          {
            code: "plan.platform-role-missing",
            params: { role: PLATFORM_ROLES.command, server },
          },
        ],
      })
    }
  )

  it.each([
    { case: "plan", promotion: false },
    { case: "plan with a promotion", promotion: true },
  ])(
    "carrier copy steps reach the footprint without a read of the target ($case)",
    async ({ promotion }) => {
      // У marker цілі колонки копій ТЧ `checklist` і `attachments` не
      // були копіями, а в кожній таблиці є рядок — план дає кроки даних
      // копій, а не відмову, і ціль на рядки не читає. Слід плану питає
      // право `LOCK` на таблиці кроків: `checklist` і її джерело є, а
      // `attachments`, яку план створює, кроку не має. Фейк зупиняє план на
      // цьому читанні; самі кроки доводить `carrier-backfill.test.ts`
      const { before, desired, records } = promotion
        ? await promotedTag()
        : await samePolicyDomain()
      const target = await fakeTarget(before, {
        notCopies: [CHECKLIST_TABLE, ATTACHMENTS_TABLE],
      })
      await expect(
        buildPlan(
          fakeEngine([createTable(ATTACHMENTS_TABLE)]),
          { reader: target.reader, scratch: emptyScratch },
          desired,
          { target: { url: "postgres://target" } },
          records
        )
      ).rejects.toBeInstanceOf(ReachedLockRights)
      const names = target.lockTables.map((t) => t.name)
      expect(names).toContain(CHECKLIST_TABLE)
      expect(names).toContain("task")
      expect(names).not.toContain(ATTACHMENTS_TABLE)
    }
  )

  it.each([
    { case: "plan", promotion: false },
    { case: "plan with a promotion", promotion: true },
  ])(
    "hands the blind-function read the apply state function as a platform one ($case)",
    async ({ promotion }) => {
      // Проводка `planPlatformFunctions` у слід плану: без функції стану
      // роль застосування без `EXECUTE` на неї бачила б «сліпу» функцію
      const { before, desired, records } = promotion
        ? await promotedTag()
        : await samePolicyDomain()
      const target = await fakeTarget(before, {
        notCopies: [],
        toBlindFunctions: true,
      })
      await expect(
        buildPlan(
          fakeEngine([createTable(ATTACHMENTS_TABLE)]),
          { reader: target.reader, scratch: emptyScratch },
          desired,
          { target: { url: "postgres://target" } },
          records
        )
      ).rejects.toBeInstanceOf(ReachedBlindFunctions)
      expect(target.platformFunctions).toEqual([planPlatformFunctions(desired)])
      expect(target.platformFunctions[0]).toContain(
        "simetra.applied_snapshot_hash()"
      )
    }
  )

  it.each([
    { case: "plan", promotion: false },
    { case: "plan with a promotion", promotion: true },
  ])(
    "refuses a plan when the apply role cannot bypass RLS of a source table ($case)",
    async ({ promotion }) => {
      // Відмова — до витягу й тіні, до розгалуження
      // промоції; двигун не кличеться зовсім
      const { before, desired, records } = promotion
        ? await promotedTag(adoptedSourcesDomain)
        : await samePolicyDomain(adoptedSourcesDomain)
      const target = await fakeTarget(before, {
        notCopies: [],
        sources: { owned: false },
      })
      const engine = new Proxy({} as SchemaEngine, {
        get: (_, name) => {
          throw new Error(`no engine call expected: ${String(name)}`)
        },
      })
      const outcome = await buildPlan(
        engine,
        { reader: target.reader, scratch: emptyScratch },
        desired,
        { target: { url: "postgres://target" } },
        records
      )
      expect(outcome.status).toBe("refused")
      expect(outcome.diagnostics.map((d) => [d.code, d.severity])).toEqual([
        ["plan.rights-source-access", "error"],
      ])
    }
  )

  it.each([
    { case: "plan", promotion: false },
    { case: "plan with a promotion", promotion: true },
  ])(
    "warns about unknown role keys in a source ($case)",
    async ({ promotion }) => {
      // Попередження, а не відмова — план іде далі, до бажаної тіні
      // (тут вона падає, і відмова несе зібрані до неї діагностики)
      const { before, desired, records } = promotion
        ? await promotedTag(adoptedSourcesDomain)
        : await samePolicyDomain(adoptedSourcesDomain)
      const target = await fakeTarget(before, {
        notCopies: [],
        sources: { owned: true, unknownKey: "stale" },
      })
      const outcome = await buildPlan(
        shadowFailing(),
        { reader: target.reader, scratch: emptyScratch },
        desired,
        { target: { url: "postgres://target" } },
        records
      )
      const codes = outcome.diagnostics.map((d) => d.code)
      expect(codes).toContain(SHADOW_FAILED.code)
      expect(
        outcome.diagnostics
          .filter((d) => d.code === "plan.rights-source-unknown-keys")
          .map((d) => [d.severity, d.params])
      ).toEqual([
        ["warning", { source: "grants", keys: "stale", more: 0 }],
        ["warning", { source: "globalGrants", keys: "stale", more: 0 }],
      ])
    }
  )
})

describe.each(regimeArcs())(
  "buildPlan: an existing object becoming a $arc catalog",
  (arc) => {
    // Відмова — до ролей, витягу й тіні: двигун не кличеться зовсім
    const noEngine = () =>
      new Proxy({} as SchemaEngine, {
        get: (_, name) => {
          throw new Error(`no engine call expected: ${String(name)}`)
        },
      })
    const plan = async (
      before: CompiledModel,
      desired: CompiledModel,
      records: PromotionInput[]
    ) => {
      const target = await fakeTarget(before, { notCopies: [] })
      return buildPlan(
        noEngine(),
        { reader: target.reader, scratch: emptyScratch },
        desired,
        { target: { url: "postgres://target" } },
        records
      )
    }
    const refusal = [
      [
        "plan.rights-catalog-entry",
        "error",
        { objectId: arc.objectId, kind: "Catalog", name: arc.name },
      ],
    ]

    // Третє застосування: таблицю вже промотовано у звичайний довідник
    // (друге), а каталогом прав його робить окрема зміна моделі
    it("refuses the declaration over the plain catalog a promotion left", async () => {
      const { promoted, files } = await regimePromoted(arc)
      const desired = (await compileRights(withRightsData(files, arc))).model!
      const outcome = await plan(promoted, desired, [])
      expect(outcome.status).toBe("refused")
      expect(
        outcome.diagnostics.map((d) => [d.code, d.severity, d.params])
      ).toEqual(refusal)
    }, 30_000)

    // Друге застосування: промоція, чий файл каталогом прав зробила правка
    // після `promote`
    it("refuses the promotion that makes the table a rights catalog", async () => {
      const { intermediate, files, record } = await regimePromoted(arc)
      const desired = (await compileRights(withRightsData(files, arc))).model!
      const outcome = await plan(intermediate, desired, [
        { record, file: `plans/${record.objectId}.promotion.json` },
      ])
      expect(outcome.status).toBe("refused")
      expect(
        outcome.diagnostics.map((d) => [d.code, d.severity, d.params])
      ).toEqual(refusal)
    }, 30_000)
  }
)

describe("buildPlan: identity trigger lock", () => {
  // Гейт — над кроками обох шляхів плану: без промоції після класифікації,
  // з промоцією — над кроками копії після наміру
  // Зняття й увімкнення вимкненого тригера провізії — обидва лише для
  // власника таблиці
  const CASES = [
    { case: "plan", promotion: false, reason: "removed" },
    { case: "plan with a promotion", promotion: true, reason: "removed" },
    { case: "plan", promotion: false, reason: "disabled" },
    { case: "plan with a promotion", promotion: true, reason: "disabled" },
  ] as const
  const lockedAction = (
    reason: "removed" | "disabled",
    provider: DatabaseProvider
  ): EngineAction =>
    reason === "removed"
      ? dropIdentityTrigger(provider)
      : enableTrigger(PROVIDER_IDENTITY_SOURCES[provider].table)

  it.each(CASES)(
    "refuses a $reason provision trigger on the postgres profile ($case)",
    async ({ promotion, reason }) => {
      const domain = onProvider("postgres")
      const { before, desired, records } = promotion
        ? await promotedTag(domain)
        : await samePolicyDomain(domain)
      const target = await fakeTarget(before, { notCopies: [] })
      const outcome = await buildPlan(
        fakeEngine([lockedAction(reason, "postgres")]),
        { reader: target.reader, scratch: emptyScratch },
        desired,
        { target: { url: "postgres://target" } },
        records
      )
      const table = PROVIDER_IDENTITY_SOURCES.postgres.table
      expect(outcome.status).toBe("refused")
      expect(outcome.diagnostics.filter((d) => d.severity === "error")).toEqual(
        [
          expect.objectContaining({
            code: "plan.identity-trigger-locked",
            params: {
              trigger: IDENTITY_TRIGGERS[0],
              table: `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`,
              login: PROVIDER_LOGIN_ROLES.postgres[0],
              reason,
            },
          }),
        ]
      )
      // Відмова — до сліду плану: права LOCK ціль не питали
      expect(target.lockTables).toEqual([])
    }
  )

  it.each(CASES)(
    "lets the supabase profile pass a $reason provision trigger ($case)",
    async ({ promotion, reason }) => {
      const { before, desired, records } = promotion
        ? await promotedTag()
        : await samePolicyDomain()
      const target = await fakeTarget(before, { notCopies: [] })
      // Гейт пропускає: план іде до сліду, де фейк його зупиняє
      await expect(
        buildPlan(
          fakeEngine([lockedAction(reason, "supabase")]),
          { reader: target.reader, scratch: emptyScratch },
          desired,
          { target: { url: "postgres://target" } },
          records
        )
      ).rejects.toBeInstanceOf(ReachedLockRights)
    }
  )
})

describe("buildPlan: a merged trigger replacement over a foreign trigger", () => {
  // Чужий тригер — немає в marker цілі. Двигун міняє його парою DROP +
  // CREATE, план зливає її в `CREATE OR REPLACE TRIGGER`, і дозвіл лишається:
  // його вимагає перевизначення чужого об'єкта на місці
  const TABLE = { schema: "public", name: "foreign_items" }
  const NAME = "foreign_trg"
  const live: CatalogModel = {
    tables: [],
    enumTypes: [],
    units: [
      {
        class: "trigger",
        identity: `trigger:${TABLE.schema}.${TABLE.name}.${NAME}`,
        schema: TABLE.schema,
        name: NAME,
        sql: `CREATE TRIGGER ${NAME} AFTER INSERT ON ${TABLE.schema}.${TABLE.name} FOR EACH ROW EXECUTE FUNCTION public.f()`,
      },
    ],
  }
  const ref = {
    kind: "trigger",
    schema: TABLE.schema,
    table: TABLE.name,
    name: NAME,
  }
  const pair = (): EngineAction[] => [
    {
      ...createTable("unused"),
      sql: `DROP TRIGGER ${NAME} ON ${TABLE.schema}.${TABLE.name}`,
      verb: "drop",
      produces: [],
      produced: [],
      destroys: [`trigger:${TABLE.schema}.${TABLE.name}.${NAME}`],
      destroyed: [ref],
      lockedTables: [TABLE],
      lockClass: "accessExclusive",
    },
    {
      ...createTable("unused"),
      sql: `CREATE TRIGGER ${NAME} AFTER INSERT ON ${TABLE.schema}.${TABLE.name} FOR EACH ROW EXECUTE FUNCTION public.f()`,
      verb: "create",
      produces: [`trigger:${TABLE.schema}.${TABLE.name}.${NAME}`],
      produced: [ref],
      lockedTables: [TABLE],
      lockClass: "shareRowExclusive",
    },
  ]

  it.each([
    { case: "plan", promotion: false },
    { case: "plan with a promotion", promotion: true },
  ])(
    "requires the permission of the merged step ($case)",
    async ({ promotion }) => {
      const { before, desired, records } = promotion
        ? await promotedTag()
        : await samePolicyDomain()
      const target = await fakeTarget(before, {
        notCopies: [],
        toBlindFunctions: true,
      })
      classified.length = 0
      await expect(
        buildPlan(
          fakeEngine(pair(), live),
          { reader: target.reader, scratch: emptyScratch },
          desired,
          { target: { url: "postgres://target" } },
          records
        )
      ).rejects.toBeInstanceOf(ReachedBlindFunctions)
      const steps = classified.find((c) =>
        c.some((st) => /^CREATE OR REPLACE TRIGGER/i.test(st.sql))
      )!
      const merged = steps.filter((st) =>
        /^CREATE OR REPLACE TRIGGER/i.test(st.sql)
      )
      expect(merged).toHaveLength(1)
      expect(steps.some((st) => /^DROP TRIGGER/i.test(st.sql))).toBe(false)
      expect(
        requiredPermissions({
          steps: steps as PlanStep[],
          drift: null,
          promotion: null,
        })
      ).toEqual([merged[0]!.id])
    }
  )
})

describe("identityTriggerLocks", () => {
  const table = { schema: "idp", name: "users" }
  const ref = (name: string, on = table) => ({
    kind: "trigger",
    schema: on.schema,
    table: on.name,
    name,
  })
  const step = (over: Partial<EngineAction> = {}): EngineAction => ({
    ...enableTrigger(table),
    verb: "create",
    consumes: [],
    consumed: [],
    lockedTables: [],
    ...over,
  })
  const [provision] = IDENTITY_TRIGGERS as [string]

  it("refuses a step that removes a provision trigger", () => {
    expect(
      identityTriggerLocks(
        [step({ destroyed: [ref(provision)] })],
        table,
        "owner_login"
      )
    ).toEqual([
      expect.objectContaining({
        code: "plan.identity-trigger-locked",
        severity: "error",
        params: {
          trigger: provision,
          table: "idp.users",
          login: "owner_login",
          reason: "removed",
        },
      }),
    ])
  })

  it("refuses a step that enables a disabled provision trigger", () => {
    expect(
      identityTriggerLocks([enableTrigger(table)], table, "owner_login")
    ).toEqual([
      expect.objectContaining({
        code: "plan.identity-trigger-locked",
        params: {
          trigger: provision,
          table: "idp.users",
          login: "owner_login",
          reason: "disabled",
        },
      }),
    ])
    // Знятий і ввімкнений тригер — одна відмова зняття
    expect(
      identityTriggerLocks(
        [step({ destroyed: [ref(provision)] }), enableTrigger(table)],
        table,
        "owner_login"
      ).map((d) => d.params.reason)
    ).toEqual(["removed"])
  })

  it.each([
    [
      "a replace or a creation (produced only)",
      [step({ produced: [ref(provision)] })],
    ],
    [
      "another trigger of the same table",
      [step({ destroyed: [ref("app_trigger")] })],
    ],
    [
      "a provision trigger name on another table",
      [step({ destroyed: [ref(provision, { schema: "idp", name: "other" })] })],
    ],
    [
      "enabling a provision trigger name on another table",
      [enableTrigger({ schema: "idp", name: "other" })],
    ],
    [
      // Суб'єкт перевизначення — функція провізії, тригер лише вжито
      "an in-place change whose subject is not the trigger",
      [
        step({
          verb: "alter",
          consumes: ["function:idp.f()", `trigger:idp.users.${provision}`],
          consumed: [
            { kind: "function", schema: "idp", name: "f" },
            ref(provision),
          ],
        }),
      ],
    ],
  ])("passes %s", (_name, steps) => {
    expect(identityTriggerLocks(steps, table, "owner_login")).toEqual([])
  })
})

describe("buildPlan: row version first", () => {
  const PARTS = { module: false, contacts: false, invoice: false }

  /** Промоція з кроками даних на `app.counterparties`; ціль — її стан «до». */
  async function dataPromotion() {
    const files = promotionProject(PARTS)
    const before = (await compile(files)).model!
    const result = await promoteObject(files, counterpartyMapping(PARTS), {
      schemaPath: (file, schemaFile) => `schemas-of/${file}/${schemaFile}`,
      newId: (() => {
        let n = 900_000
        return () => uuid(++n)
      })(),
    })
    const desired = (await compile(applyChanges(files, result.changes))).model!
    return {
      before,
      desired,
      records: [
        {
          record: result.record!,
          file: `plans/${COUNTERPARTY_ID}.promotion.json`,
        },
      ] satisfies PromotionInput[],
    }
  }

  /** Двигун, чия жива ціль має `app.counterparties` з живою механікою. */
  function engineWithMechanics(sequence: boolean): SchemaEngine {
    const base = fakeEngine([])
    const table = {
      schema: "app",
      name: "counterparties",
    } as CatalogModel["tables"][number]
    const unit = (identity: string, cls: string, sql: string) =>
      ({ identity, class: cls, sql }) as CatalogModel["units"][number]
    const model: CatalogModel = {
      tables: [table],
      enumTypes: [],
      units: [
        unit(
          `trigger:app.counterparties.${mechanicsTriggerName("counterparties")}`,
          "trigger",
          `CREATE TRIGGER x BEFORE INSERT OR UPDATE ON app.counterparties FOR EACH ROW EXECUTE FUNCTION ${MECHANICS_FUNCTION.schema}.${MECHANICS_FUNCTION.name}()`
        ),
        ...(sequence
          ? [unit("sequence:simetra.row_version", "sequence", "")]
          : []),
      ],
    }
    return new Proxy(base, {
      get: (target, name) =>
        name === "extract"
          ? () =>
              Promise.resolve({
                model,
                catalog: {} as EngineCatalog,
                diagnostics: [],
                unpopulated: [],
              })
          : target[name as keyof SchemaEngine],
    })
  }

  it.each([
    { sequence: false, refused: true },
    { sequence: true, refused: false },
  ])(
    "data steps on a live mechanics table (sequence present: $sequence)",
    async ({ sequence, refused }) => {
      const { before, desired, records } = await dataPromotion()
      const target = await fakeTarget(before, { notCopies: [] })
      const outcome = await buildPlan(
        engineWithMechanics(sequence),
        { reader: target.reader, scratch: emptyScratch },
        desired,
        { target: { url: "postgres://target" } },
        records
      ).catch((e: unknown) => e)
      const codes = (
        outcome as { diagnostics?: { code: string }[] }
      ).diagnostics?.map((d) => d.code)
      if (refused) {
        expect(outcome).toMatchObject({ status: "refused" })
        expect(codes).toContain("plan.row-version-first")
      } else expect(codes ?? []).not.toContain("plan.row-version-first")
    }
  )
})

/** Маркер падіння бажаної тіні фейкового двигуна. */
const SHADOW_FAILED = applyDiagnostic("engine.clone-failed", "error", {
  detail: "fake shadow",
})

/** Двигун, чия бажана тінь падає: план дійшов до неї. */
function shadowFailing(): SchemaEngine {
  const engine = fakeEngine([])
  return new Proxy(engine, {
    get: (target, name) =>
      name === "withDesiredShadow"
        ? () =>
            Promise.resolve({
              status: "shadow-failed",
              diagnostics: [SHADOW_FAILED],
            })
        : target[name as keyof SchemaEngine],
  })
}

type Domain = typeof policyDomain

async function samePolicyDomain(domain: Domain = policyDomain) {
  const model = (await compileRights(domain())).model!
  return { before: model, desired: model, records: [] }
}

/** Домен (типово політик) з прийнятою `Tag` до промоції, після неї й запис. */
async function promotedTag(domain: Domain = policyDomain) {
  const { before, desired, record } = await promotedRights(
    promotableTag(),
    tagMapping(),
    domain
  )
  const records: PromotionInput[] = [
    { record, file: `plans/${TAG_ID}.promotion.json` },
  ]
  return { before, desired, records }
}

/** Копія цілі гілки промоції: усе читає порожнім, кроки наміру приймає. */
const emptyScratch: ApplyDatabase = {
  statement: () => Promise.reject(new Error("no statement expected")),
  transaction: (_db, _end, fn) =>
    fn({
      query: async <R extends Record<string, unknown>>() => [] as R[],
      extract: () => Promise.reject(new Error("no extract expected")),
    }),
}

/** Фейкова ціль дійшла до читання права `LOCK` на таблиці сліду плану. */
class ReachedLockRights extends Error {}

/** Фейкова ціль дійшла до читання «сліпих» функцій (`readBlindFunctions`). */
class ReachedBlindFunctions extends Error {}

const EMPTY_CATALOG: CatalogModel = { tables: [], enumTypes: [], units: [] }

/**
 * Фейкова ціль Postgres 17 з marker `model`: колонки копій таблиць
 * `notCopies` у знімку marker — звичайні колонки. Відбиток і модель
 * каталогу збігаються з marker, тож гейт дрейфу пропускає. Глобальних ADP
 * немає, тож збір середовища копії не бере. `lockTables` — таблиці сліду, на
 * які план питає право `LOCK`; це читання кидає `ReachedLockRights`.
 */
async function fakeTarget(
  model: CompiledModel,
  o: {
    notCopies: readonly string[]
    /** Атрибути ролі сесії для гейта власника; за замовчуванням є BYPASSRLS. */
    owner?: { bypassrls: boolean; superuser: boolean } | "none"
    /** Усі запити, які бачить фейк, — у порядку надходження. */
    queries?: string[]
    /** Факти таблиці ідентичності; за замовчуванням повні (гейт проходить). */
    identity?: IdentityTableFacts
    /**
     * Таблиці прийнятих джерел прав: доступ ролі застосування й ключ ролі,
     * якого не оголошує жодна роль, у кожному джерелі призначень.
     */
    sources?: { owned: boolean; unknownKey?: string }
    /**
     * Право `LOCK` є на всіх таблицях сліду, і план іде до читання «сліпих»
     * функцій: воно кидає `ReachedBlindFunctions`, а `platformFunctions`
     * збирає передані йому платформні сигнатури.
     */
    toBlindFunctions?: true
    rights?: {
      /** Чи є на цілі `simetra.rights_full_access_roles()`. */
      holdersFn: boolean
      previousRoles: {
        role_id: string
        storage: string
        storage_id: string | null
      }[]
      rows: Record<string, Record<string, unknown>[]>
      holders: Record<string, Record<string, unknown>[]>
    }
  }
) {
  const snapshot = JSON.parse(JSON.stringify(canonicalSnapshot(model))) as {
    physical: {
      tables: {
        name: string
        columns: { origin: Record<string, unknown> }[]
      }[]
    }
  }
  for (const table of snapshot.physical.tables)
    if (o.notCopies.includes(table.name))
      for (const column of table.columns) delete column.origin.copyOf
  const fingerprint = Object.fromEntries(
    FINGERPRINT_SECTIONS.map((section) => [section, "h"])
  )
  const marker = {
    format: APPLY_STATE_FORMAT,
    snapshot_hash: model.hash,
    snapshot,
    scope: (await desiredForApply(model)).scope,
    catalog: EMPTY_CATALOG,
    engine_name: ENGINE.name,
    engine_version: ENGINE.version,
    fingerprint,
    fingerprint_version: 1,
    platform_version: "0",
    plan_hash: "p",
  }
  const lockTables: Named[] = []
  const platformFunctions: string[][] = []
  const answer = (sql: string, params: readonly unknown[] = []): unknown[] => {
    o.queries?.push(sql)
    if (sql.includes("pg_database"))
      return [{ major: 17, encoding: "UTF8", collate: "C", ctype: "C" }]
    if (sql.includes("server_version_num"))
      return [{ num: 170004, version: "17.4" }]
    if (sql.includes("AS bypassrls"))
      return o.owner === "none"
        ? []
        : [o.owner ?? { bypassrls: true, superuser: false }]
    if (sql.includes('AS "triggers"'))
      return [
        o.identity ?? {
          usage: true,
          exists: true,
          trigger: true,
          triggers: [],
        },
      ]
    if (sql.includes("AS marker, to_regclass"))
      return [{ marker: true, ledger: true }]
    if (sql.includes("to_jsonb(m)")) return [{ row: JSON.stringify(marker) }]
    if (sql.includes("pg_auth_members"))
      return (params[0] as string[]).map((name) => ({
        name,
        attributes: {},
        memberOf: [],
        members: [],
        requestPath: [],
      }))
    // Ролі, яких бажаний SQL не відносить до платформних, у цій цілі є
    if (sql.includes("rolname AS name"))
      return (params[0] as string[]).map((name) => ({ name }))
    if (sql.includes("AS session")) return [{ session: "app" }]
    if (sql.includes("surface_rel")) return [fingerprint]
    if (sql.includes("current_setting(s.name)"))
      return (params[0] as string[]).map(() => ({ value: "on" }))
    if (sql.includes("AS source_owned")) {
      const [schemas, names] = params as [string[], string[]]
      return schemas.map((schema, i) => ({
        table_schema: schema,
        table_name: names[i],
        source_owned: o.sources?.owned ?? true,
      }))
    }
    if (sql.includes("AS source_column")) {
      const [schemas, names, columns] = params as [string[], string[], string[]]
      return schemas.map((schema, i) => ({
        table_schema: schema,
        table_name: names[i],
        source_column: columns[i],
      }))
    }
    if (sql.includes("AS unknown_key"))
      return o.sources?.unknownKey === undefined
        ? []
        : [{ unknown_key: o.sources.unknownKey, total: "1" }]
    if (sql.includes("AS present") && sql.includes("rights_full_access_roles"))
      return [{ present: o.rights?.holdersFn === true }]
    if (sql.includes("FROM simetra.rights_full_access_roles()"))
      return o.rights?.previousRoles ?? []
    if (sql.includes(" AS actor,") && sql.includes(" AS archetype")) {
      const table = /FROM ([a-z_]+\.[a-z_]+)/.exec(sql)?.[1]
      return table === undefined ? [] : (o.rights?.holders[table] ?? [])
    }
    const rightTable = /FROM ([a-z_]+\.[a-z_]+)/.exec(sql)?.[1]
    if (rightTable !== undefined && o.rights?.rows[rightTable] !== undefined)
      return o.rights.rows[rightTable]!
    // Факти `plpgsql_check`: розширення немає — план іде далі з
    // діагностикою, а не падає
    if (sql.includes('AS "checkSchemaTaken"')) return [{ installed: false }]
    // Право `LOCK` на таблиці сліду читається вже після збору середовища:
    // кроки копій до нього дійшли, далі план фейкам не потрібен
    if (sql.includes("AS lockable")) {
      const tables = JSON.parse(params[0] as string) as Named[]
      lockTables.push(...tables)
      if (o.toBlindFunctions === undefined) throw new ReachedLockRights()
      return tables.map((t) => ({ ...t, lockable: true }))
    }
    if (sql.includes("current_setting('search_path') AS path"))
      return [{ path: "public" }]
    if (sql.includes("AS signature") && sql.includes("pg_proc")) {
      platformFunctions.push(params[2] as string[])
      throw new ReachedBlindFunctions()
    }
    return []
  }
  const tx: ApplyTransaction = {
    query: async <R extends Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[]
    ) => answer(sql, params) as R[],
    extract: () => Promise.reject(new Error("no extract expected")),
  }
  const reader: ApplyDatabase = {
    transaction: (_db, _end, fn) => fn(tx),
    statement: () => Promise.reject(new Error("no statement expected")),
  }
  return { reader, lockTables, platformFunctions }
}

type Named = { schema: string; name: string }

const ENGINE = { name: "fake", version: "1" }

/** Двигун, чия бажана тінь дає план з `actions`; інших викликів не чекає. */
function fakeEngine(
  actions: EngineAction[],
  live: CatalogModel = EMPTY_CATALOG
): SchemaEngine {
  const extracted = {
    model: live,
    catalog: {} as EngineCatalog,
    diagnostics: [],
    unpopulated: [],
  }
  const engine: Partial<SchemaEngine> = {
    identity: ENGINE,
    extract: () => Promise.resolve(extracted),
    plan: () => ({ actions, empty: false, preamble: [], diagnostics: [] }),
    withTargetClone: async (_o, _target, _scope, fn) => ({
      status: "loaded",
      value: await fn({ url: "postgres://clone" }),
      diagnostics: [],
    }),
    withDesiredShadow: async (_o, _sql, _scope, fn) => ({
      status: "loaded",
      value: await fn(
        { url: "postgres://shadow" },
        { actions, empty: false, preamble: [], diagnostics: [] }
      ),
      diagnostics: [],
    }),
  }
  return new Proxy(engine as SchemaEngine, {
    get: (target, name) => {
      if (name in target) return target[name as keyof SchemaEngine]
      throw new Error(`no engine call expected: ${String(name)}`)
    },
  })
}

/** Домен політик (чи інший) на профілі `provider`. */
function onProvider(provider: DatabaseProvider, domain: Domain = policyDomain) {
  return (...layers: Parameters<Domain>): Map<string, string> => {
    const files = domain(...layers)
    const project = JSON.parse(files.get("project.meta.json")!) as {
      database: { provider: string }
    }
    project.database.provider = provider
    files.set("project.meta.json", JSON.stringify(project))
    return files
  }
}

/** Дія двигуна, що знімає перший платформний тригер таблиці ідентичності. */
function dropIdentityTrigger(provider: DatabaseProvider): EngineAction {
  const { schema, name: table } = PROVIDER_IDENTITY_SOURCES[provider].table
  const name = IDENTITY_TRIGGERS[0]!
  return {
    sql: `DROP TRIGGER ${quoteIdent(name)} ON ${quoteIdent(schema)}.${quoteIdent(table)}`,
    verb: "drop",
    produces: [],
    consumes: [],
    destroys: [`trigger:${schema}.${table}.${name}`],
    produced: [],
    destroyed: [{ kind: "trigger", schema, table, name }],
    consumed: [],
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: [{ schema, name: table }],
    lockClass: "accessExclusive",
    dataLoss: false,
    rewriteRisk: false,
  }
}

/**
 * Дія двигуна, що вмикає вимкнений живий перший платформний тригер таблиці
 * `on`: зміна на місці (`enabled: alter` pg-delta), суб'єкт — перший вжитий.
 */
function enableTrigger(on: { schema: string; name: string }): EngineAction {
  const name = IDENTITY_TRIGGERS[0]!
  return {
    sql: `ALTER TABLE ${quoteIdent(on.schema)}.${quoteIdent(on.name)} ENABLE TRIGGER ${quoteIdent(name)}`,
    verb: "alter",
    produces: [],
    consumes: [`trigger:${on.schema}.${on.name}.${name}`],
    destroys: [],
    produced: [],
    destroyed: [],
    consumed: [{ kind: "trigger", schema: on.schema, table: on.name, name }],
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: [{ schema: on.schema, name: on.name }],
    lockClass: "shareRowExclusive",
    dataLoss: false,
    rewriteRisk: false,
  }
}

/** Дія двигуна, що створює таблицю `name` у `public`. */
function createTable(name: string): EngineAction {
  return {
    sql: `CREATE TABLE public.${name} (id uuid)`,
    verb: "create",
    produces: [`table:public.${name}`],
    consumes: [],
    destroys: [],
    produced: [{ kind: "table", schema: "public", name }],
    destroyed: [],
    consumed: [],
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: [],
    lockClass: "none",
    dataLoss: false,
    rewriteRisk: false,
  }
}
