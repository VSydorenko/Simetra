import fc from "fast-check"
import { expect, it } from "vitest"
import { propertyRun } from "../../../../test/property-run"
import { withBreaksOf } from "../text"

it("жоден набраний перенос не зникає й не зливається із сусіднім", () => {
  const part = fc
    .array(fc.constantFrom("a", "b", "\r", "\n", "\r\n"), { maxLength: 6 })
    .map((parts) => parts.join(""))
  const seen = (text: string) => text.replace(/\r\n?/g, "\n")
  fc.assert(
    fc.property(
      fc.tuple(part, part, part, part),
      fc.constantFrom("\n", "\r", "\r\n"),
      ([head, cut, put, tail], eol) => {
        const before = head + cut + tail
        const typed = seen(head) + seen(put) + seen(tail)
        expect(seen(withBreaksOf(before, typed, eol))).toBe(typed)
        expect(withBreaksOf(before, seen(before), eol)).toBe(before)
      }
    ),
    {
      ...propertyRun("ui-text-breaks", { seed: 1192, runs: 300 }),
      examples: [
        [["x\ny", "", "\n", "\rz"], "\n"],
        [["a\r", "b", "", "\nc"], "\r"],
      ],
    }
  )
})
