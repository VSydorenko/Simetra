import { LIMIT_REASONS } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useJournalCapture } from "./journal-capture"

const verifySession = vi.hoisted(() => vi.fn())
const handler = vi.hoisted(() => vi.fn())
const onDataResponse = vi.hoisted(() => vi.fn())

vi.mock("@tanstack/react-start", () => {
  const chain = { validator: () => chain, handler: () => () => undefined }
  return { createServerFn: () => chain }
})
vi.mock("@tanstack/react-start/server", () => ({ getRequest: vi.fn() }))
vi.mock("../src/server/auth", () => ({ verifySession }))
vi.mock("../src/server/runtime", () => ({
  getDataHandler: async () => handler,
  serverHash: "hash",
}))
vi.mock("#instrument", () => ({ onDataResponse }))

const journal = useJournalCapture()
let handleDataRequest: typeof import("../src/server/data-request").handleDataRequest

const APP = "https://app.test"
const USER = { sub: "u1", is_anonymous: false }
const OK = { ok: true, value: 1, serverHash: "hash" }

// Контекст, який дав entry: заголовок межі, що його читає лише модуль доступу
const RID = "11111111-1111-4111-8111-111111111111"

function post(headers: Record<string, string>) {
  return new Request(`${APP}/_serverFn/x`, {
    method: "POST",
    headers: { "x-simetra-request-id": RID, ...headers },
  })
}

beforeEach(async () => {
  ;({ handleDataRequest } = await import("../src/server/data-request"))
  vi.stubEnv("SIMETRA_APP_ORIGIN", APP)
  verifySession.mockReset().mockResolvedValue(USER)
  handler.mockReset().mockResolvedValue(OK)
  onDataResponse.mockReset()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const FORBIDDEN = {
  ok: false,
  error: { code: "command.forbidden", reason: "origin" },
  serverHash: "hash",
  requestId: RID,
}

describe("dataFn", () => {
  it("refuses a foreign Origin before any session step", async () => {
    const response = await handleDataRequest(
      post({ origin: "https://evil.test" }),
      {}
    )
    expect(response).toEqual(FORBIDDEN)
    expect(verifySession).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })

  // Р-Ж4-7: відмова вартового — `info`, з тим самим `requestId`, що у відповіді
  it("journals host.data-refusal for the origin refusal", async () => {
    await handleDataRequest(post({ origin: "https://evil.test" }), {})
    expect(journal.named("host.data-refusal")).toMatchObject([
      {
        SeverityText: "INFO",
        Attributes: {
          requestId: RID,
          code: "command.forbidden",
          "attributes.reason": LIMIT_REASONS.origin,
        },
      },
    ])
  })

  it("refuses Sec-Fetch-Site: cross-site before any session step", async () => {
    const response = await handleDataRequest(
      post({ origin: APP, "sec-fetch-site": "cross-site" }),
      {}
    )
    expect(response).toEqual(FORBIDDEN)
    expect(verifySession).not.toHaveBeenCalled()
  })

  it("refuses a request with no origin facts", async () => {
    expect(await handleDataRequest(post({}), {})).toEqual(FORBIDDEN)
    expect(verifySession).not.toHaveBeenCalled()
  })

  it("answers unauthenticated without a session, without the handler", async () => {
    verifySession.mockResolvedValue(null)
    const response = await handleDataRequest(post({ origin: APP }), {})
    expect(response).toEqual({
      ok: false,
      error: { code: "command.unauthenticated" },
      serverHash: "hash",
      requestId: RID,
    })
    expect(handler).not.toHaveBeenCalled()
    expect(journal.named("host.data-refusal")).toMatchObject([
      {
        SeverityText: "INFO",
        Attributes: { requestId: RID, code: "command.unauthenticated" },
      },
    ])
    // Без причини відмови: ключа `attributes.reason` немає
    expect(
      journal.named("host.data-refusal")[0]!.Attributes
    ).not.toHaveProperty("attributes.reason")
  })

  it("answers unauthenticated for an anonymous session", async () => {
    verifySession.mockResolvedValue({ sub: "u1", is_anonymous: true })
    const response = await handleDataRequest(post({ origin: APP }), {})
    expect(response).toMatchObject({
      ok: false,
      error: { code: "command.unauthenticated" },
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it("passes the handler only the HTTP facts of the request", async () => {
    const envelope = { request: { type: "read" } }
    const response = await handleDataRequest(
      post({ origin: APP, "sec-fetch-site": "same-origin" }),
      envelope
    )
    expect(response).toEqual(OK)
    expect(handler).toHaveBeenCalledTimes(1)
    const [claims, passed, origin] = handler.mock.calls[0] as unknown[]
    expect(claims).toEqual(USER)
    expect(passed).toBe(envelope)
    expect(origin).toEqual({
      origin: APP,
      secFetchSite: "same-origin",
      expectedOrigin: APP,
    })
    expect(origin).not.toHaveProperty("inProcess")
  })

  it("hands the handler the context of the boundary, with the incoming traceparent", async () => {
    const traceparent =
      "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    await handleDataRequest(post({ origin: APP, traceparent }), {})
    expect(handler.mock.calls[0]?.[3]).toEqual({ requestId: RID, traceparent })
  })

  it("creates one requestId when the request did not pass the entry", async () => {
    const bare = new Request(`${APP}/_serverFn/x`, {
      method: "POST",
      headers: { origin: "https://evil.test" },
    })
    const refused = (await handleDataRequest(bare, {})) as { requestId: string }
    expect(refused.requestId).toMatch(/^[0-9a-f-]{36}$/)
    const ok = new Request(`${APP}/_serverFn/x`, {
      method: "POST",
      headers: { origin: APP },
    })
    await handleDataRequest(ok, {})
    const context = handler.mock.calls[0]?.[3] as { requestId: string }
    expect(context.requestId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it("a refusal over a write envelope before the handler is not_applied, a read has no fate", async () => {
    const write = { subject: "u1", request: { type: "run", batch: [] } }
    const read = { subject: "u1", request: { type: "read", items: [] } }
    const origin = post({ origin: "https://evil.test" })
    expect(await handleDataRequest(origin, write)).toEqual({
      ...FORBIDDEN,
      error: { ...FORBIDDEN.error, fate: "not_applied" },
    })
    expect(
      await handleDataRequest(post({ origin: "https://evil.test" }), read)
    ).toEqual(FORBIDDEN)
    verifySession.mockResolvedValue(null)
    expect(await handleDataRequest(post({ origin: APP }), write)).toEqual({
      ok: false,
      error: { code: "command.unauthenticated", fate: "not_applied" },
      serverHash: "hash",
      requestId: RID,
    })
    verifySession.mockRejectedValue(new Error("auth down"))
    expect(await handleDataRequest(post({ origin: APP }), write)).toEqual({
      ok: false,
      error: { code: "command.internal", fate: "not_applied" },
      serverHash: "hash",
      requestId: RID,
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it("takes expectedOrigin from SIMETRA_APP_ORIGIN, not from Host or X-Forwarded-Host", async () => {
    const response = await handleDataRequest(
      post({
        origin: "https://evil.test",
        host: "evil.test",
        "x-forwarded-host": "evil.test",
        "x-forwarded-proto": "https",
      }),
      {}
    )
    expect(response).toEqual(FORBIDDEN)
    expect(handler).not.toHaveBeenCalled()

    handler.mockResolvedValue(OK)
    await handleDataRequest(
      post({ origin: APP, host: "evil.test", "x-forwarded-host": "evil.test" }),
      {}
    )
    expect(handler.mock.calls[0]?.[2]).toMatchObject({ expectedOrigin: APP })
  })

  // Запит уже в обробнику: доказу, що запису немає, нема — конверт з
  // долею тут не будується, клієнт бачить «відповіді немає» (`unknown`).
  it("lets a handler exception propagate without its text: no envelope once the request reached the handler", async () => {
    handler.mockRejectedValue(
      new Error("connect ECONNREFUSED db.internal:5432")
    )
    const outcome = await handleDataRequest(post({ origin: APP }), {
      subject: "u1",
      request: { type: "run", batch: [] },
    }).then(
      (response) => ({ response }),
      (error: unknown) => ({ error })
    )
    expect(outcome).not.toHaveProperty("response")
    const { error } = outcome as { error: Error }
    expect(error).toBeInstanceOf(Error)
    expect(error.message).not.toContain("db.internal")
    expect(onDataResponse).not.toHaveBeenCalled()
    // Оригінал — у журнал, без тексту поза повним режимом
    expect(journal.named("host.data-function")).toMatchObject([
      { SeverityText: "ERROR", Attributes: { requestId: RID } },
    ])
    expect(JSON.stringify(journal.lines)).not.toContain("db.internal")
  })

  // Поля запиту події — з одного розбору `traceparent`, що й у рантайму
  it("host.data-refusal and host.data-function carry traceId and spanId of a valid traceparent", async () => {
    const traceparent =
      "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"
    const trace = {
      requestId: RID,
      TraceId: "0af7651916cd43dd8448eb211c80319c",
      SpanId: "b7ad6b7169203331",
    }
    await handleDataRequest(
      post({ origin: "https://evil.test", traceparent }),
      {}
    )
    handler.mockRejectedValue(new Error("boom"))
    // Виняток обробника кидається далі: тут важлива лише подія
    await handleDataRequest(post({ origin: APP, traceparent }), {}).catch(
      () => undefined
    )
    for (const name of ["host.data-refusal", "host.data-function"]) {
      const [line] = journal.named(name)
      expect(line, name).toMatchObject({
        TraceId: trace.TraceId,
        SpanId: trace.SpanId,
        Attributes: { requestId: RID },
      })
    }
  })

  it("carries the exception text of the handler in the cause in the full mode", async () => {
    vi.stubEnv("SIMETRA_JOURNAL_FULL", "1")
    vi.resetModules()
    const { handleDataRequest: fresh } =
      await import("../src/server/data-request")
    handler.mockRejectedValue(new Error("connect ECONNREFUSED db.internal"))
    await expect(fresh(post({ origin: APP }), {})).rejects.toThrow(
      "data function failed"
    )
    expect(journal.named("host.data-function")).toMatchObject([
      { Attributes: { "cause.message": "connect ECONNREFUSED db.internal" } },
    ])
  })

  it("answers command.internal without text when the session step throws", async () => {
    verifySession.mockRejectedValue(
      new Error("role simetra_auth at db.internal")
    )
    const response = await handleDataRequest(post({ origin: APP }), {})
    expect(response).toMatchObject({
      ok: false,
      error: { code: "command.internal" },
    })
    expect(JSON.stringify(response)).not.toContain("db.internal")
  })

  it("answers command.internal when the origin is not configured", async () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", undefined)
    const response = await handleDataRequest(post({ origin: APP }), {})
    expect(response).toMatchObject({ error: { code: "command.internal" } })
    expect(verifySession).not.toHaveBeenCalled()
  })

  it("hands the final response to onDataResponse in every branch", async () => {
    const ok = await handleDataRequest(post({ origin: APP }), {})
    const refused = await handleDataRequest(
      post({ origin: "https://x.test" }),
      {}
    )
    verifySession.mockResolvedValue(null)
    const unauth = await handleDataRequest(post({ origin: APP }), {})
    verifySession.mockRejectedValue(new Error("x"))
    const internal = await handleDataRequest(post({ origin: APP }), {})
    expect(onDataResponse.mock.calls.map((call) => call[0])).toEqual([
      ok,
      refused,
      unauth,
      internal,
    ])
  })
})
