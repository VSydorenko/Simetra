import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useJournalCapture } from "./journal-capture"

const verifySession = vi.hoisted(() => vi.fn())
const acceptInvitation = vi.hoisted(() => vi.fn())
const workspaces = vi.hoisted(() => vi.fn())
const withRequest = vi.hoisted(() => vi.fn())

vi.mock("../src/server/auth", () => ({ verifySession }))
vi.mock("../src/server/runtime", () => ({
  getRuntime: async () => ({ withRequest }),
}))

// Повний режим: саме в ньому секрет мав би протекти через причину (І3)
const journal = useJournalCapture({ SIMETRA_JOURNAL_FULL: "1" })
// Класи з того самого графа модулів, що й місце: після `resetModules` старі
// дали б хибний `instanceof`
let CommandFailure: typeof import("simetra/model").CommandFailure
let handleAcceptInvitation: typeof import("../src/server/invitation-request").handleAcceptInvitation
let handleWorkspaces: typeof import("../src/server/invitation-request").handleWorkspaces

const APP = "https://app.test"
const USER = { sub: "u1", is_anonymous: false }
const SECRET = "s3cr3t-token"
const ACCEPTED = { scopeKind: "tenant", scope: "t1", member: "m1" }

function post(headers: Record<string, string>, query = "") {
  return new Request(`${APP}/_serverFn/x${query}`, { method: "POST", headers })
}

beforeEach(async () => {
  ;({ CommandFailure } = await import("simetra/model"))
  ;({ handleAcceptInvitation, handleWorkspaces } =
    await import("../src/server/invitation-request"))
  vi.stubEnv("SIMETRA_APP_ORIGIN", APP)
  verifySession.mockReset().mockResolvedValue(USER)
  acceptInvitation.mockReset().mockResolvedValue(ACCEPTED)
  workspaces.mockReset().mockResolvedValue([])
  withRequest
    .mockReset()
    .mockImplementation(() => ({ acceptInvitation, workspaces }))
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

  // Чуже значення поля не стає ні `not_applied`, ні собою: звуження — T0.
  it("a command failure with a fate outside the write fates is unknown", async () => {
    acceptInvitation.mockRejectedValue(
      new CommandFailure({
        code: "invitation.rate-limited",
        fate: "maybe" as never,
      })
    )
    expect(
      await handleAcceptInvitation(post({ origin: APP }), { secret: SECRET })
    ).toEqual({ ok: false, code: "invitation.rate-limited", fate: "unknown" })
  })

  it("a command failure without a fate is unknown", async () => {
    acceptInvitation.mockRejectedValue(
      new CommandFailure({ code: "invitation.rate-limited" })
    )
    expect(
      await handleAcceptInvitation(post({ origin: APP }), { secret: SECRET })
    ).toEqual({ ok: false, code: "invitation.rate-limited", fate: "unknown" })
  })

  // І3: подія є й у повному режимі, але без причини; секрет не в рядку
  it("keeps the secret out of the response and the journal on a crash, also in the full mode", async () => {
    acceptInvitation.mockRejectedValue(new Error(`boom ${SECRET}`))
    const response = await handleAcceptInvitation(post({ origin: APP }), {
      secret: SECRET,
    })
    expect(response).toEqual({
      ok: false,
      code: "command.internal",
      fate: "unknown",
    })
    // Спершу доводимо наявність події, потім відсутність причини й секрету
    expect(journal.named("host.invitation")).toMatchObject([
      { SeverityText: "ERROR", Attributes: { "attributes.error": "Error" } },
    ])
    const [line] = journal.named("host.invitation")
    expect(
      Object.keys(line!.Attributes).filter((key) => key.startsWith("cause."))
    ).toEqual([])
    expect(JSON.stringify(journal.lines)).not.toContain(SECRET)
  })

  it("never writes the exception name outside the closed list", async () => {
    const hostile = new Error("x")
    hostile.name = `Err ${SECRET}`
    acceptInvitation.mockRejectedValue(hostile)
    await handleAcceptInvitation(post({ origin: APP }), { secret: SECRET })
    expect(journal.named("host.invitation")).toMatchObject([
      { Attributes: { "attributes.error": "Error" } },
    ])
    expect(JSON.stringify(journal.lines)).not.toContain(SECRET)
  })

  it("names an exception class from the closed list and carries the requestId", async () => {
    const RID = "44444444-4444-4444-8444-444444444444"
    workspaces.mockRejectedValue(new TypeError("t"))
    await handleWorkspaces(post({ origin: APP, "x-simetra-request-id": RID }))
    expect(journal.named("host.invitation")).toMatchObject([
      {
        Attributes: { "attributes.error": "TypeError", requestId: RID },
      },
    ])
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
