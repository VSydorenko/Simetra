// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRuntimeHolder } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import { OBJECTS } from "../../data/store/__tests__/core-support"
import { createFakeSource } from "../../data/store/testing/fake-source"
import { createTestRuntime } from "../../data/store/testing/test-runtime"
import { LiveUpdatesNotice } from "../live-updates-notice"
import { MessagesProvider } from "../messages"

const pass = (ms: number) =>
  act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

const disposers: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  for (const dispose of disposers.splice(0)) dispose()
  vi.useRealTimers()
})

/** A runtime that holds the rights channels, all of them joined. */
async function online() {
  const { runtime, signals } = createTestRuntime({
    fake: createFakeSource({ objects: OBJECTS }),
  })
  disposers.push(() => runtime.dispose())
  runtime.onRightsChange(() => {})
  await pass(0)
  const channels = [...signals.subscribed().keys()]
  // Без утримуваних каналів відсутність тексту нічого не доводила б
  expect(channels.length).toBeGreaterThan(0)
  const joinAll = () =>
    act(() => {
      for (const channel of channels) signals.join(channel, true)
    })
  joinAll()
  const lose = async () => {
    act(() => signals.fail({ kind: "transport" }))
    await pass(10_000)
    expect(runtime.liveUpdatesLost).toBe(true)
  }
  return { runtime, joinAll, lose }
}

describe("LiveUpdatesNotice", () => {
  it.each([
    [
      "uk",
      "Оновлення наживо тимчасово недоступні. Чужі зміни з'являться із затримкою, зберігати можна.",
    ],
    [
      "en",
      "Live updates are temporarily unavailable. Changes by others will appear with a delay; you can still save.",
    ],
  ])(
    "says the loss in %s inside the standing live region and clears it after the join",
    async (locale, text) => {
      const { runtime, joinAll, lose } = await online()
      const { container } = render(
        createElement(
          MessagesProvider,
          { locale },
          createElement(DataRuntimeProvider, {
            holder: createRuntimeHolder(runtime),
            children: createElement(LiveUpdatesNotice),
          })
        )
      )
      const region = container.querySelector('[role="status"]')!
      const band = region.closest(".simetra-notice")!
      await pass(30_000)
      expect(container.textContent).toBe("")
      expect(band.hasAttribute("data-tone")).toBe(false)
      expect(container.querySelector("svg")).toBeNull()

      await lose()
      expect(container.querySelector('[role="status"]')).toBe(region)
      expect(region.textContent).toBe(text)
      expect(band.getAttribute("data-tone")).toBe("warning")
      expect(container.querySelector("button")).toBeNull()

      joinAll()
      expect(region.textContent).toBe("")
      expect(band.hasAttribute("data-tone")).toBe(false)
    }
  )
})
