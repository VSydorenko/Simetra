// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { en } from "simetra/ui/model"
import {
  answer,
  askedQuestion,
  pressEscape,
  settleFocus,
} from "../../__tests__/dialog.support"
import { Dialog, Question } from "../dialog"

afterEach(cleanup)

const backdrops = () =>
  document.querySelectorAll<HTMLElement>(".simetra-dialog__backdrop")
const theWindow = () => screen.queryByRole("dialog", { name: "Record" })

/** A page whose button opens a window; closing it may ask a question first. */
function page(options: { asks?: boolean; refuses?: boolean } = {}) {
  const onClose = vi.fn()
  const onStay = vi.fn()
  function Host() {
    const [open, setOpen] = useState(false)
    const [asking, setAsking] = useState(false)
    return createElement(
      "div",
      null,
      createElement("button", { onClick: () => setOpen(true) }, "open"),
      createElement("button", null, "row"),
      open
        ? createElement(
            Dialog,
            {
              label: "Record",
              actions: createElement("button", null, "action"),
              onClose() {
                onClose()
                if (options.asks) setAsking(true)
                else if (!options.refuses) setOpen(false)
              },
              finalFocus: () => screen.getByText("row"),
            },
            createElement("input", { "aria-label": "title" }),
            asking
              ? createElement(Question, {
                  "data-region": "test-question",
                  title: "Leave?",
                  text: "Entered values go.",
                  stay: "Stay",
                  leave: "Leave",
                  onStay() {
                    onStay()
                    setAsking(false)
                  },
                  onLeave: () => setOpen(false),
                })
              : null
          )
        : null
    )
  }
  render(createElement(Host))
  screen.getByText("open").focus()
  fireEvent.click(screen.getByText("open"))
  return { onClose, onStay }
}

/**
 * `detail` — the place of the press in its series, as the browser counts. `0`
 * by default: after a counted press Base UI returns the focus only where
 * `focus` reads `preventScroll`, and jsdom does not read it.
 */
const pressOutside = (backdrop: HTMLElement, detail = 0) => {
  fireEvent.pointerDown(backdrop, { pointerType: "mouse" })
  // `false` — фокус натиском не рухається.
  const moves = fireEvent.mouseDown(backdrop, { detail })
  fireEvent.click(backdrop, { detail })
  return moves
}

const WAYS: [string, () => void][] = [
  ["Esc", pressEscape],
  ["a press outside", () => void pressOutside(backdrops()[0]!)],
  [
    "the button",
    () => void fireEvent.click(screen.getByLabelText(en["action.close"])),
  ],
]

describe("Dialog", () => {
  it("opens with a name, the actions before «Close», and the entering style", async () => {
    page()
    const window = theWindow()!
    expect(window.hasAttribute("data-starting-style")).toBe(true)
    expect(backdrops()[0]!.hasAttribute("data-starting-style")).toBe(true)
    expect(
      [...window.querySelectorAll("button")].map(
        (b) => b.getAttribute("aria-label") ?? b.textContent
      )
    ).toEqual(["action", en["action.close"]])
    await settleFocus()
    expect(window.hasAttribute("data-starting-style")).toBe(false)
    // Диктор каже назву вікна, а дії шапки — наступні за Tab.
    expect(document.activeElement).toBe(window)
  })

  it.each(WAYS)(
    "%s asks the owner once, and the focus goes where it says",
    async (_, close) => {
      const { onClose } = page()
      await settleFocus()
      close()
      expect(onClose).toHaveBeenCalledOnce()
      expect(theWindow()).toBeNull()
      await settleFocus()
      expect(document.activeElement).toBe(screen.getByText("row"))
    }
  )

  it.each(WAYS)(
    "%s leaves the window open when the owner refuses, and can ask again",
    async (_, close) => {
      const { onClose } = page({ refuses: true })
      await settleFocus()
      for (const times of [1, 2]) {
        close()
        await settleFocus()
        expect(onClose).toHaveBeenCalledTimes(times)
        expect(theWindow()!.hasAttribute("data-open")).toBe(true)
        expect(theWindow()!.hasAttribute("data-ending-style")).toBe(false)
      }
    }
  )
})

describe("a double press that opened the window", () => {
  it("its second press lands outside and closes nothing; the next one closes", async () => {
    const { onClose } = page()
    await settleFocus()
    pressOutside(backdrops()[0]!, 2)
    expect(onClose).not.toHaveBeenCalled()
    pressOutside(backdrops()[0]!, 1)
    expect(onClose).toHaveBeenCalledOnce()
    expect(theWindow()).toBeNull()
  })
})

describe("Question", () => {
  it("stays after the Esc that asked for it; the next Esc is «Stay» and returns the focus", async () => {
    const { onClose, onStay } = page({ asks: true })
    await settleFocus()
    const title = screen.getByLabelText("title")
    title.focus()
    pressEscape()
    await settleFocus()
    expect(askedQuestion()?.textContent).toContain("Leave?")
    expect(document.activeElement).toBe(screen.getByText("Stay"))
    expect(onStay).not.toHaveBeenCalled()

    pressEscape()
    expect(askedQuestion()).toBeNull()
    expect(onStay).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    expect(theWindow()).not.toBeNull()
    await settleFocus()
    expect(document.activeElement).toBe(title)
  })

  it("a press outside answers nothing and takes no focus", async () => {
    const { onClose, onStay } = page({ asks: true })
    await settleFocus()
    pressEscape()
    await settleFocus()
    // Своє затемнення є і в питання з вікна.
    expect(backdrops()).toHaveLength(2)
    expect(pressOutside(backdrops()[1]!)).toBe(false)
    expect(askedQuestion()).not.toBeNull()
    expect(onStay).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("is named by its title and described by its text; «Leave» acts", async () => {
    page({ asks: true })
    await settleFocus()
    pressEscape()
    await settleFocus()
    expect(
      screen.getByRole("alertdialog", {
        name: "Leave?",
        description: "Entered values go.",
      })
    ).toBe(askedQuestion())
    answer("Leave")
    expect(theWindow()).toBeNull()
  })
})
