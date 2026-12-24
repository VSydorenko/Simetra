import type { EventEmitter } from "node:events"
import type { Pool } from "pg"
import { createMcpEntry, type McpEntryOptions } from "simetra/shell/mcp"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createAgentOauth,
  type AgentOauthOptions,
  type AgentOauthPool,
} from "../index"
import { AGENT_MCP_PATH, AGENT_PRM_PATH } from "../paths"
import { createAgentOauthProvider } from "../provider"
import { SWEEP_EVERY_MS } from "../store"
import { eventsNamed, fullSink, testKeys } from "./support"

const ORIGIN = "https://app.test"

// Перевірка типу, не виконання: `pg.Pool` host-а підходить без приведення
export const fitsPgPool = (pool: Pool): AgentOauthPool => pool

/** Пул, чиї запити падають: ядро має стартувати й без бази. */
const downPool = () => {
  const query = vi.fn(() => Promise.reject(new Error("grants table down")))
  const pool: AgentOauthPool = {
    query,
    connect: () => Promise.reject(new Error("no connection")),
  }
  return { pool, query }
}

const options = (over: Partial<AgentOauthOptions> = {}): AgentOauthOptions => ({
  origin: ORIGIN,
  pool: downPool().pool,
  keys: testKeys(),
  verifySession: async () => null,
  diagnostics: fullSink(),
  ...over,
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe("MCP entry paths", () => {
  it("the light path constants are the paths the adapter serves", () => {
    const entry = createMcpEntry({
      // Шляхи виводяться лише з `resource`; каталог тут порожній
      catalog: { tools: [] },
      runtimeCatalog: { scopeKinds: false },
      resource: `${ORIGIN}/mcp`,
      authorizationServer: ORIGIN,
      verifyAgentToken: async () => null,
      appOrigin: ORIGIN,
      inputHashKey: new Uint8Array(32).fill(1),
    } as unknown as McpEntryOptions)
    expect(entry.paths).toEqual({
      mcp: AGENT_MCP_PATH,
      protectedResourceMetadata: AGENT_PRM_PATH,
    })
    expect(AGENT_PRM_PATH).toBe("/.well-known/oauth-protected-resource/mcp")
  })
})

describe("host.agent-oauth-revoke", () => {
  it("journals a failure to mark a revoked grant", async () => {
    const sink = fullSink()
    const provider = createAgentOauthProvider({
      origin: ORIGIN,
      pool: downPool().pool,
      keys: testKeys(),
      diagnostics: sink,
      adapter: (() => ({})) as never,
    })
    ;(provider as unknown as EventEmitter).emit("grant.revoked", {}, "grant-1")
    await vi.waitFor(() =>
      expect(eventsNamed(sink, "host.agent-oauth-revoke")).toHaveLength(1)
    )
    expect(eventsNamed(sink, "host.agent-oauth-revoke")).toMatchObject([
      { event: { severity: "error" }, cause: { message: "grants table down" } },
    ])
  })
})

describe("createAgentOauth", () => {
  it("refuses to start in production without keys", async () => {
    vi.stubEnv("NODE_ENV", "production")
    await expect(
      createAgentOauth(options({ keys: undefined }))
    ).rejects.toThrow(
      "SIMETRA_AGENT_OAUTH_COOKIE_KEYS and SIMETRA_AGENT_OAUTH_SIGNING_KEY are required in production"
    )
    // Контроль: з ключами той самий старт проходить
    await expect(createAgentOauth(options())).resolves.toBeDefined()
  })

  it("serves its paths pinned to the origin and starts the sweep timer", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const { pool, query } = downPool()
    const sink = fullSink()
    const core = await createAgentOauth(options({ pool, diagnostics: sink }))
    const discovery = await core.fetch(
      new Request("http://evil.test/.well-known/oauth-authorization-server", {
        headers: { "x-forwarded-host": "evil.test" },
      })
    )
    expect(await discovery.json()).toMatchObject({
      issuer: ORIGIN,
      token_endpoint: `${ORIGIN}/token`,
    })
    expect((await core.fetch(new Request(`${ORIGIN}/mcp`))).status).toBe(404)
    expect(core.inputHashKey().byteLength).toBe(32)
    expect(query).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SWEEP_EVERY_MS)
    expect(query).toHaveBeenCalled()
    expect(eventsNamed(sink, "host.agent-oauth-sweep")).toHaveLength(1)
  })

  it("calls verifySession on the object of the host", async () => {
    const pool: AgentOauthPool = {
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: () => Promise.reject(new Error("no connection")),
    }
    // Контракт оголошує метод: host може читати свій стан через `this`
    const host = {
      ...options({ pool }),
      user: "user-1",
      async verifySession(this: { user: string }) {
        return { sub: this.user, is_anonymous: false }
      },
    }
    const core = await createAgentOauth(host)
    const list = await core
      .interaction({ requiresTenant: false })
      .listAgentGrants(new Request(`${ORIGIN}/`))
    expect(list).toEqual({ ok: true, value: [] })
  })
})
