import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest"
import { CommandFailure } from "simetra/model"

const verifySession = vi.hoisted(() => vi.fn())
const acceptInvitation = vi.hoisted(() => vi.fn())
const workspaces = vi.hoisted(() => vi.fn())
const withRequest = vi.hoisted(() => vi.fn())

vi.mock("../src/server/auth", () => ({ verifySession }))
vi.mock("../src/server/runtime", () => ({
  getRuntime: async () => ({ withRequest }),
}))

import {
  handleAcceptInvitation,
  handleWorkspaces,
} from "../src/server/invitation-request"

const APP = "https://app.test"
const USER = { sub: "u1", is_anonymous: false }
const SECRET = "s3cr3t-token"
const ACCEPTED = { scopeKind: "tenant", scope: "t1", member: "m1" }

function post(headers: Record<string, string>, query = "") {
  return new Request(`${APP}/_serverFn/x${query}`, { method: "POST", headers })
}

let consoleError: MockInstance<typeof console.error>

beforeEach(() => {
  vi.stubEnv("SIMETRA_APP_ORIGIN", APP)
  verifySession.mockReset().mockResolvedValue(USER)
  acceptInvitation.mockReset().mockResolvedValue(ACCEPTED)
  workspaces.mockReset().mockResolvedValue([])
  withRequest
    .mockReset()
    .mockImplementation(() => ({ acceptInvitation, workspaces }))
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe("handleAcceptInvitation", () => {
  it("passes the body secret and the HTTP origin, never inProcess", async () => {
    const response = await handleAcceptInvitation(
      post({ origin: APP, "sec-fetch-site": "same-origin" }),
      { secret: SECRET }
    )
    expect(response).toEqual({ ok: true, value: ACCEPTED })
    expect(acceptInvitation).toHaveBeenCalledWith(USER, SECRET, {
      expectedOrigin: APP,
      origin: APP,
      secFetchSite: "same-origin",
    })
  })

  it("never takes the secret from the URL", async () => {
    const response = await handleAcceptInvitation(
      post({ origin: APP }, `/${SECRET}?secret=${SECRET}`),
      {}
    )
    expect(response).toEqual({
      ok: false,
      code: "command.invalid",
      fate: "not_applied",
    })
    expect(acceptInvitation).not.toHaveBeenCalled()
  })

  it.each([undefined, null, "x", { secret: 1 }, { secret: "" }])(
    "refuses a body without a string secret: %j",
    async (data) => {
      expect(await handleAcceptInvitation(post({ origin: APP }), data)).toEqual(
        { ok: false, code: "command.invalid", fate: "not_applied" }
      )
      expect(acceptInvitation).not.toHaveBeenCalled()
    }
  )

  it("refuses a foreign origin before any session step", async () => {
    const response = await handleAcceptInvitation(
      post({ origin: "https://evil.test" }),
      { secret: SECRET }
    )
    expect(response).toEqual({
      ok: false,
      code: "command.forbidden",
      fate: "not_applied",
    })
    expect(verifySession).not.toHaveBeenCalled()
    expect(acceptInvitation).not.toHaveBeenCalled()
  })

  it("refuses without a session", async () => {
    verifySession.mockResolvedValue(null)
    expect(
      await handleAcceptInvitation(post({ origin: APP }), { secret: SECRET })
    ).toEqual({
      ok: false,
      code: "command.unauthenticated",
      fate: "not_applied",
    })
    expect(acceptInvitation).not.toHaveBeenCalled()
  })

  it("refuses with not_applied when the session step throws, before the method", async () => {
    verifySession.mockRejectedValue(new Error("auth down"))
    expect(
      await handleAcceptInvitation(post({ origin: APP }), { secret: SECRET })
    ).toEqual({ ok: false, code: "command.internal", fate: "not_applied" })
    expect(acceptInvitation).not.toHaveBeenCalled()
  })

  it.each(["applied", "not_applied", "unknown"] as const)(
    "maps a command failure to its code and passes its fate %s",
    async (fate) => {
      acceptInvitation.mockRejectedValue(
        new CommandFailure({ code: "invitation.rate-limited", fate })
      )
      expect(
        await handleAcceptInvitation(post({ origin: APP }), { secret: SECRET })
      ).toEqual({ ok: false, code: "invitation.rate-limited", fate })
    }
  )

  it("a command failure without a fate is unknown", async () => {
    acceptInvitation.mockRejectedValue(
      new CommandFailure({ code: "invitation.rate-limited" })
    )
    expect(
      await handleAcceptInvitation(post({ origin: APP }), { secret: SECRET })
    ).toEqual({ ok: false, code: "invitation.rate-limited", fate: "unknown" })
  })

  it("keeps the secret out of the response and the log on a crash", async () => {
    acceptInvitation.mockRejectedValue(new Error(`boom ${SECRET}`))
    const response = await handleAcceptInvitation(post({ origin: APP }), {
      secret: SECRET,
    })
    expect(response).toEqual({
      ok: false,
      code: "command.internal",
      fate: "unknown",
    })
    // JSON.stringify не бачить полів Error: розгортаємо вручну
    const logged = consoleError.mock.calls
      .flat()
      .map((arg) => (arg instanceof Error ? `${arg.stack}` : String(arg)))
      .join("\n")
    expect(logged).not.toContain(SECRET)
  })
})

describe("request context", () => {
  const RID = "33333333-3333-4333-8333-333333333333"
  const withId = () => post({ origin: APP, "x-simetra-request-id": RID })

  it("accepts over withRequest with the requestId of the boundary, body unchanged", async () => {
    const response = await handleAcceptInvitation(withId(), { secret: SECRET })
    expect(withRequest).toHaveBeenCalledWith({ requestId: RID })
    expect(response).toEqual({ ok: true, value: ACCEPTED })
  })

  it("lists workspaces over withRequest with the requestId of the boundary", async () => {
    await handleWorkspaces(withId())
    expect(withRequest).toHaveBeenCalledWith({ requestId: RID })
    expect(workspaces).toHaveBeenCalledTimes(1)
  })
})

describe("handleWorkspaces", () => {
  it("answers the runtime workspaces for a session", async () => {
    workspaces.mockResolvedValue([{ scopeKind: "tenant" }])
    expect(await handleWorkspaces(post({ origin: APP }))).toEqual({
      ok: true,
      value: [{ scopeKind: "tenant" }],
    })
    expect(workspaces).toHaveBeenCalledWith(USER, {
      expectedOrigin: APP,
      origin: APP,
    })
  })

  it("refuses a foreign origin and a missing session", async () => {
    expect(
      await handleWorkspaces(post({ origin: "https://evil.test" }))
    ).toEqual({ ok: false, code: "command.forbidden" })
    verifySession.mockResolvedValue(null)
    expect(await handleWorkspaces(post({ origin: APP }))).toEqual({
      ok: false,
      code: "command.unauthenticated",
    })
    expect(workspaces).not.toHaveBeenCalled()
  })
})
