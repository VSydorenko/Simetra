import { describe, expect, it } from "vitest"
import { completeFiles } from "simetra/compiler"
import {
  EVERYONE_ID,
  GLOBAL_ASSIGNMENTS_FILE,
  GLOBAL_ROLES_FILE,
  GLOBAL_GRANT_FILE,
  GRANT_FILE,
  GRANTS_SOURCE_ID,
  ORGANIZATION_FILE,
  ORG_ADMIN_ID,
  ORG_ASSIGNMENTS_FILE,
  ORG_KIND_ID,
  ORG_MEMBER_ROLE_ID,
  ORG_ROLES_FILE,
  ORG_SCOPE_KIND,
  PROJECT_FILE,
  PROJECT_ID,
  PROJECT_LEAD_ID,
  ROLE_FILE,
  SET_FILE,
  SUPPORT_ID,
  TASK_EDITORS_ID,
  TASK_READERS_ID,
  adoptedSourcesDomain,
  catalog,
  compileRights,
  globalGrantTable,
  deny,
  grant,
  grantTable,
  grantsSource,
  objects,
  refAttribute,
  rightsFiles,
  rightsSet,
  role,
  tenantSelfService,
  without,
  withRoles,
} from "./fixtures/rights"
import { uuid } from "./helpers"

const ref = (kind: string, name: string) => ({ kind, name })

const files = withRoles

const SQUAD_FILE = "catalogs/Squad/Squad.meta.json"

/**
 * Джерела призначень контейнерного (`grants`, над `RoleGrant`) і глобального
 * рівня (над окремою `GlobalGrant`: таблиця під двома джерелами вимагала б
 * несумісних умов `where`, `docs/architecture/rights.md`
 * «Джерела членства й призначень»). Глобальне джерело покриває всі глобальні
 * ролі, тож глобальних довідників прав немає; рівень `org` змішаний — його
 * довідники лишаються.
 */
function withSources(overrides: Record<string, Record<string, unknown>> = {}) {
  return files(without(GLOBAL_ROLES_FILE, GLOBAL_ASSIGNMENTS_FILE), {
    [PROJECT_FILE]: {
      assignmentSources: [
        grantsSource(),
        grantsSource({
          id: uuid(6122),
          name: "globalGrants",
          assignedOn: "global",
          table: { kind: "CustomTable", name: "GlobalGrant" },
          columns: { member: "memberId", role: "roleKey" },
        }),
      ],
    },
    [GRANT_FILE]: grantTable(),
    [GLOBAL_GRANT_FILE]: globalGrantTable(),
    ...overrides,
  })
}

async function errors(input: ReturnType<typeof files>) {
  const result = await compileRights(input)
  return result.diagnostics
    .filter((d) => d.severity === "error")
    .map(({ code, file, pointer, params }) => ({ code, file, pointer, params }))
}

describe("roles and rights sets", () => {
  it("compiles roles into role contracts", async () => {
    const result = await compileRights(
      withSources({
        [ROLE_FILE("OrgMember")]: { rootCreator: true },
        [ROLE_FILE("Support")]: {
          order: 2,
          assignable: false,
          maxHolders: 3,
          sourceKeys: [{ source: "globalGrants", key: "support" }],
        },
        [ROLE_FILE("ProjectLead")]: {
          sourceKeys: [{ source: "grants", key: "lead" }],
        },
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    // Межа відповідальності за запис у джерело
    // (`docs/architecture/rights-administration.md`
    // «Прийняті джерела: що запобіжник не бачить»): попередження на кожне.
    expect(
      result.diagnostics.map(({ code, pointer }) => [code, pointer])
    ).toEqual([
      ["rights.adopted-source-writes", "/assignmentSources/0"],
      ["rights.adopted-source-writes", "/assignmentSources/1"],
      // Творець без `fullAccess` і без адміністрування прав рівня не дасть
      // нікому ролі в новому тенанті.
      ["rights.root-creator-no-admin", "/rootCreator"],
    ])
    const roles = result.model!.contracts.roles
    expect(roles.find((r) => r.name === "OrgAdmin")).toEqual({
      roleId: ORG_ADMIN_ID,
      name: "OrgAdmin",
      assignedOn: { level: "scope", scopeKindId: ORG_KIND_ID },
      fullAccess: true,
      assignable: true,
      rootCreator: false,
      sourceKeys: [],
      sets: [],
    })
    // Замикання: `OrgMember` включає `TaskEditors`, а той — `TaskReaders`.
    expect(
      roles.map((r) => [r.roleId, r.assignedOn, r.sets, r.rootCreator])
    ).toEqual([
      [ORG_ADMIN_ID, { level: "scope", scopeKindId: ORG_KIND_ID }, [], false],
      [
        ORG_MEMBER_ROLE_ID,
        { level: "scope", scopeKindId: ORG_KIND_ID },
        [TASK_EDITORS_ID, TASK_READERS_ID],
        true,
      ],
      [
        PROJECT_LEAD_ID,
        { level: "container", containerId: PROJECT_ID },
        [],
        false,
      ],
      [SUPPORT_ID, { level: "global" }, [], false],
      [EVERYONE_ID, { level: "everyUser" }, [], false],
    ])
    expect(roles.find((r) => r.name === "Support")).toMatchObject({
      order: 2,
      assignable: false,
      maxHolders: 3,
      sourceKeys: [{ sourceId: uuid(6122), key: "support" }],
    })
    expect(roles.find((r) => r.name === "ProjectLead")?.sourceKeys).toEqual([
      { sourceId: GRANTS_SOURCE_ID, key: "lead" },
    ])
    // Посилання ролей і наборів — в індексі: перейменування й видалення цілі
    // бачать їх так само, як посилання реквізитів.
    expect(
      result
        .model!.references.filter(
          (r) => r.role.startsWith("role.") || r.role === "rights.include"
        )
        .map((r) => [r.from.file, r.from.pointer, r.role, r.to.id])
    ).toEqual(
      expect.arrayContaining([
        [
          ROLE_FILE("OrgMember"),
          "/include/0",
          "rights.include",
          TASK_EDITORS_ID,
        ],
        [
          SET_FILE("TaskEditors"),
          "/include/0",
          "rights.include",
          TASK_READERS_ID,
        ],
        [
          ROLE_FILE("OrgAdmin"),
          "/assignedOn/scopeKind",
          "role.scopeKind",
          ORG_KIND_ID,
        ],
        [
          ROLE_FILE("ProjectLead"),
          "/assignedOn/container",
          "role.container",
          PROJECT_ID,
        ],
        [
          ROLE_FILE("ProjectLead"),
          "/sourceKeys/0/source",
          "role.sourceKey",
          GRANTS_SOURCE_ID,
        ],
      ])
    )
  })

  const team = {
    scopeKinds: [
      {
        id: ORG_KIND_ID,
        name: "org",
        physicalName: "org_id",
        root: { object: ref("Catalog", "Organization") },
        setFunction: "membership",
      },
      {
        id: uuid(6140),
        name: "team",
        physicalName: "team_id",
        root: {
          external: { schema: "better_auth", table: "user", column: "id" },
        },
        setFunction: { schema: "public", name: "team_ids" },
      },
    ],
  }

  // Вид `team` без членства: довідників прав його рівня теж немає, тож роль
  // рівня `team` отримує й `rights.system-catalog-missing`
  // (`docs/architecture/rights-administration.md` «Системні об'єкти прав»).
  const teamCatalogsMissing = (file: string) =>
    (["rightsRoles", "roleAssignments"] as const).map((missing) => ({
      code: "rights.system-catalog-missing",
      file,
      pointer: "/assignedOn",
      params: { level: "team", missing },
    }))

  it.each<{
    case: string
    input: ReturnType<typeof files>
    code: string
    file: string
    pointer: string
    params: Record<string, string>
    /** Діагностики того самого файлу, що стоять перед очікуваною. */
    before?: object[]
  }>([
    {
      case: "includes a role instead of a set",
      input: files({
        [ROLE_FILE("OrgMember")]: { include: [ref("Role", "OrgAdmin")] },
      }),
      code: "rights.include-target",
      file: ROLE_FILE("OrgMember"),
      pointer: "/include/0",
      params: { kind: "Role", name: "OrgAdmin" },
    },
    {
      case: "closes an include cycle",
      input: files({
        [SET_FILE("TaskReaders")]: {
          include: [ref("RightsSet", "TaskEditors")],
        },
      }),
      code: "rights.include-cycle",
      file: SET_FILE("TaskEditors"),
      pointer: "/include/0",
      params: { chain: "TaskEditors → TaskReaders → TaskEditors" },
    },
    {
      case: "includes itself",
      input: files({
        [SET_FILE("TaskReaders")]: {
          include: [ref("RightsSet", "TaskReaders")],
        },
      }),
      code: "rights.include-cycle",
      file: SET_FILE("TaskReaders"),
      pointer: "/include/0",
      params: { chain: "TaskReaders → TaskReaders" },
    },
    {
      case: "assigns on a scope kind without membership",
      input: files({
        [PROJECT_FILE]: team,
        [ROLE_FILE("TeamLead")]: role(uuid(6220), "TeamLead", {
          scopeKind: "team",
        }),
      }),
      code: "rights.scope-without-membership",
      file: ROLE_FILE("TeamLead"),
      pointer: "/assignedOn/scopeKind",
      params: { scopeKind: "team" },
      before: teamCatalogsMissing(ROLE_FILE("TeamLead")),
    },
    {
      // Контейнерне призначення дістається учаснику виду контейнера
      // (`docs/architecture/rights.md` «Рівні призначення»).
      case: "is assigned on a container of a scope kind without membership",
      input: files({
        [PROJECT_FILE]: team,
        [SQUAD_FILE]: catalog(uuid(6141), "Squad", "squad", {
          scope: "team",
          rightsContainer: true,
        }),
        [ROLE_FILE("SquadLead")]: role(uuid(6222), "SquadLead", {
          container: ref("Catalog", "Squad"),
        }),
      }),
      code: "rights.scope-without-membership",
      file: ROLE_FILE("SquadLead"),
      pointer: "/assignedOn/container",
      params: { scopeKind: "team", container: "Squad" },
      before: teamCatalogsMissing(ROLE_FILE("SquadLead")),
    },
    {
      case: "gives full access on a container role",
      input: files({ [ROLE_FILE("ProjectLead")]: { fullAccess: true } }),
      code: "rights.full-access-level",
      file: ROLE_FILE("ProjectLead"),
      pointer: "/fullAccess",
      params: { level: "container" },
    },
    {
      case: "gives full access to every user",
      input: files({ [ROLE_FILE("Everyone")]: { fullAccess: true } }),
      code: "rights.full-access-level",
      file: ROLE_FILE("Everyone"),
      pointer: "/fullAccess",
      params: { level: "everyUser" },
    },
    {
      // Повні права розгортаються після `deny`, тож заборона мовчки не діяла б
      case: "denies a right on a full access role",
      input: files({
        [ROLE_FILE("OrgAdmin")]: {
          grants: [deny(objects(["Document", "Task"]), ["read"])],
        },
      }),
      code: "rights.full-access-deny",
      file: ROLE_FILE("OrgAdmin"),
      pointer: "/grants/0/deny",
      params: { role: "OrgAdmin" },
    },
    {
      case: "makes a global role the root creator",
      input: files({ [ROLE_FILE("Support")]: { rootCreator: true } }),
      code: "rights.root-creator-level",
      file: ROLE_FILE("Support"),
      pointer: "/rootCreator",
      params: { level: "global" },
    },
    {
      case: "declares two root creators of one scope kind",
      input: files({
        [ROLE_FILE("OrgAdmin")]: { rootCreator: true },
        [ROLE_FILE("OrgMember")]: { rootCreator: true },
      }),
      code: "rights.root-creator-duplicate",
      file: ROLE_FILE("OrgMember"),
      pointer: "/rootCreator",
      params: { scopeKind: "org", firstFile: ROLE_FILE("OrgAdmin") },
    },
    {
      case: "keys a role to a source of another level",
      input: withSources({
        [ROLE_FILE("OrgAdmin")]: {
          sourceKeys: [{ source: "grants", key: "admin" }],
        },
      }),
      code: "rights.source-key-level",
      file: ROLE_FILE("OrgAdmin"),
      pointer: "/sourceKeys/0/source",
      params: { source: "grants" },
    },
    {
      case: "keys every user to a source",
      input: withSources({
        [ROLE_FILE("Everyone")]: {
          sourceKeys: [{ source: "globalGrants", key: "everyone" }],
        },
      }),
      code: "rights.source-key-level",
      file: ROLE_FILE("Everyone"),
      pointer: "/sourceKeys/0/source",
      params: { source: "globalGrants" },
    },
    {
      case: "repeats a key of one source in two roles",
      input: withSources({
        [ROLE_FILE("ProjectGuest")]: role(
          uuid(6221),
          "ProjectGuest",
          { container: ref("Catalog", "Project") },
          { sourceKeys: [{ source: "grants", key: "lead" }] }
        ),
        [ROLE_FILE("ProjectLead")]: {
          sourceKeys: [{ source: "grants", key: "lead" }],
        },
      }),
      code: "rights.source-key-duplicate",
      file: ROLE_FILE("ProjectLead"),
      pointer: "/sourceKeys/0/key",
      params: {
        source: "grants",
        key: "lead",
        firstFile: ROLE_FILE("ProjectGuest"),
      },
    },
    {
      case: "keys a role to an unknown source",
      input: withSources({
        [ROLE_FILE("Support")]: {
          sourceKeys: [{ source: "nowhere", key: "support" }],
        },
      }),
      code: "rights.source-unknown",
      file: ROLE_FILE("Support"),
      pointer: "/sourceKeys/0/source",
      params: { source: "nowhere" },
    },
    {
      case: "assigns on an unknown scope kind",
      input: files({
        [ROLE_FILE("TeamLead")]: role(uuid(6220), "TeamLead", {
          scopeKind: "team",
        }),
      }),
      code: "rights.scope-kind-unknown",
      file: ROLE_FILE("TeamLead"),
      pointer: "/assignedOn/scopeKind",
      params: { scopeKind: "team" },
    },
    {
      case: "assigns on an object that is not a container",
      input: files({
        [ROLE_FILE("ProjectLead")]: {
          assignedOn: { container: ref("Catalog", "Region") },
        },
      }),
      code: "rights.container-target",
      file: ROLE_FILE("ProjectLead"),
      pointer: "/assignedOn/container",
      params: { role: "ProjectLead", name: "Region" },
    },
  ])("rejects a role that $case", async (row) => {
    const { case: label, input, before = [], ...expected } = row
    expect(await errors(input), label).toEqual([...before, expected])
  })

  it("closes a diamond of includes once", async () => {
    // Ромб: роль включає B і C, обидва — D; D у замиканні один раз.
    const result = await compileRights(
      files({
        [ROLE_FILE("OrgMember")]: {
          include: [ref("RightsSet", "SetB"), ref("RightsSet", "SetC")],
        },
        [SET_FILE("SetB")]: rightsSet(uuid(6203), "SetB", {
          include: [ref("RightsSet", "TaskReaders")],
        }),
        [SET_FILE("SetC")]: rightsSet(uuid(6204), "SetC", {
          include: [ref("RightsSet", "TaskReaders")],
        }),
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(
      result.model!.contracts.roles.find((r) => r.name === "OrgMember")?.sets
    ).toEqual([TASK_READERS_ID, uuid(6203), uuid(6204)])
  })

  it("needs no physical name and gets an id from fix", async () => {
    const declared = rightsFiles({
      // Рівень «кожного користувача» призначень не має, тож проєкт без
      // системних довідників прав компілюється (`docs/architecture/rights.md`
      // «Рівні призначення»).
      [ROLE_FILE("Support")]: {
        kind: "Role",
        name: "Support",
        assignedOn: "everyUser",
      },
      [SET_FILE("TaskReaders")]: { kind: "RightsSet", name: "TaskReaders" },
    })
    let next = 7300
    const completed = completeFiles(declared, {
      schemaPath: (_, schema) => schema,
      newId: () => uuid(++next),
    })
    for (const path of [ROLE_FILE("Support"), SET_FILE("TaskReaders")]) {
      const written = JSON.parse(completed.files.get(path)!) as Record<
        string,
        unknown
      >
      expect(written.id, path).toMatch(/^[0-9a-f-]{36}$/)
      expect(written, path).not.toHaveProperty("physicalName")
    }
    expect(await errors(completed.files)).toEqual([])
  })
})

describe("root creator rules", () => {
  const ORGANIZATION = objects(["Catalog", "Organization"])
  const owner = ROLE_FILE("TenantOwner")
  const rootCreator = (
    code: string,
    file: string,
    params: Record<string, string> = { scopeKind: "org" }
  ) => ({ code, file, pointer: "/rootCreator", params })
  const assignmentNote = (
    id: number,
    name: string,
    rest: Record<string, unknown>
  ) => ({
    id: uuid(id),
    name,
    physicalName: name,
    type: "String",
    length: 50,
    ...rest,
  })
  const author = (file: string) => ({
    code: "rights.root-create-author",
    file,
    pointer: "/grants/0/grant/extent",
    params: { object: "Organization" },
  })
  // Правила творця кореня (`docs/architecture/rights.md` «Рівні призначення»,
  // `docs/architecture/rights-administration.md` «Модель виду: творець чи
  // оператор»); інші діагностики тих самих проєктів — не предмет цих кейсів.
  async function rootRules(input: Map<string, string>) {
    const result = await compileRights(input)
    return result.diagnostics
      .filter((d) => d.code.startsWith("rights.root-"))
      .map(({ code, file, pointer, params }) => ({
        code,
        file,
        pointer,
        params,
      }))
      .sort((a, b) => a.code.localeCompare(b.code))
  }

  it.each([
    {
      case: "a self-service tenant model",
      input: withRoles(tenantSelfService()),
      expected: [],
    },
    {
      // Функція гранту вставляє рядок довідника членства — прийнятої таблиці
      // вона не пише; дослівна функція множини теж іде разом з нею.
      case: "a kind with an adopted membership source only",
      input: adoptedSourcesDomain({
        [ROLE_FILE("OrgAdmin")]: { rootCreator: true },
      }),
      expected: [
        rootCreator("rights.root-creator-membership", ROLE_FILE("OrgAdmin")),
        rootCreator("rights.root-creator-set-function", ROLE_FILE("OrgAdmin")),
      ],
    },
    {
      case: "a kind with a verbatim set function",
      input: withRoles(tenantSelfService(), {
        [PROJECT_FILE]: {
          scopeKinds: [
            {
              ...ORG_SCOPE_KIND,
              setFunction: { schema: "public", name: "org_ids" },
            },
          ],
        },
      }),
      expected: [rootCreator("rights.root-creator-set-function", owner)],
    },
    {
      case: "a kind whose assignments come from an adopted source",
      input: withRoles(
        tenantSelfService(),
        // Роль контейнера `Project` лежить на рівні зберігання `org`, а
        // `TenantAdmin` адресує довідник призначень, тож обидві — геть.
        without(
          ORG_ROLES_FILE,
          ORG_ASSIGNMENTS_FILE,
          ROLE_FILE("ProjectLead"),
          ROLE_FILE("TenantAdmin")
        ),
        {
          [PROJECT_FILE]: {
            assignmentSources: [
              grantsSource({
                id: uuid(6122),
                name: "orgGrants",
                assignedOn: { scopeKind: "org" },
                columns: { member: "memberId", role: "roleKey", scope: null },
              }),
            ],
          },
          [GRANT_FILE]: grantTable(),
        }
      ),
      expected: [rootCreator("rights.root-creator-assignments", owner)],
    },
    {
      // Функція гранту вставляє призначення творця лише з ключем, скоупом,
      // суб'єктом і архетипом; реквізит зі значенням за замовчуванням — проходить.
      case: "a required assignment attribute without a default",
      input: withRoles(tenantSelfService(), {
        [ORG_ASSIGNMENTS_FILE]: {
          attributes: [
            assignmentNote(7541, "note", { required: true }),
            assignmentNote(7542, "source", {
              required: true,
              defaultValue: "creator",
            }),
            assignmentNote(7543, "comment", {}),
          ],
        },
      }),
      expected: [
        rootCreator("rights.root-creator-assignment-required", owner, {
          scopeKind: "org",
          catalog: "OrgRoleAssignments",
          attribute: "note",
        }),
      ],
    },
    {
      case: "root create on own without an author",
      input: withRoles(tenantSelfService(), {
        [ORGANIZATION_FILE]: { trackAuthor: false },
      }),
      expected: [author(ROLE_FILE("TenantFounder"))],
    },
    {
      case: "root create on own with an owner other than createdBy",
      input: withRoles(tenantSelfService(), {
        [ORGANIZATION_FILE]: {
          ownership: ["owner"],
          attributes: [
            refAttribute(8241, "owner", "owner_id", ref("Catalog", "Users")),
          ],
        },
      }),
      expected: [author(ROLE_FILE("TenantFounder"))],
    },
    {
      case: "root create on own in a global role without an author",
      input: withRoles({
        [ROLE_FILE("Support")]: {
          grants: [grant(ORGANIZATION, ["create"], "own")],
        },
      }),
      expected: [author(ROLE_FILE("Support"))],
    },
    {
      case: "a root creator without full access and rights administration",
      input: withRoles(tenantSelfService({ fullAccess: false }), {
        [owner]: {
          grants: [
            grant(ORGANIZATION, ["read", "update"], "any"),
            grant(
              objects(["Catalog", "OrgMember"]),
              ["read", "create", "update"],
              "any"
            ),
          ],
        },
      }),
      expected: [
        rootCreator("rights.root-creator-no-admin", owner, {
          role: "TenantOwner",
          scopeKind: "org",
        }),
      ],
    },
    {
      case: "a root creator administering rights without full access",
      input: withRoles(tenantSelfService({ fullAccess: false })),
      expected: [],
    },
  ])("reports $case", async ({ input, expected }) => {
    expect(await rootRules(input)).toEqual(expected)
  })
})
