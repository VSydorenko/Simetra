import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  CommandFailure,
  PLATFORM_ROLES,
  catalogIndex,
  operationToWire,
  type MetadataRef,
  type Operation,
  type SessionClaims,
} from "simetra/model"
import {
  createCommandRuntime,
  createDataHandler,
  fromPgPool,
  readRoleOf,
  type RequestOrigin,
} from "simetra/server"
import {
  GLOBAL_ADMIN_ID,
  ORG_ADMIN_ID,
  PROJECT_FILE,
  TASK_VIEWER_ID,
  adminRoles,
  policyDomain,
  profileLayer,
  signUp,
} from "../../../simetra/test/support"
import {
  seedMarker,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
  withModelTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * Провізія службового користувача через T3 наскрізь (спека принципалів
 * §5.2): пакет «учасник + провізія + призначення» обробником конверта, його
 * повтор з тими самими id, глобальний рівень з позицією `null` (Р-ПМ1-9) і
 * відмова агентській сесії до бази (І13). Права, RLS, тригери й суд на
 * `COMMIT` вирішує Postgres, порт-фейк unit-тестів цього не доводить.
 */

const MEMBER: MetadataRef = { kind: "Catalog", name: "OrgMember" }
const ASSIGNMENTS: MetadataRef = { kind: "Catalog", name: "OrgRoleAssignments" }
const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }
const REQUEST_ROLE = readRoleOf()!
const HTTP: RequestOrigin = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}

async function refusal(work: Promise<unknown>) {
  try {
    await work
  } catch (error) {
    if (error instanceof CommandFailure) return error.error
    throw error
  }
  throw new Error("expected a CommandFailure")
}

describe("principal provision through the runtime", () => {
  it("provisions in a batch with the member and its assignment, refuses its repeat, gives null on the global level and refuses an agent", async () => {
    const project = profileLayer()
    const { model, diagnostics } = await compile(
      policyDomain(adminRoles(), {
        [PROJECT_FILE]: { ...project[PROJECT_FILE], principals: PRINCIPALS },
      })
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const catalog = buildRuntimeCatalog(model!)
    const index = catalogIndex(catalog.objects)
    const users = catalog.objects.find(
      (o) =>
        o.operations?.provisionPrincipal !== undefined &&
        o.membership === undefined
    )!
    const USERS: MetadataRef = { kind: users.kind, name: users.name }
    const kernels = Object.fromEntries(
      catalog.objects.map((o) => [o.id, o.kernelHash])
    )
    const wire = (op: Operation) => {
      const mapped = operationToWire(index, op)
      if (!mapped.ok) throw new Error(`unmapped: ${JSON.stringify(mapped)}`)
      return mapped.value
    }
    await withModelTarget(model!, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        await seedMarker(owner, buildRuntimeCatalog(model!))
        const admin = await seedRuntimeActor(owner, [ORG_ADMIN_ID])
        let globalAdmin = ""
        await seedUnderMaintenance(owner, async () => {
          globalAdmin = await signUp(owner)
          await owner.query(
            "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
            [randomUUID(), globalAdmin, GLOBAL_ADMIN_ID]
          )
        })
        const userRow = async (id: string) =>
          (
            await owner.query(
              "SELECT u.user_kind, s.kind, s.scope, s.member FROM public.users u LEFT JOIN simetra.service_users s ON s.user_id = u.id WHERE u.id = $1",
              [id]
            )
          ).rows
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, REQUEST_ROLE],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            try {
              const runtime = await createCommandRuntime({
                database: fromPgPool(pool),
                catalog,
                diagnostics: () => undefined,
              })
              const handle = createDataHandler(runtime, {
                diagnostics: () => undefined,
              })
              const run = (session: SessionClaims, batch: Operation[]) =>
                handle(
                  session,
                  {
                    subject: session.sub,
                    request: { type: "run", batch: batch.map(wire), kernels },
                  },
                  HTTP
                )

              // Рівень скоупу: учасник, провізія й призначення — один пакет.
              const member = randomUUID()
              const machine = randomUUID()
              const batch: Operation[] = [
                {
                  action: "create",
                  object: MEMBER,
                  id: member,
                  values: { org: admin.org },
                },
                {
                  action: "provisionPrincipal",
                  object: MEMBER,
                  id: member,
                  user: machine,
                  kind: "machine",
                  description: "Robot",
                },
                {
                  action: "create",
                  object: ASSIGNMENTS,
                  id: randomUUID(),
                  values: {
                    org: admin.org,
                    subject: member,
                    archetype: TASK_VIEWER_ID,
                  },
                },
              ]
              const done = await run(sessionOf(admin.user), batch)
              expect(done.ok, JSON.stringify(done)).toBe(true)
              const value = (
                done as {
                  value: {
                    rows: (Record<string, unknown> | null)[]
                    changes: { object: string; id: string; operation: string }[]
                  }
                }
              ).value
              // Рядок учасника після заповнення і зміна `update` довідника.
              expect(value.rows[1]).toMatchObject({
                id: member,
                user_id: machine,
              })
              expect(
                value.changes.map((c) => [c.object, c.id, c.operation])
              ).toEqual([
                [index.byRef.get("Catalog.OrgMember")!.id, member, "create"],
                [index.byRef.get("Catalog.OrgMember")!.id, member, "update"],
                [
                  index.byRef.get("Catalog.OrgRoleAssignments")!.id,
                  expect.any(String),
                  "create",
                ],
              ])
              expect(await userRow(machine)).toEqual([
                {
                  user_kind: "machine",
                  kind: "machine",
                  scope: admin.org,
                  member,
                },
              ])

              // Повтор того самого пакета з тими самими id — конфлікт, і
              // нічого не дописано.
              const again = await run(sessionOf(admin.user), batch)
              expect(again).toMatchObject({
                ok: false,
                error: { code: "command.conflict" },
              })
              expect(await userRow(machine)).toHaveLength(1)

              // Глобальний рівень: позиція `null`, без зміни.
              const executor = randomUUID()
              const provisionExecutor: Operation = {
                action: "provisionPrincipal",
                object: USERS,
                id: executor,
                kind: "system",
                description: "Executor",
              }
              const global = await run(sessionOf(globalAdmin), [
                provisionExecutor,
              ])
              expect(global).toEqual({
                ok: true,
                value: {
                  rows: [null],
                  changes: [],
                  epoch: expect.any(String),
                  reconciliation: [null],
                  previousVersions: [null],
                  writtenVersions: [null],
                },
                serverHash: catalog.snapshotHash,
                requestId: expect.any(String),
              })
              expect(await userRow(executor)).toEqual([
                {
                  user_kind: "system",
                  kind: "system",
                  scope: null,
                  member: null,
                },
              ])
              // Повтор провізії з тим самим id — конфлікт самої провізії
              // (`exists` функції провізії), не попередньої операції пакета.
              expect(
                await run(sessionOf(globalAdmin), [provisionExecutor])
              ).toEqual({
                ok: false,
                error: {
                  code: "command.conflict",
                  reason: "exists",
                  fate: "not_applied",
                },
                serverHash: catalog.snapshotHash,
                requestId: expect.any(String),
              })

              // І13: агентська сесія — `command.forbidden` до бази.
              const agent = randomUUID()
              expect(
                await refusal(
                  runtime.run(
                    { ...sessionOf(globalAdmin), act: { sub: "agent-1" } },
                    {
                      action: "provisionPrincipal",
                      object: USERS,
                      id: agent,
                      kind: "system",
                      description: "Agent",
                    }
                  )
                )
              ).toEqual({
                code: "command.forbidden",
                object: USERS,
                operation: "provisionPrincipal",
                fate: "not_applied",
              })
              expect(await userRow(agent)).toEqual([])
            } finally {
              await pool.end()
            }
          },
          "runtime_prov"
        )
      } finally {
        await owner.end()
      }
    })
  }, 180_000)
})
