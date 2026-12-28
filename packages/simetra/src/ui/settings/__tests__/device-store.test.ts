// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createDeviceStore,
  firstFrameSettings,
  INITIAL_SETTINGS,
} from "../device-store"

const A = "user-a"
const B = "user-b"

beforeEach(() => localStorage.clear())
afterEach(() => {
  vi.restoreAllMocks()
  document.cookie = "simetra-interface=; Path=/; Max-Age=0"
})

describe("the store of a user", () => {
  it("keeps a value for this user alone", () => {
    const a = createDeviceStore(window, A)
    a.write("theme", () => "dark")
    a.write("menuCollapsed", () => true)
    expect(createDeviceStore(window, A).read("theme")).toBe("dark")
    expect(createDeviceStore(window, B).read("theme")).toBe("system")
    expect(createDeviceStore(window, B).read("menuCollapsed")).toBe(false)
  })

  it.each([
    ["not JSON", "{"],
    ["a later format", '{"format":2,"value":"dark"}'],
    ["a value out of the list", '{"format":1,"value":"\\"><script>"}'],
    ["no record", "null"],
  ])("%s: the initial value, and the text survives a new choice", (_, raw) => {
    localStorage.setItem(`simetra:theme:${A}`, raw)
    const store = createDeviceStore(window, A)
    expect(store.read("theme")).toBe("system")
    store.write("theme", () => "light")
    expect(store.read("theme")).toBe("light")
    expect(localStorage.getItem(`simetra:theme:${A}:unread`)).toBe(raw)
  })

  it("one change — one notice, in this tab and from another; an equal value — none", () => {
    const store = createDeviceStore(window, A)
    const heard = vi.fn()
    const stop = store.subscribe(heard)
    store.write("theme", () => "dark")
    store.write("theme", () => "dark")
    expect(heard).toHaveBeenCalledTimes(1)
    const from = (key: string | null) =>
      window.dispatchEvent(new StorageEvent("storage", { key }))
    from(`simetra:theme:${A}`)
    expect(heard).toHaveBeenCalledTimes(2)
    from(`simetra:theme:${B}`)
    from("another")
    expect(heard).toHaveBeenCalledTimes(2)
    from(null)
    expect(heard).toHaveBeenCalledTimes(3)
    stop()
    from(null)
    expect(heard).toHaveBeenCalledTimes(3)
  })

  it("a full or closed storage: the choice lives in the tab", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError")
    })
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("closed", "SecurityError")
    })
    const store = createDeviceStore(window, A)
    expect(store.read("theme")).toBe("system")
    store.write("theme", () => "dark")
    expect(store.read("theme")).toBe("dark")
    // Після виходу й нового входу у вкладці — теж, а іншій людині — ні.
    expect(createDeviceStore(window, A).read("theme")).toBe("dark")
    expect(createDeviceStore(window, B).read("theme")).toBe("system")

    // Місце звільнилось, і новіше вибрала інша вкладка.
    vi.restoreAllMocks()
    const key = `simetra:theme:${A}`
    localStorage.setItem(key, '{"format":1,"value":"light"}')
    store.subscribe(() => {})
    window.dispatchEvent(new StorageEvent("storage", { key }))
    expect(store.read("theme")).toBe("light")
  })

  it("a key out of the table is refused", () => {
    expect(() => createDeviceStore(window, A).read("tabs" as never)).toThrow(
      "ui.device-setting-unknown"
    )
  })
})

describe("the lists of records", () => {
  const page = { object: "Catalog.Task", key: "k1", used: 1 }

  it("of a scope: another scope and another user have their own", () => {
    const store = createDeviceStore(window, A)
    store.write("openPages", () => [page], "s1")
    expect(store.read("openPages", "s1")).toEqual([page])
    expect(store.read("openPages", "s2")).toEqual([])
    expect(store.read("openPages")).toEqual([])
    expect(createDeviceStore(window, B).read("openPages", "s1")).toEqual([])
    // Записи людини — не для сервера.
    expect(document.cookie).not.toContain("Catalog.Task")
  })

  it("an open report keeps what the person chose; broken settings leave the page", () => {
    const id = "00000000-0000-4000-8000-000000000001"
    const settings = {
      ...{ variant: id, period: { from: "2026-12-01", to: null } },
      ...{ parts: [{ rows: [{ groups: [] }] }], measures: [id] },
    }
    const bare = { object: "Report.Sales", key: "v1", used: 1 }
    const report = { ...bare, settings }
    const store = createDeviceStore(window, A)
    store.write("openPages", () => [
      report,
      { ...report, key: "v2", settings: { variant: "gone" } as never },
      { ...report, key: "v3", settings: null as never },
    ])
    expect(createDeviceStore(window, A).read("openPages")).toEqual([
      report,
      { ...bare, key: "v2" },
      { ...bare, key: "v3" },
    ])
    // Вибране однією людиною інша на цьому пристрої не бачить.
    expect(createDeviceStore(window, B).read("openPages")).toEqual([])
  })

  it("the filters switched off, the look and the saved variant stay beside the settings; broken ones leave alone", () => {
    const look = { format: [], screen: [] }
    const id = "00000000-0000-4000-8000-000000000001"
    const settings = {
      ...{ variant: id, period: { from: "2026-12-01", to: null } },
      ...{ parts: [{ rows: [{ groups: [] }] }], measures: [id] },
    }
    const off = [
      { where: { attribute: id, op: "in" as const, value: ["secret"] } },
    ]
    const report = { object: "Report.Sales", key: "v1", used: 1, settings }
    const base = { version: 3, versionEpoch: "e", bodySeen: true as const }
    const own = { id: "own", name: "Mine", base }
    const store = createDeviceStore(window, A)
    store.write("openPages", () => [
      { ...report, off, own },
      { ...report, key: "v2", off: [{ where: { op: "in" } }] as never },
      { ...report, key: "v3", look },
      { ...report, key: "v4", off, look: { view: "green" } as never },
      // База без побаченого тіла стерла б чужу зміну.
      { ...report, key: "v5", own: { ...own, base: { version: 3 } } as never },
    ])
    expect(createDeviceStore(window, A).read("openPages")).toEqual([
      { ...report, off, own },
      { ...report, key: "v2" },
      { ...report, key: "v3", look },
      { ...report, key: "v4", off },
      { ...report, key: "v5" },
    ])
    // Ключі записів у відборі бачить лише та людина, яка їх вибрала.
    expect(createDeviceStore(window, B).read("openPages")).toEqual([])
    expect(document.cookie).not.toContain("secret")
  })

  it("the same object until the text changes; a change starts from what another tab wrote", () => {
    const store = createDeviceStore(window, A)
    const other = createDeviceStore(window, A)
    store.write("recentRecords", () => [{ object: "a", key: "1" }])
    expect(store.read("recentRecords")).toBe(store.read("recentRecords"))
    other.write("recentRecords", (now) => [{ object: "a", key: "2" }, ...now])
    expect(store.read("recentRecords").map(({ key }) => key)).toEqual([
      "2",
      "1",
    ])
  })

  it("one notice for a list of any scope", () => {
    const store = createDeviceStore(window, A)
    const heard = vi.fn()
    store.subscribe(heard)
    for (const key of [
      `simetra:openPages:${A}:s1`,
      `simetra:openPages:${A}:s1:unread`,
      `simetra:openPages:${A}2:s1`,
    ])
      window.dispatchEvent(new StorageEvent("storage", { key }))
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it("only an object and a key come out; what is not a record is left out, the rest stays", () => {
    const value = [
      { ...page, name: "Secret" },
      page,
      { object: "Catalog.Task", key: "" },
      { object: 7, key: "k" },
      { object: "Catalog.Task", key: "k".repeat(201), used: 1 },
      { object: "Catalog.Task", key: "k2", used: "1" },
      null,
      "x",
      ...Array.from({ length: 30 }, (_, n) => ({ ...page, key: `n${n}` })),
    ]
    localStorage.setItem(
      `simetra:openPages:${A}`,
      JSON.stringify({ format: 1, value })
    )
    const read = createDeviceStore(window, A).read("openPages")
    expect(read).toHaveLength(20)
    expect(read[0]).toEqual(page)
    expect(read[1]!.key).toBe("n0")
    localStorage.setItem(
      `simetra:recentRecords:${A}`,
      JSON.stringify({ format: 1, value: [{ ...page, name: "Secret" }] })
    )
    expect(createDeviceStore(window, A).read("recentRecords")).toEqual([
      { object: page.object, key: page.key },
    ])
  })
})

describe("the copy for the server", () => {
  it("holds the first-frame keys and whose they are, nothing else", () => {
    const store = createDeviceStore(window, A)
    store.write("theme", () => "dark")
    const [, text] = document.cookie.split("=")
    expect(JSON.parse(decodeURIComponent(text!))).toEqual({
      format: 1,
      subject: A,
      theme: "dark",
      density: "regular",
      menuCollapsed: false,
    })
    expect(firstFrameSettings(`x=1; ${document.cookie}`, A)).toEqual({
      ...INITIAL_SETTINGS,
      theme: "dark",
    })
    // Інша людина цього браузера свого ще не вибирала.
    expect(firstFrameSettings(document.cookie, B)).toEqual(INITIAL_SETTINGS)
  })

  it("a user who comes after another writes the own copy at once", () => {
    createDeviceStore(window, A).write("theme", () => "dark")
    createDeviceStore(window, B).subscribe(() => {})
    expect(document.cookie).toContain(B)
    expect(document.cookie).not.toContain(A)
  })

  it.each([
    [null],
    [""],
    ["simetra-interface=%"],
    ["simetra-interface=null"],
    [
      `simetra-interface=${encodeURIComponent('{"format":2,"subject":"user-a","theme":"dark"}')}`,
    ],
  ])("%s: the initial settings", (cookies) => {
    expect(firstFrameSettings(cookies, A)).toEqual(INITIAL_SETTINGS)
  })

  it("a raw value never comes out, and the others stay", () => {
    const text = JSON.stringify({
      format: 1,
      subject: A,
      theme: '"><script>',
      density: "compact",
      menuCollapsed: "yes",
    })
    expect(
      firstFrameSettings(`simetra-interface=${encodeURIComponent(text)}`, A)
    ).toEqual({ theme: "system", density: "compact", menuCollapsed: false })
  })
})

it("the tabs of cards: only a record with a tab is taken, once, up to the limit", () => {
  const one = (key: unknown, tab: unknown) => ({
    object: "Catalog.A",
    key,
    tab,
  })
  const value = [
    one("1", "main"),
    one("1", "lines"),
    one("2", 5),
    one(3, "lines"),
    { ...one("4", "lines"), extra: true },
    ...Array.from({ length: 30 }, (_, n) => one(`x${n}`, "lines")),
  ]
  localStorage.setItem(
    `simetra:cardTabs:${A}`,
    JSON.stringify({ format: 1, value })
  )
  const kept = createDeviceStore(window, A).read("cardTabs")
  expect(kept).toHaveLength(20)
  expect(kept.slice(0, 2)).toEqual([one("1", "main"), one("4", "lines")])
  expect(createDeviceStore(window, B).read("cardTabs")).toEqual([])
})
