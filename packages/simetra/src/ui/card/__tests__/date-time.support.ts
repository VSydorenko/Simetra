import { act, fireEvent, render } from "@testing-library/react"
import { createElement, type FunctionComponent } from "react"
import { vi } from "vitest"
import type { CatalogEntryAttribute, ClientCatalog } from "simetra/model"
import { DataRuntimeProvider } from "simetra/data/react"
import { en, type MessageKey } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import type { DataRuntime } from "../../../data/runtime/runtime"
import {
  ORG,
  S,
  TASK,
  key,
  org,
  settle,
  task,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntryAttribute,
  catalogEntrySection,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { KYIV } from "../../fields/__tests__/zone.support"
import { NavigationProvider } from "../../navigation"

const K = key(1)
const at = (overrides = {}) =>
  catalogEntryAttribute({
    name: "at",
    column: "at",
    type: "DateTime",
    required: false,
    ...overrides,
  })

/** A task with a `DateTime` in the header (`at`, read-only `seen`) and in the lines. */
const OBJECTS: ClientCatalog["objects"] = [
  {
    ...task,
    attributes: [
      ...task.attributes,
      at(),
      at({ name: "seen", column: "seen", insert: false, update: false }),
    ],
    tabularSections: [catalogEntrySection({ attributes: [at()] })],
  },
  org,
].map((entry) => ({ ...entry, rights: catalogRights() }))

/** A host over one row whose header and line hold a moment; the project is in Kyiv. */
export async function openMoment(
  host: FunctionComponent<{ object: string; id: string }>,
  value: string | null,
  runtimes: DataRuntime[],
  /** Changes of the header attribute `at`. */
  over: Partial<CatalogEntryAttribute> = {}
) {
  const objects = OBJECTS.map((entry) => ({
    ...entry,
    attributes: entry.attributes.map((a) =>
      a.name === "at" ? { ...a, ...over } : a
    ),
  }))
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  fake.insert(ORG, { ref: S })
  fake.insert(TASK, taskValues(1, { at: value, seen: value }))
  fake.setLines(TASK, K, "lines", [{ ref: key(11), lineNumber: 1, at: value }])
  const { runtime, catalog, wire } = createTestRuntime({
    fake,
    catalog: { ...testCatalog(objects), timezone: KYIV },
  })
  runtimes.push(runtime)
  const nav = {
    openCard: vi.fn(),
    list: vi.fn(),
    newCard: () => undefined,
    openReport: () => undefined,
    useExitGuard: () => {},
    leave: (proceed: () => void) => proceed(),
    useLeaving: () => false,
  }
  const holder = createRuntimeHolder(runtime)
  const ui = (shown: boolean) =>
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        NavigationProvider,
        { adapter: nav },
        createElement(
          DataRuntimeProvider,
          { holder },
          shown ? createElement(host, { object: TASK, id: K }) : null
        )
      )
    )
  const view = render(ui(true))
  const flush = () => act(async () => void (await settle()))
  await flush()
  const c = view.container
  const events = serverEvents(runtime)
  const button = (label: MessageKey) =>
    [...c.querySelectorAll("button")].find((b) => b.textContent === en[label])
  return {
    c,
    events,
    flush,
    button,
    input: () => c.querySelector<HTMLInputElement>('input[data-field="at"]')!,
    refusal: () =>
      c.querySelector('[data-field-slot="at"] [data-field-error]')
        ?.textContent ?? null,
    async press(label: MessageKey) {
      act(() => void fireEvent.click(button(label)!))
      await flush()
    },
    async foreign(values: Record<string, unknown>) {
      await act(() => events.foreignChange(TASK, K, values))
      await flush()
    },
    /** The row the server holds now. */
    stored: () => fake.row(TASK, K)?.values,
    /** The `at` of every `run` sent. */
    writes: () =>
      wire.calls.flatMap(({ request }) =>
        request.type === "run"
          ? [
              (request.operation as { values: Record<string, unknown> }).values
                .at,
            ]
          : []
      ),
  }
}
