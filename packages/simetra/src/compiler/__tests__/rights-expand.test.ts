import { describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import {
  COMMENT_FILE,
  DENIAL_CASES,
  GRANT_FILE,
  ORGANIZATION_FILE,
  ORG_MEMBER_ROLE_ID,
  PROJECT_FILE,
  ROLE_FILE,
  SET_FILE,
  STATUS_FILE,
  TASK_FILE,
  TASK_READERS_ID,
  USERS_FILE,
  compileRights,
  denialRoles,
  deny,
  grant,
  grantAll,
  grantTable,
  objects,
  policyDomain,
  refAttribute,
  regionDimension,
  rightsSet,
  statusEnumeration,
  tenantSelfService,
  withRoles,
  writableRegister,
} from "./fixtures/rights"
import { uuid } from "./helpers"

type Layer = Record<string, Record<string, unknown>>

const REASSIGN_ID = uuid(6300)
const COMMENT_REASSIGN_ID = uuid(6301)
const SET_A_ID = uuid(6203)
const SET_B_ID = uuid(6204)

const TASK = objects(["Document", "Task"])
const USERS = objects(["Catalog", "Users"])
const REGION = objects(["Catalog", "Region"])
const ref = (kind: string, name: string) => ({ kind, name })

/**
 * Права об'єктів для розгортання: `Task` має власність, вимір `region` і
 * прив'язку до контейнера `Project`, коментар — прив'язку через задачу,
 * «Користувачі» — власність самого рядка. `TaskReaders` дає `read@any` на
 * `Task`, `TaskEditors` — `update@own`.
 */
const BASE: Layer = {
  [PROJECT_FILE]: { accessDimensions: [regionDimension()] },
  [TASK_FILE]: {
    ownership: ["assignee"],
    access: [{ attribute: "region", dimension: "region" }],
    containerBinding: "project",
  },
  [COMMENT_FILE]: { containerBinding: "task" },
  [USERS_FILE]: { ownership: ["ref"] },
  [SET_FILE("TaskReaders")]: { grants: [grant(TASK, ["read"], "any")] },
  [SET_FILE("TaskEditors")]: { grants: [grant(TASK, ["update"], "own")] },
}

/** Кастомна дія `reassign` у задачі й коментаря — з різними UUID. */
const REASSIGN: Layer = {
  [TASK_FILE]: {
    ...BASE[TASK_FILE],
    customActions: [{ id: REASSIGN_ID, name: "reassign" }],
  },
  [COMMENT_FILE]: {
    ...BASE[COMMENT_FILE],
    customActions: [{ id: COMMENT_REASSIGN_ID, name: "reassign" }],
  },
}

/** Роль `OrgMember` лише з власними грантами, без включень. */
const member = (...grants: unknown[]): Layer => ({
  [ROLE_FILE("OrgMember")]: { include: [], grants },
})

const files = (...layers: Layer[]) => withRoles(BASE, ...layers)

async function compiled(input: ReturnType<typeof files>) {
  const result = await compileRights(input)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

async function errors(input: ReturnType<typeof files>) {
  const result = await compileRights(input)
  return result.diagnostics
    .filter((d) => d.severity === "error")
    .map(({ code, file, pointer, params }) => ({ code, file, pointer, params }))
}

/** Рядки проєкції в порядку контракту: `[роль, об'єкт, дія, ключ обсягу]`. */
function rows(model: CompiledModel) {
  const names = new Map(model.objects.map((o) => [o.id, o.name]))
  const dimensions = new Map(
    model.project.accessDimensions.map((d) => [d.id, d.name])
  )
  return model.contracts.rightsProjection.map((row) => [
    names.get(row.roleId),
    names.get(row.objectId),
    row.action,
    typeof row.extent === "string"
      ? row.extent
      : `dim:${dimensions.get(row.extent.dimensionId)}`,
  ])
}

const objectsOf = (model: CompiledModel) => [
  ...new Set(rows(model).map(([, object]) => object)),
]

describe("rights projection", () => {
  it("expands sets transitively and derives own from any", async () => {
    expect(rows(await compiled(files()))).toEqual([
      ["OrgMember", "Task", "read", "any"],
      ["OrgMember", "Task", "read", "own"],
      ["OrgMember", "Task", "read", "dim:region"],
      ["OrgMember", "Task", "update", "own"],
    ])
  })

  it("denies with extent precision", async () => {
    const denied = (...grants: unknown[]) =>
      files({ [ROLE_FILE("OrgMember")]: { grants } })
    expect(rows(await compiled(denied(deny(TASK, ["read"], "any"))))).toEqual([
      ["OrgMember", "Task", "read", "own"],
      ["OrgMember", "Task", "read", "dim:region"],
      ["OrgMember", "Task", "update", "own"],
    ])
    // Без обсягу `deny` знімає всі обсяги дії — і `update@own` лишається без
    // своєї вимоги.
    expect(await errors(denied(deny(TASK, ["read"])))).toEqual([
      {
        code: "rights.requires-missing",
        file: SET_FILE("TaskEditors"),
        pointer: "/grants/0",
        params: {
          object: "Task",
          action: "update",
          requires: "read",
          extent: "own",
          role: "OrgMember",
        },
      },
    ])
    // Без `TaskEditors` вимог немає: `deny read` без обсягу знімає й
    // `read@any`, і породжені з нього `own` та вимір.
    const readOnly = await compiled(
      files({
        [ROLE_FILE("OrgMember")]: {
          include: [ref("RightsSet", "TaskReaders")],
          grants: [deny(TASK, ["read"])],
        },
      })
    )
    expect(
      rows(readOnly).filter(
        ([, object, action]) => object === "Task" && action === "read"
      )
    ).toEqual([])
  })

  it("reports a missing requirement once per mistake and role", async () => {
    // `update@any` породжує `own` і вимір; вимога `read` не виконана на
    // жодному, але хиба одна — на `any`.
    expect(await errors(files(member(grant(TASK, ["update"], "any"))))).toEqual(
      [
        {
          code: "rights.requires-missing",
          file: ROLE_FILE("OrgMember"),
          pointer: "/grants/0",
          params: {
            object: "Task",
            action: "update",
            requires: "read",
            extent: "any",
            role: "OrgMember",
          },
        },
      ]
    )
    // Запис ⊆ читання за обсягом: `read@own` не покриває `create@any`. На
    // цьому тримається повернення рядка командою ядра через `RETURNING`
    // (`docs/architecture/write-core.md` «Зміна шапки») — стан «записав, але не
    // бачу» відсікає компіляція. Замикання не залежить від виду, тож довідник і
    // документ тут рівні.
    expect(
      await errors(
        files(
          member(grant(TASK, ["create"], "any"), grant(TASK, ["read"], "own"))
        )
      )
    ).toEqual([
      {
        code: "rights.requires-missing",
        file: ROLE_FILE("OrgMember"),
        pointer: "/grants/0",
        params: {
          object: "Task",
          action: "create",
          requires: "read",
          extent: "any",
          role: "OrgMember",
        },
      },
    ])
    // Набір під двома ролями: діагностика на місці набору — для кожної ролі.
    const shared = await errors(
      files({
        [SET_FILE("TaskReaders")]: {
          grants: [grant(TASK, ["update"], "any")],
        },
        [ROLE_FILE("OrgAdmin")]: {
          include: [ref("RightsSet", "TaskReaders")],
        },
      })
    )
    expect(
      shared.map(({ code, file, pointer, params }) => [
        code,
        file,
        pointer,
        (params as { role: string }).role,
      ])
    ).toEqual([
      [
        "rights.requires-missing",
        SET_FILE("TaskReaders"),
        "/grants/0",
        "OrgAdmin",
      ],
      [
        "rights.requires-missing",
        SET_FILE("TaskReaders"),
        "/grants/0",
        "OrgMember",
      ],
    ])
  })

  it("rejects grantAll on any only in the own grants of an everyUser role", async () => {
    expect(
      await errors(
        files({ [ROLE_FILE("Everyone")]: { grants: [grantAll("any")] } })
      )
    ).toEqual([
      {
        code: "rights.grant-level",
        file: ROLE_FILE("Everyone"),
        pointer: "/grants/0/grantAll/extent",
        params: { level: "everyUser", extent: "any", role: "Everyone" },
      },
    ])
    // У набору рівня немає: під такою роллю `grantAll any` просто нічого не дає.
    const viaSet = await compiled(
      files({
        [SET_FILE("TaskReaders")]: { grants: [grantAll("any")] },
        [ROLE_FILE("Everyone")]: {
          include: [ref("RightsSet", "TaskReaders")],
        },
      })
    )
    expect(rows(viaSet).filter(([role]) => role === "Everyone")).toEqual([])
  })

  it("merges a diamond of sets", async () => {
    const model = await compiled(
      files({
        [ROLE_FILE("OrgMember")]: {
          include: [ref("RightsSet", "SetA"), ref("RightsSet", "SetB")],
        },
        [SET_FILE("SetA")]: rightsSet(SET_A_ID, "SetA", {
          include: [ref("RightsSet", "TaskReaders")],
        }),
        [SET_FILE("SetB")]: rightsSet(SET_B_ID, "SetB", {
          include: [ref("RightsSet", "TaskReaders")],
        }),
      })
    )
    const anyRead = model.contracts.rightsProjection.filter(
      (row) => row.action === "read" && row.extent === "any"
    )
    expect(anyRead).toHaveLength(1)
    expect(anyRead[0]!.sources).toEqual([
      { kind: "RightsSet", id: TASK_READERS_ID },
      { kind: "RightsSet", id: SET_A_ID },
      { kind: "RightsSet", id: SET_B_ID },
      { kind: "Role", id: ORG_MEMBER_ROLE_ID },
    ])
  })

  it("limits a scope role on unscoped objects to read", async () => {
    const all = rows(await compiled(files(member(grantAll("any")))))
    expect(
      all.filter(
        ([, object]) => object === "Users" || object === "Announcement"
      )
    ).toEqual([
      ["OrgMember", "Users", "read", "any"],
      ["OrgMember", "Users", "read", "own"],
      ["OrgMember", "Announcement", "read", "any"],
    ])
    expect(all).toContainEqual(["OrgMember", "Task", "post", "any"])
    const posting = rows(
      await compiled(
        files(
          member(
            grant(TASK, ["read", "update"], "any"),
            grant({ withAction: "post" }, ["post"], "any")
          )
        )
      )
    )
    // `withAction` бере лише дії, які рівень дозволяє: нескоуплений
    // `Announcement` має `post`, але роль скоупу його там не дає.
    expect(
      new Set(
        posting
          .filter(([, , action]) => action === "post")
          .map(([, object]) => object)
      )
    ).toEqual(new Set(["Task"]))
  })

  it("limits global, container and everyUser roles to their level", async () => {
    const lead = await compiled(
      files({ [ROLE_FILE("ProjectLead")]: { grants: [grantAll("any")] } })
    )
    expect(objectsOf(lead).sort()).toEqual(["Task", "TaskComment"])
    const everyone = await compiled(
      files({
        [ROLE_FILE("Everyone")]: { grants: [grant(USERS, ["read"], "own")] },
      })
    )
    expect(rows(everyone)).toContainEqual(["Everyone", "Users", "read", "own"])
  })

  const ANNOUNCEMENT = objects(["Document", "Announcement"])
  // Явний перелік з дією, рівнем чи обсягом, яких об'єкт не має, — помилка
  // (рядки `rejects a grant`); `grantAll` і селектор за дією таку пару тихо
  // пропускають (`docs/architecture/rights.md` «Набори, ролі, дельта»): вони
  // об'єкта не називали.
  it.each([
    {
      case: "grantAll",
      role: "OrgMember",
      input: files(member(grantAll("own"))),
      present: ["Task"],
      absent: ["Region"],
    },
    {
      case: "an action selector of a document",
      role: "Support",
      input: files({
        [ROLE_FILE("Support")]: {
          grants: [grant({ withAction: "post" }, ["post"], "own")],
        },
      }),
      present: [],
      absent: ["Announcement"],
    },
    {
      case: "an action selector of every object",
      role: "OrgMember",
      input: files(member(grant({ withAction: "read" }, ["read"], "own"))),
      present: ["Task", "Users"],
      absent: ["Region"],
    },
    {
      case: "a deny through an action selector",
      role: "Support",
      input: files({
        [ROLE_FILE("Support")]: {
          grants: [
            grant(ANNOUNCEMENT, ["read"], "any"),
            deny({ withAction: "read" }, ["read"], "own"),
          ],
        },
      }),
      present: ["Announcement"],
      absent: [],
    },
    {
      // Каталог не має `post`: селектор дає йому решту дій запису. `update`
      // у записі — бо `post` його вимагає.
      case: "an action selector with an action some objects lack",
      role: "OrgMember",
      input: files(
        member(
          grant({ withAction: "update" }, ["read", "update", "post"], "any")
        )
      ),
      present: [],
      absent: [],
      actions: {
        Task: ["post", "read", "update"],
        TaskComment: ["read", "update"],
      },
    },
    {
      // Нескоуплений об'єкт роль скоупу лише читає
      // (`docs/architecture/rights.md` «Рівні призначення»): `update` на ньому
      // поза рівнем, і селектор цю пару пропускає.
      case: "an action selector with an action the level denies",
      role: "OrgMember",
      input: files(
        member(grant({ withAction: "read" }, ["read", "update"], "any"))
      ),
      present: [],
      absent: [],
      actions: { Task: ["read", "update"], Announcement: ["read"] },
    },
  ])("skips unsuitable pairs in $case", async (row) => {
    const model = await compiled(row.input)
    const granted = rows(model).filter(([role]) => role === row.role)
    const objectNames = granted.map(([, object]) => object)
    for (const name of row.present) expect(objectNames).toContain(name)
    for (const name of row.absent) expect(objectNames).not.toContain(name)
    for (const [name, actions] of Object.entries(row.actions ?? {})) {
      const held = granted
        .filter(([, object, , extent]) => object === name && extent === "any")
        .map(([, , action]) => action)
      expect(held.sort(), name).toEqual(actions)
    }
  })

  it("grants a custom action by name", async () => {
    const model = await compiled(
      files(REASSIGN, member(grant(TASK, ["reassign"], "any")))
    )
    expect(rows(model)).toContainEqual([
      "OrgMember",
      "Task",
      REASSIGN_ID,
      "any",
    ])
    expect(
      model.references.find(
        (r) =>
          r.role === "grant.customAction" &&
          r.from.file === ROLE_FILE("OrgMember") &&
          r.from.pointer === "/grants/0/grant/actions/0"
      )?.to.id
    ).toBe(REASSIGN_ID)
  })

  it("grants one custom action name on each object separately", async () => {
    // Одне ім'я в різних об'єктах — різні дії, тож і різні рядки.
    const model = await compiled(
      files(
        REASSIGN,
        member(
          grant(TASK, ["reassign"], "any"),
          grant(objects(["Catalog", "TaskComment"]), ["reassign"], "any")
        )
      )
    )
    expect(rows(model).filter(([, , , extent]) => extent === "any")).toEqual([
      ["OrgMember", "Task", REASSIGN_ID, "any"],
      ["OrgMember", "TaskComment", COMMENT_REASSIGN_ID, "any"],
    ])
  })

  const memberFile = ROLE_FILE("OrgMember")
  it.each([
    {
      case: "grants more than read on an unscoped object to a scope role",
      input: files(member(grant(USERS, ["update"], "any"))),
      code: "rights.grant-level",
      file: memberFile,
      pointer: "/grants/0/grant/actions/0",
      params: {
        object: "Users",
        action: "update",
        level: "scope",
        role: "OrgMember",
      },
    },
    {
      case: "grants a scoped object to a global role",
      input: files({
        [ROLE_FILE("Support")]: { grants: [grant(TASK, ["read"], "any")] },
      }),
      code: "rights.grant-level",
      file: ROLE_FILE("Support"),
      pointer: "/grants/0/grant/actions/0",
      params: {
        object: "Task",
        action: "read",
        level: "global",
        role: "Support",
      },
    },
    {
      // Одна помилка на запис, хоч об'єктів і дій у ньому кілька.
      case: "grants the any extent to every user",
      input: files({
        [ROLE_FILE("Everyone")]: {
          grants: [
            grant(
              objects(["Catalog", "Users"], ["Document", "Announcement"]),
              ["read", "update"],
              "any"
            ),
          ],
        },
      }),
      code: "rights.grant-level",
      file: ROLE_FILE("Everyone"),
      pointer: "/grants/0/grant/extent",
      params: { level: "everyUser", extent: "any", role: "Everyone" },
    },
    {
      case: "grants an extent the object lacks",
      input: files(member(grant(REGION, ["read"], "own"))),
      code: "rights.extent-unsupported",
      file: memberFile,
      pointer: "/grants/0/grant/extent",
      params: { object: "Region", extent: "own" },
    },
    {
      case: "grants an unknown dimension",
      input: files(member(grant(TASK, ["read"], { dimension: "nowhere" }))),
      code: "rights.dimension-unknown",
      file: memberFile,
      pointer: "/grants/0/grant/extent/dimension",
      params: { dimension: "nowhere" },
    },
    {
      case: "grants an unknown action",
      input: files(member(grant(TASK, ["approve"], "any"))),
      code: "rights.action-unknown",
      file: memberFile,
      pointer: "/grants/0/grant/actions/0",
      params: { action: "approve", object: "Task" },
    },
    {
      case: "has an unknown action in a set that two roles include",
      input: files({
        [SET_FILE("TaskReaders")]: {
          grants: [grant(TASK, ["approve"], "any")],
        },
        [ROLE_FILE("OrgAdmin")]: {
          include: [ref("RightsSet", "TaskReaders")],
        },
      }),
      code: "rights.action-unknown",
      file: SET_FILE("TaskReaders"),
      pointer: "/grants/0/grant/actions/0",
      params: { action: "approve", object: "Task" },
    },
    {
      case: "grants a custom action on two objects",
      input: files(
        REASSIGN,
        member(
          grant(
            objects(["Document", "Task"], ["Catalog", "TaskComment"]),
            ["reassign"],
            "any"
          )
        )
      ),
      code: "rights.custom-action-multi-object",
      file: memberFile,
      pointer: "/grants/0/grant/actions/0",
      params: { action: "reassign" },
    },
    {
      case: "grants a custom action through an action selector",
      input: files(
        REASSIGN,
        member(grant({ withAction: "update" }, ["reassign"], "any"))
      ),
      code: "rights.custom-action-multi-object",
      file: memberFile,
      pointer: "/grants/0/grant/actions/0",
      params: { action: "reassign" },
    },
    {
      // Слово словника, яке один з об'єктів переліку тримає кастомною дією:
      // для нього це не стандартна дія, а UUID лише його.
      case: "grants a standard word that one object holds as a custom action",
      input: files(
        {
          [COMMENT_FILE]: {
            ...BASE[COMMENT_FILE],
            customActions: [{ id: COMMENT_REASSIGN_ID, name: "post" }],
          },
        },
        member(
          grant(
            objects(["Document", "Task"], ["Catalog", "TaskComment"]),
            ["post"],
            "any"
          )
        )
      ),
      code: "rights.custom-action-multi-object",
      file: memberFile,
      pointer: "/grants/0/grant/actions/0",
      params: { action: "post" },
    },
    {
      case: "denies a scoped object in a global role",
      input: files({
        [ROLE_FILE("Support")]: { grants: [deny(TASK, ["read"])] },
      }),
      code: "rights.grant-level",
      file: ROLE_FILE("Support"),
      pointer: "/grants/0/deny/actions/0",
      params: {
        object: "Task",
        action: "read",
        level: "global",
        role: "Support",
      },
    },
    {
      case: "denies an unknown action",
      input: files(member(deny(TASK, ["approve"]))),
      code: "rights.action-unknown",
      file: memberFile,
      pointer: "/grants/0/deny/actions/0",
      params: { action: "approve", object: "Task" },
    },
    {
      case: "denies an extent the object lacks",
      input: files(member(deny(REGION, ["read"], "own"))),
      code: "rights.extent-unsupported",
      file: memberFile,
      pointer: "/grants/0/deny/extent",
      params: { object: "Region", extent: "own" },
    },
    {
      case: "grants an adopted table",
      input: files(
        { [GRANT_FILE]: grantTable() },
        member(grant(objects(["CustomTable", "RoleGrant"]), ["read"], "any"))
      ),
      code: "rights.custom-table-no-contract",
      file: memberFile,
      pointer: "/grants/0/grant/objects/0",
      params: { object: "RoleGrant" },
    },
    {
      case: "grants an enumeration",
      input: files(
        { [STATUS_FILE]: statusEnumeration() },
        member(grant(objects(["Enumeration", "Status"]), ["read"], "any"))
      ),
      code: "rights.object-without-rights",
      file: memberFile,
      pointer: "/grants/0/grant/objects/0",
      params: { object: "Status", kind: "Enumeration" },
    },
  ])("rejects a grant that $case", async (row) => {
    const { case: label, input, ...expected } = row
    expect(await errors(input), label).toEqual([expected])
  })
})

const ORGANIZATION = objects(["Catalog", "Organization"])

/**
 * Корінь `Organization` з авторством, власністю `createdBy` (`tenantSelfService`)
 * і мапінгом на вимір `region`: так кожен обсяг кореня підтримано, і відмова
 * — від правила рівня, а не від `rights.extent-unsupported`.
 */
const rootFiles = (...layers: Layer[]) =>
  withRoles(tenantSelfService(), ...layers, {
    [PROJECT_FILE]: { accessDimensions: [regionDimension()] },
    [ORGANIZATION_FILE]: {
      attributes: [
        refAttribute(8240, "region", "region_id", ref("Catalog", "Region")),
      ],
      access: [{ attribute: "region", dimension: "region" }],
    },
  })

describe("root create by level", () => {
  const rootLevel = (
    file: string,
    pointer: string,
    params: Record<string, string>
  ) => [{ code: "rights.grant-level", file, pointer, params }]
  const onRoot = (role: string, level: string, action = "create") =>
    rootLevel(ROLE_FILE(role), "/grants/0/grant/actions/0", {
      object: "Organization",
      action,
      level,
      role,
      root: "true",
    })
  // Право `create` кореня — лише явний грант ролі `global` чи `everyUser`
  // (`docs/architecture/rights.md` «Рівні призначення»): `has_right` рахує всі
  // рівні, крім контейнера, тож грант рівня скоупу відкрив би створення
  // тенантів.
  it.each([
    {
      case: "a global role on any",
      layer: {
        [ROLE_FILE("Support")]: {
          grants: [grant(ORGANIZATION, ["create"], "any")],
        },
      },
      expected: [],
    },
    {
      case: "a global role on own",
      layer: {
        [ROLE_FILE("Support")]: {
          grants: [grant(ORGANIZATION, ["create"], "own")],
        },
      },
      expected: [],
    },
    {
      case: "an everyUser role on own",
      layer: {
        [ROLE_FILE("Everyone")]: {
          grants: [grant(ORGANIZATION, ["create"], "own")],
        },
      },
      expected: [],
    },
    {
      case: "a scope role",
      layer: member(grant(ORGANIZATION, ["read", "create"], "any")),
      expected: rootLevel(ROLE_FILE("OrgMember"), "/grants/0/grant/actions/1", {
        object: "Organization",
        action: "create",
        level: "scope",
        role: "OrgMember",
        root: "true",
      }),
    },
    {
      case: "a container role",
      layer: {
        [ROLE_FILE("ProjectLead")]: {
          grants: [grant(ORGANIZATION, ["create"], "any")],
        },
      },
      expected: onRoot("ProjectLead", "container"),
    },
    {
      case: "an everyUser role on any",
      layer: {
        [ROLE_FILE("Everyone")]: {
          grants: [grant(ORGANIZATION, ["create"], "any")],
        },
      },
      expected: rootLevel(ROLE_FILE("Everyone"), "/grants/0/grant/extent", {
        level: "everyUser",
        extent: "any",
        role: "Everyone",
      }),
    },
    {
      // Носія виміру нового кореня обирав би сам творець.
      case: "a global role on a dimension",
      layer: {
        [ROLE_FILE("Support")]: {
          grants: [grant(ORGANIZATION, ["create"], { dimension: "region" })],
        },
      },
      expected: onRoot("Support", "global"),
    },
    {
      case: "a scope role on a dimension",
      layer: member(grant(ORGANIZATION, ["create"], { dimension: "region" })),
      expected: onRoot("OrgMember", "scope"),
    },
    {
      case: "update of the root on a global role",
      layer: {
        [ROLE_FILE("Support")]: {
          grants: [grant(ORGANIZATION, ["update"], "any")],
        },
      },
      expected: onRoot("Support", "global", "update"),
    },
    {
      case: "read of the root on a global role",
      layer: {
        [ROLE_FILE("Support")]: {
          grants: [grant(ORGANIZATION, ["read"], "any")],
        },
      },
      expected: onRoot("Support", "global", "read"),
    },
  ])("grants create of a scope root in $case", async ({ layer, expected }) => {
    expect(await errors(rootFiles(layer))).toEqual(expected)
  })
})

describe("append and write of an independent register (ADR-0191)", () => {
  const NOTES = objects(["InformationRegister", "RegionNotes"])
  const region = { dimension: "region" }
  const notes = (...grants: unknown[]) =>
    policyDomain(writableRegister(), {
      [ROLE_FILE("RegionWriter")]: { grants },
    })
  const ownRows = async (...grants: unknown[]) =>
    rows(await compiled(notes(...grants))).filter(
      ([role]) => role === "RegionWriter"
    )

  it("append alone compiles and gives neither read nor write", async () => {
    expect(await ownRows(grant(NOTES, ["append"], region))).toEqual([
      ["RegionWriter", "RegionNotes", "append", "dim:region"],
    ])
  })

  it.each([
    ["append", [grant(NOTES, ["read", "write"], region)]],
    [
      "read",
      [
        grant(NOTES, ["append", "write"], "any"),
        grant(NOTES, ["read"], region),
      ],
    ],
  ])("write without %s of its extent is refused", async (requires, grants) => {
    expect(
      (await errors(notes(...grants))).map(({ code, params }) => [
        code,
        (params as { action: string }).action,
        (params as { requires: string }).requires,
      ])
    ).toEqual([["rights.requires-missing", "write", requires]])
  })

  // Факт форми ядра в параметрах: за ним підказка каже, що операції запису
  // регістра ще немає. Параметри довідника («Task» вище) його не мають.
  it("names the record-set kernel of the register", async () => {
    const [found] = await errors(notes(grant(NOTES, ["read", "write"], region)))
    expect(found!.params).toEqual({
      object: "RegionNotes",
      action: "write",
      requires: "append",
      extent: "region",
      role: "RegionWriter",
      kernel: "recordSet",
    })
  })
})

/**
 * Заборона `write` чи `read` знімає `append` (ADR-0205). Та сама таблиця йде
 * дельтою бази в `rights-functions.db.test.ts`.
 */
describe("denying write or read removes append (ADR-0205)", () => {
  // Компіляція — раз і в самому випадку: зняття зайвого рядка дає помилку
  // вимоги, і червоніє твердження, а не завантаження опису.
  let model: Promise<CompiledModel> | undefined

  it.each(DENIAL_CASES.map((c, index) => ({ ...c, index })))(
    "$name",
    async ({ index, expected }) => {
      const role = `Denial${index}`
      model ??= compiled(policyDomain(denialRoles(true)))
      expect(
        rows(await model)
          .filter(([name, object]) => name === role && object === "RegionNotes")
          .map(([, , action, extent]) => [action, extent])
          .sort()
      ).toEqual(
        expected.map(([action, extent]) => [
          action,
          extent === "region" ? "dim:region" : extent,
        ])
      )
    }
  )

  const NOTES = objects(["InformationRegister", "RegionNotes"])
  const region = { dimension: "region" }
  const NOTES_SET_ID = uuid(6899)
  const appendsOf = async (role: Record<string, unknown>) =>
    rows(
      await compiled(
        policyDomain(writableRegister(), {
          [SET_FILE("Notes")]: rightsSet(NOTES_SET_ID, "Notes", {
            grants: [grant(NOTES, ["append", "read"], "any")],
          }),
          [ROLE_FILE("RegionWriter")]: role,
        })
      )
    ).flatMap(([name, object, action, extent]) =>
      name === "RegionWriter" && object === "RegionNotes" && action === "append"
        ? [extent]
        : []
    )
  const notesSet = { include: [ref("RightsSet", "Notes")] }

  it.each([
    [
      "a grant of the listed register keeps every row it gives",
      { grants: [grant(NOTES, ["append"], "any"), deny(NOTES, ["write"])] },
      ["any", "dim:region"],
    ],
    [
      "the order of the entries does not matter",
      { grants: [deny(NOTES, ["write"]), grant(NOTES, ["append"], region)] },
      ["dim:region"],
    ],
    [
      "a listed grant keeps a row the set gives too",
      {
        ...notesSet,
        grants: [grant(NOTES, ["append"], region), deny(NOTES, ["write"])],
      },
      ["dim:region"],
    ],
    [
      "a set is not a direct grant",
      { ...notesSet, grants: [deny(NOTES, ["write"])] },
      [],
    ],
    [
      "grantAll is not a direct grant",
      { grants: [grantAll("any"), deny(NOTES, ["write"])] },
      [],
    ],
    [
      "withAction is not a direct grant",
      {
        grants: [
          grant({ withAction: "append" }, ["append"], "any"),
          deny(NOTES, ["write"]),
        ],
      },
      [],
    ],
    [
      "deny append wins over a direct grant",
      { grants: [grant(NOTES, ["append"], "any"), deny(NOTES, ["append"])] },
      [],
    ],
  ])("%s", async (_, role, expected) => {
    expect(await appendsOf(role)).toEqual(expected)
  })
})

describe("root create requires nothing", () => {
  // Ребро `create ⇒ read` кореня знято (`docs/architecture/rights.md` «Словник
  // дій і граф вимог»): `read` кореня дає лише роль рівня скоупу, а `create` —
  // лише `global` чи `everyUser`.
  it("closes the requires of root create to nothing and keeps them elsewhere", async () => {
    const model = await compiled(
      rootFiles({
        [ROLE_FILE("Support")]: {
          grants: [grant(ORGANIZATION, ["create"], "any")],
        },
      })
    )
    const requires = (name: string, action: string) => {
      const id = model.objects.find((o) => o.name === name)!.id
      return model.contracts.rights
        .find((c) => c.objectId === id)!
        .actions.find((a) => a.action === action)!.requires
    }
    expect(requires("Organization", "create")).toEqual([])
    expect(requires("Organization", "update")).toEqual(["read"])
    expect(requires("Project", "create")).toEqual(["read"])
    expect(rows(model)).toContainEqual([
      "Support",
      "Organization",
      "create",
      "any",
    ])
    // Вимір кореня `create` не породжує, `own` — породжує.
    expect(
      rows(model).filter(
        ([role, object]) => role === "Support" && object === "Organization"
      )
    ).toEqual([
      ["Support", "Organization", "create", "any"],
      ["Support", "Organization", "create", "own"],
    ])
  })
})
