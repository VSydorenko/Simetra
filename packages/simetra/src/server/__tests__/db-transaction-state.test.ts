import { CommandFailure } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { currentCall, inCall } from "../call-scope"
import { inTransaction, valueOrThrow } from "../db-transaction"
import { NO_CLAIMS, runAccept, type RuntimeState } from "../transaction"
import { fakeDatabase, type Answer } from "./fake-database"
import { catalog } from "./fixtures"

/**
 * Стан останньої транзакції виклику (план #874 Ж2, Р-Ж2-1, І-Ж2-1…І-Ж2-3):
 * його пише лише кінець оболонки за правилами §5.3 спеки журналу «Сервер».
 */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] })
})
afterEach(() => {
  vi.useRealTimers()
})

const lost = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })
const refusal = { code: "23505", message: "duplicate key" }
const noop = () => undefined
const WRITE = { claims: NO_CLAIMS, role: "command" } as const
const READ = { claims: NO_CLAIMS, role: "simetra_command" } as const

function stateOf(
  query: (text: string) => Answer | undefined = () => undefined,
  connect?: () => { error: unknown } | undefined,
  extra: Partial<RuntimeState> = {}
) {
  const db = fakeDatabase({
    query: (text) => query(text) ?? {},
    ...(connect === undefined ? {} : { connect }),
  })
  const state = {
    database: db.database,
    catalog,
    readTimeout: 15_000,
    readBudgetMs: 15_000,
    budgetMs: 60_000,
    lockTimeoutMs: 5_000,
    maxAttempts: 1,
    ...extra,
  } as unknown as RuntimeState
  return { db, state }
}

/** Стан виклику, як його читає подія, після того, як `work` завершився чи відмовив. */
async function seen(work: () => Promise<unknown>) {
  let result: unknown
  const transaction = await inCall(noop, async () => {
    result = await work().then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )
    return currentCall().transaction
  })
  return { transaction, result: result as { value?: unknown; error?: unknown } }
}

const write = (state: RuntimeState) =>
  inTransaction(state, "write", WRITE, async () => "value")
const read = (state: RuntimeState, mode: "read" | "snapshot" = "read") =>
  inTransaction(state, mode, READ, async () => "value")

describe("the transaction state of a call (Р-Ж2-1, І-Ж2-3)", () => {
  it("rule 1: a refused connect or an exhausted budget before BEGIN is none", async () => {
    const refused = stateOf(undefined, () => ({ error: lost }))
    expect((await seen(() => write(refused.state))).transaction).toEqual({
      state: "none",
      raw: "none",
      writeCommitted: false,
      attempt: 0,
      writes: false,
      sent: false,
    })
    // Бюджет вичерпано до `BEGIN`: оператор не йде до порту.
    const spent = stateOf(undefined, undefined, { budgetMs: 0 })
    const { transaction } = await seen(() => write(spent.state))
    expect(transaction.state).toBe("none")
    expect(JSON.stringify(spent.db.calls)).not.toContain("BEGIN")
  })

  it("rule 4: BEGIN sent and refused is rolled_back", async () => {
    const { state } = stateOf((text) =>
      text.startsWith("BEGIN") ? { error: refusal } : undefined
    )
    expect((await seen(() => write(state))).transaction.state).toBe(
      "rolled_back"
    )
  })

  it("rule 3: the COMMIT tag is committed in a write, a value of READ ONLY stands even when COMMIT throws", async () => {
    const ok = stateOf()
    expect(await seen(() => write(ok.state))).toMatchObject({
      transaction: { state: "committed", writes: true },
    })
    for (const mode of ["read", "snapshot"] as const) {
      const failing = stateOf((text) =>
        text === "COMMIT" ? { error: lost } : undefined
      )
      const { transaction, result } = await seen(() =>
        read(failing.state, mode).then(valueOrThrow)
      )
      expect(result, mode).toEqual({ value: "value" })
      expect(transaction, mode).toMatchObject({
        state: "committed",
        writes: false,
      })
    }
  })

  it("rule 2: a lost COMMIT of a write is unknown, a database refusal at COMMIT and a foreign tag are rolled_back", async () => {
    const closed = stateOf((text) =>
      text === "COMMIT" ? { error: lost } : undefined
    )
    expect(await seen(() => write(closed.state))).toMatchObject({
      transaction: { state: "unknown", sent: false },
    })
    const refused = stateOf((text) =>
      text === "COMMIT" ? { error: refusal } : undefined
    )
    expect((await seen(() => write(refused.state))).transaction.state).toBe(
      "rolled_back"
    )
    const tag = stateOf((text) =>
      text === "COMMIT" ? { command: "ROLLBACK" } : undefined
    )
    expect((await seen(() => write(tag.state))).transaction.state).toBe(
      "rolled_back"
    )
  })

  it("a refusal after the commit (the answer of an invitation) is committed: the state comes from the end of the shell, not from the outcome", async () => {
    const { state } = stateOf((text) =>
      text.includes("invitation") || text.includes("decode")
        ? {
            rows: [
              { r: JSON.stringify({ outcome: "failed", reason: "unknown" }) },
            ],
          }
        : undefined
    )
    const { transaction, result } = await seen(() =>
      runAccept(state, NO_CLAIMS, "00")
    )
    expect(result.value).toEqual({ outcome: "failed", reason: "unknown" })
    expect(transaction.state).toBe("committed")
  })

  it("a call with several transactions reports the last one", async () => {
    const { state } = stateOf((text) =>
      text === "COMMIT" ? { error: lost } : undefined
    )
    const { transaction } = await seen(async () => {
      await read(state).then(valueOrThrow)
      await write(state)
    })
    // Читання скінчилось `committed`, запис — `unknown`: остання вирішує.
    expect(transaction).toMatchObject({ state: "unknown", writes: true })
    const second = await seen(async () => {
      await write(stateOf().state)
      await write(stateOf(undefined, () => ({ error: lost })).state)
    })
    // Спроба без `BEGIN` лишає факти попередньої транзакції (committed).
    expect(second.transaction).toMatchObject({ state: "committed" })
  })

  it("a retry whose connect fails keeps the facts of the previous attempt: rolled_back, attempt 1", async () => {
    let connects = 0
    const { state } = stateOf(
      (text) =>
        text.startsWith("BEGIN")
          ? undefined
          : text.startsWith("SELECT") || text === "x"
            ? { error: { code: "40001", message: "serialize" } }
            : undefined,
      () => (++connects === 2 ? { error: lost } : undefined),
      { maxAttempts: 2 }
    )
    const { transaction, result } = await seen(() =>
      inTransaction(state, "write", WRITE, async ({ send }) => {
        await send({ text: "x", params: [] })
      }).then(valueOrThrow)
    )
    expect(connects).toBe(2)
    expect((result.error as CommandFailure).error.code).toBe(
      "command.unavailable"
    )
    expect(transaction).toEqual({
      state: "rolled_back",
      raw: "rolled_back",
      writeCommitted: false,
      attempt: 1,
      writes: true,
      sent: false,
    })
  })
})

describe("fate unknown in the error (Р-Ж2-2, І-Ж2-1)", () => {
  it.each([
    ["without SQLSTATE", new Error("driver")],
    ["a lost connection", lost],
    ["25P03", { code: "25P03", message: "idle" }],
    ["25P04", { code: "25P04", message: "timeout" }],
    ["a drop with a SQLSTATE", { code: "57P01", message: "terminating" }],
  ])(
    "a write whose COMMIT was sent and lost (%s) rejects with fate unknown, unknown, and one database-error with the cause",
    async (_, error) => {
      const { state } = stateOf((text) =>
        text === "COMMIT" ? { error } : undefined
      )
      const batches: unknown[][] = []
      const outcome = await inCall(
        (records) => void batches.push([...records]),
        async () => {
          const out = await write(state)
          return { out, tx: currentCall().transaction }
        }
      )
      expect(outcome.tx.state).toBe("unknown")
      if (!("terminal" in outcome.out)) throw new Error("expected a refusal")
      expect(outcome.out.terminal.failure).toBeInstanceOf(CommandFailure)
      expect(outcome.out.terminal.failure.error).toEqual({
        code: "command.unavailable",
        fate: "unknown",
      })
      const events = batches
        .flat()
        .map((r) => (r as { event: { name: string } }).event.name)
      expect(events).toEqual(["runtime.database-error"])
    }
  )

  it("a database refusal at COMMIT is a known rollback: no fate unknown", async () => {
    const { state } = stateOf((text) =>
      text === "COMMIT" ? { error: refusal } : undefined
    )
    const out = await inCall(noop, () => write(state))
    if (!("terminal" in out)) throw new Error("expected a refusal")
    expect(out.terminal.failure.error).not.toHaveProperty("fate")
  })

  it("a read never carries a fate", async () => {
    const { state } = stateOf((text) =>
      text === "x" ? { error: lost } : undefined
    )
    const error = await inCall(noop, () =>
      inTransaction(state, "read", READ, async ({ send }) => {
        await send({ text: "x", params: [] })
      }).then(valueOrThrow)
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CommandFailure)
    expect((error as CommandFailure).error).not.toHaveProperty("fate")
  })
})

describe("the end of the shell that throws inside (І-Ж2-2)", () => {
  // Стан, що кидає на доступі до каталогу: мапер відмови `COMMIT` його читає.
  const broken = (state: RuntimeState) =>
    Object.defineProperty({ ...state }, "catalog", {
      get() {
        throw new Error("catalog unavailable")
      },
    }) as RuntimeState

  it("a write that sent COMMIT keeps in-doubt: the event reads it as unknown and the boundary as fate unknown", async () => {
    const { state } = stateOf((text) =>
      text === "COMMIT" ? { error: refusal } : undefined
    )
    const { transaction, result } = await seen(() => write(broken(state)))
    expect(String(result.error)).toContain("catalog unavailable")
    expect(transaction).toMatchObject({ state: "unknown", sent: true })
  })

  it("a read or a snapshot that sent COMMIT is rolled_back, without the flag", async () => {
    for (const mode of ["read", "snapshot"] as const) {
      const { state } = stateOf((text) =>
        text === "COMMIT" ? { error: refusal } : undefined
      )
      const { transaction, result } = await seen(() =>
        read(broken(state), mode)
      )
      expect(String(result.error), mode).toContain("catalog unavailable")
      expect(transaction, mode).toMatchObject({
        state: "rolled_back",
        sent: false,
      })
    }
  })
})
