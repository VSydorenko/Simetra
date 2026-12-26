import { act, fireEvent } from "@testing-library/react"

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
