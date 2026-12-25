import { createHash } from "node:crypto"
import { inspect } from "node:util"
import {
  runtimeCatalogSchema,
  type CommandError,
  type HookContext,
  type Operation,
  type RuntimeCatalog,
  sessionClaimsSchema,
  type SessionClaims,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { describeObject, summarizeObject } from "../agent/describe"
import { agentWriteRefusal } from "../agent/write-refusal"
import { inChain } from "../batch-version"
import { createDataHandler } from "../data-handler"
import { handlerRecorder, viewKeeping } from "./handler-recorder"
import type { RequestOrigin } from "../origin"
import { failureOf } from "./fake-database"
import { fullSink } from "./diagnostics-support"
import { ID, commandObject, rootCatalog } from "./fixtures"
import {
  BEGIN,
  COMMIT,
  EPOCH,
  HARNESS_EPOCH,
  OPEN,
  ROLE,
  USER,
  commandClaims,
  context,
  create,
  readSetup,
  session,
  setup,
  type Override,
} from "./harness"

// Часу немає, доки тест його не просуне: `statement_timeout` налаштування —
// залишок бюджету, і пауза машини інакше міняла б параметр у точному переліку
// операторів.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] })
})
afterEach(() => {
  vi.useRealTimers()
})

/**
 * Операції ключів принципала в T3 (спека ключів §5.3): агент їх не бачить і
 * не виконує, а версій рядка вони не звіряють.
 */

// Ключ і його `sha256` не друкує й червоний прогін. Матчери
// порівнюють значення, де кожен ключ і хеш замінено міткою, однаковою для
// одного секрету; форму ключа судить окремий булевий вираз.
const KEY_FORM = /^smk_[A-Za-z0-9_-]{43}$/
const HASH_FORM = /^[0-9a-f]{64}$/
const labels = new Map<string, string>()
const hidden = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (_, v: unknown) => {
    if (typeof v !== "string" || !(KEY_FORM.test(v) || HASH_FORM.test(v)))
      return v
    if (!labels.has(v))
      labels.set(v, `<${KEY_FORM.test(v) ? "key" : "hash"}#${labels.size}>`)
    return labels.get(v)
  })
// Журнал рантайму цілим: `inspect` показує `message`, `cause` і `stack`
// помилки, яких `JSON.stringify` не бачить.
const logged = (log: { mock: { calls: unknown[][] } }) =>
  inspect(log.mock.calls, { depth: 10 })
const ANY_KEY = /smk_[A-Za-z0-9_-]{43}/
/** Параметр `n` оператора, що кличе `fn`: так тест бачить хеш, який пішов у базу. */
function paramOf(calls: readonly unknown[], fn: string, n: number): string {
  const call = calls.find(
    (c): c is { text: string; params: string[] } =>
      typeof c === "object" &&
      c !== null &&
      "text" in c &&
      typeof c.text === "string" &&
      c.text.includes(fn)
  )
  const value = call?.params[n]
  if (typeof value !== "string" || !HASH_FORM.test(value))
    throw new Error(`no hash parameter of ${fn}`)
  return value
}

const USERS_ID = "00000000-0000-4000-8000-000000000020"
const USERS = { kind: "Catalog" as const, name: "Users" }

// Контекст не `administerRights`: запобіжник мусить ловити операції явною
// гілкою, а не загальною за контекстом.
const target = (name: string, context: string) => ({
  function: { schema: "simetra", name },
  context,
})

/** «Користувачі» лише з операціями ключів. */
const users = commandObject({
  id: USERS_ID,
  name: "Users",
  table: "users",
  scopeKindId: undefined,
  scopeColumn: undefined,
  signal: false,
  operations: {
    issuePrincipalKey: target("principal_key_put", "issuePrincipalKey"),
    revokePrincipalKey: target("principal_key_revoke", "revokePrincipalKey"),
  },
})
const keysCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...rootCatalog,
  objects: [...rootCatalog.objects, users],
})

/** Той самий каталог без `principals`: «Користувачі» без операцій ключів. */
const withoutKeys: RuntimeCatalog = runtimeCatalogSchema.parse({
  ...rootCatalog,
  objects: [
    ...rootCatalog.objects,
    commandObject({
      id: USERS_ID,
      name: "Users",
      table: "users",
      scopeKindId: undefined,
      scopeColumn: undefined,
      signal: false,
    }),
  ],
})

const issue = {
  action: "issuePrincipalKey",
  object: USERS,
  id: ID,
} satisfies Operation
const revoke = {
  action: "revokePrincipalKey",
  object: USERS,
  id: ID,
} satisfies Operation

describe("the agent and principal keys", () => {
  it("the key operations carry no administerRights context", () => {
    expect(
      Object.values(users.operations ?? {}).map((t) => t.context)
    ).not.toContain("administerRights")
  })

  it.each<[string, Operation, boolean, ReturnType<typeof agentWriteRefusal>]>([
    ["an issue without rightsWrite", issue, false, { object: USERS }],
    ["a revoke without rightsWrite", revoke, false, { object: USERS }],
    ["an issue with rightsWrite", issue, true, undefined],
    ["a revoke with rightsWrite", revoke, true, undefined],
  ])("%s", (_, op, rightsWrite, expected) => {
    expect(
      agentWriteRefusal(keysCatalog, [create, op], { rightsWrite })
    ).toEqual(expected)
  })

  it("leaves a batch without key operations to the other branches", () => {
    expect(
      agentWriteRefusal(keysCatalog, [create], { rightsWrite: false })
    ).toBeUndefined()
  })

  it("describe shows neither the operations nor their verb", () => {
    expect(describeObject(keysCatalog, users)).toMatchObject({
      operations: [],
      verbs: [],
    })
    expect(summarizeObject(users)).toMatchObject({ operations: [], verbs: [] })
  })
})

describe("key operations outside the version chain", () => {
  // Рядок «Користувачів» операції ключів не змінюють: версії немає.
  it.each(["issuePrincipalKey", "revokePrincipalKey"] as const)(
    "%s",
    (action) => {
      expect(inChain(action)).toBe(false)
    }
  )
})

describe("ctx.run and principal keys", () => {
  // Операції ключів — лише верхній рівень `run`; жодна сигнатура
  // `ctx.run` їх не приймає (тримає typecheck).
  it("accepts no key operation in either signature", () => {
    const typed = (ctx: HookContext) => {
      // @ts-expect-error — видачу хук не кличе: рядок ніс би ключ
      void ctx.run(issue)
      // @ts-expect-error — відкликання хук не кличе
      void ctx.run(revoke)
    }
    expect(typed).toBeTypeOf("function")
  })
})

// Службові claims з `act`, `pin`, анонімністю `true` чи
// обома службовими ключами відмовляє кожен вхід T3 до бази — і `run`, який
// схеми не судить. Порт-фейк доводить, що з'єднання не відкрито.
describe("service claims refused on every entry", () => {
  const KEY = "a".repeat(64)
  const PIN = "99999999-9999-4999-8999-999999999999"
  const machine = { sub: USER, principal_key: KEY, is_anonymous: false }
  const system = { sub: USER, system: true, is_anonymous: false }
  const refused: [string, Record<string, unknown>][] = [
    ["a machine session with act", { ...machine, act: { sub: "agent-1" } }],
    ["a machine session with pin", { ...machine, pin: PIN }],
    ["an anonymous machine session", { ...machine, is_anonymous: true }],
    ["a system session with act", { ...system, act: { sub: "agent-1" } }],
    ["a system session with pin", { ...system, pin: PIN }],
    ["an anonymous system session", { ...system, is_anonymous: "true" }],
    ["both service claims", { ...machine, system: true }],
  ]
  const asSession = (claims: Record<string, unknown>) =>
    claims as unknown as SessionClaims

  it.each(refused)(
    "run refuses %s with command.unauthenticated before the database",
    async (_, claims) => {
      const { db, runtime } = await setup()
      expect(await failureOf(runtime.run(asSession(claims), create))).toEqual({
        fate: "not_applied",
        code: "command.unauthenticated",
      })
      expect(db.calls).toEqual([])
    }
  )

  // Опора: та сама сесія без порушення доходить до бази — відмову дала не
  // форма сесії загалом.
  it.each([
    ["a machine session", machine],
    ["a system session", system],
  ])("run sends %s to the database", async (_, claims) => {
    const { db, runtime } = await setup()
    await runtime.run(asSession(claims), create)
    expect(db.calls[0]).toEqual({ connect: true })
  })

  it.each(refused.filter(([, c]) => c.is_anonymous === false))(
    "a read refuses %s with command.unauthenticated before the database",
    async (_, claims) => {
      const { db, runtime } = await setup()
      expect(
        await failureOf(
          runtime.read(asSession(claims), {
            object: { kind: "Catalog", name: "Client" },
            id: ID,
          })
        )
      ).toEqual({ code: "command.unauthenticated" })
      expect(
        await failureOf(runtime.authorizeChannels(asSession(claims), []))
      ).toEqual({ code: "command.unauthenticated" })
      expect(db.calls).toEqual([])
    }
  )
})

// Рядок видачі ключа — з закритої множини рядків видачі; обробник
// конверта не пускає його через кодек «Користувачів», а рядок не тієї форми —
// дефект без ключа в журналі.
describe("the key issue row through the data handler", () => {
  const SAME_ORIGIN: RequestOrigin = {
    secFetchSite: "same-origin",
    origin: "https://app.example",
    expectedOrigin: "https://app.example",
  }
  const KEY = `smk_${"K".repeat(43)}`
  const issued = {
    keyId: "11111111-1111-4111-8111-111111111111",
    key: KEY,
    kind: "entry",
    expiresAt: "2026-12-14T10:00:00+00:00",
  }
  const request = {
    subject: session.sub,
    request: {
      type: "run",
      operation: { ...issue, object: users.id },
      kernels: { [users.id]: users.kernelHash },
    },
  }
  // Рантайм, що віддає рядок `row` без бази: обробник судить лише його.
  const CONTEXT = { requestId: "keys-request-1" }
  const handlerWith = async (row: Record<string, unknown>) => {
    const { runtime } = await setup(undefined, { catalog: keysCatalog })
    const log = handlerRecorder()
    const handle = createDataHandler(
      viewKeeping(runtime, {
        run: () =>
          Promise.resolve({
            operations: [{ row, previousVersion: null, writtenVersion: null }],
            changes: [],
            epoch: HARNESS_EPOCH,
          }),
      }),
      { diagnostics: log.diagnostics }
    )
    return { handle, log }
  }

  it("sends the issue row as it is, not as a row of the catalog", async () => {
    const { handle, log } = await handlerWith(issued)
    expect(await handle(session, request, SAME_ORIGIN, CONTEXT)).toEqual({
      requestId: CONTEXT.requestId,
      ok: true,
      value: {
        operations: [
          { row: issued, previousVersion: null, writtenVersion: null },
        ],
        changes: [],
        epoch: HARNESS_EPOCH,
      },
      serverHash: keysCatalog.snapshotHash,
    })
    expect(log.causes()).toHaveLength(0)
  })

  it("an issue row of a wrong shape is command.internal, the key kept out of the log", async () => {
    const { handle, log } = await handlerWith({ ...issued, kind: "other" })
    // Метод повернув значення: запис стоїть, тож доля — `applied`.
    expect(await handle(session, request, SAME_ORIGIN, CONTEXT)).toEqual({
      requestId: CONTEXT.requestId,
      ok: false,
      error: { code: "command.internal", fate: "applied" },
      serverHash: keysCatalog.snapshotHash,
    })
    // Журнал — лише опис дефекту: рядок несе ключ.
    expect(log.causes()).toEqual([
      expect.objectContaining({
        message: "issuePrincipalKey row of a wrong shape",
      }),
    ])
  })
})

// Фази ключів (спека ключів §5.3): видача — ключ генерує T3, у базу йде
// лише `sha256`, ключ — тільки в рядку результату; відкликання — позиція
// `null`. Ні набору змін, ні сигналу: рядка «Користувачів» вони не змінюють.
describe("the key phases", () => {
  const KEY_ID = "22222222-2222-4222-8222-222222222222"
  const OTHER_KEY = "33333333-3333-4333-8333-333333333333"
  const EXPIRES = "2026-12-15T10:00:00+00:00"
  const put =
    (kind = "entry"): Override =>
    (text) =>
      text.includes("principal_key_put")
        ? {
            rows: [
              {
                r: JSON.stringify({ keyId: KEY_ID, kind, expiresAt: EXPIRES }),
              },
            ],
          }
        : text.includes("principal_key_revoke")
          ? { rows: [{ r: "" }] }
          : undefined
  const sha256 = (text: string) =>
    createHash("sha256").update(text).digest("hex")
  const putCall = (hash: string) => ({
    text: `SELECT "simetra"."principal_key_put"($1::uuid, pg_catalog.decode($2, 'hex')) AS r`,
    params: [ID, hash],
  })

  it.each(["entry", "permanent"])(
    "issues a %s key: the database gets only its sha256, the row carries the key",
    async (kind) => {
      const { db, runtime, log } = await setup(put(kind), {
        catalog: keysCatalog,
      })
      const result = await runtime.run(session, issue)
      const row = result.operations[0]!.row as { key: string }
      expect(KEY_FORM.test(row.key)).toBe(true)
      expect(hidden(row)).toEqual(
        hidden({ keyId: KEY_ID, key: row.key, kind, expiresAt: EXPIRES })
      )
      expect(hidden(db.calls)).toEqual(
        hidden([
          ...OPEN,
          context("issuePrincipalKey", "users", ID),
          putCall(sha256(row.key)),
          EPOCH,
          COMMIT,
          { release: false },
        ])
      )
      expect(JSON.stringify(db.calls).includes(row.key)).toBe(false)
      expect(result.changes).toEqual([])
      expect(result.operations.map((o) => o.previousVersion)).toEqual([null])
      expect(result.operations.map((o) => o.writtenVersion)).toEqual([null])
      expect(log).not.toHaveBeenCalled()
    }
  )

  it("issues a new key on every call", async () => {
    const { runtime } = await setup(put(), { catalog: keysCatalog })
    const first = await runtime.run(session, issue)
    const second = await runtime.run(session, issue)
    expect(
      first.operations[0]!.row!.key === second.operations[0]!.row!.key
    ).toBe(false)
  })

  it("an issue answer of a wrong shape is command.internal, the key kept out of the log", async () => {
    const { db, runtime, log } = await setup(
      (text) =>
        text.includes("principal_key_put")
          ? { rows: [{ r: JSON.stringify({ keyId: KEY_ID }) }] }
          : undefined,
      { catalog: keysCatalog }
    )
    expect(await failureOf(runtime.run(session, issue))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    const text = logged(log)
    // Журнал видно: аномалія ядра в ньому є, а ключа й хешу — немає.
    expect(text.includes("does not match the catalog")).toBe(true)
    expect(ANY_KEY.test(text)).toBe(false)
    expect(text.includes(paramOf(db.calls, "principal_key_put", 1))).toBe(false)
  })

  it.each<[string, Operation, string | null]>([
    ["one key", { ...revoke, key: OTHER_KEY }, OTHER_KEY],
    ["every key", revoke, null],
  ])("revokes %s with a null row and no change", async (_, op, key) => {
    const { db, runtime } = await setup(put(), { catalog: keysCatalog })
    const result = await runtime.run(session, op)
    expect(result.operations.map(({ row }) => row)).toEqual([null])
    expect(result.changes).toEqual([])
    expect(db.calls).toContainEqual({
      text: `SELECT "simetra"."principal_key_revoke"($1::uuid, $2::uuid) AS r`,
      params: [ID, key],
    })
  })

  it.each([
    ["principal.not-machine", issue],
    ["principal.key-limit", issue],
    ["principal.own-session-key", revoke],
  ] as const)(
    "maps %s of the function to its code on the Users object",
    async (code, op) => {
      const { runtime } = await setup(
        (text) =>
          text.includes("principal_key_")
            ? { error: Object.assign(new Error(code), { code: "P0001" }) }
            : undefined,
        { catalog: keysCatalog }
      )
      expect(await failureOf(runtime.run(session, op))).toEqual({
        fate: "not_applied",
        code,
        object: USERS,
        operation: op.action,
      })
    }
  )

  // Без операцій ключів у каталозі (без `principals`) — відмова до
  // бази, функцій ключів там немає.
  it.each([issue, revoke])(
    "$action without key operations in the catalog is command.invalid before the database",
    async (op) => {
      const { db, runtime } = await setup(undefined, {
        catalog: withoutKeys,
      })
      expect(await failureOf(runtime.run(session, op))).toEqual({
        fate: "not_applied",
        code: "command.invalid",
        path: "action",
        pathKind: "structural",
        object: USERS,
      })
      expect(db.calls).toEqual([])
    }
  )
})

// Сесія з `act` ключів не видає й не відкликає — відмова до бази.
describe("key operations in a session with act", () => {
  const agentSession = { ...session, act: { sub: "agent-1" } }
  it.each([issue, revoke])(
    "$action is command.forbidden before the database",
    async (op) => {
      const { db, runtime } = await setup(undefined, { catalog: keysCatalog })
      expect(await failureOf(runtime.run(agentSession, [create, op]))).toEqual({
        fate: "not_applied",
        code: "command.forbidden",
        object: USERS,
        operation: op.action,
      })
      expect(db.calls).toEqual([])
    }
  )
})

// Операції ключів — лише верхній рівень `run`; `ctx.run` хука
// відмовляє `command.invalid` до функції ключів, і команда відкочується.
describe("a key operation in ctx.run", () => {
  it.each([issue, revoke])(
    "$action is command.invalid before the key function",
    async (op) => {
      const { db, runtime } = await setup(undefined, {
        catalog: keysCatalog,
        objectModules: {
          "Catalog.Client": {
            async beforeWrite({ ctx, draft }) {
              await ctx.run(op as never)
              return draft
            },
          },
        },
      })
      expect(await failureOf(runtime.run(session, create))).toEqual({
        fate: "not_applied",
        code: "command.invalid",
        path: "action",
        pathKind: "structural",
        object: USERS,
      })
      expect(
        db.calls.some((c) => "text" in c && c.text.includes("principal_key_"))
      ).toBe(false)
    }
  )
})

// Методи ключів (спека ключів §5.3, §5.4): форма ключа й доступність — до
// бази; вхід фіксує будь-яку відповідь функції; ключ не йде ні в оператори,
// крім свого хешу, ні в журнал.
describe("the key methods", () => {
  const ENTRY = `smk_${"E".repeat(43)}`
  const KEY_ID = "22222222-2222-4222-8222-222222222222"
  const EXPIRES = "2026-12-15T10:00:00+00:00"
  const READ_ONLY = {
    text: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
    params: [],
  }
  const sha256 = (text: string) =>
    createHash("sha256").update(text).digest("hex")
  // Claims без сесії: функції входу й сесії не судять актора.
  const noClaims = () => {
    const claims = commandClaims()
    return { ...claims, params: ["", ...claims.params.slice(1)] }
  }
  const enrolled =
    (r: string | null): Override =>
    (text) =>
      text.includes("principal_enroll") ? { rows: [{ r }] } : undefined
  const enrollCall = (key: string) => ({
    text: `SELECT "simetra"."principal_enroll"(pg_catalog.decode($1, 'hex'), pg_catalog.decode($2, 'hex')) AS r`,
    params: [sha256(ENTRY), sha256(key)],
  })
  const ANSWER = JSON.stringify({
    userId: USER,
    keyId: KEY_ID,
    expiresAt: EXPIRES,
  })

  it("enrolls: the entry key and the new key reach the database only as sha256", async () => {
    const { db, runtime, log } = await setup(enrolled(ANSWER), {
      catalog: keysCatalog,
    })
    const result = await runtime.principalEnroll(ENTRY)
    expect(KEY_FORM.test(result.key)).toBe(true)
    expect(result.key === ENTRY).toBe(false)
    expect(hidden(result)).toEqual(
      hidden({
        keyId: KEY_ID,
        key: result.key,
        expiresAt: EXPIRES,
        claims: {
          sub: USER,
          principal_key: sha256(result.key),
          is_anonymous: false,
        },
      })
    )
    expect(hidden(db.calls)).toEqual(
      hidden([
        { connect: true },
        BEGIN,
        noClaims(),
        ROLE,
        enrollCall(result.key),
        COMMIT,
        { release: false },
      ])
    )
    const sent = JSON.stringify(db.calls)
    expect(sent.includes(result.key) || sent.includes(ENTRY)).toBe(false)
    expect(log).not.toHaveBeenCalled()
  })

  // Ключ входу одноразовий: спожитий у транзакції, де функція дала `NULL`
  // (видавця понижено), він мусить лишитися спожитим — `COMMIT`, не відкат.
  it("commits a NULL answer, then refuses with principal.invalid-key", async () => {
    const { db, runtime } = await setup(enrolled(null), {
      catalog: keysCatalog,
    })
    expect(await failureOf(runtime.principalEnroll(ENTRY))).toEqual({
      fate: "not_applied",
      code: "principal.invalid-key",
    })
    expect(db.calls.slice(-2)).toEqual([COMMIT, { release: false }])
  })

  it("rolls back an answer of a wrong shape as command.internal", async () => {
    const { db, runtime, log } = await setup(
      enrolled(JSON.stringify({ userId: USER })),
      { catalog: keysCatalog }
    )
    expect(await failureOf(runtime.principalEnroll(ENTRY))).toEqual({
      fate: "not_applied",
      code: "command.internal",
    })
    expect(db.calls).not.toContainEqual(COMMIT)
    const text = logged(log)
    expect(text.includes("principal_enroll answered no known outcome")).toBe(
      true
    )
    expect(ANY_KEY.test(text)).toBe(false)
    for (const hash of [
      sha256(ENTRY),
      paramOf(db.calls, "principal_enroll", 1),
    ])
      expect(text.includes(hash)).toBe(false)
  })

  it("gives the session of a permanent key from one READ ONLY transaction without claims", async () => {
    const KEY = `smk_${"P".repeat(43)}`
    const { db, runtime } = await setup(
      (text) =>
        text.includes("principal_session")
          ? { rows: [{ id: USER }] }
          : undefined,
      { catalog: keysCatalog }
    )
    expect(hidden(await runtime.principalSession(KEY))).toEqual(
      hidden({ sub: USER, principal_key: sha256(KEY), is_anonymous: false })
    )
    expect(hidden(db.calls)).toEqual(
      hidden([
        { connect: true },
        READ_ONLY,
        { ...readSetup(), params: ["", "15000", "16000", "simetra_command"] },
        {
          text: `SELECT "simetra"."principal_session"(pg_catalog.decode($1, 'hex'))::text AS id`,
          params: [sha256(KEY)],
        },
        COMMIT,
        { release: false },
      ])
    )
  })

  it("a NULL session is principal.invalid-key", async () => {
    const { runtime } = await setup(
      (text) =>
        text.includes("principal_session")
          ? { rows: [{ id: null }] }
          : undefined,
      { catalog: keysCatalog }
    )
    expect(
      await failureOf(runtime.principalSession(`smk_${"P".repeat(43)}`))
    ).toEqual({ code: "principal.invalid-key" })
  })

  it("gives the system session without the database", async () => {
    const { db, runtime } = await setup(undefined, { catalog: keysCatalog })
    expect(await runtime.systemSession(USER)).toEqual({
      sub: USER,
      system: true,
      is_anonymous: false,
    })
    expect(db.calls).toEqual([])
  })

  describe("systemSession initiator", () => {
    const INITIATOR = { userId: USER, job: "nightly.sync" }

    it("carries a validated copy of the initiator, not the caller's object", async () => {
      const { runtime } = await setup(undefined, { catalog: keysCatalog })
      const given = { ...INITIATOR }
      const claims = await runtime.systemSession(USER, { initiator: given })
      expect(claims).toEqual({
        sub: USER,
        system: true,
        is_anonymous: false,
        initiator: INITIATOR,
      })
      expect(sessionClaimsSchema.safeParse(claims).success).toBe(true)
      expect(claims.initiator).not.toBe(given)
      given.job = "changed"
      expect(claims.initiator).toEqual(INITIATOR)
    })

    it.each([
      ["empty", {}],
      ["an unknown key", { userId: USER, extra: 1 }],
      ["a job that is not an identifier", { job: "Not An Id" }],
      ["a userId that is not a UUID", { userId: "ann@example.com" }],
      ["not an object", "nightly"],
    ])(
      "%s is command.invalid reason initiator, before the database",
      async (_, bad) => {
        const { db, runtime } = await setup(undefined, { catalog: keysCatalog })
        expect(
          await failureOf(
            runtime.systemSession(USER, { initiator: bad as never })
          )
        ).toEqual({ code: "command.invalid", reason: "initiator" })
        expect(db.calls).toEqual([])
      }
    )

    it("the call event of the session names the initiator in actor", async () => {
      const sink = fullSink()
      const { runtime } = await setup(undefined, {
        catalog: keysCatalog,
        diagnostics: sink,
      })
      const claims = await runtime.systemSession(USER, {
        initiator: INITIATOR,
      })
      sink.mockClear()
      await runtime.run(claims, [create]).catch(() => undefined)
      const call = sink.mock.calls
        .flatMap(([batch]) => [...batch])
        .find(({ event }) => event.name === "runtime.call")!.event
      expect(call.actor).toEqual({
        kind: "system",
        userId: USER,
        initiator: INITIATOR,
      })
    })
  })

  it.each([
    ["no prefix", "E".repeat(47)],
    ["a short key", "smk_short"],
    ["a key with a padding", `smk_${"E".repeat(42)}=`],
    ["not a string", 42],
  ])(
    "a key of no form (%s) is principal.invalid-key before the database",
    async (_, key) => {
      const { db, runtime } = await setup(undefined, { catalog: keysCatalog })
      expect(await failureOf(runtime.principalEnroll(key as string))).toEqual({
        fate: "not_applied",
        code: "principal.invalid-key",
      })
      expect(await failureOf(runtime.principalSession(key as string))).toEqual({
        code: "principal.invalid-key",
      })
      expect(db.calls).toEqual([])
    }
  )

  // Без операцій ключів у каталозі — відмова до бази кожного
  // методу: функцій немає, а `sub` службової сесії пройшов би як є.
  it("every key method is command.invalid without key operations, before the database", async () => {
    const { db, runtime } = await setup(undefined, { catalog: withoutKeys })
    expect(await failureOf(runtime.principalEnroll(ENTRY))).toEqual({
      code: "command.invalid",
      fate: "not_applied",
    })
    for (const call of [
      () => runtime.principalSession(ENTRY),
      () => runtime.systemSession(USER),
      () => runtime.principalKeys(session, USER),
    ])
      expect(await failureOf(call())).toEqual({ code: "command.invalid" })
    expect(db.calls).toEqual([])
  })

  describe("principalKeys", () => {
    const record = {
      id: KEY_ID,
      kind: "permanent",
      issuedBy: USER,
      entryKeyId: null,
      issuedAt: EXPIRES,
      expiresAt: EXPIRES,
      revokedBy: null,
      revokedAt: null,
    }
    const listed: Override = (text) =>
      text.includes("principal_keys_of")
        ? { rows: [{ r: JSON.stringify(record) }] }
        : undefined

    it("reads the log under the command role with the session's claims", async () => {
      const { db, runtime } = await setup(listed, { catalog: keysCatalog })
      expect(await runtime.principalKeys(session, USER)).toEqual([record])
      expect(db.calls[1]).toEqual(READ_ONLY)
      expect(db.calls[2]).toEqual(readSetup("simetra_command"))
      expect(db.calls[3]).toMatchObject({ params: [USER] })
    })

    it("maps a refusal of the function", async () => {
      const { runtime } = await setup(
        (text) =>
          text.includes("principal_keys_of")
            ? {
                error: Object.assign(new Error("command.forbidden"), {
                  code: "42501",
                  detail: "no-right",
                }),
              }
            : undefined,
        { catalog: keysCatalog }
      )
      expect(await failureOf(runtime.principalKeys(session, USER))).toEqual({
        code: "command.forbidden",
        reason: "no-right",
      })
    })

    it.each<[string, Record<string, unknown>, string, CommandError]>([
      [
        "a session with act",
        { ...session, act: { sub: "agent-1" } },
        USER,
        { code: "command.forbidden" },
      ],
      [
        "a session without sub",
        { is_anonymous: false },
        USER,
        { code: "command.unauthenticated" },
      ],
      [
        "a machine session with act",
        { ...session, principal_key: "a".repeat(64), act: { sub: "agent-1" } },
        USER,
        { code: "command.unauthenticated" },
      ],
      [
        "a user id that is no uuid",
        session,
        "user-1",
        { code: "command.invalid" },
      ],
    ])("refuses %s before the database", async (_, claims, user, error) => {
      const { db, runtime } = await setup(listed, { catalog: keysCatalog })
      expect(
        await failureOf(
          runtime.principalKeys(claims as unknown as SessionClaims, user)
        )
      ).toEqual(error)
      expect(db.calls).toEqual([])
    })
  })
})
