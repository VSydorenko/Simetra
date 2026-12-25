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
import { checkedTenants } from "../interaction"
import { agentInputHashKey } from "../keys"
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

/** Пул без рядків: видно, з якими параметрами ядро питає базу. */
const emptyPool = () => {
  const query = vi.fn<AgentOauthPool["query"]>(async () => ({
    rows: [],
    rowCount: 0,
  }))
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

describe("the list of the tenants function", () => {
  const id = "0b9f6c1e-6d0f-4b7a-9d55-3f1f6a2c8e10"

  it("keeps only id and label", () => {
    expect(checkedTenants([{ id, label: "", extra: 1 }])).toEqual([
      { id, label: "" },
    ])
    expect(checkedTenants([])).toEqual([])
  })

  it("returns the values it checked, not a second read of them", () => {
    const ids = [id, "not-a-uuid"]
    const labels = ["T", 7]
    const item = {
      get id() {
        return ids.shift()
      },
      get label() {
        return labels.shift()
      },
    }
    expect(checkedTenants([item])).toEqual([{ id, label: "T" }])
  })

  it.each([
    ["not a list", undefined],
    ["null", null],
    ["an object", { id, label: "T" }],
    ["a missing item", new Array(1)],
    ["a null item", [null]],
    ["no id", [{ label: "T" }]],
    ["an id that is not a UUID", [{ id: "secret-7", label: "T" }]],
    ["no label", [{ id }]],
    [
      "a bad item after a good one",
      [
        { id, label: "T" },
        { id, label: 7 },
      ],
    ],
  ])("refuses %s without its values", (_name, list) => {
    let message = ""
    try {
      checkedTenants(list)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/\(agent-oauth\.tenant-list-invalid\)$/)
    expect(message).not.toContain("secret-7")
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
  // Host без типів чи з приведенням: у контракті відсутніх ключів немає
  const noKeys = undefined as unknown as AgentOauthKeys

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

  // Production визначає лише host (Р-1358-1): ядро не вгадує його з `NODE_ENV`
  const NODE_ENVS = [undefined, "development", "production"]

  it.each(NODE_ENVS)(
    "refuses to start without keys under NODE_ENV %s",
    async (nodeEnv) => {
      vi.stubEnv("NODE_ENV", nodeEnv)
      const message = await startRefusal({ keys: noKeys })
      expect(message).toContain(
        "SIMETRA_AGENT_OAUTH_COOKIE_KEYS and SIMETRA_AGENT_OAUTH_SIGNING_KEY are required in production"
      )
      expect(message).toContain("(agent-oauth.keys-required)")
    }
  )

  // Ключі процесу — стан модуля: випадок бере свіжий екземпляр ядра
  it.each(NODE_ENVS)(
    "makes keys of the process once when the host allows it, under NODE_ENV %s",
    async (nodeEnv) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
      vi.stubEnv("NODE_ENV", nodeEnv)
      vi.resetModules()
      const fresh = await import("../index")
      const sink = fullSink()
      const start = () =>
        fresh.createAgentOauth(options({ keys: "process", diagnostics: sink }))
      const first = await start()
      const second = await start()
      expect(first.inputHashKey()).toEqual(second.inputHashKey())
      expect(eventsNamed(sink, "host.agent-oauth-ephemeral-keys")).toHaveLength(
        1
      )
      const jwks = await first.fetch(new Request(`${ORIGIN}/jwks`))
      expect(await jwks.json()).toMatchObject({
        keys: [{ kty: "OKP", crv: "Ed25519" }],
      })
    }
  )

  // Свіжий екземпляр: ключі, які лишив інший випадок, сховали б подію
  it("makes no keys of the process when the start is refused", async () => {
    vi.resetModules()
    expect(
      await startRefusal({ origin: "https://app.test/", keys: "process" })
    ).toContain("(agent-oauth.origin-invalid)")
  })

  it("reports no keys of the process when the host gave its own", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    vi.resetModules()
    const fresh = await import("../index")
    const sink = fullSink()
    await fresh.createAgentOauth(options({ diagnostics: sink }))
    expect(sink).not.toHaveBeenCalled()
  })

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
    expect(await startRefusal({ origin, keys: noKeys })).toContain(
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
    ["another string for keys", () => "Process", "keys.cookieKeys"],
    ["true for keys", () => true, "keys.cookieKeys"],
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

  // Ключ хешу входу мусить іти від ключів host-а: сталий ключ дав би хеші,
  // які може перебрати кожен, хто читає журнал
  it("derives the input hash key from the keys of the host", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const keys = testKeys()
    const core = await createAgentOauth(options({ keys }))
    expect(core.inputHashKey()).toEqual(agentInputHashKey(keys))
  })

  // Лише літерал `null` — застосунок без видів скоупу: пропущена опція не
  // має тихо вимкнути вибір тенанта
  it.each([[undefined], [false], [[]], [{}], ["null"]])(
    "interaction refuses tenants %j",
    async (tenants) => {
      const core = await createAgentOauth(options())
      expect(() => core.interaction({ tenants } as never)).toThrow(
        /\(agent-oauth\.tenants-invalid\)$/
      )
    }
  )

  it("calls verifySession on the object of the host", async () => {
    const { pool, query } = emptyPool()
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
      .interaction({ tenants: null })
      .listAgentGrants(new Request(`${ORIGIN}/`))
    expect(list).toEqual({ ok: true, value: [] })
    // Особа, що дійшла до запиту: втрачений `this` дав би іншу
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.any(String), [
      "user-1",
      expect.any(Date),
    ])
  })

  it.each([
    ["no sub", { is_anonymous: false }],
    ["a sub that is not a string", { sub: 7, is_anonymous: false }],
  ])(
    "a session with %s is no user: 401 before a query",
    async (_name, claims) => {
      const { pool, query } = emptyPool()
      const core = await createAgentOauth(
        options({ pool, verifySession: async () => claims as never })
      )
      const api = core.interaction({ tenants: null })
      const request = new Request(`${ORIGIN}/`, {
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
      })
      for (const out of [
        await api.listAgentGrants(request),
        await api.revokeAgentGrant(request, "grant-1"),
      ]) {
        if (out.ok) throw new Error("the session was taken for a user")
        expect(out.response.status).toBe(401)
        expect(await out.response.json()).toEqual({ error: "sign_in_required" })
      }
      expect(query).not.toHaveBeenCalled()
    }
  )
})
