import { afterEach, describe, expect, it } from "vitest"
import { runtimeHandleOf } from "../../runtime/handle"
import type { DataRuntime } from "../../runtime/runtime"
import {
  OBJECTS,
  TASK,
  isSection,
  key,
  seed,
  settle,
} from "../../store/__tests__/core-support"
import type { CoreSession } from "../../store/core"
import type { ViewSpec } from "../../store/types"
import { createFakeSource } from "../../store/testing/fake-source"
import { serverEvents } from "../../store/testing/server-events"
import { createTestRuntime } from "../../store/testing/test-runtime"

// Склад вигляду після розриву каналу його об'єкта (`docs/architecture/client-data.md` «Знімок для хоста») — факт
// знімка вигляду `ViewSnapshot`, не результату хука: тут його
// читають із ядра напряму, як читав би хук.

const runtimes: DataRuntime[] = []
const releases: (() => void)[] = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

/** Holds the views `specs` of a runtime over the fake server; `read` is their latest state. */
async function mounted(specs: (core: CoreSession) => ViewSpec[]) {
  const fake = createFakeSource({ objects: OBJECTS })
  seed(fake, 1, 2)
  fake.setLines(TASK, key(1), "lines", [{ ref: key(2), lineNumber: 1, qty: 1 }])
  const { runtime } = createTestRuntime({ fake })
  runtimes.push(runtime)
  const core = runtimeHandleOf(runtime).core
  const handles = specs(core).map((spec) => core.view(spec))
  for (const handle of handles) releases.push(handle.subscribe(() => {}))
  await settle()
  return {
    fake,
    handles,
    events: serverEvents(runtime),
    status: () => handles.map((h) => h.getSnapshot().status),
    stale: () => handles.some((h) => h.getSnapshot().staleComposition === true),
  }
}

describe("staleComposition знімка вигляду", () => {
  it.each<[string, (core: CoreSession) => ViewSpec[]]>([
    ["список", (core) => [{ kind: core.residencyOf(TASK), object: TASK }]],
    [
      "картка з ТЧ",
      () => [
        { kind: "card", object: TASK, key: key(1) },
        { kind: "section", object: TASK, owner: key(1), section: "lines" },
      ],
    ],
  ])(
    "%s: розрив каналу — true; читання після повторного приєднання — false",
    async (_, specs) => {
      const h = await mounted(specs)
      expect(h.status().every((s) => s === "ready")).toBe(true)
      expect(h.stale()).toBe(false)
      await h.events.channelLost(TASK)
      expect(h.stale()).toBe(true)
      await h.events.channelRejoined(TASK)
      expect(h.status().every((s) => s === "ready")).toBe(true)
      expect(h.stale()).toBe(false)
    }
  )

  // Шапку й ТЧ судить той самий канал, тож розрив знімають разом; щоб
  // розвести їх, читання ТЧ у хвилі повторного приєднання завершується
  // збоєм: шапку вже підтверджено, ТЧ — ні.
  it("ТЧ — true, поки склад ТЧ не підтверджено, хоча шапку вже підтверджено", async () => {
    const h = await mounted(() => [
      { kind: "card", object: TASK, key: key(1) },
      { kind: "section", object: TASK, owner: key(1), section: "lines" },
    ])
    await h.events.channelLost(TASK)
    expect(h.stale()).toBe(true)
    h.fake.hold = isSection
    await h.events.channelRejoined(TASK)
    h.fake.hold = undefined
    h.fake.take(isSection).fail("command.unavailable")
    await settle()
    const [header, section] = h.handles
    expect(header!.getSnapshot().staleComposition).toBeUndefined()
    expect(section!.getSnapshot().staleComposition).toBe(true)
  })
})
