import { describe, expect, it } from "vitest"
import {
  lastOf,
  neighbour,
  opened,
  shownPages,
  visited,
  withChoice,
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

it("a drill leaves first, though it was used last, and stays a drill", () => {
  const drill = (pages: readonly OpenPage[], name: string) =>
    opened(pages, ref(name), undefined, true)
  const full = drill(drill(open(...names(18)), "d1"), "d2")
  const next = opened(full, ref("new"))
  expect(keys(next)).toEqual([...names(18), "d2", "new"])
  // Щойно відкрита не йде сама; повернення й новий вибір ознаки не знімають.
  const shown = opened(drill(next, "d3"), ref("d3"))
  expect(keys(shown)).toEqual([...names(18), "new", "d3"])
  const settings = { variant: "v" } as unknown as OpenPage["settings"]
  const [last] = withChoice(opened(shown, ref("p0")), ref("d3"), {
    settings,
  }).slice(-1)
  expect(last).toMatchObject({ key: "d3", derived: true, settings })
  expect(lastOf(shown, "Catalog.Task")?.key).toBe("new")
  // Без розшифровок — як завжди.
  expect(keys(opened(open(...names(20)), ref("new")))[0]).toBe("p1")
})

describe("what is chosen in an open report", () => {
  const settings = { variant: "v" } as unknown as NonNullable<
    OpenPage["settings"]
  >
  const off = [{ where: { attribute: "f", op: "isNull" as const } }]
  const report = ref("r", "Report.Sales")

  it("a filter switched off is kept, also when the settings did not change", () => {
    const pages = opened([], report, { settings })
    const kept = withChoice(pages, report, { settings, off })
    expect(kept).toEqual([{ ...report, used: 1, settings, off }])
    expect(withChoice(kept, report, { settings, off })).toBe(kept)
    // Наступне відвідування сторінки його не губить.
    expect(opened([...kept, ...open("a")], report)[0]).toMatchObject({ off })
    expect(withChoice(kept, report, { settings, off: [] })).toEqual(pages)
  })
})
