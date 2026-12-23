import { afterEach, describe, expect, it } from "vitest"
import type { CatalogEntry } from "simetra/model"
import { writerOf } from "../data-writer"
import type { DataRuntime } from "../runtime/runtime"
import {
  OBJECTS,
  ORG,
  ROOT_OBJECTS,
  S,
  TASK,
  key,
  orgMember,
  seed,
  settle,
} from "../store/__tests__/core-support"
import { createFakeSource } from "../store/testing/fake-source"
import { createTestRuntime, testCatalog } from "../store/testing/test-runtime"

/*
 * Помилка викликача шапки `create` і `update` (`docs/architecture/client-write.md`): ключ і
 * версія рядка в `values` та реквізит поза грантом вставки чи зміни — це
 * синхронний `DataError` до журналу й транспорту. Інакше T3 відмовив би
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

async function opened(on: CatalogEntry[] = objects) {
  const fake = createFakeSource({ objects: on, epoch: "e".repeat(64) })
  seed(fake, 1, 1)
  const made = createTestRuntime({ fake, catalog: testCatalog(on) })
  runtimes.push(made.runtime)
  await settle()
  const runs = () => made.wire.calls.filter((c) => c.request.type === "run")
  return { writer: writerOf(made.runtime), runs }
}

const task = objects.find((o) => o.name === "Task")!

describe("create and update refuse the values they cannot write", () => {
  it.each([
    // Без `org`: її грант зміни не має маскувати підставу випадку.
    ["create: the key of the row", { [task.keyName]: key(9) }],
    ["create: the version of the row", { [task.versionName]: 1 }],
    ["create: an attribute outside the insert grant", { notes: "n" }],
  ])("%s is a synchronous DataError and sends nothing", async (_, values) => {
    const h = await opened()
    expect(() => h.writer.create(TASK, values)).toThrow(
      expect.objectContaining({ code: "data.field-not-writable" })
    )
    await settle()
    expect(h.runs()).toHaveLength(0)
  })

  it.each([
    ["update: the key of the row", { [task.keyName]: key(9) }],
    ["update: the version of the row", { [task.versionName]: 2 }],
    ["update: an attribute outside the update grant", { title: "t" }],
  ])("%s is a synchronous DataError and sends nothing", async (_, values) => {
    const h = await opened()
    expect(() =>
      h.writer.update(TASK, key(1), values, { expectedVersion: 1 })
    ).toThrow(expect.objectContaining({ code: "data.field-not-writable" }))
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

  // Запис членства творця кореня T3 звіряє з грантом вставки довідника
  // членства так само, як `values`.
  const members = ROOT_OBJECTS.map((o) =>
    o.name === orgMember.name
      ? {
          ...o,
          attributes: o.attributes.map((a) =>
            a.name === "user" ? { ...a, insert: false } : a
          ),
        }
      : o
  )
  it.each([
    ["the key of the member row", { [orgMember.keyName]: key(9) }],
    ["the version of the member row", { [orgMember.versionName]: 1 }],
    ["a member attribute outside the insert grant", { user: key(8) }],
  ])(
    "creatorMember: %s is a synchronous DataError and sends nothing",
    async (_, creatorMember) => {
      const h = await opened(members)
      expect(() => h.writer.create(ORG, {}, { creatorMember })).toThrow(
        expect.objectContaining({ code: "data.field-not-writable" })
      )
      await settle()
      expect(h.runs()).toHaveLength(0)
    }
  )

  // Поле судить об'єкт членства, а не корінь: текст називає саме його, щоб
  // агент шукав грант там.
  it("creatorMember: the text names the membership object and what it writes", async () => {
    const h = await opened(members)
    let thrown: unknown
    try {
      h.writer.create(ORG, {}, { creatorMember: { user: key(8) } })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ code: "data.field-not-writable" })
    expect((thrown as Error).message).toContain(
      "create on Catalog.Organization: creatorMember names user, which the membership object Catalog.OrgMember does not write; it writes: org."
    )
  })
})

/*
 * Регістр у каталозі T4 лише читається (`docs/architecture/client-data.md` «Регістр у клієнті»): запис його імені — той
 * самий `DataError` до журналу й транспорту, що й ім'я поза каталогом, без
 * окремої гілки в записувачі.
 */
describe("a register of the catalog is not writable", () => {
  const STOCK = "AccumulationRegister.Stock"
  async function openedWithRegister() {
    const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
    seed(fake, 1, 1)
    const base = testCatalog(objects)
    const register = {
      id: "00000000-0000-4000-8000-0000000000b1",
      kind: "AccumulationRegister" as const,
      name: "Stock",
      kindLabel: "stock",
      fields: [],
      movements: {
        columns: [task.attributes[0]!],
        key: [task.attributes[0]!.column],
      },
      virtualTables: [],
      readHash: "0".repeat(64),
      signal: true,
    }
    const made = createTestRuntime({
      fake,
      catalog: { ...base, registers: [register] },
    })
    runtimes.push(made.runtime)
    await settle()
    const runs = () => made.wire.calls.filter((c) => c.request.type === "run")
    return { writer: writerOf(made.runtime), runs }
  }

  it.each<[string, (w: ReturnType<typeof writerOf>) => unknown]>([
    ["create", (w) => w.create(STOCK, { title: "t" })],
    [
      "update",
      (w) => w.update(STOCK, key(1), { title: "t" }, { expectedVersion: 1 }),
    ],
    [
      "markDeletion",
      (w) => w.markDeletion(STOCK, key(1), true, { expectedVersion: 1 }),
    ],
    ["addLine", (w) => w.addLine(STOCK, key(1), "lines", key(2), {})],
    ["removeLine", (w) => w.removeLine(STOCK, key(1), "lines", key(2))],
  ])("%s is a synchronous DataError and sends nothing", async (_, act) => {
    const h = await openedWithRegister()
    expect(() => act(h.writer)).toThrow(
      expect.objectContaining({ code: "data.unknown-object" })
    )
    await settle()
    expect(h.runs()).toHaveLength(0)
  })
})
