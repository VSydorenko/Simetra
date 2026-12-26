import { describe, expect, it } from "vitest"
import {
  neighbour,
  opened,
  shownPages,
  visited,
  without,
  type OpenPage,
  type RecordRef,
} from "../frame/record-lists"

const ref = (key: string, object = "Catalog.Task"): RecordRef => ({
  object,
  key,
})
const keys = (records: readonly RecordRef[]) => records.map(({ key }) => key)
const open = (...names: string[]) =>
  names.reduce<readonly OpenPage[]>(
    (pages, name) => opened(pages, ref(name)),
    []
  )
const names = (count: number) =>
  Array.from({ length: count }, (_, n) => `p${n}`)

describe("the open pages", () => {
  it("keep the order of opening; a page shown again keeps its place", () => {
    expect(keys(open("a", "b", "c", "a"))).toEqual(["a", "b", "c"])
    // Той самий ключ іншого об'єкта — інший запис.
    expect(opened(open("a"), ref("a", "Catalog.Org"))).toHaveLength(2)
  })

  it("the 21st page closes the one unused for longest, not the first opened", () => {
    const pages = opened(open(...names(20), "p0"), ref("new"))
    expect(pages).toHaveLength(20)
    expect(keys(pages)).toEqual(["p0", ...names(20).slice(2), "new"])
  })

  it("showing the last page again changes nothing", () => {
    const pages = open("a", "b")
    expect(opened(pages, ref("b"))).toBe(pages)
  })

  it.each([
    ["the first", "a", "b"],
    ["one between", "b", "c"],
    ["the last", "c", "b"],
    ["one not there", "x", undefined],
  ])(
    "closed %s: the next is on the right, else on the left",
    (_, key, next) => {
      expect(neighbour(open("a", "b", "c"), ref(key))?.key).toBe(next)
    }
  )

  it("the only one has no neighbour", () => {
    expect(neighbour(open("a"), ref("a"))).toBeUndefined()
  })

  it("the active page is shown also when another tab closed it", () => {
    const pages = without(open("a", "b"), ref("a"))
    expect(keys(shownPages(pages, ref("a")))).toEqual(["b", "a"])
    expect(shownPages(pages, ref("b"))).toBe(pages)
    expect(shownPages(pages, undefined)).toBe(pages)
    expect(without(pages, ref("x"))).toBe(pages)
  })
})

it("the recent records: the last visited first, once, at most 20", () => {
  const all = [...names(21), "p5"].reduce<readonly RecordRef[]>(
    (records, name) => visited(records, ref(name)),
    []
  )
  expect(all).toHaveLength(20)
  expect(keys(all).slice(0, 3)).toEqual(["p5", "p20", "p19"])
  expect(keys(all)).not.toContain("p0")
  expect(visited(all, ref("p5"))).toBe(all)
})
