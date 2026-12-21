import { describe, expect, it, vi } from "vitest"
import { isAcceptedAccountId } from "./account-id"
import {
  type AccountAdapter,
  type AccountWriteContext,
  writeAccount,
} from "./write-account"

const ID = "0b7e2a14-5c3d-4e8f-9a6b-1c2d3e4f5a6b"

/** Фальшивий адаптер: записує виклики; `userId` — id, який він «зберіг». */
function fake(stored: (given: string | undefined) => string = (g) => g ?? ID) {
  const calls: { op: string; model: string; data?: Record<string, unknown> }[] =
    []
  let exists = false
  const trx: AccountAdapter = {
    create: vi.fn(async ({ model, data }) => {
      calls.push({ op: "create", model, data })
      return { id: stored(data.id as string | undefined) }
    }),
    findOne: vi.fn(async () => (exists ? { id: ID } : null)),
    delete: vi.fn(async ({ model }) => {
      calls.push({ op: "delete", model })
    }),
  }
  const transaction = vi.fn(
    async (cb: (t: AccountAdapter) => Promise<unknown>) => cb(trx)
  )
  const ctx = {
    adapter: { ...trx, transaction },
    password: { hash: vi.fn(async (p: string) => `hash:${p}`) },
  } as unknown as AccountWriteContext
  return {
    ctx,
    calls,
    transaction,
    trx,
    exists: () => {
      exists = true
    },
  }
}

const base = { email: "A@Example.Test", name: "", emailVerified: true }

describe("unit writeAccount id check", () => {
  it.each([
    ["version 7", "0192f4a0-1b2c-7d3e-8f4a-5b6c7d8e9f01"],
    ["nil UUID", "00000000-0000-0000-0000-000000000000"],
    [
      "version 4 with a variant outside 89ab",
      "0b7e2a14-5c3d-4e8f-7a6b-1c2d3e4f5a6b",
    ],
    ["not a UUID", "user-1"],
  ])("refuses %s before any adapter call", async (_n, id) => {
    expect(isAcceptedAccountId(id)).toBe(false)
    const f = fake()
    await expect(writeAccount(f.ctx, { ...base, id })).rejects.toMatchObject({
      name: "AccountsError",
      code: "accounts.id-not-accepted",
    })
    expect(f.transaction).not.toHaveBeenCalled()
    expect(f.calls).toEqual([])
  })

  it("accepts versions 1 to 5", () => {
    for (const v of [1, 2, 3, 4, 5])
      expect(
        isAcceptedAccountId(`0b7e2a14-5c3d-${v}e8f-9a6b-1c2d3e4f5a6b`)
      ).toBe(true)
  })

  it("keeps the given id and does not echo values in the refusal", async () => {
    const f = fake()
    const err = await writeAccount(f.ctx, { ...base, id: "secret-x" }).catch(
      (e: Error) => e
    )
    expect((err as Error).message).not.toContain("secret-x")
  })
})

describe("unit writeAccount", () => {
  it("writes the email lowercased and forces the given id", async () => {
    const f = fake()
    const r = await writeAccount(f.ctx, { ...base, id: ID })
    expect(r).toEqual({ id: ID, email: "a@example.test" })
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]!.data).toMatchObject({ id: ID, email: "a@example.test" })
    expect(f.trx.create).toHaveBeenCalledWith(
      expect.objectContaining({ forceAllowId: true })
    )
  })

  it("refuses with id-not-kept and writes no account row when the adapter returns another id", async () => {
    const f = fake(() => "ffffffff-ffff-4fff-8fff-ffffffffffff")
    await expect(
      writeAccount(f.ctx, { ...base, id: ID, password: "pw" })
    ).rejects.toMatchObject({ code: "accounts.id-not-kept" })
    expect(f.calls.map((c) => c.model)).toEqual(["user"])
  })

  it("writes a credential account with the hash, hashed before the transaction", async () => {
    const f = fake()
    await writeAccount(f.ctx, { ...base, password: "pw" })
    const hashed = vi.mocked(f.ctx.password.hash).mock.invocationCallOrder[0]!
    expect(hashed).toBeLessThan(f.transaction.mock.invocationCallOrder[0]!)
    expect(f.calls[1]).toMatchObject({
      op: "create",
      model: "account",
      data: {
        userId: ID,
        providerId: "credential",
        accountId: ID,
        password: "hash:pw",
      },
    })
    expect(f.calls[1]!.data!.updatedAt).toBeInstanceOf(Date)
  })

  it("creates and deletes a deleted account in one transaction", async () => {
    const f = fake()
    await writeAccount(f.ctx, { ...base, id: ID, deleted: true })
    expect(f.calls.map((c) => `${c.op}:${c.model}`)).toEqual([
      "create:user",
      "delete:user",
    ])
    expect(f.transaction).toHaveBeenCalledTimes(1)
  })

  it("only deletes a deleted account whose id already exists", async () => {
    const f = fake()
    f.exists()
    const r = await writeAccount(f.ctx, { ...base, id: ID, deleted: true })
    expect(r.id).toBe(ID)
    expect(f.calls.map((c) => `${c.op}:${c.model}`)).toEqual(["delete:user"])
  })
})
