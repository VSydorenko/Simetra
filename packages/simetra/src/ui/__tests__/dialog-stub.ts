import { act, fireEvent } from "@testing-library/react"
import { afterAll, beforeAll } from "vitest"

/*
 * jsdom не має `showModal` і `close`: заглушка тримає правила HTML, на які
 * спирається хост. Фокус повертає лише `close()` елемента, що ще в документі,
 * — прибраний без `close()` діалог його губить, як і в браузері.
 */

const focusedBefore = new WeakMap<HTMLDialogElement, Element | null>()

function showModal(this: HTMLDialogElement) {
  if (this.open || !this.isConnected)
    throw new DOMException("showModal", "InvalidStateError")
  focusedBefore.set(this, document.activeElement)
  this.setAttribute("open", "")
  this.querySelector<HTMLElement>("button")?.focus()
}

function close(this: HTMLDialogElement) {
  if (!this.open) return
  this.removeAttribute("open")
  const before = focusedBefore.get(this)
  if (this.isConnected && before instanceof HTMLElement) before.focus()
  setTimeout(() => this.dispatchEvent(new Event("close")), 0)
}

/** Gives `<dialog>` its modal methods for the tests of the calling file. */
export function stubDialog() {
  const proto = HTMLDialogElement.prototype
  beforeAll(() => void Object.assign(proto, { showModal, close }))
  afterAll(() => {
    for (const name of ["showModal", "close"])
      Reflect.deleteProperty(proto, name)
  })
}

/**
 * `Esc` over an open dialog: the browser fires `cancel` and closes it. A
 * browser may skip `cancel` on a repeated `Esc` (`silent`).
 */
export function pressEscape(dialog: HTMLDialogElement, silent = false) {
  if (silent || dialog.dispatchEvent(new Event("cancel", { cancelable: true })))
    dialog.close()
}

/** «Discard» in the question a card asks before the entered values go. */
export function confirmDiscard() {
  const buttons = document.querySelectorAll(
    'dialog[data-region="exit-question"] button'
  )
  if (buttons.length !== 2) throw new Error("the card asks nothing")
  act(() => void fireEvent.click(buttons[1]!))
}
