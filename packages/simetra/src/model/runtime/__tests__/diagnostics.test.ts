import { describe, expect, it } from "vitest"
import type { z } from "zod"
import {
  AGENT_TOOL_INVALID,
  AGENT_TOOL_NAME_PATTERN,
  COMMAND_ERROR_CODES,
  COMMAND_ERROR_OUTCOME,
  DIAGNOSTIC_EVENT_NAMES,
  DIAGNOSTIC_FIELD_CLASSES,
  DIAGNOSTIC_FIELD_RULES,
  diagnosticEventSchema,
  PLATFORM_SQLSTATE_CLASS,
  SQLSTATE_PATTERN,
  type CallContext,
  type DiagnosticRecord,
  type DiagnosticSink,
} from "../../index"

const UUID = "0197f3a0-0000-4000-8000-000000000001"
const HASH = "a".repeat(64)

const base = {
  schema: 1,
  eventId: UUID,
  time: "2026-12-18T10:00:00.123Z",
  severity: "info",
  source: "server",
} as const

type Sample = Record<string, unknown>
const ev = (name: string, rest: Sample = {}): Sample => ({
  ...base,
  name,
  ...rest,
})
const ok = (e: Sample) => diagnosticEventSchema.safeParse(e).success

// Позитивний приклад на кожне ім'я таблиці: рівно обов'язкові поля.
const samples: Record<string, Sample> = {
  "runtime.call": {
    callId: UUID,
    method: "execute",
    outcome: "ok",
    transaction: "committed",
    durationMs: 5,
  },
  "runtime.database-error": { callId: UUID, database: {} },
  "runtime.hook-error": { callId: UUID, attempt: 1, object: UUID, phase: 0 },
  "runtime.target-refused": {
    callId: UUID,
    attempt: 1,
    object: UUID,
    phase: 1,
    code: "command.forbidden",
  },
  "runtime.internal-error": { callId: UUID },
  "runtime.late-action": { callId: UUID },
  "runtime.release-error": { callId: UUID },
  "runtime.after-commit-error": { callId: UUID },
  "runtime.buffer-overflow": { callId: UUID, counts: { dropped: 3 } },
  "app.*": { callId: UUID },
  "data.request": { requestId: "r1", outcome: "ok", durationMs: 1 },
  "data.transport-failed": {},
  "data.full-truncated": { object: UUID, counts: { limit: 10 } },
  "data.late-response": { reason: "stale-epoch" },
  "data.listener-failed": {},
  "data.removed-restored": { object: UUID, counts: { count: 2 } },
  "data.horizon-hidden": { object: UUID, counts: { count: 2 } },
  "data.rights-failed": {},
  "data.stale-age": { object: UUID, counts: { ageMs: 5 } },
  "data.revalidate-burst": { counts: { objects: 1, views: 2 } },
  "agent.call": {
    requestId: "r1",
    agent: { tool: "list_items" },
    outcome: "ok",
    durationMs: 1,
    actor: { kind: "agent" },
  },
  "client.error": { client: { kind: "error", fingerprint: HASH } },
  "host.*": {},
  "journal.dropped": {
    counts: { dropped: 1 },
    attributes: { source: "browser", kind: "intake" },
  },
  "journal.export-failed": {},
  "journal.full-mode": {},
}
const concrete = (key: string) => key.replace("*", "thing")
const names = Object.keys(DIAGNOSTIC_EVENT_NAMES)

describe("name table", () => {
  it("has a positive sample for every name and no sample without a name", () => {
    expect(Object.keys(samples).sort()).toEqual([...names].sort())
    for (const key of names) {
      expect(ok(ev(concrete(key), samples[key]))).toBe(true)
    }
  })

  // Invariant 3: a group the name does not allow, and a missing required
  // field, refuse — for every name.
  it.each(names)("%s refuses a group it does not allow", (key) => {
    const rule = DIAGNOSTIC_EVENT_NAMES[
      key as keyof typeof DIAGNOSTIC_EVENT_NAMES
    ] as {
      required: readonly string[]
      allowed: readonly string[]
    }
    const allowed = new Set([...rule.required, ...rule.allowed])
    const foreign: [string, unknown][] = [
      ["database", { sqlstate: "23505" }],
      ["agent", { tool: "t" }],
      ["client", { kind: "error" }],
      ["http", { status: 500 }],
      ["attributes", { a: "b" }],
      ["counts", { rows: 1 }],
      ["method", "execute"],
      ["phase", 1],
    ]
    let tried = 0
    for (const [group, value] of foreign) {
      const touches = [...allowed].some(
        (p) => p === group || p.startsWith(`${group}.`)
      )
      if (touches) continue
      tried++
      expect(ok(ev(concrete(key), { ...samples[key], [group]: value }))).toBe(
        false
      )
    }
    expect(tried).toBeGreaterThan(0)
  })

  it("data.late-response requires reason", () => {
    expect(ok(ev("data.late-response", {}))).toBe(false)
    expect(ok(ev("data.late-response", { reason: "stale-epoch" }))).toBe(true)
  })

  it.each(names)("%s refuses when a required field is absent", (key) => {
    const rule = DIAGNOSTIC_EVENT_NAMES[
      key as keyof typeof DIAGNOSTIC_EVENT_NAMES
    ] as {
      required: readonly string[]
    }
    for (const path of rule.required) {
      const [head, sub] = path.split(".") as [string, string | undefined]
      const sample = structuredClone(samples[key]) as Sample
      if (sub === undefined) delete sample[head]
      else delete (sample[head] as Sample)[sub]
      expect(ok(ev(concrete(key), sample))).toBe(false)
    }
  })

  it("refuses a subfield outside the allowed ones of a group", () => {
    const refuse = (name: string, rest: Sample) =>
      expect(ok(ev(name, rest))).toBe(false)
    refuse("runtime.buffer-overflow", {
      ...samples["runtime.buffer-overflow"],
      counts: { dropped: 1, rows: 1 },
    })
    refuse("agent.call", { ...samples["agent.call"], counts: { limit: 1 } })
    refuse("journal.dropped", {
      ...samples["journal.dropped"],
      attributes: { source: "a", kind: "queue", extra: "x" },
    })
    refuse("journal.export-failed", { http: { route: "/x" } })
    refuse("journal.export-failed", { attributes: { other: "x" } })
    refuse("client.error", {
      ...samples["client.error"],
      http: { status: 500 },
    })
    refuse("data.full-truncated", {
      ...samples["data.full-truncated"],
      counts: { limit: 1, count: 1 },
    })
    expect(ok(ev("journal.export-failed", { http: { status: 502 } }))).toBe(
      true
    )
    expect(
      ok(ev("agent.call", { ...samples["agent.call"], counts: { rows: 2 } }))
    ).toBe(true)
  })

  it("refuses a foreign counts subfield in every row that names counts", () => {
    let rows = 0
    for (const key of names) {
      const rule = DIAGNOSTIC_EVENT_NAMES[
        key as keyof typeof DIAGNOSTIC_EVENT_NAMES
      ] as { required: readonly string[]; allowed: readonly string[] }
      const paths = [...rule.required, ...rule.allowed]
      if (paths.includes("counts")) continue
      const own = paths
        .filter((p) => p.startsWith("counts."))
        .map((p) => p.slice("counts.".length))
      if (own.length === 0) continue
      rows++
      const foreign = [
        "operations",
        "phases",
        "rows",
        "parts",
        "partsFailed",
        "dropped",
        "limit",
        "count",
        "objects",
        "views",
        "ageMs",
      ].find((c) => !own.includes(c)) as string
      const sample = structuredClone(samples[key]) as Sample
      sample["counts"] = {
        ...(sample["counts"] as Sample | undefined),
        [foreign]: 1,
      }
      expect(ok(ev(concrete(key), sample))).toBe(false)
    }
    expect(rows).toBeGreaterThanOrEqual(8)
  })

  it("constrains journal.dropped kind to queue or intake", () => {
    expect(
      ok(
        ev("journal.dropped", {
          counts: { dropped: 1 },
          attributes: { source: "x", kind: "other" },
        })
      )
    ).toBe(false)
  })

  it("refuses names outside the table and open names out of grammar", () => {
    for (const name of [
      "runtime.unknown",
      "app.",
      "app.*",
      "host.*",
      "app.Upper",
      `app.${"a".repeat(64)}`,
      "data.unknown",
      "client.warn",
    ]) {
      expect(ok(ev(name, { callId: UUID }))).toBe(false)
    }
    expect(ok(ev(`app.${"a".repeat(63)}`, { callId: UUID }))).toBe(true)
  })

  // Invariant 3: the row is found by its own key, and a wrong-typed input
  // never throws.
  it("never throws and refuses on prototype keys and wrong types", () => {
    for (const name of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
      42,
      null,
      {},
    ]) {
      const r = diagnosticEventSchema.safeParse({ ...base, name })
      expect(r.success).toBe(false)
    }
    for (const group of [5, "x", null, [], true]) {
      for (const key of ["counts", "database", "attributes", "client"]) {
        const r = diagnosticEventSchema.safeParse(
          ev("runtime.call", { ...samples["runtime.call"], [key]: group })
        )
        expect(r.success).toBe(false)
      }
    }
    expect(diagnosticEventSchema.safeParse(null).success).toBe(false)
    expect(diagnosticEventSchema.safeParse("x").success).toBe(false)
  })

  it("names the code, the field and the allowed list in the refusal", () => {
    const r = diagnosticEventSchema.safeParse(
      ev("journal.full-mode", { callId: UUID })
    )
    expect(r.success).toBe(false)
    const text = JSON.stringify(r.error?.issues)
    expect(text).toContain("diagnostic.field-forbidden")
    expect(text).toContain("callId")
  })
})

describe("strict objects (invariant 2)", () => {
  it("refuses an extra key at the top level and in every group", () => {
    expect(ok({ ...ev("journal.full-mode"), extra: 1 })).toBe(false)
    const cases: [string, string, Sample][] = [
      ["runtime.call", "counts", { rows: 1, extra: 1 }],
      ["runtime.database-error", "database", { extra: "x" }],
      ["agent.call", "agent", { tool: "t", extra: "x" }],
      [
        "client.error",
        "client",
        { kind: "error", fingerprint: HASH, extra: 1 },
      ],
      ["host.*", "http", { status: 200, extra: 1 }],
    ]
    for (const [name, group, value] of cases) {
      const key = concrete(name)
      const sample = { ...samples[name], [group]: value }
      expect(ok(ev(key, sample))).toBe(false)
    }
    const actor = (value: Sample) =>
      ev("agent.call", { ...samples["agent.call"], actor: value })
    expect(ok(actor({ kind: "agent", extra: 1 }))).toBe(false)
    expect(
      ok(actor({ kind: "system", initiator: { job: "sync", extra: 1 } }))
    ).toBe(false)
    expect(ok(actor({ kind: "system", initiator: {} }))).toBe(false)
    expect(ok(actor({ kind: "system", initiator: { job: "sync" } }))).toBe(true)
  })
})

describe("field refusal messages", () => {
  const messages = (rest: Sample) => {
    const r = diagnosticEventSchema.safeParse(
      ev("runtime.call", { ...samples["runtime.call"], ...rest })
    )
    return r.success ? [] : r.error.issues.map((i) => i.message)
  }
  it.each([
    ["regex", { requestId: "a b" }, "requestId"],
    ["max", { database: { table: "t".repeat(64) } }, "database.table"],
    ["enum", { outcome: "boom" }, "outcome"],
    ["guid", { callId: "nope" }, "callId"],
    ["min", { counts: { rows: -1 } }, "counts.rows"],
  ])("a %s refusal names the field, the rule and the code", (_, rest, path) => {
    const [message] = messages(rest)
    expect(message).toContain(`Field ${path} is invalid`)
    expect(message).toContain("diagnostic.value-invalid")
    expect(message).toMatch(/must be .+\. Set /)
  })
  it("offers 'omit' only for an optional field", () => {
    const optional = diagnosticEventSchema.safeParse(
      ev("runtime.call", { ...samples["runtime.call"], requestId: "a b" })
    )
    const required = diagnosticEventSchema.safeParse(
      ev("runtime.call", { ...samples["runtime.call"], severity: "boom" })
    )
    const text = (r: typeof optional) =>
      r.success ? "" : r.error.issues.map((i) => i.message).join("\n")
    expect(text(optional)).toContain(", or omit it.")
    expect(text(required)).toContain("Field severity is invalid")
    expect(text(required)).not.toContain("omit")
  })
  it("offers 'omit' to no field the name requires, nor to the root", () => {
    const texts = (name: string, rest: Sample) => {
      const r = diagnosticEventSchema.safeParse(ev(name, rest))
      return r.success ? [] : r.error.issues.map((i) => i.message)
    }
    const call = texts("runtime.call", {
      ...samples["runtime.call"],
      callId: "x",
    })
    expect(call.join("\n")).toContain("Field callId is invalid")
    expect(call.join("\n")).not.toContain("omit")
    const dropped = texts("runtime.buffer-overflow", {
      callId: UUID,
      counts: { dropped: -1 },
    })
    expect(dropped.join("\n")).toContain("Field counts.dropped is invalid")
    expect(dropped.join("\n")).not.toContain("omit")
    const reason = texts("data.late-response", { reason: "a b" })
    expect(reason.join("\n")).toContain("Field reason is invalid")
    expect(reason.join("\n")).not.toContain("omit")
    expect(
      texts("runtime.call", { ...samples["runtime.call"], extra: 1 }).join("\n")
    ).not.toContain("omit")
    // той самий `reason` у `runtime.call` необов'язковий
    expect(
      texts("runtime.call", { ...samples["runtime.call"], reason: "a b" }).join(
        "\n"
      )
    ).toContain(", or omit it.")
  })
  it("runtime.internal-error allows trace fields and attempt, not method", () => {
    const base2 = samples["runtime.internal-error"]
    expect(
      ok(ev("runtime.internal-error", { ...base2, requestId: "r", attempt: 1 }))
    ).toBe(true)
    expect(ok(ev("runtime.internal-error", { ...base2, method: "run" }))).toBe(
      false
    )
  })
  it("the sqlstate rule names the platform class the pattern accepts", () => {
    const [message] = messages({ database: { sqlstate: "zz" } })
    expect(message).toContain(PLATFORM_SQLSTATE_CLASS)
    expect(SQLSTATE_PATTERN.test(`${PLATFORM_SQLSTATE_CLASS}001`)).toBe(true)
  })
  it("every class row has a rule", () => {
    for (const key of Object.keys(DIAGNOSTIC_FIELD_CLASSES)) {
      if (key.startsWith("counts.")) continue
      expect(DIAGNOSTIC_FIELD_RULES[key], key).toBeTypeOf("string")
    }
  })
})

describe("field bounds", () => {
  const call = (rest: Sample) =>
    ev("runtime.call", { ...samples["runtime.call"], ...rest })
  const reject = (rest: Sample) => expect(ok(call(rest))).toBe(false)
  const accept = (rest: Sample) => expect(ok(call(rest))).toBe(true)

  it("checks the general fields", () => {
    accept({ requestId: "a.b_c-1", attempt: 1, callId: UUID })
    reject({ requestId: "" })
    reject({ requestId: "a".repeat(65) })
    reject({ requestId: "a b" })
    reject({ attempt: 0 })
    reject({ attempt: 1.5 })
    reject({ callId: "nope" })
    accept({ traceId: "a".repeat(32), spanId: "b".repeat(16) })
    reject({ traceId: "0".repeat(32) })
    reject({ spanId: "0".repeat(16) })
    reject({ traceId: "A".repeat(32) })
    reject({ traceId: "a".repeat(31) })
    reject({ method: "Execute" })
    reject({ method: "a".repeat(65) })
    reject({ durationMs: -1 })
    reject({ transaction: "other" })
    reject({ outcome: "error" })
    reject({ code: "x".repeat(65) })
    reject({ code: "command" })
    accept({ code: "command.internal", reason: "a:b.c-d" })
    reject({ reason: "has space" })
    reject({ operation: "drop" })
    accept({ operation: "update", object: UUID })
  })

  it("accepts a UUID without an RFC variant (Postgres)", () => {
    accept({ callId: "0197f3a0-0000-4000-0000-000000000001" })
  })

  it("requires ISO UTC time with milliseconds", () => {
    for (const time of [
      "2026-12-18T10:00:00Z",
      "2026-12-18T10:00:00.123+02:00",
      "2026-12-18",
      "2026-13-40T10:00:00.123Z",
    ]) {
      expect(ok({ ...ev("journal.full-mode"), time })).toBe(false)
    }
  })

  it("checks severity, source and schema", () => {
    expect(ok({ ...ev("journal.full-mode"), severity: "fatal" })).toBe(false)
    expect(ok({ ...ev("journal.full-mode"), source: "other" })).toBe(false)
    expect(ok({ ...ev("journal.full-mode"), schema: 2 })).toBe(false)
  })

  it("bounds database, agent, http and counts", () => {
    const dbe = (database: Sample) =>
      ok(ev("runtime.database-error", { callId: UUID, database }))
    expect(dbe({ sqlstate: "23505", table: "t".repeat(63) })).toBe(true)
    expect(dbe({ sqlstate: "2350" })).toBe(false)
    expect(dbe({ sqlstate: "2350a" })).toBe(false)
    expect(dbe({ sqlstate: "EPERM1" })).toBe(false)
    expect(dbe({ sqlstate: "EPERM" })).toBe(false)
    expect(dbe({ sqlstate: "XX000" })).toBe(true)
    expect(dbe({ table: "t".repeat(64) })).toBe(false)
    expect(dbe({ message: "text" })).toBe(false)
    const agent = (a: Sample) =>
      ok(ev("agent.call", { ...samples["agent.call"], agent: a }))
    expect(agent({ tool: AGENT_TOOL_INVALID, inputHash: HASH })).toBe(true)
    expect(agent({ tool: "bad name" })).toBe(false)
    expect(agent({ tool: "a".repeat(129) })).toBe(false)
    expect(agent({ inputHash: "A".repeat(64) })).toBe(false)
    expect(AGENT_TOOL_NAME_PATTERN.test("a.b_c-1")).toBe(true)
    const http = (h: Sample) => ok(ev("host.x", { http: h }))
    expect(http({ route: "/items/:id", status: 200 })).toBe(true)
    expect(http({ route: "/items/42?token=s" })).toBe(false)
    expect(http({ route: "/a#b" })).toBe(false)
    expect(http({ route: "/a b" })).toBe(false)
    expect(http({ route: "/user@host" })).toBe(false)
    expect(http({ route: "/reset/x/john.doe%40mail.com" })).toBe(false)
    expect(http({ route: "/a?b" })).toBe(false)
    for (const route of ["/api/$id", "/items/{id}", "/r/:id"]) {
      expect(http({ route }), route).toBe(true)
    }
    expect(http({ route: "/" + "a".repeat(128) })).toBe(false)
    expect(http({ status: 1.5 })).toBe(false)
    const counts = (c: Sample) => ok(call({ counts: c }))
    expect(counts({ rows: 0, ageMs: 5 })).toBe(true)
    expect(counts({ rows: -1 })).toBe(false)
    expect(counts({ rows: 1.5 })).toBe(false)
    expect(counts({ unknown: 1 })).toBe(false)
  })

  it("bounds the client group", () => {
    const client = (c: Sample) =>
      ok(
        ev("client.error", {
          client: { kind: "error", fingerprint: HASH, ...c },
        })
      )
    const frame = "assets/app.js:10:20"
    expect(
      client({
        errorName: "TypeError",
        frames: Array(5).fill(frame),
        build: "abc",
        clientTime: "2026-12-18T10:00:00.000Z",
        lastResponseId: "req-1",
      })
    ).toBe(true)
    expect(client({ frames: Array(6).fill(frame) })).toBe(false)
    expect(client({ frames: ["assets/app.js:10:20?x=1"] })).toBe(false)
    expect(client({ frames: ["assets/app.js#h:10:20"] })).toBe(false)
    expect(client({ frames: ["no-position"] })).toBe(false)
    expect(client({ frames: [`${"a".repeat(250)}.js:1:1`] })).toBe(false)
    expect(client({ errorName: "e".repeat(65) })).toBe(false)
    expect(client({ build: "b".repeat(65) })).toBe(false)
    expect(client({ lastResponseId: "bad id" })).toBe(false)
    expect(client({ kind: "other" })).toBe(false)
    expect(client({ fingerprint: "xyz" })).toBe(false)
    expect(client({ message: "text" })).toBe(false)
  })

  it("bounds attributes", () => {
    const attrs = (attributes: Sample) => ok(ev("host.x", { attributes }))
    const sixteen = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`k${i}`, i])
    )
    expect(attrs({ a: "x", b_c: 1.5, "d.e": true })).toBe(true)
    expect(attrs(sixteen)).toBe(true)
    expect(attrs({ ...sixteen, k16: 1 })).toBe(false)
    expect(attrs({ A: "x" })).toBe(false)
    expect(attrs({ __proto__x: "x" })).toBe(false)
    expect(attrs({ a: "x".repeat(257) })).toBe(false)
    expect(attrs({ a: Infinity })).toBe(false)
    expect(attrs({ a: null })).toBe(false)
    expect(attrs({ a: { nested: 1 } })).toBe(false)
  })

  it("bounds the actor", () => {
    const actor = (a: Sample) =>
      ok(ev("agent.call", { ...samples["agent.call"], actor: a }))
    expect(actor({ kind: "human", userId: UUID, pin: UUID })).toBe(true)
    expect(actor({ kind: "agent", agentClient: "c".repeat(512) })).toBe(true)
    expect(actor({ kind: "agent", agentClient: "c".repeat(513) })).toBe(false)
    expect(actor({ kind: "robot" })).toBe(false)
    expect(actor({ kind: "human", userId: "alice@example.com" })).toBe(false)
    expect(actor({ kind: "human", name: "Alice" })).toBe(false)
  })
})

// Invariant 1: every schema field has a class row, and no row is value/secret.
describe("field classes (invariant 1)", () => {
  type Def = {
    type: string
    shape?: Record<string, { _zod: { def: Def } }>
    innerType?: { _zod: { def: Def } }
    element?: { _zod: { def: Def } }
    valueType?: { _zod: { def: Def } }
  }
  const walk = (def: Def, prefix: string, out: Set<string>): void => {
    if (def.shape !== undefined) {
      for (const [key, child] of Object.entries(def.shape)) {
        walk(child._zod.def, prefix === "" ? key : `${prefix}.${key}`, out)
      }
    } else if (def.type === "optional" && def.innerType !== undefined) {
      walk(def.innerType._zod.def, prefix, out)
    } else if (def.type === "array" && def.element !== undefined) {
      walk(def.element._zod.def, `${prefix}[]`, out)
    } else if (def.type === "record" && def.valueType !== undefined) {
      walk(def.valueType._zod.def, `${prefix}.*`, out)
    } else {
      out.add(prefix)
    }
  }
  const schemaPaths = (schema: z.ZodType): Set<string> => {
    const out = new Set<string>()
    walk((schema as unknown as { _zod: { def: Def } })._zod.def, "", out)
    return out
  }

  it("walks the schema and matches the class table both ways", () => {
    const paths = schemaPaths(diagnosticEventSchema)
    expect(paths.size).toBeGreaterThan(40)
    expect([...paths].sort()).toEqual(
      Object.keys(DIAGNOSTIC_FIELD_CLASSES).sort()
    )
  })

  it("holds no value or secret class", () => {
    for (const cls of Object.values(DIAGNOSTIC_FIELD_CLASSES)) {
      expect(["identifier", "producer"]).toContain(cls)
    }
    const producers = Object.entries(DIAGNOSTIC_FIELD_CLASSES)
      .filter(([, cls]) => cls === "producer")
      .map(([path]) => path)
    expect(producers).toEqual(["attributes.*"])
  })
})

describe("COMMAND_ERROR_OUTCOME", () => {
  it("covers every code and marks exactly nine failed", () => {
    expect(Object.keys(COMMAND_ERROR_OUTCOME).sort()).toEqual(
      [...COMMAND_ERROR_CODES].sort()
    )
    const failed = Object.entries(COMMAND_ERROR_OUTCOME)
      .filter(([, v]) => v === "failed")
      .map(([k]) => k)
      .sort()
    expect(failed).toEqual(
      [
        "command.internal",
        "command.unavailable",
        "command.timeout",
        "command.busy",
        "command.retry-exhausted",
        "command.context",
        "command.model-mismatch",
        "command.privileged-login",
        "command.read-role-missing",
      ].sort()
    )
  })
})

describe("port types", () => {
  it("are exported from the model entry point", async () => {
    const event = diagnosticEventSchema.parse(ev("journal.full-mode"))
    const record: DiagnosticRecord = {
      event,
      cause: { kind: "exception", name: "Error", message: "x" },
    }
    const seen: DiagnosticRecord[] = []
    const sink: DiagnosticSink = (records) => {
      seen.push(...records)
    }
    const ctx: CallContext = { requestId: "r1", traceparent: "00-a-b-01" }
    await sink([record])
    expect(seen).toEqual([record])
    expect(ctx.requestId).toBe("r1")
  })
})
