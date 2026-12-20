import { describe, expect, it } from "vitest"
import { retryAfter } from "./write-fate-judge"

// Суддя `retry` моделей журналу (Р-880-6) за фактами `run` спроби. Запобіжник
// судді: `run` надіслано, а факту про нього немає (`undefined`) — доля
// `unknown`, не `not_applied`, тож суддя ніколи не вимагає `retry` наосліп.
describe("retryAfter: the judge of retry over the runs of an attempt", () => {
  it.each<[string, Parameters<typeof retryAfter>[0], boolean]>([
    ["no run: a local refusal, nothing sent", [], true],
    ["a sent run without a recorded fact", [undefined], false],
    [
      "a delivered refusal from a rolled-back transaction",
      [{ applied: false, delivered: true }],
      true,
    ],
    ["a lost answer", [{ applied: false, delivered: false }], false],
    ["an applied write", [{ applied: true, delivered: true }], false],
    [
      "a later run without a fact after a rolled-back one",
      [{ applied: false, delivered: true }, undefined],
      false,
    ],
  ])("%s with command.busy → %s", (_, runs, expected) => {
    expect(retryAfter(runs, "command.busy")).toBe(expected)
  })

  it("a code outside the retryable table never retries", () => {
    expect(retryAfter([], "command.invalid")).toBe(false)
  })
})
