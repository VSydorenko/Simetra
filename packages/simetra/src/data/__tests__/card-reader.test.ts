import { afterEach, describe, expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../model/runtime/__tests__/entries"
import { cardReader, cardStore } from "../card-reader"
import { runtimeHandleOf } from "../runtime/handle"
import type { DataRuntime } from "../runtime/runtime"
import {
  OBJECTS,
  S,
  TASK,
  key,
  seed,
  settle,
  task,
} from "../store/__tests__/core-support"
import { createFakeSource } from "../store/testing/fake-source"
import { createTestRuntime, testCatalog } from "../store/testing/test-runtime"

const CLIENT = "Catalog.Client"
const CLIENT_ID = "00000000-0000-4000-8000-000000000301"
const client = catalogEntry({
  id: CLIENT_ID,
  name: "Client",
  kindLabel: "client",
  table: { schema: "public", name: "client" },
  tabularSections: [],
})
const objects = [
  {
    ...task,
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

const runtimes: DataRuntime[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

function make() {
  const fake = createFakeSource({ objects })
  fake.insert(CLIENT, { ref: key(2), org: S, title: "Alpha", notes: "" })
  seed(fake, 1, 1)
  fake.edit(TASK, key(1), { client: key(2) })
  const { runtime } = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(runtime)
  return { fake, runtime }
}

describe("cardReader", () => {
  it("include brings the target rows with the header", async () => {
    const { runtime } = make()
    const reader = cardReader(runtime, {
      object: TASK,
      id: key(1),
      include: ["client"],
    })
    const release = reader.subscribe(() => {})
    await settle(1_000)
    expect(reader.getSnapshot().row).toMatchObject({
      refs: { client: { key: key(2), values: { title: "Alpha" } } },
    })
    release()
  })

  it("without a key there is nothing to read: reread says not-read", async () => {
    const { fake, runtime } = make()
    const store = cardStore(runtimeHandleOf(runtime).core, undefined, {
      object: TASK,
      id: null,
    })
    expect(await store.reread()).toBe("not-read")
    expect(fake.log).toEqual([])
  })
})
