// Межа тіла entry над сервером авторизації. Решту монтування судять тести
// пакета; тут — що відмова на тіло понад межу host-а лишається відмовою entry,
// а не відповіддю ядра, яке читає тіло `/token` саме.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PAYLOAD_MAX_BYTES } from "simetra/model"
import { stubAgentOauthKeys } from "./agent-oauth-keys"
import { useJournalCapture } from "./journal-capture"

vi.mock("@tanstack/react-start/server", () => ({
  createServerEntry: (entry: unknown) => entry,
  createStartHandler: () => () => new Response("unused"),
  defaultStreamHandler: () => undefined,
}))
vi.mock("../src/server/runtime", () => ({ serverHash: "hash" }))

const ORIGIN = "https://app.test"

// `host.data-refusal` межі тіла журналу процесу не має йти у вивід тесту
useJournalCapture()

beforeEach(async () => {
  await stubAgentOauthKeys()
  vi.stubEnv("SIMETRA_APP_ORIGIN", ORIGIN)
  // Пул створюється, але з'єднання не відкривається: тіло відмовлене до бази
  vi.stubEnv("SIMETRA_AUTH_DATABASE_URL", "postgres://auth@127.0.0.1:1/none")
  // Таймер прибирання ядра: тест його бачить і не лишає після себе
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe("withAgentOauth", () => {
  it("an over-limit /token body is the entry's 413, not an OAuth error", async () => {
    const entry = (await import("../src/server")).default as unknown as {
      fetch: (request: Request) => Promise<Response>
    }
    // Один шматок і без `content-length`: межу host-а переходить саме читання
    // ядра, раніше за власну межу ядра
    const big = `grant_type=refresh_token&refresh_token=${"x".repeat(PAYLOAD_MAX_BYTES)}`
    const response = await entry.fetch(
      new Request(`${ORIGIN}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(big))
            c.close()
          },
        }),
        duplex: "half",
      } as RequestInit & { duplex: "half" })
    )
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({
      error: { code: "command.invalid" },
      requestId: response.headers.get("request-id"),
    })
    // Ядро процесу завантажене: відмова пройшла крізь нього
    expect(vi.getTimerCount()).toBe(1)
  })
})
