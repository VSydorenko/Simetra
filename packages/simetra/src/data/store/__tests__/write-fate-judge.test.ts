import { describe, expect, it } from "vitest"
import { retryAfter } from "./write-fate-judge"

// Суддя `retry` моделей журналу (Р-880-6) за фактами `run` спроби. Запобіжник
// судді: `run` надіслано, а факту про нього немає (`undefined`) — доля
// `unknown`, не `not_applied`, тож суддя ніколи не вимагає `retry` наосліп.
describe("retryAfter: the judge of retry over the runs of an attempt", () => {
  it.each<[string, boolean, Parameters<typeof retryAfter>[0]]>([
    ["no run: a local refusal, nothing sent", true, []],
    ["a sent run without a recorded fact", false, [undefined]],
    [
      "a delivered refusal from a rolled-back transaction",
      true,
      [{ applied: false, delivered: true }],
    ],
    ["a lost answer", false, [{ applied: false, delivered: false }]],
    ["an applied write", false, [{ applied: true, delivered: true }]],
    [
      "a later run without a fact after a rolled-back one",
      false,
      [{ applied: false, delivered: true }, undefined],
    ],
  ])("%s with command.busy → %s", (_, expected, runs) => {
    expect(retryAfter(runs, "command.busy")).toBe(expected)
  })

  it("a code outside the retryable table never retries", () => {
    expect(retryAfter([], "command.invalid")).toBe(false)
  })
})
