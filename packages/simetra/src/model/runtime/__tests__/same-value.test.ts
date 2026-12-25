import { describe, expect, it } from "vitest"
import { sameValue } from "../same-value"

// `JSON.parse` дає `__proto__` власним ключем; літерал об'єкта дав би прототип.
const json = (text: string): unknown => JSON.parse(text)

describe("sameValue: власний ключ __proto__", () => {
  it.each<[string, unknown, unknown, boolean]>([
    ["проти відсутнього", json('{"__proto__":{}}'), {}, false],
    [
      "проти відсутнього, вкладено",
      json('{"a":[{"__proto__":{}}]}'),
      { a: [{}] },
      false,
    ],
    [
      "різні значення",
      json('{"__proto__":{"a":1}}'),
      json('{"__proto__":{"a":2}}'),
      false,
    ],
    [
      "однакові значення",
      json('{"__proto__":{"a":1}}'),
      json('{"__proto__":{"a":1}}'),
      true,
    ],
  ])("%s", (_, a, b, same) => {
    expect(sameValue(a, b)).toBe(same)
    expect(sameValue(b, a)).toBe(same)
  })
})
