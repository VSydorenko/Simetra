import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { betterAuth } from "better-auth"
import { memoryAdapter } from "better-auth/adapters/memory"
import { CommandFailure } from "simetra/model"
import { SignalTokenError } from "simetra/server/signals"
import { useJournalCapture } from "./journal-capture"

const verifySession = vi.hoisted(() => vi.fn())
const authorizeChannels = vi.hoisted(() => vi.fn())
const getRuntime = vi.hoisted(() => vi.fn())
const withRequest = vi.hoisted(() => vi.fn())
const runtimeView = vi.hoisted(() => ({ authorizeChannels }))
const getSignalTokens = vi.hoisted(() => vi.fn())
vi.mock("../src/server/auth", () => ({ verifySession }))
vi.mock("../src/server/runtime", () => ({ getRuntime }))
vi.mock("../src/server/signal-tokens", () => ({ getSignalTokens }))

import {
  handleChannelTokens,
  handleConnectionToken,
  handleJwks,
} from "../src/server/signal-routes"

const RID = "77777777-7777-4777-8777-777777777777"
const journal = useJournalCapture(
  { SIMETRA_JOURNAL_FULL: "1" },
  { reset: false }
)

const APP = "https://app.test"
/** Імена подій `host.*` тесту в порядку видачі. */
const hostEvents = () =>
  journal.lines
    .map((line) => line.EventName)
    .filter((name) => name.startsWith("host."))
const USER = { sub: "raw-sub", is_anonymous: false }
const GRANT = { subject: "db-user", channels: ["a", "b"] }
const EXPIRES = new Date("2030-01-01T00:00:00.000Z")

const tokens = {
  connectionToken: vi.fn(),
  channelTokens: vi.fn(),
  jwks: vi.fn(),
}

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
) {
  return new Request(`${APP}/simetra/signals/${path}`, {
    method: "POST",
    headers: { origin: APP, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
}
const connection = (body: unknown = { subject: "raw-sub" }) =>
  post("connection-token", body)
const channels = (body: unknown = { subject: "raw-sub", channels: ["a"] }) =>
  post("channel-tokens", body)

beforeEach(() => {
  vi.stubEnv("SIMETRA_APP_ORIGIN", APP)
  verifySession.mockReset().mockResolvedValue(USER)
  authorizeChannels.mockReset().mockResolvedValue(GRANT)
  withRequest.mockReset().mockImplementation(() => runtimeView)
  getRuntime.mockReset().mockResolvedValue({ withRequest })
  getSignalTokens.mockReset().mockResolvedValue(tokens)
  tokens.connectionToken
    .mockReset()
    .mockResolvedValue({ token: "ct", expiresAt: EXPIRES })
  tokens.channelTokens
    .mockReset()
    .mockResolvedValue([{ channel: "a", token: "t", expiresAt: EXPIRES }])
  tokens.jwks.mockReset().mockReturnValue({ keys: [{ kid: "k" }] })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const ROUTES = [
  ["connection token", handleConnectionToken, connection],
  ["channel tokens", handleChannelTokens, channels],
] as const

describe.each(ROUTES)("%s route", (_name, handle, make) => {
  it("answers 404 when signals are off, before the guard", async () => {
    getSignalTokens.mockResolvedValue(undefined)
    expect((await handle(make())).status).toBe(404)
    expect(verifySession).not.toHaveBeenCalled()
  })

  it("answers 403 for a foreign origin before any session read", async () => {
    const request = post(
      "x",
      { subject: "raw-sub", channels: [] },
      { origin: "https://evil.test" }
    )
    const response = await handle(request)
    expect(response.status).toBe(403)
    expect(verifySession).not.toHaveBeenCalled()
    expect(response.headers.get("set-cookie")).toBeNull()
  })

  it("answers 401 without a session, without calling the runtime", async () => {
    verifySession.mockResolvedValue(null)
    expect((await handle(make())).status).toBe(401)
    expect(getRuntime).not.toHaveBeenCalled()
  })

  it("answers 401 for an anonymous session, without calling the runtime", async () => {
    verifySession.mockResolvedValue({ sub: "a", is_anonymous: true })
    expect((await handle(make())).status).toBe(401)
    expect(getRuntime).not.toHaveBeenCalled()
  })

  it("answers 401 session-changed for another subject, before the runtime", async () => {
    const request = make({ subject: "someone-else", channels: [] })
    request.headers.set("x-simetra-request-id", RID)
    const response = await handle(request)
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({
      reason: "session-changed",
      message: expect.stringContaining("(session-changed)"),
      requestId: RID,
    })
    expect(getRuntime).not.toHaveBeenCalled()
    expect(authorizeChannels).not.toHaveBeenCalled()
  })

  it.each([
    ["not JSON", "{"],
    ["not an object", "[]"],
    ["no subject", { channels: [] }],
    ["subject not a string", { subject: 1, channels: [] }],
  ])("answers 400 for a body that is %s", async (_case, body) => {
    expect((await handle(make(body))).status).toBe(400)
    expect(authorizeChannels).not.toHaveBeenCalled()
  })

  it.each([
    ["signals.no-user", 401],
    ["signals.no-signing-key", 503],
    ["signals.no-mature-key", 503],
    ["signals.forged-grant", 500],
  ] as const)(
    "maps %s to %i without the exception text",
    async (code, status) => {
      const secret = "secret-detail-text"
      tokens.connectionToken.mockRejectedValue(
        new SignalTokenError(code, secret)
      )
      tokens.channelTokens.mockRejectedValue(new SignalTokenError(code, secret))
      const request = make()
      request.headers.set("x-simetra-request-id", RID)
      const response = await handle(request)
      expect(response.status).toBe(status)
      expect(await response.text()).not.toContain(secret)
      if (status === 503) {
        // `code` порту — з самого винятку, не літерал події
        expect(journal.named("host.signal-tokens-unavailable")).toMatchObject([
          { SeverityText: "WARN", Attributes: { code, requestId: RID } },
        ])
        expect(JSON.stringify(journal.lines)).not.toContain(secret)
        // Збій — одна подія: без `host.route-refusal` поруч (addendum п. 3)
        expect(hostEvents()).toEqual(["host.signal-tokens-unavailable"])
      } else {
        expect(journal.named("host.signal-tokens-unavailable")).toEqual([])
      }
    }
  )

  it.each([
    ["command.invalid", 400],
    ["command.unauthenticated", 401],
    ["command.internal", 500],
    ["command.unavailable", 500],
  ] as const)("maps %s to %i", async (code, status) => {
    authorizeChannels.mockRejectedValue(new CommandFailure({ code }))
    expect((await handle(make())).status).toBe(status)
  })

  it("answers 500 without the text of an unknown exception", async () => {
    authorizeChannels.mockRejectedValue(new Error("pg password=hunter2"))
    const response = await handle(make())
    expect(response.status).toBe(500)
    expect(await response.text()).not.toContain("hunter2")
    expect(hostEvents()).toEqual(["host.signal-route"])
    // Текст винятку — лише в причині події (повний режим), не у відповіді
    expect(journal.named("host.signal-route")).toMatchObject([
      {
        SeverityText: "ERROR",
        Attributes: { "cause.message": "pg password=hunter2" },
      },
    ])
  })

  it("asks the runtime afresh on every request", async () => {
    await handle(make())
    await handle(make())
    expect(authorizeChannels).toHaveBeenCalledTimes(2)
    expect(
      tokens.connectionToken.mock.calls.length +
        tokens.channelTokens.mock.calls.length
    ).toBe(2)
  })
})

// Claims маршрут бере лише з сесії Better Auth за cookie: `Authorization:
// Bearer` без cookie нічого не дає. Сесія тут справжня, з опціями auth шаблону
// над сховищем у пам'яті; bearer — токен живої сесії, тож плагін, що приймав
// би його, пустив би запит
describe("a bearer on the signals token routes", () => {
  async function signedIn() {
    const auth =
      await vi.importActual<typeof import("../src/server/auth")>(
        "../src/server/auth"
      )
    const rows: Record<
      "user" | "session" | "account" | "verification",
      Record<string, unknown>[]
    > = { user: [], session: [], account: [], verification: [] }
    const instance = betterAuth(
      auth.authOptions(
        memoryAdapter(rows) as never,
        APP,
        "simetra-signal-routes-test-secret-01",
        {
          signUp: "closed",
          password: true,
          emailCode: false,
          providers: [],
        },
        undefined
      )
    )
    // Реєстрація паролем закрита опціями шаблону: користувач і пароль
    // кладуться в сховище, а сесію видає звичайний вхід
    const context = await instance.$context
    const password = "correct-horse-battery"
    const id = "00000000-0000-4000-8000-00000000000a"
    const at = { createdAt: new Date(), updatedAt: new Date() }
    rows.user.push({
      ...at,
      id,
      email: "user@example.test",
      name: "User",
      emailVerified: true,
      isAnonymous: false,
    })
    rows.account.push({
      ...at,
      id: "00000000-0000-4000-8000-00000000000b",
      userId: id,
      accountId: id,
      providerId: "credential",
      password: await context.password.hash(password),
    })
    const signIn = await instance.api.signInEmail({
      body: { email: "user@example.test", password },
      asResponse: true,
    })
    const cookie = signIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ")
    const { token } = (await signIn.json()) as { token: string }
    verifySession.mockImplementation(
      auth.createVerifySession((args) => instance.api.getSession(args))
    )
    return { cookie, token, sub: id }
  }

  it.each(ROUTES)(
    "%s: a bearer without a cookie is refused with 401",
    async (_name, handle) => {
      const session = await signedIn()
      const make = () => post("x", { subject: session.sub, channels: ["a"] })

      const bearer = make()
      bearer.headers.set("authorization", `Bearer ${session.token}`)
      expect((await handle(bearer)).status).toBe(401)
      expect(getRuntime).not.toHaveBeenCalled()

      // Контроль: та сама сесія за cookie проходить
      const withCookie = make()
      withCookie.headers.set("cookie", session.cookie)
      expect((await handle(withCookie)).status).toBe(200)
    }
  )
})

describe("request context", () => {
  it("calls the runtime over withRequest with the requestId of the boundary", async () => {
    const rid = "22222222-2222-4222-8222-222222222222"
    const request = post(
      "connection-token",
      { subject: "raw-sub" },
      { "x-simetra-request-id": rid }
    )
    const response = await handleConnectionToken(request)
    expect(response.status).toBe(200)
    expect(withRequest).toHaveBeenCalledWith({ requestId: rid })
    expect(authorizeChannels).toHaveBeenCalledTimes(1)
    // Тіло відповіді без `requestId`: поле лише в заголовку entry
    expect(await response.json()).not.toHaveProperty("requestId")
  })
})

describe("connection token route", () => {
  it("signs the grant of an empty channel list, not the raw sub", async () => {
    const response = await handleConnection()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      token: "ct",
      expiresAt: EXPIRES.toISOString(),
    })
    expect(authorizeChannels).toHaveBeenCalledWith(USER, [])
    // Грант того самого рантайму, не зібраний маршрутом з `claims.sub`
    expect(tokens.connectionToken.mock.calls[0]?.[0]).toBe(GRANT)
  })

  it("ignores channels sent by the client", async () => {
    await handleConnectionToken(
      connection({ subject: "raw-sub", channels: ["x"] })
    )
    expect(authorizeChannels).toHaveBeenCalledWith(USER, [])
  })
})

function handleConnection() {
  return handleConnectionToken(connection())
}

describe("channel tokens route", () => {
  it("returns the tokens of the grant for the requested channels", async () => {
    const response = await handleChannelTokens(
      channels({ subject: "raw-sub", channels: ["a", "b"] })
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      tokens: [{ channel: "a", token: "t", expiresAt: EXPIRES.toISOString() }],
    })
    expect(authorizeChannels).toHaveBeenCalledWith(USER, ["a", "b"])
    expect(tokens.channelTokens.mock.calls[0]?.[0]).toBe(GRANT)
  })

  it.each([
    ["channels missing", { subject: "raw-sub" }],
    ["channels not an array", { subject: "raw-sub", channels: "a" }],
    ["a channel not a string", { subject: "raw-sub", channels: ["a", 1] }],
  ])("answers 400 when %s", async (_case, body) => {
    expect((await handleChannelTokens(channels(body))).status).toBe(400)
    expect(authorizeChannels).not.toHaveBeenCalled()
  })
})

describe("host.signal-route context", () => {
  it("carries the requestId of the boundary", async () => {
    const rid = "55555555-5555-4555-8555-555555555555"
    authorizeChannels.mockRejectedValue(new Error("boom"))
    await handleConnectionToken(
      post(
        "connection-token",
        { subject: "raw-sub" },
        { "x-simetra-request-id": rid }
      )
    )
    expect(journal.named("host.signal-route")).toMatchObject([
      { Attributes: { requestId: rid } },
    ])
  })
})

describe("jwks route", () => {
  it("journals host.signal-route with the requestId of the boundary when the port throws", async () => {
    const rid = "66666666-6666-4666-8666-666666666666"
    tokens.jwks.mockImplementation(() => {
      throw new Error("jwks boom")
    })
    const request = new Request(`${APP}/simetra/signals/jwks`, {
      headers: { "x-simetra-request-id": rid },
    })
    expect((await handleJwks(request)).status).toBe(500)
    expect(journal.named("host.signal-route")).toMatchObject([
      { Attributes: { requestId: rid } },
    ])
  })

  it("serves the public keys without origin or session", async () => {
    const response = await handleJwks(
      new Request(`${APP}/simetra/signals/jwks`)
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ keys: [{ kid: "k" }] })
    expect(verifySession).not.toHaveBeenCalled()
  })

  it("answers 404 when signals are off", async () => {
    getSignalTokens.mockResolvedValue(undefined)
    expect(
      (await handleJwks(new Request(`${APP}/simetra/signals/jwks`))).status
    ).toBe(404)
  })
})
