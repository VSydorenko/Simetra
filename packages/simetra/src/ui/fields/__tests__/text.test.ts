import { expect, it } from "vitest"
import { withBreaksOf } from "../text"

/** Усі тексти зі знаків `chars`, не довші за `most`. */
const texts = (chars: readonly string[], most: number): string[] =>
  most === 0
    ? [""]
    : [
        "",
        ...texts(chars, most - 1).flatMap((rest) =>
          chars.map((char) => char + rest)
        ),
      ]
/** Те, що віддає `<textarea>`. */
const seen = (text: string) => text.replace(/\r\n?/g, "\n")

// Повний перебір, а не вибірка: переноси зливаються лише на стику двох знаків.
it("жоден набраний перенос не зникає й не зливається із сусіднім, а незмінений текст лишається собою", () => {
  const wrong: unknown[] = []
  for (const eol of ["\n", "\r", "\r\n"])
    for (const before of new Set(texts(["a", "\r", "\n"], 5))) {
      if (withBreaksOf(before, seen(before), eol) !== before)
        wrong.push({ before, eol })
      for (const typed of new Set(texts(["a", "b", "\n"], 4)))
        if (seen(withBreaksOf(before, typed, eol)) !== typed)
          wrong.push({ before, typed, eol })
    }
  expect(wrong).toEqual([])
})
