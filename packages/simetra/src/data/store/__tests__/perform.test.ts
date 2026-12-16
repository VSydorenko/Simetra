import { afterEach, describe, expect, it, vi } from "vitest"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { DataError } from "../../errors"
import type { ServerPort } from "../source"
import type { Mutation, RowView } from "../types"
import {
  OBJECTS,
  S,
  TASK,
  key,
  settle,
  setup,
  task,
  taskValues,
} from "./core-support"

/*
 * Диспетчер `perform` (спека П4-B §7.1 «Пакет команди»): над справжнім ядром і
 * фейковим сервером; лічильник `run` показує, що пішло в транспорт.
 */

const EPOCH = "e".repeat(64)

const taskMarked = {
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

async function opened() {
  const runs: unknown[] = []
  const h = setup({
    epoch: EPOCH,
    server: (fake): ServerPort => ({
      read: (items) => fake.server.read(items),
      run(request) {
        runs.push(request)
        return fake.server.run(request)
      },
    }),
    objects: [taskMarked, ...OBJECTS.filter((o) => o !== task)],
  })
  for (let n = 1; n <= 3; n++)
    h.fake.insert(TASK, taskValues(n, { deletionMark: n === 3 }))
  const handle = h.core.view({ kind: "full", object: TASK })
  const unsubscribe = handle.subscribe(() => {})
  await settle()
  const rows = () => handle.getSnapshot().rows
  const row = (n: number) => {
    const r = rows().find((x: RowView) => x.key === key(n))
    if (r === undefined || r.state === "removed") throw new Error("no row")
    return r
  }
  const target = (n: number) => ({
    key: key(n),
    expectedVersion: row(n).version,
  })
  return { h, runs, row, rows, target, unsubscribe }
}

const failure = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}

describe("perform: caller errors", () => {
  it.each([
    [
      "an object outside the catalog",
      "Catalog.Nope",
      "update",
      "data.perform-unknown-object",
    ],
    [
      "a name outside the vocabulary",
      TASK,
      "frobnicate",
      "data.perform-unknown-action",
    ],
    [
      "a standard action the writer does not perform",
      TASK,
      "post",
      "data.perform-not-performable",
    ],
    ["read", TASK, "read", "data.perform-not-performable"],
    ["delete", TASK, "delete", "data.perform-delete-pending"],
  ])("%s is a TypeError with its code", async (_name, object, action, code) => {
    const t = await opened()
    const error = failure(() =>
      t.h.core.perform(object, action, t.target(1), { values: {} })
    )
    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toContain(code)
    expect(t.runs).toHaveLength(0)
    t.unsubscribe()
  })

  it("an action with a target of the wrong form is a TypeError", async () => {
    const t = await opened()
    for (const [action, target] of [
      ["create", t.target(1)],
      ["update", { new: true as const }],
      ["markDeletion", { new: true as const }],
    ] as const) {
      const error = failure(() =>
        t.h.core.perform(TASK, action, target, { mark: true })
      )
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain("data.perform-target-mismatch")
    }
    t.unsubscribe()
  })

  it("markDeletion without a boolean mark is a TypeError", async () => {
    const t = await opened()
    for (const payload of [
      undefined,
      {},
      { mark: "yes" as unknown as boolean },
    ]) {
      const error = failure(() =>
        t.h.core.perform(TASK, "markDeletion", t.target(1), payload)
      )
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain("data.perform-mark-required")
    }
    expect(t.runs).toHaveLength(0)
    t.unsubscribe()
  })

  it("tabularSections in update and create is a TypeError, not in markDeletion", async () => {
    const t = await opened()
    const payload = { values: {}, tabularSections: {}, mark: true }
    for (const [action, target] of [
      ["update", t.target(1)],
      ["create", { new: true as const }],
    ] as const) {
      const error = failure(() =>
        t.h.core.perform(TASK, action, target, payload)
      )
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain(
        "data.perform-tabular-sections-pending"
      )
    }
    expect(t.runs).toHaveLength(0)
    const m = t.h.core.perform(TASK, "markDeletion", t.target(1), payload)
    expect((await m.settled).ok).toBe(true)
    t.unsubscribe()
  })

  it("a bad expectedVersion is a DataError", async () => {
    const t = await opened()
    const error = failure(() =>
      t.h.core.perform(TASK, "update", { key: key(1), expectedVersion: 0 }, {})
    )
    expect(error).toBeInstanceOf(DataError)
    expect((error as DataError).code).toBe("data.version-required")
    t.unsubscribe()
  })
})

describe("perform: dispatch", () => {
  it("update goes to update with the target and the values", async () => {
    const t = await opened()
    const m = t.h.core.perform(TASK, "update", t.target(1), {
      values: { title: "changed" },
    })
    expect((await m.settled).ok).toBe(true)
    await settle()
    expect(t.runs).toHaveLength(1)
    expect(t.row(1).values.title).toBe("changed")
    t.unsubscribe()
  })

  it("create goes to create with the values", async () => {
    const t = await opened()
    const m = t.h.core.perform(
      TASK,
      "create",
      { new: true },
      { values: { org: S, title: "new" } }
    )
    expect((await m.settled).ok).toBe(true)
    await settle()
    expect(t.runs).toHaveLength(1)
    expect(t.rows()).toHaveLength(4)
    t.unsubscribe()
  })

  it("markDeletion goes to markDeletion, not to update", async () => {
    const t = await opened()
    const m = t.h.core.perform(TASK, "markDeletion", t.target(1), {
      mark: true,
    })
    expect((await m.settled).ok).toBe(true)
    await settle()
    expect(t.runs).toHaveLength(1)
    expect(t.row(1).values.deletionMark).toBe(true)
    t.unsubscribe()
  })

  it("a confirmed row already in the target mark settles locally, without a run", async () => {
    const t = await opened()
    const m = t.h.core.perform(TASK, "markDeletion", t.target(1), {
      mark: false,
    })
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
    expect(t.runs).toHaveLength(0)
    t.unsubscribe()
  })
})

describe("perform: selection", () => {
  it("is one independent mutation per target, in the order of the targets", async () => {
    const t = await opened()
    const ms = t.h.core.perform(TASK, "update", [t.target(2), t.target(1)], {
      values: { title: "same" },
    })
    expect(ms).toHaveLength(2)
    expect(new Set(ms.map((m: Mutation) => m.id)).size).toBe(2)
    const results = await Promise.all(ms.map((m: Mutation) => m.settled))
    expect(results.every((r) => r.ok)).toBe(true)
    await settle()
    expect(t.runs).toHaveLength(2)
    expect(t.row(1).values.title).toBe("same")
    expect(t.row(2).values.title).toBe("same")
    expect(t.row(3).values.title).toBe("t3")
    t.unsubscribe()
  })

  it("skips only the rows already in the target mark", async () => {
    const t = await opened()
    const ms = t.h.core.perform(
      TASK,
      "markDeletion",
      [t.target(1), t.target(3)],
      { mark: true }
    )
    const results = await Promise.all(ms.map((m: Mutation) => m.settled))
    expect(results[1]).toEqual({ ok: true, rows: [undefined] })
    expect(t.runs).toHaveLength(1)
    t.unsubscribe()
  })

  it("an empty selection gives []", async () => {
    const t = await opened()
    expect(t.h.core.perform(TASK, "markDeletion", [], { mark: true })).toEqual(
      []
    )
    t.unsubscribe()
  })

  it("a bad target after a good one starts nothing", async () => {
    const t = await opened()
    const before = t.row(1).values.title
    const error = failure(() =>
      t.h.core.perform(
        TASK,
        "update",
        [t.target(1), { key: key(2), expectedVersion: 0 }],
        { values: { title: "x" } }
      )
    )
    expect(error).toBeInstanceOf(DataError)
    await settle()
    expect(t.runs).toHaveLength(0)
    expect(t.row(1).values.title).toBe(before)
    t.unsubscribe()
  })
})
