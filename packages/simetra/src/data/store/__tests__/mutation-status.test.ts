import type { CommandError } from "simetra/model"
import { describe, expect, expectTypeOf, it, vi } from "vitest"
import { DataError, what } from "../../errors"
import {
  mutationStatus,
  onMutationStatus,
  outside,
  recordExit,
  settledMutation,
} from "../mutation-status"
import type {
  ClosedError,
  Mutation,
  MutationResult,
  MutationStatus,
} from "../types"
import { TASK, key, settle, type AnyMutationStatus } from "./core-support"
import { K, harness, holdReads, mounted, type Harness } from "./overlay-harness"

/*
 * Стан мутації для хоста: члени union
 * `MutationStatus` рівно з діями свого стану і шляхи виходу поза журнал —
 * `refused` (мутація не ставала в журнал) і `dropped` (вийшла без дії
 * користувача). Справжнє ядро над фейковим сервером.
 */

// Відмова сервера в транзакції з відкатом — `not_applied`; відповідь, що
// загубилась, — `unknown` (`docs/architecture/client-write.md` «Помилки»).
const BUSY = { code: "command.busy", fate: "not_applied" } as const
const CONFLICT = {
  code: "command.conflict",
  reason: "version",
  fate: "not_applied",
} as const
const UNAVAILABLE = { code: "command.unavailable", fate: "unknown" } as const
const SESSION_CHANGED = {
  code: "command.unauthenticated",
  reason: "session-changed",
} as const

/** The fields of a status besides `id`, `state` and `error`, sorted: an `undefined` action is a field. */
const actions = (status: object) =>
  Object.keys(status)
    .filter((name) => name !== "id" && name !== "state" && name !== "error")
    .sort()

const status = (m: Mutation): AnyMutationStatus => mutationStatus(m)

const update = (h: Harness, values: Record<string, unknown>, version: number) =>
  h.core.update(TASK, K, values, { expectedVersion: version })

/** A mounted card whose one update settled with `error`, held in the journal. */
async function refusedIn(error: CommandError) {
  const h = harness()
  const { card, version } = await mounted(h)
  h.port.refuse = error
  const m = update(h, { title: "a" }, version)
  const result = await m.settled
  expect(result.ok).toBe(false)
  await settle()
  h.port.refuse = undefined
  return { h, card, m, version, result }
}

const hide = (h: Harness) =>
  h.core.commit((w) => w.hide(TASK, [K]), h.core.token())

const remove = async (h: Harness, card: { refresh(): void }) => {
  h.fake.setVisibleScopes([])
  card.refresh()
  await settle()
}

describe("MutationStatus in the journal: exactly the actions of its state", () => {
  it("queued: no field besides id and state, on a live row and on a removed one", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    const second = update(h, { notes: "b" }, version)
    expect(mutationStatus(second)).toStrictEqual({
      id: second.id,
      state: "queued",
    })
    await settle()
    // `removed` стирає чергу ключа: новий запис чекає спроби в польоті.
    await remove(h, card)
    const third = update(h, { notes: "c" }, version)
    expect(mutationStatus(third)).toStrictEqual({
      id: third.id,
      state: "queued",
    })
    h.port.release()
    await first.settled
  })

  it("pending: cancel undefined on a live row, a function on a removed one", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = update(h, { title: "a" }, version)
    expect(mutationStatus(m)).toStrictEqual({
      id: m.id,
      state: "pending",
      cancel: undefined,
    })
    await settle()
    await remove(h, card)
    const pending = status(m)
    expect(pending.state).toBe("pending")
    expect(actions(pending)).toEqual(["cancel"])
    expect(pending.cancel).toBeTypeOf("function")
    h.port.release()
    await m.settled
  })

  it.each([
    ["failed", BUSY, ["cancel", "retry"]],
    ["conflict", CONFLICT, ["cancel", "overwrite"]],
    ["unknown", UNAVAILABLE, ["dismiss"]],
  ] as const)("live %s: %j", async (state, error, expected) => {
    const { m } = await refusedIn(error)
    const s = status(m)
    expect(s).toMatchObject({ id: m.id, state, error })
    expect(actions(s)).toEqual(expected)
    if (state === "failed") expect(s.retry).toBeTypeOf("function")
    if (state !== "unknown") expect(s.cancel).toBeTypeOf("function")
    // До #813 «Перезаписати» немає.
    if (state === "conflict") expect(s.overwrite).toBeUndefined()
    if (state === "unknown") expect(s.dismiss).toBeTypeOf("function")
  })

  it.each([
    ["failed", BUSY, ["cancel", "retry"]],
    ["conflict", CONFLICT, ["cancel", "overwrite"]],
    ["unknown", UNAVAILABLE, ["dismiss"]],
  ] as const)(
    "hidden %s: %j, retry and overwrite undefined",
    async (state, error, expected) => {
      const { h, m } = await refusedIn(error)
      holdReads(h.fake)
      hide(h)
      const s = status(m)
      expect(s).toMatchObject({ id: m.id, state })
      expect(actions(s)).toEqual(expected)
      expect(s.retry).toBeUndefined()
      expect(s.overwrite).toBeUndefined()
    }
  )

  it.each([
    ["failed", BUSY, ["cancel", "retry"]],
    ["conflict", CONFLICT, ["cancel", "overwrite"]],
    ["unknown", UNAVAILABLE, ["dismiss"]],
  ] as const)(
    "removed %s: %j, retry and overwrite undefined",
    async (state, error, expected) => {
      const { h, card, m } = await refusedIn(error)
      await remove(h, card)
      const s = status(m)
      expect(s).toMatchObject({ id: m.id, state })
      expect(actions(s)).toEqual(expected)
      expect(s.retry).toBeUndefined()
      expect(s.overwrite).toBeUndefined()
    }
  )

  it("failed with erased values: retry undefined, cancel stays", async () => {
    const { h, m } = await refusedIn(BUSY)
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    const s = status(m)
    expect(s.state).toBe("failed")
    expect(actions(s)).toEqual(["cancel", "retry"])
    expect(s.retry).toBeUndefined()
    expect(s.cancel).toBeTypeOf("function")
  })
})

describe("refused: the mutation never entered the journal", () => {
  it("data.journal-full: refused right after the call, dismiss — settled with the same result", async () => {
    const h = harness({ journalMax: 1 })
    const { version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    const m = h.core.update(
      TASK,
      key(2),
      { title: "b" },
      { expectedVersion: 1 }
    )
    const refused = status(m)
    expect(refused.state).toBe("refused")
    expect(refused.error).toBeInstanceOf(DataError)
    expect((refused.error as DataError).code).toBe("data.journal-full")
    expect(actions(refused)).toEqual(["dismiss"])
    const result = await m.settled
    const heard: MutationStatus[] = []
    onMutationStatus(m, (s) => heard.push(s))
    refused.dismiss!()
    expect(mutationStatus(m)).toStrictEqual({
      id: m.id,
      state: "settled",
      result,
    })
    expect(status(m).result).toBe(result)
    expect(heard).toEqual([mutationStatus(m)])
    h.port.release()
    await first.settled
  })

  it.each([
    ["disposed", { code: "command.unavailable", reason: "disposed" }],
    ["session-changed", SESSION_CHANGED],
  ] as const)(
    "a closed core (%s): refused with the close error, never sent",
    (reason, error) => {
      const h = harness()
      h.core.close(reason)
      const m = h.core.update(TASK, K, { title: "a" }, { expectedVersion: 1 })
      const refused = status(m)
      expect(refused).toMatchObject({ id: m.id, state: "refused", error })
      expect(actions(refused)).toEqual(["dismiss"])
      expect(h.port.runs).toBe(0)
    }
  )

  it("a local result without the journal (`noop`) is settled", () => {
    const result: MutationResult = {
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [undefined],
      versionEpoch: undefined,
    }
    const m = settledMutation("m-local", result)
    expect(mutationStatus(m)).toStrictEqual({
      id: "m-local",
      state: "settled",
      result,
    })
  })
})

describe("dropped: the mutation left the journal without a user action", () => {
  it("queued, erased by a purge of its key: dropped with data.mutation-erased", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    const queued = update(h, { notes: "b" }, version)
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    const dropped = status(queued)
    expect(dropped.state).toBe("dropped")
    expect((dropped.error as DataError).code).toBe("data.mutation-erased")
    expect(actions(dropped)).toEqual(["dismiss"])
    h.port.release()
    await first.settled
  })

  it("queued, erased by removed: dropped with data.mutation-erased", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    const queued = update(h, { notes: "b" }, version)
    await remove(h, card)
    const dropped = status(queued)
    expect(dropped.state).toBe("dropped")
    expect((dropped.error as DataError).code).toBe("data.mutation-erased")
    h.port.release()
    await first.settled
  })

  it("a listener of the call's own commit erases the values: dropped before update returns, never sent", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    let erase = true
    card.subscribe(() => {
      if (!erase) return
      erase = false
      h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    })
    const runs = h.port.runs
    const m = update(h, { title: "a" }, version)
    const dropped = status(m)
    expect(dropped.state).toBe("dropped")
    expect((dropped.error as DataError).code).toBe("data.mutation-erased")
    await settle()
    expect(h.port.runs).toBe(runs)
  })

  it("a listener of the call's own commit closes the runtime: dropped with the close error before update returns", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    card.subscribe(() => h.core.close("session-changed"))
    const m = update(h, { title: "a" }, version)
    expect(status(m)).toMatchObject({
      id: m.id,
      state: "dropped",
      error: SESSION_CHANGED,
    })
  })

  it("close() over a queued and an in-flight mutation: dropped with the close error", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const flying = update(h, { title: "a" }, version)
    const queued = update(h, { notes: "b" }, version)
    h.core.close("disposed")
    for (const m of [flying, queued]) {
      const dropped = status(m)
      expect(dropped).toMatchObject({
        state: "dropped",
        error: { code: "command.unavailable", reason: "disposed" },
      })
      expect(actions(dropped)).toEqual(["dismiss"])
    }
  })

  it.each([
    ["disposed", { code: "command.unavailable", reason: "disposed" }],
    ["session-changed", SESSION_CHANGED],
  ] as const)(
    "close() (%s) over a refusal held in the journal: dropped with the close error, the result stays the server's",
    async (reason, error) => {
      const { h, m, result } = await refusedIn(BUSY)
      h.core.close(reason)
      const dropped = status(m)
      expect(dropped).toMatchObject({ id: m.id, state: "dropped", error })
      expect(actions(dropped)).toEqual(["dismiss"])
      expect(result).toMatchObject({
        ok: false,
        error: { code: "command.busy" },
      })
      dropped.dismiss!()
      expect(status(m).state).toBe("settled")
      expect(status(m).result).toEqual(result)
    }
  )

  it("a server refusal that closes the session (closed policy): dropped with that error", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = { ...SESSION_CHANGED, fate: "not_applied" }
    const m = update(h, { title: "a" }, version)
    await m.settled
    await settle()
    const dropped = status(m)
    expect(dropped).toMatchObject({
      id: m.id,
      state: "dropped",
      error: SESSION_CHANGED,
    })
    expect(h.inspect.mutations()).toEqual([])
  })

  it("a user cancel in flight stays settled after close()", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = update(h, { title: "a" }, version)
    await settle()
    await remove(h, card)
    status(m).cancel!()
    h.core.close("disposed")
    expect(status(m)).toMatchObject({ id: m.id, state: "settled" })
  })
})

describe("mutationStatus and onMutationStatus without React", () => {
  it("the same object while unchanged; the listener hears each change once, not each commit", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const m = update(h, { title: "a" }, version)
    expect(mutationStatus(m)).toBe(mutationStatus(m))
    const heard = vi.fn<(s: MutationStatus) => void>()
    const stop = onMutationStatus(m, heard)
    // Чужий `commit` (інший ключ) стану цієї мутації не змінює.
    h.core.commit((w) => w.purge(TASK, { keys: [key(9)] }), h.core.token())
    expect(heard).not.toHaveBeenCalled()
    h.port.release()
    const result = await m.settled
    await settle()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(heard).toHaveBeenLastCalledWith({
      id: m.id,
      state: "settled",
      result,
    })
    stop()
  })

  it("hide of the row keeps the status of a queued and a pending mutation: the same object, no notification", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = update(h, { title: "a" }, version)
    const second = update(h, { notes: "b" }, version)
    const pending = mutationStatus(first)
    const queued = mutationStatus(second)
    expect(pending.state).toBe("pending")
    expect(queued.state).toBe("queued")
    const heard = vi.fn<(s: MutationStatus) => void>()
    const stops = [first, second].map((m) => onMutationStatus(m, heard))
    // `hidden` не змінює дій ні `queued`, ні `pending`.
    hide(h)
    expect(mutationStatus(first)).toBe(pending)
    expect(mutationStatus(second)).toBe(queued)
    expect(heard).not.toHaveBeenCalled()
    for (const stop of stops) stop()
    h.port.release()
    await first.settled
  })

  it("dismiss of an unknown acts in every row variant, also one kept from before the hide", async () => {
    const { h, m } = await refusedIn(UNAVAILABLE)
    const shown = mutationStatus(m)
    if (shown.state !== "unknown") throw new Error(shown.state)
    hide(h)
    const hidden = mutationStatus(m)
    expect(hidden).toMatchObject({ state: "unknown", error: shown.error })
    expect(hidden).toHaveProperty("dismiss", expect.any(Function))
    expect(shown.dismiss()).toBe(true)
    expect(mutationStatus(m).state).toBe("settled")
  })

  it("unsubscribed: the listener hears nothing more", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const m = update(h, { title: "a" }, version)
    const heard = vi.fn()
    onMutationStatus(m, heard)()
    h.port.release()
    await m.settled
    await settle()
    expect(heard).not.toHaveBeenCalled()
  })

  it.each([
    ["mutationStatus", (m: Mutation) => mutationStatus(m)],
    ["onMutationStatus", (m: Mutation) => onMutationStatus(m, () => {})],
  ] as const)(
    "%s of an object no data writer returned: DataError data.not-a-mutation",
    (_, call) => {
      const foreign: Mutation = {
        id: "m-foreign",
        settled: Promise.resolve({
          ok: true,
          key: undefined,
          rows: [],
          writtenVersions: [],
          versionEpoch: undefined,
        }),
      }
      let thrown: unknown
      try {
        call(foreign)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(DataError)
      expect((thrown as DataError).code).toBe("data.not-a-mutation")
    }
  )
})

describe("the error of refused and dropped: the closed set", () => {
  type Refused = Extract<MutationStatus, { state: "refused" }>["error"]
  type Dropped = Extract<MutationStatus, { state: "dropped" }>["error"]
  const erased = new DataError("data.mutation-erased", what`A test erasure`)
  const full = new DataError("data.journal-full", what`A test refusal`)
  const busy: CommandError = { code: "command.busy" }

  it("refused: data.journal-full or the close error, nothing else", () => {
    expectTypeOf(full).toExtend<Refused>()
    expectTypeOf<ClosedError>().toExtend<Refused>()
    expectTypeOf(erased).not.toExtend<Refused>()
    expectTypeOf(busy).not.toExtend<Refused>()
    expectTypeOf<DataError>().not.toExtend<Refused>()
    // @ts-expect-error — стерта мутація не є відмовою до журналу
    recordExit(outside("m-type"), { state: "refused", error: erased })
    // @ts-expect-error — відмова сервера не є помилкою закриття
    settledMutation("m-type", { ok: false, error: busy })
  })

  it("dropped: data.mutation-erased or the close error, nothing else", () => {
    expectTypeOf(erased).toExtend<Dropped>()
    expectTypeOf<ClosedError>().toExtend<Dropped>()
    expectTypeOf(full).not.toExtend<Dropped>()
    expectTypeOf(busy).not.toExtend<Dropped>()
    // @ts-expect-error — межа журналу не є виходом з нього
    recordExit(outside("m-type"), { state: "dropped", error: full })
    // @ts-expect-error — відмова сервера не є помилкою закриття
    recordExit(outside("m-type"), { state: "dropped", error: busy })
  })
})
