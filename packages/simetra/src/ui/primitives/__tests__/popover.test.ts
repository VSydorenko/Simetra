// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import { pressEscape, settleFocus } from "../../__tests__/dialog.support"
import { Popover } from "../popover"

afterEach(cleanup)

it.each([
  ["the content goes when it is closed", {}, [0, 1, 0, ""]],
  [
    "`keepsContent`: mounted by the first opening, and what is typed stays",
    { keepsContent: true },
    [0, 1, 1, "typed"],
  ],
])("%s", async (_, props, expected) => {
  const { container } = render(
    createElement(Popover, {
      ...{ trigger: "Open", label: "Content", ...props },
      children: () => createElement("input", { defaultValue: "" }),
    })
  )
  const inputs = () =>
    document.querySelectorAll<HTMLInputElement>(".simetra-popover input")
  const open = async () => {
    await act(async () => container.querySelector("button")!.click())
    await settleFocus()
  }
  const seen: unknown[] = [inputs().length]
  await open()
  seen.push(inputs().length)
  fireEvent.change(inputs()[0]!, { target: { value: "typed" } })
  act(pressEscape)
  await settleFocus()
  seen.push(inputs().length)
  expect(container.querySelector("button")!.getAttribute("aria-expanded")).toBe(
    "false"
  )
  await open()
  seen.push(inputs()[0]!.value)
  expect(seen).toEqual(expected)
})
