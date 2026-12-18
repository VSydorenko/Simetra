import {
  CommandFailure,
  diagnosticEventSchema,
  type DiagnosticRecord,
} from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  CALL_DETAILS_MAX,
  CALL_RECORDS_MAX,
  currentCall,
  databaseOf,
  defaultSink,
  inCall,
} from "../call-scope"
import { inCommand, rejectNested } from "../hook-context"
import { recordingSink } from "./diagnostics-support"

// Область виклику (Р-368-16): буфер, межа, одна доставка й типовий приймач.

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

describe("call scope (Р-368-16)", () => {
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

  it("the sink runs outside every call scope, also when its call ran inside another: a runtime call from it is a new call", async () => {
    const outer = recordingSink()
    let inner: ReturnType<typeof currentCall> | undefined
    let outerJournal: ReturnType<typeof currentCall> | undefined
    // Збій приймача рантайм поглинає: результат перевірки — у змінній.
    let scopeInSink: "present" | "absent" | undefined
    outer.mockImplementation(() => {
      try {
        currentCall()
        scopeInSink = "present"
      } catch {
        scopeInSink = "absent"
      }
    })
    // Виклик із пакетом — усередині іншого виклику: приймач не бачить і
    // зовнішньої області.
    await inCall(recordingSink(), () =>
      inCall(outer, async () => {
        outerJournal = currentCall()
        await inCall(recordingSink(), async () => {
          inner = currentCall()
        })
        currentCall().write(late)
      })
    )
    expect(outer).toHaveBeenCalledTimes(1)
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
