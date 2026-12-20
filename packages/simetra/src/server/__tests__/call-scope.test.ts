import {
  COMMAND_ERROR_OUTCOME,
  CommandFailure,
  causeOf,
  diagnosticEventSchema,
  type CommandError,
  type DiagnosticRecord,
} from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  CALL_DETAILS_MAX,
  CALL_RECORDS_MAX,
  addOptional,
  currentCall,
  databaseOf,
  emitDiagnostic,
  diagnosticEventBase,
  inCall,
  inPacket,
  type CallSpec,
  type TransactionState,
} from "../call-scope"
import { defaultSink } from "../default-sink"
import {
  FILE_STORE_REASON_OUTCOME,
  FileStoreError,
  type FileStoreErrorReason,
} from "../file-store"
import { inCommand, rejectNested } from "../hook-context"
import { fullSink, recordingSink } from "./diagnostics-support"

// Область виклику: буфер, межа, одна доставка й типовий приймач.

const late = { name: "runtime.late-action", attempt: 1 } as const

/** Виклик, що пише `n` подробиць; повертає пакети приймача. */
async function callWith(n: number) {
  const sink = recordingSink()
  await inCall(sink, async () => {
    for (let i = 0; i < n; i++) currentCall().write(late)
  })
  return sink.mock.calls.map(([records]) => records)
}

const names = (records: readonly DiagnosticRecord[]) =>
  records.map(({ event }) => event.name)

afterEach(() => {
  vi.restoreAllMocks()
})

describe("call scope", () => {
  it("reserves two of 64 places: 62 details, the overflow and the completion event", () => {
    expect(CALL_RECORDS_MAX).toBe(64)
    expect(CALL_DETAILS_MAX).toBe(62)
  })

  it("62 details fit: one packet, no overflow", async () => {
    const batches = await callWith(62)
    expect(batches).toHaveLength(1)
    expect(names(batches[0]!)).toEqual(Array(62).fill("runtime.late-action"))
  })

  it("the 63rd detail gives runtime.buffer-overflow with counts.dropped 1", async () => {
    const batches = await callWith(63)
    expect(batches).toHaveLength(1)
    const records = batches[0]!
    expect(records).toHaveLength(63)
    expect(names(records.slice(0, 62))).toEqual(
      Array(62).fill("runtime.late-action")
    )
    const overflow = records[62]!
    expect(overflow.event).toMatchObject({
      name: "runtime.buffer-overflow",
      severity: "warn",
      counts: { dropped: 1 },
    })
    expect(overflow.cause).toBeUndefined()
  })

  it("every detail past the limit is counted: 65 details drop 3", async () => {
    const records = (await callWith(65))[0]!
    expect(records).toHaveLength(63)
    expect(records[62]!.event.counts).toEqual({ dropped: 3 })
  })

  it("every event passes the T0 schema and carries the call's callId", async () => {
    const records = (await callWith(63))[0]!
    const callIds = new Set(records.map(({ event }) => event.callId))
    expect(callIds.size).toBe(1)
    for (const { event } of records) {
      expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
    }
  })

  it("an empty call delivers no packet", async () => {
    expect(await callWith(0)).toEqual([])
  })

  it("each call has its own callId", async () => {
    const [a] = await callWith(1)
    const [b] = await callWith(1)
    expect(a![0]!.event.callId).not.toBe(b![0]!.event.callId)
  })

  it("delivers once, before the result returns; a write after the delivery goes nowhere", async () => {
    const sink = recordingSink()
    let journal: ReturnType<typeof currentCall> | undefined
    const result = await inCall(sink, async () => {
      journal = currentCall()
      journal.write(late)
      return "value"
    })
    expect(result).toBe("value")
    expect(sink).toHaveBeenCalledTimes(1)
    journal!.write(late)
    journal!.deliver()
    expect(sink).toHaveBeenCalledTimes(1)
    expect(sink.mock.calls[0]![0]).toHaveLength(1)
  })

  it("delivers when the work rejects, and the rejection stands", async () => {
    const sink = recordingSink()
    const boom = new Error("boom")
    await expect(
      inCall(sink, async () => {
        currentCall().write(late)
        throw boom
      })
    ).rejects.toBe(boom)
    expect(sink).toHaveBeenCalledTimes(1)
  })

  it("a sink that throws or rejects does not change the call", async () => {
    const throwing = vi.fn(() => {
      throw new Error("sink down")
    })
    await expect(
      inCall(throwing, async () => {
        currentCall().write(late)
        return "value"
      })
    ).resolves.toBe("value")
    expect(throwing).toHaveBeenCalledTimes(1)
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    try {
      // Не `vi.fn`: шпигун сам обробляє повернену обіцянку (`settledResults`)
      // і приховав би необроблену відмову.
      let rejected = 0
      const rejecting = () => {
        rejected++
        return Promise.reject(new Error("sink down"))
      }
      await expect(
        inCall(rejecting, async () => {
          currentCall().write(late)
          return "value"
        })
      ).resolves.toBe("value")
      expect(rejected).toBe(1)
      await new Promise((resolve) => setImmediate(resolve))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })

  it("the sink runs outside every call scope, also when its call ran inside an action packet: a runtime call from it is a new call", async () => {
    const sink = recordingSink()
    let inner: ReturnType<typeof currentCall> | undefined
    let outerJournal: ReturnType<typeof currentCall> | undefined
    // Збій приймача рантайм поглинає: результат перевірки — у змінній.
    let scopeInSink: "present" | "absent" | undefined
    sink.mockImplementation(() => {
      try {
        currentCall()
        scopeInSink = "present"
      } catch {
        scopeInSink = "absent"
      }
    })
    // Виклик із пакетом — усередині пакета дії: приймач не бачить і області
    // пакета (вкладений виклик в області виклику пакета не доставляє, Р-Ж4-9).
    await inCall(recordingSink(), async () => {
      outerJournal = currentCall()
      const packet = currentCall().packet()
      await inPacket(packet, () =>
        inCall(sink, async () => {
          inner = currentCall()
          currentCall().write(late)
        })
      )
    })
    expect(sink).toHaveBeenCalledTimes(1)
    expect(scopeInSink).toBe("absent")
    expect(inner!.callId).not.toBe(outerJournal!.callId)
  })

  it("the sink runs outside the command frame even when the call ran inside one", async () => {
    const refuse = vi.fn(() => new CommandFailure({ code: "command.nested" }))
    const outcome: unknown[] = []
    const sink = recordingSink()
    sink.mockImplementation(() => {
      try {
        rejectNested()
        outcome.push("outside")
      } catch (error) {
        outcome.push(error)
      }
    })
    await inCommand(
      { command: { active: true }, tx: { refuse }, depth: 0 },
      () =>
        inCall(sink, async () => {
          currentCall().write(late)
        })
    )
    expect(outcome).toEqual(["outside"])
    expect(refuse).not.toHaveBeenCalled()
  })

  it("a separate packet of the same call: own delivery, same callId", async () => {
    const sink = recordingSink()
    let packet: ReturnType<typeof currentCall> | undefined
    await inCall(sink, async () => {
      currentCall().write(late)
      packet = currentCall().packet()
    })
    packet!.write({ name: "runtime.after-commit-error", error: new Error("x") })
    packet!.deliver()
    const [main, after] = sink.mock.calls.map(([records]) => records)
    expect(names(after!)).toEqual(["runtime.after-commit-error"])
    expect(after![0]!.event.callId).toBe(main![0]!.event.callId)
    expect(after![0]!.event).not.toHaveProperty("attempt")
    expect(diagnosticEventSchema.safeParse(after![0]!.event).success).toBe(true)
  })

  it("database fields that fail their schema are left out, not thrown", () => {
    expect(
      databaseOf({
        code: "23505",
        table: "t".repeat(64),
        schema: "public",
        column: 7,
        constraint: "c",
      })
    ).toEqual({ sqlstate: "23505", schema: "public", constraint: "c" })
    expect(databaseOf({ code: "ECONNRESET" })).toEqual({})
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    expect(databaseOf(revoked.proxy)).toEqual({})
  })

  it("the default sink writes every warn and error event as one JSON line, without the cause", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const event = (name: string, severity: "info" | "warn" | "error") =>
      ({
        schema: 1,
        eventId: "00000000-0000-4000-8000-000000000001",
        time: "2026-12-18T10:00:00.000Z",
        name,
        severity,
        source: "server",
      }) as DiagnosticRecord["event"]
    defaultSink([
      {
        event: event("runtime.database-error", "error"),
        cause: { kind: "exception", name: "Error", message: "secret value" },
      },
      { event: event("runtime.late-action", "warn") },
      { event: event("runtime.call", "info") },
    ])
    expect(error.mock.calls).toEqual([
      [JSON.stringify(event("runtime.database-error", "error"))],
      [JSON.stringify(event("runtime.late-action", "warn"))],
    ])
  })
})

// Подія завершення й межа виклику (Р-Ж2-5, Р-Ж2-6): виклик методу — `inCall`
// зі `spec`, стан транзакції ставить кінець оболонки, тут — як факт області.

const spec: CallSpec = { method: "run" }

/** Виклик зі `spec`: `prepare` ставить факти транзакції, `body` — кидає чи повертає. */
async function methodCall(
  body: () => unknown,
  prepare: (journal: ReturnType<typeof currentCall>) => void = () => undefined,
  callSpec: CallSpec = spec
) {
  const sink = fullSink()
  const result = await inCall(
    sink,
    async () => {
      prepare(currentCall())
      return body()
    },
    callSpec
  ).then(
    (value) => ({ ok: true as const, value }),
    (thrown: unknown) => ({ ok: false as const, thrown })
  )
  const records = sink.mock.calls.flatMap(([batch]) => [...batch])
  const completions = records.filter(
    ({ event }) => event.name === "runtime.call"
  )
  expect(completions).toHaveLength(1)
  for (const { event } of records) diagnosticEventSchema.parse(event)
  return { result, records, call: completions[0]!.event }
}

/** Транзакція виклику, як її лишає кінець оболонки. */
const transaction =
  (state: TransactionState, writes: boolean, attempt = 1) =>
  (journal: ReturnType<typeof currentCall>) => {
    journal.beginTransaction(attempt, writes)
    journal.markTransaction(state)
  }

const revoked = (): unknown => {
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  return proxy
}

describe("the completion event (Р-Ж2-5)", () => {
  it("a value is outcome ok, severity info, last in the packet; without a transaction none and no attempt", async () => {
    const { result, call, records } = await methodCall(() => "value")
    expect(result).toEqual({ ok: true, value: "value" })
    expect(call).toMatchObject({
      name: "runtime.call",
      severity: "info",
      method: "run",
      outcome: "ok",
      transaction: "none",
    })
    expect(call).not.toHaveProperty("attempt")
    expect(Number.isInteger(call.durationMs)).toBe(true)
    expect(records.at(-1)!.event).toBe(call)
  })

  it("is the last record also after runtime.buffer-overflow, in the reserved place", async () => {
    const { records } = await methodCall(() => {
      for (let i = 0; i < 70; i++) currentCall().write(late)
    })
    expect(names(records).slice(-2)).toEqual([
      "runtime.buffer-overflow",
      "runtime.call",
    ])
    expect(records).toHaveLength(64)
  })

  it.each(Object.entries(COMMAND_ERROR_OUTCOME))(
    "a CommandFailure %s passes as is: outcome %s",
    async (code, outcome) => {
      const failure = new CommandFailure({ code } as CommandError)
      const { result, call } = await methodCall(() => {
        throw failure
      })
      expect(result).toEqual({ ok: false, thrown: failure })
      expect((result as { thrown: unknown }).thrown).toBe(failure)
      expect(call).toMatchObject({
        outcome,
        code,
        severity: outcome === "failed" ? "error" : "info",
      })
    }
  )

  it("takes reason and operation of a refusal and the object id from the catalog, each only when it passes its schema", async () => {
    const OBJECT = "11111111-1111-4111-8111-111111111111"
    const ref = { kind: "Catalog" as const, name: "Client" }
    const refused = (error: {
      reason?: string
      object?: CommandError["object"]
      operation?: CommandError["operation"]
    }) =>
      methodCall(
        () => {
          throw new CommandFailure({ code: "command.invalid", ...error })
        },
        undefined,
        { method: "run", objectIdOf: (r) => (r === ref ? OBJECT : undefined) }
      )
    expect(
      (
        await refused({
          reason: "request-id",
          object: ref,
          operation: "create",
        })
      ).call
    ).toMatchObject({
      reason: "request-id",
      object: OBJECT,
      operation: "create",
    })
    const bad = (
      await refused({
        reason: "not a reason",
        object: { kind: "Catalog", name: "Other" },
        operation: "bogus" as never,
      })
    ).call
    expect(bad).not.toHaveProperty("reason")
    expect(bad).not.toHaveProperty("object")
    expect(bad).not.toHaveProperty("operation")
    expect(bad).toMatchObject({ code: "command.invalid", outcome: "refused" })
  })

  it("never throws: a reader that throws drops its field alone, the call keeps its result", async () => {
    const { result, call } = await methodCall(() => "value", undefined, {
      method: "run",
      countsOf: () => {
        throw new Error("counts")
      },
    })
    expect(result).toEqual({ ok: true, value: "value" })
    expect(call).not.toHaveProperty("counts")
    const withCounts = await methodCall(() => 1, undefined, {
      method: "run",
      countsOf: () => ({ rows: 2, operations: -1 }),
    })
    expect(withCounts.call).not.toHaveProperty("counts")
    const good = await methodCall(() => 1, undefined, {
      method: "run",
      countsOf: () => ({ rows: 2 }),
    })
    expect(good.call.counts).toEqual({ rows: 2 })
    const failing = await methodCall(
      () => {
        throw new CommandFailure({ code: "command.invalid", reason: "x" })
      },
      undefined,
      {
        method: "run",
        objectIdOf: () => {
          throw new Error("catalog")
        },
      }
    )
    expect(failing.call).toMatchObject({ code: "command.invalid" })
  })

  it("an invalid result counter does not take counts.dropped with it", async () => {
    const { call } = await methodCall(
      () => {
        currentCall().write({
          name: "app.event",
          object: "Task",
          phase: 1,
          input: { name: "bad name", severity: "info" },
        })
        return 1
      },
      undefined,
      { method: "run", countsOf: () => ({ rows: 2, operations: -1 }) }
    )
    expect(call.counts).toEqual({ dropped: 1 })
  })

  it("every event of the call, details and packet included, carries the request", async () => {
    const request = {
      requestId: "req-1",
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
    }
    const sink = fullSink()
    let packet: ReturnType<typeof currentCall> | undefined
    await inCall(
      sink,
      async () => {
        currentCall().write(late)
        packet = currentCall().packet()
      },
      { method: "run", request }
    )
    packet!.write(late)
    packet!.deliver()
    const events = sink.mock.calls.flatMap(([batch]) =>
      batch.map((r) => r.event)
    )
    expect(events).toHaveLength(3)
    for (const event of events) expect(event).toMatchObject(request)
  })

  it("without a request every call gets its own UUID requestId", async () => {
    const a = await methodCall(() => 1)
    const b = await methodCall(() => 1)
    expect(a.call.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(a.call.requestId).not.toBe(b.call.requestId)
  })
})

describe("the call boundary (Р-Ж2-6)", () => {
  it.each(Object.keys(FILE_STORE_REASON_OUTCOME) as FileStoreErrorReason[])(
    "FileStoreError %s passes as is: outcome from the map, reason without code",
    async (reason) => {
      const error = new FileStoreError(reason, "x")
      const { result, call, records } = await methodCall(() => {
        throw error
      })
      expect((result as { thrown: unknown }).thrown).toBe(error)
      expect(call).toMatchObject({
        outcome: FILE_STORE_REASON_OUTCOME[reason],
        reason,
      })
      expect(call).not.toHaveProperty("code")
      expect(names(records)).toEqual(["runtime.call"])
    }
  )

  it("splits the reasons: a rule refuses, the environment fails", () => {
    expect(FILE_STORE_REASON_OUTCOME).toEqual({
      "too-large": "refused",
      "foreign-bucket": "refused",
      "binding-changed": "refused",
      "no-binding": "refused",
      "bad-limit": "refused",
      "bad-key": "refused",
      "in-recovery": "failed",
      "bad-listing": "failed",
    })
  })

  it.each([
    ["an Error", () => new Error("secret row data")],
    ["a string", () => "boom"],
    ["undefined", () => undefined],
    ["a revoked Proxy", revoked],
  ])(
    "%s becomes command.internal and runtime.internal-error with the exception as cause",
    async (_name, make) => {
      const thrown = make()
      const { result, call, records } = await methodCall(() => {
        throw thrown
      })
      const error = (result as { thrown: unknown }).thrown
      expect(error).toBeInstanceOf(CommandFailure)
      expect((error as CommandFailure).error).toEqual({
        code: "command.internal",
      })
      expect(names(records)).toEqual(["runtime.internal-error", "runtime.call"])
      expect(records[0]!.event).toMatchObject({ severity: "error" })
      expect(records[0]!.cause).toEqual(causeOf(thrown))
      expect(call).toMatchObject({
        outcome: "failed",
        code: "command.internal",
        transaction: "none",
      })
    }
  )

  it("the internal-error event carries the attempt of the last transaction, when there was one", async () => {
    const { records } = await methodCall(
      () => {
        throw new Error("x")
      },
      transaction("rolled_back", false, 2)
    )
    expect(records[0]!.event).toMatchObject({
      name: "runtime.internal-error",
      attempt: 2,
    })
    expect(records[1]!.event).toMatchObject({
      transaction: "rolled_back",
      attempt: 2,
    })
  })

  it("a residual begun reads as rolled_back, without commitUnknown", async () => {
    const { result, call } = await methodCall(
      () => {
        throw new Error("x")
      },
      transaction("begun", true)
    )
    expect((result as { thrown: CommandFailure }).thrown.error).toEqual({
      code: "command.internal",
    })
    expect(call.transaction).toBe("rolled_back")
  })

  describe("a residual in-doubt of a write is older than the class of the exception", () => {
    it.each([
      ["an Error", () => new Error("x")],
      [
        "a CommandFailure without the flag",
        () => new CommandFailure({ code: "command.invalid" }),
      ],
      [
        "a CommandFailure with another code",
        () => new CommandFailure({ code: "command.unavailable" }),
      ],
      ["a FileStoreError", () => new FileStoreError("no-binding", "x")],
      ["a revoked Proxy", revoked],
    ])(
      "%s gives command.internal with commitUnknown, transaction unknown",
      async (_n, make) => {
        const { result, call } = await methodCall(
          () => {
            throw make()
          },
          transaction("in-doubt", true, 2)
        )
        expect((result as { thrown: CommandFailure }).thrown.error).toEqual({
          code: "command.internal",
          commitUnknown: true,
        })
        expect(call).toMatchObject({
          outcome: "failed",
          code: "command.internal",
          transaction: "unknown",
          attempt: 2,
        })
      }
    )
  })

  describe("after committed of a write transaction", () => {
    it("any value but CommandFailure and FileStoreError becomes command.internal with commitUnknown; transaction stays committed", async () => {
      for (const make of [() => new Error("x"), revoked]) {
        const { result, call } = await methodCall(
          () => {
            throw make()
          },
          transaction("committed", true)
        )
        expect((result as { thrown: CommandFailure }).thrown.error).toEqual({
          code: "command.internal",
          commitUnknown: true,
        })
        expect(call.transaction).toBe("committed")
      }
    })

    it.each(Object.keys(FILE_STORE_REASON_OUTCOME) as FileStoreErrorReason[])(
      "a FileStoreError %s passes as is: a retry of the committed step is safe, no commitUnknown",
      async (reason) => {
        const error = new FileStoreError(reason, "x")
        const { result, call } = await methodCall(
          () => {
            throw error
          },
          transaction("committed", true)
        )
        expect((result as { thrown: unknown }).thrown).toBe(error)
        expect(call).toMatchObject({
          outcome: FILE_STORE_REASON_OUTCOME[reason],
          transaction: "committed",
          reason,
        })
      }
    )

    it("a CommandFailure passes as is (a refusal after the commit stays a refusal)", async () => {
      const failure = new CommandFailure({ code: "invitation.invalid" })
      const { result, call } = await methodCall(
        () => {
          throw failure
        },
        transaction("committed", true)
      )
      expect((result as { thrown: unknown }).thrown).toBe(failure)
      expect(call).toMatchObject({
        outcome: "refused",
        transaction: "committed",
      })
    })
  })

  describe("after committed of a read transaction", () => {
    it("an Error becomes command.internal without commitUnknown", async () => {
      const { result, call } = await methodCall(
        () => {
          throw new Error("x")
        },
        transaction("committed", false)
      )
      expect((result as { thrown: CommandFailure }).thrown.error).toEqual({
        code: "command.internal",
      })
      expect(call.transaction).toBe("committed")
    })

    it("a FileStoreError passes as is", async () => {
      const error = new FileStoreError("no-binding", "x")
      const { result } = await methodCall(
        () => {
          throw error
        },
        transaction("committed", false)
      )
      expect((result as { thrown: unknown }).thrown).toBe(error)
    })
  })

  it("a CommandFailure that carries commitUnknown from the shell passes as is, transaction unknown", async () => {
    const failure = new CommandFailure({
      code: "command.unavailable",
      commitUnknown: true,
    })
    const { result, call } = await methodCall(
      () => {
        throw failure
      },
      transaction("unknown", true)
    )
    expect((result as { thrown: unknown }).thrown).toBe(failure)
    expect(call).toMatchObject({
      outcome: "failed",
      code: "command.unavailable",
      transaction: "unknown",
    })
  })

  it("without a spec the call does not cross the boundary: the raw value stands, no completion event", async () => {
    const sink = fullSink()
    const boom = new Error("boom")
    await expect(
      inCall(sink, async () => {
        throw boom
      })
    ).rejects.toBe(boom)
    expect(sink).not.toHaveBeenCalled()
  })
})

describe("the shared parts of an event (Р-Ж3-4)", () => {
  const record = (name: string): DiagnosticRecord => ({
    event: {
      ...diagnosticEventBase({ requestId: "req-e" }),
      name,
      severity: "info",
    },
  })

  it("the base carries the request and no callId; a trace only when the request has one", () => {
    const base = diagnosticEventBase({
      requestId: "r",
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
    })
    expect(base).toMatchObject({
      schema: 1,
      source: "server",
      requestId: "r",
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
    })
    expect(base).not.toHaveProperty("callId")
    expect(diagnosticEventBase({ requestId: "r" })).not.toHaveProperty(
      "traceId"
    )
  })

  it("an optional field joins the event only when it passes its schema; an unreadable one is dropped alone", () => {
    const event = { ...record("data.request").event }
    addOptional(event, () => ({ code: "command.invalid", reason: "a b\nc" }))
    expect(event.code).toBe("command.invalid")
    expect(event).not.toHaveProperty("reason")
    addOptional(event, () => {
      throw new Error("unreadable")
    })
    expect(event.code).toBe("command.invalid")
  })

  it("outside a call scope the record goes straight to the sink, once", () => {
    const sink = fullSink()
    emitDiagnostic(sink, record("data.request"))
    expect(sink).toHaveBeenCalledTimes(1)
    expect(names(sink.mock.calls[0]![0])).toEqual(["data.request"])
  })

  it("outside a call scope a sink that throws or rejects changes nothing", async () => {
    expect(() =>
      emitDiagnostic(() => {
        throw new Error("sink down")
      }, record("data.request"))
    ).not.toThrow()
    expect(() =>
      emitDiagnostic(
        () => Promise.reject(new Error("sink down")),
        record("data.request")
      )
    ).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  // І-Ж3-11: запис усередині області йде пакетом зовнішнього виклику.
  it("inside a call scope the record waits for the packet of that call, before its completion", async () => {
    const outer = fullSink()
    const direct = fullSink()
    await inCall(
      outer,
      async () => {
        currentCall().write(late)
        emitDiagnostic(direct, record("data.request"))
        expect(outer).not.toHaveBeenCalled()
        expect(direct).not.toHaveBeenCalled()
      },
      { method: "run" }
    )
    expect(direct).not.toHaveBeenCalled()
    expect(outer).toHaveBeenCalledTimes(1)
    expect(names(outer.mock.calls[0]![0])).toEqual([
      "runtime.late-action",
      "data.request",
      "runtime.call",
    ])
  })

  it("inside a scope a record past the buffer limit is counted as dropped, not delivered early", async () => {
    const outer = fullSink()
    const direct = fullSink()
    await inCall(outer, async () => {
      for (let i = 0; i < CALL_DETAILS_MAX; i++) currentCall().write(late)
      emitDiagnostic(direct, record("data.request"))
    })
    expect(direct).not.toHaveBeenCalled()
    const last = outer.mock.calls[0]![0].at(-1)!.event
    expect(last).toMatchObject({
      name: "runtime.buffer-overflow",
      counts: { dropped: 1 },
    })
  })

  it("a handle kept past the delivery sends the record to its sink, outside the scope", async () => {
    const outer = fullSink()
    let kept: ReturnType<typeof currentCall> | undefined
    await inCall(outer, async () => {
      kept = currentCall()
      kept.write(late)
    })
    outer.mockClear()
    kept!.append(record("data.request"))
    expect(outer).toHaveBeenCalledTimes(1)
  })
})

// #896, Р-Ж4-9: вид області — явна ознака. Вкладений виклик в області виклику
// доставляє пакет у буфер цієї області; виклик з пакета дії — власна доставка.
describe("a nested call (Р-Ж4-9)", () => {
  const run: CallSpec = { method: "run" }

  it("inside a call scope its packet joins the outer buffer: one delivery after the outer call, two runtime.call with different callId", async () => {
    const outer = fullSink()
    const nested = fullSink()
    let callsInside: number | undefined
    await inCall(
      outer,
      async () => {
        await inCall(
          nested,
          async () => {
            currentCall().write(late)
          },
          run
        )
        callsInside = outer.mock.calls.length + nested.mock.calls.length
        currentCall().write(late)
      },
      run
    )
    expect(callsInside).toBe(0)
    expect(nested).not.toHaveBeenCalled()
    expect(outer).toHaveBeenCalledTimes(1)
    const packet = outer.mock.calls[0]![0]
    expect(names(packet)).toEqual([
      "runtime.late-action",
      "runtime.call",
      "runtime.late-action",
      "runtime.call",
    ])
    const [innerLate, innerCall, outerLate, outerCall] = packet.map(
      ({ event }) => event.callId
    )
    expect(innerLate).toBe(innerCall)
    expect(outerLate).toBe(outerCall)
    expect(innerCall).not.toBe(outerCall)
  })

  it("a nested packet past the outer limit is counted in the outer runtime.buffer-overflow", async () => {
    const outer = fullSink()
    await inCall(
      outer,
      async () => {
        for (let i = 0; i < CALL_DETAILS_MAX - 1; i++) currentCall().write(late)
        // Вкладений пакет — подробиця й подія завершення: місце є лише одній.
        await inCall(
          fullSink(),
          async () => {
            currentCall().write(late)
          },
          run
        )
      },
      run
    )
    expect(outer).toHaveBeenCalledTimes(1)
    const packet = outer.mock.calls[0]![0]
    expect(packet).toHaveLength(CALL_RECORDS_MAX)
    expect(packet.at(-2)!.event).toMatchObject({
      name: "runtime.buffer-overflow",
      counts: { dropped: 1 },
    })
    expect(packet.at(-1)!.event.name).toBe("runtime.call")
  })

  it("a nested call that ends after the outer delivery sends its packet to the sink once, whole", async () => {
    const outer = fullSink()
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    let continuation: Promise<unknown> | undefined
    await inCall(
      outer,
      async () => {
        // Продовження, яке виклик не чекав, лишається в його області.
        continuation = gate.then(() =>
          inCall(
            fullSink(),
            async () => {
              currentCall().write(late)
            },
            run
          )
        )
      },
      run
    )
    expect(outer).toHaveBeenCalledTimes(1)
    open()
    await continuation
    expect(outer).toHaveBeenCalledTimes(2)
    expect(names(outer.mock.calls[1]![0])).toEqual([
      "runtime.late-action",
      "runtime.call",
    ])
  })

  it("a call nested two deep waits for the outermost call", async () => {
    const outer = fullSink()
    await inCall(
      outer,
      () =>
        inCall(
          fullSink(),
          () =>
            inCall(
              fullSink(),
              async () => {
                currentCall().write(late)
              },
              run
            ),
          run
        ),
      run
    )
    expect(outer).toHaveBeenCalledTimes(1)
    expect(names(outer.mock.calls[0]![0])).toEqual([
      "runtime.late-action",
      "runtime.call",
      "runtime.call",
      "runtime.call",
    ])
  })

  it("a call from an action packet has its own delivery, before the action ends, not under the packet limit", async () => {
    const sink = fullSink()
    let calledBeforeEnd: number | undefined
    let packet: ReturnType<typeof currentCall> | undefined
    await inCall(sink, async () => {
      packet = currentCall().packet()
    })
    sink.mockClear()
    await inPacket(packet!, async () => {
      for (let i = 0; i < CALL_DETAILS_MAX; i++) currentCall().write(late)
      await inCall(
        sink,
        async () => {
          currentCall().write(late)
        },
        run
      )
      calledBeforeEnd = sink.mock.calls.length
    })
    packet!.deliver()
    expect(calledBeforeEnd).toBe(1)
    expect(names(sink.mock.calls[0]![0])).toEqual([
      "runtime.late-action",
      "runtime.call",
    ])
    const after = sink.mock.calls[1]![0]
    expect(after).toHaveLength(CALL_DETAILS_MAX)
    expect(names(after)).not.toContain("runtime.buffer-overflow")
  })
})
