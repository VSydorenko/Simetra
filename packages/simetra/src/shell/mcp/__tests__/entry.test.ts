import { createHash, createHmac } from "node:crypto"
import { isLegacyRequest } from "@modelcontextprotocol/server"
import { buildRuntimeCatalog } from "simetra/compiler"
import {
  CommandFailure,
  diagnosticEventSchema,
  type AgentTokenInfo,
  type DiagnosticEvent,
  type DiagnosticRecord,
  type DiagnosticSink,
  type RuntimeCatalog,
  type SessionClaims,
  type WriteFate,
  wireCommandErrorSchema,
} from "simetra/model"
import {
  createAgentToolCatalog,
  diagnosticEventBase,
  type AgentOutcome,
  type AgentToolCatalog,
  type AgentToolError,
  type AgentToolResult,
  type CommandRuntime,
} from "simetra/server"
import { beforeAll, describe, expect, it, vi } from "vitest"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  externalScopeKindOnly,
  singleTenantRights,
  writeRoles,
} from "../../../compiler/__tests__/fixtures/rights"
import {
  fullSink,
  recordsOf,
} from "../../../server/__tests__/diagnostics-support"
import {
  expectWriteFate,
  WRITE_TOOLS,
} from "../../../server/__tests__/agent-write-fate-support"
import { create, setup } from "../../../server/__tests__/harness"
import { inCall } from "../../../server/call-scope"
import { createMcpEntry, type McpEntryOptions } from ".."

const APP = "https://app.example"
const RESOURCE = `${APP}/mcp`
const PRM_URL = `${APP}/.well-known/oauth-protected-resource/mcp`
const CHALLENGE = `Bearer resource_metadata="${PRM_URL}", scope="mcp"`
const KEY = new Uint8Array(32).fill(7)
const PIN = "00000000-0000-4000-8000-000000000042"
const SENTINEL = "sentinel-value-7f3a"

type Era = "legacy" | "modern"
const ERAS: Era[] = ["legacy", "modern"]

let unscoped: RuntimeCatalog
let scoped: RuntimeCatalog
// Вид скоупу із зовнішнім коренем і жодного скоупленого об'єкта: каталог не
// має ознаки виду в об'єктах, а читач закріплення в базі є.
let kindOnly: RuntimeCatalog
beforeAll(async () => {
  const single = await compileRights(singleTenantRights())
  expect(single.diagnostics).toEqual([])
  unscoped = buildRuntimeCatalog(single.model!)
  const files = policyDomain(writeRoles(), commandCoreLayer())
  const multi = await compileRights(files)
  expect(multi.diagnostics).toEqual([])
  scoped = buildRuntimeCatalog(multi.model!)
  const external = await compileRights(externalScopeKindOnly())
  expect(external.diagnostics).toEqual([])
  kindOnly = buildRuntimeCatalog(external.model!)
}, 60_000)

const good = (over: Partial<AgentTokenInfo> = {}): AgentTokenInfo => ({
  sub: "user-1",
  isAnonymous: false,
  clientId: "https://client.example/cimd.json",
  aud: [RESOURCE],
  ...over,
})

interface Harness {
  entry: ReturnType<typeof createMcpEntry>
  port: ReturnType<typeof vi.fn>
  calls: { claims: SessionClaims; name: string; input: unknown }[]
  events: DiagnosticEvent[]
}

/** The entry over the real catalog of F3 with a fake runtime. */
function harness(
  options: {
    token?: unknown
    portThrows?: true
    runtimeCatalog?: RuntimeCatalog
    call?: AgentToolCatalog["call"]
    diagnostics?: DiagnosticSink
    defaultSink?: true
    requestIdOf?: McpEntryOptions["requestIdOf"]
    runtime?: CommandRuntime
  } = {}
): Harness {
  const runtimeCatalog = options.runtimeCatalog ?? unscoped
  const runtime =
    options.runtime ??
    ({
      catalog: runtimeCatalog,
      read: async () => ({ rows: [{ ref: "a" }, { ref: "b" }] }),
      run: async () => ({ operations: [], changes: [], epoch: "e" }),
      withRequest: () => runtime,
    } as unknown as CommandRuntime)
  const real = createAgentToolCatalog({ runtime })
  const calls: Harness["calls"] = []
  const events: DiagnosticEvent[] = []
  const port = vi.fn(async () => {
    if (options.portThrows) throw new Error("token store down")
    return "token" in options ? options.token : good()
  })
  const catalog: AgentToolCatalog = {
    ...real,
    call: async (claims, name, input, context) => {
      calls.push({ claims, name, input })
      return (options.call ?? real.call)(claims, name, input, context)
    },
  }
  const entry = createMcpEntry({
    catalog,
    runtimeCatalog,
    resource: RESOURCE,
    authorizationServer: APP,
    verifyAgentToken: port as McpEntryOptions["verifyAgentToken"],
    ...(options.defaultSink === true
      ? {}
      : {
          diagnostics:
            options.diagnostics ??
            ((records) => {
              for (const { event } of records) events.push(event)
            }),
        }),
    appOrigin: APP,
    inputHashKey: KEY,
    ...(options.requestIdOf === undefined
      ? {}
      : { requestIdOf: options.requestIdOf }),
  })
  return { entry, port, calls, events }
}

// Сирий JSON-RPC запит кожної ери: модерна несе конверт `_meta`, легасі — ні.
function rpc(
  era: Era,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = { authorization: "Bearer t-1" }
): Request {
  const modern = era === "modern"
  return new Request(RESOURCE, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // Модерна ера дублює метод і ім'я інструмента в заголовках.
      ...(modern
        ? {
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": method,
            ...(typeof params.name === "string"
              ? { "mcp-name": params.name }
              : {}),
          }
        : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: modern
        ? {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": {
                name: "test",
                version: "1",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          }
        : params,
    }),
  })
}

const call = (
  era: Era,
  name: string,
  args: unknown,
  headers?: Record<string, string>
) => rpc(era, "tools/call", { name, arguments: args }, headers)

// Легасі-нога відповідає SSE навіть із `responseMode: "json"` (він лише для
// модерної), тож розбір приймає обидві форми.
async function body(response: Response): Promise<{
  result?: Record<string, unknown>
  error?: unknown
}> {
  const text = await response.text()
  if (!(response.headers.get("content-type") ?? "").includes("event-stream"))
    return JSON.parse(text)
  const data = text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice(6))
  return JSON.parse(data.at(-1)!)
}

const describeInput = { object: { kind: "Catalog", name: "Project" } }

describe("the raw requests carry their era", () => {
  it.each(ERAS)("%s", async (era) => {
    expect(await isLegacyRequest(call(era, "describe", {}))).toBe(
      era === "legacy"
    )
  })
})

describe("default deny: 401 without a catalog call", () => {
  // Опції — функцією: скоуплений каталог з'являється лише в `beforeAll`.
  const cases: [
    string,
    () => Parameters<typeof harness>[0],
    Record<string, string>?,
  ][] = [
    ["no Authorization header", () => ({}), {}],
    ["not a bearer", () => ({}), { authorization: "Basic abc" }],
    ["the port gives null", () => ({ token: null })],
    ["the port throws", () => ({ portThrows: true })],
    [
      "the port gives another resource",
      () => ({ token: good({ aud: [`${APP}/other`] }) }),
    ],
    ["the port gives no audience", () => ({ token: good({ aud: [] }) })],
    ["an anonymous user", () => ({ token: good({ isAnonymous: true }) })],
    [
      "a malformed port output",
      () => ({ token: { sub: "user-1", clientId: "c" } }),
    ],
    ["a pin that is not a UUID", () => ({ token: good({ pin: "tenant-1" }) })],
    [
      "no pin while the application has scope kinds",
      () => ({ token: good(), runtimeCatalog: scoped }),
    ],
    [
      "no pin while the application has an external-root scope kind and no scoped object",
      () => ({ token: good(), runtimeCatalog: kindOnly }),
    ],
  ]

  for (const era of ERAS)
    it.each(cases)(`${era}: %s`, async (_, options, headers) => {
      const h = harness(options())
      const response = await h.entry.fetch(call(era, "describe", {}, headers))
      expect(response.status).toBe(401)
      expect(response.headers.get("www-authenticate")).toBe(CHALLENGE)
      expect(h.calls).toEqual([])
      expect(h.events).toEqual([])
    })

  // Ворота токена — перед класифікацією запиту SDK, тож відмова однакова для
  // кожного методу, зокрема службових.
  for (const era of ERAS)
    it.each([
      ["tools/list", {}],
      [
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      ],
      ["server/discover", {}],
    ])(`${era}: %s is refused too`, async (method, params) => {
      const h = harness({ token: null })
      const response = await h.entry.fetch(rpc(era, method, params))
      expect(response.status).toBe(401)
      expect(response.headers.get("www-authenticate")).toBe(CHALLENGE)
      expect(h.port).toHaveBeenCalledTimes(1)
      expect(h.calls).toEqual([])
      expect(h.events).toEqual([])
    })

  it("the port gets the bearer token and the canonical resource", async () => {
    const h = harness({ token: null })
    await h.entry.fetch(call("modern", "describe", {}))
    expect(h.port).toHaveBeenCalledWith("t-1", RESOURCE)
  })

  it("GET and DELETE are refused before the transport", async () => {
    const h = harness({ token: null })
    for (const method of ["GET", "DELETE"]) {
      const response = await h.entry.fetch(new Request(RESOURCE, { method }))
      expect(response.status, method).toBe(401)
    }
  })
})

describe("a foreign Origin", () => {
  it.each(["https://evil.example", "null", "https://app.example:8443"])(
    "%s gets 403 without a port call",
    async (origin) => {
      const h = harness()
      const response = await h.entry.fetch(
        call(
          "modern",
          "describe",
          {},
          {
            authorization: "Bearer t-1",
            origin,
          }
        )
      )
      expect(response.status).toBe(403)
      expect(h.port).not.toHaveBeenCalled()
    }
  )

  it("the application's own origin passes", async () => {
    const h = harness()
    const response = await h.entry.fetch(
      call("modern", "describe", describeInput, {
        authorization: "Bearer t-1",
        origin: APP,
      })
    )
    expect(response.status).toBe(200)
  })
})

describe("a verified call", () => {
  it.each(ERAS)("%s: claims of the agent reach the catalog", async (era) => {
    const h = harness({
      runtimeCatalog: scoped,
      token: { ...good({ pin: PIN }), extra: "dropped", is_anonymous: true },
    })
    const response = await h.entry.fetch(call(era, "describe", {}))
    expect(response.status).toBe(200)
    expect(h.calls).toEqual([
      {
        claims: {
          sub: "user-1",
          act: { sub: "https://client.example/cimd.json" },
          is_anonymous: false,
          pin: PIN,
        },
        name: "describe",
        input: {},
      },
    ])
  })

  it.each(ERAS)("%s: without a pin the claims carry none", async (era) => {
    const h = harness()
    await h.entry.fetch(call(era, "describe", {}))
    expect(h.calls[0]!.claims).toEqual({
      sub: "user-1",
      act: { sub: "https://client.example/cimd.json" },
      is_anonymous: false,
    })
  })

  it.each(ERAS)("%s: a success is the catalog result for MCP", async (era) => {
    const h = harness()
    const { result } = await body(
      await h.entry.fetch(
        call(era, "read", {
          query: { object: { kind: "Catalog", name: "Project" }, limit: 2 },
        })
      )
    )
    expect(result!.isError).toBeUndefined()
    const structured = result!.structuredContent as AgentToolResult
    expect(structured).toMatchObject({
      state: "done",
      data: { rows: [{ ref: "a" }, { ref: "b" }] },
    })
    expect(result!.content).toEqual([
      { type: "text", text: JSON.stringify(structured) },
    ])
  })

  it.each(ERAS)(
    "%s: invalid input is the catalog's coded error, not the SDK's",
    async (era) => {
      const h = harness()
      const { result } = await body(
        await h.entry.fetch(call(era, "describe", { bogus: 1 }))
      )
      expect(result!.isError).toBe(true)
      expect(result!.structuredContent).toBeUndefined()
      const content = result!.content as { text: string }[]
      expect(JSON.parse(content[0]!.text)).toMatchObject({
        code: "catalog.invalid-input",
      })
      expect(h.events.map((e) => e.code)).toEqual(["catalog.invalid-input"])
    }
  )

  const READ_TOOLS: [string, unknown][] = [
    ["describe", {}],
    [
      "read",
      { query: { object: { kind: "Catalog", name: "Project" }, limit: 2 } },
    ],
  ]
  it.each(
    ERAS.flatMap((era) =>
      READ_TOOLS.map(([tool, input]) => [era, tool, input] as const)
    )
  )(
    "%s: a throwing catalog on %s gives a coded read error without its text",
    async (era, tool, input) => {
      const h = harness({
        call: async () => {
          throw new Error(`boom ${SENTINEL}`)
        },
      })
      const response = await h.entry.fetch(call(era, tool, input))
      expect(response.status).toBe(200)
      const { result } = await body(response)
      expect(result!.isError).toBe(true)
      const text = (result!.content as { text: string }[])[0]!.text
      // Поля самого агента зняті; решта — помилка читання T0, строга схема
      // якої відкидає `fate` (читання долі не несе).
      const { message, hint, outcome, requestId, ...error } = JSON.parse(
        text
      ) as Record<string, unknown>
      expect([typeof message, typeof hint, outcome, typeof requestId]).toEqual([
        "string",
        "string",
        "ask_user",
        "string",
      ])
      expect(error).toEqual({ code: "command.internal" })
      expect(wireCommandErrorSchema.safeParse(error).success).toBe(true)
      expect(text).not.toContain(SENTINEL)
      expect(h.events).toMatchObject([
        { outcome: "failed", severity: "warn", code: "command.internal" },
      ])
    }
  )

  // Спека журналу «Сервер» §5.3: останній `catch` без доказу етапу — запис
  // міг стати, тож явне `unknown` і `verify`, не `ask_user` за кодом.
  it.each(ERAS)(
    "%s: a throwing catalog on a write gives fate unknown and verify",
    async (era) => {
      const h = harness({
        call: async () => {
          throw new Error(`boom ${SENTINEL}`)
        },
      })
      const { result } = await body(
        await h.entry.fetch(
          call(era, "write", {
            operations: [
              {
                action: "create",
                object: { kind: "Catalog", name: "Project" },
                values: {},
              },
            ],
          })
        )
      )
      expect(result!.isError).toBe(true)
      const text = (result!.content as { text: string }[])[0]!.text
      expect(JSON.parse(text)).toMatchObject({
        code: "command.internal",
        fate: "unknown",
        outcome: "verify",
      })
      expect(text).not.toContain(SENTINEL)
    }
  )
})

// Інваріант долі (спека журналу «Сервер» §5.3), шляхи понад шар інструментів:
// чужий виняток рантайму доходить до останнього `catch` `callCatalog`, відмова
// контексту — з `withRequest` каталогу. Решта рядків — у
// `server/__tests__/agent-tools.test.ts`.
describe("every write-tool error carries fate through callCatalog", () => {
  const inputs: Record<string, unknown> = {
    write: {
      operations: [
        {
          action: "create",
          object: { kind: "Catalog", name: "Project" },
          values: {},
        },
      ],
    },
    remove: {
      operations: [
        {
          action: "markDeletion",
          object: { kind: "Catalog", name: "Project" },
          id: PIN,
          expectedVersion: 1,
          mark: true,
        },
      ],
    },
  }
  const runtimeWith = (over: Record<string, unknown>): CommandRuntime => {
    const runtime = {
      catalog: unscoped,
      read: async () => ({ rows: [] }),
      run: async () => ({ operations: [], changes: [], epoch: "e" }),
      withRequest: () => runtime,
      ...over,
    } as unknown as CommandRuntime
    return runtime
  }
  type Row = [
    string,
    () => CommandRuntime,
    { code: string; fate: WriteFate; outcome: AgentOutcome },
  ]
  const rows: Row[] = [
    [
      "a foreign exception of the runtime",
      () =>
        runtimeWith({
          run: async () => {
            throw new Error(`boom ${SENTINEL}`)
          },
        }),
      { code: "command.internal", fate: "unknown", outcome: "verify" },
    ],
    [
      "a refused call context",
      () =>
        runtimeWith({
          withRequest: () => {
            throw new CommandFailure({
              code: "command.invalid",
              reason: "request-id",
            })
          },
        }),
      { code: "command.invalid", fate: "not_applied", outcome: "fix_input" },
    ],
  ]

  it.each(
    WRITE_TOOLS.flatMap((tool) =>
      rows.map(
        ([label, runtime, expected]) =>
          [tool, label, runtime, expected] as const
      )
    )
  )("%s: %s", async (tool, _, runtime, expected) => {
    const h = harness({ runtime: runtime() })
    const { result } = await body(
      await h.entry.fetch(call("modern", tool, inputs[tool]))
    )
    expect(result!.isError).toBe(true)
    const text = (result!.content as { text: string }[])[0]!.text
    expect(text).not.toContain(SENTINEL)
    expectWriteFate(JSON.parse(text) as AgentToolError, expected)
  })
})

// Збій хешу входу — збій діагностики (правило журналу, як `ctx.diagnose`):
// готовий результат запису з його долею доходить до агента, подія — без хешу.
describe("a failing input hash never changes the call result", () => {
  it.each(["sign", "importKey"] as const)(
    "%s rejects after a committed write: the agent gets applied and verify, the event goes without inputHash",
    async (step) => {
      const spy = vi
        .spyOn(crypto.subtle, step)
        .mockRejectedValue(new Error("key store down"))
      try {
        const run = vi.fn(async () => {
          throw new CommandFailure({
            code: "command.internal",
            fate: "applied",
          })
        })
        const runtime = {
          catalog: unscoped,
          read: async () => ({ rows: [] }),
          run,
          withRequest: () => runtime,
        } as unknown as CommandRuntime
        const h = harness({ runtime })
        const { result } = await body(
          await h.entry.fetch(
            call("modern", "write", {
              operations: [
                {
                  action: "create",
                  object: { kind: "Catalog", name: "Project" },
                  values: {},
                },
              ],
            })
          )
        )
        expect(run).toHaveBeenCalledTimes(1)
        expect(result!.isError).toBe(true)
        const text = (result!.content as { text: string }[])[0]!.text
        // Виняток обробника SDK віддає агентові сирим текстом, без долі:
        // розбір не падає, щоб відмову показала саме перевірка долі.
        let error: AgentToolError
        try {
          error = JSON.parse(text) as AgentToolError
        } catch {
          error = { text } as unknown as AgentToolError
        }
        expectWriteFate(error, {
          code: "command.internal",
          fate: "applied",
          outcome: "verify",
        })
        await vi.waitFor(() => expect(h.events).toHaveLength(1))
        const [event] = h.events
        expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
        expect(event!.agent).toEqual({ tool: "write" })
        expect(event).toMatchObject({
          name: "agent.call",
          code: "command.internal",
        })
      } finally {
        spy.mockRestore()
      }
    }
  )
})

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const META = "simetra/requestId"

// Р-Ж3-8: `requestId` — на тілі, яке повернув `entry.fetch`, а не на
// `agentResultToMcp`: так перевіряється й те, що SDK пропускає свій ключ `_meta`.
describe("requestId in a tool result", () => {
  const read = {
    query: { object: { kind: "Catalog", name: "Project" }, limit: 2 },
  }

  it.each(ERAS)("%s: a success carries it in _meta", async (era) => {
    const h = harness({ requestIdOf: () => "host-req-1" })
    const { result } = await body(await h.entry.fetch(call(era, "read", read)))
    expect(result!.isError).toBeUndefined()
    expect(result!._meta).toMatchObject({ [META]: "host-req-1" })
  })

  it.each(ERAS)(
    "%s: an error carries it in _meta and in the text of content",
    async (era) => {
      const h = harness({ requestIdOf: () => "host-req-1" })
      const { result } = await body(
        await h.entry.fetch(call(era, "describe", { bogus: 1 }))
      )
      expect(result!.isError).toBe(true)
      expect(result!._meta).toMatchObject({ [META]: "host-req-1" })
      const text = (result!.content as { text: string }[])[0]!.text
      expect(JSON.parse(text)).toMatchObject({
        code: "catalog.invalid-input",
        requestId: "host-req-1",
      })
    }
  )

  it.each(ERAS)(
    "%s: a throwing catalog gives command.internal with the requestId too",
    async (era) => {
      const h = harness({
        requestIdOf: () => "host-req-1",
        call: async () => {
          throw new Error(`boom ${SENTINEL}`)
        },
      })
      const { result } = await body(
        await h.entry.fetch(call(era, "describe", {}))
      )
      expect(result!._meta).toMatchObject({ [META]: "host-req-1" })
      const text = (result!.content as { text: string }[])[0]!.text
      expect(JSON.parse(text)).toMatchObject({
        code: "command.internal",
        requestId: "host-req-1",
      })
      expect(text).not.toContain(SENTINEL)
    }
  )

  it.each(ERAS)("%s: the catalog gets the same context", async (era) => {
    const seen: unknown[] = []
    const h = harness({
      requestIdOf: () => "host-req-1",
      call: async (_s, _n, _i, context) => {
        seen.push(context)
        return { state: "done" }
      },
    })
    const request = call(
      era,
      "describe",
      {},
      {
        authorization: "Bearer t-1",
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      }
    )
    await h.entry.fetch(request)
    expect(seen).toEqual([
      {
        requestId: "host-req-1",
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      },
    ])
  })

  it.each<[string, McpEntryOptions["requestIdOf"]]>([
    ["no option", undefined],
    ["an empty value", () => ""],
    ["a value outside the pattern", () => "has space"],
    ["a value over 64 characters", () => "a".repeat(65)],
    ["a value that is not a string", (() => 42) as never],
    [
      "a throw",
      () => {
        throw new Error(`host down ${SENTINEL}`)
      },
    ],
  ])("%s gives a fresh UUID, never the value", async (_, requestIdOf) => {
    const h = harness(requestIdOf === undefined ? {} : { requestIdOf })
    const first = await body(await h.entry.fetch(call("modern", "read", read)))
    const second = await body(await h.entry.fetch(call("modern", "read", read)))
    const ids = [first, second].map(
      (b) => (b.result!._meta as Record<string, string>)[META]!
    )
    expect(ids[0]).toMatch(UUID)
    expect(ids[1]).toMatch(UUID)
    expect(ids[1]).not.toBe(ids[0])
    expect(JSON.stringify([first, second])).not.toContain(SENTINEL)
  })

  it.each(ERAS)(
    "%s: _meta equals the requestId of the runtime.call events of the call",
    async (era) => {
      const log = fullSink()
      const { runtime } = await setup(undefined, { diagnostics: log })
      log.mockClear()
      const h = harness({ runtime })
      const { result } = await body(
        await h.entry.fetch(call(era, "write", { operations: [create] }))
      )
      const id = (result!._meta as Record<string, string>)[META]!
      expect(id).toMatch(UUID)
      const events = recordsOf(log)
        .map((r) => r.event)
        .filter((e) => e.name === "runtime.call")
      // Порожнє порівняння нічого не довело б.
      expect(events.length).toBeGreaterThan(0)
      for (const event of events) expect(event.requestId).toBe(id)
    }
  )

  it("one JSON-RPC batch shares one requestId", async () => {
    const h = harness()
    const message = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "read", arguments: read },
    })
    const response = await h.entry.fetch(
      new Request(RESOURCE, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer t-1",
        },
        body: JSON.stringify([message(1), message(2)]),
      })
    )
    const text = await response.text()
    const ids = [...text.matchAll(/"simetra\/requestId":"([^"]+)"/g)].map(
      (m) => m[1]
    )
    expect(ids.length).toBe(2)
    expect(ids[0]).toMatch(UUID)
    expect(ids[1]).toBe(ids[0])
  })
})

describe("outside the catalog", () => {
  it("GET and DELETE with a valid token are 405: no sessions", async () => {
    const h = harness()
    for (const method of ["GET", "DELETE"]) {
      const response = await h.entry.fetch(
        new Request(RESOURCE, {
          method,
          headers: { authorization: "Bearer t-1" },
        })
      )
      expect(response.status, method).toBe(405)
    }
  })

  // Невідоме ім'я SDK відхиляє до колбека інструмента: каталогу немає що
  // кликати, тож і події немає (відомий виняток з «події на кожен виклик»).
  it.each(ERAS)("%s: an unknown tool is a protocol error", async (era) => {
    const h = harness()
    const reply = await body(await h.entry.fetch(call(era, "drop_all", {})))
    expect(reply.error).toMatchObject({ code: -32602 })
    expect(h.calls).toEqual([])
  })
})

describe("tools/list", () => {
  it.each(ERAS)(
    "%s: lists the catalog tools with their annotations",
    async (era) => {
      const h = harness()
      const { result } = await body(await h.entry.fetch(rpc(era, "tools/list")))
      const listed = result!.tools as {
        name: string
        title: string
        description: string
        annotations: unknown
        inputSchema: { type: string }
        outputSchema?: unknown
      }[]
      const real = createAgentToolCatalog({
        runtime: { catalog: unscoped } as unknown as CommandRuntime,
      }).tools
      expect(
        listed.map((t) => [t.name, t.title, t.description, t.annotations])
      ).toEqual(
        real.map((t) => [t.name, t.title, t.description, t.annotations])
      )
      for (const t of listed) {
        expect(t.inputSchema.type).toBe("object")
        expect(t.outputSchema).toBeUndefined()
      }
      expect(h.events).toEqual([])
    }
  )
})

const HMAC = (canonical: string) =>
  createHmac("sha256", KEY).update(canonical).digest("hex")
const USER = "00000000-0000-4000-8000-000000000011"
const AGENT = "https://client.example/cimd.json"

describe("the call event", () => {
  // І5: ключі події — точний перелік, без значень входу й текстів результату.
  it.each(ERAS)(
    "%s: one agent.call per call, exactly the table's fields",
    async (era) => {
      const h = harness({
        runtimeCatalog: scoped,
        token: good({ sub: USER, pin: PIN }),
      })
      const input = {
        query: {
          object: { kind: "Catalog", name: "Project" },
          limit: 2,
          where: { attribute: "code", op: "eq", value: SENTINEL },
        },
      }
      await h.entry.fetch(call(era, "read", input))
      await vi.waitFor(() => expect(h.events).toHaveLength(1))
      // Друга подія входу для імені з каталогу прийшла б уже після першої
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(h.events).toHaveLength(1)
      const [event] = h.events
      expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
      expect(Object.keys(event!).sort()).toEqual([
        "actor",
        "agent",
        "counts",
        "durationMs",
        "eventId",
        "name",
        "outcome",
        "requestId",
        "schema",
        "severity",
        "source",
        "time",
      ])
      expect(Object.keys(event!.agent!).sort()).toEqual(["inputHash", "tool"])
      expect(event!.actor).toEqual({
        kind: "agent",
        userId: USER,
        agentClient: AGENT,
        pin: PIN,
      })
      expect(event!.counts).toEqual({ rows: 2 })
      expect(event).toMatchObject({
        name: "agent.call",
        severity: "info",
        outcome: "ok",
        agent: { tool: "read" },
      })
      expect(event!.code).toBeUndefined()
      expect(event!.durationMs).toBeGreaterThanOrEqual(0)
      expect(JSON.stringify(h.events)).not.toContain(SENTINEL)
    }
  )

  // Р-Ж4-17: основа події — функція T3; агентська подія не будує власної
  it("the base of agent.call is the one of diagnosticEventBase", async () => {
    const h = harness()
    await h.entry.fetch(call("modern", "describe", describeInput))
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    const event = h.events[0]!
    const base = diagnosticEventBase({ requestId: event.requestId })
    expect(Object.keys(event)).toEqual(
      expect.arrayContaining(Object.keys(base))
    )
    expect(event).toMatchObject({ schema: 1, source: "server" })
  })

  // Р-Ж4-15: усередині області виклику T3 запис агентського входу йде в
  // буфер області й виходить пакетом разом з `runtime.call`; прямий приймач не кличеться
  it("inside a runtime call scope agent.call leaves with the packet of the call, not through the direct sink", async () => {
    const h = harness()
    const outer = fullSink()
    await inCall(
      outer,
      async () => {
        await h.entry.fetch(call("modern", "describe", describeInput))
        await new Promise((resolve) => setTimeout(resolve, 20))
        // запис ще в буфері області: ні зовнішній, ні прямий приймач нічого не бачили
        expect(outer).not.toHaveBeenCalled()
        expect(h.events).toEqual([])
      },
      { method: "read", fate: "outside" }
    )
    expect(h.events).toEqual([])
    expect(outer).toHaveBeenCalledTimes(1)
    expect(
      outer.mock.calls[0]![0].map(({ event }: DiagnosticRecord) => event.name)
    ).toEqual(["agent.call", "runtime.call"])
  })

  // Поле `actor` — лише коли проходить схему: `sub` не-UUID не йде в подію.
  it("actor leaves out a field that fails its schema", async () => {
    const h = harness()
    await h.entry.fetch(call("modern", "describe", describeInput))
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    expect(diagnosticEventSchema.safeParse(h.events[0]).success).toBe(true)
    expect(h.events[0]!.actor).toEqual({ kind: "agent", agentClient: AGENT })
  })

  // Р-Ж4-8, гілка 2: SDK відхилив форму виклику каталожного інструмента.
  for (const era of ERAS) {
    it(`${era}: a form-refused call to a catalog tool is catalog.invalid-input`, async () => {
      const h = harness()
      const response = await h.entry.fetch(call(era, "describe", 5))
      expect((await body(response)).error).toBeDefined()
      await vi.waitFor(() => expect(h.events).toHaveLength(1))
      const [event] = h.events
      expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
      expect(event).toMatchObject({
        severity: "info",
        outcome: "refused",
        code: "catalog.invalid-input",
        agent: { tool: "describe", inputHash: HMAC("5") },
      })
      // Числовий код JSON-RPC в подію не йде. Перед дефісом коду немає
      // шістнадцяткової цифри: інакше збіглася б група випадкового UUID події
      expect(JSON.stringify(event)).not.toMatch(/(?<![0-9a-f])-32\d{3}/)
      expect(h.calls).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(h.events).toHaveLength(1)
    })

    // Р-Ж4-8, гілка 1: ім'я поза каталогом — `<invalid>` і без тексту абонента.
    it.each([
      ["a non-string name", 42],
      ["a 200-character name", "a".repeat(200)],
      ["a name outside the grammar", `x${SENTINEL} y`],
    ])(`${era}: %s is logged as <invalid>`, async (_, name) => {
      const h = harness()
      await h.entry.fetch(
        rpc(era, "tools/call", { name, arguments: { value: SENTINEL } })
      )
      await vi.waitFor(() => expect(h.events).toHaveLength(1))
      expect(diagnosticEventSchema.safeParse(h.events[0]).success).toBe(true)
      expect(h.events[0]).toMatchObject({
        outcome: "refused",
        code: "catalog.unknown-tool",
        agent: { tool: "<invalid>" },
      })
      expect(JSON.stringify(h.events)).not.toContain(SENTINEL)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(h.events).toHaveLength(1)
    })

    // Р-Ж4-8, гілка 3: у відповіді немає помилки, а колбек не спрацював
    // (модерна нога відхиляє пакет цілим без відповіді на id).
    it(`${era}: a batch of a known and an unknown tool gives two events`, async () => {
      const h = harness()
      const single = (id: number, name: string) =>
        rpc(era, "tools/call", { name, arguments: describeInput })
          .json()
          .then((m: Record<string, unknown>) => ({ ...m, id }))
      const messages = [
        await single(1, "describe"),
        await single(2, "no-such-tool"),
      ]
      const headers = Object.fromEntries(
        [...rpc(era, "tools/call").headers].filter(
          ([k]) => k !== "mcp-method" && k !== "mcp-name"
        )
      )
      await h.entry.fetch(
        new Request(RESOURCE, {
          method: "POST",
          headers,
          body: JSON.stringify(messages),
        })
      )
      await vi.waitFor(() => expect(h.events).toHaveLength(2))
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(h.events).toHaveLength(2)
      for (const event of h.events)
        expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
      const of = (tool: string) => h.events.find((x) => x.agent?.tool === tool)
      expect(of("no-such-tool")).toBeUndefined()
      const unknown = h.events.find((x) => x.agent?.tool === "<invalid>")
      expect(unknown).toMatchObject({
        outcome: "refused",
        code: "catalog.unknown-tool",
      })
      const known = of("describe")!
      if (era === "legacy")
        expect(known).toMatchObject({ outcome: "ok", severity: "info" })
      else
        expect(known).toMatchObject({
          outcome: "failed",
          severity: "warn",
          code: "command.internal",
        })
    })
  }

  // SDK відхиляє ім'я поза каталогом до колбека інструмента; подія — однаково
  // одна (§5.4). `constructor` — ім'я з прототипу реєстру SDK.
  for (const era of ERAS)
    it.each(["no-such-tool", "constructor"])(
      `${era}: an unknown tool %s gives one catalog.unknown-tool event`,
      async (name) => {
        const h = harness({
          runtimeCatalog: scoped,
          token: good({ sub: USER, pin: PIN }),
        })
        await h.entry.fetch(call(era, name, { value: SENTINEL }))
        await vi.waitFor(() => expect(h.events).toHaveLength(1))
        const [event] = h.events
        expect(diagnosticEventSchema.safeParse(event).success).toBe(true)
        expect(Object.keys(event!).sort()).toEqual([
          "actor",
          "agent",
          "code",
          "durationMs",
          "eventId",
          "name",
          "outcome",
          "requestId",
          "schema",
          "severity",
          "source",
          "time",
        ])
        expect(event!.agent).toEqual({
          tool: "<invalid>",
          inputHash: HMAC(`{"value":"${SENTINEL}"}`),
        })
        expect(event).toMatchObject({
          outcome: "refused",
          code: "catalog.unknown-tool",
          actor: { kind: "agent", userId: USER, agentClient: AGENT, pin: PIN },
        })
        expect(event!.agent!.tool).toBe("<invalid>")
        expect(h.calls).toEqual([])
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(h.events).toHaveLength(1)
      }
    )

  // І6: текст помилки результату (message, detail) в запис не йде — лише код.
  it("an error result's message and detail never reach the record", async () => {
    const h = harness({
      call: async () =>
        ({
          code: "command.invalid",
          message: `bad ${SENTINEL}`,
          detail: { value: SENTINEL },
        }) as unknown as AgentToolResult,
    })
    const response = await h.entry.fetch(
      call("modern", "describe", describeInput)
    )
    // Передумова: текст справді йшов у відповідь агентові
    expect(JSON.stringify(await body(response))).toContain(SENTINEL)
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    expect(h.events[0]).toMatchObject({
      outcome: "refused",
      code: "command.invalid",
    })
    expect(Object.keys(h.events[0]!).sort()).toEqual([
      "actor",
      "agent",
      "code",
      "durationMs",
      "eventId",
      "name",
      "outcome",
      "requestId",
      "schema",
      "severity",
      "source",
      "time",
    ])
    expect(JSON.stringify(h.events)).not.toContain(SENTINEL)
  })

  it.each([
    ["command.forbidden", "refused", "info"],
    ["command.unavailable", "failed", "warn"],
    ["catalog.unknown-object", "refused", "info"],
  ] as const)(
    "code %s is outcome %s at %s",
    async (code, outcome, severity) => {
      const h = harness({
        call: async () =>
          ({ code, message: "m" }) as unknown as AgentToolResult,
      })
      await h.entry.fetch(call("modern", "describe", describeInput))
      await vi.waitFor(() => expect(h.events).toHaveLength(1))
      expect(h.events[0]).toMatchObject({ code, outcome, severity })
      expect(diagnosticEventSchema.safeParse(h.events[0]).success).toBe(true)
    }
  )

  it("rows counts a page and outcome ok", async () => {
    const h = harness()
    await h.entry.fetch(
      call("modern", "read", {
        query: { object: { kind: "Catalog", name: "Project" }, limit: 2 },
      })
    )
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    expect(h.events[0]).toMatchObject({ outcome: "ok", counts: { rows: 2 } })
    expect(h.events[0]!.code).toBeUndefined()
  })

  // Картка об'єкта несе власне поле `operations` — перелік дозволених дій.
  it("a describe of one object carries no counts", async () => {
    const h = harness()
    const { result } = await body(
      await h.entry.fetch(call("modern", "describe", describeInput))
    )
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    expect(result).toMatchObject({
      structuredContent: { data: { operations: expect.any(Array) } },
    })
    expect(h.events[0]).toMatchObject({ outcome: "ok" })
    expect(h.events[0]).not.toHaveProperty("counts")
  })

  // Елемент без рядка теж рахується: лічаться операції, а не рядки.
  it("rows counts the operations of a write", async () => {
    const operations = [
      {
        row: { ref: "a", version: 1 },
        previousVersion: null,
        writtenVersion: 1,
      },
      {
        row: { ref: "b", version: 1 },
        previousVersion: null,
        writtenVersion: 1,
      },
      { row: null, previousVersion: null, writtenVersion: null },
    ]
    const createProject = {
      action: "create",
      object: { kind: "Catalog", name: "Project" },
      values: { code: "A" },
    }
    const h = harness({
      call: async () => ({
        state: "done",
        data: { operations, changes: [], epoch: "e" },
      }),
    })
    await h.entry.fetch(
      call("modern", "write", { operations: [createProject] })
    )
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    expect(h.events[0]).toMatchObject({ outcome: "ok", counts: { rows: 3 } })
  })

  it("the input hash is keyed, not a plain SHA-256", async () => {
    const h = harness()
    const input = { object: { name: "Project", kind: "Catalog" } }
    await h.entry.fetch(call("modern", "describe", input))
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    const canonical = '{"object":{"kind":"Catalog","name":"Project"}}'
    const { inputHash } = h.events[0]!.agent!
    expect(inputHash).not.toBe(
      createHash("sha256").update(canonical).digest("hex")
    )
    expect(inputHash).toBe(HMAC(canonical))
  })

  it("the requestId of the event is the one of the response", async () => {
    const h = harness({ requestIdOf: () => "host-req-9" })
    const { result } = await body(
      await h.entry.fetch(call("modern", "describe", describeInput))
    )
    await vi.waitFor(() => expect(h.events).toHaveLength(1))
    expect(h.events[0]!.requestId).toBe("host-req-9")
    expect(result!._meta).toMatchObject({ "simetra/requestId": "host-req-9" })
  })

  // Без `diagnostics` вхід пише в типовий приймач T3: warn — рядок JSON.
  it("without diagnostics the default sink gets the event", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const h = harness({
        defaultSink: true,
        call: async () =>
          ({
            code: "command.unavailable",
            message: "m",
          }) as unknown as AgentToolResult,
      })
      await h.entry.fetch(call("modern", "describe", describeInput))
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
      expect(JSON.parse(spy.mock.calls[0]![0] as string)).toMatchObject({
        name: "agent.call",
        outcome: "failed",
      })
    } finally {
      spy.mockRestore()
    }
  })

  it("no event for 401, initialize and tools/list", async () => {
    const denied = harness({ token: null })
    await denied.entry.fetch(call("modern", "describe", {}))
    const h = harness()
    await h.entry.fetch(
      rpc("legacy", "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      })
    )
    await h.entry.fetch(rpc("modern", "tools/list"))
    await new Promise((r) => setTimeout(r, 10))
    expect([...denied.events, ...h.events]).toEqual([])
  })

  it.each([
    [
      "throws",
      () => {
        throw new Error("sink down")
      },
    ],
    ["rejects", () => Promise.reject(new Error("sink down"))],
  ])("a sink that %s does not break the call", async (_, sink) => {
    const h = harness({ diagnostics: sink })
    const response = await h.entry.fetch(
      call("modern", "describe", describeInput)
    )
    expect(response.status).toBe(200)
    const { result } = await body(response)
    expect(result!.isError).toBeUndefined()
  })
})

describe("PRM", () => {
  it("publishes the resource and the authorization server", async () => {
    const h = harness()
    expect(h.entry.paths).toEqual({
      mcp: "/mcp",
      protectedResourceMetadata: "/.well-known/oauth-protected-resource/mcp",
    })
    const response = await h.entry.fetch(new Request(PRM_URL))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      resource: RESOURCE,
      authorization_servers: [APP],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"],
    })
    expect(h.port).not.toHaveBeenCalled()
  })
})

describe("creation", () => {
  // Р-F4-4: прапорець — від видів скоупу проєкту, не від об'єктів каталогу.
  it("the pin rule reads the catalog flag of the project's scope kinds", () => {
    const marked = (catalog: RuntimeCatalog) =>
      catalog.objects.some(
        (o) => o.scopeKindId !== undefined || o.rights?.root !== undefined
      )
    expect(scoped.scopeKinds).toBe(true)
    expect(unscoped.scopeKinds).toBe(false)
    expect(marked(unscoped)).toBe(false)
    // Передумова відмови в таблиці вище: жоден об'єкт не несе ознаки виду
    expect(marked(kindOnly)).toBe(false)
    expect(kindOnly.scopeKinds).toBe(true)
  })
})
