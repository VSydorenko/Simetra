import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useJournalCapture } from "./journal-capture"

const readSession = vi.hoisted(() => vi.fn())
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
vi.mock("../src/server/auth", () => ({ readSession }))

const journal = useJournalCapture()
let pageSession: typeof import("../src/server/session").pageSession

const APP = "https://app.test"
const USER = {
  claims: { sub: "u1", is_anonymous: false },
  user: { subject: "u1", name: "Ann Lee" },
}

const page = (headers: Record<string, string> = {}) => {
  request.current = new Request(`${APP}/clients`, { headers })
}

const RID = "11111111-1111-4111-8111-111111111111"

beforeEach(async () => {
  readSession.mockReset().mockResolvedValue(USER)
  ;({ pageSession } = await import("../src/server/session"))
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe("the session of a page (SSR)", () => {
  it("reads the session of the current request without the origin rule", async () => {
    page({ "sec-fetch-site": "cross-site", origin: "https://evil.test" })
    expect(await pageSession()).toEqual(USER)
    expect(readSession).toHaveBeenCalledTimes(1)
  })

  it("is wrapped by createServerOnlyFn", () => {
    expect(wrap.wrapped).toContain(pageSession)
  })

  it("keeps the anonymous and error rules", async () => {
    page()
    readSession.mockResolvedValue({
      ...USER,
      claims: { sub: "u1", is_anonymous: true },
    })
    expect(await pageSession()).toBeNull()
    readSession.mockRejectedValue(new Error("db.internal"))
    expect(await pageSession()).toBeNull()
  })

  it("journals host.session with the requestId of the boundary, the text only in the cause", async () => {
    page({ "x-simetra-request-id": RID })
    readSession.mockRejectedValue(new Error("db.internal"))
    expect(await pageSession()).toBeNull()
    expect(journal.named("host.session")).toMatchObject([
      { SeverityText: "ERROR", Attributes: { requestId: RID } },
    ])
    expect(JSON.stringify(journal.lines)).not.toContain("db.internal")
  })

  it("carries the trace fields of a valid traceparent and none for an invalid one", async () => {
    const trace = "0af7651916cd43dd8448eb211c80319c"
    const span = "b7ad6b7169203331"
    readSession.mockRejectedValue(new Error("x"))
    page({
      "x-simetra-request-id": RID,
      traceparent: `00-${trace}-${span}-01`,
    })
    await pageSession()
    page({ "x-simetra-request-id": RID, traceparent: "garbage" })
    await pageSession()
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
    const { pageSession: fresh } = await import("../src/server/session")
    page({ "x-simetra-request-id": RID })
    readSession.mockRejectedValue(new Error("db.internal"))
    expect(await fresh()).toBeNull()
    expect(journal.named("host.session")).toMatchObject([
      { Attributes: { requestId: RID, "cause.message": "db.internal" } },
    ])
  })
})
