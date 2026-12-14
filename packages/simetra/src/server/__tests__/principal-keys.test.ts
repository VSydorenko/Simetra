import { createHash } from "node:crypto"
import {
  runtimeCatalogSchema,
  type HookContext,
  type Operation,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import { describe, expect, it, vi } from "vitest"
import { describeObject, summarizeObject } from "../agent/describe"
import { agentWriteRefusal } from "../agent/write-refusal"
import { inChain } from "../batch-version"
import { createDataHandler } from "../data-handler"
import type { RequestOrigin } from "../origin"
import { failureOf } from "./fake-database"
import { ID, commandObject, rootCatalog } from "./fixtures"
import {
  COMMIT,
  EPOCH,
  HARNESS_EPOCH,
  OPEN,
  USER,
  context,
  create,
  session,
  setup,
  type Override,
} from "./harness"

/**
 * Операції ключів принципала в T3 (спека ключів §5.3): агент їх не бачить і
 * не виконує, а версій рядка вони не звіряють.
 */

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
  // Р-ПМ2-8: операції ключів — лише верхній рівень `run`; жодна сигнатура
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

// Р-ПМ2-13, І-ПМ2-4: службові claims з `act`, `pin`, анонімністю `true` чи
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

// Р-ПМ2-5: рядок видачі ключа — з закритої множини рядків видачі; обробник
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
  const handlerWith = async (row: Record<string, unknown>) => {
    const { runtime } = await setup(undefined, { catalog: keysCatalog })
    const log = vi.fn()
    const handle = createDataHandler(
      {
        ...runtime,
        run: () =>
          Promise.resolve({
            rows: [row],
            changes: [],
            reconciliation: [null],
            epoch: HARNESS_EPOCH,
          }),
      },
      { log }
    )
    return { handle, log }
  }

  it("sends the issue row as it is, not as a row of the catalog", async () => {
    const { handle, log } = await handlerWith(issued)
    expect(await handle(session, request, SAME_ORIGIN)).toEqual({
      ok: true,
      value: {
        rows: [issued],
        changes: [],
        epoch: HARNESS_EPOCH,
        reconciliation: [null],
      },
      serverHash: keysCatalog.snapshotHash,
    })
    expect(log).not.toHaveBeenCalled()
  })

  it("an issue row of a wrong shape is command.internal, the key kept out of the log", async () => {
    const { handle, log } = await handlerWith({ ...issued, kind: "other" })
    expect(await handle(session, request, SAME_ORIGIN)).toEqual({
      ok: false,
      error: { code: "command.internal" },
      serverHash: keysCatalog.snapshotHash,
    })
    // Журнал — лише опис дефекту: рядок несе ключ.
    expect(log.mock.calls).toEqual([["issuePrincipalKey row of a wrong shape"]])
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
      const row = result.rows[0] as { key: string }
      expect(row).toEqual({
        keyId: KEY_ID,
        key: expect.stringMatching(/^smk_[A-Za-z0-9_-]{43}$/),
        kind,
        expiresAt: EXPIRES,
      })
      expect(db.calls).toEqual([
        ...OPEN,
        context("issuePrincipalKey", "users", ID),
        putCall(sha256(row.key)),
        EPOCH,
        COMMIT,
        { release: false },
      ])
      expect(JSON.stringify(db.calls)).not.toContain(row.key)
      expect(result.changes).toEqual([])
      expect(result.reconciliation).toEqual([null])
      expect(log).not.toHaveBeenCalled()
    }
  )

  it("issues a new key on every call", async () => {
    const { runtime } = await setup(put(), { catalog: keysCatalog })
    const first = await runtime.run(session, issue)
    const second = await runtime.run(session, issue)
    expect(first.rows[0]!.key).not.toBe(second.rows[0]!.key)
  })

  it("an issue answer of a wrong shape is command.internal, the key kept out of the log", async () => {
    const { runtime, log } = await setup(
      (text) =>
        text.includes("principal_key_put")
          ? { rows: [{ r: JSON.stringify({ keyId: KEY_ID }) }] }
          : undefined,
      { catalog: keysCatalog }
    )
    expect(await failureOf(runtime.run(session, issue))).toEqual({
      code: "command.internal",
    })
    expect(log).toHaveBeenCalled()
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/smk_/)
  })

  it.each<[string, Operation, string | null]>([
    ["one key", { ...revoke, key: OTHER_KEY }, OTHER_KEY],
    ["every key", revoke, null],
  ])("revokes %s with a null row and no change", async (_, op, key) => {
    const { db, runtime } = await setup(put(), { catalog: keysCatalog })
    const result = await runtime.run(session, op)
    expect(result.rows).toEqual([null])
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
        code,
        object: USERS,
        operation: op.action,
      })
    }
  )

  // Р-ПМ2-7: без операцій ключів у каталозі (без `principals`) — відмова до
  // бази, функцій ключів там немає.
  it.each([issue, revoke])(
    "$action without key operations in the catalog is command.invalid before the database",
    async (op) => {
      const { db, runtime } = await setup(undefined, {
        catalog: withoutKeys,
      })
      expect(await failureOf(runtime.run(session, op))).toEqual({
        code: "command.invalid",
        path: "action",
        pathKind: "structural",
        object: USERS,
      })
      expect(db.calls).toEqual([])
    }
  )
})

// І-ПМ2-10: сесія з `act` ключів не видає й не відкликає — відмова до бази.
describe("key operations in a session with act", () => {
  const agentSession = { ...session, act: { sub: "agent-1" } }
  it.each([issue, revoke])(
    "$action is command.forbidden before the database",
    async (op) => {
      const { db, runtime } = await setup(undefined, { catalog: keysCatalog })
      expect(await failureOf(runtime.run(agentSession, [create, op]))).toEqual({
        code: "command.forbidden",
        object: USERS,
        operation: op.action,
      })
      expect(db.calls).toEqual([])
    }
  )
})

// Р-ПМ2-8: операції ключів — лише верхній рівень `run`; `ctx.run` хука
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
