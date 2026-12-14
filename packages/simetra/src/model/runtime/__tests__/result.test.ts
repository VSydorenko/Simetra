import { describe, expect, it } from "vitest"
import {
  invitationIssueSchema,
  isInvitationIssue,
  isIssueRow,
  issueRowSchemaOf,
  principalKeyIssueSchema,
} from "../result"

// Рядок видачі запрошення (спека запрошень §4, крок 5): окремий варіант рядка
// операції, а не рядок каталогу.
const SECRET = "Ab-_".repeat(10) + "Abc"
const ISSUED = { secret: SECRET, expiresAt: "2026-12-07T10:00:00.123456+00:00" }

describe("invitationIssueSchema", () => {
  it("accepts a base64url secret of 32 bytes with its end", () => {
    expect(SECRET).toHaveLength(43)
    expect(invitationIssueSchema.parse(ISSUED)).toEqual(ISSUED)
  })

  it.each<[string, unknown]>([
    ["a short secret", { ...ISSUED, secret: "abc" }],
    ["a padded secret", { ...ISSUED, secret: `${SECRET.slice(1)}=` }],
    ["a secret over base64url", { ...ISSUED, secret: `+${SECRET.slice(1)}` }],
    ["no end", { secret: SECRET }],
    ["an empty end", { ...ISSUED, expiresAt: "" }],
    ["an extra field", { ...ISSUED, version: 1 }],
  ])("refuses %s", (_, value) => {
    expect(invitationIssueSchema.safeParse(value).success).toBe(false)
  })
})

describe("isInvitationIssue", () => {
  it("tells the row of an issue from a catalog row", () => {
    expect(isInvitationIssue(ISSUED)).toBe(true)
    expect(isInvitationIssue({ id: "x", version: 1 })).toBe(false)
    expect(isInvitationIssue(null)).toBe(false)
  })
})

// Рядок видачі ключа принципала (спека ключів §5.3): ключ — `smk_` і 43
// символи base64url.
const KEY = `smk_${SECRET}`
const KEY_ISSUED = {
  keyId: "11111111-1111-4111-8111-111111111111",
  key: KEY,
  kind: "entry",
  expiresAt: "2026-12-07T10:00:00.123456+00:00",
}

describe("principalKeyIssueSchema", () => {
  it.each(["entry", "permanent"])("accepts a %s key", (kind) => {
    const row = { ...KEY_ISSUED, kind }
    expect(principalKeyIssueSchema.parse(row)).toEqual(row)
  })

  it.each<[string, unknown]>([
    ["a key without its prefix", { ...KEY_ISSUED, key: SECRET }],
    ["a short key", { ...KEY_ISSUED, key: KEY.slice(0, -1) }],
    ["a padded key", { ...KEY_ISSUED, key: `${KEY.slice(0, -1)}=` }],
    ["a key over base64url", { ...KEY_ISSUED, key: `smk_+${SECRET.slice(1)}` }],
    ["another kind", { ...KEY_ISSUED, kind: "session" }],
    ["a key id that is not a UUID", { ...KEY_ISSUED, keyId: "k1" }],
    ["an empty end", { ...KEY_ISSUED, expiresAt: "" }],
    ["an extra field", { ...KEY_ISSUED, secretHash: "x" }],
    ["an invitation row", ISSUED],
  ])("refuses %s", (_, value) => {
    expect(principalKeyIssueSchema.safeParse(value).success).toBe(false)
  })
})

// Закрита множина рядків видачі за дією (Р-ПМ2-5).
describe("issue rows by action", () => {
  it.each<[string, unknown, boolean]>([
    ["issueInvitation", ISSUED, true],
    ["issueInvitation", KEY_ISSUED, false],
    ["issuePrincipalKey", KEY_ISSUED, true],
    ["issuePrincipalKey", ISSUED, false],
  ])("the schema of %s on %j", (action, row, ok) => {
    expect(issueRowSchemaOf(action)?.safeParse(row).success).toBe(ok)
  })

  it.each([
    "update",
    "revokePrincipalKey",
    "provisionPrincipal",
    "constructor",
  ])("%s has no issue row", (action) => {
    expect(issueRowSchemaOf(action)).toBeUndefined()
  })

  it("tells an issue row of either kind from a catalog row", () => {
    expect(isIssueRow(ISSUED)).toBe(true)
    expect(isIssueRow(KEY_ISSUED)).toBe(true)
    expect(isIssueRow({ id: "x", version: 1 })).toBe(false)
    expect(isIssueRow(null)).toBe(false)
  })
})
