import { INVALIDATE_TRIGGER, PROVISION_TRIGGER } from "simetra/compiler"
import { describe, expect, it } from "vitest"
import { importAccounts, parseAccountsFile } from "./import-accounts"
import type { AccountWriteContext } from "./write-account"

const ID = "0b7e2a14-5c3d-4e8f-9a6b-1c2d3e4f5a6b"
const ID2 = "1b7e2a14-5c3d-4e8f-9a6b-1c2d3e4f5a6b"
const row = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  email: "secret.person@example.test",
  name: null,
  emailVerified: true,
  createdAt: null,
  deleted: false,
  ...extra,
})
const file = (...rows: unknown[]) =>
  rows.map((r) => JSON.stringify(r)).join("\n")

describe("unit parseAccountsFile", () => {
  it("parses rows, allows one final newline", () => {
    expect(
      parseAccountsFile(file(row(), row({ id: ID2 })) + "\n")
    ).toHaveLength(2)
  })

  it.each([
    [
      "a field outside the schema",
      file(row({ encrypted_password: "$2a$10$x" })),
    ],
    ["a text that is not JSON", "{secret.person@example.test"],
    ["an empty email", file(row({ email: "" }))],
    ["an empty line inside", file(row()) + "\n\n" + file(row({ id: ID2 }))],
    ["a JSON array", "[1]"],
  ])("refuses %s with line number only", (_n, text) => {
    let error: unknown
    try {
      parseAccountsFile(text)
    } catch (e) {
      error = e
    }
    expect(error).toMatchObject({ code: "accounts.file-invalid" })
    const message = (error as Error).message
    for (const leak of [
      "secret.person",
      "encrypted_password",
      "$2a$10",
      "Unexpected",
    ])
      expect(message).not.toContain(leak)
    expect(message).toMatch(/line \d/)
  })

  it("names the failed fields, not their values", () => {
    expect(() =>
      parseAccountsFile(file(row({ emailVerified: "yes" })))
    ).toThrow(/Fields: emailVerified\./)
  })
})

/** Пул-заглушка: трiггер є, інших облікових записів немає. */
const auth = (
  rows: Record<string, unknown>[] = [],
  triggers: string[] = [PROVISION_TRIGGER, INVALIDATE_TRIGGER]
): Parameters<typeof importAccounts>[0]["auth"] => ({
  options: {
    database: {
      query: async (text: string) => ({
        rows: text.includes("pg_trigger")
          ? triggers.map((tgname) => ({ tgname }))
          : rows,
      }),
    },
  },
  // Лінива: відхилений проміс, якого ніхто не чекає, — необроблена помилка
  get $context(): Promise<AccountWriteContext> {
    return Promise.reject(new Error("no write expected"))
  },
})

describe("unit importAccounts pre-check", () => {
  const refusal = (accounts: unknown[], a = auth()) =>
    importAccounts({ auth: a, accounts: accounts as never }).then(
      () => undefined,
      (e: Error) => e
    )

  it.each([
    [
      "accounts.id-not-accepted",
      [row({ id: "0192f4a0-1b2c-7d3e-8f4a-5b6c7d8e9f01" })],
    ],
    ["accounts.duplicate", [row(), row({ email: "other@example.test" })]],
    [
      "accounts.duplicate",
      [row(), row({ id: ID2, email: "SECRET.PERSON@example.test" })],
    ],
    ["accounts.file-invalid", [row({ extra: 1 })]],
  ])("refuses %s before any write", async (code, accounts) => {
    const e = await refusal(accounts)
    expect(e).toMatchObject({ code })
    expect(e!.message).not.toContain("secret.person")
  })

  it("refuses without the provision trigger", async () => {
    expect(await refusal([row()], auth([], []))).toMatchObject({
      code: "accounts.provisioning-missing",
    })
  })

  it("refuses without the invalidation trigger and names it", async () => {
    const e = await refusal([row()], auth([], [PROVISION_TRIGGER]))
    expect(e).toMatchObject({ code: "accounts.provisioning-missing" })
    expect(e!.message).toContain(INVALIDATE_TRIGGER)
    expect(e!.message).not.toContain(`\`${PROVISION_TRIGGER}\``)
  })

  it("sees an upper-case id as the duplicate of its lower-case twin", async () => {
    const e = await refusal([
      row(),
      row({ id: ID.toUpperCase(), email: "o@example.test" }),
    ])
    expect(e).toMatchObject({ code: "accounts.duplicate" })
  })

  it("lower-cases the id of a parsed row", () => {
    const [parsed] = parseAccountsFile(
      JSON.stringify(row({ id: ID.toUpperCase() }))
    )
    expect(parsed!.id).toBe(ID)
  })

  it("refuses a foreign id for an email and a foreign email for an id", async () => {
    const e1 = await refusal(
      [row()],
      auth([{ id: ID2, email: "secret.person@example.test" }])
    )
    expect(e1).toMatchObject({ code: "accounts.email-taken" })
    const e2 = await refusal(
      [row()],
      auth([{ id: ID, email: "someone@example.test" }])
    )
    expect(e2).toMatchObject({ code: "accounts.id-taken" })
    for (const e of [e1, e2]) {
      expect(e!.message).not.toContain("secret.person")
      expect(e!.message).not.toContain("someone@")
    }
  })

  it("reports an existing account with the same email as present without writing", async () => {
    const r = await importAccounts({
      auth: auth([{ id: ID, email: "secret.person@example.test" }]),
      accounts: [row() as never],
    })
    expect(r).toEqual({
      written: [],
      present: [ID],
      deleted: [],
      unverified: [],
    })
  })

  it("refuses an instance whose database is not a pool", async () => {
    const e = await importAccounts({
      auth: {
        options: {},
        $context: Promise.resolve({} as AccountWriteContext),
      },
      accounts: [],
    }).catch((x: Error) => x)
    expect(e).toMatchObject({ code: "accounts.auth-pool" })
  })
})
