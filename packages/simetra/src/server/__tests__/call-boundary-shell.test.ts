import { CommandFailure, diagnosticEventSchema } from "simetra/model"
import { describe, expect, it } from "vitest"
import { currentCall, inCall } from "../call-scope"
import { inTransaction, valueOrThrow } from "../db-transaction"
import { NO_CLAIMS, type RuntimeState } from "../transaction"
import { fakeDatabase, type Answer } from "./fake-database"
import { fullSink } from "./diagnostics-support"
import { catalog } from "./fixtures"

// Межа виклику над справжнім кінцем оболонки (І-Ж2-2, І-Ж2-9): стан
// транзакції ставить `Transaction`, а не тест; виняток виходить із кінця
// (стан, що кидає на доступі до каталогу, як у І-368-20) чи з коду після
// нього (місце `settleOutcome` і запуску `afterCommit`).

const MODES = ["write", "read", "snapshot"] as const
type Mode = (typeof MODES)[number]

const stateOf = (
  script: (text: string) => Answer | undefined,
  throwingCatalog: boolean
): RuntimeState => {
  const db = fakeDatabase({ query: (text) => script(text) ?? {} })
  const state = {
    database: db.database,
    readTimeout: 15_000,
    readBudgetMs: 15_000,
    budgetMs: 60_000,
    lockTimeoutMs: 5_000,
    maxAttempts: 1,
    signalMergeThreshold: 1_000,
  }
  return Object.defineProperty(
    state,
    "catalog",
    throwingCatalog
      ? {
          get() {
            throw new Error("catalog unavailable")
          },
        }
      : { value: catalog }
  ) as unknown as RuntimeState
}

const run = (
  mode: Mode,
  state: RuntimeState,
  after: () => void = () => undefined
) =>
  (mode === "write"
    ? inTransaction(
        state,
        "write",
        { claims: NO_CLAIMS, role: "command" },
        async () => "value"
      )
    : inTransaction(
        state,
        mode,
        { claims: NO_CLAIMS, role: "simetra_command" },
        async () => "value"
      )
  ).then((sum) => {
    const value = valueOrThrow(sum)
    after()
    return value
  })

async function method(work: () => Promise<unknown>) {
  const sink = fullSink()
  const thrown = await inCall(sink, work, { method: "run" }).then(
    () => undefined,
    (error: unknown) => error
  )
  const records = sink.mock.calls.flatMap(([batch]) => [...batch])
  for (const { event } of records) diagnosticEventSchema.parse(event)
  const call = records.find(({ event }) => event.name === "runtime.call")!.event
  return { thrown, call, names: records.map(({ event }) => event.name) }
}

const COMMIT_FAILS = (text: string): Answer | undefined =>
  text === "COMMIT"
    ? { error: { code: "23505", message: "duplicate key" } }
    : undefined

describe("the boundary over the real shell end", () => {
  it("write: the end throws after COMMIT was sent -> commitUnknown, unknown", async () => {
    const { thrown, call } = await method(() =>
      run("write", stateOf(COMMIT_FAILS, true))
    )
    expect((thrown as CommandFailure).error).toEqual({
      code: "command.internal",
      commitUnknown: true,
    })
    expect(call).toMatchObject({ transaction: "unknown", attempt: 1 })
  })

  it.each(["read", "snapshot"] as const)(
    "%s: the end throws after COMMIT -> no flag, rolled_back",
    async (mode) => {
      const { thrown, call } = await method(() =>
        run(mode, stateOf(COMMIT_FAILS, true))
      )
      expect((thrown as CommandFailure).error).toEqual({
        code: "command.internal",
      })
      expect(call).toMatchObject({ transaction: "rolled_back", attempt: 1 })
    }
  )

  it.each(MODES)(
    "%s: a throw before COMMIT (a statement after BEGIN fails) -> no flag, rolled_back",
    async (mode) => {
      const { thrown, call } = await method(() =>
        run(
          mode,
          stateOf(
            (text) =>
              text === "ROLLBACK" || text === "COMMIT"
                ? undefined
                : text.startsWith("BEGIN")
                  ? undefined
                  : { error: new Error("driver bug") },
            true
          )
        )
      )
      expect((thrown as CommandFailure).error.commitUnknown).toBeUndefined()
      expect(call.transaction).toBe("rolled_back")
    }
  )

  it("write: a throw after the COMMIT tag (settleOutcome, afterCommit) -> commitUnknown, committed", async () => {
    const { thrown, call, names } = await method(() =>
      run(
        "write",
        stateOf(() => undefined, false),
        () => {
          throw new Error("after the commit")
        }
      )
    )
    expect((thrown as CommandFailure).error).toEqual({
      code: "command.internal",
      commitUnknown: true,
    })
    expect(call).toMatchObject({ transaction: "committed", outcome: "failed" })
    expect(names).toEqual(["runtime.internal-error", "runtime.call"])
  })

  it.each(["read", "snapshot"] as const)(
    "%s: a throw after the COMMIT tag -> no flag, committed",
    async (mode) => {
      const { thrown, call } = await method(() =>
        run(
          mode,
          stateOf(() => undefined, false),
          () => {
            throw new Error("after the commit")
          }
        )
      )
      expect((thrown as CommandFailure).error).toEqual({
        code: "command.internal",
      })
      expect(call.transaction).toBe("committed")
    }
  )

  it("write: a CommandFailure after the COMMIT tag passes as is, committed", async () => {
    const failure = new CommandFailure({ code: "invitation.invalid" })
    const { thrown, call } = await method(() =>
      run(
        "write",
        stateOf(() => undefined, false),
        () => {
          throw failure
        }
      )
    )
    expect(thrown).toBe(failure)
    expect(call).toMatchObject({ outcome: "refused", transaction: "committed" })
  })

  it("the facts are the shell's: a call that sent no BEGIN stays none", async () => {
    const { call } = await method(async () => {
      expect(currentCall().transaction.state).toBe("none")
    })
    expect(call.transaction).toBe("none")
  })
})
