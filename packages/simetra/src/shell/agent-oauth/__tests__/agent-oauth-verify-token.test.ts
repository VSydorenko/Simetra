import { describe, expect, it, vi } from "vitest"
import { createVerifyAgentToken } from "../verify-token"

/**
 * Порт токена над підставними бібліотекою й пулом: усе в токені й гранті
 * правильне, змінюється лише значення `is_anonymous` з рядка користувача.
 * Unit, бо справжня база інших типів, крім `boolean` і NULL, тут не віддасть.
 */
const RESOURCE = "https://app.test/mcp"
const CLIENT = "https://agent.test/client"
const USER = "7d0c8a5e-6f0e-4c39-9a53-0d6b1f4f5a11"

function port(row: Record<string, unknown>) {
  const provider = {
    AccessToken: {
      find: async () => ({
        isExpired: false,
        aud: RESOURCE,
        scope: "mcp",
        grantId: "grant-1",
        accountId: USER,
        clientId: CLIENT,
      }),
    },
    Grant: {
      find: async () => ({
        isExpired: false,
        clientId: CLIENT,
        accountId: USER,
      }),
    },
  }
  const query = vi.fn(async (text: string) =>
    text.startsWith("SELECT")
      ? {
          rows: [
            {
              revoked_at: null,
              expires_at: new Date(Date.now() + 60_000),
              tenant: null,
              ...row,
            },
          ],
          rowCount: 1,
        }
      : { rows: [], rowCount: 1 }
  )
  const verify = createVerifyAgentToken({
    provider: provider as never,
    pool: { query, connect: () => Promise.reject(new Error("no connection")) },
    requiresTenant: false,
  })
  return { verify: () => verify("token", RESOURCE), query }
}

describe("is_anonymous of the token port: strict type check (Р-1308-13)", () => {
  it.each([[false], [null]])("%j passes as a signed-in user", async (value) => {
    const { verify, query } = port({ is_anonymous: value })
    expect(await verify()).toEqual({
      sub: USER,
      isAnonymous: false,
      clientId: CLIENT,
      aud: [RESOURCE],
    })
    expect(query).toHaveBeenCalledTimes(2)
  })

  it.each<[string, Record<string, unknown>]>([
    ["true", { is_anonymous: true }],
    ['"t"', { is_anonymous: "t" }],
    ['"true"', { is_anonymous: "true" }],
    ['"f"', { is_anonymous: "f" }],
    ["1", { is_anonymous: 1 }],
    ["0", { is_anonymous: 0 }],
    ["an empty string", { is_anonymous: "" }],
    ["no column", {}],
  ])("%s is refused and leaves last_used_at as it was", async (_n, row) => {
    const { verify, query } = port(row)
    expect(await verify()).toBeNull()
    // Лише читання рядка: відмова не виглядає використанням гранту
    expect(query).toHaveBeenCalledOnce()
  })
})
