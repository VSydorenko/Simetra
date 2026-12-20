import http from "node:http"
import type { AddressInfo } from "node:net"
import type { DiagnosticEvent, DiagnosticRecord } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createJournal,
  journalErrorName,
  otlpLogsEndpoint,
} from "../src/server/journal"

const SUB = "00000000-0000-4000-8000-000000000001"
const NANOS = "1795600800123000000"
const TRACE = "0af7651916cd43dd8448eb211c80319c"
const SPAN = "b7ad6b7169203331"

function event(
  name: string,
  severity: DiagnosticEvent["severity"] = "info",
  extra: Partial<DiagnosticEvent> = {}
): DiagnosticEvent {
  return {
    schema: 1,
    eventId: "00000000-0000-4000-8000-0000000000aa",
    time: "2026-11-25T10:00:00.123Z",
    name,
    severity,
    source: "server",
    ...extra,
  }
}
const rec = (
  name: string,
  severity: DiagnosticEvent["severity"] = "info",
  extra: Partial<DiagnosticEvent> = {},
  cause?: DiagnosticRecord["cause"]
): DiagnosticRecord => ({
  event: event(name, severity, extra),
  ...(cause === undefined ? {} : { cause }),
})

const CAUSE: DiagnosticRecord["cause"] = {
  kind: "exception",
  name: "Error",
  message: "secret-cause-text-4711",
}

/** Рядки stdout, розібрані; порожній `write` для OTLP-тестів. */
function stdout() {
  const lines: string[] = []
  return {
    lines,
    write: (line: string) => void lines.push(line),
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
    names: () =>
      lines.map((l) => (JSON.parse(l) as { EventName: string }).EventName),
  }
}

/** Тіла запитів, які бачить підставний `fetch`. */
function fakeFetch(respond: () => Promise<Response> | Response) {
  const bodies: {
    resourceLogs: {
      resource: unknown
      scopeLogs: { logRecords: Record<string, unknown>[] }[]
    }[]
  }[] = []
  const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return respond()
  })
  return {
    fn: fn as unknown as typeof fetch,
    mock: fn,
    bodies,
    records: () =>
      bodies.flatMap((b) =>
        b.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords))
      ),
  }
}
const ok = () => new Response(null, { status: 200 })
const OTLP = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318" }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("otlpLogsEndpoint", () => {
  it.each([
    [{}, undefined],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318" }, "http://c:4318/v1/logs"],
    [
      { OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318/" },
      "http://c:4318/v1/logs",
    ],
    [
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://c:4318",
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://l:9/custom",
      },
      "http://l:9/custom",
    ],
    [{ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: " " }, undefined],
  ])("%j → %s", (env, expected) => {
    expect(otlpLogsEndpoint(env)).toBe(expected)
  })
})

describe("stdout without an exporter", () => {
  it("writes one JSON line in the OpenTelemetry logs data model", () => {
    const out = stdout()
    const { sink } = createJournal({
      env: { OTEL_SERVICE_NAME: "my-app" },
      write: out.write,
    })
    void sink([
      rec("runtime.call", "info", {
        requestId: "req-1",
        traceId: TRACE,
        spanId: SPAN,
        callId: SUB,
        method: "save",
        outcome: "failed",
        transaction: "rolled_back",
        durationMs: 42,
        database: { sqlstate: "23505" },
        actor: { kind: "agent", userId: SUB },
        counts: { rows: 3 },
        attributes: { flag: true, ratio: 0.5 },
      }),
    ])
    expect(out.lines).toHaveLength(1)
    const line = JSON.parse(out.lines[0]!)
    expect(line).toMatchObject({
      Timestamp: NANOS,
      SeverityText: "INFO",
      SeverityNumber: 9,
      EventName: "runtime.call",
      TraceId: TRACE,
      SpanId: SPAN,
      Resource: { "service.name": "my-app" },
      InstrumentationScope: { Name: "simetra" },
      Attributes: {
        requestId: "req-1",
        source: "server",
        "database.sqlstate": "23505",
        "actor.kind": "agent",
        "actor.userId": SUB,
        "counts.rows": 3,
        "attributes.flag": true,
        "attributes.ratio": 0.5,
        durationMs: 42,
      },
    })
    expect(typeof line.ObservedTimestamp).toBe("string")
    // поля самого запису не дублюються в атрибутах
    for (const key of ["time", "name", "severity", "traceId", "spanId"])
      expect(line.Attributes).not.toHaveProperty(key)
  })

  it.each([
    ["debug", "DEBUG", 5],
    ["info", "INFO", 9],
    ["warn", "WARN", 13],
    ["error", "ERROR", 17],
  ] as const)("severity %s → %s %i", (severity, text, num) => {
    const out = stdout()
    const { sink } = createJournal({
      env: { SIMETRA_JOURNAL_LEVEL: "debug" },
      write: out.write,
    })
    void sink([rec("host.probe", severity)])
    expect(JSON.parse(out.lines[0]!)).toMatchObject({
      SeverityText: text,
      SeverityNumber: num,
    })
  })

  it("leaves out absent optional fields and names the unknown service", () => {
    const out = stdout()
    const { sink } = createJournal({ env: {}, write: out.write })
    void sink([rec("host.probe")])
    const line = JSON.parse(out.lines[0]!)
    expect(Object.keys(line.Attributes).sort()).toEqual(["eventId", "source"])
    expect(line).not.toHaveProperty("TraceId")
    expect(line.Resource).toEqual({ "service.name": "unknown_service" })
  })
})

describe("level", () => {
  it("defaults to info for an absent or empty variable", () => {
    for (const env of [{}, { SIMETRA_JOURNAL_LEVEL: "" }]) {
      const out = stdout()
      const { sink } = createJournal({ env, write: out.write })
      void sink([rec("host.a", "debug"), rec("host.b", "info")])
      expect(out.names()).toEqual(["host.b"])
    }
  })

  it("cuts lower events on stdout", () => {
    const out = stdout()
    const { sink } = createJournal({
      env: { SIMETRA_JOURNAL_LEVEL: "warn" },
      write: out.write,
    })
    void sink([rec("host.a", "info"), rec("host.b", "warn")])
    expect(out.names()).toEqual(["host.b"])
  })

  it("cuts lower events on the OTLP path too", async () => {
    vi.useFakeTimers()
    const f = fakeFetch(ok)
    const { sink } = createJournal({
      env: { ...OTLP, SIMETRA_JOURNAL_LEVEL: "error" },
      write: stdout().write,
      fetch: f.fn,
    })
    void sink([rec("host.a", "warn"), rec("host.b", "error")])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.records().map((r) => r.eventName)).toEqual(["host.b"])
  })

  it("refuses an invalid level with a code and the fix", () => {
    expect(() =>
      createJournal({ env: { SIMETRA_JOURNAL_LEVEL: "verbose" } })
    ).toThrow(
      /SIMETRA_JOURNAL_LEVEL.*one of debug, info, warn, error.*\(journal\.level-invalid\)/
    )
  })
})

describe("operator cause and full mode (I1, I2)", () => {
  it("I1: by default the cause is in neither stdout nor OTLP", async () => {
    const out = stdout()
    const { sink } = createJournal({ env: {}, write: out.write })
    void sink([rec("host.boom", "error", {}, CAUSE)])
    // спершу наявність події, лише потім відсутність причини
    expect(out.names()).toEqual(["host.boom"])
    expect(out.lines[0]).not.toContain("secret-cause-text-4711")
    expect(out.lines[0]).not.toContain("cause.")

    vi.useFakeTimers()
    const f = fakeFetch(ok)
    const otlp = createJournal({
      env: OTLP,
      write: stdout().write,
      fetch: f.fn,
    })
    void otlp.sink([rec("host.boom", "error", {}, CAUSE)])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.records().map((r) => r.eventName)).toEqual(["host.boom"])
    const body = JSON.stringify(f.bodies)
    expect(body).not.toContain("secret-cause-text-4711")
    expect(body).not.toContain("cause.")
  })

  it("I2: SIMETRA_JOURNAL_FULL=1 serializes cause.* and emits journal.full-mode, even at level error", () => {
    const out = stdout()
    const { sink } = createJournal({
      env: { SIMETRA_JOURNAL_FULL: "1", SIMETRA_JOURNAL_LEVEL: "error" },
      write: out.write,
    })
    expect(out.names()).toEqual(["journal.full-mode"])
    expect(JSON.parse(out.lines[0]!)).toMatchObject({ SeverityText: "WARN" })
    void sink([rec("host.boom", "error", {}, CAUSE)])
    expect(out.names()).toEqual(["journal.full-mode", "host.boom"])
    expect(JSON.parse(out.lines[1]!).Attributes).toMatchObject({
      "cause.kind": "exception",
      "cause.name": "Error",
      "cause.message": "secret-cause-text-4711",
    })
  })

  it.each(["true", "yes", "0", "", " 1", "01"])(
    "I2: %j does not enable the full mode",
    (value) => {
      const out = stdout()
      const { sink } = createJournal({
        env: { SIMETRA_JOURNAL_FULL: value },
        write: out.write,
      })
      expect(out.lines).toEqual([])
      void sink([rec("host.boom", "error", {}, CAUSE)])
      // подія є, причини немає
      expect(out.names()).toEqual(["host.boom"])
      expect(out.lines[0]).not.toContain("cause.")
    }
  )

  it("full mode: cause.* reach the OTLP body", async () => {
    vi.useFakeTimers()
    const f = fakeFetch(ok)
    const { sink } = createJournal({
      env: { ...OTLP, SIMETRA_JOURNAL_FULL: "1" },
      write: stdout().write,
      fetch: f.fn,
    })
    void sink([rec("host.boom", "error", {}, CAUSE)])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.records().map((r) => r.eventName)).toEqual([
      "journal.full-mode",
      "host.boom",
    ])
    expect(JSON.stringify(f.bodies)).toContain("cause.message")
  })
})

describe("OTLP/HTTP with an exporter", () => {
  it("posts OTLP JSON to /v1/logs only after the timer and writes nothing to stdout", async () => {
    vi.useFakeTimers()
    const out = stdout()
    const f = fakeFetch(ok)
    const { sink } = createJournal({
      env: { ...OTLP, OTEL_SERVICE_NAME: "svc" },
      write: out.write,
      fetch: f.fn,
    })
    void sink([
      rec("runtime.call", "warn", {
        traceId: TRACE,
        spanId: SPAN,
        durationMs: 42,
        counts: { rows: 3 },
        attributes: { flag: true, ratio: 0.5 },
      }),
    ])
    expect(f.mock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(out.lines).toEqual([])
    expect(f.mock).toHaveBeenCalledTimes(1)
    const [url, init] = f.mock.mock.calls[0]!
    expect(url).toBe("http://c:4318/v1/logs")
    expect(init?.method).toBe("POST")
    expect(init?.headers).toEqual({ "content-type": "application/json" })
    const [body] = f.bodies
    expect(body!.resourceLogs[0]!.resource).toEqual({
      attributes: [{ key: "service.name", value: { stringValue: "svc" } }],
    })
    expect(f.records()).toHaveLength(1)
    expect(f.records()[0]).toEqual({
      timeUnixNano: NANOS,
      observedTimeUnixNano: expect.any(String),
      severityNumber: 13,
      severityText: "WARN",
      eventName: "runtime.call",
      traceId: TRACE,
      spanId: SPAN,
      attributes: expect.arrayContaining([
        { key: "eventId", value: { stringValue: expect.any(String) } },
        { key: "source", value: { stringValue: "server" } },
        { key: "durationMs", value: { intValue: "42" } },
        { key: "counts.rows", value: { intValue: "3" } },
        { key: "attributes.flag", value: { boolValue: true } },
        { key: "attributes.ratio", value: { doubleValue: 0.5 } },
      ]),
    })
  })

  it("encodes an array as arrayValue", async () => {
    vi.useFakeTimers()
    const f = fakeFetch(ok)
    const { sink } = createJournal({
      env: OTLP,
      write: stdout().write,
      fetch: f.fn,
    })
    void sink([
      rec("client.error", "error", {
        client: { kind: "error", frames: ["a.js:1:2", "b.js:3:4"] },
      }),
    ])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.records()[0]!.attributes).toContainEqual({
      key: "client.frames",
      value: {
        arrayValue: {
          values: [{ stringValue: "a.js:1:2" }, { stringValue: "b.js:3:4" }],
        },
      },
    })
  })

  it("talks to a real collector", async () => {
    const received: { url: string; body: unknown }[] = []
    const server = http.createServer((req, res) => {
      let text = ""
      req.on("data", (c: Buffer) => (text += c.toString()))
      req.on("end", () => {
        received.push({ url: req.url ?? "", body: JSON.parse(text) })
        res.end("{}")
      })
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const { port } = server.address() as AddressInfo
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    try {
      const { sink } = createJournal({
        env: { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` },
        write: stdout().write,
      })
      void sink([rec("host.probe")])
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(() => expect(received).toHaveLength(1))
      expect(received[0]!.url).toBe("/v1/logs")
    } finally {
      vi.useRealTimers()
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it("the export timer does not hold the process", () => {
    vi.useFakeTimers()
    const real = globalThis.setTimeout
    const timers: { hasRef?: () => boolean }[] = []
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      ...a: unknown[]
    ) => {
      const t = (real as (...x: unknown[]) => { hasRef?: () => boolean })(...a)
      timers.push(t)
      return t
    }) as never)
    const { sink } = createJournal({
      env: OTLP,
      write: stdout().write,
      fetch: fakeFetch(ok).fn,
    })
    void sink([rec("host.probe")])
    expect(timers).toHaveLength(1)
    expect(timers[0]!.hasRef?.()).toBe(false)
  })
})

describe("queue (I8) and journal.dropped", () => {
  it("I8: a full browser share drops the next browser record, a server record still queues", async () => {
    vi.useFakeTimers()
    const f = fakeFetch(ok)
    const out = stdout()
    const journal = createJournal({ env: OTLP, write: out.write, fetch: f.fn })
    const browser = (i: number) =>
      rec("client.error", "error", {
        source: "browser",
        client: { kind: "error", errorName: `b${i}` },
      })
    void journal.sink(Array.from({ length: 256 }, (_, i) => browser(i)))
    void journal.sink([browser(256)])
    void journal.sink([rec("host.server-one")])
    await vi.advanceTimersByTimeAsync(1_000)
    // перший пакет: journal.dropped(browser, queue) на початку, далі черга
    expect(f.records()[0]!.eventName).toBe("journal.dropped")
    await vi.advanceTimersByTimeAsync(1_000)
    const names = f.records().map((r) => r.eventName)
    // у чергу ввійшли рівно 256 записів браузера, 257-й відкинуто, серверний прийнято
    expect(names.filter((n) => n === "client.error")).toHaveLength(256)
    expect(names).toContain("host.server-one")
    const dropped = f.records()[0]!.attributes as {
      key: string
      value: unknown
    }[]
    expect(dropped).toContainEqual({
      key: "attributes.source",
      value: { stringValue: "browser" },
    })
    expect(dropped).toContainEqual({
      key: "attributes.kind",
      value: { stringValue: "queue" },
    })
    expect(dropped).toContainEqual({
      key: "counts.dropped",
      value: { intValue: "1" },
    })
  })

  it("the whole queue is 1024: an overflow drops the new record and counts it by source", async () => {
    vi.useFakeTimers()
    const f = fakeFetch(ok)
    const journal = createJournal({
      env: OTLP,
      write: stdout().write,
      fetch: f.fn,
    })
    void journal.sink(
      Array.from({ length: 1030 }, () => rec("host.fill", "info"))
    )
    await vi.advanceTimersByTimeAsync(10_000)
    const names = f.records().map((r) => r.eventName)
    expect(names.filter((n) => n === "host.fill")).toHaveLength(1024)
    // шість утрат — одна подія за хвилину, з першою утратою
    expect(names.filter((n) => n === "journal.dropped")).toHaveLength(1)
    expect(f.records()[0]!.eventName).toBe("journal.dropped")
    expect(f.records()[0]!.attributes).toContainEqual({
      key: "attributes.source",
      value: { stringValue: "server" },
    })
  })

  it("sends batches of at most 256, one export in flight at a time", async () => {
    vi.useFakeTimers()
    let release: () => void = () => undefined
    const f = fakeFetch(
      () => new Promise<Response>((r) => (release = () => r(ok())))
    )
    const journal = createJournal({
      env: OTLP,
      write: stdout().write,
      fetch: f.fn,
    })
    void journal.sink(Array.from({ length: 600 }, () => rec("host.fill")))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.records()).toHaveLength(256)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.mock).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.mock).toHaveBeenCalledTimes(2)
    expect(f.bodies[1]!.resourceLogs[0]!.scopeLogs[0]!.logRecords).toHaveLength(
      256
    )
  })

  const droppedLines = (out: ReturnType<typeof stdout>) =>
    out
      .parsed()
      .filter((l) => l.EventName === "journal.dropped") as unknown as {
      Attributes: Record<string, unknown>
    }[]

  it("N losses of one pair in a minute give one journal.dropped on stdout", () => {
    vi.useFakeTimers()
    const out = stdout()
    const { dropped } = createJournal({ env: {}, write: out.write })
    for (let i = 0; i < 5; i++) dropped("browser", "intake")
    const lines = droppedLines(out)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.Attributes).toMatchObject({
      "attributes.source": "browser",
      "attributes.kind": "intake",
      "counts.dropped": 1,
    })
  })

  it("queue and intake of the same minute give two events", () => {
    vi.useFakeTimers()
    const out = stdout()
    const { dropped } = createJournal({ env: {}, write: out.write })
    dropped("browser", "queue")
    dropped("browser", "intake")
    dropped("browser", "intake")
    expect(
      droppedLines(out).map((l) => l.Attributes["attributes.kind"])
    ).toEqual(["queue", "intake"])
  })

  it("a loss inside the window is emitted at the window end, and a loss at that moment starts a new window", () => {
    vi.useFakeTimers()
    const out = stdout()
    const { dropped } = createJournal({ env: {}, write: out.write })
    dropped("server", "queue")
    vi.advanceTimersByTime(59_999)
    dropped("server", "queue")
    expect(droppedLines(out)).toHaveLength(1)
    vi.advanceTimersByTime(1)
    // хвіст вікна (Р-Ж4 фінальне рев'ю): утрата проміжку не чекає нової
    dropped("server", "queue")
    const lines = droppedLines(out)
    expect(lines).toHaveLength(2)
    expect(lines[1]!.Attributes["counts.dropped"]).toBe(1)
    // утрата тієї ж миті — уже в новому вікні, ще не видана
    vi.advanceTimersByTime(60_000)
    const all = droppedLines(out)
    expect(all).toHaveLength(3)
    expect(all[2]!.Attributes["counts.dropped"]).toBe(1)
  })

  it("the tail of a window is not lost: N losses give the first at once and the rest at the window end, no more than one a minute", () => {
    vi.useFakeTimers()
    const out = stdout()
    const { dropped } = createJournal({ env: {}, write: out.write })
    for (let i = 0; i < 5; i++) dropped("browser", "intake")
    expect(droppedLines(out)).toHaveLength(1)
    vi.advanceTimersByTime(59_999)
    expect(droppedLines(out)).toHaveLength(1)
    vi.advanceTimersByTime(1)
    const lines = droppedLines(out)
    expect(lines).toHaveLength(2)
    expect(lines[0]!.Attributes["counts.dropped"]).toBe(1)
    expect(lines[1]!.Attributes["counts.dropped"]).toBe(4)
    // без нових утрат далі тиша: хвіст не повторюється
    vi.advanceTimersByTime(300_000)
    expect(droppedLines(out)).toHaveLength(2)
  })

  it("on OTLP journal.dropped leads the next batch", async () => {
    vi.useFakeTimers()
    const f = fakeFetch(ok)
    const out = stdout()
    const journal = createJournal({ env: OTLP, write: out.write, fetch: f.fn })
    void journal.sink([rec("host.first")])
    journal.dropped("browser", "intake")
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.records().map((r) => r.eventName)).toEqual([
      "journal.dropped",
      "host.first",
    ])
    expect(out.lines).toEqual([])
  })
})

describe("export failure (I9)", () => {
  it("a failed batch writes its journal.dropped record to stdout: the counter survives a refusing collector; a later batch does not repeat it", async () => {
    vi.useFakeTimers()
    const out = stdout()
    const f = fakeFetch(() => new Response(null, { status: 503 }))
    const journal = createJournal({ env: OTLP, write: out.write, fetch: f.fn })
    journal.dropped("browser", "intake")
    // доказ, що запис існує: він у пакеті, який бачить збирач
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.records().map((r) => r.eventName)).toEqual(["journal.dropped"])
    await vi.advanceTimersByTimeAsync(1_000)
    journal.sink([rec("host.next")])
    await vi.advanceTimersByTimeAsync(2_000)
    const dropped = out
      .parsed()
      .filter((l) => l.EventName === "journal.dropped") as unknown as {
      Attributes: Record<string, unknown>
    }[]
    expect(dropped).toHaveLength(1)
    expect(dropped[0]!.Attributes).toMatchObject({
      "attributes.source": "browser",
      "attributes.kind": "intake",
      "counts.dropped": 1,
    })
  })

  it("a rejecting fetch gives exactly one journal.export-failed on stdout, no text, no unhandled rejection", async () => {
    vi.useFakeTimers()
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    try {
      const out = stdout()
      const f = fakeFetch(() => {
        throw new TypeError("connect ECONNREFUSED secret-host-9")
      })
      const { sink } = createJournal({
        env: OTLP,
        write: out.write,
        fetch: f.fn,
      })
      void sink([rec("host.a")])
      await vi.advanceTimersByTimeAsync(1_000)
      expect(f.mock).toHaveBeenCalledTimes(1)
      expect(out.names()).toEqual(["journal.export-failed"])
      expect(JSON.parse(out.lines[0]!)).toMatchObject({
        SeverityText: "WARN",
        Attributes: { "attributes.error": "TypeError" },
      })
      expect(out.lines[0]).not.toContain("secret-host-9")
      // пакет зі збою не повторюється
      await vi.advanceTimersByTimeAsync(10_000)
      expect(f.mock).toHaveBeenCalledTimes(1)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })

  it("a status 500 gives one event with http.status", async () => {
    vi.useFakeTimers()
    const out = stdout()
    const f = fakeFetch(() => new Response("body-text", { status: 500 }))
    const { sink } = createJournal({ env: OTLP, write: out.write, fetch: f.fn })
    void sink([rec("host.a")])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(out.names()).toEqual(["journal.export-failed"])
    expect(JSON.parse(out.lines[0]!).Attributes).toMatchObject({
      "http.status": 500,
    })
    expect(out.lines[0]).not.toContain("body-text")
  })

  it("a second failure within the minute is silent, after the minute it is reported", async () => {
    vi.useFakeTimers()
    const out = stdout()
    const f = fakeFetch(() => new Response(null, { status: 503 }))
    const { sink } = createJournal({ env: OTLP, write: out.write, fetch: f.fn })
    void sink([rec("host.a")])
    await vi.advanceTimersByTimeAsync(1_000)
    void sink([rec("host.b")])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.mock).toHaveBeenCalledTimes(2)
    expect(out.names()).toEqual(["journal.export-failed"])
    await vi.advanceTimersByTimeAsync(60_000)
    void sink([rec("host.c")])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(out.names()).toEqual([
      "journal.export-failed",
      "journal.export-failed",
    ])
  })

  it("a throwing write does not break the export timer path", async () => {
    vi.useFakeTimers()
    const f = fakeFetch(() => new Response(null, { status: 500 }))
    const { sink } = createJournal({
      env: OTLP,
      write: () => {
        throw new Error("stdout closed")
      },
      fetch: f.fn,
    })
    void sink([rec("host.a")])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.mock).toHaveBeenCalledTimes(1)
  })
})

describe("host()", () => {
  it("builds a host event with the base, validated by the event schema", () => {
    const out = stdout()
    const { host } = createJournal({ env: {}, write: out.write })
    host(
      "host.probe",
      "warn",
      {
        http: { status: 413 },
        code: "command.invalid",
        attributes: { reason: "payload-too-large" },
      },
      undefined,
      new Request("https://app.test/x", {
        headers: {
          "x-simetra-request-id": "req-1",
          traceparent: `00-${TRACE}-${SPAN}-01`,
        },
      })
    )
    expect(out.names()).toEqual(["host.probe"])
    const line = JSON.parse(out.lines[0]!)
    expect(line).toMatchObject({
      SeverityText: "WARN",
      TraceId: TRACE,
      Attributes: {
        source: "server",
        requestId: "req-1",
        "http.status": 413,
        code: "command.invalid",
        "attributes.reason": "payload-too-large",
      },
    })
    expect(line.Attributes.eventId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("does not write an event that fails the schema", () => {
    const out = stdout()
    const { host } = createJournal({ env: {}, write: out.write })
    host("host.Bad_Name", "info")
    host("host.probe", "info", { code: "has space" })
    host("data.request", "info")
    expect(out.lines).toEqual([])
  })

  it("builds the cause with causeOf and serializes it only in full mode", () => {
    const off = stdout()
    createJournal({ env: {}, write: off.write }).host(
      "host.probe",
      "error",
      {},
      new TypeError("secret-cause-text-4711")
    )
    expect(off.names()).toEqual(["host.probe"])
    expect(off.lines[0]).not.toContain("secret-cause-text-4711")
    const on = stdout()
    createJournal({ env: { SIMETRA_JOURNAL_FULL: "1" }, write: on.write }).host(
      "host.probe",
      "error",
      {},
      new TypeError("secret-cause-text-4711")
    )
    expect(JSON.parse(on.lines[1]!).Attributes).toMatchObject({
      "cause.kind": "exception",
      "cause.name": "TypeError",
      "cause.message": "secret-cause-text-4711",
    })
  })

  it("I9: a throwing write does not make host() throw (delivery goes through emitDiagnostic)", () => {
    const { host } = createJournal({
      env: {},
      write: () => {
        throw new Error("stdout closed")
      },
    })
    expect(() => host("host.probe", "error")).not.toThrow()
  })

  it("I9: an error event on process.stdout is absorbed by the default writer", () => {
    const before = process.stdout.listenerCount("error")
    vi.spyOn(process.stdout, "write").mockReturnValue(true)
    const { host } = createJournal({ env: {} })
    host("host.probe", "info")
    expect(process.stdout.write).toHaveBeenCalledTimes(1)
    expect(process.stdout.listenerCount("error")).toBeGreaterThan(0)
    expect(process.stdout.listenerCount("error")).toBeLessThanOrEqual(
      before + 1
    )
    expect(() => process.stdout.emit("error", new Error("EPIPE"))).not.toThrow()
  })
})

describe("journal.* events pass the event schema", () => {
  it("journal.full-mode, journal.dropped and journal.export-failed are all written", async () => {
    vi.useFakeTimers()
    // записи є лише тоді, коли подія пройшла diagnosticEventSchema
    const out = stdout()
    const f = fakeFetch(() => new Response(null, { status: 500 }))
    const journal = createJournal({
      env: { ...OTLP, SIMETRA_JOURNAL_FULL: "1" },
      write: out.write,
      fetch: f.fn,
    })
    journal.dropped("server", "queue")
    journal.dropped("browser", "intake")
    await vi.advanceTimersByTimeAsync(1_000)
    // власні події журналу йдуть на початку пакета
    expect(f.records().map((r) => r.eventName)).toEqual([
      "journal.dropped",
      "journal.dropped",
      "journal.full-mode",
    ])
    // пакет не доїхав: власні записи журналу — у stdout поруч зі збоєм
    expect(out.names()).toEqual([
      "journal.dropped",
      "journal.dropped",
      "journal.export-failed",
    ])
  })
})

describe("journalErrorName", () => {
  it.each([
    [new TypeError("x"), "TypeError"],
    [new RangeError("x"), "RangeError"],
    [new DOMException("x", "AbortError"), "AbortError"],
    [new DOMException("x", "TimeoutError"), "TimeoutError"],
    [Object.assign(new Error("x"), { name: "secret-token-abc" }), "Error"],
    [{ name: "TypeError" }, "Error"],
    ["TypeError", "Error"],
    [undefined, "Error"],
  ])("%s → %s", (value, expected) => {
    expect(journalErrorName(value)).toBe(expected)
  })

  it("does not throw on a hostile value", () => {
    const hostile = new Proxy(new Error("x"), {
      get() {
        throw new Error("boom")
      },
    })
    expect(journalErrorName(hostile)).toBe("Error")
  })
})
