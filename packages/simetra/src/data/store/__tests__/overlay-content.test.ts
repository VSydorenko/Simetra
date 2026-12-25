import { describe, expect, it } from "vitest"
import type { CommandError } from "simetra/model"
import { mutationStatus } from "../mutation-status"
import type { Mutation } from "../types"
import {
  POSTING_OBJECTS,
  S,
  TASK,
  key,
  mutationOf,
  settle,
  watch,
  type AnyMutationStatus,
} from "./core-support"
import { K, cardOf, harness, rowOf, type Harness } from "./overlay-harness"

/*
 * Строк життя введеного в журналі (`docs/architecture/client-write.md`):
 * збережена застосунком `Mutation` тримає спробу, а спроба — запис. Проба бере
 * самі записи до події й питає їхній вміст після неї: лічильник журналу дав би
 * нуль і тоді, коли введене лишилось у пам'яті.
 */

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }

const VALUES = { org: S, title: "mine" }
const CONTENT = { values: VALUES }

const create = (h: Harness, k = K): Mutation =>
  h.core.perform(TASK, "create", { new: true, key: k }, { ...CONTENT })

const opened = () => harness({}, { objects: POSTING_OBJECTS })

const statusOf = (m: Mutation): AnyMutationStatus => mutationStatus(m)

/** The content readers of the journal now; each one still holds the input. */
function probe(h: Harness, entries: number) {
  const contents = h.inspect.mutationContents()
  expect(contents.map((read) => read())).toEqual(Array(entries).fill(CONTENT))
  return () => contents.map((read) => read())
}

/** A create the server refused, in the journal with its actions. */
async function refused(h: Harness, error: CommandError, k = K) {
  h.port.refuse = error
  const m = create(h, k)
  expect(await m.settled).toMatchObject({ ok: false, error })
  await settle()
  h.port.refuse = undefined
  return m
}

/** A create in flight over a row shown `removed`: the state that gives `cancel`. */
async function cancelledInFlight(h: Harness) {
  h.fake.insert(TASK, { ref: K, ...VALUES })
  const list = h.core.view({ kind: "keys", object: TASK, keys: [K] })
  watch(list)
  await settle()
  h.fake.remove(TASK, K)
  list.refresh()
  await settle()
  expect(rowOf(list).state).toBe("removed")
  h.port.hold = true
  const m = create(h)
  await settle()
  const contents = probe(h, 1)
  expect(mutationOf(rowOf(list))!.cancel!()).toBe(true)
  expect(h.inspect.mutations()).toEqual([])
  return { m, contents }
}

describe("the input of a mutation that is over is let go", () => {
  it("settled ok", async () => {
    const h = opened()
    h.port.hold = true
    const m = create(h)
    await settle()
    const contents = probe(h, 1)
    h.port.release()
    expect(await m.settled).toMatchObject({ ok: true })
    expect(contents()).toEqual([undefined])
  })

  it.each([
    { action: "cancel", error: BUSY },
    { action: "dismiss", error: LOST },
  ] as const)("a refusal the user took out: $action", async (row) => {
    const h = opened()
    const m = await refused(h, row.error)
    const contents = probe(h, 1)
    expect(statusOf(m)[row.action]!()).toBe(true)
    expect(contents()).toEqual([undefined])
  })

  it("a refusal replaced by a newer create; the newer one keeps its own", async () => {
    const h = opened()
    await refused(h, BUSY)
    const contents = probe(h, 1)
    h.port.hold = true
    create(h)
    await settle()
    expect(h.inspect.mutations()).toHaveLength(1)
    probe(h, 1)
    expect(contents()).toEqual([undefined])
  })

  it("cancelled in flight: kept until its late answer, which writes nothing", async () => {
    const h = opened()
    const { m, contents } = await cancelledInFlight(h)
    expect(contents()).toEqual([CONTENT])
    h.port.release()
    expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
    await settle()
    expect(contents()).toEqual([undefined])
    expect(h.inspect.ownPending(TASK, K)).toBe(false)
  })
})

describe("the input does not outlive the loss of access", () => {
  it("a purge of the pair erases a refused repeat of a create", async () => {
    const h = opened()
    h.fake.afterWrite = "unknown"
    const first = create(h)
    expect(await first.settled).toMatchObject({ ok: false })
    h.fake.afterWrite = undefined
    const card = cardOf(h.core)
    watch(card)
    await settle()
    const m = await refused(h, BUSY)
    expect(statusOf(m).retry).toBeTypeOf("function")
    const contents = probe(h, 1)
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(contents()).toEqual([undefined])
    expect(h.inspect.mutations()).toMatchObject([{ erased: true }])
    expect(statusOf(m).retry).toBeUndefined()
  })

  it("the close of the core: in flight, refused and cancelled in flight", async () => {
    const h = opened()
    const { contents: cancelled } = await cancelledInFlight(h)
    create(h, key(2))
    await settle()
    h.port.hold = false
    await refused(h, BUSY, key(3))
    expect(h.inspect.mutations().map((m) => m.state)).toEqual([
      "pending",
      "failed",
    ])
    const contents = probe(h, 2)
    expect(cancelled()).toEqual([CONTENT])
    h.core.close("disposed")
    expect([...cancelled(), ...contents()]).toEqual(Array(3).fill(undefined))
    // Пізні відповіді застають записи без вмісту.
    h.port.release()
    await settle()
    expect(cancelled()).toEqual([undefined])
  })
})
