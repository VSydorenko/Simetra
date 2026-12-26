// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { DataRuntimeProvider } from "simetra/data/react"
import {
  createRuntimeHolder,
  type RuntimeHolder,
} from "../../../data/runtime/holder"
import type { DataRuntime } from "../../../data/runtime/runtime"
import { DeviceSettingsProvider, useDeviceSetting } from "../device-settings"
import { INITIAL_SETTINGS, type FirstFrameSettings } from "../device-store"

const runtimeOf = (subject: string) =>
  ({ subject, dispose: () => {} }) as DataRuntime

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute("data-theme")
  document.documentElement.removeAttribute("data-density")
})

function probe(holder: RuntimeHolder, firstFrame?: FirstFrameSettings) {
  const frames: string[] = []
  const set: { theme?: (value: "light" | "dark" | "system") => void } = {}
  const Probe = () => {
    const [theme, setTheme] = useDeviceSetting("theme")
    set.theme = setTheme
    frames.push(theme)
    return createElement("i", null, theme)
  }
  const element = createElement(
    DataRuntimeProvider,
    { holder },
    createElement(DeviceSettingsProvider, { firstFrame }, createElement(Probe))
  )
  return { element, frames, set }
}
const shown = () => document.documentElement.getAttribute("data-theme")

it("a choice shows at once and belongs to the user of the runtime: the next one in the tab starts with the own", () => {
  const holder = createRuntimeHolder(runtimeOf("user-a"))
  const o = probe(holder)
  render(o.element)
  expect(shown()).toBeNull()
  act(() => o.set.theme!("dark"))
  expect([o.frames.at(-1), shown()]).toEqual(["dark", "dark"])

  const from = o.frames.length
  act(() => holder.replace(undefined, "signed-out"))
  act(() => holder.replace(runtimeOf("user-b")))
  expect(o.frames.slice(from)).not.toContain("dark")
  expect(shown()).toBeNull()
  // Без людини зберігати нікому.
  act(() => holder.replace(runtimeOf("user-a")))
  expect([o.frames.at(-1), shown()]).toEqual(["dark", "dark"])
})

it("the first client frame repeats the server HTML; the value of the device comes after it", async () => {
  const first = { ...INITIAL_SETTINGS, theme: "dark" } as const
  const server = probe(createRuntimeHolder(runtimeOf("user-a")), first)
  const root = document.createElement("div")
  root.innerHTML = renderToString(server.element)
  expect(root.textContent).toBe("dark")
  localStorage.setItem("simetra:theme:user-a", '{"format":1,"value":"light"}')
  const client = probe(createRuntimeHolder(runtimeOf("user-a")), first)
  const onRecoverableError = vi.fn()
  const mounted = await act(() =>
    Promise.resolve(hydrateRoot(root, client.element, { onRecoverableError }))
  )
  expect(client.frames[0]).toBe("dark")
  expect(client.frames.at(-1)).toBe("light")
  expect(onRecoverableError).not.toHaveBeenCalled()
  act(() => mounted.unmount())
})
