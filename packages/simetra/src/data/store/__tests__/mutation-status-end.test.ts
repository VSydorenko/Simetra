import { describe, expect, it } from "vitest"
import { DataError, what } from "../../errors"
import {
  mutationStatus,
  outside,
  outsideStatus,
  recordAction,
  recordExit,
  type Outside,
} from "../mutation-status"
import type { ClosedError, Mutation, MutationResult } from "../types"
import { TASK, settle, type AnyMutationStatus } from "./core-support"
import { K, harness, mounted, type Harness } from "./overlay-harness"

/*
 * Кінець мутації поза журналом — одне поле: дія користувача перемагає вихід
 * у будь-якому порядку, а серед виходів лишається перший. Порядок запису
 * кінців залежить від шляху (закриття йде й після `cancel` у польоті, `dismiss`
 * — після виходу), тож правило доводиться окремо від шляхів журналу.
 */

const BUSY = { code: "command.busy", fate: "not_applied" } as const
const CLOSED: ClosedError = { code: "command.unavailable", reason: "disposed" }
const CLOSE_ERROR = {
  state: "dropped",
  error: { code: "command.unavailable", reason: "disposed" },
} as const

const status = (m: Mutation): AnyMutationStatus => mutationStatus(m)

describe("the end of a mutation by the ends recorded, in their order", () => {
  const result: MutationResult = { ok: false, error: BUSY }
  const error = new DataError("data.mutation-erased", what`A test erasure`)
  const act = recordAction
  const erase = (o: Outside) => recordExit(o, { state: "dropped", error })
  const close = (o: Outside) =>
    recordExit(o, { state: "dropped", error: CLOSED })
  const settled = { state: "settled", result }

  it.each([
    ["an action after an exit", [close, act], settled],
    ["an exit after an action", [act, close], settled],
    ["an erasure, then the close", [erase, close], { state: "dropped", error }],
    ["the close, then an erasure", [close, erase], CLOSE_ERROR],
  ] as const)("%s", (_, ends, expected) => {
    const o = outside("m-end")
    for (const end of ends) end(o)
    expect(outsideStatus(o, result, () => {})).toMatchObject(expected)
  })
})

describe("close() around a user action on a mutation of the journal", () => {
  const update = (h: Harness, version: number) =>
    h.core.update(TASK, K, { title: "a" }, { expectedVersion: version })

  /** An update refused by the server, held `failed` in the journal. */
  async function failed() {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = BUSY
    const m = update(h, version)
    await m.settled
    await settle()
    h.port.refuse = undefined
    const shown = status(m)
    expect(shown.state).toBe("failed")
    return { h, m, cancel: shown.cancel!, retry: shown.retry! }
  }

  it("cancel in flight, then close: settled, though the close resolves it", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = update(h, version)
    await settle()
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    status(m).cancel!()
    // Передумова: спроба ще не осіла, тож закриття записує їй вихід.
    expect(status(m).state).toBe("pending")
    h.core.close("disposed")
    expect(await m.settled).toMatchObject({
      ok: false,
      error: CLOSE_ERROR.error,
    })
    expect(status(m).state).toBe("settled")
  })

  it("retry, then close: the refusal stays settled, only the new attempt is dropped", async () => {
    const { h, m, retry } = await failed()
    h.port.hold = true
    const again = retry() as Mutation
    h.core.close("disposed")
    expect(status(m)).toMatchObject({
      state: "settled",
      result: { ok: false, error: BUSY },
    })
    expect(status(again)).toMatchObject(CLOSE_ERROR)
  })

  it("close, then cancel and retry of the older status: neither acts, the mutation stays dropped", async () => {
    const { h, m, cancel, retry } = await failed()
    const runs = h.port.runs
    h.core.close("disposed")
    cancel()
    expect(retry()).toBeUndefined()
    await settle()
    expect(status(m)).toMatchObject(CLOSE_ERROR)
    expect(h.port.runs).toBe(runs)
  })
})
