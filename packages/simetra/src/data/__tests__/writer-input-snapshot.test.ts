import { afterEach, describe, expect, it, vi } from "vitest"
import type { CatalogEntry } from "simetra/model"
import { createWriter, writerOf } from "../data-writer"
import type { CoreSession } from "../store/core"
import { runtimeHandleOf } from "../runtime/handle"
import type { DataRuntime } from "../runtime/runtime"
import { failedWrite } from "./support"
import {
  OBJECTS,
  ROOT_OBJECTS,
  ORG,
  TASK,
  key,
  seed,
  settle,
  watch,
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

async function opened(on: CatalogEntry[] = OBJECTS) {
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
  return { writer: writerOf(made.runtime), sent, ...made }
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
    const h = await opened(ROOT_OBJECTS)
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
    const h = await opened(ROOT_OBJECTS)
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

// Свій каталог, а не правка спільної фікстури: її бачать інші тести файла.
const withTitle = (type: Partial<CatalogEntry["attributes"][number]>) =>
  OBJECTS.map((o) =>
    o.name === "Task"
      ? {
          ...o,
          attributes: o.attributes.map((a) =>
            a.name === "title" ? { ...a, ...type } : a
          ),
        }
      : o
  )
const JSON_TITLE = withTitle({ type: "Json" })

describe("a change of a nested value after the call changes nothing in the journal", () => {
  /** A task whose `Json` title is `title`, with the first `run` held. */
  async function held(title: unknown) {
    const h = await opened(JSON_TITLE)
    const version = h.fake.edit(TASK, key(1), { title })
    // Картка тримає підтверджений рядок: перед `run` немає читання, яке теж
    // затримав би `hold`.
    const card = runtimeHandleOf(h.runtime).core.view({
      kind: "card",
      object: TASK,
      key: key(1),
    })
    watch(card)
    await settle()
    expect(card.getSnapshot().rows[0]).toMatchObject({ version })
    const runs = () =>
      h.wire.calls.filter((c) => c.request.type === "run").length
    const before = runs()
    h.wire.hold = true
    const put = (values: object, baseValues: object) =>
      h.writer.update(TASK, key(1), values as never, {
        expectedVersion: version,
        baseValues: baseValues as never,
      })
    // Правка, що летить, тримає ключ: наступна чекає в черзі незакодованою.
    const flying = async (values: object, baseValues: object) => {
      const mutation = put(values, baseValues)
      await settle()
      expect(runs()).toBe(before + 1)
      return mutation
    }
    const title1 = () => h.fake.row(TASK, key(1))!.values.title
    return { ...h, put, flying, title: title1 }
  }

  it("the base array of a queued update: a foreign value equal to the changed array is a conflict", async () => {
    const h = await held(["a"])
    const first = await h.flying({ notes: "n" }, { notes: "body 1" })
    const base = ["a"]
    const second = h.put({ title: ["c"] }, { title: base })
    base[0] = "x"
    h.fake.edit(TASK, key(1), { title: ["x"] })
    h.wire.release()
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(h.title()).toEqual(["x"])
  })

  it("a nested object of values: the server gets the value of the call", async () => {
    const h = await held({ a: { b: 0 } })
    await h.flying({ notes: "n" }, { notes: "body 1" })
    const values = { title: { a: { b: 1 }, list: [{ c: 1 }] } }
    const second = h.put(values, { title: { a: { b: 0 } } })
    values.title.a.b = 9
    values.title.list[0]!.c = 9
    h.wire.release()
    expect(await second.settled).toMatchObject({ ok: true })
    expect(h.title()).toEqual({ a: { b: 1 }, list: [{ c: 1 }] })
  })

  // Без чужого запису передана база дає `ok`: інакше `conflict` другого
  // рядка не доводив би, що звірено саме базу відмовленої правки.
  it.each([
    { foreign: false, code: undefined, stored: ["c"] },
    { foreign: true, code: "command.conflict", stored: ["x"] },
  ])(
    "the base a refused edit hands over is the one of its call (foreign write: $foreign)",
    async ({ foreign, code, stored }) => {
      const h = await held(["a"])
      const base = ["a"]
      const first = await h.flying({ title: ["b"] }, { title: base })
      const second = h.put({ title: ["c"] }, { title: ["b"] })
      base[0] = "x"
      if (foreign) h.fake.edit(TASK, key(1), { title: ["x"] })
      h.wire.replies.push(
        failedWrite({ code: "command.internal", fate: "not_applied" })
      )
      h.wire.release()
      expect(await first.settled).toMatchObject({
        ok: false,
        error: { code: "command.internal", fate: "not_applied" },
      })
      const answer = await second.settled
      expect(answer.ok ? undefined : answer.error.code).toBe(code)
      expect(h.title()).toEqual(stored)
    }
  )
})

describe("the copy keeps the verdict on a value", () => {
  const cyclicArray = () => {
    const list: unknown[] = [1]
    list.push(list)
    return list
  }
  const cyclicObject = () => {
    const node: Record<string, unknown> = {}
    node.inner = { node }
    return node
  }
  const deep = () => {
    let value: unknown = 1
    for (let i = 0; i < 50_000; i++) value = [value]
    return value
  }
  const throwing = () =>
    Object.defineProperty({}, "a", {
      enumerable: true,
      get: () => {
        throw new Error("getter")
      },
    })
  class Point {
    x = 1
  }

  it.each<[string, () => unknown, string]>([
    ["a cyclic array", cyclicArray, "title"],
    ["a cyclic object", cyclicObject, "title"],
    ["nesting past the stack", deep, "title"],
    ["a nested getter that throws", throwing, "title"],
    // eslint-disable-next-line no-sparse-arrays
    ["a sparse array", () => [1, , 3], "title"],
    // eslint-disable-next-line no-sparse-arrays
    ["a hole at the end", () => [1, ,], "title"],
    ["a nested symbol key", () => ({ a: { [Symbol("s")]: 1 } }), "title"],
    ["a nested Date", () => ({ at: new Date(0) }), "title"],
    ["a class instance", () => ({ at: new Point() }), "title"],
    ["a function", () => [() => 1], "title"],
    ["a bigint", () => [1n], "title"],
    ["undefined inside", () => ({ a: undefined }), "title"],
  ])("%s is refused as command.invalid", async (_, make, path) => {
    const h = await opened(JSON_TITLE)
    const mutation = h.writer.update(TASK, key(1), { title: make() } as never, {
      expectedVersion: 1,
    })
    expect(await mutation.settled).toMatchObject({
      ok: false,
      error: { code: "command.invalid", path, pathKind: "attribute" },
    })
    expect(h.sent()).toBe("[]")
  })

  it.each<[string, () => unknown, string]>([
    ["a cyclic item", () => [1, cyclicArray()], "title.1"],
    // eslint-disable-next-line no-sparse-arrays
    ["a hole", () => [1, , 3], "title.1"],
    ["a getter that throws in an item", () => [1, throwing()], "title"],
    ["a Date before it", () => [new Date(0), throwing()], "title.0"],
  ])("an array attribute: %s keeps its path", async (_, make, path) => {
    const h = await opened(withTitle({ type: "Json", array: true }))
    const mutation = h.writer.update(TASK, key(1), { title: make() } as never, {
      expectedVersion: 1,
    })
    expect(await mutation.settled).toMatchObject({
      ok: false,
      error: { code: "command.invalid", path },
    })
    expect(h.sent()).toBe("[]")
  })

  it("an object without a prototype, a repeated object and an own __proto__ key are data", async () => {
    const h = await opened(JSON_TITLE)
    const bare = Object.assign(Object.create(null) as object, { a: 1 })
    const own: unknown = JSON.parse('{"__proto__":{"b":[2]}}')
    const mutation = h.writer.update(
      TASK,
      key(1),
      { title: [bare, bare, { own }] } as never,
      { expectedVersion: 1 }
    )
    expect(await mutation.settled).toMatchObject({ ok: true })
    expect(h.sent()).toContain(
      '[{"a":1},{"a":1},{"own":{"__proto__":{"b":[2]}}}]'
    )
  })

  it("creatorMember: an instance keeps its path and sends nothing", async () => {
    const h = await opened(ROOT_OBJECTS)
    const mutation = h.writer.create(ORG, {}, {
      creatorMember: { user: new Point() },
    } as never)
    expect(await mutation.settled).toMatchObject({
      ok: false,
      error: {
        code: "command.invalid",
        path: "creatorMember.user",
        pathKind: "creatorMember",
      },
    })
    expect(h.sent()).toBe("[]")
  })

  it("an own __proto__ key of values is an unknown attribute", async () => {
    const h = await opened()
    const values = JSON.parse('{"__proto__":{"b":1}}') as never
    expect(() =>
      h.writer.update(TASK, key(1), values, { expectedVersion: 1 })
    ).toThrow(expect.objectContaining({ code: "data.unknown-attribute" }))
  })

  it("a nested getter is read once", async () => {
    const h = await opened(JSON_TITLE)
    h.writer.update(
      TASK,
      key(1),
      { title: { list: [flip({}, "a")] } } as never,
      { expectedVersion: 1 }
    )
    await settle()
    expect(h.sent()).toContain("first-read")
    expect(h.sent()).not.toContain("second-read")
  })

  it("a selection with an element that is not a row is a mismatch and sends nothing", async () => {
    const h = await opened()
    for (const bad of [null, "text", [1]])
      expect(() =>
        h.writer.perform(
          TASK,
          "markDeletion",
          [{ key: key(1), expectedVersion: 1 }, bad] as never,
          { mark: true }
        )
      ).toThrow(
        expect.objectContaining({ code: "data.perform-target-mismatch" })
      )
    expect(h.sent()).toBe("[]")
  })

  it("nested values of every other input are copies", () => {
    const { writer, got } = stub()
    const list = () => ({ title: [{ a: 1 }] }) as never
    const seen = (at: unknown) => (at as { title: [{ a: number }] }).title[0].a
    const inputs = Array.from({ length: 8 }, list) as {
      title: [{ a: number }]
    }[]
    const [v0, m0, v1, m1, v2, v3, b3, b4] = inputs as never[]
    writer.create(TASK, v0!, { creatorMember: m0! })
    writer.perform(
      TASK,
      "create",
      { new: true, creatorMember: m1! },
      {
        values: v1!,
      }
    )
    writer.addLine(TASK, key(1), "lines", key(7), v2!)
    writer.updateLine(TASK, key(1), "lines", key(7), v3!, { baseValues: b3! })
    writer.update(TASK, key(1), {}, { expectedVersion: 1, baseValues: b4! })
    for (const input of inputs) input.title[0].a = 9
    const [create, perform, add, line, update] = got as Record<
      string,
      unknown
    >[][]
    expect([
      seen(create![1]),
      seen(create![2]!.creatorMember),
      seen(perform![2]!.creatorMember),
      seen(perform![3]!.values),
      seen(add![4]),
      seen(line![4]),
      seen(line![5]!.baseValues),
      seen(update![3]!.baseValues),
    ]).toEqual(Array(8).fill(1))
  })
})

describe("a value the copy cannot carry is equal to nothing", () => {
  class Point {
    constructor(public x: number) {}
  }
  const L = key(901)
  const JSON_COMMENT = OBJECTS.map((o) => ({
    ...o,
    tabularSections: o.tabularSections.map((s) => ({
      ...s,
      attributes: s.attributes.map((a) =>
        a.name === "comment" ? { ...a, type: "Json" as const } : a
      ),
    })),
  }))
  const at = (x: number) => {
    const point = new Point(x)
    return { base: point as unknown, change: () => void (point.x = 2) }
  }
  const list = () => {
    const base = [1]
    return { base: base as unknown, change: () => void (base[0] = 2) }
  }
  const throwing = () => ({
    base: Object.defineProperty({}, "a", {
      enumerable: true,
      get: () => {
        throw new Error("getter")
      },
    }) as unknown,
    change: () => {},
  })

  // База рядка ТЧ на дріт не йде, тож кодування її не судить: чуже значення
  // береже лише звірка в ядрі.
  it.each([
    { name: "a getter that throws", make: throwing, foreign: null },
    { name: "a changed instance", make: () => at(1), foreign: { x: 2 } },
    { name: "a changed array", make: list, foreign: [2] },
  ])(
    "updateLine: $name in the base keeps the foreign value",
    async ({ make, foreign }) => {
      const h = await opened(JSON_COMMENT)
      const line = (qty: number, comment: unknown) =>
        h.fake.setLines(TASK, key(1), "lines", [
          { ref: L, qty, comment } as never,
        ])
      line(1, [1])
      const section = runtimeHandleOf(h.runtime).core.view({
        kind: "section",
        object: TASK,
        owner: key(1),
        section: "lines",
      })
      watch(section)
      await vi.waitFor(() =>
        expect(section.getSnapshot().section?.lines).toHaveLength(1)
      )
      h.wire.hold = true
      const put = (values: object, baseValues: object) =>
        h.writer.updateLine(TASK, key(1), "lines", L, values as never, {
          baseValues: baseValues as never,
        })
      const first = put({ qty: 7 }, { qty: 1 })
      await vi.waitFor(() => expect(h.sent()).not.toBe("[]"))
      const { base, change } = make()
      const second = put({ comment: "mine" }, { comment: base })
      change()
      line(5, foreign)
      h.wire.release()
      expect(await first.settled).toMatchObject({ ok: false })
      expect(await second.settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict", reason: "fields" },
      })
      expect(h.fake.linesOf(TASK, key(1), "lines")).toMatchObject([
        { qty: 5, comment: foreign },
      ])
    }
  )

  it("two such values are not one: a refused edit hands no base over", async () => {
    const h = await opened(JSON_TITLE)
    const version = h.fake.edit(TASK, key(1), { title: ["a"] })
    const put = (title: unknown, base: unknown) =>
      h.writer.update(TASK, key(1), { title } as never, {
        expectedVersion: version,
        baseValues: { title: base } as never,
      })
    expect(await put(new Point(1), ["a"]).settled).toMatchObject({
      ok: false,
      error: { code: "command.invalid", path: "title" },
    })
    expect(await put(["c"], new Point(2)).settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(h.fake.row(TASK, key(1))!.values.title).toEqual(["a"])
  })
})
