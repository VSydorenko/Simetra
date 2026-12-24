import { afterEach, describe, expect, it, vi } from "vitest"
import {
  CommandFailure,
  type CatalogEntry,
  type CommandError,
} from "simetra/model"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { coreInternals } from "../core"
import type { ServerPort } from "../source"
import type {
  CoreLimits,
  MutationResult,
  RowView,
  Values,
  ViewSpec,
} from "../types"
import {
  OBJECTS,
  TASK,
  task,
  taskValues,
  isCard,
  isKeys,
  isPage,
  key,
  settle,
  setup,
  watch,
  mutationOf as rowMutationOf,
  isValued,
} from "./core-support"

/*
 * Власний підтверджений запис (`update`, `markDeletion`) судить рядок відповіді
 * фільтром живих видів `full`/`window` (`docs/architecture/client-data.md` «Стани рядка й правило
 * стабільності», «Суд власного запису — одна точка»): рядок, якого
 * фільтр не приймає, виходить зі складу без перечитування; прийнятий рядок зі
 * зміненим полем сортування лишається на місці, а вигляд показує
 * `needsRefresh`, доки значення не повернеться. Чужі й системні зміни
 * складу не міняють.
 */

const EPOCH = "e".repeat(64)

// Позначка видалення у фікстурі не є атрибутом: додаємо її як фільтровне поле,
// яким `markDeletion` виводить рядок з вигляду (фейковий сервер пише її в рядок).
const taskMarked: CatalogEntry = {
  ...task,
  attributes: [
    ...task.attributes,
    catalogEntryAttribute({
      name: "deletionMark",
      column: "deletion_mark",
      type: "Boolean",
    }),
  ],
}

afterEach(() => {
  vi.useRealTimers()
})

type Harness = ReturnType<typeof setup>

interface Port {
  /** Holds each `run` until {@link Port.release}; the server writes then. */
  hold: boolean
  refuse: CommandError | undefined
  queue: (() => void)[]
  release(): void
}

const keysIn = (rows: readonly RowView[]) => rows.map((r) => r.key)
const versionOf = (rows: readonly RowView[], k: string) => {
  const row = rows.find((r) => r.key === k)
  if (row === undefined || !isValued(row)) throw new Error("no row")
  return row.version
}

const full = (attribute: string, value: unknown): ViewSpec => ({
  kind: "full",
  object: TASK,
  where: { attribute, op: "eq", value },
})
const unmarked = (kind: "full" | "window"): ViewSpec => ({
  kind,
  object: TASK,
  ...(kind === "window" ? { orderBy: [] } : {}),
  where: { attribute: "deletionMark", op: "eq", value: false },
})
const byTitle = (kind: "full" | "window"): ViewSpec => ({
  kind,
  object: TASK,
  orderBy: [{ attribute: "title", direction: "asc" }],
})

async function opened(
  specs: readonly ViewSpec[],
  rows = 3,
  limits?: Partial<CoreLimits>
) {
  const port: Port = {
    hold: false,
    refuse: undefined,
    queue: [],
    release() {
      for (const go of port.queue.splice(0)) go()
    },
  }
  const h = setup({
    epoch: EPOCH,
    server: (fake): ServerPort => ({
      read: (items) => fake.server.read(items),
      run(request) {
        const serve = () =>
          port.refuse === undefined
            ? fake.server.run(request)
            : Promise.reject(new CommandFailure(port.refuse))
        if (!port.hold) return serve()
        return new Promise((resolve, reject) =>
          port.queue.push(() => void serve().then(resolve, reject))
        )
      },
    }),
    objects: [taskMarked, ...OBJECTS.filter((o) => o !== task)],
    ...(limits === undefined ? {} : { limits }),
  })
  for (let n = 1; n <= rows; n++)
    h.fake.insert(TASK, taskValues(n, { deletionMark: false }))
  const views = specs.map((spec) => {
    const handle = h.core.view(spec)
    return { handle, ...watch(handle) }
  })
  await settle()
  return { h, views, port }
}

const rowsOf = (v: {
  handle: { getSnapshot(): { rows: readonly RowView[] } }
}) => v.handle.getSnapshot().rows

/** Reads of any form after `from`: an own write must need none to leave a view. */
const readsSince = (h: Harness, from: number) =>
  h.fake.log.slice(from).filter((r) => isKeys(r) || isCard(r) || isPage(r))

async function ok(h: Harness, m: { settled: Promise<MutationResult> }) {
  const result = await m.settled
  expect(result.ok).toBe(true)
  await settle()
  expect(h.inspect.violations()).toEqual([])
}

describe("an own confirmed write is judged by the filter of the live views (client-data.md «Стани рядка й правило стабільності»)", () => {
  it.each(["full", "window"] as const)(
    "markDeletion leaves a %s view that keeps unmarked rows only, without a re-read",
    async (kind) => {
      const { h, views } = await opened([unmarked(kind)])
      const [view] = views
      const version = versionOf(rowsOf(view!), key(2))
      const from = h.fake.log.length
      await ok(
        h,
        h.core.markDeletion(TASK, key(2), true, { expectedVersion: version })
      )
      expect(keysIn(rowsOf(view!))).toEqual([key(1), key(3)])
      expect(readsSince(h, from)).toEqual([])
      expect(view!.handle.getSnapshot().needsRefresh).toBe(false)
    }
  )

  it.each(["full", "window"] as const)(
    "update of a filter field leaves a %s view; a view that still accepts the row is untouched",
    async (kind) => {
      const spec: ViewSpec =
        kind === "full"
          ? {
              kind,
              object: TASK,
              where: { attribute: "title", op: "eq", value: "t2" },
            }
          : {
              kind,
              object: TASK,
              orderBy: [],
              where: { attribute: "title", op: "eq", value: "t2" },
            }
      const all: ViewSpec = { kind: "full", object: TASK }
      const { h, views } = await opened([spec, all])
      const [view, wide] = views
      expect(keysIn(rowsOf(view!))).toEqual([key(2)])
      const before = wide!.handle.getSnapshot()
      const version = versionOf(rowsOf(view!), key(2))
      const from = h.fake.log.length
      await ok(
        h,
        h.core.update(
          TASK,
          key(2),
          { title: "other" },
          { expectedVersion: version }
        )
      )
      expect(keysIn(rowsOf(view!))).toEqual([])
      expect(readsSince(h, from)).toEqual([])
      // Вигляд без фільтра рядок тримає, його склад не змінено.
      expect(keysIn(rowsOf(wide!))).toEqual(keysIn(before.rows))
    }
  )

  it.each(["full", "window"] as const)(
    "update of a sort field of a row the %s view still accepts keeps it in place and sets needsRefresh; the same value does not",
    async (kind) => {
      const { h, views } = await opened([byTitle(kind)])
      const [view] = views
      const order = keysIn(rowsOf(view!))
      // Контроль: поле сортування записано тим самим значенням — без прапорця.
      const control = versionOf(rowsOf(view!), key(1))
      await ok(
        h,
        h.core.update(
          TASK,
          key(1),
          { title: "t1" },
          { expectedVersion: control }
        )
      )
      expect(keysIn(rowsOf(view!))).toEqual(order)
      expect(view!.handle.getSnapshot().needsRefresh).toBe(false)
      const version = versionOf(rowsOf(view!), key(1))
      const from = h.fake.log.length
      await ok(
        h,
        h.core.update(
          TASK,
          key(1),
          { title: "zzz" },
          { expectedVersion: version }
        )
      )
      expect(keysIn(rowsOf(view!))).toEqual(order)
      expect(view!.handle.getSnapshot().needsRefresh).toBe(true)
      expect(readsSince(h, from)).toEqual([])
    }
  )

  it("a refused own write changes no composition", async () => {
    const { h, views } = await opened([unmarked("full"), unmarked("window")])
    const m = h.core.markDeletion(TASK, key(2), true, { expectedVersion: 9999 })
    const result = await m.settled
    await settle()
    expect(result.ok).toBe(false)
    for (const view of views) {
      expect(keysIn(rowsOf(view))).toEqual([key(1), key(2), key(3)])
      expect(view.handle.getSnapshot().needsRefresh).toBe(false)
    }
  })

  it("a window page left empty by the exit is dropped: no crash, loadAfter reads the next key", async () => {
    const { h, views } = await opened([unmarked("window")], 4, {
      windowPage: 1,
    })
    const [view] = views
    // Сторінка 1 — один ключ: після виходу вона порожня.
    expect(keysIn(rowsOf(view!))).toEqual([key(1)])
    const version = versionOf(rowsOf(view!), key(1))
    await ok(
      h,
      h.core.markDeletion(TASK, key(1), true, { expectedVersion: version })
    )
    expect(keysIn(rowsOf(view!))).toEqual([])
    expect(view!.handle.getSnapshot().status).not.toBe("error")
    view!.handle.loadAfter()
    await settle()
    expect(view!.handle.getSnapshot().status).not.toBe("error")
    expect(keysIn(rowsOf(view!))).toEqual([key(2)])
  })

  it("two loaded window pages: an exit from the first keeps the second page's keys in order", async () => {
    const { h, views } = await opened([unmarked("window")], 4, {
      windowPage: 2,
    })
    const [view] = views
    view!.handle.loadAfter()
    await settle()
    expect(keysIn(rowsOf(view!))).toEqual([key(1), key(2), key(3), key(4)])
    const version = versionOf(rowsOf(view!), key(2))
    await ok(
      h,
      h.core.markDeletion(TASK, key(2), true, { expectedVersion: version })
    )
    expect(keysIn(rowsOf(view!))).toEqual([key(1), key(3), key(4)])
    const pages = [...coreInternals(h.core).registry.subsets()].flatMap((s) =>
      s.window === undefined ? [] : [s.window.pages]
    )
    expect(pages.map((p) => p.map((page) => page.keys))).toEqual([
      [[key(1)], [key(3), key(4)]],
    ])
  })
})

describe("foreign and system changes keep the stability rule (client-data.md «Стани рядка й правило стабільності»)", () => {
  it.each(["full", "window"] as const)(
    "a foreign mark of a row and the system re-read keep the row in a %s view; the view only needs a refresh",
    async (kind) => {
      const { h, views } = await opened([unmarked(kind)])
      const [view] = views
      h.fake.edit(TASK, key(2), { deletionMark: true })
      await h.core.revalidate(TASK, { visibleOnly: false })
      await settle()
      expect(keysIn(rowsOf(view!))).toEqual([key(1), key(2), key(3)])
      expect(view!.handle.getSnapshot().needsRefresh).toBe(true)
    }
  )

  it("another view of the same object is not judged by an own write that its filter accepts", async () => {
    const { h, views } = await opened([full("title", "t1"), unmarked("full")])
    const [kept, other] = views
    const before = kept!.handle.getSnapshot()
    const version = versionOf(rowsOf(other!), key(2))
    await ok(
      h,
      h.core.markDeletion(TASK, key(2), true, { expectedVersion: version })
    )
    expect(kept!.handle.getSnapshot()).toBe(before)
    expect(keysIn(rowsOf(other!))).toEqual([key(1), key(3)])
  })
})

describe("one judgement point: the key queue empties (client-data.md «Стани рядка й правило стабільності»)", () => {
  const filtered = full("title", "t2")
  const update = (
    h: Harness,
    values: Values,
    version: number,
    baseValues: Values
  ) =>
    h.core.update(TASK, key(2), values, {
      expectedVersion: version,
      baseValues,
    })

  it.each([
    ["the last mutation takes the row out of the filter", "other", false],
    ["the last mutation brings the row back", "t2", true],
  ] as const)(
    "a queued successor starts from the row A left in place and settles ok; %s",
    async (_, title, stays) => {
      const { h, views, port } = await opened([filtered])
      const [view] = views
      const version = versionOf(rowsOf(view!), key(2))
      port.hold = true
      const a = update(h, { title: "gone" }, version, { title: "t2" })
      await settle()
      const b = update(h, { title }, version, { title: "gone" })
      await settle()
      port.release()
      await settle()
      // A осіла, але черга ключа не порожня: рядок лишається у виглядах.
      expect((await a.settled).ok).toBe(true)
      expect(keysIn(rowsOf(view!))).toEqual([key(2)])
      port.hold = false
      port.release()
      const result = await b.settled
      await settle()
      expect(result.ok).toBe(true)
      expect(keysIn(rowsOf(view!))).toEqual(stays ? [key(2)] : [])
      expect(h.inspect.violations()).toEqual([])
    }
  )

  /** A moves the row out of the filter, the queued B on the same key is refused. */
  async function refused(code: CommandError["code"]) {
    const { h, views, port } = await opened([filtered])
    const [view] = views
    const version = versionOf(rowsOf(view!), key(2))
    port.hold = true
    const a = update(h, { title: "gone" }, version, { title: "t2" })
    await settle()
    const b = update(h, { notes: "x" }, version, { notes: "body 2" })
    await settle()
    port.release()
    await settle()
    expect((await a.settled).ok).toBe(true)
    expect(keysIn(rowsOf(view!))).toEqual([key(2)])
    port.hold = false
    // Сервер відмовляє з відкатом — `not_applied`; обрив — `unknown`.
    port.refuse = {
      code,
      fate: code === "command.unavailable" ? "unknown" : "not_applied",
    } as CommandError
    port.release()
    expect((await b.settled).ok).toBe(false)
    await settle()
    port.refuse = undefined
    return { h, view: view!, port }
  }
  const mutationOf = (view: {
    handle: { getSnapshot(): { rows: readonly RowView[] } }
  }) => {
    const row = rowsOf(view)[0]
    if (row === undefined || row.state === "removed") throw new Error("no row")
    return rowMutationOf(row)
  }

  it.each([
    ["command.conflict", "conflict", "cancel"],
    ["command.forbidden", "failed", "cancel"],
    ["command.unavailable", "unknown", "dismiss"],
  ] as const)(
    "a refusal (%s) left unresolved keeps the refused edit where the user saw it; resolving it judges A's confirmed row and the row leaves",
    async (code, state, action) => {
      const { h, view } = await refused(code)
      expect(keysIn(rowsOf(view))).toEqual([key(2)])
      expect(mutationOf(view)?.state).toBe(state)
      mutationOf(view)![action]!()
      await settle()
      expect(keysIn(rowsOf(view))).toEqual([])
      expect(h.inspect.violations()).toEqual([])
    }
  )

  it("a retry of the refused B that settles ok judges B's confirmed row", async () => {
    // `retry` — лише за повторюваним кодом T0.
    const { h, view } = await refused("command.busy")
    expect(keysIn(rowsOf(view))).toEqual([key(2)])
    const again = mutationOf(view)!.retry!()
    expect((await again!.settled).ok).toBe(true)
    await settle()
    expect(keysIn(rowsOf(view))).toEqual([])
    expect(h.inspect.violations()).toEqual([])
  })

  it.each(["command.conflict", "command.forbidden"] as const)(
    "a refused last mutation (%s) does not judge a foreign row the refusal re-read brought: the last confirmed row of A does, and the foreign exit from the filter is a needsRefresh once the refusal is resolved",
    async (code) => {
      const { h, views, port } = await opened([filtered])
      const [view] = views
      const version = versionOf(rowsOf(view!), key(2))
      port.hold = true
      const a = update(h, { notes: "a" }, version, { notes: "body 2" })
      await settle()
      const b = h.core.update(
        TASK,
        key(2),
        { notes: "b" },
        { expectedVersion: version }
      )
      await settle()
      port.release()
      await settle()
      expect((await a.settled).ok).toBe(true)
      expect(keysIn(rowsOf(view!))).toEqual([key(2)])
      h.fake.edit(TASK, key(2), { title: "foreign" })
      port.hold = false
      port.refuse = { code, fate: "not_applied" }
      port.release()
      expect((await b.settled).ok).toBe(false)
      await settle()
      expect(keysIn(rowsOf(view!))).toEqual([key(2)])
      // Доки відмова в черзі, вихід з фільтра вирішує журнал.
      expect(view!.handle.getSnapshot().needsRefresh).toBe(false)
      // Відмову розв'язано: судить підтверджений рядок A (він приймається),
      // а не чужий рядок, який приніс перечитування після відмови.
      const row = rowsOf(view!)[0]
      if (row === undefined || row.state === "removed") throw new Error("row")
      rowMutationOf(row)!.cancel!()
      await settle()
      expect(keysIn(rowsOf(view!))).toEqual([key(2)])
      // Журнал порожній, а видимий чужий рядок фільтр не приймає: складу це не
      // змінює, вигляд просить оновлення.
      expect(view!.handle.getSnapshot().needsRefresh).toBe(true)
      expect(h.inspect.violations()).toEqual([])
    }
  )

  it("a sort change by A, kept by B (the row equals A's answer), gets needsRefresh: it is compared with the values the key was placed by", async () => {
    const { h, views, port } = await opened([byTitle("full")])
    const [view] = views
    const version = versionOf(rowsOf(view!), key(1))
    port.hold = true
    const a = h.core.update(
      TASK,
      key(1),
      { title: "zzz" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    const b = h.core.update(
      TASK,
      key(1),
      { title: "zzz" },
      { expectedVersion: version, baseValues: { title: "zzz" } }
    )
    await settle()
    port.hold = false
    port.release()
    await settle()
    port.release()
    await settle()
    expect((await a.settled).ok && (await b.settled).ok).toBe(true)
    expect(view!.handle.getSnapshot().needsRefresh).toBe(true)
  })

  // Ознака — з видимими значеннями, а не за чергою: наступник, що повертає
  // поле сортування, її знімає.
  it("a sort change by A shows needsRefresh at once, and the queued B that returns the value lifts it", async () => {
    const { h, views, port } = await opened([byTitle("full")])
    const [view] = views
    const version = versionOf(rowsOf(view!), key(1))
    const flag = () => view!.handle.getSnapshot().needsRefresh
    expect(flag()).toBe(false)
    port.hold = true
    const a = h.core.update(
      TASK,
      key(1),
      { title: "zzz" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    const b = h.core.update(
      TASK,
      key(1),
      { title: "t1" },
      { expectedVersion: version, baseValues: { title: "zzz" } }
    )
    await settle()
    port.release()
    await settle()
    expect((await a.settled).ok).toBe(true)
    expect(h.inspect.ownPending(TASK, key(1))).toBe(true)
    expect(flag()).toBe(true)
    port.hold = false
    port.release()
    expect((await b.settled).ok).toBe(true)
    await settle()
    expect(flag()).toBe(false)
  })

  // Перший підтверджений запис черги отримав відповідь `run` над схованими
  // значеннями. Ключ поставлено, поки рядок був видимим, тож значення його
  // місця відомі, і власна зміна поля сортування B судиться за ними.
  it("a queue run whose first own write settled over hidden values: a later write's sort change is compared with the values the key was placed by", async () => {
    const { h, views, port } = await opened([byTitle("full")])
    const [view] = views
    const version = versionOf(rowsOf(view!), key(1))
    // Значення рядка сховано до запису (його перечитування чекає), тож
    // відповідь `run` A доходить без бази: значень сховища перед нею немає.
    h.fake.hold = () => true
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    port.hold = true
    const a = h.core.markDeletion(TASK, key(1), false, {
      expectedVersion: version,
    })
    await settle()
    const b = h.core.update(
      TASK,
      key(1),
      { title: "zzz" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    port.release()
    await settle()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect((await a.settled).ok).toBe(true)
    port.hold = false
    port.release()
    await settle()
    expect((await b.settled).ok).toBe(true)
    await settle()
    expect(keysIn(rowsOf(view!))).toContain(key(1))
    expect(view!.handle.getSnapshot().needsRefresh).toBe(true)
    expect(h.inspect.violations()).toEqual([])
  })

  it("a lazy-field update confirmed by the re-read leaves the view", async () => {
    const { h, views } = await opened([filtered])
    const [view] = views
    const version = versionOf(rowsOf(view!), key(2))
    await ok(
      h,
      h.core.update(
        TASK,
        key(2),
        { title: "other", notes: "x" },
        {
          expectedVersion: version,
          baseValues: { title: "t2", notes: "body 2" },
        }
      )
    )
    expect(keysIn(rowsOf(view!))).toEqual([])
  })
})
