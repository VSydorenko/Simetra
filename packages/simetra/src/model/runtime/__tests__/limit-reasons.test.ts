import { describe, expect, it } from "vitest"
import { LIMIT_REASONS } from "../errors"

describe("LIMIT_REASONS", () => {
  // Рядок причини — частина контракту дроту й журналу (`docs/architecture/client-write.md` «`update`: база — клітинки й версія»): клієнт і
  // хост порівнюють саме його, тож перейменування ключа його не змінює.
  it("names the refusal of an unread base with the wire string base-unread", () => {
    expect(LIMIT_REASONS.baseUnread).toBe("base-unread")
  })

  it("names the refusal of too many groups with the wire string too-many-groups", () => {
    expect(LIMIT_REASONS.tooManyGroups).toBe("too-many-groups")
  })

  it("names the refusal of too many subordinate rows with the wire string subordinates-too-many", () => {
    expect(LIMIT_REASONS.subordinatesTooMany).toBe("subordinates-too-many")
  })

  it("names the refusal of a slow order by a reference with the wire string narrow-filter", () => {
    expect(LIMIT_REASONS.narrowFilter).toBe("narrow-filter")
  })

  it("names the refusal of too heavy values by keys with the wire string list-values-too-many", () => {
    expect(LIMIT_REASONS.listValuesTooMany).toBe("list-values-too-many")
  })
})
