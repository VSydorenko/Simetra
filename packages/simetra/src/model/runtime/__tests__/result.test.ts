import { describe, expect, it } from "vitest"
import { invitationIssueSchema, isInvitationIssue } from "../result"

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
