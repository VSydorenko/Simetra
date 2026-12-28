// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement, Profiler } from "react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DataRuntimeProvider } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CardHost } from "../../card/card-host"
import { CatalogProvider } from "../../catalog"
import { NavigationProvider } from "../../navigation"

/*
 * Інваріант: значення схованого рядка немає в документі в жодному кадрі.
 * Перелік збігів живе в порталі `body`, тож кадр — увесь `document.body`
 * (зразок — `card-select-exit.test.ts`).
 */

const CLIENT = "Catalog.Client"
const CLIENT_ID = "00000000-0000-4000-8000-000000000301"
const client: CatalogEntry = catalogEntry({
  id: CLIENT_ID,
  name: "Client",
  kindLabel: "client",
  table: { schema: "public", name: "client" },
  scopeKindId: undefined,
  scopeKindName: undefined,
  scopeColumn: undefined,
  rights: catalogRights(),
  presentation: { attribute: "title" },
  tabularSections: [],
  attributes: [catalogEntryAttribute({ name: "title", column: "title" })],
})
const objects = [
  {
    ...task,
    rights: catalogRights(),
    attributes: [
      ...task.attributes,
      catalogEntryAttribute({
        id: "00000000-0000-4000-8000-000000000320",
        name: "client",
        column: "client_id",
        type: "Ref",
        required: false,
        maxLength: undefined,
        ref: { object: CLIENT_ID, constraint: "task_client_id_fkey" },
      }),
    ],
  },
  ...OBJECTS.slice(1),
  client,
]
const LABELS = ["SecretAlpha", "SecretBeta"]

const cleanups: (() => void)[] = []
beforeEach(() => {
  // Анімація виходу не закінчується ніколи: вихід, що пережив рядок, видно.
  const never = {
    finished: new Promise<never>(() => {}),
    effect: { getTiming: () => ({ duration: 100, iterations: 1 }) },
  }
  Element.prototype.getAnimations = () => [never as unknown as Animation]
  cleanups.push(() => {
    delete (Element.prototype as Partial<Element>).getAnimations
  })
})
afterEach(() => {
  cleanup()
  for (const undo of cleanups.splice(0)) undo()
})

const snapshot = () =>
  [
    document.body.outerHTML,
    ...[...document.body.querySelectorAll("input")].map(
      (input) => `${input.name}=${input.value}`
    ),
  ].join("\n")

async function opened() {
  const fake = createFakeSource({ objects })
  LABELS.forEach((title, i) => fake.insert(CLIENT, { ref: key(i + 1), title }))
  seed(fake, 1, 1)
  fake.edit(TASK, key(1), { client: key(1) })
  const { runtime, catalog } = createTestRuntime({
    fake,
    catalog: testCatalog(objects),
  })
  cleanups.push(() => runtime.dispose())
  const holder = createRuntimeHolder(runtime)
  const adapter = {
    openCard() {},
    list: () => undefined,
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard() {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  const frames: string[] = []
  const view = render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter },
        createElement(
          DataRuntimeProvider,
          { holder },
          createElement(
            Profiler,
            { id: "card", onRender: () => frames.push(snapshot()) },
            createElement(CardHost, { object: TASK, id: key(1) })
          )
        )
      )
    )
  )
  await act(async () => void (await settle(1_000)))
  const input = screen.getByRole<HTMLInputElement>("combobox", {
    name: "client",
  })
  act(() => input.focus())
  await act(async () => void fireEvent.keyDown(input, { key: "ArrowDown" }))
  await act(async () => void (await settle(1_000)))
  await waitFor(() => {
    // Два збіги й «Вибрати зі списку».
    expect(screen.getAllByRole("option")).toHaveLength(3)
    expect(document.querySelector("[data-starting-style]")).toBeNull()
  })
  return {
    container: view.container,
    input,
    events: serverEvents(runtime),
    holder,
    frames,
  }
}
type Opened = Awaited<ReturnType<typeof opened>>

describe("CardHost — перелік збігів зникає разом із рядком", () => {
  it.each<[string, (o: Opened) => Promise<void>]>([
    ["hidden", (o) => act(() => o.events.rightsNarrowed({ hold: true }))],
    [
      "purged",
      (o) => act(async () => o.holder.replace(undefined, "signed-out")),
    ],
  ])("%s — у жодному кадрі документа", async (_, event) => {
    const o = await opened()
    // Позитивний контроль: перелік видно поза карткою, обране — у полі.
    const portals = [...document.body.children]
      .filter((node) => node !== o.container)
      .map((node) => node.textContent)
      .join()
    for (const label of LABELS) expect(portals).toContain(label)
    expect(o.input.value).toBe(LABELS[0])
    const before = o.frames.length
    await event(o)
    await act(() => new Promise((done) => setTimeout(done, 50)))
    const frames = [...o.frames.slice(before), snapshot()]
    expect(o.frames.length).toBeGreaterThan(before)
    for (const frame of frames) {
      for (const label of LABELS) expect(frame).not.toContain(label)
      expect(frame).not.toContain('role="listbox"')
    }
  })
})
