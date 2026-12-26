// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { en } from "simetra/ui/model"
import {
  answer,
  askedQuestion,
  backdrops,
  CLOSE_WAYS,
  newPress,
  pressEscape,
  pressMouse,
  pressOutside,
  settleFocus,
} from "../../__tests__/dialog.support"
import { Dialog, Question } from "../dialog"

afterEach(() => {
  cleanup()
  newPress()
})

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

  it.each(CLOSE_WAYS)(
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

  it.each(CLOSE_WAYS)(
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

describe("the rest of a press that closed the window", () => {
  const closed = async () => {
    page()
    await settleFocus()
    pressMouse(screen.getByLabelText(en["action.close"]))
    expect(theWindow()).toBeNull()
    return screen.getByText("row")
  }

  it("a double or triple press does not reach what was under it; a new one does", async () => {
    const under = await closed()
    expect(pressMouse(under, 2)).toBe(false)
    expect(pressMouse(under, 3)).toBe(false)
    expect(pressMouse(under, 1)).toBe(true)
    // Подвійний натиск самої сторінки — її власний.
    expect(pressMouse(under, 2)).toBe(true)
  })

  it("does not take the focus either", async () => {
    const under = await closed()
    expect(fireEvent.mouseDown(under, { detail: 2 })).toBe(false)
  })

  it("a held key does nothing; the next press of a key works", async () => {
    const under = await closed()
    const onKey = vi.fn()
    under.addEventListener("keydown", onKey)
    // На повторений Enter браузер натискає кнопку під фокусом.
    const enter = (repeat: boolean) =>
      fireEvent.keyDown(under, { key: "Enter", repeat })
    expect(enter(true)).toBe(false)
    expect(onKey).not.toHaveBeenCalled()
    expect(enter(false)).toBe(true)
    expect(enter(true)).toBe(true)
    expect(onKey).toHaveBeenCalledTimes(2)
  })
})

describe("Question", () => {
  it("the rest of the press that asked it answers nothing; a new press and a keyboard one do", async () => {
    const { onClose, onStay } = page({ asks: true })
    await settleFocus()
    pressMouse(screen.getByLabelText(en["action.close"]))
    expect(onClose).toHaveBeenCalledOnce()
    expect(askedQuestion()).not.toBeNull()
    pressMouse(screen.getByText("Leave"), 2)
    expect(askedQuestion()).not.toBeNull()
    expect(
      fireEvent.keyDown(screen.getByText("Stay"), {
        key: "Enter",
        repeat: true,
      })
    ).toBe(false)
    expect(askedQuestion()).not.toBeNull()
    expect(onStay).not.toHaveBeenCalled()
    // Натиск із клавіатури має `detail` 0.
    answer("Leave")
    expect(theWindow()).toBeNull()
  })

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
