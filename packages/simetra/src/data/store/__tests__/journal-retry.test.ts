import { describe, expect, it } from "vitest"
import { followsReread, lastEpochRead } from "./journal-retry"

describe("followsReread: the retry of the version path goes after its re-read", () => {
  it.each([
    ["one epoch, a newer number", 7, "A", 8, "A", "A", true],
    ["the same pair", 7, "A", 7, "A", "A", false],
    ["the same pair, the re-read in another epoch", 7, "A", 7, "A", "B", false],
    ["one epoch, an older number", 7, "A", 6, "A", "A", false],
    ["the epoch of the re-read, an equal number", 7, "A", 7, "B", "B", true],
    ["the epoch of the re-read, a lower number", 7, "A", 3, "B", "B", true],
    ["an epoch left before the re-read", 7, "A", 7, "B", "C", false],
    ["an epoch left, a newer number", 7, "A", 9, "B", "C", false],
    ["the re-read answered without an epoch", 7, "A", 7, "B", null, false],
    ["nothing was read", 7, "A", 7, "B", undefined, false],
    ["no epoch, a newer number", 7, undefined, 8, undefined, null, true],
    ["no epoch, the same number", 7, undefined, 7, undefined, null, false],
    [
      "no epoch of the first, the same number",
      7,
      undefined,
      7,
      "B",
      "B",
      false,
    ],
  ] as const)("%s", (_, version, epoch, next, nextEpoch, read, follows) => {
    expect(
      followsReread(
        { version, epoch },
        { version: next, epoch: nextEpoch },
        read
      )
    ).toBe(follows)
  })
})

describe("lastEpochRead", () => {
  it("takes the last answer by its order, not by the order of the reads; a refusal has none", () => {
    expect(
      lastEpochRead([
        { answered: true, answer: { epoch: "B", order: 5 } },
        { answered: true, answer: { epoch: "A", order: 2 } },
        { answered: true },
        { answered: false },
      ])
    ).toBe("B")
    expect(lastEpochRead([{ answered: false }])).toBeUndefined()
  })
})
