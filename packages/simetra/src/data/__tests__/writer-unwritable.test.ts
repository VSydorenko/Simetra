import { afterEach, describe, expect, it } from "vitest"
import type { CatalogEntry } from "simetra/model"
import { writerOf } from "../data-writer"
import type { DataRuntime } from "../runtime/runtime"
import {
  OBJECTS,
  S,
  TASK,
  key,
  seed,
  settle,
} from "../store/__tests__/core-support"
import { createFakeSource } from "../store/testing/fake-source"
import { createTestRuntime, testCatalog } from "../store/testing/test-runtime"

/*
 * Помилка викликача шапки `create` і `update` (спека П4-B §7.1): ключ і
 * версія рядка в `values` та реквізит поза грантом вставки чи зміни — це
 * синхронний `TypeError` до журналу й транспорту. Інакше T3 відмовив би
 * `stale-client`, і екран хибно вимагав би оновити застосунок (#625).
 */

const runtimes: DataRuntime[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

// `title` вставляється, але не змінюється; `notes` змінюється, але не
// вставляється: кожен грант перевіряється окремо.
const objects: CatalogEntry[] = OBJECTS.map((o) =>
  o.name === "Task"
    ? {
        ...o,
        attributes: o.attributes.map((a) =>
          a.name === "title"
            ? { ...a, update: false }
            : a.name === "notes"
              ? { ...a, insert: false }
              : a
        ),
      }
    : o
)

async function opened() {
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  seed(fake, 1, 1)
  const made = createTestRuntime({ fake, catalog: testCatalog(objects) })
  runtimes.push(made.runtime)
  await settle()
  const runs = () => made.wire.calls.filter((c) => c.request.type === "run")
  return { writer: writerOf(made.runtime), runs }
}

const task = objects.find((o) => o.name === "Task")!

describe("create and update refuse the values they cannot write", () => {
  it.each([
    ["create: the key of the row", { org: S, [task.keyName]: key(9) }],
    ["create: the version of the row", { org: S, [task.versionName]: 1 }],
    ["create: an attribute outside the insert grant", { org: S, notes: "n" }],
  ])("%s is a synchronous TypeError and sends nothing", async (_, values) => {
    const h = await opened()
    expect(() => h.writer.create(TASK, values)).toThrow(TypeError)
    await settle()
    expect(h.runs()).toHaveLength(0)
  })

  it.each([
    ["update: the key of the row", { [task.keyName]: key(9) }],
    ["update: the version of the row", { [task.versionName]: 2 }],
    ["update: an attribute outside the update grant", { title: "t" }],
  ])("%s is a synchronous TypeError and sends nothing", async (_, values) => {
    const h = await opened()
    expect(() =>
      h.writer.update(TASK, key(1), values, { expectedVersion: 1 })
    ).toThrow(TypeError)
    await settle()
    expect(h.runs()).toHaveLength(0)
  })

  // Позитивний контроль: той самий грант пропускає своє поле до сервера.
  it("each grant lets its own attribute through", async () => {
    const h = await opened()
    const created = h.writer.create(TASK, { org: S, title: "new" })
    const updated = h.writer.update(
      TASK,
      key(1),
      { notes: "n" },
      { expectedVersion: 1 }
    )
    expect(await created.settled).toMatchObject({ ok: true })
    expect(await updated.settled).toMatchObject({ ok: true })
    expect(h.runs()).toHaveLength(2)
  })
})
