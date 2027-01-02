import { describe, expect, it } from "vitest"
import { stripeBase } from "../row-stripe"

const rows = (keys: string) => [...keys].map((key) => ({ key }))
/** Рядки зі смугою після переходу від одних рядків до інших. */
const striped = (before: string, now: string, base = 0) => {
  const next = stripeBase(rows(before), rows(now), base)
  return [...now].filter((_, at) => (next + at) % 2 === 1).join("")
}

describe("смуга належить запису", () => {
  // У `abcdef` із нульової основи смугу мають b, d, f.
  it.each([
    ["дочитано знизу", "abcd", "abcdef", "bdf"],
    ["дочитано згори непарно", "abcd", "xabcd", "xbd"],
    ["дочитано згори парно", "abcd", "xyabcd", "ybd"],
    ["обрізано згори непарно", "abcdef", "bcdef", "bdf"],
    ["обрізано згори парно", "abcdef", "cdef", "df"],
    ["обрізано згори й дочитано знизу", "abcd", "defg", "df"],
    ["вставлено на початку, а першого не стало", "abcd", "xbcd", "bd"],
    ["жодного спільного рядка", "abcd", "xyz", "y"],
    ["рядків не було", "", "abc", "b"],
  ])("%s", (_, before, now, expected) => {
    expect(striped(before, now)).toBe(expected)
  })

  it("основу рахує від попередньої, і кілька переходів кольору не міняють", () => {
    const windows = ["cdef", "bcdef", "abcdef", "abcd", "bcd", "cd"]
    let base = 1
    const seen = windows.map((now, at) => {
      if (at > 0) base = stripeBase(rows(windows[at - 1]!), rows(now), base)
      return [...now].filter((__, i) => (base + i) % 2 === 1).join("")
    })
    expect(seen).toEqual(["ce", "ce", "ace", "ac", "c", "c"])
  })
})
