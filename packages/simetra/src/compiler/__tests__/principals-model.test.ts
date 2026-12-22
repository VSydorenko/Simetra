import { beforeAll, describe, expect, it } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  rightsDomainRows,
  type CompileResult,
  type CompiledModel,
} from "simetra/compiler"
import { runtimeCatalogSchema, type RuntimeCatalog } from "simetra/model"
import {
  ADOPTED_LEAD_KEY,
  ADOPTED_SUPPORT_KEY,
  GLOBAL_ASSIGNMENTS_FILE,
  GLOBAL_GRANT_FILE,
  GLOBAL_ROLES_FILE,
  GRANT_FILE,
  INVITATIONS,
  ORG_ADMIN_ID,
  ORG_ASSIGNMENTS_ID,
  ORG_MEMBER_ROLE_ID,
  ORG_KIND_ID,
  PROJECT_FILE,
  ROLE_FILE,
  SUPPORT_ID,
  USERS_FILE,
  compileRights,
  globalGrantTable,
  globalGrantsSource,
  grant,
  grantAll,
  grantTable,
  grantsSource,
  objects,
  role,
  secondScopeKind,
  singleTenantRights,
  without,
  withRoles,
  type Layer,
} from "./fixtures/rights"
import { metaFiles, uuid } from "./helpers"
import { expandedProjection } from "../rights/functions"

// Провізія службових користувачів у T1 (спека М9 §5.2): помилки налаштування
// `principals`, платформна дія `provisionPrincipal` і операція каталогу
// рантайму — рівно на довідниках членства видів, придатних для запрошень, і на
// «Користувачах» за глобального рівня призначень; без `principals` — ніде.

const PROVISION = "provisionPrincipal"
const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }

/** Проєкт фікстури прав на профілі `postgres` з `principals` чи без нього. */
const project = (withPrincipals: boolean): Layer => ({
  [PROJECT_FILE]: {
    database: { provider: "postgres" },
    ...(withPrincipals ? { principals: PRINCIPALS } : {}),
  },
})
const ON = project(true)
const OFF = project(false)

/** Шар поверх `ON`: поля проєкту зливаються поверхнево, тож `ON` — повністю. */
const onProject = (fields: Record<string, unknown>): Layer => ({
  [PROJECT_FILE]: { ...ON[PROJECT_FILE], ...fields },
})

// Без глобального рівня призначень: глобальних системних довідників немає, а
// єдина глобальна роль `Support` прибрана разом із ними.
const NO_GLOBAL_LEVEL: Layer = without(
  GLOBAL_ROLES_FILE,
  GLOBAL_ASSIGNMENTS_FILE,
  ROLE_FILE("Support")
)

async function compiled(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const provisionHolders = (catalog: RuntimeCatalog) =>
  catalog.objects
    .filter((o) => o.operations?.provisionPrincipal !== undefined)
    .map((o) => o.name)
    .sort()

const errors = (result: CompileResult) =>
  result.diagnostics
    .filter((d) => d.severity === "error")
    .map(({ code, file, pointer, params }) => ({ code, file, pointer, params }))

describe("principals.* compiler errors", () => {
  const users = {
    id: uuid(7003),
    kind: "Catalog",
    name: "Users",
    physicalName: "users",
    kindLabel: "users",
    role: "users",
    scope: "none",
  }
  const bare = (
    provider: string,
    files: Record<string, Record<string, unknown>>
  ) =>
    compile(
      metaFiles({
        [PROJECT_FILE]: {
          name: "PrincipalsApp",
          database: { provider },
          principals: PRINCIPALS,
        },
        ...files,
      })
    )
  const at = (code: string, params?: Record<string, string>) => ({
    code,
    file: PROJECT_FILE,
    pointer: "/principals",
    params,
  })

  it("requires role assignments when the project has Users alone", async () => {
    expect(errors(await bare("postgres", { [USERS_FILE]: users }))).toEqual([
      at("principals.rights-required"),
    ])
  })

  it("requires Users and role assignments in a project without both", async () => {
    expect(errors(await bare("postgres", {}))).toEqual([
      at("principals.rights-required"),
      at("principals.users-required"),
    ])
  })

  // Глобальні системні довідники прав і роль, яка їх потребує.
  const system = (n: number, name: string, role: string, physical: string) => ({
    [`catalogs/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "Catalog",
      name,
      physicalName: physical,
      kindLabel: physical,
      role,
      scope: "none",
    },
  })
  const SYSTEM_CATALOGS = {
    ...system(7010, "GlobalRoles", "rightsRoles", "global_roles"),
    ...system(
      7011,
      "GlobalRoleAssignments",
      "roleAssignments",
      "global_role_assignments"
    ),
  }
  const SUPPORT = {
    [ROLE_FILE("Support")]: {
      id: uuid(7012),
      kind: "Role",
      name: "Support",
      assignedOn: "global",
    },
  }
  const principalCodes = (result: CompileResult) =>
    result.diagnostics
      .filter((d) => d.code.startsWith("principals."))
      .map((d) => d.code)

  // Права без «Користувачів» мають і інші помилки: тест судить лише родину.
  it("requires Users in a project with role assignments", async () => {
    const result = await bare("postgres", { ...SYSTEM_CATALOGS, ...SUPPORT })
    expect(principalCodes(result)).toEqual(["principals.users-required"])
  })

  // Без ролі таблиць прав немає (`rightsAdminTables`): системні довідники
  // самі призначень не дають.
  it("requires a role besides the system catalogs", async () => {
    const result = await bare("postgres", {
      [USERS_FILE]: users,
      ...SYSTEM_CATALOGS,
    })
    expect(principalCodes(result)).toEqual(["principals.rights-required"])
  })

  it("requires the postgres profile", async () => {
    const result = await compileRights(
      withRoles({
        [PROJECT_FILE]: {
          database: { provider: "supabase" },
          principals: PRINCIPALS,
        },
      })
    )
    expect(errors(result)).toEqual([
      at("principals.profile", { provider: "supabase" }),
    ])
  })

  it("is silent on a complete postgres project and without the setting", async () => {
    expect(errors(await compileRights(withRoles(ON)))).toEqual([])
    expect(
      errors(await bare("supabase", {})).filter((d) =>
        d.code.startsWith("principals.")
      )
    ).toHaveLength(3)
    const off = await compileRights(withRoles())
    expect(
      off.diagnostics.filter((d) => d.code.startsWith("principals."))
    ).toEqual([])
  })
})

describe("platform action provisionPrincipal", () => {
  let on: CompiledModel
  let off: CompiledModel

  beforeAll(async () => {
    on = await compiled(ON)
    off = await compiled(OFF)
  })

  // Ім'я `OrgMember` носять і довідник, і роль.
  const contractOf = (model: CompiledModel, name: string) => {
    const id = model.objects.find(
      (o) => o.kind === "Catalog" && o.name === name
    )!.id
    return model.contracts.rights.find((c) => c.objectId === id)!
  }
  const holders = (model: CompiledModel) =>
    model.objects
      .filter((o) =>
        model.actions.some(
          (a) => a.objectId === o.id && a.actions.includes(PROVISION)
        )
      )
      .map((o) => o.name)
      .sort()

  it("updates the user column on the membership catalog, after every other action", () => {
    const actions = contractOf(on, "OrgMember").actions
    expect(actions.map((a) => a.action)).toEqual([
      "read",
      "create",
      "update",
      "markDeletion",
      "delete",
      PROVISION,
    ])
    expect(actions.at(-1)).toMatchObject({
      action: PROVISION,
      effects: { dml: ["update"], header: ["user_id"], tabularSections: false },
      natural: [],
      platform: true,
    })
  })

  it("inserts the key, description and user kind on Users", () => {
    const action = contractOf(on, "Users").actions.find(
      (a) => a.action === PROVISION
    )
    expect(action).toMatchObject({
      effects: {
        dml: ["insert"],
        header: ["id", "description", "user_kind"],
        tabularSections: false,
      },
      natural: [],
      platform: true,
    })
  })

  it("is on exactly the membership catalog and Users, and nowhere without principals", () => {
    expect(holders(on)).toEqual(["OrgMember", "Users"])
    expect(holders(off)).toEqual([])
    expect(
      off.contracts.rights.flatMap((c) => c.actions.map((a) => a.action))
    ).not.toContain(PROVISION)
  })

  it("follows acceptInvitation when the project also declares invitations", async () => {
    const both = await compiled(ON, onProject(INVITATIONS[PROJECT_FILE]!))
    expect(
      contractOf(both, "OrgMember")
        .actions.map((a) => a.action)
        .slice(-2)
    ).toEqual(["acceptInvitation", PROVISION])
  })

  it("gives the scope kind its principals fact, apart from invitations", async () => {
    const memberId = on.objects.find(
      (o) => o.kind === "Catalog" && o.name === "OrgMember"
    )!.id
    expect(on.scopeKinds.find((k) => k.id === ORG_KIND_ID)).toMatchObject({
      principals: { membership: memberId, assignments: ORG_ASSIGNMENTS_ID },
    })
    expect(on.scopeKinds.find((k) => k.id === ORG_KIND_ID)).not.toHaveProperty(
      "invitations"
    )
    expect(off.scopeKinds.find((k) => k.id === ORG_KIND_ID)).not.toHaveProperty(
      "principals"
    )
  })

  it("changes the model hash", () => {
    expect(on.hash).not.toBe(off.hash)
  })

  // Платформну дію грант не називає й розгортання не дає (спека М9 §5.2):
  // ні `grantAll`, ні `fullAccess` рівня скоупу чи глобального, ні домен дельт.
  it("is given by neither grantAll, fullAccess nor the delta domain", async () => {
    const model = await compiled(ON, {
      [ROLE_FILE("OrgMember")]: { grants: [grantAll("any")] },
      [ROLE_FILE("Support")]: { fullAccess: true },
    })
    const member = contractOf(model, "OrgMember")
    const users = contractOf(model, "Users")
    // Оракул живий: дія в контрактах обох об'єктів є.
    expect(member.actions.map((a) => a.action)).toContain(PROVISION)
    expect(users.actions.map((a) => a.action)).toContain(PROVISION)
    const actionsOn = (
      rows: readonly { objectId: string; action: string }[],
      contract: { objectId: string }
    ) =>
      rows
        .filter((row) => row.objectId === contract.objectId)
        .map((row) => row.action)
    const granted = model.contracts.rightsProjection.filter(
      (row) => row.roleId === ORG_MEMBER_ROLE_ID
    )
    // Оракул живий: розгортання дає інші дії довідника членства.
    expect(actionsOn(granted, member)).toContain("update")
    expect(actionsOn(granted, member)).not.toContain(PROVISION)
    const expanded = expandedProjection(model.contracts)
    const full = (roleId: string, contract: { objectId: string }) =>
      actionsOn(
        expanded.filter((row) => row.roleId === roleId),
        contract
      )
    expect(full(ORG_ADMIN_ID, member)).toContain("delete")
    expect(full(ORG_ADMIN_ID, member)).not.toContain(PROVISION)
    expect(full(SUPPORT_ID, users)).toContain("update")
    expect(full(SUPPORT_ID, users)).not.toContain(PROVISION)
    for (const contract of [member, users]) {
      const delta = rightsDomainRows(model.contracts)
        .filter((row) => row.object === contract.kindLabel)
        .map((row) => row.action)
      expect(delta).toContain("update")
      expect(delta).not.toContain(PROVISION)
    }
  })
})

describe("runtime catalog operations.provisionPrincipal", () => {
  it("names the provision kernel of the membership catalog and Users, under its own context", async () => {
    const catalog = buildRuntimeCatalog(await compiled(ON))
    expect(runtimeCatalogSchema.safeParse(catalog).success).toBe(true)
    expect(provisionHolders(catalog)).toEqual(["OrgMember", "Users"])
    const operation = (name: string) =>
      catalog.objects.find((o) => o.name === name)!.operations!
        .provisionPrincipal
    expect(operation("OrgMember")).toEqual({
      function: { schema: "public", name: "org_member_principal_provision" },
      context: PROVISION,
    })
    expect(operation("Users")).toEqual({
      function: { schema: "public", name: "users_principal_provision" },
      context: PROVISION,
    })
  })

  it.each<[string, Layer[], string[]]>([
    ["without principals", [OFF], []],
    [
      "with principals on a kind with an adopted assignment source",
      [
        onProject({ assignmentSources: [grantsSource()] }),
        { [GRANT_FILE]: grantTable() },
      ],
      ["Users"],
    ],
    [
      "with principals but no global assignment level",
      [ON, NO_GLOBAL_LEVEL],
      ["OrgMember"],
    ],
    [
      "with principals and a second scope kind",
      // Поля проєкту зливаються поверхнево: `scopeKinds` шару виду лишаються.
      [secondScopeKind(), ON],
      ["OrgMember", "TeamMember", "Users"],
    ],
  ])("holds exactly the §5.2 set %s", async (_name, layers, expected) => {
    expect(
      provisionHolders(buildRuntimeCatalog(await compiled(...layers)))
    ).toEqual(expected)
  })
})

// Ключі принципала (спека ключів §5.3, «Доступність»): обидві операції — лише
// на «Користувачах» і лише з `principals`, незалежно від рівнів призначень;
// функції проєкту, контекст — сама дія.
describe("runtime catalog principal key operations", () => {
  const keyHolders = (catalog: RuntimeCatalog) =>
    catalog.objects
      .filter(
        (o) =>
          o.operations?.issuePrincipalKey !== undefined ||
          o.operations?.revokePrincipalKey !== undefined
      )
      .map((o) => o.name)
      .sort()

  it("names the key functions on Users under their own context", async () => {
    const catalog = buildRuntimeCatalog(await compiled(ON))
    expect(runtimeCatalogSchema.safeParse(catalog).success).toBe(true)
    const users = catalog.objects.find((o) => o.name === "Users")!.operations!
    expect([users.issuePrincipalKey, users.revokePrincipalKey]).toEqual([
      {
        function: { schema: "simetra", name: "principal_key_put" },
        context: "issuePrincipalKey",
      },
      {
        function: { schema: "simetra", name: "principal_key_revoke" },
        context: "revokePrincipalKey",
      },
    ])
  })

  it.each<[string, Layer[], string[]]>([
    ["with principals", [ON], ["Users"]],
    ["without principals", [OFF], []],
    [
      "with principals but no global assignment level",
      [ON, NO_GLOBAL_LEVEL],
      ["Users"],
    ],
  ])("holds the key operations %s", async (_name, layers, expected) => {
    expect(keyHolders(buildRuntimeCatalog(await compiled(...layers)))).toEqual(
      expected
    )
  })
})

// Однотенантний проєкт: глобальні системні довідники є, бо там лежать
// призначення контейнерної ролі нескоупленого `Project`. Прийняте джерело
// глобального рівня чи контейнерного рівня нескоупленого контейнера (його
// призначення лежать у глобальних довідниках, спека прав §4.6) знімає
// «Користувачів» з множини — те саме правило, що прийняте джерело
// контейнерного рівня для виду скоупу.
describe("provisionPrincipal on Users of a single-tenant project", () => {
  const singleTenant = async (
    sources: unknown[] = [],
    files: Record<string, Record<string, unknown>> = {}
  ) => {
    const result = await compileRights(
      singleTenantRights(
        {
          [PROJECT_FILE]: {
            principals: PRINCIPALS,
            ...(sources.length === 0 ? {} : { assignmentSources: sources }),
          },
          ...files,
        },
        "postgres"
      )
    )
    expect(errors(result)).toEqual([])
    return provisionHolders(buildRuntimeCatalog(result.model!))
  }

  it("is on Users with the global level of system assignments", async () => {
    expect(await singleTenant()).toEqual(["Users"])
  })

  it("is absent when an adopted source covers the global level", async () => {
    expect(
      await singleTenant(
        [
          globalGrantsSource({
            table: { kind: "CustomTable", name: "GlobalGrant" },
          }),
        ],
        {
          [GLOBAL_GRANT_FILE]: globalGrantTable(),
          [ROLE_FILE("Support")]: role(SUPPORT_ID, "Support", "global", {
            sourceKeys: [{ source: "globalGrants", key: ADOPTED_SUPPORT_KEY }],
          }),
        }
      )
    ).toEqual([])
  })

  // Глобальна роль `Support` лишає глобальні системні довідники потрібними.
  it("is absent when an adopted source covers the unscoped container level", async () => {
    expect(
      await singleTenant([grantsSource()], {
        [GRANT_FILE]: grantTable(),
        [ROLE_FILE("ProjectLead")]: {
          sourceKeys: [{ source: "grants", key: ADOPTED_LEAD_KEY }],
        },
        [ROLE_FILE("Support")]: role(SUPPORT_ID, "Support", "global"),
      })
    ).toEqual([])
  })
})

describe("rights.platform-action for provisionPrincipal", () => {
  it.each([
    ["the membership catalog", ["Catalog", "OrgMember"]],
    ["Users", ["Catalog", "Users"]],
  ] as const)("refuses a grant naming it on %s", async (_name, target) => {
    const result = await compileRights(
      withRoles(ON, {
        [ROLE_FILE("OrgMember")]: {
          grants: [grant(objects([...target]), ["read", PROVISION], "any")],
        },
      })
    )
    expect(errors(result)).toEqual([
      {
        code: "rights.platform-action",
        file: ROLE_FILE("OrgMember"),
        pointer: "/grants/0/grant/actions/1",
        params: { action: PROVISION },
      },
    ])
  })
})
