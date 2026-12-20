import { afterEach, describe, expect, it } from "vitest"
import { createWriter, writerOf } from "../data-writer"
import type { CoreSession } from "../store/core"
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
 * Знімок входу викликача (`docs/architecture/client-write.md` «Пакет команди», «Знімок входу»): `values`, `baseValues`,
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

  it("values of create", async () => {
    const h = await opened()
    h.writer.create(TASK, flip({}, "title"))
    await settle()
    expect(h.sent()).toContain("first-read")
    expect(h.sent()).not.toContain("second-read")
  })

  it("creatorMember of the create target of perform", async () => {
    const h = await opened(true)
    h.writer.perform(
      ORG,
      "create",
      { new: true, creatorMember: flip({}, "user") },
      { values: {} }
    )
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

  // Решта гілок знімка: ядро-заглушка пише, що саме отримало. Знімок — це
  // інші об'єкти (не посилання викликача) з тими ж полями, прочитаними раз:
  // у живому ядрі частина шляхів читає вхід лише раз до відмови, тож
  // розрізнити копію й оригінал там не можна.
  const stub = () => {
    const got: unknown[][] = []
    const record = (...args: unknown[]) => {
      got.push(args)
      return {}
    }
    const core = {
      update: record,
      create: record,
      markDeletion: record,
      perform: record,
      addLine: record,
      updateLine: record,
      removeLine: record,
      defaults: record,
    } as unknown as CoreSession
    return { writer: createWriter(core), got }
  }
  const copied = (received: unknown, original: object) => {
    expect(received).not.toBe(original)
    expect(received).toEqual(original)
  }

  it("baseValues and the options of update are copies", () => {
    const { writer, got } = stub()
    const baseValues = { title: "t" }
    const options = { expectedVersion: 1, baseValues }
    writer.update(TASK, key(1), { title: "x" }, options)
    const [, , , sent] = got[0]! as [unknown, unknown, unknown, typeof options]
    copied(sent, options)
    copied(sent.baseValues, baseValues)
  })

  it("the options of markDeletion are a copy", () => {
    const { writer, got } = stub()
    const options = { expectedVersion: 1 }
    writer.markDeletion(TASK, key(1), true, options)
    copied(got[0]![3], options)
  })

  it("values and baseValues of addLine and updateLine are copies", () => {
    const { writer, got } = stub()
    const values = { qty: 1 }
    const options = { baseValues: { qty: 0 } }
    writer.addLine(TASK, key(1), "lines", key(7), values)
    writer.updateLine(TASK, key(1), "lines", key(7), values, options)
    copied(got[0]![4], values)
    copied(got[1]![4], values)
    copied(got[1]![5], options)
    copied((got[1]![5] as typeof options).baseValues, options.baseValues)
  })

  it("the targets of perform are copies, alone and in a selection", () => {
    const { writer, got } = stub()
    const one = { key: key(1), expectedVersion: 1 }
    const two = { key: key(2), expectedVersion: 1 }
    writer.perform(TASK, "markDeletion", one, { mark: true })
    writer.perform(TASK, "markDeletion", [two], { mark: true })
    copied(got[0]![2], one)
    const [sentTwo] = got[1]![2] as object[]
    copied(sentTwo, two)
  })
})
