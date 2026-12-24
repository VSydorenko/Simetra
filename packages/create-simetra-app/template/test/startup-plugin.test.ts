import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { signingKeyProblem } from "simetra/server/signals"
import { stubAgentOauthKeys } from "./agent-oauth-keys"
import { useJournalCapture } from "./journal-capture"
import { generateKey, mismatchedKey } from "./signal-keys"

const journal = useJournalCapture()

// Порт токенів кешується на модуль: кожен тест бере свіжий екземпляр
let startupPlugin: typeof import("../src/server/startup-plugin").default

beforeEach(async () => {
  vi.resetModules()
  startupPlugin = (await import("../src/server/startup-plugin")).default
  vi.stubEnv("SIMETRA_APP_ORIGIN", "https://app.test")
  vi.stubEnv("BETTER_AUTH_SECRET", "s3cret")
  vi.stubEnv("NODE_ENV", "production")
  await stubAgentOauthKeys()
})
afterEach(() => vi.unstubAllEnvs())

// Плагін Nitro виконується на старті сервера: виняток зупиняє процес
// (шаблон host-а «Будова»)
describe("nitro startup plugin", () => {
  it("passes with a valid environment", () => {
    expect(() => startupPlugin()).not.toThrow()
  })

  it("throws on a non-canonical SIMETRA_APP_ORIGIN", () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", "https://app.test/x")
    expect(() => startupPlugin()).toThrow(/SIMETRA_APP_ORIGIN/)
  })

  it("throws without SIMETRA_APP_ORIGIN", () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", undefined)
    expect(() => startupPlugin()).toThrow(/SIMETRA_APP_ORIGIN/)
  })

  it("throws in production without BETTER_AUTH_SECRET", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", undefined)
    expect(() => startupPlugin()).toThrow(/BETTER_AUTH_SECRET/)
  })

  it("throws in production without the agent authorization server keys", () => {
    vi.stubEnv("SIMETRA_AGENT_OAUTH_COOKIE_KEYS", undefined)
    vi.stubEnv("SIMETRA_AGENT_OAUTH_SIGNING_KEY", undefined)
    expect(() => startupPlugin()).toThrow(/required in production/)
  })

  describe("sign-in refusals (Р-D5-2)", () => {
    async function plugin(catalog: { selfSignUp?: true }) {
      vi.resetModules()
      vi.doMock("../generated/runtime-catalog.json", () => ({
        default: { snapshotHash: "h", ...catalog },
      }))
      return (await import("../src/server/startup-plugin")).default
    }
    afterEach(() => vi.doUnmock("../generated/runtime-catalog.json"))

    it("refuses open sign-up when the project does not allow it", async () => {
      vi.stubEnv("SIMETRA_SIGN_UP", "open")
      expect(await plugin({})).toThrow(/SIMETRA_SIGN_UP/)
    })

    it("accepts open sign-up when the project allows it", async () => {
      vi.stubEnv("SIMETRA_SIGN_UP", "open")
      expect((await plugin({ selfSignUp: true }))()).toBeUndefined()
    })

    it("refuses email-code in production without a mail transport", async () => {
      vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "email-code")
      expect(await plugin({})).toThrow(/appMailTransport/)
    })

    it("accepts email-code outside production", async () => {
      vi.stubEnv("NODE_ENV", "development")
      vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "email-code")
      expect((await plugin({}))()).toBeUndefined()
    })

    it("refuses a wrong sign-in setting", async () => {
      vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "telepathy")
      expect(await plugin({})).toThrow(/SIMETRA_SIGN_IN_METHODS/)
    })
  })

  describe("file storage", () => {
    beforeEach(() => {
      for (const name of [
        "SIMETRA_S3_ENDPOINT",
        "SIMETRA_S3_BUCKET",
        "SIMETRA_S3_ACCESS_KEY_ID",
        "SIMETRA_S3_SECRET_ACCESS_KEY",
        "SIMETRA_S3_REGION",
      ])
        vi.stubEnv(name, undefined)
    })

    it("passes without the S3 variables", () => {
      expect(startupPlugin()).toBeUndefined()
    })

    it("refuses a partial set of the S3 variables", () => {
      vi.stubEnv("SIMETRA_S3_ENDPOINT", "http://127.0.0.1:3900")
      expect(() => startupPlugin()).toThrow(/files-config-incomplete/)
    })

    it("refuses an invalid limit", () => {
      vi.stubEnv("SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "3600")
      expect(() => startupPlugin()).toThrow(/files-limit-invalid/)
    })
  })

  describe("signals", () => {
    const url = "wss://signals.test/connection/websocket"

    it("passes with a valid key pair", async () => {
      vi.stubEnv("SIMETRA_SIGNALS_URL", url)
      vi.stubEnv(
        "SIMETRA_SIGNALS_KEYS",
        JSON.stringify([await generateKey("k1")])
      )
      expect(startupPlugin()).toBeUndefined()
    })

    it("throws on the url without the keys", () => {
      vi.stubEnv("SIMETRA_SIGNALS_URL", url)
      expect(() => startupPlugin()).toThrow(/together/)
    })

    it("throws on invalid JSON", () => {
      vi.stubEnv("SIMETRA_SIGNALS_URL", url)
      vi.stubEnv("SIMETRA_SIGNALS_KEYS", "{")
      expect(() => startupPlugin()).toThrow(/SIMETRA_SIGNALS_KEYS/)
    })

    it("throws synchronously when x does not match d", async () => {
      vi.stubEnv("SIMETRA_SIGNALS_URL", url)
      vi.stubEnv(
        "SIMETRA_SIGNALS_KEYS",
        JSON.stringify([await mismatchedKey("k1")])
      )
      expect(() => startupPlugin()).toThrow(/x must match d/)
    })

    it("warns, but starts, while a retired key has no mature successor", async () => {
      const old = {
        ...(await generateKey("old")),
        retiredAt: new Date(Date.now() - 60_000).toISOString(),
      }
      const fresh = await generateKey("new", new Date().toISOString())
      vi.stubEnv("SIMETRA_SIGNALS_URL", url)
      vi.stubEnv("SIMETRA_SIGNALS_KEYS", JSON.stringify([old, fresh]))
      expect(startupPlugin()).toBeUndefined()
      // Перелічення — з самого джерела, не літерал: подія з чужим значенням
      // не пройшла б схему й зникла мовчки
      const { signalsConfig } = await import("../src/server/config")
      const problem = signingKeyProblem(signalsConfig()!.keys)
      expect(problem).toBeDefined()
      expect(journal.named("host.signals-key")).toMatchObject([
        { SeverityText: "WARN", Attributes: { "attributes.problem": problem } },
      ])
    })
  })

  describe("process journal (Р-Ж4-1, Р-Ж4-3)", () => {
    it("refuses to start on an invalid SIMETRA_JOURNAL_LEVEL", () => {
      vi.stubEnv("SIMETRA_JOURNAL_LEVEL", "verbose")
      expect(() => startupPlugin()).toThrow(/journal\.level-invalid/)
      expect(() => startupPlugin()).toThrow(/SIMETRA_JOURNAL_LEVEL/)
    })

    // Недійсний рівень журналу видно першим: решта відмов іде вже після нього
    it("judges the journal before the rest of the environment", () => {
      vi.stubEnv("SIMETRA_JOURNAL_LEVEL", "verbose")
      vi.stubEnv("SIMETRA_APP_ORIGIN", undefined)
      expect(() => startupPlugin()).toThrow(/journal\.level-invalid/)
    })

    it("creates the journal at start: journal.full-mode is emitted before any event", () => {
      vi.stubEnv("SIMETRA_JOURNAL_FULL", "1")
      startupPlugin()
      expect(journal.lines.map((line) => line.EventName)).toEqual([
        "journal.full-mode",
      ])
    })
  })

  it("is registered in the nitro config", () => {
    const config = readFileSync(
      new URL("../vite.config.ts", import.meta.url),
      "utf8"
    )
    expect(config).toContain('new URL("./src/server/startup-plugin.ts"')
  })
})
