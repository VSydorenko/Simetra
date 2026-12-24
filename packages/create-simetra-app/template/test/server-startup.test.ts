import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { stubAgentOauthKeys } from "./agent-oauth-keys"
import { useJournalCapture } from "./journal-capture"
import { generateKey, mismatchedKey } from "./signal-keys"

vi.mock("@tanstack/react-start/server", () => ({
  createServerEntry: (entry: unknown) => entry,
  createStartHandler: () => () => new Response("unused"),
  defaultStreamHandler: () => undefined,
}))
vi.mock("../src/server/runtime", () => ({ serverHash: "hash" }))

const journal = useJournalCapture()

beforeEach(async () => {
  vi.resetModules()
  await stubAgentOauthKeys()
  vi.stubEnv("SIMETRA_APP_ORIGIN", "https://app.test")
  vi.stubEnv("BETTER_AUTH_SECRET", "s3cret")
  vi.stubEnv("NODE_ENV", "production")
})
afterEach(() => vi.unstubAllEnvs())

describe("server entry startup (spec 4.1)", () => {
  it("imports with a valid environment", async () => {
    await expect(import("../src/server")).resolves.toBeDefined()
  })

  it("refuses to start on an invalid SIMETRA_JOURNAL_LEVEL", async () => {
    vi.stubEnv("SIMETRA_JOURNAL_LEVEL", "verbose")
    await expect(import("../src/server")).rejects.toThrow(
      /journal\.level-invalid/
    )
  })

  it("creates the journal at import: journal.full-mode is emitted before any event", async () => {
    vi.stubEnv("SIMETRA_JOURNAL_FULL", "1")
    await import("../src/server")
    expect(journal.lines.map((line) => line.EventName)).toEqual([
      "journal.full-mode",
    ])
  })

  it("refuses to start on a non-canonical SIMETRA_APP_ORIGIN", async () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", "https://app.test/")
    await expect(import("../src/server")).rejects.toThrow(/SIMETRA_APP_ORIGIN/)
  })

  it("refuses to start without SIMETRA_APP_ORIGIN", async () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", undefined)
    await expect(import("../src/server")).rejects.toThrow(/SIMETRA_APP_ORIGIN/)
  })

  it("refuses to start in production without BETTER_AUTH_SECRET", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", undefined)
    await expect(import("../src/server")).rejects.toThrow(/BETTER_AUTH_SECRET/)
  })

  // Р-F4-1: без ключів сервера авторизації production не стартує, навіть коли
  // решта оточення правильна
  it("refuses to start in production without the agent authorization server keys", async () => {
    vi.stubEnv("SIMETRA_AGENT_OAUTH_COOKIE_KEYS", undefined)
    vi.stubEnv("SIMETRA_AGENT_OAUTH_SIGNING_KEY", undefined)
    await expect(import("../src/server")).rejects.toThrow(
      /SIMETRA_AGENT_OAUTH_COOKIE_KEYS and SIMETRA_AGENT_OAUTH_SIGNING_KEY are required in production/
    )
  })

  it("refuses to start with an invalid agent signing key", async () => {
    vi.stubEnv("SIMETRA_AGENT_OAUTH_SIGNING_KEY", "{}")
    await expect(import("../src/server")).rejects.toThrow(
      /SIMETRA_AGENT_OAUTH_SIGNING_KEY/
    )
  })

  describe("sign-in refusals (Р-D5-2)", () => {
    function catalog(extra: { selfSignUp?: true }) {
      vi.doMock("../generated/runtime-catalog.json", () => ({
        default: { snapshotHash: "h", ...extra },
      }))
    }
    afterEach(() => vi.doUnmock("../generated/runtime-catalog.json"))

    it("refuses open sign-up when the project does not allow it", async () => {
      catalog({})
      vi.stubEnv("SIMETRA_SIGN_UP", "open")
      await expect(import("../src/server")).rejects.toThrow(/SIMETRA_SIGN_UP/)
    })

    it("imports with open sign-up the project allows", async () => {
      catalog({ selfSignUp: true })
      vi.stubEnv("SIMETRA_SIGN_UP", "open")
      await expect(import("../src/server")).resolves.toBeDefined()
    })

    it("refuses email-code in production without a mail transport", async () => {
      catalog({})
      vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "email-code")
      await expect(import("../src/server")).rejects.toThrow(/appMailTransport/)
    })

    it("refuses a wrong sign-in setting", async () => {
      catalog({})
      vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "telepathy")
      await expect(import("../src/server")).rejects.toThrow(
        /SIMETRA_SIGN_IN_METHODS/
      )
    })
  })

  it("refuses to start with the signals url but without the keys", async () => {
    vi.stubEnv("SIMETRA_SIGNALS_URL", "wss://signals.test/connection/websocket")
    await expect(import("../src/server")).rejects.toThrow(/SIMETRA_SIGNALS/)
  })

  it("refuses to start with an invalid signing key", async () => {
    vi.stubEnv("SIMETRA_SIGNALS_URL", "wss://signals.test/connection/websocket")
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", "[{}]")
    await expect(import("../src/server")).rejects.toThrow(
      /SIMETRA_SIGNALS_KEYS/
    )
  })

  it("refuses to start when x does not match d", async () => {
    vi.stubEnv("SIMETRA_SIGNALS_URL", "wss://signals.test/connection/websocket")
    vi.stubEnv(
      "SIMETRA_SIGNALS_KEYS",
      JSON.stringify([await mismatchedKey("k")])
    )
    await expect(import("../src/server")).rejects.toThrow(/x must match d/)
  })

  // Попередження ротації видає лише плагін: з entry воно йшло б двічі (Р-1358-5)
  it("leaves the warning about a rotation without a mature key to the plugin", async () => {
    const old = {
      ...(await generateKey("old")),
      retiredAt: new Date(Date.now() - 60_000).toISOString(),
    }
    const fresh = await generateKey("new", new Date().toISOString())
    vi.stubEnv("SIMETRA_SIGNALS_URL", "wss://signals.test/connection/websocket")
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", JSON.stringify([old, fresh]))
    await import("../src/server")
    expect(journal.named("host.signals-key")).toEqual([])
  })

  it("refuses to start on a partial set of the S3 variables", async () => {
    vi.stubEnv("SIMETRA_S3_ENDPOINT", "http://127.0.0.1:3900")
    vi.stubEnv("SIMETRA_S3_BUCKET", undefined)
    await expect(import("../src/server")).rejects.toThrow(
      /files-config-incomplete/
    )
  })

  it("refuses to start on an invalid file limit", async () => {
    vi.stubEnv("SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "3600")
    await expect(import("../src/server")).rejects.toThrow(/files-limit-invalid/)
  })

  it("imports with signals fully configured", async () => {
    vi.stubEnv("SIMETRA_SIGNALS_URL", "wss://signals.test/connection/websocket")
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", JSON.stringify([await generateKey("k")]))
    await expect(import("../src/server")).resolves.toBeDefined()
  })
})
