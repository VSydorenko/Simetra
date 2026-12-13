import { describe, expect, it } from "vitest"
import { PLATFORM_ROLES } from "simetra/model"
import {
  buildRuntimeCatalog,
  rightsDomainRows,
  type CompileResult,
  type CompiledModel,
} from "simetra/compiler"
import { expandedProjection } from "../rights/functions"
import {
  DIMENSION_SQL,
  GRANT_FILE,
  INVITATIONS,
  MEMBER_FILE,
  ORG_SCOPE_KIND,
  PROJECT_CATALOG_FILE,
  ORG_ADMIN_ID,
  ORG_MEMBER_ROLE_ID,
  PROJECT_FILE,
  ROLE_FILE,
  SET_FILE,
  compileRights,
  deny,
  dimensionFunction,
  grant,
  grantAll,
  grantTable,
  grantsSource,
  objects,
  policyDomain,
  refAttribute,
  role,
  withRoles,
  type Layer,
} from "./fixtures/rights"
import { acceptDebt, uuid } from "./helpers"

const ACCEPT = "acceptInvitation"

// Прийняте джерело контейнерних призначень виду `org`: призначення виду
// пише застосунок, тож запрошень на ньому немає (спека запрошень §1).
const ADOPTED_ASSIGNMENTS: Layer = {
  [PROJECT_FILE]: {
    invitations: { expiresInHours: 72 },
    assignmentSources: [grantsSource()],
  },
  [GRANT_FILE]: grantTable(),
}

async function compiled(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const runtimeEntry = (model: CompiledModel, name: string) =>
  buildRuntimeCatalog(model).objects.find((o) => o.name === name)!

const orgMember = (model: CompiledModel) =>
  model.contracts.rights.find(
    (c) => c.objectId === model.objects.find((o) => o.name === "OrgMember")!.id
  )!

// Спека запрошень §5, крок 7: платформна дія довідника членства виду з запрошеннями; ефект —
// лише колонка користувача, яку контракт резолвить з `membership.user`.
describe("platform action acceptInvitation", () => {
  // Компіляція з довідником членства не падає: шапку дії резолвить контракт
  // з реквізиту застосунку, а не з реєстру стандартних колонок.
  it("is the last action of a membership catalog, its header the user column", async () => {
    const model = await compiled(INVITATIONS)
    const contract = orgMember(model)
    expect(contract.actions.map((a) => a.action)).toEqual([
      "read",
      "create",
      "update",
      "markDeletion",
      "delete",
      ACCEPT,
    ])
    expect(contract.actions.at(-1)).toEqual({
      action: ACCEPT,
      name: ACCEPT,
      requires: ["read"],
      effects: { dml: ["update"], header: ["user_id"], tabularSections: false },
      natural: [],
      platform: true,
      extents: contract.actions[0]!.extents,
    })
    // Інший довідник платформної дії не має.
    const project = model.contracts.rights.find(
      (c) => c.kindLabel === "project"
    )!
    expect(project.actions.map((a) => a.action)).not.toContain(ACCEPT)
    // Клієнт бачить дію в каталозі рантайму.
    expect(runtimeEntry(model, "OrgMember").rights?.actions).toContainEqual(
      expect.objectContaining({ action: ACCEPT })
    )
  })

  // Рішення одне з ядром видалення (спека запрошень §1): без запрошень на
  // виді дії немає ні в контракті, ні в діях моделі, ні в каталозі рантайму.
  it.each([
    ["without invitations", []],
    ["on a kind with an adopted assignment source", [ADOPTED_ASSIGNMENTS]],
  ])("is absent %s", async (_name, layers) => {
    const model = await compiled(...(layers as Layer[]))
    const memberId = orgMember(model).objectId
    expect(orgMember(model).actions.map((a) => a.action)).toEqual([
      "read",
      "create",
      "update",
      "markDeletion",
      "delete",
    ])
    expect(
      model.actions.find((a) => a.objectId === memberId)!.actions
    ).not.toContain(ACCEPT)
    expect(
      runtimeEntry(model, "OrgMember").rights?.actions.map((a) => a.action)
    ).not.toContain(ACCEPT)
  })

  it("is given by neither grantAll, fullAccess nor the delta domain", async () => {
    const model = await compiled(INVITATIONS, {
      [ROLE_FILE("OrgMember")]: { grants: [grantAll("any")] },
    })
    // Оракул живий: дія в контракті є.
    expect(orgMember(model).actions.map((a) => a.action)).toContain(ACCEPT)
    const memberId = orgMember(model).objectId
    const onMember = (rows: { objectId: string; action: string }[]) =>
      rows.filter((row) => row.objectId === memberId).map((row) => row.action)
    // Оракул живий: розгортання дає інші дії довідника членства.
    expect(
      onMember(
        model.contracts.rightsProjection.filter(
          (row) => row.roleId === ORG_MEMBER_ROLE_ID
        )
      )
    ).toContain("update")
    expect(
      onMember(
        model.contracts.rightsProjection.filter(
          (row) => row.roleId === ORG_MEMBER_ROLE_ID
        )
      )
    ).not.toContain(ACCEPT)
    const full = onMember(
      expandedProjection(model.contracts).filter(
        (row) => row.roleId === ORG_ADMIN_ID
      )
    )
    expect(full).toContain("delete")
    expect(full).not.toContain(ACCEPT)
    const delta = rightsDomainRows(model.contracts).filter(
      (row) => row.object === orgMember(model).kindLabel
    )
    expect(delta.map((row) => row.action)).toContain("update")
    expect(delta.map((row) => row.action)).not.toContain(ACCEPT)
  })
})

describe("rights.platform-action", () => {
  const member = (entry: unknown): Layer => ({
    [ROLE_FILE("OrgMember")]: { grants: [entry] },
  })
  it.each([
    [
      "a grant",
      member(grant(objects(["Catalog", "OrgMember"]), ["read", ACCEPT], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/actions/1",
    ],
    [
      "a deny",
      member(deny(objects(["Catalog", "OrgMember"]), [ACCEPT])),
      ROLE_FILE("OrgMember"),
      "/grants/0/deny/actions/0",
    ],
    [
      "a grant on an object without the action",
      member(grant(objects(["Catalog", "Project"]), [ACCEPT], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/actions/0",
    ],
    [
      "a withAction selector",
      member(grant({ withAction: ACCEPT }, ["read"], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/objects/withAction",
    ],
    [
      "an action under a withAction selector",
      member(grant({ withAction: "update" }, [ACCEPT], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/actions/0",
    ],
    [
      "a set grant",
      {
        [SET_FILE("TaskReaders")]: {
          grants: [grant(objects(["Catalog", "OrgMember"]), [ACCEPT], "any")],
        },
      },
      SET_FILE("TaskReaders"),
      "/grants/0/grant/actions/0",
    ],
  ])("refuses %s naming it", async (_name, layer, file, pointer) => {
    const result = await compileRights(withRoles(layer))
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map(({ code, file, pointer, params }) => ({
          code,
          file,
          pointer,
          params,
        }))
    ).toEqual([
      {
        code: "rights.platform-action",
        file,
        pointer,
        params: { action: ACCEPT },
      },
    ])
  })
})

// Скасування запрошення — видалення рядка учасника, що очікує (спека
// запрошень §4): ядро `delete`, грант `DELETE` ролі команд і операція
// каталогу — лише на довіднику членства виду з запрошеннями.
describe("delete of the membership catalog", () => {
  const deletes = (model: CompiledModel) => {
    const names = new Map(model.objects.map((o) => [o.id, o.name]))
    const kernels = model.catalogCommands
      .filter((c) => c.actions.delete !== undefined)
      .map((c) => `${names.get(c.objectId)}:${c.actions.delete}`)
      .sort()
    const grants = model.sqlUnits
      .filter(
        (u) =>
          u.generator === "access" &&
          u.class === "grant" &&
          u.sql.startsWith("GRANT DELETE ON TABLE ") &&
          u.sql.endsWith(` TO ${PLATFORM_ROLES.command};`) &&
          // Рядки ТЧ видаляє ядро `save` будь-якого довідника.
          model.catalogCommands.some(
            (c) => `${c.table.schema}.${c.table.name}` === u.name
          )
      )
      .map((u) => u.name)
      .sort()
    const functions = model.catalogCommands
      .filter((c) => c.functions.delete !== undefined)
      .map((c) => c.functions.delete!.name)
      .sort()
    // Операція каталогу рантайму — те, що бачить T3 і клієнт.
    const operations = buildRuntimeCatalog(model)
      .objects.filter((o) => o.operations?.delete !== undefined)
      .map((o) => `${o.name}:${o.operations!.delete!.context}`)
      .sort()
    return { kernels, grants, functions, operations }
  }

  it("opens on the membership catalog of a kind with invitations", async () => {
    expect(deletes(await compiled(INVITATIONS))).toEqual({
      kernels: [
        "GlobalRoleAssignments:administerRights",
        "OrgMember:delete",
        "OrgRoleAssignments:administerRights",
      ],
      grants: [
        "public.global_role_assignments",
        "public.org_member",
        "public.org_role_assignments",
      ],
      functions: [
        "global_role_assignments_delete",
        "org_member_delete",
        "org_role_assignments_delete",
      ],
      operations: [
        "GlobalRoleAssignments:administerRights",
        "OrgMember:delete",
        "OrgRoleAssignments:administerRights",
      ],
    })
  })

  it.each([
    ["without invitations", []],
    ["on a kind with an adopted assignment source", [ADOPTED_ASSIGNMENTS]],
  ])("stays closed %s", async (_name, layers) => {
    // «Призначення ролей» видаляються, як і раніше.
    expect(deletes(await compiled(...(layers as Layer[])))).toEqual({
      kernels: [
        "GlobalRoleAssignments:administerRights",
        "OrgRoleAssignments:administerRights",
      ],
      grants: ["public.global_role_assignments", "public.org_role_assignments"],
      functions: [
        "global_role_assignments_delete",
        "org_role_assignments_delete",
      ],
      operations: [
        "GlobalRoleAssignments:administerRights",
        "OrgRoleAssignments:administerRights",
      ],
    })
  })
})

// Дія з'являється на довіднику членства лише з ключем проєкту, тож кастомна
// дія з тим самим словом заборонена на будь-якому об'єкті й без ключа.
it.each([
  ["the membership catalog", MEMBER_FILE, []],
  [
    "the membership catalog of a kind with invitations",
    MEMBER_FILE,
    [INVITATIONS],
  ],
  ["another catalog", PROJECT_CATALOG_FILE, []],
] as const)(
  "reserves the platform word for a custom action of %s",
  async (_name, file, layers) => {
    const result = await compileRights(
      withRoles(...layers, {
        [file]: { customActions: [{ id: uuid(7790), name: ACCEPT }] },
      })
    )
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map(({ code, file, pointer, params }) => ({
          code,
          file,
          pointer,
          params,
        }))
    ).toEqual([
      {
        code: "rights.custom-action-reserved",
        file,
        pointer: "/customActions/0/name",
        params: { action: ACCEPT, kind: "Catalog", reason: "platform" },
      },
    ])
  }
)

describe("rights.invitations-unused", () => {
  const unused = (result: CompileResult) =>
    result.diagnostics
      .filter((d) => d.code === "rights.invitations-unused")
      .map(({ severity, file, pointer }) => ({ severity, file, pointer }))

  it("warns when no scope kind can carry invitations", async () => {
    expect(unused(await compileRights(withRoles(ADOPTED_ASSIGNMENTS)))).toEqual(
      [{ severity: "warning", file: PROJECT_FILE, pointer: "/invitations" }]
    )
  })

  it.each([
    ["without invitations", []],
    ["with a kind that carries them", [INVITATIONS]],
  ])("is silent %s", async (_name, layers) => {
    expect(
      unused(await compileRights(withRoles(...(layers as Layer[]))))
    ).toEqual([])
  })
})

// Прийняття судить видавця (спека запрошень §5), а межу тенанта іншого
// користувача знає лише функція множини членства (спека запрошень §1, §8).
describe("rights.invitation-set-function", () => {
  const VERBATIM: Layer = {
    [PROJECT_FILE]: {
      scopeKinds: [
        {
          ...ORG_SCOPE_KIND,
          setFunction: { schema: "public", name: "org_ids" },
        },
      ],
    },
  }
  const setFunction = (result: CompileResult) =>
    result.diagnostics
      .filter((d) => d.code === "rights.invitation-set-function")
      .map(({ severity, file, pointer, params }) => ({
        severity,
        file,
        pointer,
        params,
      }))

  it("refuses invitations on a kind with a verbatim set function", async () => {
    expect(
      setFunction(await compileRights(withRoles(VERBATIM, INVITATIONS)))
    ).toEqual([
      {
        severity: "error",
        file: PROJECT_FILE,
        pointer: "/scopeKinds/0/setFunction",
        params: { scopeKind: "org" },
      },
    ])
  })

  it.each([
    ["on a membership kind", [INVITATIONS]],
    ["without invitations", [VERBATIM]],
  ])("is silent %s", async (_name, layers) => {
    expect(
      setFunction(await compileRights(withRoles(...(layers as Layer[]))))
    ).toEqual([])
  })
})

// Суд видавця рахує носія виміру для видавця, а дослівну функцію значень
// для іншого користувача не обчислити (спека запрошень §8).
describe("rights.invitation-issuer-dimension", () => {
  const ISSUER = ROLE_FILE("RegionIssuer")
  const MEMBER = objects(["Catalog", "OrgMember"])
  // Учасник з носієм виміру `region`, значення якого дає функція.
  const REGION_MEMBER: Layer = {
    [MEMBER_FILE]: {
      attributes: [
        refAttribute(6005, "user", "user_id", {
          kind: "Catalog",
          name: "Users",
        }),
        refAttribute(6091, "region", "region_id", {
          kind: "Catalog",
          name: "Region",
        }),
      ],
      access: [{ attribute: "region", dimension: "region" }],
    },
  }
  const issuer = (...grants: unknown[]): Layer => ({
    [ISSUER]: role(
      uuid(6092),
      "RegionIssuer",
      { scopeKind: "org" },
      { grants }
    ),
  })
  const warnings = async (...layers: Layer[]) => {
    const files = policyDomain(dimensionFunction(), REGION_MEMBER, ...layers)
    files.set("sql/public/region.sql", DIMENSION_SQL)
    const { diagnostics } = await compileRights(await acceptDebt(files))
    // Тиша попередження доказова лише на моделі без помилок.
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return diagnostics
      .filter((d) => d.code === "rights.invitation-issuer-dimension")
      .map(({ severity, file, params }) => ({ severity, file, params }))
  }
  const BY_REGION = grant(MEMBER, ["read", "update"], { dimension: "region" })

  it("warns on update of the membership catalog only through a function dimension", async () => {
    expect(await warnings(INVITATIONS, issuer(BY_REGION))).toEqual([
      {
        severity: "warning",
        file: ISSUER,
        params: {
          role: "RegionIssuer",
          catalog: "OrgMember",
          dimension: "region",
        },
      },
    ])
  })

  it.each([
    [
      "with update on the any extent too",
      [
        INVITATIONS,
        issuer(BY_REGION, grant(MEMBER, ["read", "update"], "any")),
      ],
    ],
    ["without invitations", [issuer(BY_REGION)]],
  ])("is silent %s", async (_name, layers) => {
    expect(await warnings(...(layers as Layer[]))).toEqual([])
  })
})

// Сам ключ `invitations` нічого не змінює: без нього на довіднику членства
// немає ні дії `acceptInvitation`, ні `delete`, тож ядро те саме, що до
// механізму запрошень (спека запрошень §1). Правило вставки учасника (спека
// запрошень §3) діє на весь проєкт, тож хеш моделі зсунувся раз — разом із
// тригером ефектів. Зміна фікстури прав змінює обидва літерали; тригер
// підсумків і код ключа регістра фікстури (спека «Регістри» §5.1) — лише хеш
// моделі. Нумерація (К1) замінила поля номера й коду налаштуванням
// нумератора: дані об'єктів у знімку змінилися. Далі з шапок зняли
// `number_period` і `UNIQUE` номера (#144). Документ і ключ ТЧ без `DEFAULT`,
// ядро команд документа (К2), відмова `posted` у `mark_deletion` документа (Р-К2-5). Тип колонки номера — останній аргумент тригерів нумерації (К1).
// Колонки `posted_at`, `posted_by_id` документа (К3, Р-К3-14) зсунули хеш моделі; їх немає в ключах `save`.
// Інваріант реєстратора (К3, Р-К3-12): `UNIQUE (id, posted)` шапки, `recorder_posted` і `rec_<мітка>` рухів — теж.
// Незмінність проведеного (К3, Р-К3-5): правило стану й запобіжники `TRUNCATE` — нові згенеровані одиниці.
// Контракт проведення К3 (імена й форма `PostingContract`, задача 2.1) зсунув хеш моделі.
// Ядра `post`, `unpost`, `lock`, `reopen` документа (К3, задача 2.3) — нові згенеровані одиниці.
// Функції рухів `post_movements`, `unpost_movements` документа (К3, задача 2.4) — теж.
// Читач закріплення скоупу (Р-F1-2) — нові одиниці шару платформи, лише хеш моделі.
// Закріплення в живих тілах функцій членства й обгортка дослівного виду (Р-F1-3, Р-F1-4) — теж.
// Закріплення в «моїх скоупах», носіях актора, творці кореня й прийнятті запрошення (Р-F1-4, Р-F1-6) — теж.
// Гейт аналізу без глобального запиту під закріпленням (Р-F1-7) — теж.
// CHECK `user_kind` «Користувачів» зі службовими видами (ПМ1) — лише хеш моделі.
// Правила службових користувачів (ПМ1, задача 3): таблиця факту рівня, правила
// тригера ефектів, фільтри джерел, умова `everyUser`, форма множин скоупів
// знімка прав клієнта — теж лише хеш моделі. Фільтр виду носіїв `fullAccess`
// над кандидатами з архетипом (`holderRows` з політикою `nonService`, Рх20) і межа видимості
// викликача `rights_explain` запитом межі RLS (`scopeSetSelect`) — теж.
// Відмова закріпленому акторові в ядрі створення кореня (Р-F1-6) — теж.
it("a membership project without invitations has no invitation actions in its kernel", async () => {
  const model = await compiled()
  expect(model.hash).toBe(
    "7288c7937cc3ebee587d2dfb8d6b7c3bae631f0098f1ab066587003e1f291bae"
  )
  expect(runtimeEntry(model, "OrgMember").kernelHash).toBe(
    "76318f7d53a0b9c15417e802eb0094b8042f5aeeeaa1d02e008ce3b52e8850b9"
  )
})
