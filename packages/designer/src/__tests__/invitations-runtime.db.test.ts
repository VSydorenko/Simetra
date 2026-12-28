import { createHash, randomBytes, randomUUID } from "node:crypto"
import { inspect } from "node:util"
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
  INVITATIONS,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  TASK_VIEWER_ID,
  adminRoles,
  leaksSecret,
  policyDomain,
  profileLayer,
  signUp,
  type InvitationSecret,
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
 * Запрошення через T3 наскрізь (спека запрошень §4, §5, §7, §9): видача
 * пакетом обробника конверта, прийняття власною транзакцією й наступна
 * команда прийнятого за роллю набору — права, RLS і запобіжники вирішує
 * Postgres, порт-фейк unit-тестів цього не доводить. Секрет шукається в
 * журналі рантайму, журналі обробника й кожній відмові (спека запрошень §10, «Секрет»).
 */

const MEMBER: MetadataRef = { kind: "Catalog", name: "OrgMember" }
const ASSIGNMENTS: MetadataRef = { kind: "Catalog", name: "OrgRoleAssignments" }
const PROJECT: MetadataRef = { kind: "Catalog", name: "Project" }
const REQUEST_ROLE = readRoleOf()!
/** Невдалих спроб актора за годину до відмови `rate-limited` (спека запрошень §5). */
const FAILED_LIMIT = 10
const HTTP: RequestOrigin = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}

/** Секрет із відповіді — у формі пошуку допоміжного модуля (`leaksSecret`). */
const secretOf = (text: string): InvitationSecret => ({
  bytes: Buffer.from(text, "base64url"),
  text,
  hash: createHash("sha256").update(text).digest(),
})

/** Відмова виклику як `CommandError` разом із самим винятком — для пошуку секрету. */
async function refusal(work: Promise<unknown>) {
  try {
    await work
  } catch (error) {
    if (error instanceof CommandFailure)
      return { error: error.error, thrown: error }
    throw error
  }
  throw new Error("expected a CommandFailure")
}

describe("invitations through the runtime", () => {
  it("issues through the data handler, accepts in its own transaction, then the next command runs under the issued role", async () => {
    const { model, diagnostics } = await compile(
      policyDomain(INVITATIONS, adminRoles(), profileLayer())
    )
    expect(diagnostics).toEqual([])
    const catalog = buildRuntimeCatalog(model!)
    const index = catalogIndex(catalog.objects)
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
        let invitee = ""
        let viewer = ""
        let stranger = ""
        let late = ""
        await seedUnderMaintenance(owner, async () => {
          invitee = await signUp(owner)
          viewer = await signUp(owner)
          stranger = await signUp(owner)
          late = await signUp(owner)
        })
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, REQUEST_ROLE],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            // Усе, що бачить журнал і викликач, — для пошуку секрету.
            const exposed: unknown[] = []
            const secrets: InvitationSecret[] = []
            try {
              const runtime = await createCommandRuntime({
                database: fromPgPool(pool),
                catalog,
                diagnostics: (records) => {
                  exposed.push(...records)
                },
              })
              const handle = createDataHandler(runtime, {
                diagnostics: (records) => {
                  exposed.push(...records)
                },
              })
              const run = async (
                session: SessionClaims,
                batch: Operation[]
              ) => {
                const response = await handle(
                  session,
                  {
                    subject: session.sub,
                    request: { type: "run", batch: batch.map(wire), kernels },
                  },
                  HTTP
                )
                return response
              }
              const as = sessionOf

              /** Учасник, що очікує, з роллю й видача — одним пакетом. */
              const invite = async (archetype: string) => {
                const member = randomUUID()
                const response = await run(as(admin.user), [
                  {
                    action: "create",
                    object: MEMBER,
                    id: member,
                    values: { description: "Member", org: admin.org },
                  },
                  {
                    action: "create",
                    object: ASSIGNMENTS,
                    id: randomUUID(),
                    values: { org: admin.org, subject: member, archetype },
                  },
                  { action: "issueInvitation", object: MEMBER, id: member },
                ])
                expect(response.ok, JSON.stringify(response)).toBe(true)
                const value = (
                  response as {
                    value: {
                      operations: { row: Record<string, unknown> }[]
                      changes: { object: string; operation: string }[]
                    }
                  }
                ).value
                // Видача не змінює рядка: у наборі змін — лише дві вставки.
                expect(value.changes.map((c) => c.operation)).toEqual([
                  "create",
                  "create",
                ])
                const issued = value.operations[2]!.row
                expect(Object.keys(issued).sort()).toEqual([
                  "expiresAt",
                  "secret",
                ])
                const secret = issued.secret as string
                expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
                secrets.push(secretOf(secret))
                // У базі — лише хеш секрету тим самим правилом (`sha256` тексту).
                const { rows } = await owner.query(
                  "SELECT secret_hash FROM simetra.invitations WHERE member = $1",
                  [member]
                )
                expect(rows).toEqual([{ secret_hash: secretOf(secret).hash }])
                return { member, secret }
              }
              const createProject = (user: string) =>
                runtime.run(as(user), {
                  action: "create",
                  object: PROJECT,
                  id: randomUUID(),
                  values: { description: "Project", org: admin.org },
                })

              const owned = await invite(ORG_ADMIN_ID)
              // До прийняття запрошений прав у скоупі не має.
              const before = await refusal(createProject(invitee))
              expect(before.error).toMatchObject({ code: "command.forbidden" })
              exposed.push(before.thrown)

              expect(
                await runtime.acceptInvitation(as(invitee), owned.secret, HTTP)
              ).toEqual({
                scopeKind: ORG_KIND_ID,
                scope: admin.org,
                member: owned.member,
              })
              // Наступна команда — за роллю набору видачі.
              expect((await createProject(invitee)).changes).toHaveLength(1)

              // Повторне прийняття тим самим секретом — один код, а рядок
              // `failed` пережив відмову (транзакцію зафіксовано).
              const again = await refusal(
                runtime.acceptInvitation(as(invitee), owned.secret, HTTP)
              )
              expect(again.error).toEqual({
                fate: "not_applied",
                code: "invitation.invalid",
              })
              exposed.push(again.thrown)
              const journal = await owner.query(
                "SELECT event, reason FROM simetra.invitation_journal WHERE actor = $1 ORDER BY seq",
                [invitee]
              )
              expect(journal.rows).toEqual([
                { event: "accepted", reason: null },
                { event: "failed", reason: "unknown" },
              ])

              // Кожна відмова прийняття після коміту — `not_applied` (журнал «Сервер» §5.3 «Обсяг моделі»):
              // членства коміт не фіксує, а побічна зміна — рівно названа
              // (рядок обліку спроб; запис запрошення лишається).
              const failedOf = async (actor: string) =>
                (
                  await owner.query(
                    "SELECT reason FROM simetra.invitation_journal WHERE actor = $1 AND event = 'failed' ORDER BY seq",
                    [actor]
                  )
                ).rows.map((row: { reason: string }) => row.reason)
              const pending = async (member: string) =>
                (
                  await owner.query(
                    "SELECT count(*)::int AS n FROM simetra.invitations WHERE member = $1",
                    [member]
                  )
                ).rows[0].n as number
              // Запитаний ефект — заповнений учасник; читання власника, а не
              // прав, тож видно й заповнення без входів знімка.
              const memberUser = async (member: string) =>
                (
                  await owner.query(
                    "SELECT user_id FROM public.org_member WHERE id = $1",
                    [member]
                  )
                ).rows.map((row: { user_id: string | null }) => row.user_id)
              const scopesOf = async (user: string) =>
                (await runtime.workspaces(as(user), { inProcess: true })).map(
                  (w) => w.member
                )

              // Уже учасник скоупу: запис лишається, учасника не заповнено.
              const twice = await invite(ORG_ADMIN_ID)
              const already = await refusal(
                runtime.acceptInvitation(as(invitee), twice.secret, HTTP)
              )
              expect(already.error).toEqual({
                code: "invitation.already-member",
                fate: "not_applied",
              })
              exposed.push(already.thrown)
              expect(await scopesOf(invitee)).toEqual([owned.member])
              expect(await memberUser(twice.member)).toEqual([null])
              expect(await pending(twice.member)).toBe(1)
              expect(await failedOf(invitee)).toEqual([
                "unknown",
                "already-member",
              ])

              // Ліміт спроб: спроби понад нього не пишуть рядка, а дійсний
              // секрет не дає членства.
              for (let i = 0; i < FAILED_LIMIT; i++) {
                const miss = await refusal(
                  runtime.acceptInvitation(
                    as(stranger),
                    randomBytes(32).toString("base64url"),
                    HTTP
                  )
                )
                expect(miss.error).toEqual({
                  code: "invitation.invalid",
                  fate: "not_applied",
                })
              }
              const limited = await refusal(
                runtime.acceptInvitation(as(stranger), twice.secret, HTTP)
              )
              expect(limited.error).toEqual({
                code: "invitation.rate-limited",
                fate: "not_applied",
              })
              exposed.push(limited.thrown)
              expect(await scopesOf(stranger)).toEqual([])
              expect(await memberUser(twice.member)).toEqual([null])
              expect(await pending(twice.member)).toBe(1)
              expect(await failedOf(stranger)).toHaveLength(FAILED_LIMIT)

              // Набір видачі змінився: запис запрошення видалено — названа
              // побічна зміна, учасника не заповнено.
              const changed = await invite(ORG_ADMIN_ID)
              await seedUnderMaintenance(owner, async () => {
                await owner.query(
                  "DELETE FROM public.org_role_assignments WHERE subject = $1",
                  [changed.member]
                )
              })
              const gone = await refusal(
                runtime.acceptInvitation(as(late), changed.secret, HTTP)
              )
              expect(gone.error).toEqual({
                code: "invitation.invalid",
                fate: "not_applied",
              })
              exposed.push(gone.thrown)
              expect(await memberUser(changed.member)).toEqual([null])
              expect(await pending(changed.member)).toBe(0)
              expect(await failedOf(late)).toEqual(["changed"])
              expect(await scopesOf(late)).toEqual([])

              // Актора база не бачить (користувача немає): відмова
              // `command.forbidden` після коміту, запис лишається.
              const ghost = await refusal(
                runtime.acceptInvitation(as(randomUUID()), twice.secret, HTTP)
              )
              expect(ghost.error).toEqual({
                code: "command.forbidden",
                fate: "not_applied",
              })
              exposed.push(ghost.thrown)
              expect(await memberUser(twice.member)).toEqual([null])
              expect(await pending(twice.member)).toBe(1)

              // Учасник уже заповнений — видача відмовляє своїм кодом.
              const filled = await run(as(admin.user), [
                { action: "issueInvitation", object: MEMBER, id: owned.member },
              ])
              expect(filled).toEqual({
                ok: false,
                error: {
                  code: "invitation.not-pending",
                  object: index.byRef.get("Catalog.OrgMember")!.id,
                  operation: "issueInvitation",
                  fate: "not_applied",
                },
                serverHash: catalog.snapshotHash,
                requestId: expect.any(String),
              })
              exposed.push(filled)

              // Робочі простори — лише свої; корінь — читанням під claims.
              const [workspace, ...rest] = await runtime.workspaces(
                as(invitee),
                { inProcess: true }
              )
              expect(rest).toEqual([])
              expect(workspace).toMatchObject({
                scopeKind: ORG_KIND_ID,
                scope: admin.org,
                member: owned.member,
              })
              expect(workspace!.root).toMatchObject({ ref: admin.org })
              expect(
                await runtime.workspaces(as(stranger), { inProcess: true })
              ).toEqual([])

              // Роль без читання кореня: корінь — `null`, без оракула наявності.
              const viewed = await invite(TASK_VIEWER_ID)
              await runtime.acceptInvitation(as(viewer), viewed.secret, HTTP)
              expect(
                await runtime.workspaces(as(viewer), { inProcess: true })
              ).toEqual([
                {
                  scopeKind: ORG_KIND_ID,
                  scope: admin.org,
                  member: viewed.member,
                  root: null,
                },
              ])

              // Секрету й хешу немає ні в журналах, ні у відмовах.
              expect(
                leaksSecret(inspect(exposed, { depth: 10 }), secrets)
              ).toBe(false)
            } finally {
              await pool.end()
            }
          },
          "runtime_inv"
        )
      } finally {
        await owner.end()
      }
    })
  }, 180_000)
})
