import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { catalogIndex } from "simetra/model"
import { catalogEntry } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import { includeSteps } from "../include"
import type { FakeReadLog, FakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type RowView,
  type ViewSpec,
} from "../types"
import {
  ORG,
  TASK,
  isCard,
  isPage,
  key,
  org,
  task,
  keysOf,
  readsOf,
  settle,
  setup,
  taskValues,
  watch,
  isValued,
} from "./core-support"

const EA = "a".repeat(64)
const RELEASE = DEFAULT_CORE_LIMITS.releaseDelayMs

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

/*
 * `include` тим самим запитом (`docs/architecture/client-data.md` «Швидкодія»): цілі приходять
 * рядками `included` частини вигляду; системне перечитування шле цілі, які
 * вигляд тримає, частиною `keys` з `known` у тому самому запиті.
 */

const orgKey = (n: number) => key(10_000 + n)
const LIST = { include: ["org"] }
const FULL: ViewSpec = { kind: "full", object: TASK, ...LIST }
const WINDOW: ViewSpec = { kind: "window", object: TASK, ...LIST }

/** Задачі `1..n`, кожна зі своєю організацією; повні рядки списку. */
function seedWithOrgs(fake: FakeSource, count: number) {
  fake.epoch = EA
  for (let n = 1; n <= count; n++) {
    fake.insert(ORG, { ref: orgKey(n) })
    fake.insert(
      TASK,
      taskValues(n, { org: orgKey(n), status: null, subject: null })
    )
  }
}

const includeOf = (read: FakeReadLog) =>
  read.query !== undefined && "include" in read.query
    ? read.query.include
    : undefined

/** Відповідь частини: самі маркери (число чи об'єкт з `$known`). */
const markersOnly = (read: FakeReadLog) =>
  (read.response as { rows: unknown[] }).rows.every(
    (row) =>
      typeof row === "number" ||
      (typeof row === "object" && row !== null && "$known" in row)
  )

/** The key of the `org` target a row shows, `null` for an empty `refs`. */
const orgOf = (row: RowView) =>
  !isValued(row) ? undefined : (row.refs?.org?.key ?? null)

const orgRow = (core: ReturnType<typeof setup>["core"], k: Key) =>
  coreInternals(core).objects.get(ORG)!.rows.get(k)

describe.each([
  ["full", FULL],
  ["window", WINDOW],
])("a %s list with include", (_, spec) => {
  it("opens in one request: the page carries include, no target is read by key", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 3)
    const handle = core.view(spec)
    watch(handle)
    await settle()
    expect(fake.requests).toHaveLength(1)
    expect(fake.log).toHaveLength(1)
    expect(includeOf(fake.log[0]!)).toEqual(["org"])
    expect(readsOf(fake, ORG)).toHaveLength(0)
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      refs: { org: { key: orgKey(1), state: "synced" } },
    })
  })

  it("writes the targets in the commit of the rows of the view", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 2)
    const { seen } = watch(core.view(spec))
    await settle()
    // Перший знімок із рядками вже має цілі: це один `commit`.
    const first = seen.find((s) => s.rows.length > 0)!
    expect(first.rows.map(orgOf)).toEqual([orgKey(1), orgKey(2)])
  })

  it("is the owner of the targets: they leave with the view", async () => {
    const { core, fake, inspect } = setup()
    seedWithOrgs(fake, 2)
    watch(core.view(spec)).unsubscribe()
    await settle()
    expect(inspect.owners(ORG, orgKey(1))).toBe(1)
    vi.advanceTimersByTime(RELEASE)
    expect(inspect.rowCount()).toBe(0)
    expect(inspect.violations()).toEqual([])
  })
})

describe("an adapter without capabilities.include", () => {
  it("reads the targets by key after the page, as before", async () => {
    const { core, fake } = setup({
      adapter: (fake) => ({
        capabilities: { include: false },
        read: fake.adapter.read,
      }),
    })
    seedWithOrgs(fake, 3)
    const handle = core.view(FULL)
    watch(handle)
    await settle()
    expect(includeOf(fake.log[0]!)).toBeUndefined()
    const byKey = readsOf(fake, ORG)
    expect(byKey).toHaveLength(1)
    expect(keysOf(byKey[0]!.query)).toEqual([orgKey(1), orgKey(2), orgKey(3)])
    expect(fake.requests).toHaveLength(2)
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      refs: { org: { key: orgKey(1) } },
    })
  })
})

describe("the next page of a window", () => {
  it("asks no include and reads only the absent targets in the next request", async () => {
    const { core, fake } = setup({ limits: { windowPage: 2 } })
    fake.epoch = EA
    for (const n of [1, 2, 4]) fake.insert(ORG, { ref: orgKey(n) })
    // Задача 3 посилається на ціль першої сторінки: її не дочитуємо.
    const orgs = [1, 2, 1, 4]
    orgs.forEach((o, i) =>
      fake.insert(
        TASK,
        taskValues(i + 1, { org: orgKey(o), status: null, subject: null })
      )
    )
    const handle = core.view(WINDOW)
    watch(handle)
    await settle()
    expect(fake.log).toHaveLength(1)
    handle.loadAfter()
    await settle()
    const [, page, targets] = fake.log
    expect(isPage(page!)).toBe(true)
    expect(includeOf(page!)).toBeUndefined()
    expect(keysOf(targets!.query)).toEqual([orgKey(4)])
    expect(targets!.request).toBeGreaterThan(page!.request)
    expect(handle.getSnapshot().rows.map(orgOf)).toEqual([
      orgKey(1),
      orgKey(2),
      orgKey(1),
      orgKey(4),
    ])
  })
})

describe("a full list over its first page", () => {
  it("takes the targets of the further pages in the next request", async () => {
    const { core, fake } = setup({ limits: { fullPageSize: 2 } })
    seedWithOrgs(fake, 3)
    const handle = core.view(FULL)
    watch(handle)
    await settle()
    const [first, second, targets] = fake.log
    expect(includeOf(first!)).toEqual(["org"])
    expect(includeOf(second!)).toBeUndefined()
    expect(keysOf(targets!.query)).toEqual([orgKey(3)])
    expect(handle.getSnapshot().rows.map(orgOf)).toEqual([
      orgKey(1),
      orgKey(2),
      orgKey(3),
    ])
  })
})

describe.each([
  ["full", FULL],
  ["window", WINDOW],
])("the system re-read of a %s list with include", (_, spec) => {
  async function opened(count = 3) {
    const h = setup()
    seedWithOrgs(h.fake, count)
    const handle = h.core.view(spec)
    watch(handle)
    await settle()
    return { ...h, handle }
  }

  it("is one request with markers for the rows and for the targets", async () => {
    const { core, fake, handle, inspect } = await opened()
    const shown = JSON.stringify(handle.getSnapshot().rows)
    const requests = fake.requests.length
    const from = fake.log.length
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(fake.requests.length).toBe(requests + 1)
    const reads = fake.log.slice(from)
    expect(reads).toHaveLength(2)
    const page = reads.find(isPage)!
    const targets = reads.find((r) => keysOf(r.query).length > 0)!
    // Цілі `include` `known` не беруть, тож частина вигляду йде без `include`.
    expect(includeOf(page)).toBeUndefined()
    expect(targets.known?.keys).toHaveLength(3)
    expect(markersOnly(page)).toBe(true)
    expect(markersOnly(targets)).toBe(true)
    expect(JSON.stringify(handle.getSnapshot().rows)).toBe(shown)
    expect(inspect.violations()).toEqual([])
  })

  it("is one request more, only with the new ids, when a reference changed", async () => {
    const { core, fake, handle } = await opened()
    fake.insert(ORG, { ref: orgKey(9) })
    fake.edit(TASK, key(1), { org: orgKey(9) })
    const requests = fake.requests.length
    const from = fake.log.length
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(fake.requests.length).toBe(requests + 2)
    const fresh = fake.log
      .slice(from)
      .filter((r) => keysOf(r.query).length > 0 && r.known === undefined)
    expect(fresh.map((r) => keysOf(r.query))).toEqual([[orgKey(9)]])
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      refs: { org: { key: orgKey(9) } },
    })
  })

  it("marks a held target the keys part did not answer as removed", async () => {
    const { core, fake, handle } = await opened()
    // Ціль зникла для читача (RLS чи видалення): частина `keys` її не віддає.
    fake.remove(ORG, orgKey(1))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(orgRow(core, orgKey(1))?.removed).toBeDefined()
    const [first, second] = handle.getSnapshot().rows
    expect(first).toMatchObject({ key: key(1), refs: { org: null } })
    expect(second).toMatchObject({ refs: { org: { key: orgKey(2) } } })
  })
})

describe("a full list whose reference changed", () => {
  it("lets the old target go out of the held ones", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 2)
    fake.insert(ORG, { ref: orgKey(9) })
    watch(core.view(FULL))
    await settle()
    fake.edit(TASK, key(1), { org: orgKey(9) })
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const [s] = [...coreInternals(core).registry.subsets()]
    expect([...s!.included.get(ORG)!].sort()).toEqual(
      [orgKey(2), orgKey(9)].sort()
    )
  })
})

// Несумісна ціль `include` живої частини нічого не пише й не стає
// `removed`: ні коли була такою до запиту, ні коли стала, поки відповідь
// летіла.
describe("an incompatible include target", () => {
  it("is not asked for and is not written when it was incompatible before the request", async () => {
    const { core, fake, inspect } = setup()
    seedWithOrgs(fake, 2)
    core.staleClient(ORG)
    const handle = core.view(FULL)
    watch(handle)
    await settle()
    expect(includeOf(fake.log[0]!)).toBeUndefined()
    expect(readsOf(fake, ORG)).toHaveLength(0)
    expect(orgRow(core, orgKey(1))).toBeUndefined()
    expect(handle.getSnapshot().rows).toHaveLength(2)
    expect(handle.getSnapshot().rows[0]).toMatchObject({ refs: { org: null } })
    expect(inspect.violations()).toEqual([])
  })

  it("writes nothing and removes no key when it became incompatible while the answer was in flight", async () => {
    const { core, fake } = setup({ limits: { fullPageSize: 2 } })
    seedWithOrgs(fake, 3)
    const handle = core.view(FULL)
    watch(handle)
    await settle()
    expect(orgRow(core, orgKey(1))?.removed).toBeUndefined()
    // Ціль першої сторінки зникла на сервері: відповідь її не віддасть, і
    // без захисту ключ став би `removed` уже несумісної цілі.
    fake.remove(ORG, orgKey(1))
    // Дочитування цілей третьої задачі стоїть: між відповіддю сторінок і
    // застосуванням ціль стає несумісною.
    fake.hold = (read) => read.object === ORG
    handle.refresh()
    await settle()
    const targets = fake.take()
    core.staleClient(ORG)
    targets.answer()
    await settle()
    expect(orgRow(core, orgKey(1))?.removed).toBeUndefined()
    expect(handle.getSnapshot().rows).toHaveLength(3)
  })
})

// Картка має власний `include` (`client-data.md` «Швидкодія», «`include` тим самим запитом»): цілі — тим самим запитом.
describe("a card with its own include", () => {
  const CARD: ViewSpec = { kind: "card", object: TASK, key: key(1), ...LIST }
  const SECTION: ViewSpec = {
    kind: "section",
    object: TASK,
    owner: key(1),
    section: "lines",
  }

  it("validates include as a list does: a bad attribute is a DataError, a form with include is another form", () => {
    const { core } = setup()
    expect(() => core.view({ ...CARD, include: ["title"] })).toThrow(
      expect.objectContaining({ code: "data.include-not-ref" })
    )
    expect(core.view(CARD)).not.toBe(
      core.view({ kind: "card", object: TASK, key: key(1) })
    )
    expect(core.view(CARD)).toBe(core.view({ ...CARD, include: ["org"] }))
  })

  it("opens directly, without a list, in one request with its targets", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 2)
    const handle = core.view(CARD)
    watch(handle)
    await settle()
    expect(fake.requests).toEqual([1])
    expect(includeOf(fake.log[0]!)).toEqual(["org"])
    expect(readsOf(fake, ORG)).toHaveLength(0)
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      refs: { org: { key: orgKey(1), state: "synced" } },
    })
  })

  it("goes with the lines of its owner in one request", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 2)
    fake.setLines(TASK, key(1), "lines", [
      { ref: key(901), qty: 1, lineNumber: 1 },
    ])
    watch(core.view(FULL))
    await settle()
    const requests = fake.requests.length
    const card = core.view(CARD)
    watch(card)
    watch(core.view(SECTION))
    await settle()
    expect(fake.requests.length).toBe(requests + 1)
    // Рядок 22: той самий один запит, і ТЧ несе ще частину шапки (3 частини).
    expect(fake.requests.at(-1)).toBe(3)
    expect(fake.log.slice(-3).some((r) => includeOf(r) !== undefined)).toBe(
      true
    )
    expect(card.getSnapshot().rows[0]).toMatchObject({
      refs: { org: { key: orgKey(1) } },
    })
  })

  it("re-reads unchanged in one request, the targets as markers", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 2)
    watch(core.view(CARD))
    await settle()
    const requests = fake.requests.length
    const from = fake.log.length
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(fake.requests.length).toBe(requests + 1)
    const reads = fake.log.slice(from)
    expect(reads).toHaveLength(2)
    expect(reads.every((r) => includeOf(r) === undefined)).toBe(true)
    expect(reads.every(markersOnly)).toBe(true)
  })

  it("re-reads a changed reference in one more request with only the new id; the old target leaves", async () => {
    const { core, fake, inspect } = setup()
    seedWithOrgs(fake, 2)
    fake.insert(ORG, { ref: orgKey(9) })
    const handle = core.view(CARD)
    watch(handle)
    await settle()
    fake.edit(TASK, key(1), { org: orgKey(9) })
    const requests = fake.requests.length
    const from = fake.log.length
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    // Звірка — два запити; третій — перевірка лінивих полів змонтованої
    // картки, бо версія рядка зросла (`client-data.md` «Сховища, власність рядка й версія», «Часткове злиття»).
    const revalidation = fake.log
      .slice(from)
      .filter((r) => r.request < requests + 2)
    expect(new Set(revalidation.map((r) => r.request)).size).toBe(2)
    const fresh = revalidation.filter(
      (r) => keysOf(r.query).length > 0 && r.known === undefined
    )
    expect(fresh.map((r) => keysOf(r.query))).toEqual([[orgKey(9)]])
    const [s] = [...coreInternals(core).registry.subsets()]
    expect([...s!.included.get(ORG)!]).toEqual([orgKey(9)])
    expect(inspect.owners(ORG, orgKey(1))).toBe(0)
  })

  it("marks a held target the keys part did not answer as removed", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 1)
    const handle = core.view(CARD)
    watch(handle)
    await settle()
    fake.remove(ORG, orgKey(1))
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(orgRow(core, orgKey(1))?.removed).toBeDefined()
    expect(handle.getSnapshot().rows[0]).toMatchObject({ refs: { org: null } })
  })
})

describe("a card opened from the row of a list", () => {
  const CARD: ViewSpec = { kind: "card", object: TASK, key: key(1), ...LIST }
  // Без лінивих полів картку не дочитує ніщо інше, крім самої цілі.
  const EAGER = [
    catalogEntry({
      attributes: task.attributes.filter((a) => a.load !== "lazy"),
    }),
    org,
  ]

  /** The list is read, then the card is opened over it; its own read is held. */
  async function overList(list: ViewSpec, objects = [task, org]) {
    const h = setup({ objects })
    seedWithOrgs(h.fake, 2)
    const shown = watch(h.core.view(list))
    await settle()
    h.fake.hold = isCard
    const handle = h.core.view(CARD)
    const card = watch(handle)
    await settle()
    const release = async () => {
      shown.unsubscribe()
      vi.advanceTimersByTime(RELEASE)
      await settle()
    }
    return { ...h, handle, card, release }
  }

  it("keeps the targets after the list is released, until its own release", async () => {
    const { handle, card, release, inspect } = await overList(FULL)
    await release()
    expect(inspect.owners(ORG, orgKey(2))).toBe(0)
    expect(handle.getSnapshot().rows.map(orgOf)).toEqual([orgKey(1)])
    card.unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    expect(inspect.rowCount()).toBe(0)
    expect(inspect.violations()).toEqual([])
  })

  it("reads the targets the list did not hold", async () => {
    const { fake, handle } = await overList(
      { kind: "full", object: TASK },
      EAGER
    )
    expect(handle.getSnapshot().rows.map(orgOf)).toEqual([null])
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot().rows.map(orgOf)).toEqual([orgKey(1)])
  })

  /** Changes of the header the list brings; the card must not read for them. */
  async function changeHeader({ core, fake }: ReturnType<typeof setup>) {
    fake.hold = undefined
    for (const title of ["a", "b", "c"]) {
      fake.edit(TASK, key(1), { title })
      core.view({ kind: "full", object: TASK }).refresh()
      await settle()
    }
  }

  it.each([
    ["the list did not hold", { kind: "full", object: TASK }],
    ["was purged", FULL],
  ] as const)(
    "asks once for a target the server does not return: it %s",
    async (_, list) => {
      const h = await overList(list, EAGER)
      const { core, fake, handle } = h
      fake.remove(ORG, orgKey(1))
      if (list === FULL) {
        core.commit((w) => w.purge(ORG, { keys: [orgKey(1)] }), core.token())
        // Список без `include` змінює шапку, а цілей не несе.
        watch(core.view({ kind: "full", object: TASK }))
      }
      await settle()
      for (const read of [...fake.pending]) read.answer()
      await changeHeader(h)
      expect(handle.getSnapshot().rows).toMatchObject([
        { values: { title: "c" }, refs: { org: null } },
      ])
      expect(fake.log.filter(isCard)).toHaveLength(1)
    }
  )

  it("does not show a target the rights took away, nor bring it back with the older answer", async () => {
    const { core, fake, handle, release, inspect } = await overList(FULL)
    fake.remove(ORG, orgKey(1))
    core.commit((w) => w.purge(ORG, { keys: [orgKey(1)] }), core.token())
    expect(handle.getSnapshot().rows.map(orgOf)).toEqual([null])
    await release()
    for (const read of [...fake.pending]) read.answer(read.issuedAt)
    await settle()
    expect(handle.getSnapshot().rows.map(orgOf)).toEqual([null])
    expect(inspect.violations()).toEqual([])
  })
})

describe("a window whose reference changed", () => {
  it("keeps the old target held and reads the new id in the next request", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 2)
    fake.insert(ORG, { ref: orgKey(9) })
    watch(core.view(WINDOW))
    await settle()
    fake.edit(TASK, key(1), { org: orgKey(9) })
    const requests = fake.requests.length
    const from = fake.log.length
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(fake.requests.length).toBe(requests + 2)
    const fresh = fake.log
      .slice(from)
      .filter((r) => keysOf(r.query).length > 0 && r.known === undefined)
    expect(fresh.map((r) => keysOf(r.query))).toEqual([[orgKey(9)]])
    expect(fresh[0]!.request).toBe(requests + 1)
    const [s] = [...coreInternals(core).registry.subsets()]
    expect([...s!.included.get(ORG)!].sort()).toEqual(
      [orgKey(1), orgKey(2), orgKey(9)].sort()
    )
  })
})

describe("a row of the answer whose put is rejected", () => {
  it("does not own its target", async () => {
    const { core, fake, inspect } = setup()
    seedWithOrgs(fake, 2)
    watch(core.view({ kind: "keys", object: TASK, keys: [key(1)] }))
    // Ціль уже в сховищі: без відбору живих ключів її позначило б `removed`.
    watch(core.view({ kind: "keys", object: ORG, keys: [orgKey(1)] }))
    await settle()
    fake.remove(ORG, orgKey(1))
    // Ключ стає `removed` у польоті читання: його рядок у відповіді відхилено
    // (епоха позначки новіша за старт), тож ціль вигляд брати не мусить.
    fake.hold = (read) => read.object === TASK
    const full = core.view(FULL)
    watch(full)
    await settle()
    const page = fake.take()
    core.commit(
      (w) => w.apply(TASK, { rows: [], absent: [key(1)] }, 1_000_000_000, EA),
      core.token()
    )
    page.answer()
    await settle()
    expect(
      coreInternals(core).objects.get(TASK)!.rows.get(key(1))?.removed
    ).toBeDefined()
    const subset = [...coreInternals(core).registry.subsets()].find(
      (s) => s.form.spec.kind === "full"
    )!
    expect([...(subset.included.get(ORG) ?? [])]).toEqual([orgKey(2)])
    // Власник цілі — лише вигляд за ключем; ціль не `removed` цим читанням.
    expect(inspect.owners(ORG, orgKey(1))).toBe(1)
    expect(orgRow(core, orgKey(1))?.removed).toBeUndefined()
  })
})

describe("include: a Ref target outside the client catalog", () => {
  // Законний вихід компілятора (приклад — `Document.Task.assignee` у домені з
  // прийнятими джерелами: ціль `CustomTable.Membership` без контракту).
  it("refuses with data.include-not-ref, not an unreachable Error", () => {
    const entry = catalogEntry()
    const attribute = entry.attributes.find((a) => a.ref !== undefined)!
    const index = catalogIndex([entry])
    expect(index.byId.has(attribute.ref!.object)).toBe(false)
    expect(() => includeSteps(entry, index, [attribute.name])).toThrow(
      expect.objectContaining({ code: "data.include-not-ref" })
    )
  })
})
