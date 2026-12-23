import { CommandFailure, type DiagnosticSink } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { inCall } from "../call-scope"
import {
  inStartTransaction as startTransaction,
  inTransaction as transaction,
  valueOrThrow,
  type ShellBody,
} from "../db-transaction"
import { rejectNested } from "../hook-context"
import { NO_CLAIMS, type RuntimeState } from "../transaction"
import {
  batchesOf,
  databaseError,
  recordingSink,
  shape,
  shapesOf,
} from "./diagnostics-support"
import { fakeDatabase, type Answer } from "./fake-database"
import { catalog } from "./fixtures"

/**
 * Оболонка транзакції сервера: правила, які шляхи рантайму самі не
 * показують. Оракул — `docs/architecture/server-transaction.md` «Рядок режиму»,
 * «Інваріанти оболонки» і `docs/architecture/server-command.md` «Помилки»,
 * «Час», «Утрата з'єднання».
 */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] })
})
afterEach(() => {
  vi.useRealTimers()
})

const dbError = { code: "53200", message: "out of memory" }
const lost = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })

/**
 * Кожна транзакція тесту — власний виклик рантайму: її пакет
 * журналу йде в приймач `testSink` стану (поле лише тесту, переживає
 * `{ ...state }`).
 */
const sinkOf = (source: object): DiagnosticSink =>
  (source as { testSink?: DiagnosticSink }).testSink ?? (() => undefined)
const inTransaction = ((state: RuntimeState, ...rest: unknown[]) =>
  inCall(sinkOf(state), () =>
    (transaction as (...args: unknown[]) => Promise<unknown>)(state, ...rest)
  )) as typeof transaction
const inStartTransaction: typeof startTransaction = (source, body) =>
  inCall(sinkOf(source), () => startTransaction(source, body))

function stateOf(
  query: (text: string) => Answer | undefined = () => undefined
) {
  const db = fakeDatabase({ query: (text) => query(text) ?? {} })
  const log = recordingSink()
  const state = {
    database: db.database,
    catalog,
    testSink: log,
    readTimeout: 15_000,
    readBudgetMs: 15_000,
    budgetMs: 60_000,
    lockTimeoutMs: 5_000,
    maxAttempts: 1,
  } as unknown as RuntimeState
  return { db, log, state }
}
const labels = (calls: readonly object[]) =>
  calls.map((c) =>
    "connect" in c
      ? "connect"
      : "release" in c
        ? c.release
          ? "destroy"
          : "release"
        : (c as { text: string }).text.slice(0, 16)
  )
const READ = { claims: NO_CLAIMS, role: "simetra_command" }
const SELECT = { text: "SELECT 1", params: [] }
const settled = async (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
const codeOf = (outcome: { value?: unknown; error?: unknown }) =>
  outcome.error instanceof CommandFailure ? outcome.error.error.code : undefined

describe("modes read and snapshot", () => {
  it.each(["read", "snapshot"] as const)(
    "%s: a body that catches the refusal of an operator still gets the refusal, not its default",
    async (mode) => {
      const { db, state } = stateOf((text) =>
        text === "SELECT 1" ? { error: dbError } : undefined
      )
      const result = await settled(
        inTransaction(state, mode, READ, async ({ send }) => {
          try {
            await send(SELECT)
          } catch {
            // тіло підставляє значення за замовчуванням
          }
          return "default"
        }).then(valueOrThrow)
      )
      expect(result).not.toHaveProperty("value")
      expect(codeOf(result)).toBe("command.internal")
      expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
      expect(db.calls.some((c) => "text" in c && c.text === "COMMIT")).toBe(
        false
      )
    }
  )

  it("an operator the body left unfinished is drained: its refusal decides, the value does not stand", async () => {
    const { db, state } = stateOf((text) =>
      text === "SELECT 1" ? { error: dbError } : undefined
    )
    const result = await settled(
      inTransaction(state, "read", READ, async ({ send }) => {
        void send(SELECT).catch(() => undefined)
        return "done"
      }).then(valueOrThrow)
    )
    expect(codeOf(result)).toBe("command.internal")
    expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
  })

  it.each(["read", "snapshot"] as const)(
    "%s: a tag other than COMMIT is command.internal and the connection is destroyed, not returned to the pool",
    async (mode) => {
      const { db, state, log } = stateOf((text) =>
        text === "COMMIT" ? { command: "ROLLBACK" } : undefined
      )
      const result = await settled(
        inTransaction(state, mode, READ, async ({ send }) => {
          await send(SELECT)
          return "value"
        }).then(valueOrThrow)
      )
      expect(codeOf(result)).toBe("command.internal")
      expect(db.calls.at(-1)).toEqual({ release: true })
      expect(shapesOf(log)).toEqual([
        databaseError(new Error("COMMIT answered ROLLBACK")),
      ])
    }
  )

  it("a COMMIT answered with a SQLSTATE keeps the value; the connection ends through ROLLBACK", async () => {
    const { db, state } = stateOf((text) =>
      text === "COMMIT"
        ? { error: { code: "40001", message: "serialization" } }
        : undefined
    )
    const result = await settled(
      inTransaction(state, "read", READ, async ({ send }) => {
        await send(SELECT)
        return "value"
      }).then(valueOrThrow)
    )
    expect(result).toEqual({ value: "value" })
    expect(labels(db.calls).slice(-3)).toEqual([
      "COMMIT",
      "ROLLBACK",
      "release",
    ])
  })

  it("a lost connection on COMMIT keeps the value; the connection is destroyed", async () => {
    const { db, state } = stateOf((text) =>
      text === "COMMIT" ? { error: lost } : undefined
    )
    const result = await settled(
      inTransaction(state, "read", READ, async () => "value").then(valueOrThrow)
    )
    expect(result).toEqual({ value: "value" })
    expect(labels(db.calls).slice(-2)).toEqual(["COMMIT", "destroy"])
  })

  it("the queue is closed after COMMIT: a leaked sender reaches no connection", async () => {
    const { db, state } = stateOf()
    let leaked: ShellBody["send"] | undefined
    await inTransaction(state, "read", READ, async ({ send }) => {
      leaked = send
      return 1
    }).then(valueOrThrow)
    const before = db.calls.length
    expect(codeOf(await settled(leaked!(SELECT)))).toBe("command.internal")
    expect(db.calls).toHaveLength(before)
  })

  it("asRole switches to the role of the closed list in the body", async () => {
    const { db, state } = stateOf()
    await inTransaction(state, "read", READ, async ({ asRole }) => {
      await asRole("files")
    }).then(valueOrThrow)
    expect(db.calls.map((c) => ("text" in c ? c.text : ""))).toContain(
      'SET LOCAL ROLE "simetra_files"'
    )
  })

  it("a body that throws a CommandFailure refuses with it, rolled back and not logged", async () => {
    const { db, state, log } = stateOf()
    const failure = new CommandFailure({ code: "command.forbidden" })
    const result = await settled(
      inTransaction(state, "read", READ, async () => {
        throw failure
      }).then(valueOrThrow)
    )
    expect(result).toEqual({ error: failure })
    expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
    expect(log).not.toHaveBeenCalled()
  })

  // Повтор і кадр команди — поля рядка лише `write` (рядок режиму): читання не
  // повторюється (`docs/architecture/data-read.md` «Транзакція й пакет») і не є
  // командою.
  it.each(["read", "snapshot"] as const)(
    "%s: a 40001 of an operator is command.internal after one attempt, not retried",
    async (mode) => {
      const { db, state } = stateOf((text) =>
        text === "SELECT 1"
          ? { error: { code: "40001", message: "serialization" } }
          : undefined
      )
      const result = await settled(
        inTransaction(
          { ...state, maxAttempts: 3 },
          mode,
          READ,
          async ({ send }) => send(SELECT)
        ).then(valueOrThrow)
      )
      expect(codeOf(result)).toBe("command.internal")
      expect(db.calls.filter((c) => "connect" in c)).toHaveLength(1)
    }
  )

  it.each(["read", "snapshot"] as const)(
    "%s: the body runs outside the command frame, a runtime call from it is not nested",
    async (mode) => {
      const { state } = stateOf()
      const result = await settled(
        inTransaction(state, mode, READ, async () => {
          rejectNested()
          return "value"
        }).then(valueOrThrow)
      )
      expect(result).toEqual({ value: "value" })
    }
  )

  // Ручка тіла — поле рядка: читання бачить лише відправник, `asRole` і `record`, а не
  // чергу з `abort`, `close` і полями спроби команди.
  it.each(["read", "snapshot"] as const)(
    "%s: the body gets only send, asRole and record, not the queue",
    async (mode) => {
      const { state } = stateOf()
      const keys = await inTransaction(state, mode, READ, async (tx) =>
        Object.keys(tx).sort()
      ).then(valueOrThrow)
      expect(keys).toEqual(["asRole", "record", "send"])
    }
  )

  it("a body that throws anything else is command.internal, logged", async () => {
    const { state, log } = stateOf()
    const boom = new Error("boom")
    const result = await settled(
      inTransaction(state, "read", READ, async () => {
        throw boom
      }).then(valueOrThrow)
    )
    expect(codeOf(result)).toBe("command.internal")
    expect(shapesOf(log)).toEqual([databaseError(boom)])
  })
})

/** Одне виконання оператора тіла через `inTransaction`: що побачив порт. */
async function sentThroughShell(text: string) {
  const { db, state, log } = stateOf()
  const result = await settled(
    inTransaction(state, "read", READ, async ({ send }) => {
      await send({ text, params: [] })
    }).then(valueOrThrow)
  )
  const reached = db.calls.some((c) => "text" in c && c.text === text)
  return { db, log, result, reached }
}

describe("the statement sender refuses shell verbs", () => {
  it.each([
    "COMMIT",
    "  begin",
    "SELECT 1; COMMIT",
    "SELECT 1;\nSAVEPOINT a",
    "/* note */ ROLLBACK",
    "-- note\nEND",
    "SET statement_timeout = 1",
    "RESET ALL",
    "DISCARD ALL",
    "LISTEN x",
    "PREPARE TRANSACTION 'x'",
    "DECLARE c CURSOR FOR SELECT 1",
    "CREATE TEMP TABLE t (a int)",
    "START TRANSACTION",
    "RELEASE a",
    "ABORT",
  ])("%j never reaches the port: command.internal", async (text) => {
    const { result, reached } = await sentThroughShell(text)
    expect(reached).toBe(false)
    expect(codeOf(result)).toBe("command.internal")
  })

  it.each([
    "SELECT 1",
    "SELECT 'a; COMMIT'",
    'SELECT "x;y" FROM t',
    "SET LOCAL x = 1",
    "SELECT pg_catalog.set_config('a', 'b', true)",
    "WITH c AS (SELECT 1) SELECT * FROM c",
    "SELECT 1;",
  ])("%j reaches the port", async (text) => {
    const { result, reached } = await sentThroughShell(text)
    expect(reached).toBe(true)
    expect(result).toHaveProperty("value")
  })

  it("a composed COMMIT never reaches the port: command.internal, rolled back, logged", async () => {
    const { db, state, log } = stateOf()
    const result = await settled(
      inTransaction(state, "read", READ, async ({ send }) => {
        await send({ text: "SELECT 1; COMMIT", params: [] })
      }).then(valueOrThrow)
    )
    expect(codeOf(result)).toBe("command.internal")
    expect(
      db.calls.some((c) => "text" in c && c.text.includes("SELECT 1; COMMIT"))
    ).toBe(false)
    expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
    // Вада оболонки — аномалія: подія без ідентифікаторів бази, текст — у причині.
    expect(batchesOf(log)).toEqual([
      [
        {
          name: "runtime.database-error",
          attempt: 1,
          database: {},
          cause: {
            kind: "exception",
            message: expect.stringMatching(
              /^statement text starts with "commit"/i
            ),
          },
        },
      ],
    ])
  })
})

describe("mode write", () => {
  const WRITE = () => ({ claims: NO_CLAIMS, role: "files" as const })

  it("returns the value only after the COMMIT tag; another tag is internal and destroys the connection", async () => {
    const { db, state } = stateOf((text) =>
      text === "COMMIT" ? { command: "ROLLBACK" } : undefined
    )
    const outcome = await inTransaction(state, "write", WRITE(), async () => 1)
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({ code: "command.internal" }),
        destroy: true,
      }),
      exit: "end",
    })
    expect(db.calls.at(-1)).toEqual({ release: true })
  })

  it("a lost connection after COMMIT was sent is unavailable with fate unknown, even when a late call refused in the meantime", async () => {
    const nested: unknown[] = []
    // Виклик рантайму, поки `COMMIT` у порту: той самий асинхронний
    // контекст — вкладений виклик.
    const { db, state } = stateOf((text) => {
      if (text !== "COMMIT") return undefined
      try {
        rejectNested()
      } catch (error) {
        nested.push(error)
      }
      return { error: lost }
    })
    const outcome = await inTransaction(state, "write", WRITE(), async () => 1)
    expect(nested).toEqual([new CommandFailure({ code: "command.nested" })])
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({
          code: "command.unavailable",
          fate: "unknown",
        }),
        destroy: true,
      }),
      exit: "end",
    })
    expect(db.calls.at(-1)).toEqual({ release: true })
  })

  it("a call refused before the COMMIT boundary sends only ROLLBACK", async () => {
    const { db, state } = stateOf()
    const outcome = await inTransaction(
      state,
      "write",
      WRITE(),
      async ({ send }) => {
        await send(SELECT)
        rejectNested()
      }
    )
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({ code: "command.nested" }),
        retry: false,
      }),
      exit: "body",
    })
    expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
    expect(db.calls.some((c) => "text" in c && c.text === "COMMIT")).toBe(false)
  })

  it("a call refused while the budget prelude of COMMIT runs still keeps COMMIT unsent (the boundary is one synchronous point)", async () => {
    let refused: unknown
    const { db, state, log } = stateOf((text) => {
      // Нижча межа перед `COMMIT` — відповідь, поки тривають продовження хука.
      if (text.includes("set_config('statement_timeout', $1")) {
        try {
          rejectNested()
        } catch (error) {
          refused = error
        }
      }
      return undefined
    })
    const outcome = await inTransaction(
      state,
      "write",
      WRITE(),
      async ({ send }) => {
        await send(SELECT)
        vi.advanceTimersByTime(40_000)
      }
    )
    expect(refused).toEqual(new CommandFailure({ code: "command.nested" }))
    // Тіло вже вийшло: пізня відмова до межі — ознака «тіло лишило роботу»,
    // `command.internal`, а не код самої відмови; вона не з журналу черги,
    // тож — запис оболонки.
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({ code: "command.internal" }),
      }),
      exit: "end",
    })
    expect(batchesOf(log)).toEqual([
      [shape("runtime.late-action", { attempt: 1 })],
    ])
    expect(db.calls.some((c) => "text" in c && c.text === "COMMIT")).toBe(false)
    expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
  })

  it("a call refused while the budget prelude of a statement runs keeps that statement unsent", async () => {
    const { db, state } = stateOf((text) => {
      // Нижча межа перед оператором: відмова приходить, поки вона тривала.
      if (text.includes("set_config('statement_timeout', $1")) {
        try {
          rejectNested()
        } catch {
          // відмову запам'ятала черга
        }
      }
      return undefined
    })
    const second = { text: "SELECT 2", params: [] }
    const outcome = await inTransaction(
      state,
      "write",
      WRITE(),
      async ({ send }) => {
        await send(SELECT)
        vi.advanceTimersByTime(40_000)
        await send(second).catch(() => undefined)
      }
    )
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({ code: "command.nested" }),
      }),
      exit: "end",
    })
    expect(db.calls.some((c) => "text" in c && c.text === "SELECT 2")).toBe(
      false
    )
  })

  it("an exhausted budget before COMMIT is command.timeout without fate unknown and without COMMIT", async () => {
    const { db, state } = stateOf()
    const outcome = await inTransaction(
      state,
      "write",
      WRITE(),
      async ({ send }) => {
        await send(SELECT)
        vi.advanceTimersByTime(60_000)
      }
    )
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({ code: "command.timeout" }),
      }),
      exit: "end",
    })
    expect(outcome).not.toHaveProperty("terminal.failure.error.fate")
    expect(db.calls.some((c) => "text" in c && c.text === "COMMIT")).toBe(false)
  })

  it("the frame of the command is the whole span: a call from the body is command.nested", async () => {
    const { state } = stateOf()
    const outcome = await inTransaction(
      state,
      "write",
      WRITE(),
      async ({ send }) => {
        await send(SELECT)
        await Promise.resolve().then(() => rejectNested())
      }
    )
    expect(outcome).toEqual({
      terminal: expect.objectContaining({
        failure: new CommandFailure({ code: "command.nested" }),
      }),
      exit: "body",
    })
  })
})

describe("the end of a failed attempt (through inTransaction)", () => {
  // Порт, чиє звільнення без знищення кидає: виняток іде в журнал.
  const throwingRelease = (db: ReturnType<typeof stateOf>["db"]) => ({
    connect: async () => {
      const client = await db.database.connect()
      return {
        query: client.query.bind(client),
        release: (destroy?: boolean) => {
          client.release(destroy)
          if (destroy !== true) throw new Error("already released")
        },
      }
    },
  })
  const failing = (state: RuntimeState) =>
    settled(
      inTransaction(state, "read", READ, async ({ send }) => {
        await send(SELECT)
      }).then(valueOrThrow)
    )

  it("a ROLLBACK tag proves the rollback: one release attempt; its exception goes to the journal, not outward", async () => {
    const { db, state, log } = stateOf((text) =>
      text === "SELECT 1" ? { error: dbError } : undefined
    )
    const result = await failing({ ...state, database: throwingRelease(db) })
    expect(codeOf(result)).toBe("command.internal")
    expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
    expect(db.calls.filter((c) => "release" in c)).toHaveLength(1)
    expect(shapesOf(log)).toEqual([
      databaseError(dbError),
      shape("runtime.release-error", {
        attempt: 1,
        error: new Error("already released"),
      }),
    ])
  })

  it.each([
    ["another tag", { command: "COMMIT" }],
    ["a throw", { error: new Error("gone") }],
  ])("%s on ROLLBACK destroys the connection", async (_, answer) => {
    const { db, state } = stateOf((text) =>
      text === "SELECT 1"
        ? { error: dbError }
        : text === "ROLLBACK"
          ? answer
          : undefined
    )
    await failing(state)
    expect(db.calls.slice(-2)).toEqual([
      { text: "ROLLBACK", params: [] },
      { release: true },
    ])
  })

  it("a lost connection is destroyed without ROLLBACK", async () => {
    const { db, state } = stateOf((text) =>
      text === "SELECT 1" ? { error: lost } : undefined
    )
    await failing(state)
    expect(db.calls.some((c) => "text" in c && c.text === "ROLLBACK")).toBe(
      false
    )
    expect(db.calls.at(-1)).toEqual({ release: true })
  })
})

// Мутації фінального дерева: правила, яких оракул не виражає.
describe("the shell keeps what the body, the sender and the entry rely on", () => {
  const WRITE = () => ({ claims: NO_CLAIMS, role: "files" as const })
  const drain = () => new Promise((resolve) => setTimeout(resolve, 5))

  it("a body failure reaches the caller as the same instance, not a copy", async () => {
    const { state } = stateOf()
    class Detailed extends CommandFailure {
      readonly detail = "kept"
    }
    const thrown = new Detailed({ code: "command.forbidden" })
    const outcome = await inTransaction(state, "read", READ, async () => {
      throw thrown
    })
    expect(outcome).toHaveProperty("terminal.failure", thrown)
    await expect(Promise.resolve(outcome).then(valueOrThrow)).rejects.toBe(
      thrown
    )
  })

  it("a body that swallows the refusal of a shell verb still cannot commit: command.internal, no COMMIT", async () => {
    const { db, state } = stateOf()
    const result = await inTransaction(
      state,
      "read",
      READ,
      async ({ send }) => {
        await send({ text: "SELECT 1; COMMIT", params: [] }).catch(
          () => undefined
        )
        return "value"
      }
    )
    expect(result).toHaveProperty(
      "terminal.failure.error.code",
      "command.internal"
    )
    expect(db.calls.some((c) => "text" in c && c.text === "COMMIT")).toBe(false)
    expect(labels(db.calls).slice(-2)).toEqual(["ROLLBACK", "release"])
  })

  it("a refused connection is an exit before the body: open", async () => {
    const db = fakeDatabase({
      query: () => ({}),
      connect: () => ({ error: lost }),
    })
    const state = {
      ...stateOf().state,
      database: db.database,
    } as RuntimeState
    const outcome = await inTransaction(state, "read", READ, async () => 1)
    expect(outcome).toHaveProperty("exit", "open")
    expect(outcome).toHaveProperty(
      "terminal.failure.error.code",
      "command.unavailable"
    )
  })

  it("the start body gets only send, asRole and record, not the queue", async () => {
    const { db } = stateOf()
    const keys = await inStartTransaction(
      { database: db.database },
      async (tx) => Object.keys(tx).sort()
    ).then(valueOrThrow)
    expect(keys).toEqual(["asRole", "record", "send"])
  })

  it("the last attempt of a deadlocked write is command.retry-exhausted: no pause, no timeout after it", async () => {
    const { state } = stateOf((text) =>
      text === "SELECT 1"
        ? { error: { code: "40P01", message: "deadlock" } }
        : undefined
    )
    // Бюджет менший за найкоротшу паузу: пауза після останньої спроби
    // обернула б вичерпаний повтор на `command.timeout`.
    const outcome = await inTransaction(
      { ...state, budgetMs: 10, maxAttempts: 1 },
      "write",
      WRITE(),
      async ({ send }) => send(SELECT)
    )
    expect(outcome).toHaveProperty(
      "terminal.failure.error.code",
      "command.retry-exhausted"
    )
  })

  // Приймач отримує пакет після кінця виклику, тож виклик рантайму з нього —
  // нова команда, а не `command.nested`.
  it("a sink that calls the runtime is called after the call: the call is not nested, the operator's code stands", async () => {
    const { state, log } = stateOf((text) =>
      text === SELECT.text
        ? { error: { code: "53200", message: "out of memory" } }
        : undefined
    )
    const calls: unknown[] = []
    log.mockImplementation(() => {
      try {
        rejectNested()
        calls.push("not nested")
      } catch (refusal) {
        calls.push(refusal)
      }
    })
    const outcome = await inTransaction(
      state,
      "write",
      WRITE(),
      async ({ send }) => {
        await send(SELECT)
      }
    )
    await drain()
    expect(calls).toEqual(["not nested"])
    expect(outcome).toHaveProperty(
      "terminal.failure.error.code",
      "command.internal"
    )
    expect(shapesOf(log)).toEqual([
      databaseError({ code: "53200", message: "out of memory" }),
    ])
  })

  it("a refusal of the command frame before the body exits is the body's own: a late call is still a journal entry", async () => {
    // Збережений `send` діє, поки `ROLLBACK` у порту: тіло вже вийшло, а
    // пакет виклику ще не доставлено (запис після доставки — нікуди).
    let kept: ShellBody["send"] | undefined
    const { state, log } = stateOf((text) => {
      if (text === "ROLLBACK") void kept?.(SELECT).catch(() => undefined)
      return undefined
    })
    const outcome = await inTransaction(
      state,
      "write",
      WRITE(),
      async ({ send }) => {
        kept = send
        // Кадр відмовляє до виходу тіла, тіло виходить саме цією відмовою.
        rejectNested()
      }
    )
    expect(outcome).toHaveProperty(
      "terminal.failure.error.code",
      "command.nested"
    )
    expect(shapesOf(log)).toEqual([
      shape("runtime.late-action", { attempt: 1 }),
    ])
  })

  it.each([
    [
      "anomaly",
      (tx: { anomaly(error: unknown): never }) => tx.anomaly(new Error("odd")),
      "command.internal",
    ],
    [
      "close with an entry",
      (tx: {
        close(
          error: { code: "command.unavailable" },
          detail: {
            name: "runtime.database-error"
            database: object
            error: unknown
          }
        ): CommandFailure
      }) => {
        throw tx.close(
          { code: "command.unavailable" },
          {
            name: "runtime.database-error",
            database: {},
            error: new Error("odd"),
          }
        )
      },
      "command.unavailable",
    ],
  ])(
    "%s: the refusal and its journal entry stand; a sink that calls the runtime does not take the refusal's place",
    async (_, act, code) => {
      const { state, log } = stateOf()
      log.mockImplementation(() => rejectNested())
      const outcome = await inTransaction(
        state,
        "write",
        WRITE(),
        async (tx) => {
          act(tx as never)
        }
      )
      expect(outcome).toHaveProperty("terminal.failure.error.code", code)
      expect(shapesOf(log)).toEqual([databaseError(new Error("odd"))])
    }
  )
})

// Один лік на `ctx.run` (по одній фазі) і перелік цілей (уся довжина разом).
describe("the count of the phases the server starts", () => {
  it.each<[string, number[], boolean[]]>([
    [
      "single phases and a list share it",
      [1, 498, 1, 1],
      [true, true, true, false],
    ],
    ["a list of exactly the limit fits", [500], [true]],
    ["a list over the limit does not fit", [501], [false]],
  ])("%s", async (_, counts, fits) => {
    const { state } = stateOf()
    const seen = await inTransaction(
      state,
      "write",
      { claims: NO_CLAIMS, role: "command" },
      async (tx) => counts.map((n) => tx.countSpawned(n))
    )
    expect(valueOrThrow(seen)).toEqual(fits)
  })
})
