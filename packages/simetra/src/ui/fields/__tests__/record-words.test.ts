// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { DataRuntimeProvider } from "simetra/data/react"
import { afterEach, describe, expect, it } from "vitest"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import type { DataRuntime } from "../../../data/runtime/runtime"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  readGrant,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { en } from "../../model/messages"
import { RefView } from "../field"
import { RecordWords } from "../record-words"

// Слова над справжнім ядром: «немає доступу» каже лише те, що справді закрито.

const ENTRIES = OBJECTS.map((entry) => ({
  ...entry,
  presentation: { attribute: "title" },
  rights: catalogRights(),
}))
const attribute = catalogEntryAttribute({
  ...{ name: "task", type: "Ref" },
  ref: { object: task.id, constraint: "task" },
})
const UNNAMED = key(50)
const SPACES = key(51)

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle(2_000)))

function mount(
  value: string,
  isHeld = false,
  ofPair = false,
  View: typeof RecordWords | typeof RefView = RecordWords
) {
  const fake = createFakeSource({ objects: ENTRIES, epoch: "e".repeat(64) })
  fake.rightsSnapshot = readGrant(ENTRIES)
  fake.rightsVersion = "1".repeat(64)
  seed(fake, 1, 2)
  fake.insert(TASK, taskValues(50, { title: "" }))
  fake.insert(TASK, taskValues(51, { title: "  " }))
  if (isHeld) fake.hold = () => true
  const catalog = testCatalog(ENTRIES)
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const words = createElement(View as typeof RecordWords, {
    ...{ attribute, value, rowScope: null, ofPair },
  })
  const { container } = render(
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          DataRuntimeProvider,
          { holder: createRuntimeHolder(runtime) },
          words
        )
      )
    )
  )
  return {
    fake,
    events: serverEvents(runtime),
    text: () => container.textContent,
    isReading: () => container.querySelector(".simetra-skeleton") !== null,
  }
}

describe.each([
  ["a filter", RecordWords],
  ["a view of a field", RefView],
])("%s", (_name, View) => {
  it.each([
    ["its name", key(1), "t1"],
    ["no such record", key(999), en["value.missing.unavailable"]],
    ["a record without a name", UNNAMED, en["card.unnamed"]],
    ["a name of spaces only", SPACES, en["card.unnamed"]],
  ])("%s", async (_, value, words) => {
    const o = mount(value, false, false, View)
    await flush()
    expect(o.text()).toBe(words)
  })

  it("a failed read is not «no access»", async () => {
    const o = mount(key(1), true, false, View)
    await flush()
    expect(o.isReading()).toBe(true)
    await act(async () => {
      while (o.fake.pending.length > 0) {
        o.fake.take().fail("command.unavailable")
        await settle()
      }
    })
    expect(o.text()).toBe(en["record.unreadable"])
  })

  it("while the rights are confirmed the record is read, not denied", async () => {
    const o = mount(key(1), false, false, View)
    await flush()
    await act(() => o.events.rightsNarrowed({ hold: true }))
    await flush()
    expect(o.text()).toBe("")
    expect(o.isReading()).toBe(true)
  })
})

it("of a field with several kinds the kind stands first", async () => {
  const o = mount(key(1), false, true)
  await flush()
  expect(o.text()).toBe(`${task.name} t1`)
})
