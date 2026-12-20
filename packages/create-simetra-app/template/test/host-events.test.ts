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
