import type { CommandFailure, HookContext } from "simetra/model"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { inCall } from "../call-scope"
import { callLimit } from "../call-limit"
import {
  inTransaction,
  valueOrThrow,
  type TransactionHandle,
} from "../db-transaction"
import {
  callHook,
  callReportField,
  rejectNested,
  type HookPhase,
} from "../hook-context"
import { claimsText, runTrial, type RuntimeState } from "../transaction"
import { databaseError, recordingSink, shapesOf } from "./diagnostics-support"
import { fakeDatabase, failureOf, type Answer } from "./fake-database"
import { catalog } from "./fixtures"
import {
  CLIENT,
  COMMIT,
  HARNESS_NOW,
  ROLE,
  ROLLBACK,
  answer,
  codeSnapshotSetup,
  commandClaims,
  session,
} from "./harness"

/**
 * Режими з кодом застосунку без наслідків: `trial` з межею одночасних викликів і
 * `codeSnapshot`. Кінець транзакції за кожної
 * відповіді порту тримає вичерпний оракул (`db-transaction-oracle.test.ts`);
 * тут — рядок режиму й межа.
 */

const SELECT = { text: "SELECT 1", params: [] }
const other = { ...session, sub: "user-2" }

function stateOf(
  query: (text: string) => Answer | undefined = () => undefined,
  options: Partial<RuntimeState> = {},
  connect?: (index: number) => { error: unknown } | undefined
) {
  const db = fakeDatabase({
    query: (text) => query(text) ?? answer(text),
    ...(connect === undefined ? {} : { connect }),
  })
  const state = {
    database: db.database,
    catalog,
    budgetMs: 60_000,
    readBudgetMs: 15_000,
    trialBudgetMs: 5_000,
    trialLimit: callLimit(4),
    lockTimeoutMs: 3_000,
    maxAttempts: 3,
    ...options,
  } as unknown as RuntimeState
  return { db, state }
}

const trial = <T>(
  state: RuntimeState,
  body: (tx: TransactionHandle) => Promise<T>,
  claims: typeof session = session,
  sink = recordingSink()
) => inCall(sink, () => runTrial(state, claimsText(claims, "schema"), body))

describe("mode trial", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance"] })
    return () => {
      vi.useRealTimers()
    }
  })

  it("reads one snapshot under the command role with its own budget, then rolls back", async () => {
    const { db, state } = stateOf()
    expect(
      await trial(state, async (tx) => {
        await tx.send(SELECT)
        return "value"
      })
    ).toBe("value")
    expect(db.calls).toEqual([
      { connect: true },
      { text: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", params: [] },
      // Бюджет 5 с: стеля оператора — він сам, запобіжники — на секунду більші.
      commandClaims("5000", "3000", "6000"),
      ROLE,
      SELECT,
      ROLLBACK,
      { release: false },
    ])
  })

  it("the budget of the call is the trial budget: past it the value does not stand", async () => {
    const { db, state } = stateOf()
    const error = await failureOf(
      trial(state, async () => {
        vi.advanceTimersByTime(5_000)
        return "value"
      })
    )
    expect(error).toEqual({ code: "command.timeout" })
    expect(db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])
  })

  it("a write past ctx (25006) is command.internal, in the journal", async () => {
    const readOnly = { code: "25006", message: "read-only transaction" }
    const { state } = stateOf((text) =>
      text === SELECT.text ? { error: readOnly } : undefined
    )
    const log = recordingSink()
    expect(
      await failureOf(trial(state, (tx) => tx.send(SELECT), session, log))
    ).toEqual({ code: "command.internal" })
    expect(shapesOf(log)).toEqual([databaseError(readOnly)])
  })

  it("does not repeat the body on a serialization failure", async () => {
    const { db, state } = stateOf((text) =>
      text === SELECT.text
        ? { error: { code: "40001", message: "serialization" } }
        : undefined
    )
    const body = vi.fn((tx: TransactionHandle) => tx.send(SELECT))
    expect(await failureOf(trial(state, body))).toEqual({
      code: "command.internal",
    })
    expect(body).toHaveBeenCalledTimes(1)
    expect(db.calls.filter((c) => "connect" in c)).toHaveLength(1)
  })

  it("a runtime call from the body is command.nested and closes the transaction, also when caught", async () => {
    const { db, state } = stateOf()
    const caught: unknown[] = []
    const error = await failureOf(
      trial(state, async () => {
        try {
          rejectNested()
        } catch (refusal) {
          caught.push(refusal)
        }
        return "value"
      })
    )
    expect(caught).toHaveLength(1)
    expect(error).toEqual({ code: "command.nested" })
    expect(db.calls).not.toContainEqual(COMMIT)
  })

  it("a hook works in its frame: ctx.at gives the clock of the attempt", async () => {
    const { state } = stateOf()
    const phase = {
      object: catalog.objects[0]!,
      op: { action: "create", id: "00000000-0000-4000-8000-000000000001" },
      ordinal: 0,
      additionalProperties: new Map(),
      runNested: async () => null,
    } as unknown as HookPhase
    expect(
      await trial(state, (tx) => callHook(tx, phase, (ctx) => ctx.at()))
    ).toBe(HARNESS_NOW)
  })

  describe("the deadline while the body still runs", () => {
    beforeEach(() => {
      vi.useFakeTimers({
        toFake: ["performance", "setTimeout", "clearTimeout"],
      })
    })
    const phase = {
      object: catalog.objects[0]!,
      op: { action: "create", id: "00000000-0000-4000-8000-000000000001" },
      ordinal: 0,
      additionalProperties: new Map(),
      runNested: async () => null,
    } as unknown as HookPhase
    const after = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms))
    /** Відмова виклику на цю мить: завислий виклик — «pending», а не завислий тест. */
    const refusedNow = (result: Promise<unknown>) =>
      Promise.race([
        failureOf(result),
        new Promise((resolve) => setImmediate(() => resolve("pending"))),
      ])
    /** Виклик із хуком `act`; час доводить тест. */
    const hooked = <T>(
      state: RuntimeState,
      act: (ctx: HookContext) => Promise<T>
    ) => {
      const result = trial(state, (tx) => callHook(tx, phase, act))
      result.catch(() => undefined)
      return result
    }

    it("a hook that never settles gives command.timeout, its connection and its place", async () => {
      const { db, state } = stateOf()
      // Більше за межу: місце, якого не звільнено, дало б `command.busy`.
      for (let i = 0; i < 6; i++) {
        const result = hooked(state, () => new Promise(() => {}))
        await vi.advanceTimersByTimeAsync(5_000)
        expect(await refusedNow(result), `call ${i}`).toEqual({
          code: "command.timeout",
        })
        expect(db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])
      }
      for (let i = 0; i < 5; i++)
        expect(await hooked(state, async () => "value")).toBe("value")
    })

    it.each(["settles", "throws"])(
      "a hook that %s after the deadline finds its ctx closed and changes nothing",
      async (how) => {
        const unhandled: unknown[] = []
        const listen = (reason: unknown) => unhandled.push(reason)
        process.on("unhandledRejection", listen)
        try {
          const { db, state } = stateOf()
          const late: unknown[] = []
          const attempt = async (act: () => unknown) => {
            try {
              await act()
              late.push("worked")
            } catch (error) {
              late.push((error as CommandFailure).error)
            }
          }
          let done = false
          const result = hooked(state, async (ctx) => {
            await after(8_000)
            await attempt(() => ctx.at())
            await attempt(() =>
              ctx.diagnose({ name: "app.x", severity: "info" })
            )
            await attempt(() => ctx.read({ object: CLIENT, id: "x" } as never))
            void ctx.read({ object: CLIENT, id: "x" } as never)
            done = true
            if (how === "throws") throw new Error("late")
            return "late"
          })
          await vi.advanceTimersByTimeAsync(5_000)
          expect(await refusedNow(result)).toEqual({ code: "command.timeout" })
          const calls = db.calls.length
          await vi.advanceTimersByTimeAsync(5_000)
          expect(done).toBe(true)
          const closed = { code: "command.internal" }
          expect(late).toEqual([closed, closed, closed])
          expect(db.calls).toHaveLength(calls)
          await new Promise((resolve) => setImmediate(resolve))
          expect(unhandled).toEqual([])
        } finally {
          process.off("unhandledRejection", listen)
        }
      }
    )

    it("a statement without an answer at the deadline: the connection is destroyed, nothing waits for it", async () => {
      const db = fakeDatabase({
        query: (text) => (text === SELECT.text ? undefined : answer(text)),
      })
      const { state } = stateOf(undefined, { database: db.database })
      const result = trial(state, (tx) => tx.send(SELECT))
      result.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await refusedNow(result)).toEqual({ code: "command.timeout" })
      expect(db.calls.slice(-2)).toEqual([SELECT, { release: true }])
    })

    it("a hook that ends just in time keeps its value and leaves no timer", async () => {
      const { state } = stateOf()
      const result = hooked(state, async () => {
        await after(4_990)
        return "value"
      })
      await vi.advanceTimersByTimeAsync(4_990)
      expect(await result).toBe("value")
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it("a trial inside a trial is command.nested", async () => {
    const { state } = stateOf()
    expect(
      await failureOf(
        trial(state, () => trial(state, async () => "value", other))
      )
    ).toEqual({ code: "command.nested" })
  })
})

describe("mode codeSnapshot", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] })
    return () => {
      vi.useRealTimers()
    }
  })
  const asRequest = codeSnapshotSetup("simetra_user", "7000", "3000", "16000")
  const opened = (
    query: Parameters<typeof stateOf>[0] = () => undefined
  ): ReturnType<typeof stateOf> =>
    stateOf(
      (text) =>
        query(text) ??
        (text === asRequest.text
          ? { rows: [{ now: HARNESS_NOW }] }
          : undefined),
      { readTimeout: 7_000 }
    )
  const snapshot = <T>(
    state: RuntimeState,
    body: (tx: TransactionHandle) => Promise<T>
  ) => {
    const result = inCall(recordingSink(), async () =>
      valueOrThrow(
        await inTransaction(
          state,
          "codeSnapshot",
          { claims: claimsText(session, "schema"), role: "simetra_user" },
          body
        )
      )
    )
    result.catch(() => undefined)
    return result
  }
  const field = <T>(
    tx: TransactionHandle,
    code: Parameters<typeof callReportField<T>>[3]
  ) =>
    callReportField(
      tx,
      { id: catalog.objects[0]!.id, name: "Sales" },
      {
        error: { code: "command.internal", reason: "field" },
        defect: () => new Error("field"),
      },
      code
    )

  it("one read-only snapshot under the request role with the budget of reads, then rolls back", async () => {
    const { db, state } = opened()
    expect(
      await snapshot(state, async (tx) => {
        await tx.send(SELECT)
        return field(tx, (ctx) => ctx.at())
      })
    ).toBe(HARNESS_NOW)
    expect(db.calls).toEqual([
      { connect: true },
      { text: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", params: [] },
      asRequest,
      SELECT,
      ROLLBACK,
      { release: false },
    ])
  })

  it("the time that runs out in ctx.read of the code is command.timeout, not a failure of the code", async () => {
    const { state } = opened()
    const result = snapshot(state, (tx) =>
      field(tx, async (ctx) => {
        // Таймер обриву ще не спрацював: відмовляє сам оператор.
        vi.advanceTimersByTime(14_999.5)
        await ctx.read({ object: CLIENT, limit: 1 } as never)
      })
    )
    expect(await failureOf(result)).toEqual({ code: "command.timeout" })
  })

  it("code that never settles gives command.timeout and its connection", async () => {
    const { db, state } = opened()
    const result = snapshot(state, (tx) =>
      field(tx, () => new Promise(() => {}))
    )
    await vi.advanceTimersByTimeAsync(15_000)
    // Завислий виклик — «pending», а не завислий тест.
    const pending = new Promise((resolve) =>
      setImmediate(() => resolve("pending"))
    )
    expect(await Promise.race([failureOf(result), pending])).toEqual({
      code: "command.timeout",
    })
    expect(db.calls.slice(-2)).toEqual([ROLLBACK, { release: false }])
  })
})

describe("the limit of simultaneous trial calls", () => {
  /** Виклик, що тримає місце, доки тест його не відпустить. */
  function held(state: RuntimeState, claims = session) {
    let open!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    const inBody = new Promise<void>((resolve) => (started = resolve))
    const done = trial(
      state,
      async () => {
        started()
        await gate
        return "value"
      },
      claims
    )
    return { inBody, open, done }
  }
  const one = (state: RuntimeState, claims = session) =>
    trial(state, async () => "value", claims)

  it("a call over the limit is command.busy without a connection; another user passes; the place comes back", async () => {
    const { db, state } = stateOf(undefined, { trialLimit: callLimit(2) })
    const calls = [held(state), held(state)]
    await Promise.all(calls.map((c) => c.inBody))
    const before = db.calls.length

    expect(await failureOf(one(state))).toEqual({ code: "command.busy" })
    expect(db.calls).toHaveLength(before)
    expect(await one(state, other)).toBe("value")

    calls[0]!.open()
    expect(await calls[0]!.done).toBe("value")
    // Звільнене місце — одне: другий виклик своє ще тримає.
    const third = held(state)
    await third.inBody
    expect(await failureOf(one(state))).toEqual({ code: "command.busy" })
    for (const c of [calls[1]!, third]) {
      c.open()
      expect(await c.done).toBe("value")
    }
    expect(await one(state)).toBe("value")
  })

  it("calls started in one step count each other", async () => {
    const { state } = stateOf(undefined, { trialLimit: callLimit(1) })
    const results = await Promise.allSettled([one(state), one(state)])
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"])
  })

  it("the place comes back after a failed connect, a refused statement and a body that throws", async () => {
    const lost = Object.assign(new Error("ECONNREFUSED"), {
      code: "ECONNREFUSED",
    })
    const { state } = stateOf(
      (text) =>
        text === SELECT.text
          ? { error: { code: "53200", message: "out of memory" } }
          : undefined,
      { trialLimit: callLimit(1) },
      (index) => (index === 0 ? { error: lost } : undefined)
    )
    expect(await failureOf(one(state))).toEqual({ code: "command.unavailable" })
    expect(await failureOf(trial(state, (tx) => tx.send(SELECT)))).toEqual({
      code: "command.internal",
    })
    expect(
      await failureOf(
        trial(state, async () => {
          throw new Error("hook")
        })
      )
    ).toEqual({ code: "command.internal" })
    expect(await one(state)).toBe("value")
  })
})
