import { afterEach, describe, expect, it } from "vitest"
import { writerOf } from "../data-writer"
import type { DataRuntime } from "../runtime/runtime"
import {
  OBJECTS,
  ROOT_OBJECTS,
  ORG,
  TASK,
  key,
  seed,
  settle,
} from "../store/__tests__/core-support"
import { createFakeSource } from "../store/testing/fake-source"
import { createTestRuntime, testCatalog } from "../store/testing/test-runtime"

/*
 * Знімок входу викликача (спека П4-B §7.1): `values`, `baseValues`,
 * `creatorMember`, `payload` і його `values` береться один раз на публічній
 * межі записувача. Геттер, що при другому читанні дає інше значення, не
 * розводить перевірку, журнал і дріт.
 */

const runtimes: DataRuntime[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

async function opened(roots = false) {
  const on = roots ? ROOT_OBJECTS : OBJECTS
  const fake = createFakeSource({ objects: on, epoch: "e".repeat(64) })
  seed(fake, 1, 2)
  const made = createTestRuntime({ fake, catalog: testCatalog(on) })
  runtimes.push(made.runtime)
  await settle()
  const sent = () =>
    JSON.stringify(
      made.wire.calls
        .filter((c) => c.request.type === "run")
        .map((c) => c.request)
    )
  return { writer: writerOf(made.runtime), sent }
}

// Перше читання дає `first`, кожне наступне — `second`.
const flip = (target: Record<string, unknown>, name: string) => {
  let reads = 0
  Object.defineProperty(target, name, {
    enumerable: true,
    get: () => (reads++ === 0 ? "first-read" : "second-read"),
  })
  return target
}

describe("the input of the writer is judged and journaled as one snapshot", () => {
  it("values of update", async () => {
    const h = await opened()
    const values = flip({}, "title")
    h.writer.update(TASK, key(1), values, { expectedVersion: 1 })
    await settle()
    expect(h.sent()).toContain("first-read")
    expect(h.sent()).not.toContain("second-read")
  })

  it("creatorMember of create", async () => {
    const h = await opened(true)
    h.writer.create(ORG, {}, { creatorMember: flip({}, "user") })
    await settle()
    expect(h.sent()).toContain("first-read")
    expect(h.sent()).not.toContain("second-read")
  })

  it("payload.values of perform carries the first read to every target of a selection", async () => {
    const h = await opened()
    h.writer.perform(
      TASK,
      "update",
      [
        { key: key(1), expectedVersion: 1 },
        { key: key(2), expectedVersion: 1 },
      ],
      { values: flip({}, "title") }
    )
    await settle()
    expect(h.sent().split("first-read")).toHaveLength(3)
    expect(h.sent()).not.toContain("second-read")
  })

  it("payload of perform: the kind of a bad input is kept and gets its own code", async () => {
    const h = await opened()
    for (const payload of ["text", null, [1]])
      expect(() =>
        h.writer.perform(
          TASK,
          "update",
          { key: key(1), expectedVersion: 1 },
          payload as never
        )
      ).toThrow(
        expect.objectContaining({ code: "data.perform-payload-invalid" })
      )
    expect(h.sent()).toBe("[]")
  })
})
