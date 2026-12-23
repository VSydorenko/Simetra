import { describe, expect, it } from "vitest"
import { encodeItemValue } from "../values"
import { catalogEntryAttribute } from "./entries"

/*
 * Що `Json` і `RichText` приймають і яку копію дають: правило листя й ключів
 * разом зі структурою. Обхід спільний із `plainCopy`, чиє правило ширше.
 */

const repeated = { a: 1 }
const cyclic: Record<string, unknown> = {}
cyclic.inner = [cyclic]
const nested = (depth: number) => {
  let value: unknown = 1
  for (let i = 0; i < depth; i++) value = [value]
  return value
}
const throwing = Object.defineProperty({}, "a", {
  enumerable: true,
  get: () => {
    throw new Error("getter")
  },
})
const protoKey = () => JSON.parse('{"__proto__":{"b":[2]}}') as object

const ACCEPTED: [string, unknown, unknown][] = [
  ["null", null, null],
  ["a boolean", false, false],
  ["a string", "a", "a"],
  ["an empty string", "", ""],
  ["a surrogate pair", "\u{1f600}", "\u{1f600}"],
  ["a number", 1.5, 1.5],
  ["-0", -0, -0],
  ["a tree", { a: [1, { b: null }] }, { a: [1, { b: null }] }],
  ["depth 1000", nested(1000), nested(1000)],
  ["a repeated object", [repeated, repeated], [{ a: 1 }, { a: 1 }]],
  ["an own __proto__ key", protoKey(), protoKey()],
  [
    "an object without a prototype",
    Object.assign(Object.create(null) as object, { a: 1 }),
    { a: 1 },
  ],
  [
    "a key that is not enumerable",
    Object.defineProperty({ a: 1 }, "b", { value: () => 1 }),
    { a: 1 },
  ],
  [
    "an inner array with named fields",
    { a: Object.assign([1, 2], { extra: () => 1 }) },
    { a: [1, 2] },
  ],
]

const REFUSED: [string, unknown][] = [
  ["undefined", undefined],
  ["a zero byte", "a\0"],
  ["a lone surrogate", "\ud800"],
  ["NaN", NaN],
  ["Infinity", Infinity],
  ["-Infinity", -Infinity],
  ["a bigint", 1n],
  ["a symbol", Symbol("s")],
  ["a function", () => 1],
  ["a Date", new Date(0)],
  ["a Map", new Map()],
  ["a cycle", cyclic],
  ["nesting past the stack", nested(50_000)],
  // eslint-disable-next-line no-sparse-arrays
  ["a hole", [1, , 3]],
  ["a symbol key", { a: 1, [Symbol("s")]: 1 }],
  ["a getter that throws", throwing],
  ["a zero byte in a key", { "a\0": 1 }],
  ["a lone surrogate in a key", { "\ud800": 1 }],
]

describe.each(["Json", "RichText"] as const)("a value of %s", (type) => {
  const encode = (value: unknown) =>
    encodeItemValue(catalogEntryAttribute({ type }), value, "at", "attribute")

  it.each(ACCEPTED)("%s is taken as a copy", (_, value, copy) => {
    const encoded = encode(value) as { value: unknown }
    expect(encoded).toStrictEqual({ value: copy })
    if (Object(value) === value) expect(encoded.value).not.toBe(value)
  })

  it.each(
    REFUSED.flatMap(([name, value]) => [
      [name, value],
      [`${name}, in an object`, { a: value }],
      [`${name}, in an array`, [1, value]],
    ])
  )("%s is refused on its path", (_, value) => {
    expect(encode(value)).toEqual({
      error: { code: "command.invalid", path: "at", pathKind: "attribute" },
    })
  })
})
