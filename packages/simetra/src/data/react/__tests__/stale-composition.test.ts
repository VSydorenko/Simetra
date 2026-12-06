// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it } from "vitest"
import { createRuntimeHolder } from "../../runtime/holder"
import type { DataRuntime } from "../../runtime/runtime"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
} from "../../store/__tests__/core-support"
import { createFakeSource } from "../../store/testing/fake-source"
import { serverEvents } from "../../store/testing/server-events"
import { createTestRuntime } from "../../store/testing/test-runtime"
import { DataRuntimeProvider } from "../provider"
import { useRow } from "../use-row"
import { useRows } from "../use-rows"

// Склад вигляду після розриву каналу його об'єкта (П4-B §6.4, §6.5): хуки
// переносять стан ядра `staleComposition`, а не гублять його.

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const flush = () => act(async () => void (await settle()))

/** Renders the hook over a runtime of the fake server; `last` is its latest frame. */
async function mounted<T>(useIt: () => T) {
  const fake = createFakeSource({ objects: OBJECTS })
  seed(fake, 1, 2)
  fake.setLines(TASK, key(1), "lines", [{ ref: key(2), lineNumber: 1, qty: 1 }])
  const { runtime } = createTestRuntime({ fake })
  runtimes.push(runtime)
  let last: T | undefined
  const Probe = () => {
    last = useIt()
    return null
  }
  render(
    createElement(DataRuntimeProvider, {
      holder: createRuntimeHolder(runtime),
      children: createElement(Probe),
    })
  )
  await flush()
  return { events: serverEvents(runtime), last: () => last! }
}

describe("staleComposition у хуках", () => {
  type Probe = () => { status: string; staleComposition: boolean }
  it.each<[string, Probe]>([
    ["useRows", () => useRows({ object: TASK })],
    [
      "useRow з ТЧ",
      () => useRow({ object: TASK, id: key(1), tabularSections: ["lines"] }),
    ],
  ])(
    "%s: розрив каналу — true; читання після повторного приєднання — false",
    async (_, useIt) => {
      const h = await mounted(useIt)
      expect(h.last().status).toBe("ready")
      expect(h.last().staleComposition).toBe(false)
      await act(() => h.events.channelLost(TASK))
      expect(h.last().staleComposition).toBe(true)
      await act(() => h.events.channelRejoined(TASK))
      expect(h.last().status).toBe("ready")
      expect(h.last().staleComposition).toBe(false)
    }
  )
})
