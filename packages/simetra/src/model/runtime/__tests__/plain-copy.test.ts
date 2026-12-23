import { describe, expect, it } from "vitest"
import { plainCopy } from "../values"

const revoked = () => {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  return proxy
}

// Повна таблиця місць і значень — на вході записувача
// (`data/__tests__/writer-input-snapshot.test.ts`); тут — контракт функції.
describe("plainCopy", () => {
  it("copies every primitive but a symbol as it is, at any depth", () => {
    const leaves = [
      null,
      true,
      "a\0",
      "\ud800",
      -0,
      NaN,
      Infinity,
      1n,
      undefined,
    ]
    const value = { "\0": leaves, b: { c: undefined } }
    const copy = plainCopy(value)
    expect(copy).toStrictEqual({ value })
    expect(copy!.value).not.toBe(value)
    for (const leaf of leaves)
      expect(plainCopy(leaf)).toStrictEqual({ value: leaf })
  })

  it("has no copy for a value that is not plain data", () => {
    const cyclic: unknown[] = []
    cyclic.push({ cyclic })
    const bad = [
      Symbol("s"),
      () => 1,
      new Date(0),
      new Map(),
      cyclic,
      new Array(1),
      { [Symbol("s")]: 1 },
      revoked(),
      Object.defineProperty({}, "a", {
        enumerable: true,
        get: () => {
          throw new Error("getter")
        },
      }),
    ]
    for (const value of bad)
      for (const at of [value, [value], { a: value }])
        expect(plainCopy(at)).toBeUndefined()
  })
})
