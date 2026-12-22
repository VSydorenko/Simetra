import { describe, expect, it } from "vitest"
import { classFixtures } from "./fixtures/round-trip-classes"

/**
 * Спільні фікстури рушія з літералами даних T0.
 */
describe("provider of the engine fixtures", () => {
  it("class fixtures of postgres carry no Supabase role, identity or owner", () => {
    const text = JSON.stringify(classFixtures().map((f) => [f.sql, f.expected]))
    // Ключі проєкції (`anon:`) — лише мітки, не ролі
    expect(text).not.toMatch(
      /\b(authenticated|anon|service_role)\b(?!":)|\bauth\.|\/postgres\b|"postgres"|ROLE postgres\b/
    )
    expect(text).toContain("simetra_anon=r/simetra_owner")
    expect(text).toContain('better_auth.\\"user\\"')
  })
})
