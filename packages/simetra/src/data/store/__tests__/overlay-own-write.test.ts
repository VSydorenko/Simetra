import { afterEach, describe, expect, it, vi } from "vitest"
import type { CatalogEntry } from "simetra/model"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import type { CoreLimits, MutationResult, RowView, ViewSpec } from "../types"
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
} from "./core-support"

/*
 * Власний підтверджений запис (`update`, `markDeletion`) судить рядок відповіді
 * фільтром живих видів `full`/`window` (спека П4-B §6.5, §7.1): рядок, якого
 * фільтр не приймає, виходить зі складу без перечитування; зміна поля
 * сортування лишає рядок на місці з `needsRefresh`. Чужі й системні зміни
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

const keysIn = (rows: readonly RowView[]) => rows.map((r) => r.key)
const versionOf = (rows: readonly RowView[], k: string) => {
  const row = rows.find((r) => r.key === k)
  if (row === undefined || row.state === "removed") throw new Error("no row")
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
  const h = setup({
    epoch: EPOCH,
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
  return { h, views }
}

const rowsOf = (v: {
  handle: { getSnapshot(): { rows: readonly RowView[] } }
}) => v.handle.getSnapshot().rows

/** Reads of any form after `from`: an own write must need none to leave a view. */
const readsSince = (h: Harness, from: number) =>
  h.fake.log.slice(from).filter((r) => isKeys(r) || isCard(r) || isPage(r))

async function ok(m: { settled: Promise<MutationResult> }) {
  const result = await m.settled
  expect(result.ok).toBe(true)
  await settle()
}

describe("an own confirmed write is judged by the filter of the live views (§6.5, §7.1)", () => {
  it.each(["full", "window"] as const)(
    "markDeletion leaves a %s view that keeps unmarked rows only, without a re-read",
    async (kind) => {
      const { h, views } = await opened([unmarked(kind)])
      const [view] = views
      const version = versionOf(rowsOf(view!), key(2))
      const from = h.fake.log.length
      await ok(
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
    "update of a sort field of a row the %s view still accepts keeps it in place and sets needsRefresh; an unrelated field does not",
    async (kind) => {
      const { h, views } = await opened([byTitle(kind)])
      const [view] = views
      const order = keysIn(rowsOf(view!))
      const notes = versionOf(rowsOf(view!), key(1))
      await ok(
        h.core.update(TASK, key(1), { notes: "x" }, { expectedVersion: notes })
      )
      expect(keysIn(rowsOf(view!))).toEqual(order)
      expect(view!.handle.getSnapshot().needsRefresh).toBe(false)
      const version = versionOf(rowsOf(view!), key(1))
      const from = h.fake.log.length
      await ok(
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

  it("a window page left empty by the exit is dropped: no crash, the next pages stay consistent", async () => {
    const { h, views } = await opened([unmarked("window")], 4, {
      windowPage: 1,
    })
    const [view] = views
    // Сторінка 1 — один ключ: після виходу вона порожня.
    const first = keysIn(rowsOf(view!))
    expect(first).toEqual([key(1)])
    const version = versionOf(rowsOf(view!), key(1))
    await ok(
      h.core.markDeletion(TASK, key(1), true, { expectedVersion: version })
    )
    expect(keysIn(rowsOf(view!))).toEqual([])
    expect(view!.handle.getSnapshot().status).not.toBe("error")
    // Подальше читання сторінок працює від збереженого стану.
    await h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(view!.handle.getSnapshot().status).not.toBe("error")
  })
})

describe("foreign and system changes keep the stability rule (§6.5)", () => {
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
      h.core.markDeletion(TASK, key(2), true, { expectedVersion: version })
    )
    expect(kept!.handle.getSnapshot()).toBe(before)
    expect(keysIn(rowsOf(other!))).toEqual([key(1), key(3)])
  })
})
