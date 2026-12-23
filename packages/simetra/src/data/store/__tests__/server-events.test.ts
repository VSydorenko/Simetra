import { afterEach, describe, expect, it } from "vitest"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { runtimeHandleOf } from "../../runtime/handle"
import type { DataRuntime } from "../../runtime/runtime"
import { createFakeSource } from "../testing/fake-source"
import { serverEvents } from "../testing/server-events"
import { createTestRuntime, testCatalog } from "../testing/test-runtime"
import type { ViewSpec } from "../types"
import { OBJECTS, TASK, key, seed, settle, taskValues } from "./core-support"

/*
 * Помічник «подія сервера» (#488): кожна подія має дати в публічному знімку
 * вигляду той стан, який дає справжній шлях сигналу, а не запис у ядро.
 * Виняток — `refreshNeeded`: помічник ставить позначку прямо. Невдале читання
 * ключів її не лишає; список дістає її, коли перечитування знайшло рядок не на
 * своєму місці за сортуванням.
 */

const runtimes: DataRuntime[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const rights = OBJECTS.map((o) => ({ ...o, rights: catalogRights() }))

async function open(spec: ViewSpec, objects = OBJECTS) {
  const fake = createFakeSource({ objects })
  seed(fake, 1, 3)
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  const view = runtimeHandleOf(made.runtime).core.view(spec)
  view.subscribe(() => {})
  await settle()
  return { ...made, view, events: serverEvents(made.runtime) }
}

const full: ViewSpec = { kind: "full", object: TASK }
const rowState = (h: Awaited<ReturnType<typeof open>>, n: number) =>
  h.view.getSnapshot().rows.find((r) => r.key === key(n))

describe("serverEvents", () => {
  it("rowStale: the keys read answers below row_ver — the row is stale", async () => {
    const h = await open(full)
    expect(rowState(h, 1)?.state).toBe("synced")
    await h.events.rowStale(TASK, key(1))
    expect(rowState(h, 1)?.state).toBe("stale")
    expect(rowState(h, 2)?.state).toBe("synced")
  })

  it("foreignChange: the new values arrive through the signal's keys read", async () => {
    const h = await open(full)
    await h.events.foreignChange(TASK, key(1), { title: "theirs" })
    expect(rowState(h, 1)).toMatchObject({ values: { title: "theirs" } })
    expect(rowState(h, 1)?.state).toBe("synced")
  })

  it("fieldStale: the header is newer, the lazy field is stale while the card re-read fails", async () => {
    const h = await open({ kind: "card", object: TASK, key: key(1) })
    await h.events.fieldStale(TASK, key(1), { title: "theirs" })
    expect(rowState(h, 1)).toMatchObject({
      values: { title: "theirs" },
      staleFields: ["notes"],
    })
  })

  it("rowRemoved: the row turns removed", async () => {
    const h = await open(full)
    await h.events.rowRemoved(TASK, key(2))
    expect(rowState(h, 2)?.state).toBe("removed")
  })

  it("rowInserted: the view gets hasNewRows and not the row", async () => {
    const h = await open(full)
    await h.events.rowInserted(TASK, taskValues(50))
    const snapshot = h.view.getSnapshot()
    expect(snapshot.hasNewRows).toBe(true)
    expect(snapshot.rows.some((r) => r.key === key(50))).toBe(false)
  })

  it("rightsNarrowed: hidden while the re-read is held, shown again after it", async () => {
    const h = await open(full, rights)
    await h.events.rightsNarrowed({ hold: true })
    expect(rowState(h, 1)).toMatchObject({ state: "hidden" })
    await h.events.release()
    expect(rowState(h, 1)).not.toMatchObject({ state: "hidden" })
  })

  it("refreshNeeded: the views of the object need a refresh until the user refreshes", async () => {
    const h = await open(full)
    await h.events.refreshNeeded(TASK, key(1))
    expect(h.view.getSnapshot().needsRefresh).toBe(true)
    h.view.refresh()
    await settle()
    expect(h.view.getSnapshot().needsRefresh).toBe(false)
  })

  it("kernelChanged: the version check marks the view stale", async () => {
    const h = await open(full)
    expect(h.view.getSnapshot().isStale).toBeUndefined()
    await h.events.kernelChanged(TASK)
    expect(h.view.getSnapshot().isStale).toBe(true)
  })

  it("viewRequests: the reads the fake received for the object, by their query", async () => {
    const h = await open(full)
    const requests = h.events.viewRequests(TASK)
    expect(requests.map((r) => r.query)).toContainEqual(
      expect.objectContaining({
        object: { kind: "Catalog", name: "Task" },
        limit: expect.any(Number),
      })
    )
    expect(h.events.viewRequests("Catalog.Organization")).toHaveLength(0)
  })

  it("rightsNarrowed + foreignChange: only the confirmed row is shown again", async () => {
    const h = await open(full, rights)
    await h.events.rightsNarrowed({ hold: "except-keys" })
    await h.events.foreignChange(TASK, key(2), { title: "t2b" })
    expect(rowState(h, 1)).toMatchObject({ state: "hidden" })
    expect(rowState(h, 2)).not.toMatchObject({ state: "hidden" })
  })

  it("kernelChanged throws when resume() sends no version check", async () => {
    const h = await open(full)
    h.runtime.resume()
    await settle()
    await expect(h.events.kernelChanged(TASK)).rejects.toThrow(
      /no version check/
    )
  })
})
