import { describe, expect, it, vi, afterEach } from "vitest"
import { renderToString } from "react-dom/server"
import { en } from "simetra/ui/model"
import { createElement, type ReactElement } from "react"
import { codedError, errorCode, sanitizeMatchErrors } from "../src/host-errors"
import { CopyCodeButton, RootError } from "../src/root-view"
import { expectNoRawCode } from "./visible-text"

const SECRET = 'connection to "db.internal.example" role simetra_runtime failed'

describe("errorCode", () => {
  it("takes a code from `code` or from a message that is a code", () => {
    expect(errorCode({ code: "data.full-too-large", message: SECRET })).toBe(
      "data.full-too-large"
    )
    expect(errorCode(new Error("command.unavailable"))).toBe(
      "command.unavailable"
    )
  })

  it("everything else is the generic code, never the text", () => {
    for (const error of [
      new Error(SECRET),
      SECRET,
      { code: SECRET },
      { code: "ECONNREFUSED" },
      null,
      undefined,
    ]) {
      expect(errorCode(error)).toBe("command.internal")
    }
  })
})

describe("sanitizeMatchErrors", () => {
  it("replaces the error with a code-only one and logs the original", () => {
    const original = new Error(SECRET)
    const match: { error?: unknown } = { error: original }
    const log = vi.fn()
    sanitizeMatchErrors([match, {}], log)
    expect(log).toHaveBeenCalledExactlyOnceWith(original)
    expect(match.error).toBeInstanceOf(Error)
    expect((match.error as Error).message).toBe("command.internal")
    expect(JSON.stringify(match.error)).not.toContain("db.internal")
  })

  it("keeps the code of a coded error and a non-Error value gets a code too", () => {
    const coded: { error?: unknown } = { error: { code: "command.forbidden" } }
    const thrownString: { error?: unknown } = { error: SECRET }
    sanitizeMatchErrors([coded, thrownString], () => undefined)
    expect((coded.error as Error).message).toBe("command.forbidden")
    expect((thrownString.error as Error).message).toBe("command.internal")
  })

  it("a second pass over an already coded error logs nothing", () => {
    const match: { error?: unknown } = { error: codedError("command.internal") }
    const log = vi.fn()
    sanitizeMatchErrors([match], log)
    expect(log).not.toHaveBeenCalled()
  })
})

function rootHtml(error: unknown): string {
  return renderToString(
    createElement(RootError, { error: error as Error, reset: () => undefined })
  )
}

describe("RootError", () => {
  it("shows the outcome text, keeps the code in data-simetra-error and never shows the message", () => {
    const html = rootHtml(new Error(SECRET))
    expect(html).toContain('data-simetra-error="command.internal"')
    expect(html).toContain(en["outcome.serverFault"])
    expect(html).toContain(">Copy code</button>")
    expectNoRawCode(html)
    expect(html).not.toContain("db.internal")
    expect(html).not.toContain("simetra_runtime")
  })

  it("takes the text of the code it was given", () => {
    const html = rootHtml({ code: "command.unauthenticated" })
    expect(html).toContain('data-simetra-error="command.unauthenticated"')
    expect(html).toContain(en["outcome.unauthenticated"])
    expectNoRawCode(html)
  })

  it("reads an unknown code as an internal fault and leaves the attribute as it is", () => {
    const html = rootHtml(new Error("command.made-up"))
    expect(html).toContain('data-simetra-error="command.made-up"')
    expect(html).toContain(en["outcome.serverFault"])
    expectNoRawCode(html)
  })

  // Незнайомий `data.*` без звуження читався б як помилка викликача
  it("reads an unknown data code as an internal fault too", () => {
    expect(rootHtml({ code: "data.made-up" })).toContain(
      en["outcome.serverFault"]
    )
  })
})

describe("CopyCodeButton", () => {
  afterEach(() => vi.unstubAllGlobals())

  const click = (code: string) =>
    (CopyCodeButton({ code }).props as { onClick: () => void }).onClick()

  it("copies the code", () => {
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    click("command.made-up")
    expect(writeText).toHaveBeenCalledWith("command.made-up")
  })

  it("does nothing without a clipboard (insecure context)", () => {
    vi.stubGlobal("navigator", {})
    expect(() => click("command.internal")).not.toThrow()
  })

  it("is what RootError offers, with the code of the attribute", () => {
    const element = RootError({
      error: new Error("command.made-up"),
      reset: () => undefined,
    })
    const children = (element.props as { children: ReactElement[] }).children
    expect(
      children.find((child) => child.type === CopyCodeButton)?.props
    ).toEqual({ code: "command.made-up" })
  })
})
