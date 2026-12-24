// Події `host.*` місць шаблону, яким не вистачає окремого файлу тесту: пул
// Better Auth, подія ядра сервера авторизації, відмова зв'язування. Журнал — процесу
// (`journal()`), рядки читаються з `process.stdout.write`.
import { describe, expect, it, vi } from "vitest"
import { stubAgentOauthKeys } from "./agent-oauth-keys"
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

// Самі події судять тести пакета; тут — що приймач ядра є журналом процесу
describe("host.agent-oauth-ephemeral-keys", () => {
  it("reaches the process journal from the core of the package", async () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", "https://app.test")
    vi.stubEnv("SIMETRA_AUTH_DATABASE_URL", "postgres://a@h/db")
    vi.stubEnv("SIMETRA_AGENT_OAUTH_COOKIE_KEYS", undefined)
    vi.stubEnv("SIMETRA_AGENT_OAUTH_SIGNING_KEY", undefined)
    // Таймер прибирання: підмінений пул запитів не виконує
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      const { agentOauth } = await import("../src/server/agent-oauth")
      await agentOauth()
      expect(journal.named("host.agent-oauth-ephemeral-keys")).toMatchObject([
        { SeverityText: "WARN" },
      ])
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })

  // Ключі середовища, які зв'язування не передало б ядру, дали б у розробці
  // мовчазну підміну ключами процесу
  it("is silent with keys from the environment", async () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", "https://app.test")
    vi.stubEnv("SIMETRA_AUTH_DATABASE_URL", "postgres://a@h/db")
    await stubAgentOauthKeys()
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      const { agentOauth } = await import("../src/server/agent-oauth")
      // Ефемерні ключі ядро бере вже на старті, тож подія була б тут
      await agentOauth()
      expect(journal.named("host.agent-oauth-ephemeral-keys")).toEqual([])
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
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
