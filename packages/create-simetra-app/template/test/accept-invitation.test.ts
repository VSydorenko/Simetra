import { createElement } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

vi.mock("../src/server/invitation-fn", () => ({
  acceptInvitationFn: vi.fn(),
  workspacesFn: vi.fn(),
}))

import {
  acceptFromFragment,
  secretFromFragment,
  type AcceptDeps,
} from "../src/accept-invitation"
import { AcceptInvitationView } from "../src/accept-invitation-view"

const SECRET = "s3cr3t-token"

function deps(over: Partial<AcceptDeps> = {}) {
  const call = vi.fn().mockResolvedValue({ ok: true, value: {} })
  const clearFragment = vi.fn()
  const all: AcceptDeps = {
    hash: () => `#${SECRET}`,
    call,
    clearFragment,
    ...over,
  }
  return { all, call, clearFragment }
}

describe("secretFromFragment", () => {
  it("takes the secret from the fragment, an empty fragment is none", () => {
    expect(secretFromFragment(`#${SECRET}`)).toBe(SECRET)
    expect(secretFromFragment("#")).toBeUndefined()
    expect(secretFromFragment("")).toBeUndefined()
  })
})

describe("acceptFromFragment", () => {
  it("sends the fragment secret only in the request data", async () => {
    const { all, call } = deps()
    expect(await acceptFromFragment(all)).toEqual({ ok: true })
    expect(call).toHaveBeenCalledTimes(1)
    expect(call).toHaveBeenCalledWith({ data: { secret: SECRET } })
  })

  it("reads the fragment at the user action, not before", async () => {
    const hash = vi.fn(() => `#${SECRET}`)
    const { all, call } = deps({ hash })
    expect(hash).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
    await acceptFromFragment(all)
    expect(hash).toHaveBeenCalledTimes(1)
  })

  it("calls nothing without a secret in the fragment", async () => {
    const { all, call } = deps({ hash: () => "" })
    expect(await acceptFromFragment(all)).toEqual({
      ok: false,
      code: "invitation.invalid",
      fate: "not_applied",
    })
    expect(call).not.toHaveBeenCalled()
  })

  it("clears the fragment after an attempt, success or failure", async () => {
    const ok = deps()
    await acceptFromFragment(ok.all)
    expect(ok.clearFragment).toHaveBeenCalledTimes(1)
    const bad = deps({ call: vi.fn().mockRejectedValue(new Error(SECRET)) })
    expect(await acceptFromFragment(bad.all)).toEqual({
      ok: false,
      code: "command.internal",
      fate: "unknown",
    })
    expect(bad.clearFragment).toHaveBeenCalledTimes(1)
  })

  it("surfaces only the refusal code and the fate of the route", async () => {
    const { all } = deps({
      call: vi.fn().mockResolvedValue({
        ok: false,
        code: "invitation.rate-limited",
        fate: "not_applied",
      }),
    })
    expect(await acceptFromFragment(all)).toEqual({
      ok: false,
      code: "invitation.rate-limited",
      fate: "not_applied",
    })
  })

  it.each([undefined, "maybe", null])(
    "reads a refusal with the fate %j as unknown",
    async (fate) => {
      const { all } = deps({
        call: vi.fn().mockResolvedValue({
          ok: false,
          code: "invitation.rate-limited",
          fate,
        }),
      })
      expect(await acceptFromFragment(all)).toEqual({
        ok: false,
        code: "invitation.rate-limited",
        fate: "unknown",
      })
    }
  )
})

describe("AcceptInvitationView", () => {
  it("accepts nothing on render: the call waits for the button", () => {
    const accept = vi.fn()
    const html = renderToString(createElement(AcceptInvitationView, { accept }))
    expect(accept).not.toHaveBeenCalled()
    expect(html).toContain("<button")
    expect(html).not.toContain(SECRET)
  })
})
