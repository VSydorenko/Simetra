// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import type { CatalogEntry } from "simetra/model"
import { DataRuntimeProvider, type UseTargetsInput } from "simetra/data/react"
import { createRuntimeHolder } from "../../data/runtime/holder"
import type { DataRuntime } from "../../data/runtime/runtime"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
  task,
  taskValues,
} from "../../data/store/__tests__/core-support"
import { createFakeSource } from "../../data/store/testing/fake-source"
import { serverEvents } from "../../data/store/testing/server-events"
import {
  createTestRuntime,
  readGrant,
  testCatalog,
} from "../../data/store/testing/test-runtime"
import { catalogRights } from "../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../catalog"
import { useRecordTitles } from "../record-title"

// Хук над справжнім ядром. Оракул — те, що прочитала б людина, у кожному кадрі:
// текст назви або стан.

const COUNTRY = "Catalog.Country"
/** Без скоупу: лише про такий об'єкт клієнт сам знає, що права немає. */
const country: CatalogEntry = {
  ...task,
  id: "00000000-0000-4000-8000-000000000c01",
  name: "Country",
  kindLabel: "country",
  table: { schema: "public", name: "country" },
  scopeKindId: undefined,
  scopeKindName: undefined,
  scopeColumn: undefined,
  attributes: task.attributes.filter((a) => a.name === "title"),
  tabularSections: [],
}
const ENTRIES = [...OBJECTS, country].map((entry) => ({
  ...entry,
  presentation: { attribute: "title" },
  rights: catalogRights(),
}))
const OTHER = "00000000-0000-4000-8000-0000000000b2"

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle(2_000)))

function mount(first: readonly UseTargetsInput[], denied?: string) {
  const fake = createFakeSource({ objects: ENTRIES, epoch: "e".repeat(64) })
  seed(fake, 1, 120)
  fake.insert(TASK, taskValues(900, { org: OTHER, title: "other" }))
  fake.insert(COUNTRY, { ref: key(1), title: "Ukraine" })
  const grant = readGrant(ENTRIES)
  const rights = grant.rights
    .map((r) => (r.object === "country" ? { ...r, scope: null } : r))
    .filter((r) => r.object !== denied)
  fake.rightsSnapshot = {
    ...grant,
    scopeSets: [...grant.scopeSets, { ...grant.scopeSets[0]!, scope: OTHER }],
    rights: [
      ...rights,
      ...rights
        .filter((r) => r.scope !== null)
        .map((r) => ({ ...r, scope: OTHER })),
    ],
  }
  fake.rightsVersion = "1".repeat(64)
  const catalog = testCatalog(ENTRIES)
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const holder = createRuntimeHolder(runtime)
  const frames: Record<string, string>[] = []
  const Probe = ({ input }: { input: readonly UseTargetsInput[] }) => {
    const titleOf = useRecordTitles(input)
    frames.push(
      Object.fromEntries(
        input.flatMap(({ object, keys }) =>
          keys.map((k) => {
            const title = titleOf(object, k)
            return [
              k,
              title.state === "named" ? title.text : `<${title.state}>`,
            ]
          })
        )
      )
    )
    return null
  }
  const tree = (input: readonly UseTargetsInput[]) =>
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        DataRuntimeProvider,
        { holder },
        createElement(Probe, { input })
      )
    )
  const view = render(tree(first))
  return {
    fake,
    events: serverEvents(runtime),
    frames,
    last: () => frames.at(-1)!,
    show: (input: readonly UseTargetsInput[]) => view.rerender(tree(input)),
    /** Скільки разів сервер питали про об'єкт. */
    asked: (name: string) =>
      fake.requestParts
        .flat()
        .filter(
          ({ query }) =>
            query !== undefined &&
            "object" in query &&
            JSON.stringify(query.object).includes(`"${name}"`)
        ).length,
  }
}
const tasks = (...keys: string[]) => [{ object: TASK, keys }]

it("a hundred titles take one view; a title follows the signal", async () => {
  const keys = Array.from({ length: 100 }, (_, i) => key(i + 1))
  const o = mount(tasks(...keys))
  expect(o.last()[key(1)]).toBe("<reading>")
  await flush()
  expect(Object.keys(o.last())).toHaveLength(100)
  expect(o.last()[key(100)]).toBe("t100")
  // Набір ключів ділиться на порції запиту; сто виглядів дали б сто частин.
  expect(o.asked("Task")).toBeLessThanOrEqual(2)
  await act(() => o.events.foreignChange(TASK, key(1), { title: "renamed" }))
  await flush()
  expect(o.last()[key(1)]).toBe("renamed")
})

it("a record deleted, missing or taken away is unavailable, its name in no later frame", async () => {
  const o = mount(tasks(key(1), key(2), key(900), key(999)))
  await flush()
  expect(o.last()).toEqual({
    [key(1)]: "t1",
    [key(2)]: "t2",
    [key(900)]: "other",
    [key(999)]: "<unavailable>",
  })
  await act(() => o.events.rowRemoved(TASK, key(2)))
  await flush()
  expect(o.last()[key(2)]).toBe("<unavailable>")
  const from = o.frames.length
  o.fake.rightsSnapshot = readGrant(ENTRIES)
  await act(() => o.events.rightsNarrowed())
  await flush()
  const later = o.frames.slice(from)
  expect(later.length).toBeGreaterThan(0)
  for (const frame of later) expect(frame[key(900)]).not.toBe("other")
  expect(o.last()).toMatchObject({
    [key(1)]: "t1",
    [key(900)]: "<unavailable>",
  })
})

it("while the core confirms the rows after a change of rights they are read, not denied", async () => {
  const o = mount(tasks(key(1)))
  await flush()
  await act(() => o.events.rightsNarrowed({ hold: true }))
  await flush()
  expect(o.last()).toEqual({ [key(1)]: "<reading>" })
})

it("the set grew while the rows are confirmed, and its read failed: unreadable, not «reading» for ever", async () => {
  const o = mount(tasks(key(1)))
  await flush()
  await act(() => o.events.rightsNarrowed({ hold: true }))
  await flush()
  expect(o.last()).toEqual({ [key(1)]: "<reading>" })
  o.fake.hold = () => true
  o.show(tasks(key(1), key(2)))
  await flush()
  expect(o.last()).toEqual({ [key(1)]: "<reading>", [key(2)]: "<reading>" })
  let failed = 0
  await act(async () => {
    for (; o.fake.pending.length > 0; failed++) {
      o.fake.take().fail("command.unavailable")
      await settle()
    }
  })
  expect(failed).toBeGreaterThan(0)
  expect(o.last()).toEqual({
    [key(1)]: "<unreadable>",
    [key(2)]: "<unreadable>",
  })
})

it("all access is lost in a live runtime: unavailable, not a failure", async () => {
  const o = mount(tasks(key(1)))
  await flush()
  await act(() => o.events.accessLost())
  await flush()
  expect(o.last()).toEqual({ [key(1)]: "<unavailable>" })
})

it("a failed read is not «no such record»", async () => {
  const o = mount(tasks(key(1)))
  await flush()
  o.fake.hold = () => true
  o.show(tasks(key(1), key(2)))
  await flush()
  await act(async () => {
    o.fake.take().fail("command.unavailable")
    await settle()
  })
  expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "<unreadable>" })
})

it("a build out of date for the object: unreadable, neither denied nor gone", async () => {
  const o = mount(tasks(key(1)))
  await flush()
  await act(() => o.events.kernelChanged(TASK))
  await flush()
  expect(o.last()).toEqual({ [key(1)]: "<unreadable>" })
})

it("an object the user may not read is denied and is not read; one out of the catalog is unavailable", async () => {
  const input = [
    { object: COUNTRY, keys: [key(1)] },
    { object: "Catalog.Gone", keys: [key(3)] },
  ]
  const allowed = mount(input)
  await flush()
  expect(allowed.last()).toEqual({
    [key(1)]: "Ukraine",
    [key(3)]: "<unavailable>",
  })
  expect(allowed.asked("Country")).toBeGreaterThan(0)
  // До знімка прав — «читається», а не «недоступний»: такий зник би з переліку.
  const before = (made: typeof allowed) =>
    made.frames
      .map((frame) => frame[key(1)])
      .filter((t, i, all) => t !== all[i - 1])
  expect(before(allowed)).toEqual(["<reading>", "Ukraine"])
  const denied = mount(input, "country")
  await flush()
  expect(before(denied)).toEqual(["<reading>", "<denied>"])
  expect(denied.asked("Country")).toBe(0)
})
