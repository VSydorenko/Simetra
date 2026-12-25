import { createHash } from "node:crypto"
import { inspect } from "node:util"
import {
  RESPONSE_BUDGET_BYTES,
  dataResponseSchema,
  runtimeCatalogSchema,
  type CommandError,
  type Operation,
} from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  leaksSecret,
  type InvitationSecret,
} from "../../../test/db/invitation-secret"
import { agentWriteRefusal } from "../agent/write-refusal"
import { createDataHandler } from "../data-handler"
import { handlerRecorder } from "./handler-recorder"
import { hasActClaim } from "../transaction"
import type { RequestOrigin } from "../origin"
import { failureOf } from "./fake-database"
import {
  COMPANY,
  ID,
  client,
  invitationCatalog,
  invitedMember,
  rootCatalog,
} from "./fixtures"
import {
  BEGIN,
  CLIENT,
  COMMIT,
  EPOCH,
  OPEN,
  ORG_MEMBER,
  ROLE,
  ROLLBACK,
  commandClaims,
  context,
  create,
  createCall,
  session,
  setup,
  type Override,
} from "./harness"

/**
 * Запрошення в T3 (спека запрошень §4, §5, §7): окрема фаза видачі, відмови
 * до бази й мапінг відповідей прийняття. Порт-фейк доводить порядок
 * операторів і те, що відмова не відкриває з'єднання; SQL судять DB-тести.
 */

const MEMBER = "77777777-7777-4777-8777-777777777777"
const SCOPE_KIND = "00000000-0000-4000-8000-0000000000aa"
const BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 3))
// Секрет, який дасть генератор зі зафіксованими байтами, і його хеш — як їх
// рахує допоміжний модуль DB-тестів (`sha256` тексту).
const SECRET: InvitationSecret = {
  bytes: BYTES,
  text: BYTES.toString("base64url"),
  hash: createHash("sha256").update(BYTES.toString("base64url")).digest(),
}
const HASH = SECRET.hash.toString("hex")
const EXPIRES = "2026-12-04T10:00:00+00:00"
const SAME_ORIGIN: RequestOrigin = {
  secFetchSite: "same-origin",
  origin: "https://app.example",
  expectedOrigin: "https://app.example",
}
const agentSession = { ...session, act: { sub: "agent-1" } }

const issue = {
  action: "issueInvitation",
  object: ORG_MEMBER,
  id: MEMBER,
} satisfies Operation
const issueCall = {
  text: `SELECT "public"."org_member_invitation_issue"($1::uuid, pg_catalog.decode($2, 'hex')) AS r`,
  params: [MEMBER, HASH],
}
const acceptCall = (hash = HASH) => ({
  text: `SELECT "simetra"."invitation_accept"(pg_catalog.decode($1, 'hex'))::text AS r`,
  params: [hash],
})

/** Генератор секрету дає зафіксовані байти: секрет відомий і на шляхах відмови. */
function fixedSecret() {
  return vi
    .spyOn(globalThis.crypto, "getRandomValues")
    .mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      new Uint8Array(array!.buffer).set(BYTES)
      return array
    })
}

const issued: Override = (text) =>
  text.includes("invitation_issue")
    ? { rows: [{ r: JSON.stringify({ expiresAt: EXPIRES }) }] }
    : undefined

const setupInvitations = (
  override: Override = () => undefined,
  options: Parameters<typeof setup>[1] = {}
) =>
  setup((text, params) => override(text, params) ?? issued(text, params), {
    catalog: invitationCatalog,
    ...options,
  })

/** Усе, що бачить викликач і журнал: текст помилки й записи журналу. */
const exposed = (error: unknown, log: ReturnType<typeof vi.fn>) =>
  [inspect(error, { depth: 10 }), inspect(log.mock.calls, { depth: 10 })].join(
    "\n"
  )

afterEach(() => {
  vi.restoreAllMocks()
})

describe("the issue phase", () => {
  it("returns the secret as the issue row, sends only its hash, records no change and no signal", async () => {
    fixedSecret()
    const beforeWrite = vi.fn(({ draft }) => draft)
    const onWrite = vi.fn()
    const { db, runtime } = await setupInvitations(undefined, {
      // Поріг 1: звичайна сигнальна фаза одразу ставила б режим злиття.
      signalMergeThreshold: 1,
      objectModules: { "Catalog.OrgMember": { beforeWrite, onWrite } },
    })
    const result = await runtime.run(session, [issue])
    expect(result.operations.map(({ row }) => row)).toEqual([
      { secret: SECRET.text, expiresAt: EXPIRES },
    ])
    expect(result.changes).toEqual([])
    expect(db.calls).toEqual([
      ...OPEN,
      context("update", "org_member", MEMBER),
      issueCall,
      EPOCH,
      COMMIT,
      { release: false },
    ])
    expect(beforeWrite).not.toHaveBeenCalled()
    expect(onWrite).not.toHaveBeenCalled()
  })

  it("runs in one batch with a catalog phase: the issue row at its position", async () => {
    fixedSecret()
    const { db, runtime } = await setupInvitations()
    const result = await runtime.run(session, [create, issue])
    expect(result.operations[1]!.row).toEqual({
      secret: SECRET.text,
      expiresAt: EXPIRES,
    })
    expect(result.changes.map((c) => c.object)).toEqual([CLIENT])
    expect(db.calls).toEqual([
      ...OPEN,
      context("create", "client", ID),
      createCall,
      context("update", "org_member", MEMBER),
      issueCall,
      EPOCH,
      COMMIT,
      { release: false },
    ])
  })

  it("a new secret on every issue", async () => {
    const { runtime } = await setupInvitations()
    const [a, b] = await Promise.all([
      runtime.run(session, issue),
      runtime.run(session, issue),
    ])
    expect(a.operations[0]!.row!.secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a.operations[0]!.row!.secret).not.toBe(b.operations[0]!.row!.secret)
  })

  // Спека запрошень §4, крок 2 (T3): секрет ліг би в контекст агента.
  it.each([
    ["an act with a user", agentSession],
    // Правило SQL — ключ `act`, а не його форма.
    ["an act without sub", { ...session, act: {} }],
  ])("refuses %s before the database", async (_, claims) => {
    const { db, runtime } = await setupInvitations()
    expect(
      await failureOf(runtime.run(claims as typeof session, [create, issue]))
    ).toEqual({
      fate: "not_applied",
      code: "command.forbidden",
      object: ORG_MEMBER,
      operation: "issueInvitation",
    })
    expect(db.calls).toEqual([])
  })

  // Хук — довірений код (`docs/architecture/rights.md` «Політики запису й ядро
  // команди»): у сесії без `act` він може видати запрошення через `ctx.run`;
  // секрет — у рядку його фази й ніде більше: ні в журналі рантайму, ні в
  // результаті чи `changes` пакета.
  it("ctx.run of an issue in a session without act: the secret reaches only the hook", async () => {
    fixedSecret()
    const seen: unknown[] = []
    const { runtime, log } = await setupInvitations(undefined, {
      objectModules: {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            seen.push(await ctx.run(issue))
            return draft
          },
        },
      },
    })
    const result = await runtime.run(session, create)
    expect(seen).toEqual([{ secret: SECRET.text, expiresAt: EXPIRES }])
    expect(result.changes.map((c) => c.object)).toEqual([CLIENT])
    expect(
      leaksSecret(
        [
          inspect(result, { depth: 10 }),
          inspect(log.mock.calls, { depth: 10 }),
        ].join("\n"),
        [SECRET]
      )
    ).toBe(false)
  })

  it("refuses ctx.run of an issue in a session with act before the issue core", async () => {
    const { db, runtime } = await setupInvitations(undefined, {
      objectModules: {
        "Catalog.Client": {
          async beforeWrite({ ctx, draft }) {
            await ctx.run(issue)
            return draft
          },
        },
      },
    })
    expect(await failureOf(runtime.run(agentSession, create))).toEqual({
      fate: "not_applied",
      code: "command.forbidden",
      object: ORG_MEMBER,
      operation: "issueInvitation",
    })
    expect(
      db.calls.some((c) => "text" in c && c.text.includes("invitation_issue"))
    ).toBe(false)
  })

  it("maps invitation.not-pending of the core to its code on the member object", async () => {
    const { runtime } = await setupInvitations((text) =>
      text.includes("invitation_issue")
        ? {
            error: Object.assign(new Error("invitation.not-pending"), {
              code: "P0001",
            }),
          }
        : undefined
    )
    expect(await failureOf(runtime.run(session, issue))).toEqual({
      fate: "not_applied",
      code: "invitation.not-pending",
      object: ORG_MEMBER,
      operation: "issueInvitation",
    })
  })

  // Спека запрошень §10, «Секрет»: відповідь ядра не тієї форми — аномалія; ні текст помилки, ні
  // журнал не несуть секрету чи його хешу.
  it("a core answer of the wrong shape is command.internal without the secret", async () => {
    fixedSecret()
    const { runtime, log } = await setupInvitations((text) =>
      text.includes("invitation_issue")
        ? { rows: [{ r: JSON.stringify({ expires: EXPIRES }) }] }
        : undefined
    )
    let thrown: unknown
    try {
      await runtime.run(session, [create, issue])
    } catch (error) {
      thrown = error
    }
    expect((thrown as { error?: CommandError }).error).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(log).toHaveBeenCalled()
    expect(leaksSecret(exposed(thrown, log), [SECRET])).toBe(false)
  })

  it("an issue on an object without the issue core is command.invalid", async () => {
    const { db, runtime } = await setup(undefined, { catalog: rootCatalog })
    expect(await failureOf(runtime.run(session, issue))).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      path: "action",
      pathKind: "structural",
      object: ORG_MEMBER,
    })
    expect(db.calls).toEqual([])
  })
})

// Спека запрошень §4, крок 5: рядок видачі доходить через обробник конверта цілим і на своїй
// позиції, навіть коли рядок каталогу того самого пакета не вміщається.
describe("the issue row through the data handler", () => {
  const catalog = runtimeCatalogSchema.parse({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "hash-1",
    invitations: true,
    objects: [client, invitedMember],
  })

  const CONTEXT = { requestId: "invitations-request-1" }

  it("a mixed batch over the budget: the catalog row cut, the issue row whole", async () => {
    fixedSecret()
    const big = "x".repeat(RESPONSE_BUDGET_BYTES)
    const { runtime } = await setup(
      (text, params) =>
        text.includes("client_save")
          ? {
              rows: [
                {
                  r: JSON.stringify({
                    id: ID,
                    version: 1,
                    code: "A",
                    company_id: COMPANY,
                    extra: { big },
                  }),
                },
              ],
            }
          : issued(text, params),
      { catalog }
    )
    const log = handlerRecorder()
    const handle = createDataHandler(runtime, { diagnostics: log.diagnostics })
    const response = await handle(
      session,
      {
        subject: session.sub,
        request: {
          type: "run",
          batch: [
            {
              action: "create",
              object: client.id,
              id: ID,
              values: { code: "A", company_id: COMPANY },
            },
            { action: "issueInvitation", object: invitedMember.id, id: MEMBER },
          ],
          kernels: {
            [client.id]: client.kernelHash,
            [invitedMember.id]: invitedMember.kernelHash,
          },
        },
      },
      SAME_ORIGIN,
      CONTEXT
    )
    expect(log.causes()).toHaveLength(0)
    expect(dataResponseSchema.parse(response)).toStrictEqual(response)
    expect(response).toEqual({
      requestId: CONTEXT.requestId,
      ok: true,
      value: {
        operations: [
          {
            row: { id: ID, version: expect.anything() },
            previousVersion: null,
            writtenVersion: expect.any(Number),
          },
          {
            row: { secret: SECRET.text, expiresAt: EXPIRES },
            previousVersion: null,
            writtenVersion: null,
          },
        ],
        changes: [
          expect.objectContaining({ object: client.id, operation: "create" }),
        ],
        epoch: expect.any(String),
      },
      serverHash: "hash-1",
    })
  })
})

// Ознаку `act` спроба рахує поза `try`: нерозбірні claims не кидають, а
// забороняють видачу (fail-closed).
describe("hasActClaim", () => {
  it.each<[string, string | undefined, boolean]>([
    ["claims without act", JSON.stringify(session), false],
    ["claims with act", JSON.stringify(agentSession), true],
    ["an act of any form", JSON.stringify({ ...session, act: null }), true],
    ["claims that are not an object", JSON.stringify("x"), false],
    ["no claims text", undefined, true],
  ])("%s", (_, claims, expected) => {
    expect(hasActClaim(claims)).toBe(expected)
  })
})

// Спека запрошень §4, крок 2: запобіжник запису агента судить видачу як запис прав, хоча
// контекст її ядра — `update`, а не `administerRights`.
describe("agentWriteRefusal and issueInvitation", () => {
  it("the member catalog carries no administerRights context", () => {
    const member = invitationCatalog.objects.find(
      (o) => o.name === ORG_MEMBER.name
    )!
    expect(
      Object.values(member.operations ?? {}).map((t) => t.context)
    ).not.toContain("administerRights")
  })

  it.each<[string, boolean, ReturnType<typeof agentWriteRefusal>]>([
    ["without rightsWrite", false, { object: ORG_MEMBER }],
    ["with rightsWrite", true, undefined],
  ])("%s", (_, rightsWrite, expected) => {
    expect(
      agentWriteRefusal(
        invitationCatalog,
        [
          {
            action: "update",
            object: CLIENT,
            id: ID,
            expectedVersion: 1,
            values: { code: "A", company: COMPANY },
          },
          issue,
        ],
        { rightsWrite }
      )
    ).toEqual(expected)
  })
})

const answered =
  (answer: unknown): Override =>
  (text) =>
    text.includes("invitation_accept")
      ? { rows: [{ r: JSON.stringify(answer) }] }
      : undefined

const ACCEPTED = {
  outcome: "accepted",
  scopeKind: SCOPE_KIND,
  scope: COMPANY,
  member: MEMBER,
}

describe("acceptInvitation", () => {
  const accepted = [
    { connect: true },
    BEGIN,
    commandClaims(),
    ROLE,
    acceptCall(),
    COMMIT,
    { release: false },
  ]

  it("calls the function first in its own transaction and commits", async () => {
    const { db, runtime } = await setupInvitations(answered(ACCEPTED))
    expect(
      await runtime.acceptInvitation(session, SECRET.text, SAME_ORIGIN)
    ).toEqual({ scopeKind: SCOPE_KIND, scope: COMPANY, member: MEMBER })
    expect(db.calls).toEqual(accepted)
  })

  // Відмови кроків 1–6 фіксуються: рядок `failed` і лік спроб — у транзакції.
  it.each<[string, unknown, CommandError]>([
    [
      "unknown",
      { outcome: "failed", reason: "unknown" },
      { code: "invitation.invalid" },
    ],
    [
      "expired",
      { outcome: "failed", reason: "expired" },
      { code: "invitation.invalid" },
    ],
    [
      "member-gone",
      { outcome: "failed", reason: "member-gone" },
      { code: "invitation.invalid" },
    ],
    [
      "changed",
      { outcome: "failed", reason: "changed" },
      { code: "invitation.invalid" },
    ],
    [
      "issuer",
      { outcome: "failed", reason: "issuer" },
      { code: "invitation.invalid" },
    ],
    [
      "already-member",
      { outcome: "failed", reason: "already-member" },
      { code: "invitation.already-member" },
    ],
    [
      "actor",
      { outcome: "failed", reason: "actor" },
      { code: "command.forbidden" },
    ],
    [
      "rate-limited",
      { outcome: "rate-limited", reason: "rate-limited" },
      { code: "invitation.rate-limited" },
    ],
  ])("%s: committed, then mapped", async (_, answer, error) => {
    const { db, runtime } = await setupInvitations(answered(answer))
    // Відмова після коміту за контрактом методу: членства коміт не фіксує.
    expect(
      await failureOf(
        runtime.acceptInvitation(session, SECRET.text, SAME_ORIGIN)
      )
    ).toEqual({ ...error, fate: "not_applied" })
    expect(db.calls).toEqual(accepted)
  })

  it.each([
    ["an unknown reason", { outcome: "failed", reason: "nope" }],
    ["an extra field", { ...ACCEPTED, secret: "x" }],
  ])("%s rolls back as command.internal", async (_, answer) => {
    const { db, runtime, log } = await setupInvitations(answered(answer))
    expect(
      await failureOf(
        runtime.acceptInvitation(session, SECRET.text, SAME_ORIGIN)
      )
    ).toEqual({ fate: "not_applied", code: "command.internal" })
    expect(db.calls).toEqual([
      ...accepted.slice(0, 5),
      ROLLBACK,
      { release: false },
    ])
    expect(leaksSecret(inspect(log.mock.calls), [SECRET])).toBe(false)
  })

  // Спека запрошень §5: походження — першим, до бази, навіть за дійсних сесії й
  // секрету; `inProcess` прийняттю відмовлено.
  it.each<[string, RequestOrigin]>([
    ["a foreign origin", { ...SAME_ORIGIN, origin: "https://evil.example" }],
    [
      "a cross-site fetch",
      { ...SAME_ORIGIN, secFetchSite: "cross-site", origin: undefined },
    ],
    ["an in-process call", { inProcess: true }],
  ])("refuses %s before the database", async (_, origin) => {
    const { db, runtime } = await setupInvitations(answered(ACCEPTED))
    expect(
      await failureOf(runtime.acceptInvitation(session, SECRET.text, origin))
    ).toEqual({
      fate: "not_applied",
      code: "command.forbidden",
      reason: "origin",
    })
    expect(db.calls).toEqual([])
  })

  it.each<[string, Record<string, unknown>, string, CommandError]>([
    [
      "an anonymous session",
      { ...session, is_anonymous: true },
      SECRET.text,
      { code: "command.forbidden" },
    ],
    [
      "a session with act",
      agentSession,
      SECRET.text,
      { code: "command.forbidden" },
    ],
    [
      "a session without its anonymous claim",
      { sub: "user-1" },
      SECRET.text,
      { code: "command.forbidden" },
    ],
    // Спека §5: сесія без користувача — та сама відмова, що й анонімна.
    [
      "a session without sub",
      { role: "simetra_user", is_anonymous: false },
      SECRET.text,
      { code: "command.forbidden" },
    ],
    [
      "a short secret",
      session,
      SECRET.text.slice(1),
      { code: "invitation.invalid" },
    ],
    [
      "a secret outside base64url",
      session,
      `+${SECRET.text.slice(1)}`,
      { code: "invitation.invalid" },
    ],
  ])("refuses %s before the database", async (_, claims, secret, error) => {
    const { db, runtime } = await setupInvitations(answered(ACCEPTED))
    expect(
      await failureOf(
        runtime.acceptInvitation(claims as typeof session, secret, SAME_ORIGIN)
      )
    ).toEqual({ ...error, fate: "not_applied" })
    expect(db.calls).toEqual([])
  })

  // Спека запрошень §5: походження — першим. Кожна інша відмова до бази (каталог без
  // запрошень, анонім, коротка форма секрету) спрацювала б і без нього, тож
  // лише порядок дає `origin`.
  it.each<[string, RequestOrigin]>([
    ["a foreign origin", { ...SAME_ORIGIN, origin: "https://evil.example" }],
    ["an in-process call", { inProcess: true }],
  ])("%s is refused by origin before any other refusal", async (_, origin) => {
    const { db, runtime } = await setup(answered(ACCEPTED), {
      catalog: rootCatalog,
    })
    expect(
      await failureOf(
        runtime.acceptInvitation(
          { ...session, is_anonymous: true },
          "short",
          origin
        )
      )
    ).toEqual({
      fate: "not_applied",
      code: "command.forbidden",
      reason: "origin",
    })
    expect(db.calls).toEqual([])
  })

  // Повтор на серіалізації: спроба з відмовою відкочується разом зі своїм
  // рядком журналу, фіксується лише остання (спека §5, §6).
  it("retries a serialization failure: the first attempt rolls back, the second commits", async () => {
    let calls = 0
    const { db, runtime, log } = await setupInvitations((text) => {
      if (!text.includes("invitation_accept")) return undefined
      calls += 1
      return calls === 1
        ? {
            error: Object.assign(new Error("could not serialize access"), {
              code: "40001",
            }),
          }
        : answered({ outcome: "failed", reason: "unknown" })(text, [])
    })
    expect(
      await failureOf(
        runtime.acceptInvitation(session, SECRET.text, SAME_ORIGIN)
      )
    ).toEqual({ fate: "not_applied", code: "invitation.invalid" })
    expect(db.calls).toEqual([
      { connect: true },
      BEGIN,
      commandClaims(),
      ROLE,
      acceptCall(),
      ROLLBACK,
      { release: false },
      { connect: true },
      BEGIN,
      commandClaims(),
      ROLE,
      acceptCall(),
      COMMIT,
      { release: false },
    ])
    expect(leaksSecret(inspect(log.mock.calls, { depth: 10 }), [SECRET])).toBe(
      false
    )
  })

  it("a catalog without invitations is command.invalid", async () => {
    const { db, runtime } = await setup(answered(ACCEPTED), {
      catalog: rootCatalog,
    })
    expect(
      await failureOf(
        runtime.acceptInvitation(session, SECRET.text, SAME_ORIGIN)
      )
    ).toEqual({ fate: "not_applied", code: "command.invalid" })
    expect(db.calls).toEqual([])
  })
})

describe("workspaces", () => {
  it("refuses a foreign origin before the database", async () => {
    const { db, runtime } = await setupInvitations()
    expect(
      await failureOf(
        runtime.workspaces(session, {
          ...SAME_ORIGIN,
          origin: "https://evil.example",
        })
      )
    ).toEqual({ code: "command.forbidden", reason: "origin" })
    expect(db.calls).toEqual([])
  })

  it("an anonymous session has none, without the database", async () => {
    const { db, runtime } = await setupInvitations()
    expect(
      await runtime.workspaces(
        { ...session, is_anonymous: true },
        { inProcess: true }
      )
    ).toEqual([])
    expect(db.calls).toEqual([])
  })

  // Робочі простори — членство, а не запрошення: каталог без запрошень
  // читає ті самі «мої скоупи».
  it("a catalog without invitations reads the user's scopes", async () => {
    const kind = "00000000-0000-4000-8000-0000000000f1"
    const scope = "00000000-0000-4000-8000-0000000000f2"
    const member = "00000000-0000-4000-8000-0000000000f3"
    const { db, runtime } = await setup(
      (text) =>
        text.includes("rights_my_scopes")
          ? { rows: [{ scope_kind: kind, scope, member }] }
          : undefined,
      { catalog: rootCatalog }
    )
    expect(await runtime.workspaces(session, { inProcess: true })).toEqual([
      { scopeKind: kind, scope, member, root: null },
    ])
    expect(
      db.calls.some((c) => "text" in c && c.text.includes("rights_my_scopes"))
    ).toBe(true)
  })
})
