import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useJournalCapture } from "./journal-capture"

const verifySession = vi.hoisted(() => vi.fn())
const request = vi.hoisted(() => ({
  current: undefined as undefined | Request,
}))

// Список, а не `vi.fn`: `restoreAllMocks` стирає лічильник викликів, а обгортка
// створюється один раз при імпорті
const wrap = vi.hoisted(() => {
  const wrapped: unknown[] = []
  const serverOnly = <F extends (...args: never[]) => unknown>(fn: F): F => {
    wrapped.push(fn)
    return fn
  }
  return { wrapped, serverOnly }
})

vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: wrap.serverOnly,
}))
vi.mock("@tanstack/react-start/server", () => ({
  getRequest: () => request.current,
}))
vi.mock("../src/server/auth", () => ({ verifySession }))

const journal = useJournalCapture()
let sessionClaims: typeof import("../src/server/session").sessionClaims

const APP = "https://app.test"
const USER = { sub: "u1", is_anonymous: false }

const page = (headers: Record<string, string> = {}) => {
  request.current = new Request(`${APP}/clients`, { headers })
}

const RID = "11111111-1111-4111-8111-111111111111"

beforeEach(async () => {
  verifySession.mockReset().mockResolvedValue(USER)
  ;({ sessionClaims } = await import("../src/server/session"))
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("session claims (SSR)", () => {
  it("reads the session of the current request without the origin rule", async () => {
    page({ "sec-fetch-site": "cross-site", origin: "https://evil.test" })
    expect(await sessionClaims()).toEqual(USER)
    expect(verifySession).toHaveBeenCalledTimes(1)
  })

  it("is wrapped by createServerOnlyFn", () => {
    expect(wrap.wrapped).toContain(sessionClaims)
  })

  it("keeps the anonymous and error rules", async () => {
    page()
    verifySession.mockResolvedValue({ sub: "u1", is_anonymous: true })
    expect(await sessionClaims()).toBeNull()
    verifySession.mockRejectedValue(new Error("db.internal"))
    expect(await sessionClaims()).toBeNull()
  })

  it("journals host.session with the requestId of the boundary, the text only in the cause", async () => {
    page({ "x-simetra-request-id": RID })
    verifySession.mockRejectedValue(new Error("db.internal"))
    expect(await sessionClaims()).toBeNull()
    expect(journal.named("host.session")).toMatchObject([
      { SeverityText: "ERROR", Attributes: { requestId: RID } },
    ])
    expect(JSON.stringify(journal.lines)).not.toContain("db.internal")
  })

  it("carries the trace fields of a valid traceparent and none for an invalid one", async () => {
    const trace = "0af7651916cd43dd8448eb211c80319c"
    const span = "b7ad6b7169203331"
    verifySession.mockRejectedValue(new Error("x"))
    page({
      "x-simetra-request-id": RID,
      traceparent: `00-${trace}-${span}-01`,
    })
    await sessionClaims()
    page({ "x-simetra-request-id": RID, traceparent: "garbage" })
    await sessionClaims()
    const [valid, invalid] = journal.named("host.session")
    // Трасові поля запису — `TraceId`/`SpanId` моделі логів, не `Attributes`
    expect(valid).toMatchObject({ TraceId: trace, SpanId: span })
    expect(invalid).toBeDefined()
    expect(invalid).not.toHaveProperty("TraceId")
    expect(invalid).not.toHaveProperty("SpanId")
  })

  it("carries the exception text in the cause in the full mode", async () => {
    vi.stubEnv("SIMETRA_JOURNAL_FULL", "1")
    vi.resetModules()
    const { sessionClaims: fresh } = await import("../src/server/session")
    page({ "x-simetra-request-id": RID })
    verifySession.mockRejectedValue(new Error("db.internal"))
    expect(await fresh()).toBeNull()
    expect(journal.named("host.session")).toMatchObject([
      { Attributes: { requestId: RID, "cause.message": "db.internal" } },
    ])
  })
})
