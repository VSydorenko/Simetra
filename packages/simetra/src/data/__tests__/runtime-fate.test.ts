import {
  CommandFailure,
  isRetryable,
  PAYLOAD_MAX_BYTES,
  type DataRequest,
  type DataResponse,
} from "simetra/model"
import { describe, expect, it, vi } from "vitest"
import { createDataRuntime, type DataLogEntry } from "../index"
import { runtimeHandleOf } from "../runtime/handle"
import {
  OBJECT_ID,
  SERVER_HASH,
  SUBJECT,
  clientCatalog,
  controlledTransport,
  failed,
  failedWrite,
  ok,
} from "./support"

/*
 * Доля запиту в обгортці транспорту рантайму (П4-B §7.3, рядки (б), (г), (д)):
 * кожна відмова `run` несе `fate`, відмова читання — ні; не-конверт —
 * `unknown`; причина закриття долі не несе.
 */

// Ядро шле `run` уже на дроті; обгортка тіла не розбирає, тож форма операції
// тут не важить.
const runOf = (values: Record<string, unknown> = {}) =>
  ({
    type: "run",
    operation: { action: "update", object: OBJECT_ID, id: "k1", values },
    kernels: { [OBJECT_ID]: "0".repeat(64) },
  }) as unknown as DataRequest["request"]
const RUN = runOf()
const READ: DataRequest["request"] = {
  type: "read",
  items: [{ type: "version" }],
}

async function failureOf(promise: Promise<unknown>) {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e
  )
  expect(error).toBeInstanceOf(CommandFailure)
  return (error as CommandFailure).error
}

function setup() {
  const t = controlledTransport()
  const log = vi.fn<(entry: DataLogEntry) => void>()
  const onSessionChanged = vi.fn()
  const runtime = createDataRuntime({
    catalog: clientCatalog(),
    transport: t.transport,
    subject: SUBJECT,
    log,
    onSessionChanged,
  })
  return { ...t, runtime, log, onSessionChanged, ...runtimeHandleOf(runtime) }
}

/** Answers the oldest request with a value outside any envelope. */
const respondRaw = (t: ReturnType<typeof setup>, raw: unknown) =>
  t.respond(raw as DataResponse)

const transportFailures = (log: ReturnType<typeof setup>["log"]) =>
  log.mock.calls.filter(([entry]) => entry.kind === "transport-failed").length

describe("a decoded response", () => {
  it.each(["not_applied", "applied", "unknown"] as const)(
    "a run refusal keeps the server's fate %s",
    async (fate) => {
      const t = setup()
      const pending = failureOf(t.send(RUN))
      t.respond(failedWrite({ code: "command.busy", fate }))
      expect(await pending).toEqual({ code: "command.busy", fate })
    }
  )

  it("a read refusal carries no fate", async () => {
    const t = setup()
    const pending = failureOf(t.send(READ))
    t.respond(failed({ code: "command.busy" }))
    expect(await pending).toEqual({ code: "command.busy" })
  })
})

describe("a response outside the envelope (row б)", () => {
  // Правдоподібні `fate: "not_applied"` і повторюваний код, але конверт
  // недійсний: прочитаний без схеми, він відкрив би повтор.
  it.each([
    [
      "no serverHash",
      {
        ok: false,
        error: { code: "command.unavailable", fate: "not_applied" },
      },
    ],
    [
      "path without pathKind",
      {
        ok: false,
        error: { code: "command.busy", fate: "not_applied", path: "title" },
        serverHash: SERVER_HASH,
      },
    ],
    [
      "a write error without fate",
      { ok: false, error: { code: "command.busy" }, serverHash: SERVER_HASH },
    ],
    ["HTML of a proxy", "<html>502 Bad Gateway</html>"],
    ["no body", undefined],
  ])("run, %s: command.unavailable, fate unknown, logged", async (_, raw) => {
    const t = setup()
    const pending = failureOf(t.send(RUN))
    respondRaw(t, raw)
    expect(await pending).toEqual({
      code: "command.unavailable",
      fate: "unknown",
    })
    expect(transportFailures(t.log)).toBe(1)
  })

  it("read, a write error with fate: command.unavailable without fate, logged", async () => {
    const t = setup()
    const pending = failureOf(t.send(READ))
    respondRaw(t, {
      ok: false,
      error: { code: "command.busy", fate: "not_applied" },
      serverHash: SERVER_HASH,
    })
    expect(await pending).toEqual({ code: "command.unavailable" })
    expect(transportFailures(t.log)).toBe(1)
  })

  it("an envelope with another serverHash outside the schema asks for no version", async () => {
    const t = setup()
    const pending = failureOf(t.send(RUN))
    respondRaw(t, {
      ok: false,
      error: { code: "command.busy", path: "title" },
      serverHash: "server-2",
    })
    await pending
    await Promise.resolve()
    expect(t.calls).toHaveLength(1)
  })

  it("a session-changed outside the envelope does not close the runtime", async () => {
    const t = setup()
    const pending = failureOf(t.send(RUN))
    respondRaw(t, {
      ok: false,
      error: { code: "command.unauthenticated", reason: "session-changed" },
      serverHash: SERVER_HASH,
    })
    expect(await pending).toEqual({
      code: "command.unavailable",
      fate: "unknown",
    })
    expect(t.runtime.disposed).toBe(false)
    expect(t.onSessionChanged).not.toHaveBeenCalled()
  })
})

// Відповідь хоста з getter-ом, що кидає `CommandFailure` з `not_applied`:
// кидок під час розбору — той самий не-конверт, а не відмова сервера, що
// відкрила б повтор. Звичайний об'єкт, не Proxy: Proxy кидав би вже на
// `then` під час розв'язання промісу, ще в `try` транспорту.
const throwingAnswer = () =>
  Object.defineProperty({}, "ok", {
    enumerable: true,
    get() {
      throw new CommandFailure({ code: "command.busy", fate: "not_applied" })
    },
  })

describe("an answer whose parse throws (row б)", () => {
  it("run: command.unavailable with fate unknown, no retry, logged", async () => {
    const t = setup()
    const pending = failureOf(t.send(RUN))
    respondRaw(t, throwingAnswer())
    const error = await pending
    expect(error).toEqual({ code: "command.unavailable", fate: "unknown" })
    expect(isRetryable(error)).toBe(false)
    expect(transportFailures(t.log)).toBe(1)
  })

  it("run answered after dispose(): the close error with fate unknown", async () => {
    const t = setup()
    const pending = failureOf(t.send(RUN))
    t.runtime.dispose()
    respondRaw(t, throwingAnswer())
    expect(await pending).toEqual({
      code: "command.unavailable",
      reason: "disposed",
      fate: "unknown",
    })
    expect(transportFailures(t.log)).toBe(0)
  })
})

describe("a transport exception (row б)", () => {
  it("run: command.unavailable with fate unknown; read: without fate", async () => {
    const t = setup()
    const run = failureOf(t.send(RUN))
    const read = failureOf(t.send(READ))
    t.pending.shift()!.fail(new TypeError("network"))
    t.pending.shift()!.fail(new TypeError("network"))
    expect(await run).toEqual({ code: "command.unavailable", fate: "unknown" })
    expect(await read).toEqual({ code: "command.unavailable" })
  })
})

describe("refused before the transport (row д)", () => {
  it("a body over the limit: a run carries not_applied, a read nothing", async () => {
    const t = setup()
    const big = "ж".repeat(PAYLOAD_MAX_BYTES)
    const run = runOf({ big })
    expect(await failureOf(t.send(run))).toEqual({
      code: "command.invalid",
      reason: "payload-too-large",
      fate: "not_applied",
    })
    expect(
      await failureOf(
        t.send({ type: "read", items: [{ type: "version", big }] } as never)
      )
    ).toEqual({ code: "command.invalid", reason: "payload-too-large" })
    expect(t.calls).toHaveLength(0)
  })

  it("an already closed runtime: a run carries not_applied, a read nothing", async () => {
    const t = setup()
    t.runtime.dispose()
    expect(await failureOf(t.send(RUN))).toEqual({
      code: "command.unavailable",
      reason: "disposed",
      fate: "not_applied",
    })
    expect(await failureOf(t.send(READ))).toEqual({
      code: "command.unavailable",
      reason: "disposed",
    })
    expect(t.calls).toHaveLength(0)
  })
})

describe("a run handed to the transport before the close (row г)", () => {
  it.each([
    ["ok", "applied", () => ok(null)],
    [
      "a refusal",
      "unknown",
      () => failedWrite({ code: "command.busy", fate: "not_applied" }),
    ],
  ] as const)(
    "answered %s after dispose(): the close error with fate %s",
    async (_, fate, answer) => {
      const t = setup()
      const pending = failureOf(t.send(RUN))
      t.runtime.dispose()
      t.respond(answer())
      expect(await pending).toEqual({
        code: "command.unavailable",
        reason: "disposed",
        fate,
      })
    }
  )

  it("its transport failing after dispose(): the close error with fate unknown", async () => {
    const t = setup()
    const pending = failureOf(t.send(RUN))
    t.runtime.dispose()
    t.pending.shift()!.fail(new DOMException("aborted", "AbortError"))
    expect(await pending).toEqual({
      code: "command.unavailable",
      reason: "disposed",
      fate: "unknown",
    })
  })

  it("parallel run, run and read closed by the first run's session-changed: each request its own fate, the close reason none", async () => {
    const t = setup()
    const first = failureOf(t.send(RUN))
    const second = failureOf(t.send(RUN))
    const read = failureOf(t.send(READ))
    t.respond(
      failedWrite({
        code: "command.unauthenticated",
        reason: "session-changed",
        fate: "not_applied",
      })
    )
    const closed = {
      code: "command.unauthenticated",
      reason: "session-changed",
    }
    expect(await first).toEqual({ ...closed, fate: "not_applied" })
    expect(t.runtime.disposed).toBe(true)
    expect(t.onSessionChanged).toHaveBeenCalledTimes(1)
    t.respond(ok(null))
    t.respond(ok({ items: [] }))
    expect(await second).toEqual({ ...closed, fate: "applied" })
    expect(await read).toEqual(closed)
    // Причина закриття долі не несе: новий запит отримує свою.
    expect(await failureOf(t.send(READ))).toEqual(closed)
    expect(await failureOf(t.send(RUN))).toEqual({
      ...closed,
      fate: "not_applied",
    })
  })
})
