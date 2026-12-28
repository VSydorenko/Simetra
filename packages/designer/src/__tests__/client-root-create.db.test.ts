import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PROVIDER_IDENTITY_SOURCES,
  catalogIndex,
  operationToWire,
  wireRunResultSchema,
  type CatalogEntry,
  type MetadataRef,
  type Operation,
  type SessionClaims,
  type WireOperation,
} from "simetra/model"
import { createDataHandler, fromPgPool } from "simetra/server"
import {
  TENANT_OPERATOR_ID,
  TENANT_OWNER_ID,
  policyDomain,
  profileLayer,
  tenantOperator,
  tenantSelfService,
} from "../../../simetra/test/support"
import { sessionOf } from "./support/db"
import {
  BRANCH,
  ORGANIZATION,
  assignmentsOf,
  createOrganization,
  heldLogin,
  heldTarget,
  runtime,
  seedGlobal,
  user,
  type Env,
} from "./tenant-creation.support"

/**
 * `create` кореня скоупу з `creatorMember` через обробник даних
 * (`createDataHandler`, `docs/architecture/data-read.md` «Конверт і обробник»,
 * `docs/architecture/rights-administration.md` «Творець кореня») — вхід клієнта
 * T4: форма передачі без `id`, `creatorMember` фізичними колонками довідника
 * членства. DB, бо мапінг обробника, ядро кореня й грант творця судяться лише
 * справжнім `COMMIT` над тінню рушія; `rt.run` без конверта —
 * `tenant-creation.db.test.ts`. Модель А: «кожен користувач» створює
 * `Organization` з обов'язковим `title` учасника-творця, `TenantOperator`
 * створює `Branch` без творця.
 */

const ORIGIN = {
  secFetchSite: "same-origin",
  expectedOrigin: "https://app.example",
} as const

const target = heldTarget(
  () =>
    policyDomain(
      tenantSelfService({ requiredMember: true }),
      tenantOperator(),
      profileLayer()
    ),
  (owner) => seedGlobal(owner, { operator: TENANT_OPERATOR_ID })
)
let url = ""
const login = heldLogin(() => url, "root_create")
let env: Env

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
}, 120_000)
// Роль входу — раніше за ціль: її прибирання відкликає `CONNECT` на базі цілі
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

const entryOf = (ref: MetadataRef): CatalogEntry =>
  catalogIndex(env.catalog.objects).byRef.get(`${ref.kind}.${ref.name}`)!

/** Операція клієнта у формі передачі; відмова мапінгу — помилка тесту. */
function wireOf(op: Operation): WireOperation {
  const wire = operationToWire(catalogIndex(env.catalog.objects), op)
  if (!wire.ok) throw new Error(`unmapped: ${JSON.stringify(wire)}`)
  return wire.value
}

/** Конверт `run` однієї операції з `kernelHash` її об'єкта, як шле клієнт. */
async function send(
  session: SessionClaims,
  operation: WireOperation,
  subject = session.sub
) {
  const handler = createDataHandler(await runtime(env, fromPgPool(env.direct)))
  const entry = catalogIndex(env.catalog.objects).byId.get(operation.object)!
  return handler(
    session,
    {
      subject,
      request: {
        type: "run",
        operation,
        kernels: { [entry.id]: entry.kernelHash },
      },
    },
    ORIGIN
  )
}

/** Усі корені й рядки членства обох видів — «без рядка» для будь-кого. */
const counts = async () =>
  (
    await env.owner.query<Record<string, number>>(
      `SELECT (SELECT count(*) FROM public.organization)::int AS orgs,
              (SELECT count(*) FROM public.org_member)::int AS members,
              (SELECT count(*) FROM public.branch)::int AS branches,
              (SELECT count(*) FROM public.branch_member)::int AS branch_members`
    )
  ).rows[0]!

describe("root create with creatorMember through the data handler", () => {
  it("a user creates the root without an id and becomes its member with the sent attribute", async () => {
    const creator = await user(env)
    const organization = entryOf(ORGANIZATION)
    const response = await send(
      sessionOf(creator),
      wireOf(createOrganization({ title: "founder" }))
    )
    expect(response.ok, JSON.stringify(response)).toBe(true)
    if (!response.ok) return
    const value = wireRunResultSchema.parse(response.value)
    expect(value.rowsOmitted).toBeUndefined()
    if (value.rowsOmitted) return
    const { operations, changes } = value
    expect(operations).toHaveLength(1)
    const id = operations[0]!.row![organization.key] as string
    expect(changes).toEqual([
      expect.objectContaining({
        object: organization.id,
        id,
        operation: "create",
      }),
    ])
    const members = await env.owner.query(
      "SELECT user_id::text AS user, title FROM public.org_member WHERE org_id = $1",
      [id]
    )
    expect(members.rows).toEqual([{ user: creator, title: "founder" }])
    expect(await assignmentsOf(env, id)).toEqual([
      {
        id: expect.any(String),
        user: creator,
        archetype: TENANT_OWNER_ID,
        reason: "root-creator",
        actor: creator,
      },
    ])
  })

  // Робочі простори — членство, а не запрошення: у проєкті без запрошень
  // творець кореня бачить свій скоуп, а користувач без членства — нічого.
  it("without invitations the creator sees the root among its workspaces; a stranger sees none", async () => {
    const creator = await user(env)
    const stranger = await user(env)
    const organization = entryOf(ORGANIZATION)
    const response = await send(
      sessionOf(creator),
      wireOf(createOrganization({ title: "founder" }))
    )
    expect(response.ok, JSON.stringify(response)).toBe(true)
    if (!response.ok) return
    const value = wireRunResultSchema.parse(response.value)
    expect(value.rowsOmitted).toBeUndefined()
    if (value.rowsOmitted) return
    const id = value.operations[0]!.row![organization.key] as string
    const rt = await runtime(env, fromPgPool(env.direct))
    expect(
      await rt.workspaces(sessionOf(creator), { inProcess: true })
    ).toEqual([
      expect.objectContaining({
        scopeKind: organization.scopeKindId,
        scope: id,
      }),
    ])
    expect(
      await rt.workspaces(sessionOf(stranger), { inProcess: true })
    ).toEqual([])
  })

  const claim = PROVIDER_IDENTITY_SOURCES.anonymousClaim!
  // Без дійсного користувача команди немає
  // (`docs/architecture/server-command.md` «Сесія команди»): гість (claim
  // аноніма) і сесія, `sub` якої не зареєстрований, доходять до бази й там
  // судяться `current_user_id()` = `NULL`; запит без сесії відмовляє обробник.
  it.each<[string, () => SessionClaims]>([
    // Гість і незареєстрований `sub` — один шлях (`current_user_id()` = NULL).
    [
      "a guest (anonymous claim)",
      () => ({
        ...sessionOf(randomUUID()),
        [claim]: true,
      }),
    ],
    ["a session of a never signed-up user", () => sessionOf(randomUUID())],
    ["a request without a session", () => ({}) as SessionClaims],
  ])("%s is command.unauthenticated and writes no row", async (_, claims) => {
    // Одна сесія на кейс: `subject` конверта — її `sub`, інакше відмова
    // була б `session-changed`, а не відсутністю користувача
    const session = claims()
    const before = await counts()
    const response = await send(
      session,
      wireOf(createOrganization({ title: "nobody" })),
      session.sub ?? ""
    )
    expect(response).toEqual({
      ok: false,
      error: { code: "command.unauthenticated", fate: "not_applied" },
      serverHash: env.catalog.snapshotHash,
      requestId: expect.any(String),
    })
    expect(await counts()).toEqual(before)
  })

  // Мапінг клієнта не дає `creatorMember` виду без творця, тож форма
  // передачі — вручну. Оператор має право `create` на `Branch`: та сама
  // операція без `creatorMember` проходить, тож відмову дає саме він.
  it("creatorMember for a root without a creator is command.invalid and writes no row", async () => {
    const operator = sessionOf(env.users.operator!)
    const branch = entryOf(BRANCH)
    const plain = wireOf({
      action: "create",
      object: BRANCH,
      values: { description: "Branch" },
    }) as Extract<WireOperation, { action: "create" }>
    const before = await counts()
    expect(
      await send(operator, { ...plain, creatorMember: { title: "x" } })
    ).toEqual({
      ok: false,
      error: {
        code: "command.invalid",
        path: "creatorMember",
        pathKind: "structural",
        object: branch.id,
        fate: "not_applied",
      },
      serverHash: env.catalog.snapshotHash,
      requestId: expect.any(String),
    })
    expect(await counts()).toEqual(before)

    const created = await send(operator, plain)
    expect(created.ok, JSON.stringify(created)).toBe(true)
    expect(await counts()).toEqual({
      ...before,
      branches: before.branches! + 1,
    })
  })
})
