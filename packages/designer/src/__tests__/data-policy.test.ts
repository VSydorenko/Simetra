import {
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import type { Batch, Operation } from "simetra/model"
import { beforeAll, describe, expect, it } from "vitest"
import {
  acceptDebt,
  COMMENT_FILE,
  GAUGE_LOG_FILE,
  MEMBER_FILE,
  policyDomain,
  ROLE_FILE,
  runtimeValuesLayer,
  tenantOperator,
  tenantSelfService,
} from "../../../simetra/test/support"
import { dataPolicyRefusal } from "../tools/data-policy"
import { LINE, LINE_FILE, markFiles, markParty } from "./helpers/mark-project"
import { withObjectModule } from "./helpers/object-module"

const ID = "00000000-0000-4000-8000-00000000d001"
const GAUGE = { kind: "Catalog", name: "Gauge" } as const
const LOG = { kind: "Catalog", name: "GaugeLog" } as const
const ASSIGNMENTS = { kind: "Catalog", name: "OrgRoleAssignments" } as const
const ROLES = { kind: "Catalog", name: "OrgRoles" } as const
const ORGANIZATION = { kind: "Catalog", name: "Organization" } as const
const MEMBERS = { kind: "Catalog", name: "OrgMember" } as const
const BRANCH = { kind: "Catalog", name: "Branch" } as const

const create = (object: Operation["object"]): Operation => ({
  action: "create",
  object,
  id: ID,
})
// Корінь виду скоупу: id генерує T3, учасника творця задає `creatorMember`
const createRoot = (
  object: Operation["object"],
  creatorMember?: Record<string, unknown>
): Operation => ({
  action: "create",
  object,
  ...(creatorMember === undefined ? {} : { creatorMember }),
})
const update = (object: Operation["object"]): Operation => ({
  action: "update",
  object,
  id: ID,
  expectedVersion: 1,
})

async function modelOf(files: ReadonlyMap<string, string>) {
  const result = await compile(await acceptDebt(new Map(files)))
  expect(result.diagnostics).toEqual([])
  return result.model!
}

// Моделі на файл: компіляція домену — найдорожча частина тесту
const models: Record<
  | "plain"
  | "module"
  | "rootCreator"
  | "rootCreatorModule"
  | "tenant"
  | "tenantMemberModule"
  | "tenantOtherModule"
  | "marks"
  | "marksLineModule"
  | "marksPartyModule",
  CompiledModel
> = {} as never

beforeAll(async () => {
  const base = policyDomain(runtimeValuesLayer())
  models.plain = await modelOf(base)
  // Модуль — на `GaugeLog`, щоб пакет [Gauge, GaugeLog] перевіряв не лише
  // першу фазу
  models.module = await modelOf(withObjectModule(base, GAUGE_LOG_FILE))
  // Роль рівня `org` з `rootCreator`: творець організації отримує її
  models.rootCreator = await modelOf(
    policyDomain(runtimeValuesLayer(), {
      [ROLE_FILE("OrgAdmin")]: { rootCreator: true },
    })
  )
  models.rootCreatorModule = await modelOf(
    withObjectModule(
      policyDomain(runtimeValuesLayer(), {
        [ROLE_FILE("OrgAdmin")]: { rootCreator: true },
      }),
      GAUGE_LOG_FILE
    )
  )
  // Модель А створення тенанта: `Organization` з творцем і довідником
  // членства `OrgMember`, `Branch` оператора без творця
  const tenant = policyDomain(
    tenantSelfService({ requiredMember: true }),
    tenantOperator()
  )
  models.tenant = await modelOf(tenant)
  models.tenantMemberModule = await modelOf(
    withObjectModule(tenant, MEMBER_FILE)
  )
  models.tenantOtherModule = await modelOf(
    withObjectModule(tenant, COMMENT_FILE)
  )
  models.marks = await modelOf(await markFiles())
  models.marksLineModule = await modelOf(await markFiles(LINE_FILE))
  models.marksPartyModule = await modelOf(
    await markFiles("catalogs/Party/Party.meta.json")
  )
}, 60_000)

describe("data command refusal", () => {
  it.each<{
    name: string
    model: keyof typeof models
    batch: Batch
    allowRightsWrite: boolean
    expected: unknown
  }>([
    {
      name: "a plain catalog",
      model: "plain",
      batch: [update(GAUGE)],
      allowRightsWrite: false,
      expected: undefined,
    },
    {
      name: "a catalog with a module",
      model: "module",
      batch: [update(LOG)],
      allowRightsWrite: false,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: LOG,
        },
      },
    },
    {
      name: "a batch whose second phase has a module",
      model: "module",
      batch: [update(GAUGE), update(LOG)],
      allowRightsWrite: false,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: LOG,
        },
      },
    },
    {
      name: "a module even with the rights flag",
      model: "module",
      batch: [update(LOG)],
      allowRightsWrite: true,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: LOG,
        },
      },
    },
    {
      name: "a rights catalog op before a module object op, without the flag",
      model: "module",
      batch: [create(ASSIGNMENTS), update(LOG)],
      allowRightsWrite: false,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: LOG,
        },
      },
    },
    {
      name: "a root with a creator before a module object op, without the flag",
      model: "rootCreatorModule",
      batch: [create(ORGANIZATION), update(LOG)],
      allowRightsWrite: false,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: LOG,
        },
      },
    },
    {
      name: "role assignments without the rights flag",
      model: "plain",
      batch: [create(ASSIGNMENTS)],
      allowRightsWrite: false,
      expected: { kind: "rights", object: ASSIGNMENTS },
    },
    {
      name: "role assignments with the rights flag",
      model: "plain",
      batch: [create(ASSIGNMENTS)],
      allowRightsWrite: true,
      expected: undefined,
    },
    {
      name: "roles without the rights flag, after an allowed phase",
      model: "plain",
      batch: [update(GAUGE), update(ROLES)],
      allowRightsWrite: false,
      expected: { kind: "rights", object: ROLES },
    },
    {
      name: "create of a scope root with a root creator role",
      model: "rootCreator",
      batch: [create(ORGANIZATION)],
      allowRightsWrite: false,
      expected: { kind: "rights", object: ORGANIZATION },
    },
    {
      name: "create of a scope root with the rights flag",
      model: "rootCreator",
      batch: [create(ORGANIZATION)],
      allowRightsWrite: true,
      expected: undefined,
    },
    {
      name: "update of a scope root with a root creator role",
      model: "rootCreator",
      batch: [update(ORGANIZATION)],
      allowRightsWrite: false,
      expected: undefined,
    },
    {
      name: "create of a scope root without a root creator role",
      model: "plain",
      batch: [create(ORGANIZATION)],
      allowRightsWrite: false,
      expected: undefined,
    },
    {
      name: "tenant creation with creatorMember and the rights flag",
      model: "tenant",
      batch: [createRoot(ORGANIZATION, { title: "founder" })],
      allowRightsWrite: true,
      expected: undefined,
    },
    {
      name: "tenant creation with creatorMember without the rights flag",
      model: "tenant",
      batch: [createRoot(ORGANIZATION, { title: "founder" })],
      allowRightsWrite: false,
      expected: { kind: "rights", object: ORGANIZATION },
    },
    {
      name: "tenant creation when the membership catalog has a module",
      model: "tenantMemberModule",
      batch: [createRoot(ORGANIZATION, { title: "founder" })],
      allowRightsWrite: true,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: MEMBERS,
        },
      },
    },
    {
      name: "a second tenant creation in a batch when the membership catalog has a module",
      model: "tenantMemberModule",
      batch: [createRoot(BRANCH), createRoot(ORGANIZATION, { title: "x" })],
      allowRightsWrite: true,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: MEMBERS,
        },
      },
    },
    {
      name: "a second tenant creation in a batch without the rights flag",
      model: "tenant",
      batch: [createRoot(BRANCH), createRoot(ORGANIZATION, { title: "x" })],
      allowRightsWrite: false,
      expected: { kind: "rights", object: ORGANIZATION },
    },
    {
      name: "tenant creation when only an unrelated object has a module",
      model: "tenantOtherModule",
      batch: [createRoot(ORGANIZATION, { title: "founder" })],
      allowRightsWrite: true,
      expected: undefined,
    },
    {
      name: "operator root creation without a creator needs only data write",
      model: "tenantMemberModule",
      batch: [createRoot(BRANCH)],
      allowRightsWrite: false,
      expected: undefined,
    },
    // Позначка пише й підлеглі рядки: `Party` → `Deal` → `Line`.
    {
      name: "markDeletion when only a subordinate catalog has a module",
      model: "marksLineModule",
      batch: [markParty],
      allowRightsWrite: false,
      expected: {
        kind: "command",
        error: {
          code: "command.invalid",
          reason: "object-module",
          object: LINE,
        },
      },
    },
    {
      name: "markDeletion when no catalog of the closure has a module",
      model: "marks",
      batch: [markParty],
      allowRightsWrite: false,
      expected: undefined,
    },
    {
      name: "markDeletion of a subordinate when only its owner has a module",
      model: "marksPartyModule",
      batch: [{ ...markParty, object: LINE }],
      allowRightsWrite: false,
      expected: undefined,
    },
    {
      name: "update writes no subordinate row",
      model: "marksLineModule",
      batch: [update(markParty.object)],
      allowRightsWrite: false,
      expected: undefined,
    },
    {
      name: "an unknown object",
      model: "plain",
      batch: [update({ kind: "Catalog", name: "Missing" })],
      allowRightsWrite: false,
      expected: undefined,
    },
  ])("$name", ({ model, batch, allowRightsWrite, expected }) => {
    const m = models[model]
    expect(
      dataPolicyRefusal(m, buildRuntimeCatalog(m), batch, {
        rightsWrite: allowRightsWrite,
      })
    ).toEqual(expected)
  })
})
