import {
  runtimeCatalogSchema,
  type HookContext,
  type Operation,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { describeObject, summarizeObject } from "../agent/describe"
import { agentWriteRefusal } from "../agent/write-refusal"
import { inChain } from "../batch-version"
import { failureOf } from "./fake-database"
import { ID, commandObject, rootCatalog } from "./fixtures"
import { USER, create, setup } from "./harness"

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
