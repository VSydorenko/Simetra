import { afterEach, describe, expect, it, vi } from "vitest"
import type { CatalogEntry } from "simetra/model"
import { createWriter, writerOf } from "../data-writer"
import type { CoreSession } from "../store/core"
import { runtimeHandleOf } from "../runtime/handle"
import type { DataRuntime } from "../runtime/runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../model/runtime/__tests__/entries"
import { failedWrite } from "./support"
import {
  OBJECTS,
  bigTask,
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

describe("versionEpoch of the caller is read once", () => {
  /** `rest` whose `versionEpoch` gives another epoch on every read. */
  const flipping = <T extends object>(rest: T) => {
    let reads = 0
    return Object.defineProperty({ ...rest }, "versionEpoch", {
      enumerable: true,
      get: () => (reads++ === 0 ? "a" : "b").repeat(64),
    }) as T & { versionEpoch: string }
  }
  const FIRST = { expectedVersion: 1, versionEpoch: "a".repeat(64) }

  it("in the options of update and markDeletion", () => {
    const { writer, got } = stub()
    writer.update(TASK, key(1), {}, flipping({ expectedVersion: 1 }))
    writer.markDeletion(TASK, key(1), true, flipping({ expectedVersion: 1 }))
    for (const [, , , options] of got) {
      expect(options).toEqual(FIRST)
      expect(options).toEqual(FIRST)
    }
    expect(got).toHaveLength(2)
  })

  it("in the target of perform, alone and in a selection", () => {
    const { writer, got } = stub()
    const target = () => flipping({ key: key(1), expectedVersion: 1 })
    writer.perform(TASK, "markDeletion", target(), { mark: true })
    writer.perform(TASK, "markDeletion", [target()], { mark: true })
    const sent = [got[0]![2], (got[1]![2] as unknown[])[0]]
    for (const one of sent) {
      expect(one).toEqual({ key: key(1), ...FIRST })
      expect(one).toEqual({ key: key(1), ...FIRST })
    }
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

  it("a refused value that cannot be read: a queued edit settles", async () => {
    const h = await held(["a"])
    const first = await h.flying({ notes: "n" }, { notes: "body 1" })
    const refused = h.put({ title: throwing() }, { title: ["a"] })
    const queued = h.put({ title: ["c"] }, { title: { a: 1 } })
    h.wire.hold = false
    h.wire.release()
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await refused.settled).toMatchObject({
      ok: false,
      error: { code: "command.invalid", path: "title" },
    })
    let answer: unknown
    void queued.settled.then((result) => (answer = result))
    await vi.waitFor(() =>
      expect(answer).toMatchObject({
        ok: false,
        error: { code: "command.conflict" },
      })
    )
    const later = h.put({ notes: "z" }, { notes: "n" })
    expect(await later.settled).toMatchObject({ ok: true })
    expect(h.title()).toEqual(["a"])
  })
})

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
  constructor(public x = 1) {}
}
/** An array with an own property beside its items. */
const tagged = (extra: unknown) => Object.assign([1, 2], { extra })
const symbolKey = () => ({ a: 1, [Symbol("s")]: new Date(0) })

describe("the copy of a field is full or none", () => {
  /*
   * Копія й кодування `Json` судять кожне значення однаково. Винятки названо в
   * рядку. Глибину між межами стека двох викликів таблиця не ловить: межа
   * залежить від висоти стека (`client-write.md` «Знімок входу»).
   */
  it.each<{
    name: string
    make: () => unknown
    json: boolean
    copy?: boolean
    why?: string
  }>([
    { name: "a tree", make: () => ({ a: [1, "b", null, true] }), json: true },
    {
      name: "an object without a prototype",
      make: () => Object.assign(Object.create(null) as object, { a: 1 }),
      json: true,
    },
    {
      name: "an own __proto__ key",
      make: () => JSON.parse('{"__proto__":{"b":[2]}}') as unknown,
      json: true,
    },
    {
      name: "a repeated object",
      make: () => {
        const one = { a: 1 }
        return [one, one]
      },
      json: true,
    },
    {
      name: "a key that is not enumerable",
      make: () => Object.defineProperty({ a: 1 }, "b", { value: () => 1 }),
      json: true,
    },
    {
      name: "a function beside the items of an array",
      make: () => tagged(() => 1),
      json: true,
    },
    {
      name: "a Date beside the items of an inner array",
      make: () => ({ p: tagged(new Date(0)), q: 2 }),
      json: true,
    },
    { name: "a cyclic array", make: cyclicArray, json: false },
    { name: "a cyclic object", make: cyclicObject, json: false },
    { name: "nesting past the stack", make: deep, json: false },
    { name: "a getter that throws", make: throwing, json: false },
    // eslint-disable-next-line no-sparse-arrays
    { name: "a hole", make: () => [1, , 3], json: false },
    // eslint-disable-next-line no-sparse-arrays
    { name: "a hole at the end", make: () => [1, ,], json: false },
    // eslint-disable-next-line no-sparse-arrays
    { name: "an inner hole", make: () => ({ a: [1, , 3] }), json: false },
    { name: "a symbol key", make: symbolKey, json: false },
    {
      name: "an inner symbol key",
      make: () => ({ a: symbolKey() }),
      json: false,
    },
    { name: "a Date", make: () => new Date(0), json: false },
    { name: "an inner Date", make: () => ({ a: new Date(0) }), json: false },
    { name: "a class instance", make: () => new Point(), json: false },
    { name: "an inner instance", make: () => [new Point()], json: false },
    { name: "a function", make: () => () => 1, json: false },
    { name: "an inner function", make: () => [() => 1], json: false },
    { name: "an inner symbol", make: () => [Symbol("s")], json: false },
    { name: "an inner undefined", make: () => ({ a: undefined }), json: false },
    { name: "an inner NaN", make: () => [NaN], json: false },
    { name: "a lone surrogate", make: () => ["\ud800"], json: false },
    { name: "a zero byte in a key", make: () => ({ "\0": 1 }), json: false },
    {
      name: "a bigint item",
      make: () => [1n, "2"],
      json: false,
      copy: true,
      why: "an array attribute of type BigInt carries it",
    },
    { name: "an inner bigint", make: () => ({ a: [1n] }), json: false },
  ])("$name: copied as Json judges it", async ({ make, json, copy, why }) => {
    const value = make()
    const { writer, got } = stub()
    const input = { title: value } as never
    writer.update(TASK, key(1), input, {
      expectedVersion: 1,
      baseValues: input,
    })
    const sent = (got[0]![2] as { title: unknown }).title
    const base = (got[0]![3] as { baseValues: { title: unknown } }).baseValues
    const full = sent !== value
    expect(full).toBe(copy ?? json)
    expect(typeof base.title === "symbol").toBe(!full)
    if (why === undefined) expect(full).toBe(json)

    const h = await opened(JSON_TITLE)
    const result = await h.writer.update(TASK, key(1), input, {
      expectedVersion: 1,
    }).settled
    if (json) {
      expect(result).toMatchObject({ ok: true })
      expect(JSON.stringify(h.fake.row(TASK, key(1))!.values.title)).toBe(
        JSON.stringify(value)
      )
      return
    }
    expect(result).toMatchObject({
      ok: false,
      error: { code: "command.invalid", path: "title", pathKind: "attribute" },
    })
    expect(h.sent()).toBe("[]")
  })

  it("a bigint array is a copy for the values and for the base", () => {
    const { writer, got } = stub()
    const list = [1n, 2n]
    writer.update(TASK, key(1), { title: list } as never, {
      expectedVersion: 1,
      baseValues: { title: list } as never,
    })
    list[0] = 9n
    expect(got[0]![2]).toEqual({ title: [1n, 2n] })
    expect(got[0]![3]).toMatchObject({ baseValues: { title: [1n, 2n] } })
  })

  it("a primitive field stays as it is, also in the base", () => {
    const { writer, got } = stub()
    const mark = Symbol("caller")
    const fields = { a: null, b: undefined, c: 1n, d: "", e: NaN, f: mark }
    writer.update(TASK, key(1), fields as never, {
      expectedVersion: 1,
      baseValues: fields as never,
    })
    expect(got[0]![2]).toStrictEqual(fields)
    expect(got[0]![3]).toStrictEqual({ expectedVersion: 1, baseValues: fields })
  })

  it("without a copy: values stay the caller's, each base is a symbol of its own", () => {
    const { writer, got } = stub()
    const point = new Point()
    const bad = { title: point, notes: point } as never
    const created = { new: true, creatorMember: bad } as const
    writer.create(TASK, bad, { creatorMember: bad })
    writer.perform(TASK, "create", created, { values: bad })
    writer.addLine(TASK, key(1), "lines", key(7), bad)
    for (let i = 0; i < 2; i++)
      writer.updateLine(TASK, key(1), "lines", key(7), bad, { baseValues: bad })
    writer.update(TASK, key(1), bad, { expectedVersion: 1, baseValues: bad })
    const [create, perform, add, line, again, update] = got as Record<
      string,
      Record<string, unknown>
    >[][]
    for (const kept of [
      create![1]!,
      create![2]!.creatorMember!,
      perform![2]!.creatorMember!,
      perform![3]!.values!,
      add![4]!,
      line![4]!,
      update![2]!,
    ]) {
      expect(kept.title).toBe(point)
      expect(kept.notes).toBe(point)
    }
    const bases = [line![5]!, again![5]!, update![3]!].flatMap((options) =>
      Object.values(options.baseValues!)
    )
    expect(bases.map((base) => typeof base)).toEqual(Array(6).fill("symbol"))
    expect(new Set(bases).size).toBe(6)
  })

  it.each([
    { name: "an instance", make: () => new Point() as unknown },
    { name: "a tree with a Date", make: () => ({ a: new Date(0), b: 2 }) },
  ])("$name: the row shows the refused value itself", async ({ make }) => {
    const h = await opened(JSON_TITLE)
    const card = runtimeHandleOf(h.runtime).core.view({
      kind: "card",
      object: TASK,
      key: key(1),
    })
    watch(card)
    await settle()
    const value = make()
    const mutation = h.writer.update(TASK, key(1), { title: value } as never, {
      expectedVersion: 1,
    })
    expect(await mutation.settled).toMatchObject({
      ok: false,
      error: { code: "command.invalid", path: "title" },
    })
    const row = card.getSnapshot().rows[0]
    if (row === undefined || !("fields" in row)) throw new Error("no fields")
    expect(row.fields.title!.value).toBe(value)
  })
})

describe("the copy keeps the verdict on a value", () => {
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
  const still = (base: unknown) => () => ({ base, change: () => {} })

  // База рядка ТЧ на дріт не йде, тож кодування її не судить: чуже значення
  // береже лише звірка в ядрі.
  it.each([
    { name: "a getter that throws", make: still(throwing()), foreign: null },
    { name: "a changed instance", make: () => at(1), foreign: { x: 2 } },
    { name: "a changed array", make: list, foreign: [2] },
    // Чужий прибрав `q`: часткова копія бази дорівнювала б його значенню.
    {
      name: "a symbol key",
      make: still({ p: symbolKey(), q: 2 }),
      foreign: { p: { a: 1 } },
    },
    {
      name: "a function beside the items of an array",
      make: still({ p: tagged(() => 1), q: 2 }),
      foreign: { p: [1, 2] },
    },
    // Дірка й символьний ключ не видні `Object.keys`, за якими йде звірка.
    { name: "an array of holes", make: still(new Array(2)), foreign: [] },
    {
      name: "an inner array of holes",
      make: still({ a: new Array(1) }),
      foreign: { a: [] },
    },
    {
      name: "only a symbol key",
      make: still({ [Symbol("s")]: 1 }),
      foreign: {},
    },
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

  // Відмовлене значення лишається викликачевим: звірка бази наступної правки
  // читає його геттер ще раз.
  it("a refused value that cannot be read: the next edit of the key settles", async () => {
    const h = await opened(JSON_TITLE)
    const version = h.fake.edit(TASK, key(1), { title: ["a"] })
    const put = (values: object, baseValues: object) =>
      h.writer.update(TASK, key(1), values as never, {
        expectedVersion: version,
        baseValues: baseValues as never,
      })
    expect(
      await put({ title: throwing() }, { title: ["a"] }).settled
    ).toMatchObject({ ok: false, error: { code: "command.invalid" } })
    expect(
      await put({ title: ["c"] }, { title: { a: 1 } }).settled
    ).toMatchObject({ ok: false, error: { code: "command.conflict" } })
    expect(
      await put({ notes: "z" }, { notes: "body 1" }).settled
    ).toMatchObject({ ok: true })
    expect(h.fake.row(TASK, key(1))!.values).toMatchObject({
      title: ["a"],
      notes: "z",
    })
  })

  // Покриття судять за іменами полів, тож такий об'єкт пройшов би перевірку й
  // лишився б посиланням викликача: чуже, рівне зміненій базі, перезаписалось би.
  it.each([
    { name: "an array", make: () => [] },
    { name: "a function", make: () => () => 1 },
  ])("baseValues that are $name with fields are refused", async ({ make }) => {
    const h = await opened(JSON_TITLE)
    const refusal = expect.objectContaining({
      code: "data.base-values-incomplete",
      message: expect.stringContaining("pass a plain object") as string,
    }) as Error
    expect(() =>
      h.writer.update(TASK, key(1), { title: ["c"] } as never, {
        expectedVersion: 1,
        baseValues: Object.assign(make(), { title: ["a"] }) as never,
      })
    ).toThrow(refusal)
    expect(() =>
      h.writer.updateLine(
        TASK,
        key(1),
        "lines",
        key(7),
        { comment: "mine" },
        { baseValues: Object.assign(make(), { comment: "a" }) as never }
      )
    ).toThrow(refusal)
    await settle()
    expect(h.sent()).toBe("[]")
  })

  // Без чужого запису передана база `["a"]` дала б `ok`.
  it.each([{ foreign: false }, { foreign: true }])(
    "the base of a refused value is not handed over (foreign write: $foreign)",
    async ({ foreign }) => {
      const h = await opened(JSON_TITLE)
      const version = h.fake.edit(TASK, key(1), { title: ["a"] })
      const put = (title: unknown, base: unknown) =>
        h.writer.update(TASK, key(1), { title } as never, {
          expectedVersion: version,
          baseValues: { title: base } as never,
        })
      const point = new Point()
      expect(await put(point, ["a"]).settled).toMatchObject({
        ok: false,
        error: { code: "command.invalid", path: "title" },
      })
      if (foreign) h.fake.edit(TASK, key(1), { title: ["x"] })
      expect(await put(["c"], point).settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict" },
      })
      expect(h.fake.row(TASK, key(1))!.values.title).toEqual([
        foreign ? "x" : "a",
      ])
    }
  )
})

// Рівність поля й бази — у формі дроту типу (спека відмови поля §5.2): друга
// половина таблиці — значення, рівні сирими, які форми дроту не мають. Їх
// відкидання сховало б помилку викликача за `ok`.
describe("a field is compared with its base in the wire form of its type", () => {
  const NOOP = {
    ok: true,
    rows: [undefined],
    writtenVersions: [undefined],
    versionEpoch: undefined,
  }
  const update = async (
    on: CatalogEntry[],
    values: object,
    baseValues: object
  ) => {
    const h = await opened(on)
    // Повз копію записувача: ядро саме не має вірити рівним посиланням.
    const m = runtimeHandleOf(h.runtime).core.update(
      TASK,
      key(1),
      values as never,
      { expectedVersion: 1, baseValues: baseValues as never }
    )
    return { h, result: await m.settled }
  }

  it.each([
    { name: "a bigint and its text", value: 5n, base: "5" },
    { name: "two equal bigints", value: 5n, base: 5n },
    { name: "two nulls", value: null, base: null },
  ])("BigInt, $name: no edit", async ({ value, base }) => {
    const { h, result } = await update([bigTask], { big: value }, { big: base })
    expect(result).toMatchObject(NOOP)
    expect(h.sent()).toBe("[]")
  })

  it("Json, the keys in another order: no edit", async () => {
    const { h, result } = await update(
      JSON_TITLE,
      { title: { a: 1, b: [2] } },
      { title: { b: [2], a: 1 } }
    )
    expect(result).toMatchObject(NOOP)
    expect(h.sent()).toBe("[]")
  })

  const typed = (type: Partial<CatalogEntry["attributes"][number]>) =>
    catalogEntry({
      attributes: [
        ...bigTask.attributes,
        catalogEntryAttribute({ name: "extra", column: "extra", ...type }),
      ],
    })
  const NUMERIC = typed({ type: "Numeric" })
  const DATE = typed({ type: "Date" })
  const DATE_TIME = typed({ type: "DateTime" })
  const LIST = typed({ type: "Integer", array: true })
  // Запис, у якому рядок віддає мить: інша база дала б `conflict` без `run`.
  const NOON = "2026-01-02T12:00:00.000000Z"

  it.each<{ name: string; on: CatalogEntry; value: unknown }>([
    { name: "Numeric", on: NUMERIC, value: "1.50" },
    { name: "Date", on: DATE, value: "2026-01-02" },
    { name: "DateTime", on: DATE_TIME, value: NOON },
    { name: "an array", on: LIST, value: [1, 2] },
  ])("$name equal to its base: no edit", async ({ on, value }) => {
    const { h, result } = await update(
      [on],
      { extra: value },
      { extra: structuredClone(value) }
    )
    expect(result).toMatchObject(NOOP)
    expect(h.sent()).toBe("[]")
  })

  // Те саме число іншим записом — правка: масштаб `Numeric` не губиться.
  it.each<{ name: string; on: CatalogEntry; value: unknown; base: unknown }>([
    { name: "Numeric, other scale", on: NUMERIC, value: "1.50", base: "1.5" },
    { name: "Numeric", on: NUMERIC, value: "2.5", base: "1.5" },
    { name: "Date", on: DATE, value: "2026-01-03", base: "2026-01-02" },
    {
      name: "DateTime",
      on: DATE_TIME,
      value: "2026-01-02T12:00:01.000000Z",
      base: NOON,
    },
    { name: "an array, other order", on: LIST, value: [2, 1], base: [1, 2] },
    { name: "an array, other length", on: LIST, value: [1], base: [1, 2] },
  ])("$name: the field goes with its base", async ({ on, value, base }) => {
    const h = await opened([on])
    const version = h.fake.edit(TASK, key(1), { extra: base })
    const edit = h.writer.update(TASK, key(1), { extra: value } as never, {
      expectedVersion: version,
      baseValues: { extra: base } as never,
    })
    expect(await edit.settled).toMatchObject({ ok: true })
    const runs = JSON.parse(h.sent()) as { operation: object }[]
    expect(runs).toHaveLength(1)
    expect(runs[0]!.operation).toMatchObject({
      values: { extra: value },
      expectedValues: { extra: base },
    })
  })

  it("DateTime, the same instant in another notation: the field goes", async () => {
    const h = await opened([DATE_TIME])
    const version = h.fake.edit(TASK, key(1), { extra: NOON })
    const extra = "2026-01-02T14:00:00+02:00"
    await h.writer.update(TASK, key(1), { extra } as never, {
      expectedVersion: version,
      baseValues: { extra: NOON } as never,
    }).settled
    expect(JSON.parse(h.sent())).toMatchObject([
      { operation: { values: { extra } } },
    ])
  })

  const point = new Point()
  const broken = throwing()
  it.each<{ name: string; on: CatalogEntry[]; field: string; value: unknown }>([
    { name: "a number in a String", on: OBJECTS, field: "title", value: 5 },
    { name: "undefined", on: OBJECTS, field: "title", value: undefined },
    { name: "a number in a BigInt", on: [bigTask], field: "big", value: 5 },
    { name: "an instance", on: JSON_TITLE, field: "title", value: point },
    { name: "an unreadable", on: JSON_TITLE, field: "title", value: broken },
  ])(
    "$name on both sides equals nothing: the attempt gives the refusal",
    async ({ on, field, value }) => {
      const { result } = await update(
        on,
        { [field]: value },
        { [field]: value }
      )
      expect(result).toMatchObject({ ok: false })
    }
  )
})
