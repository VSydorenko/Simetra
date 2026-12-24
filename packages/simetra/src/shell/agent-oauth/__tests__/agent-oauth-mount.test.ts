import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import type { AgentOauthOptions } from "../contract"
import { agentOauthOver } from "../core"
import { withAgentOauth } from "../mount"
import { isAgentOauthPath } from "../paths"
import { createAgentOauthProvider } from "../provider"
import { guardedFetch } from "../request-guard"
import { fullSink, testKeys } from "./support"

const ORIGIN = "https://app.test"
const RESOURCE = `${ORIGIN}/mcp`

describe("agent authorization server paths", () => {
  it.each([
    "/.well-known/oauth-authorization-server",
    "/authorize",
    "/authorize/abc-_1",
    "/token",
    "/revoke",
    "/jwks",
  ])("%s goes to the library", (path) => {
    expect(isAgentOauthPath(path)).toBe(true)
  })

  it.each(["/", "/tokens", "/authorize/a/b", "/api/auth/token", "/mcp"])(
    "%s stays with Start",
    (path) => {
      expect(isAgentOauthPath(path)).toBe(false)
    }
  )
})

/**
 * Захист ядра (`core`, тіло `AgentOauth.fetch`) над підставним обробником
 * бібліотеки, який рахує бачені запити, і маршрутизація (`fetch`) над ним.
 * Захист кличеться напряму: він мусить діяти й без `withAgentOauth`.
 */
function stub() {
  const seen: Request[] = []
  let loads = 0
  const inner = vi.fn(async (_r: Request, tag: string) => new Response(tag))
  const core = guardedFetch(ORIGIN, async (request) => {
    seen.push(request)
    return new Response("library")
  })
  const fetch = withAgentOauth(inner, async () => {
    loads++
    return { fetch: core }
  })
  return { core, fetch, inner, seen, loads: () => loads }
}

const tokenRequest = (form: string, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: form,
  })

describe("withAgentOauth", () => {
  it("passes other paths to Start with their extra arguments, without loading the library", async () => {
    const s = stub()
    const response = await s.fetch(new Request(`${ORIGIN}/x`), "ctx")
    expect(await response.text()).toBe("ctx")
    expect(s.inner).toHaveBeenCalledOnce()
    expect(s.loads()).toBe(0)
  })

  describe.each(["authorization_code", "refresh_token"])(
    "/token resource pre-check for %s (Р-F4-7)",
    (grantType) => {
      const base = `grant_type=${grantType}&client_id=c&code=x&refresh_token=y`

      it.each([
        [
          "a foreign resource",
          `&resource=${encodeURIComponent("https://evil.test/mcp")}`,
        ],
        [
          "a resource of another path",
          `&resource=${encodeURIComponent(`${ORIGIN}/other`)}`,
        ],
        [
          "a repeated resource",
          `&resource=${encodeURIComponent(RESOURCE)}&resource=${encodeURIComponent(RESOURCE)}`,
        ],
      ])("refuses %s without calling the library", async (_n, extra) => {
        const s = stub()
        const response = await s.core(tokenRequest(base + extra))
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ error: "invalid_target" })
        expect(s.seen).toHaveLength(0)
      })

      it.each([
        ["the canonical resource", `&resource=${encodeURIComponent(RESOURCE)}`],
        ["no resource", ""],
      ])("passes %s to the library with the body intact", async (_n, extra) => {
        const s = stub()
        const response = await s.core(tokenRequest(base + extra))
        expect(await response.text()).toBe("library")
        expect(await s.seen[0]!.text()).toBe(base + extra)
      })
    }
  )

  it("leaves other grant types to the library", async () => {
    const s = stub()
    await s.core(
      tokenRequest(
        `grant_type=client_credentials&resource=${encodeURIComponent("https://evil.test/")}`
      )
    )
    expect(s.seen).toHaveLength(1)
  })

  it("pins the request to the app origin: host and forwarded headers are its own", async () => {
    const s = stub()
    await s.core(
      new Request(`http://evil.test/authorize?x=1`, {
        headers: {
          host: "evil.test",
          "x-forwarded-host": "evil.test",
          "x-forwarded-proto": "http",
          "x-forwarded-for": "6.6.6.6",
          forwarded: "host=evil.test",
          "x-simetra-client-ip": "10.0.0.7",
        },
      })
    )
    const seen = s.seen[0]!
    expect(seen.url).toBe(`${ORIGIN}/authorize?x=1`)
    expect(seen.headers.get("host")).toBe("app.test")
    expect(seen.headers.get("x-forwarded-proto")).toBe("https")
    // Адреси клієнта ядро не читає (Р-1308-3): її не бачить і бібліотека
    expect(seen.headers.get("x-forwarded-for")).toBeNull()
    expect(seen.headers.get("x-simetra-client-ip")).toBeNull()
    expect(seen.headers.get("x-forwarded-host")).toBeNull()
    expect(seen.headers.get("forwarded")).toBeNull()
  })

  // Окремо від випадку вище: лише `X-Forwarded-For`, без заголовка entry
  it("drops a client x-forwarded-for when the entry gave no address", async () => {
    const s = stub()
    await s.core(
      new Request(`${ORIGIN}/authorize`, {
        headers: { "x-forwarded-for": "6.6.6.6" },
      })
    )
    expect(s.seen[0]!.headers.get("x-forwarded-for")).toBeNull()
  })

  // Маршрутизатор бібліотеки прийняв би ці шляхи як `/token`, повз перевірку
  // `resource` (Р-1308-12)
  it.each(["/token/", "/TOKEN", "/Token", "/authorize/a/b", "/mcp", "/"])(
    "%s is 404 in the core, without calling the library",
    async (path) => {
      const s = stub()
      const response = await s.core(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "grant_type=refresh_token&refresh_token=y&resource=https://evil.test/",
        })
      )
      expect(response.status).toBe(404)
      expect(s.seen).toHaveLength(0)
    }
  )

  it("loads the core once and hands it the request as it came", async () => {
    const handed: Request[] = []
    const load = vi.fn(async () => ({
      fetch: async (request: Request) => {
        handed.push(request)
        return new Response("core")
      },
    }))
    const fetch = withAgentOauth(async () => new Response("start"), load)
    const request = new Request(`${ORIGIN}/jwks`)
    expect(await (await fetch(request)).text()).toBe("core")
    await fetch(new Request(`${ORIGIN}/token`, { method: "POST" }))
    expect(load).toHaveBeenCalledOnce()
    expect(handed[0]).toBe(request)
    expect(handed).toHaveLength(2)
  })

  it("does not cache a failed load: the next request tries again", async () => {
    const load = vi
      .fn<() => Promise<{ fetch: (r: Request) => Promise<Response> }>>()
      .mockRejectedValueOnce(new Error("pool down"))
      .mockResolvedValueOnce({ fetch: async () => new Response("core") })
    const fetch = withAgentOauth(async () => new Response("start"), load)
    const jwks = () => new Request(`${ORIGIN}/jwks`)
    await expect(fetch(jwks())).rejects.toThrow("pool down")
    expect(await (await fetch(jwks())).text()).toBe("core")
  })
})

// Без бази: адаптер нічого не зберігає й нічого не знаходить (сховище
// Postgres — у DB-тестах)
const emptyAdapter = () => ({
  upsert: async () => {},
  find: async () => undefined,
  findByUid: async () => undefined,
  findByUserCode: async () => undefined,
  consume: async () => {},
  destroy: async () => {},
  revokeByGrantId: async () => {},
})

const claudeAi = readFileSync(
  new URL("./fixtures/cimd/claude-ai.json", import.meta.url),
  "utf8"
)

/** `AgentOauth.fetch` над справжньою бібліотекою, складений як у робочому процесі. */
function realMount(origin: string) {
  const options: AgentOauthOptions = {
    origin,
    pool: {} as never,
    keys: testKeys(),
    verifySession: async () => null,
    diagnostics: fullSink(),
  }
  const provider = createAgentOauthProvider({
    origin,
    pool: options.pool,
    keys: options.keys,
    diagnostics: fullSink(),
    adapter: emptyAdapter as never,
    fetch: (async () =>
      new Response(claudeAi, {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch,
  })
  return agentOauthOver(provider, options).fetch
}

describe("host pinning over the real library (architect ruling)", () => {
  it.each([
    ["no Host", {}],
    ["a foreign Host", { host: "evil.test" }],
    [
      "forged forwarded headers",
      {
        "x-forwarded-host": "evil.test",
        "x-forwarded-proto": "http",
        forwarded: "host=evil.test;proto=http",
      },
    ],
  ])(
    "discovery endpoints stay on the app origin with %s",
    async (_n, headers) => {
      const fetch = realMount(ORIGIN)
      const response = await fetch(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server`, {
          headers,
        })
      )
      const body = (await response.json()) as Record<string, string>
      expect(body.issuer).toBe(ORIGIN)
      for (const key of [
        "authorization_endpoint",
        "token_endpoint",
        "revocation_endpoint",
        "jwks_uri",
      ])
        expect(
          body[key]!.startsWith(`${ORIGIN}/`),
          `${key}: ${body[key]}`
        ).toBe(true)
    }
  )

  const authorize = (origin: string) =>
    new Request(
      `${origin}/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_challenge: "x".repeat(43),
        code_challenge_method: "S256",
        scope: "mcp",
        resource: `${origin}/mcp`,
      })}`,
      { redirect: "manual", headers: { "x-forwarded-proto": "http" } }
    )

  it("interaction cookies carry Secure on an https origin and the interaction page path", async () => {
    const fetch = realMount(ORIGIN)
    const response = await fetch(authorize(ORIGIN))
    expect(response.status).toBe(303)
    const uid = /^\/agent\/connect\/([\w-]+)$/.exec(
      response.headers.get("location") ?? ""
    )?.[1]
    expect(uid).toBeDefined()
    const cookies = response.headers.getSetCookie()
    expect(cookies.length).toBeGreaterThan(0)
    for (const cookie of cookies) expect(cookie).toMatch(/;\s*secure/i)
    expect(cookies.find((c) => c.startsWith("_interaction="))).toContain(
      `path=/agent/connect/${uid}`
    )
  })

  it("interaction cookies are not Secure on an http origin (local development)", async () => {
    const fetch = realMount("http://localhost:3000")
    const response = await fetch(authorize("http://localhost:3000"))
    expect(response.status).toBe(303)
    for (const cookie of response.headers.getSetCookie())
      expect(cookie).not.toMatch(/;\s*secure/i)
  })

  it("the core over the real library refuses a path its router would accept", async () => {
    const fetch = realMount(ORIGIN)
    // Контроль: точний шлях до бібліотеки доходить
    expect((await fetch(new Request(`${ORIGIN}/jwks`))).status).toBe(200)
    for (const path of ["/JWKS", "/jwks/"])
      expect((await fetch(new Request(`${ORIGIN}${path}`))).status, path).toBe(
        404
      )
  })
})
