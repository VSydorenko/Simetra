// Події `host.*` місць шаблону, яким не вистачає окремого файлу тесту: пул
// Better Auth, ефемерні ключі, відкликання гранту агента. Журнал — процесу
// (`journal()`), рядки читаються з `process.stdout.write`.
import type { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { agentOauthKeyEnv } from "./agent-oauth-keys"
import { useJournalCapture } from "./journal-capture"

// Слухачі пулу — поза екземпляром, як у `runtime.test.ts`
const listeners = vi.hoisted(() => ({
  all: [] as { event: string; listener: (error: Error) => void }[],
}))
vi.mock("pg", () => ({
  Pool: class {
    on(event: string, listener: (error: Error) => void) {
      listeners.all.push({ event, listener })
    }
  },
}))

const journal = useJournalCapture({ SIMETRA_JOURNAL_FULL: "1" })

describe("host.auth-pool", () => {
  it("journals the idle-client error of the Better Auth pool", async () => {
    vi.stubEnv("SIMETRA_AUTH_DATABASE_URL", "postgres://a@h/db")
    listeners.all.length = 0
    const { getAuthPool } = await import("../src/server/auth-db")
    getAuthPool()
    const [entry] = listeners.all.filter((l) => l.event === "error")
    expect(entry).toBeDefined()
    entry!.listener(new Error("auth connection terminated"))
    expect(journal.named("host.auth-pool")).toMatchObject([
      {
        SeverityText: "ERROR",
        Attributes: { "cause.message": "auth connection terminated" },
      },
    ])
  })
})

describe("host.agent-oauth-ephemeral-keys", () => {
  it("warns once per process and carries no key material", async () => {
    const { providerKeys } = await import("../src/server/agent-oauth/keys")
    const first = providerKeys(undefined)
    providerKeys(undefined)
    expect(journal.named("host.agent-oauth-ephemeral-keys")).toMatchObject([
      { SeverityText: "WARN" },
    ])
    expect(JSON.stringify(journal.lines)).not.toContain(first.cookieKeys[0])
  })

  it("is silent with keys from the environment", async () => {
    const env = await agentOauthKeyEnv()
    const { providerKeys } = await import("../src/server/agent-oauth/keys")
    providerKeys({
      cookieKeys: JSON.parse(env.cookieKeys) as string[],
      signingKey: JSON.parse(env.signingKey),
    })
    expect(journal.named("host.agent-oauth-ephemeral-keys")).toEqual([])
  })
})

describe("host.agent-oauth-revoke", () => {
  it("journals a failure to mark a revoked grant", async () => {
    const env = await agentOauthKeyEnv()
    const { createAgentOauthProvider } =
      await import("../src/server/agent-oauth/provider")
    const provider = createAgentOauthProvider({
      origin: "https://app.test",
      pool: {
        query: () => Promise.reject(new Error("grants table down")),
      } as never,
      keys: {
        cookieKeys: JSON.parse(env.cookieKeys) as string[],
        signingKey: JSON.parse(env.signingKey),
      },
      adapter: (() => ({})) as never,
    })
    ;(provider as unknown as EventEmitter).emit("grant.revoked", {}, "grant-1")
    await vi.waitFor(() =>
      expect(journal.named("host.agent-oauth-revoke")).toHaveLength(1)
    )
    expect(journal.named("host.agent-oauth-revoke")).toMatchObject([
      {
        SeverityText: "ERROR",
        Attributes: { "cause.message": "grants table down" },
      },
    ])
  })
})

describe("host.oauth-link-refused", () => {
  it("journals the provider id only when the link guard refuses", async () => {
    const { authOptions } = await import("../src/server/auth")
    const options = authOptions(
      {} as never,
      "http://localhost:3000",
      "secret",
      { signUp: "closed", password: false, emailCode: false, providers: [] },
      undefined
    )
    const result = await options.user.validateUserInfo(
      {
        user: {
          id: "user-1",
          email: "someone@example.test",
          emailVerified: true,
        },
        source: {
          action: "link-account",
          method: "oauth",
          oauth: { providerId: "google" },
        },
      },
      {
        context: {
          internalAdapter: {
            findAccounts: () => Promise.resolve([{ providerId: "google" }]),
          },
        },
        request: new Request("http://localhost:3000/api/auth/callback/google", {
          headers: { "x-simetra-request-id": "req-link-1" },
        }),
      } as never
    )
    expect(result?.error).toBe("oauth_provider_already_linked")
    expect(journal.named("host.oauth-link-refused")).toMatchObject([
      {
        SeverityText: "WARN",
        Attributes: {
          "attributes.provider_id": "google",
          requestId: "req-link-1",
        },
      },
    ])
    expect(JSON.stringify(journal.lines)).not.toContain("example.test")
  })
})
