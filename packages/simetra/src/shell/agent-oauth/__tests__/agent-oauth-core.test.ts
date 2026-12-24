import type { EventEmitter } from "node:events"
import type { Pool } from "pg"
import { createMcpEntry, type McpEntryOptions } from "simetra/shell/mcp"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createAgentOauth,
  type AgentOauthKeys,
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

  // Відмова старту (Р-1308-14): ні таймера, ні події ключів процесу, яку
  // лишило б створення `Provider`, ні запиту до бази
  async function startRefusal(over: Partial<AgentOauthOptions>) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const { pool, query } = downPool()
    const sink = fullSink()
    const error = await createAgentOauth(
      options({ pool, diagnostics: sink, ...over })
    ).then(
      () => new Error("started"),
      (e: unknown) => e as Error
    )
    expect(vi.getTimerCount()).toBe(0)
    expect(sink).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    return error.message
  }

  it.each([
    ["a trailing slash", "https://app.test/"],
    ["a path", "https://app.test/app"],
    ["a default port", "https://app.test:443"],
    ["an upper-case host", "https://App.test"],
    ["user info", "https://user:pass@app.test"],
    ["no scheme", "app.test"],
    ["an opaque origin", "null"],
    ["an empty string", ""],
    ["no value", undefined as unknown as string],
  ])("refuses to start with an origin that has %s", async (_n, origin) => {
    expect(await startRefusal({ origin, keys: undefined })).toContain(
      "(agent-oauth.origin-invalid)"
    )
  })

  it.each<[string, (keys: AgentOauthKeys) => unknown, string]>([
    [
      "no cookie keys",
      (keys) => ({ ...keys, cookieKeys: [] }),
      "keys.cookieKeys",
    ],
    [
      "a short cookie key",
      (keys) => ({ ...keys, cookieKeys: [...keys.cookieKeys, "short"] }),
      "keys.cookieKeys",
    ],
    [
      "a list of cookie keys with a hole",
      (keys) => ({ ...keys, cookieKeys: new Array(1) }),
      "keys.cookieKeys",
    ],
    [
      "a public signing key",
      (keys) => ({
        ...keys,
        signingKey: { ...keys.signingKey, d: undefined },
      }),
      "keys.signingKey",
    ],
    [
      "a signing key whose x is of another key",
      (keys) => ({
        ...keys,
        signingKey: { ...keys.signingKey, x: testKeys().signingKey.x },
      }),
      "keys.signingKey",
    ],
    ["null for keys", () => null, "keys.cookieKeys"],
  ])("refuses to start with %s", async (_n, broken, field) => {
    const message = await startRefusal({
      keys: broken(testKeys()) as AgentOauthKeys,
    })
    expect(message).toContain(field)
    expect(message).toContain("(agent-oauth.keys-invalid)")
  })

  it("names no key value in the refusal", async () => {
    const good = testKeys()
    const cookie = "cookie-key-of-31-characters-abc"
    expect(cookie).toHaveLength(31)
    const short = await startRefusal({
      keys: { ...good, cookieKeys: [cookie] },
    })
    expect(short).toContain("(agent-oauth.keys-invalid)")
    expect(short).not.toContain(cookie)
    const { x } = testKeys().signingKey
    const mismatch = await startRefusal({
      keys: { ...good, signingKey: { ...good.signingKey, x } },
    })
    expect(mismatch).toContain("(agent-oauth.keys-invalid)")
    expect(mismatch).not.toContain(good.signingKey.d)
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
