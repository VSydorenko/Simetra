import { act, fireEvent, screen } from "@testing-library/react"
import { en } from "simetra/ui/model"

/** The question a card asks now; it stands in a portal, outside of the card. */
export const askedQuestion = () =>
  document.querySelector<HTMLElement>('[role="alertdialog"]')

/** Presses the button of the open question with this text. */
export function answer(label: string) {
  const button = [...(askedQuestion()?.querySelectorAll("button") ?? [])].find(
    (b) => b.textContent === label
  )
  if (button === undefined) throw new Error(`no question offers «${label}»`)
  fireEvent.click(button)
}

/** «Discard» in the question a card asks before the entered values go. */
export function confirmDiscard() {
  const buttons = document.querySelectorAll(
    '[data-region="exit-question"] button'
  )
  if (buttons.length !== 2) throw new Error("the card asks nothing")
  fireEvent.click(buttons[1]!)
}

/** `Esc` where the browser sends it: to the focused element. */
export const pressEscape = () =>
  void fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  })

/**
 * Waits for the focus of a dialog that opened or closed: Base UI moves it in
 * the next frame.
 */
export const settleFocus = () =>
  act(async () => {
    for (let frame = 0; frame < 2; frame++)
      await new Promise((done) => requestAnimationFrame(done))
  })

/**
 * A press of the mouse as the browser sends it; `detail` is its place in the
 * series. `true` when it reached the element.
 */
export function pressMouse(element: Element, detail = 1) {
  let reached = false
  const seen = () => void (reached = true)
  element.addEventListener("click", seen)
  act(() => {
    fireEvent.pointerDown(element, { pointerType: "mouse" })
    fireEvent.mouseDown(element, { detail })
    fireEvent.mouseUp(element, { detail })
    fireEvent.click(element, { detail })
  })
  element.removeEventListener("click", seen)
  return reached
}

/**
 * A new press beside everything: a dialog of the previous test, gone with it,
 * still waits for the rest of the press that closed it.
 */
export const newPress = () => void fireEvent.mouseDown(document.body)

export const backdrops = () =>
  document.querySelectorAll<HTMLElement>(".simetra-dialog__backdrop")

/**
 * `detail` — the place of the press in its series, as the browser counts. `0`
 * by default: after a counted press Base UI returns the focus only where
 * `focus` reads `preventScroll`, and jsdom does not read it.
 */
export const pressOutside = (backdrop: HTMLElement, detail = 0) => {
  fireEvent.pointerDown(backdrop, { pointerType: "mouse" })
  // `false` — фокус натиском не рухається.
  const moves = fireEvent.mouseDown(backdrop, { detail })
  fireEvent.click(backdrop, { detail })
  return moves
}

/** Every way a person closes the one open window. */
export const CLOSE_WAYS: [string, () => void][] = [
  ["Esc", pressEscape],
  ["a press outside", () => void pressOutside(backdrops()[0]!)],
  [
    "the button",
    () => void fireEvent.click(screen.getByLabelText(en["action.close"])),
  ],
]
