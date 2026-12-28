import { createHash, randomUUID } from "node:crypto"
import { inspect } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  CommandFailure,
  PROVIDER_IDENTITY_SOURCES,
  catalogIndex,
  operationToWire,
  type CommandError,
  type MetadataRef,
  type ObjectModule,
  type Operation,
  type SessionClaims,
} from "simetra/model"
import {
  createDataHandler,
  fromPgPool,
  type CommandRuntime,
  type RequestOrigin,
} from "simetra/server"
import {
  ORG_ADMIN_ID,
  PROJECT_FILE,
  leaksSecret,
  policyDomain,
  profileLayer,
  signUp,
  tenantSelfService,
  writeRoles,
  type InvitationSecret,
} from "../../../simetra/test/support"
import { TASK_WRITER_ID } from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  committed,
  recordingDatabase,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import {
  ASSIGNMENTS,
  createOrganization,
  heldLogin,
  heldTarget,
  objectOf,
  runtime,
  user,
  type Env,
} from "./tenant-creation.support"

/**
 * Ключі й сесія службового користувача через T3 наскрізь (спека ключів
 * §5.3, §5.4): видача пакетом обробника конверта, вхід і перев'язка, сесія
 * принципала й системного виконавця, відкликання, журнал ключів і відмови.
 * DB, бо суд видавця, замок принципала, гілки `current_user_id()`, RLS і
 * фіксацію спожитого ключа вирішує Postgres — порт-фейк unit-тестів цього не
 * доводить. Ключі шукаються в журналі рантайму, журналі обробника й кожній
 * відмові (спека ключів §5.3: ключ лежить лише в результаті).
 */

const MEMBER: MetadataRef = { kind: "Catalog", name: "OrgMember" }
const USERS: MetadataRef = { kind: "Catalog", name: "Users" }
const TASK: MetadataRef = { kind: "Document", name: "Task" }
const PRINCIPALS = { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 }
const ANONYMOUS = PROVIDER_IDENTITY_SOURCES.anonymousClaim
const HTTP: RequestOrigin = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}

// Корінь без автонумерації: модель судить ключі, а не лічильник кореня.
const plainRoot = {
  "catalogs/Organization/Organization.meta.json": {
    numbering: { autonumber: false },
  },
}

const target = heldTarget(
  () =>
    policyDomain(tenantSelfService(), writeRoles(), plainRoot, profileLayer(), {
      [PROJECT_FILE]: { principals: PRINCIPALS },
    }),
  async (owner) => {
    // Писар задач чужої організації: його задачу принципал не бачить.
    const other = await seedRuntimeActor(owner, [TASK_WRITER_ID])
    let stranger = ""
    await seedUnderMaintenance(owner, async () => {
      stranger = await signUp(owner)
    })
    return { otherWriter: other.user, otherOrg: other.org, stranger }
  }
)
let url = ""
const login = heldLogin(() => url, "principal_keys")
let env: Env

// Усе, що бачать журнали й викликач, — для пошуку ключів.
const exposed: unknown[] = []
const keys: InvitationSecret[] = []

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
}, 180_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

/** Ключ у формі пошуку допоміжного модуля (`leaksSecret`); запам'ятовує його. */
function remember(key: string): string {
  keys.push({
    bytes: Buffer.from(key.slice("smk_".length), "base64url"),
    text: key,
    hash: createHash("sha256").update(key).digest(),
  })
  return key
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

// Ключ і його `sha256` не друкує й червоний прогін. Матчери
// бачать мітку замість кожного ключа й хешу — однакову для одного секрету;
// форму ключа судить окремий булевий вираз.
const KEY_FORM = /^smk_[A-Za-z0-9_-]{43}$/
const HASH_FORM = /^[0-9a-f]{64}$/
const labels = new Map<string, string>()
const label = (secret: string): string => {
  if (!labels.has(secret))
    labels.set(
      secret,
      `<${KEY_FORM.test(secret) ? "key" : "secret"}#${labels.size}>`
    )
  return labels.get(secret)!
}
const hidden = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value) ?? "null", (_, v: unknown) =>
    typeof v === "string" && (KEY_FORM.test(v) || HASH_FORM.test(v))
      ? label(v)
      : v
  )

/** Claims сесії принципала за хешем ключа — так їх збирає `principalSession`. */
const machineClaims = (user: string, hash: string): SessionClaims => ({
  sub: user,
  principal_key: hash,
  ...(ANONYMOUS === null ? {} : { [ANONYMOUS]: false }),
})

const rt = (objectModules: Record<string, ObjectModule<object>> = {}) =>
  runtime(env, fromPgPool(env.direct), {
    objectModules,
    diagnostics: (records) => {
      exposed.push(...records)
    },
  })

/** Відмова виклику як `CommandError`; виняток — у пошук ключів. */
async function refusal(work: Promise<unknown>): Promise<CommandError> {
  try {
    await work
  } catch (error) {
    exposed.push(error)
    if (error instanceof CommandFailure) return error.error
    throw error
  }
  throw new Error("expected a CommandFailure")
}

const wire = (op: Operation) => {
  const mapped = operationToWire(catalogIndex(env.catalog.objects), op)
  if (!mapped.ok) throw new Error(`unmapped: ${op.action}`)
  return mapped.value
}

/** Пакет обробником конверта — форма передачі, яку бачить клієнт. */
async function viaHandler(
  commands: CommandRuntime,
  session: SessionClaims,
  batch: Operation[]
) {
  const handle = createDataHandler(commands, {
    diagnostics: (records) => {
      exposed.push(...records)
    },
  })
  const kernels = Object.fromEntries(
    env.catalog.objects.map((o) => [o.id, o.kernelHash])
  )
  return handle(
    session,
    {
      subject: session.sub,
      request: { type: "run", batch: batch.map(wire), kernels },
    },
    HTTP
  )
}

const issue = (principal: string): Operation => ({
  action: "issuePrincipalKey",
  object: USERS,
  id: principal,
})
const revoke = (principal: string, key?: string): Operation => ({
  action: "revokePrincipalKey",
  object: USERS,
  id: principal,
  ...(key === undefined ? {} : { key }),
})
const createTask = (org: string): Operation => ({
  action: "create",
  object: TASK,
  id: randomUUID(),
  values: { org, date: new Date().toISOString() },
})

/** Рядок видачі ключа з результату `run`. */
const keyRow = (row: Record<string, unknown> | null | undefined) =>
  row as { keyId: string; key: string; kind: string; expiresAt: string }

interface Registered {
  org: string
  founder: string
  member: string
  principal: string
  entry: { keyId: string; key: string }
}

/**
 * Творець кореня (людина з `fullAccess` нового скоупу) реєструє зовнішню
 * систему одним пакетом: учасник, провізія принципала, призначення
 * `TaskWriter` і ключ входу. Корінь — попередньою командою: його id генерує
 * T3, тож пакет на нього не послався б.
 */
async function register(
  commands: CommandRuntime,
  kind: "machine" | "system" = "machine"
): Promise<Registered & { response: unknown }> {
  const founder = await user(env)
  const organization = objectOf(env, {
    kind: "Catalog",
    name: "Organization",
  })
  const created = await commands.run(sessionOf(founder), createOrganization())
  const org = created.operations[0]!.row![organization.keyName] as string
  const member = randomUUID()
  const principal = randomUUID()
  const batch: Operation[] = [
    {
      action: "create",
      object: MEMBER,
      id: member,
      values: { description: "Member", org },
    },
    {
      action: "provisionPrincipal",
      object: MEMBER,
      id: member,
      user: principal,
      kind,
      description: "Robot",
    },
    {
      action: "create",
      object: ASSIGNMENTS,
      id: randomUUID(),
      values: { org, subject: member, archetype: TASK_WRITER_ID },
    },
    ...(kind === "machine" ? [issue(principal)] : []),
  ]
  const response = await viaHandler(commands, sessionOf(founder), batch)
  expect(response.ok).toBe(true)
  const { operations } = (
    response as { value: { operations: { row: unknown }[] } }
  ).value
  const entry =
    kind === "machine"
      ? keyRow(operations[3]!.row as Record<string, unknown>)
      : { keyId: "", key: "" }
  if (entry.key !== "") remember(entry.key)
  return { org, founder, member, principal, entry, response }
}

/** Ключ, який актор видає принципалу окремою командою. */
async function issued(
  commands: CommandRuntime,
  session: SessionClaims,
  principal: string
) {
  const result = await commands.run(session, issue(principal))
  const row = keyRow(result.operations[0]!.row)
  remember(row.key)
  return row
}

/** Вхід із запам'ятованим постійним ключем. */
async function enroll(commands: CommandRuntime, entryKey: string) {
  const enrolled = await commands.principalEnroll(entryKey)
  remember(enrolled.key)
  return enrolled
}

/** Власник позначає користувача недійсним (довідник прав — у режимі обслуговування). */
const invalidate = (id: string) =>
  seedUnderMaintenance(env.owner, async () => {
    await env.owner.query(
      "UPDATE public.users SET invalid = true WHERE id = $1",
      [id]
    )
  })

/** Власник старить ключ: строк уже минув (мінімальний строк — година). */
const expire = (keyId: string) =>
  committed(env.owner, async () => {
    await env.owner.query(
      "UPDATE simetra.principal_keys SET expires_at = now() - interval '1 second' WHERE id = $1",
      [keyId]
    )
  })

const UNAUTHENTICATED: CommandError = { code: "command.unauthenticated" }
const INVALID_KEY: CommandError = { code: "principal.invalid-key" }
// Відмови методів запису несуть долю (спека журналу «Сервер» §5.3): до бази чи
// за контрактом після коміту — `not_applied`.
const WRITE_UNAUTHENTICATED: CommandError = {
  ...UNAUTHENTICATED,
  fate: "not_applied",
}
const WRITE_INVALID_KEY: CommandError = { ...INVALID_KEY, fate: "not_applied" }
const NO_RIGHT: CommandError = { code: "command.forbidden", reason: "no-right" }
const REVOKE_NO_RIGHT: CommandError = {
  ...NO_RIGHT,
  operation: "revokePrincipalKey",
  fate: "not_applied",
}

describe("principal keys through the runtime", () => {
  it("registers in one transaction, enrolls and runs in the principal's scope only", async () => {
    const recorded = recordingDatabase(fromPgPool(env.direct))
    const commands = await runtime(env, recorded.database, {
      diagnostics: (records) => {
        exposed.push(...records)
      },
    })
    const before = recorded.statements.length
    const reg = await register(commands)
    // Корінь і пакет — дві транзакції: пакет реєстрації — рівно одна.
    const begins = recorded.statements
      .slice(before)
      .filter((s) => s.text.startsWith("BEGIN"))
    expect(begins).toHaveLength(2)
    expect(KEY_FORM.test(reg.entry.key)).toBe(true)
    expect(hidden(reg.response)).toEqual({
      ok: true,
      value: {
        operations: [
          {
            row: expect.objectContaining({ id: reg.member }),
            previousVersion: null,
            writtenVersion: expect.any(Number),
          },
          {
            row: expect.objectContaining({
              id: reg.member,
              user_id: reg.principal,
            }),
            previousVersion: null,
            writtenVersion: null,
          },
          {
            row: expect.any(Object),
            previousVersion: null,
            writtenVersion: expect.any(Number),
          },
          {
            row: {
              keyId: expect.any(String),
              key: label(reg.entry.key),
              kind: "entry",
              expiresAt: expect.any(String),
            },
            previousVersion: null,
            writtenVersion: null,
          },
        ],
        changes: expect.any(Array),
        epoch: expect.any(String),
      },
      serverHash: hidden(env.catalog.snapshotHash),
      requestId: expect.any(String),
    })

    const enrolled = await enroll(commands, reg.entry.key)
    const claims = machineClaims(reg.principal, sha256(enrolled.key))
    expect(KEY_FORM.test(enrolled.key)).toBe(true)
    expect(hidden(enrolled)).toEqual({
      keyId: expect.any(String),
      key: label(enrolled.key),
      expiresAt: expect.any(String),
      claims: hidden(claims),
    })
    expect(hidden(await commands.principalSession(enrolled.key))).toEqual(
      hidden(claims)
    )

    // `run` у скоупі принципала: автор — принципал; задачу чужої
    // організації він не бачить.
    const task = objectOf(env, TASK)
    const own = await commands.run(claims, createTask(reg.org))
    expect(own.operations[0]!.row!.createdBy).toBe(reg.principal)
    const foreign = await commands.run(
      sessionOf(env.users.otherWriter!),
      createTask(env.users.otherOrg!)
    )
    const listed = await commands.read(claims, { object: TASK, limit: 100 })
    const ids = listed.rows.map((r) => r[task.keyName])
    expect(ids).toContain(own.operations[0]!.row![task.keyName])
    expect(ids).not.toContain(foreign.operations[0]!.row![task.keyName])
    expect(
      await refusal(commands.run(claims, createTask(env.users.otherOrg!)))
    ).toMatchObject({ code: "command.forbidden" })

    // Журнал ключів без хешу: ключ входу спожито принципалом, постійний —
    // від видавця ключа входу.
    const log = await commands.principalKeys(
      sessionOf(reg.founder),
      reg.principal
    )
    expect(log).toEqual([
      {
        id: reg.entry.keyId,
        kind: "entry",
        issuedBy: reg.founder,
        entryKeyId: null,
        issuedAt: expect.any(String),
        expiresAt: expect.any(String),
        revokedBy: reg.principal,
        revokedAt: expect.any(String),
      },
      {
        id: enrolled.keyId,
        kind: "permanent",
        issuedBy: reg.founder,
        entryKeyId: reg.entry.keyId,
        issuedAt: expect.any(String),
        expiresAt: enrolled.expiresAt,
        revokedBy: null,
        revokedAt: null,
      },
    ])
    expect(await commands.principalKeys(claims, reg.principal)).toEqual(log)
    expect(
      await refusal(
        commands.principalKeys(sessionOf(env.users.stranger!), reg.principal)
      )
    ).toEqual(NO_RIGHT)
  }, 120_000)

  it("self-issues within the limit of two, refuses to revoke its own session key, revokes the other one", async () => {
    const commands = await rt()
    const reg = await register(commands)
    const first = await enroll(commands, reg.entry.key)
    const claims = first.claims
    const second = await issued(commands, claims, reg.principal)
    expect(second.kind).toBe("permanent")
    const secondClaims = await commands.principalSession(second.key)
    expect(
      await refusal(commands.run(claims, issue(reg.principal)))
    ).toMatchObject({ code: "principal.key-limit" })

    for (const op of [
      revoke(reg.principal, first.keyId),
      revoke(reg.principal),
    ])
      expect(await refusal(commands.run(claims, op))).toEqual({
        fate: "not_applied",
        code: "principal.own-session-key",
        object: USERS,
        operation: "revokePrincipalKey",
      })
    // Чужий `keyId` — живий ключ іншого принципала: `no-right`, і той ключ
    // лишається живим.
    const other = await register(commands)
    const otherKey = await enroll(commands, other.entry.key)
    expect(
      await refusal(commands.run(claims, revoke(reg.principal, otherKey.keyId)))
    ).toEqual(REVOKE_NO_RIGHT)
    await commands.run(otherKey.claims, createTask(other.org))

    const done = await commands.run(claims, revoke(reg.principal, second.keyId))
    expect(done.operations.map(({ row }) => row)).toEqual([null])
    expect(done.changes).toEqual([])
    // Відкликаний ключ сесії не дає — наступний `run` відмовлено.
    expect(await refusal(commands.principalSession(second.key))).toEqual(
      INVALID_KEY
    )
    expect(
      await refusal(commands.run(secondClaims, createTask(reg.org)))
    ).toEqual(WRITE_UNAUTHENTICATED)

    // Інший актор із `fullAccess` рівня відкликає всі ключі.
    await commands.run(sessionOf(reg.founder), revoke(reg.principal))
    expect(await refusal(commands.run(claims, createTask(reg.org)))).toEqual(
      WRITE_UNAUTHENTICATED
    )
  }, 120_000)

  it("a new entry key revokes the previous one; an entry key is no session; expired and consumed entry keys are invalid", async () => {
    const commands = await rt()
    const reg = await register(commands)
    // Видача носієм `fullAccess` окремою транзакцією без інших записів.
    const next = await issued(commands, sessionOf(reg.founder), reg.principal)
    expect(next.kind).toBe("entry")
    expect(await refusal(commands.principalEnroll(reg.entry.key))).toEqual(
      WRITE_INVALID_KEY
    )
    expect(await refusal(commands.principalSession(next.key))).toEqual(
      INVALID_KEY
    )
    // Claims з хешем ключа входу сесії не дають.
    expect(
      await refusal(
        commands.run(
          machineClaims(reg.principal, sha256(next.key)),
          createTask(reg.org)
        )
      )
    ).toEqual(WRITE_UNAUTHENTICATED)

    // Хеш, якого немає в жодному рядку ключів.
    expect(
      await refusal(
        commands.run(
          machineClaims(reg.principal, sha256(randomUUID())),
          createTask(reg.org)
        )
      )
    ).toEqual(WRITE_UNAUTHENTICATED)

    const enrolled = await enroll(commands, next.key)
    expect(await refusal(commands.principalEnroll(next.key))).toEqual(
      WRITE_INVALID_KEY
    )

    const late = await issued(commands, sessionOf(reg.founder), reg.principal)
    await expire(late.keyId)
    expect(await refusal(commands.principalEnroll(late.key))).toEqual(
      WRITE_INVALID_KEY
    )

    // Сплилий постійний ключ — наступний `run` відмовлено.
    await commands.run(enrolled.claims, createTask(reg.org))
    await expire(enrolled.keyId)
    expect(
      await refusal(commands.run(enrolled.claims, createTask(reg.org)))
    ).toEqual(WRITE_UNAUTHENTICATED)
  }, 120_000)

  // Перев'язка (спека ключів §5.3, крок 4): вхід принципала, що вже має
  // живі постійні ключі, відкликає їх усі — живий лише новий ключ, тож
  // підміна видна: законна система втрачає сесію.
  it("rebinds on enrollment: every live permanent key is revoked, only the new one lives", async () => {
    const commands = await rt()
    const reg = await register(commands)
    const first = await enroll(commands, reg.entry.key)
    const second = await issued(commands, first.claims, reg.principal)
    const entry = await issued(commands, sessionOf(reg.founder), reg.principal)
    const rebound = await enroll(commands, entry.key)

    for (const key of [first.key, second.key])
      expect(await refusal(commands.principalSession(key))).toEqual(INVALID_KEY)
    expect(
      await refusal(commands.run(first.claims, createTask(reg.org)))
    ).toEqual(WRITE_UNAUTHENTICATED)
    await commands.run(rebound.claims, createTask(reg.org))
    const live = (
      await commands.principalKeys(sessionOf(reg.founder), reg.principal)
    ).filter((k) => k.kind === "permanent" && k.revokedAt === null)
    expect(live).toEqual([
      expect.objectContaining({
        id: rebound.keyId,
        entryKeyId: entry.keyId,
        issuedBy: reg.founder,
      }),
    ])
  }, 120_000)

  // Видавця понижено між видачею й входом: вхід — `principal.invalid-key`,
  // і ключ входу спожито в зафіксованій транзакції — після відновлення
  // видавця той самий ключ не входить.
  it("an issuer demoted before enrollment: the entry key is consumed and stays consumed", async () => {
    const commands = await rt()
    const reg = await register(commands)
    const holder = await user(env)
    const holderMember = randomUUID()
    const assignment = randomUUID()
    const assign = async () => {
      await env.owner.query(
        "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
        [assignment, reg.org, holderMember, ORG_ADMIN_ID]
      )
    }
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        "INSERT INTO public.org_member (id, org_id, user_id) VALUES ($1, $2, $3)",
        [holderMember, reg.org, holder]
      )
      await assign()
    })
    const entry = await issued(commands, sessionOf(holder), reg.principal)
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        "DELETE FROM public.org_role_assignments WHERE id = $1",
        [assignment]
      )
    })
    // Відмова після коміту за контрактом методу — `not_applied` (журнал «Сервер» §5.3):
    // запитаного ефекту (постійного ключа) коміт не фіксує; побічна зміна —
    // спожитий ключ входу (нижче: після відновлення видавця він не входить).
    expect(await refusal(commands.principalEnroll(entry.key))).toEqual(
      WRITE_INVALID_KEY
    )
    expect(
      (
        await commands.principalKeys(sessionOf(reg.founder), reg.principal)
      ).filter((k) => k.kind === "permanent" && k.entryKeyId === entry.keyId)
    ).toEqual([])
    await seedUnderMaintenance(env.owner, assign)
    expect(await refusal(commands.principalEnroll(entry.key))).toEqual(
      WRITE_INVALID_KEY
    )
  }, 120_000)

  // Вид принципала судиться лише після суду актора (спека ключів §5.3);
  // недійсний користувач — `NULL` у кожній гілці (§5.4).
  it("kinds and validity: not-machine for a full-access holder, no-right for an actor without rights, unauthenticated for invalid users", async () => {
    const commands = await rt()
    const reg = await register(commands)
    const machine = await enroll(commands, reg.entry.key)
    const system = await register(commands, "system")
    const stranger = sessionOf(env.users.stranger!)

    expect(
      await refusal(
        commands.run(sessionOf(system.founder), issue(system.principal))
      )
    ).toEqual({
      fate: "not_applied",
      code: "principal.not-machine",
      object: USERS,
      operation: "issuePrincipalKey",
    })
    expect(
      await refusal(commands.run(stranger, issue(system.principal)))
    ).toMatchObject(NO_RIGHT)
    expect(
      await refusal(commands.run(stranger, issue(reg.principal)))
    ).toMatchObject(NO_RIGHT)

    // Сесія системного виконавця: вид судить база.
    const executor = await commands.systemSession(system.principal)
    expect(executor).toEqual({
      sub: system.principal,
      system: true,
      ...(ANONYMOUS === null ? {} : { [ANONYMOUS]: false }),
    })
    const created = await commands.run(executor, createTask(system.org))
    expect(created.operations[0]!.row!.createdBy).toBe(system.principal)
    for (const id of [reg.principal, reg.founder])
      expect(
        await refusal(
          commands.run(await commands.systemSession(id), createTask(reg.org))
        )
      ).toEqual(WRITE_UNAUTHENTICATED)

    // Недійсні: принципал, системний виконавець і людина.
    const human = await user(env)
    await commands.run(machine.claims, createTask(reg.org))
    for (const id of [reg.principal, system.principal, human])
      await invalidate(id)
    expect(
      await refusal(commands.run(sessionOf(reg.founder), issue(reg.principal)))
    ).toEqual({
      code: "principal.not-machine",
      object: USERS,
      operation: "issuePrincipalKey",
      fate: "not_applied",
    })
    for (const session of [machine.claims, executor, sessionOf(human)])
      expect(await refusal(commands.run(session, createTask(reg.org)))).toEqual(
        WRITE_UNAUTHENTICATED
      )
  }, 120_000)

  // Сесія з `act` ключів не видає, не відкликає й не
  // читає, а службові claims з `act` не проходять жодного входу — усе до
  // бази.
  it("refuses act before the database on every key entry", async () => {
    const commands = await rt()
    const reg = await register(commands)
    const machine = await enroll(commands, reg.entry.key)
    const recorded = recordingDatabase(fromPgPool(env.direct))
    const watched = await runtime(env, recorded.database, {
      diagnostics: (records) => {
        exposed.push(...records)
      },
    })
    const before = recorded.statements.length
    const agent = { ...sessionOf(reg.founder), act: { sub: "agent-1" } }
    for (const op of [issue(reg.principal), revoke(reg.principal)])
      expect(await refusal(watched.run(agent, op))).toEqual({
        fate: "not_applied",
        code: "command.forbidden",
        object: USERS,
        operation: op.action,
      })
    expect(await refusal(watched.principalKeys(agent, reg.principal))).toEqual({
      code: "command.forbidden",
    })
    const service = { ...machine.claims, act: { sub: "agent-1" } }
    expect(await refusal(watched.run(service, createTask(reg.org)))).toEqual(
      WRITE_UNAUTHENTICATED
    )
    expect(
      await refusal(watched.read(service, { object: TASK, limit: 1 }))
    ).toEqual(UNAUTHENTICATED)
    expect(
      await refusal(watched.principalKeys(service, reg.principal))
    ).toEqual(UNAUTHENTICATED)
    expect(hidden(recorded.statements.slice(before))).toEqual([])
  }, 120_000)

  // Ключ не йде в код хука — операція ключа в `ctx.run` відмовлена,
  // і команда відкочена разом із рядком хука.
  it("refuses a key operation in ctx.run with command.invalid", async () => {
    const reg = await register(await rt())
    const commands = await rt({
      "Document.Task": {
        async onWrite({ ctx }) {
          await ctx.run(issue(reg.principal) as never)
        },
      },
    })
    expect(
      await refusal(
        commands.run(
          sessionOf(env.users.otherWriter!),
          createTask(env.users.otherOrg!)
        )
      )
    ).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "action",
      pathKind: "structural",
      object: USERS,
    })
    expect(
      await commands.principalKeys(sessionOf(reg.founder), reg.principal)
    ).toHaveLength(1)
  }, 120_000)

  // Ключ, ключ входу й їхній `sha256` — ні в журналах, ні у
  // відмовах. Останнім: шукає в усьому, що зібрали кейси файлу.
  it("leaks no key into the logs or the refusals", () => {
    expect(keys.length).toBeGreaterThan(0)
    expect(exposed.length).toBeGreaterThan(0)
    expect(leaksSecret(inspect(exposed, { depth: 10 }), keys)).toBe(false)
  })
})
