import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useJournalCapture } from "./journal-capture"

const verifySession = vi.hoisted(() => vi.fn())
vi.mock("../src/server/auth", () => ({ verifySession }))

import { guardRequest } from "../src/server/request-guard"

const journal = useJournalCapture({}, { reset: false })

const APP = "https://app.test"
const RID = "33333333-3333-4333-8333-333333333333"

function post(headers: Record<string, string>) {
  return new Request(`${APP}/x`, { method: "POST", headers })
}

beforeEach(() => {
  vi.stubEnv("SIMETRA_APP_ORIGIN", APP)
  verifySession
    .mockReset()
    .mockResolvedValue({ sub: "u1", is_anonymous: false })
})
afterEach(() => vi.unstubAllEnvs())

describe("guardRequest", () => {
  it("refuses a foreign origin with 403 before any session read", async () => {
    const result = await guardRequest(post({ origin: "https://evil.test" }))
    expect(result).toMatchObject({ ok: false, reason: "origin" })
    if (result.ok) throw new Error("unreachable")
    expect(result.response.status).toBe(403)
    expect(result.response.headers.get("set-cookie")).toBeNull()
    expect(verifySession).not.toHaveBeenCalled()
  })

  it("refuses without a session with 401", async () => {
    verifySession.mockResolvedValue(null)
    const result = await guardRequest(post({ origin: APP }))
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" })
    if (result.ok) throw new Error("unreachable")
    expect(result.response.status).toBe(401)
  })

  it("refuses an anonymous session with 401", async () => {
    verifySession.mockResolvedValue({ sub: "a", is_anonymous: true })
    const result = await guardRequest(post({ origin: APP }))
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" })
  })

  it("returns the verified claims and origin facts", async () => {
    const result = await guardRequest(post({ origin: APP }))
    expect(result).toMatchObject({
      ok: true,
      claims: { sub: "u1" },
      origin: { origin: APP, expectedOrigin: APP },
    })
  })

  it.each([
    ["origin", { origin: "https://evil.test" }, 403],
    ["unauthenticated", { origin: APP }, 401],
  ] as const)(
    "the %s refusal is the route refusal: reason and requestId, Request-Id, an info event",
    async (reason, headers, status) => {
      verifySession.mockResolvedValue(null)
      const result = await guardRequest(
        post({ ...headers, "x-simetra-request-id": RID })
      )
      if (result.ok) throw new Error("unreachable")
      expect(result.response.status).toBe(status)
      expect(result.response.headers.get("request-id")).toBe(RID)
      expect(await result.response.json()).toEqual({
        reason,
        message: expect.stringContaining(`(${reason})`),
        requestId: RID,
      })
      expect(journal.named("host.route-refusal")).toMatchObject([
        {
          SeverityText: "INFO",
          Attributes: {
            requestId: RID,
            "http.status": status,
            "attributes.reason": reason,
          },
        },
      ])
    }
  )

  // Відмову без HTTP-відповіді (`dataFn`, запрошення) журналює сам виклик:
  // подія маршруту з'являється лише тоді, коли маршрут бере `response`
  it("journals nothing for a refusal whose response is not taken", async () => {
    const result = await guardRequest(post({ origin: "https://evil.test" }))
    expect(result.ok).toBe(false)
    expect(journal.named("host.route-refusal")).toEqual([])
  })

  it("default mode reads the session without disableRefresh", async () => {
    const request = post({ origin: APP })
    await guardRequest(request)
    expect(verifySession).toHaveBeenCalledWith(request.headers)
  })
})

// Р-ПГ5Б-7: режим читання для `GET` файлу — пряма адреса не несе фактів
// походження, а сесію перевіряють без продовження
describe("guardRequest read mode", () => {
  const direct = () =>
    new Request(`${APP}/api/files/x/1`, {
      headers: { "sec-fetch-site": "none" },
    })

  it("admits a direct navigation that the default mode refuses", async () => {
    const refused = await guardRequest(direct())
    expect(refused).toMatchObject({ ok: false, reason: "origin" })
    const admitted = await guardRequest(direct(), { mode: "read" })
    expect(admitted).toMatchObject({ ok: true, claims: { sub: "u1" } })
  })

  it("reads the session with disableRefresh", async () => {
    const request = direct()
    await guardRequest(request, { mode: "read" })
    expect(verifySession).toHaveBeenCalledWith(request.headers, {
      disableRefresh: true,
    })
  })

  it.each([
    ["no session", null],
    ["an anonymous session", { sub: "a", is_anonymous: true }],
  ])("refuses %s with 401", async (_case, claims) => {
    verifySession.mockResolvedValue(claims)
    const result = await guardRequest(direct(), { mode: "read" })
    expect(result).toMatchObject({ ok: false, reason: "unauthenticated" })
    if (result.ok) throw new Error("unreachable")
    expect(result.response.status).toBe(401)
  })
})
