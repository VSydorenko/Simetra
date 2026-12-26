import { afterEach, describe, expect, it, vi } from "vitest"
import { CommandFailure, type CommandError } from "simetra/model"
import { catalogEntryAttribute } from "../../../model/runtime/__tests__/entries"
import { DataError } from "../../errors"
import type { ServerPort } from "../source"
import type { Mutation, RowView } from "../types"
import {
  OBJECTS,
  ORG,
  ROOT_OBJECTS,
  S,
  TASK,
  key,
  settle,
  setup,
  task,
  taskValues,
  mutationOf,
  isValued,
} from "./core-support"

/*
 * Диспетчер `perform` (`docs/architecture/client-write.md` «Пакет команди»): над справжнім ядром і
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
  // Запуск можна притримати або відмовити, щоб ключ лишився зайнятим чи
  // потрапив у журнал станом `failed`/`conflict`.
  const port = {
    hold: false,
    refuse: undefined as CommandError | undefined,
    queue: [] as (() => void)[],
    release() {
      for (const go of port.queue.splice(0)) go()
    },
  }
  const h = setup({
    epoch: EPOCH,
    server: (fake): ServerPort => ({
      read: (items) => fake.server.read(items),
      run(request) {
        runs.push(request)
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
  })
  for (let n = 1; n <= 3; n++)
    h.fake.insert(TASK, taskValues(n, { deletionMark: n === 3 }))
  const handle = h.core.view({ kind: "full", object: TASK })
  const unsubscribe = handle.subscribe(() => {})
  await settle()
  const rows = () => handle.getSnapshot().rows
  const row = (n: number) => {
    const r = rows().find((x: RowView) => x.key === key(n))
    if (r === undefined || !isValued(r)) throw new Error("no row")
    return r
  }
  const target = (n: number) => ({
    key: key(n),
    expectedVersion: row(n).version,
  })
  return { h, runs, port, row, rows, target, unsubscribe }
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
      "data.unknown-object",
    ],
    [
      "a name outside the vocabulary",
      TASK,
      "frobnicate",
      "data.perform-unknown-action",
    ],
    [
      "post of an object without posting",
      TASK,
      "post",
      "data.perform-not-performable",
    ],
    ["read", TASK, "read", "data.perform-not-performable"],
    ["delete", TASK, "delete", "data.perform-delete-pending"],
  ])("%s is a DataError with its code", async (_name, object, action, code) => {
    const t = await opened()
    const error = failure(() =>
      t.h.core.perform(object, action, t.target(1), { values: {} })
    )
    expect(error).toBeInstanceOf(DataError)
    expect(error).toMatchObject({ code: code })
    expect(t.runs).toHaveLength(0)
    t.unsubscribe()
  })

  it("an action with a target of the wrong form is a DataError", async () => {
    const t = await opened()
    for (const [action, target] of [
      ["create", t.target(1)],
      ["update", { new: true as const }],
      ["markDeletion", { new: true as const }],
    ] as const) {
      const error = failure(() =>
        t.h.core.perform(TASK, action, target, { mark: true })
      )
      expect(error).toBeInstanceOf(DataError)
      expect(error).toMatchObject({ code: "data.perform-target-mismatch" })
    }
    t.unsubscribe()
  })

  it("markDeletion without a boolean mark is a DataError", async () => {
    const t = await opened()
    for (const payload of [
      undefined,
      {},
      { mark: "yes" as unknown as boolean },
    ]) {
      const error = failure(() =>
        t.h.core.perform(TASK, "markDeletion", t.target(1), payload)
      )
      expect(error).toBeInstanceOf(DataError)
      expect(error).toMatchObject({ code: "data.perform-mark-required" })
    }
    expect(t.runs).toHaveLength(0)
    t.unsubscribe()
  })

  it("update of an existing row sends the lines whole; markDeletion ignores them", async () => {
    const t = await opened()
    const lines = [{ ref: key(12), qty: 2 }]
    const payload = { values: {}, tabularSections: { lines }, mark: true }
    const saved = t.h.core.perform(TASK, "update", t.target(1), payload)
    expect((await saved.settled).ok).toBe(true)
    expect(t.h.fake.linesOf(TASK, key(1), "lines")).toEqual(lines)
    await settle()
    const none = { tabularSections: { lines: [] }, mark: true }
    const marked = t.h.core.perform(TASK, "markDeletion", t.target(1), none)
    expect((await marked.settled).ok).toBe(true)
    expect(t.h.fake.linesOf(TASK, key(1), "lines")).toEqual(lines)
    await settle()
    const emptied = t.h.core.perform(TASK, "update", t.target(1), none)
    expect((await emptied.settled).ok).toBe(true)
    expect(t.h.fake.linesOf(TASK, key(1), "lines")).toEqual([])
    t.unsubscribe()
  })

  it.each([
    [TASK, { other: [] }, "data.unknown-section"],
    [TASK, { lines: [{ qty: 1 }] }, "data.line-key-invalid"],
    [TASK, { lines: [{ ref: key(9), no: 1 }] }, "data.unknown-attribute"],
    [TASK, { lines: "all" }, "data.perform-payload-invalid"],
    [ORG, { lines: [] }, "data.perform-root-tabular-sections"],
  ])(
    "lines of a new %s, %j: a DataError before the journal",
    async (object, tabularSections, code) => {
      const h = setup({ objects: ROOT_OBJECTS })
      const error = failure(() =>
        h.core.perform(object, "create", { new: true }, {
          values: {},
          tabularSections,
        } as never)
      )
      expect(error).toBeInstanceOf(DataError)
      expect(error).toMatchObject({ code })
      expect(h.inspect.mutations()).toEqual([])
    }
  )

  it.each([
    ["create over an empty selection", "create", [], {}],
    ["create over a selection of new rows", "create", [{ new: true }], {}],
    [
      "markDeletion over an empty selection without mark",
      "markDeletion",
      [],
      {},
    ],
    [
      "update over an empty selection with tabularSections",
      "update",
      [],
      { tabularSections: [] },
    ],
    ["update over a selection of non-rows", "update", [{ new: true }, 5], {}],
  ])(
    "%s is a DataError before any target is read",
    async (_n, action, target, payload) => {
      const t = await opened()
      const error = failure(() =>
        t.h.core.perform(
          TASK,
          action,
          target as unknown as readonly {
            key: string
            expectedVersion: number
          }[],
          payload as never
        )
      )
      expect(error).toBeInstanceOf(DataError)
      expect((error as DataError).code).toMatch(/^data\.perform-/)
      expect(t.runs).toHaveLength(0)
      t.unsubscribe()
    }
  )

  it.each([
    ["null", null],
    ["a string", "values"],
    ["a number", 5],
    ["an array", []],
  ])("a payload that is %s is a coded DataError", async (_n, payload) => {
    const t = await opened()
    for (const [action, target] of [
      ["update", t.target(1)],
      ["markDeletion", t.target(1)],
      ["create", { new: true as const }],
    ] as const) {
      const error = failure(() =>
        t.h.core.perform(TASK, action, target, payload as never)
      )
      expect(error).toBeInstanceOf(DataError)
      expect(error).toMatchObject({ code: "data.perform-payload-invalid" })
    }
    expect(t.runs).toHaveLength(0)
    t.unsubscribe()
  })

  // Перший елемент — правильний рядок, тож відмовляє лише перевірка рівня
  // виклику (`every(isRow)`), а не перевірка цілі.
  it.each([[5], [null], [{ new: true }]])(
    "a selection with a good row and then %j is a target-mismatch before any run",
    async (bad) => {
      const t = await opened()
      const error = failure(() =>
        t.h.core.perform(
          TASK,
          "update",
          [t.target(1), bad] as unknown as readonly {
            key: string
            expectedVersion: number
          }[],
          { values: { title: "x" } }
        )
      )
      expect(error).toBeInstanceOf(DataError)
      expect(error).toMatchObject({ code: "data.perform-target-mismatch" })
      expect(t.runs).toHaveLength(0)
      t.unsubscribe()
    }
  )

  it("the fixes of the refusals name the exact entry", async () => {
    const t = await opened()
    const message = (action: string) =>
      (
        failure(() =>
          t.h.core.perform(TASK, action, t.target(1), { values: {} })
        ) as Error
      ).message
    expect(message("post")).toContain(`post, which ${TASK} does not have`)
    const unknown = message("frobnicate")
    for (const name of ["update", "create", "markDeletion"])
      expect(unknown).toMatch(new RegExp(`performs only [^.]*\\b${name}\\b`))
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

/*
 * Операцію перебудовано поле за полем, а `versionEpoch` необов'язкове: його
 * пропуску компілятор не покаже. Мутація чужої епохи версії черги не бере.
 */
describe("perform: the pair of the target reaches the journal", () => {
  // Черга рухає версію лише позначки: `update` без бази йде від версії цілі.
  it.each([
    {
      action: "update",
      payload: { values: { title: "second" } },
      movedIn: [],
    },
    { action: "markDeletion", payload: { mark: true }, movedIn: [EPOCH] },
  ])("$action", async ({ action, payload, movedIn }) => {
    for (const versionEpoch of [EPOCH, "f".repeat(64)]) {
      const moved = (movedIn as string[]).includes(versionEpoch)
      const t = await opened()
      const target = t.target(1)
      t.port.hold = true
      const first = t.h.core.perform(TASK, "update", target, {
        values: { title: "first" },
      })
      const second = t.h.core.perform(
        TASK,
        action,
        { ...target, versionEpoch },
        payload
      )
      for (let i = 0; i < 2; i++) {
        t.port.release()
        await settle()
      }
      const written = await first.settled
      if (!written.ok) throw new Error("the first write is refused")
      const [after] = written.writtenVersions
      expect(after).toBeGreaterThan(target.expectedVersion)
      expect(await second.settled).toMatchObject({ ok: moved })
      expect(t.runs[1]).toMatchObject({
        operation: {
          action,
          expectedVersion: moved ? after : target.expectedVersion,
        },
        versionEpoch,
      })
      expect(t.row(1).values.title).toBe("first")
      t.unsubscribe()
    }
  })

  it("a target of a selection with a versionEpoch that is not an epoch starts nothing", async () => {
    const t = await opened()
    for (const [action, payload] of [
      ["update", { values: { title: "x" } }],
      ["markDeletion", { mark: true }],
    ] as const)
      expect(
        failure(() =>
          t.h.core.perform(
            TASK,
            action,
            [t.target(1), { ...t.target(2), versionEpoch: "x" }],
            payload
          )
        )
      ).toMatchObject({ code: "data.version-required" })
    await settle()
    expect(t.runs).toHaveLength(0)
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

  it("create sends the lines in the same run; the server keeps them with the row", async () => {
    const t = await opened()
    const lines = [
      { ref: key(12), qty: 2, comment: "b" },
      { ref: key(11), qty: 1 },
    ]
    const m = t.h.core.perform(
      TASK,
      "create",
      { new: true, key: key(9) },
      { values: { org: S, title: "new" }, tabularSections: { lines } }
    )
    expect((await m.settled).ok).toBe(true)
    expect(t.runs).toHaveLength(1)
    // Фізичні колонки рядка в порядку показу; іншого в рядку немає.
    expect(t.runs[0]).toMatchObject({
      operation: {
        action: "create",
        id: key(9),
        tabularSections: {
          [task.tabularSections[0]!.id]: [
            { id: key(12), qty: 2, comment: "b" },
            { id: key(11), qty: 1 },
          ],
        },
      },
    })
    expect(t.h.fake.linesOf(TASK, key(9), "lines")).toEqual(lines)
    t.unsubscribe()
  })

  it("markDeletion goes to markDeletion, not to update", async () => {
    const t = await opened()
    const m = t.h.core.perform(TASK, "markDeletion", t.target(1), {
      mark: true,
    })
    expect(await m.settled).toMatchObject({ ok: true, key: key(1) })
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
    expect(await m.settled).toEqual({
      ok: true,
      key: key(1),
      rows: [undefined],
      writtenVersions: [undefined],
    })
    expect(t.runs).toHaveLength(0)
    t.unsubscribe()
  })
})

// Входи рішення `noop` обчислює диспетчер: власна мутація ключа і
// підтвердженість рядка. Кожен тест червоніє, якщо відповідний вхід
// відкинути, бо тоді намір користувача губиться тихо.
describe("perform: the inputs of the local noop", () => {
  it("a key busy with a held run is not a noop: the unmark queues behind the mark", async () => {
    const t = await opened()
    t.port.hold = true
    const first = t.h.core.perform(TASK, "markDeletion", t.target(1), {
      mark: true,
    })
    await settle()
    expect(t.runs).toHaveLength(1)
    // Підтверджена позначка ще `false`, але ключ зайнятий.
    expect(t.row(1).values.deletionMark).toBe(false)
    const second = t.h.core.perform(TASK, "markDeletion", t.target(1), {
      mark: false,
    })
    t.port.hold = false
    t.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    expect(second.id).not.toBe(first.id)
    await second.settled
    await settle()
    expect(t.runs).toHaveLength(2)
    t.unsubscribe()
  })

  it.each(["command.forbidden", "command.conflict"] as const)(
    "a key whose mutation is %s in the journal (key free) is not a noop",
    async (code) => {
      const t = await opened()
      t.port.refuse = { code, fate: "not_applied" } as CommandError
      const first = t.h.core.perform(TASK, "markDeletion", t.target(1), {
        mark: true,
      })
      expect((await first.settled).ok).toBe(false)
      await settle()
      t.port.refuse = undefined
      expect(t.row(1).values.deletionMark).toBe(false)
      const second = t.h.core.perform(TASK, "markDeletion", t.target(1), {
        mark: false,
      })
      await second.settled
      await settle()
      expect(t.runs).toHaveLength(2)
      t.unsubscribe()
    }
  )

  // Стан, де `keyBusy` істинне, а запису журналу немає: «Скасувати» відмови,
  // поки перечитування підтвердження відмови ще тримає ключ. Підтверджений
  // рядок має позначку = `mark`, тож без `busy` намір губився б як `noop`.
  it("a key held by the re-read of a cancelled refusal is not a noop", async () => {
    const t = await opened()
    t.port.refuse = {
      code: "command.forbidden",
      fate: "not_applied",
    } as CommandError
    t.h.fake.hold = () => true
    const first = t.h.core.perform(TASK, "markDeletion", t.target(1), {
      mark: true,
    })
    expect((await first.settled).ok).toBe(false)
    await settle()
    t.port.refuse = undefined
    const shown = t.row(1)
    expect(mutationOf(shown)?.state).toBe("failed")
    mutationOf(shown)!.cancel!()
    await settle()
    // Запису журналу вже немає, перечитування ще тримає ключ.
    expect(mutationOf(t.row(1))).toBeUndefined()
    expect(t.h.inspect.mutations()).toEqual([])
    expect(t.h.inspect.keyBusy(TASK, key(1))).toBe(true)
    expect(t.row(1).values.deletionMark).toBe(false)
    const second = t.h.core.perform(TASK, "markDeletion", t.target(1), {
      mark: false,
    })
    t.h.fake.hold = undefined
    t.h.fake.deliverAll()
    await second.settled
    await settle()
    expect(t.runs).toHaveLength(2)
    t.unsubscribe()
  })

  it("an unconfirmed row (another version epoch) already in the mark is not a noop", async () => {
    const t = await opened()
    const target = t.target(1)
    // Читання під іншою епохою версій перемикає сесію: рядки стають `stale`,
    // доки їх не підтвердить нове читання.
    t.h.fake.epoch = "f".repeat(64)
    t.h.fake.insert(TASK, taskValues(9))
    const other = t.h.core.view({ kind: "keys", object: TASK, keys: [key(9)] })
    const stop = other.subscribe(() => {})
    await settle()
    t.h.fake.hold = () => true
    const m = t.h.core.perform(TASK, "markDeletion", target, { mark: false })
    await settle()
    expect(t.runs).toHaveLength(1)
    t.h.fake.hold = undefined
    void m
    stop()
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
    // Ключ результату — ключ своєї цілі.
    expect(results.map((r) => r.ok && r.key)).toEqual([key(2), key(1)])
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
    expect(results[0]).toMatchObject({ ok: true, key: key(1) })
    expect(results[1]).toEqual({
      ok: true,
      key: key(3),
      rows: [undefined],
      writtenVersions: [undefined],
    })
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
