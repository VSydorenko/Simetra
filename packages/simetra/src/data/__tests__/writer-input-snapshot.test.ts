import { afterEach, describe, expect, it } from "vitest"
import { catalogIndex, type CatalogEntry } from "simetra/model"
import { createWriter, writerOf } from "../data-writer"
import type { CoreSession } from "../store/core"
import type { FillCall } from "../store/fill-call"
import { mutationStatus } from "../store/mutation-status"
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
  S,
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
 * межі записувача, повністю або ніяк: значення без повної копії — помилка
 * викликача до журналу. Геттер, що при другому читанні дає інше значення, не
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
    defaults: record,
  } as unknown as CoreSession
  const fill: FillCall = (...args) => {
    got.push(args)
    return Promise.resolve({ status: "stale" })
  }
  return { writer: createWriter(core, catalogIndex(ROOT_OBJECTS), fill), got }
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

  it.each([
    { kind: "a function", make: () => () => 1 },
    { kind: "an array", make: () => [] },
  ])("options given on $kind reach the core as a plain copy", ({ make }) => {
    const { writer, got } = stub()
    const list = ["a"]
    const on = (fields: object) => Object.assign(make(), fields) as never
    const base = on({ expectedVersion: 1, baseValues: { title: list } })
    writer.update(TASK, key(1), {}, base)
    writer.create(ORG, {}, on({ creatorMember: { user: list } }))
    writer.markDeletion(TASK, key(1), true, on({ expectedVersion: 1 }))
    list[0] = "x"
    const based = { expectedVersion: 1, baseValues: { title: ["a"] } }
    expect(got.map((args) => args.at(-1))).toStrictEqual([
      based,
      { creatorMember: { user: ["a"] } },
      { expectedVersion: 1 },
    ])
  })

  it("the options of markDeletion are a copy", () => {
    const { writer, got } = stub()
    const options = { expectedVersion: 1 }
    writer.markDeletion(TASK, key(1), true, options)
    copied(got[0]![3], options)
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
    // `kind` — об'єкт викликача, на якому лежать опції.
    const put = (values: object, baseValues: object, kind: object = {}) =>
      h.writer.update(
        TASK,
        key(1),
        values as never,
        Object.assign(kind, { expectedVersion: version, baseValues }) as never
      )
    // Правка, що летить, тримає ключ: наступна чекає в черзі незакодованою.
    const flying = async (values: object, baseValues: object) => {
      const mutation = put(values, baseValues)
      await settle()
      expect(runs()).toBe(before + 1)
      return mutation
    }
    const title1 = () => h.fake.row(TASK, key(1))!.values.title
    /** The value the row shows in `title` while an edit carries it. */
    const shown = () => {
      const row = card.getSnapshot().rows[0]!
      if (!("fields" in row)) throw new Error("the row shows no fields")
      return row.fields.title!.value
    }
    return { ...h, put, flying, title: title1, shown }
  }

  // #1288: `RowView.fields` показує саме значення журналу, а не копію.
  it.each<[string, (shown: { a: { b: number }; list: number[] }) => void]>([
    ["at the top level", (shown) => void (shown.list = [9])],
    ["in a nested object", (shown) => void (shown.a.b = 9)],
    ["in a nested array", (shown) => void shown.list.push(9)],
  ])(
    "the shown value of a queued edit is read only %s: the change throws, the server gets the value of the call",
    async (_, change) => {
      const h = await held(null)
      await h.flying({ notes: "n" }, { notes: "body 1" })
      const second = h.put(
        { title: { a: { b: 1 }, list: [1] } },
        { title: null }
      )
      expect(() => change(h.shown() as never)).toThrow(TypeError)
      h.wire.release()
      expect(await second.settled).toMatchObject({ ok: true })
      expect(h.title()).toEqual({ a: { b: 1 }, list: [1] })
    }
  )

  it.each([
    { on: "a plain object", kind: () => ({}) },
    { on: "a function", kind: () => () => 1 },
    { on: "an array", kind: () => [] },
  ])(
    "the base array of a queued update, options on $on: a foreign value equal to the changed array is a conflict",
    async ({ kind }) => {
      const h = await held(["a"])
      const first = await h.flying({ notes: "n" }, { notes: "body 1" })
      const base = ["a"]
      const second = h.put({ title: ["c"] }, { title: base }, kind())
      base[0] = "x"
      h.fake.edit(TASK, key(1), { title: ["x"] })
      h.wire.release()
      expect(await first.settled).toMatchObject({ ok: true })
      expect(await second.settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict" },
      })
      expect(h.title()).toEqual(["x"])
    }
  )

  it("a nested object of values: the server gets the value of the call", async () => {
    const h = await held({ a: { b: 0 } })
    await h.flying({ notes: "n" }, { notes: "body 1" })
    const values = { title: { a: { b: 1 }, list: [{ c: 1 }] } }
    const second = h.put(values, { title: { a: { b: 0 } } })
    // Заморожено копію, а не об'єкт викликача: він свій далі міняє.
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

  // Людина виправляє відмовлене введене: базою нової правки є воно саме.
  it.each([
    { foreign: false, code: undefined, stored: { t: "mine" } },
    { foreign: true, code: "command.conflict", stored: { t: "theirs" } },
  ])(
    "a refused value the wire does not take is corrected (foreign write: $foreign)",
    async ({ foreign, code, stored }) => {
      const h = await held({ t: "a" })
      h.wire.hold = false
      const bad = { t: "mine\0" }
      expect(
        await h.put({ title: bad }, { title: { t: "a" } }).settled
      ).toMatchObject({ ok: false, error: { code: "command.invalid" } })
      if (foreign) h.fake.edit(TASK, key(1), { title: { t: "theirs" } })
      const answer = await h.put({ title: { t: "mine" } }, { title: bad })
        .settled
      expect(answer.ok ? undefined : answer.error.code).toBe(code)
      expect(h.title()).toEqual(stored)
    }
  )

  // Підтверджений рядок такого значення не несе: чуже не перезаписати.
  it.each([
    ["undefined", { t: "a", u: undefined }],
    ["NaN", { t: NaN }],
    ["a bigint", { t: 1n }],
    ["a zero byte", { t: "a\0" }],
  ])(
    "a base of update with %s inside is a conflict without a run",
    async (_, base) => {
      const h = await held({ t: "a" })
      h.wire.hold = false
      expect(
        await h.put({ title: { t: "mine" } }, { title: base }).settled
      ).toMatchObject({ ok: false, error: { code: "command.conflict" } })
      expect(h.sent()).toBe("[]")
      expect(h.title()).toEqual({ t: "a" })
    }
  )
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
const NOT_COPYABLE = expect.objectContaining({
  code: "data.value-not-copyable",
}) as Error
const symbolKey = () => ({ a: 1, [Symbol("s")]: new Date(0) })

const PLACES: Record<string, (value: unknown) => unknown> = {
  itself: (value) => value,
  item: (value) => [1, value],
  deep: (value) => ({ a: { b: value } }),
}

describe("the copy of a field is exact or a caller error", () => {
  // Копія не судить: чи пасує значення типові, каже кодування.
  const rows: [string, boolean, () => unknown][] = [
    ["-0", true, () => -0],
    ["nested arrays", true, () => [[1, ["b", null, true]]]],
    ["a tree", true, () => ({ a: [1, { b: "c" }] })],
    ["a bigint", true, () => 1n],
    ["NaN", true, () => NaN],
    ["Infinity", true, () => Infinity],
    ["-Infinity", true, () => -Infinity],
    ["undefined", true, () => undefined],
    ["a lone surrogate", true, () => "\ud800"],
    ["a zero byte in a key", true, () => ({ "\0": 1 })],
    ["a symbol", false, () => Symbol("s")],
    ["a function", false, () => () => 1],
    ["a Date", false, () => new Date(0)],
    ["a class instance", false, () => new Point()],
    ["a cyclic array", false, cyclicArray],
    ["a cyclic object", false, cyclicObject],
    // eslint-disable-next-line no-sparse-arrays
    ["a hole", false, () => [1, , 3]],
    ["an array of holes", false, () => new Array(2)],
    ["a getter that throws", false, throwing],
    ["a symbol key", false, symbolKey],
    ["nesting past the stack", false, deep],
  ]
  it.each(
    rows.flatMap(([name, exact, make]) =>
      Object.keys(PLACES).map((place) => ({ name, place, make, exact }))
    )
  )("$name, $place: copied $exact", ({ place, make, exact }) => {
    const { writer, got } = stub()
    const value = PLACES[place]!(make())
    const call = (values: object, baseValues: object) =>
      writer.update(TASK, key(1), values as never, {
        expectedVersion: 1,
        baseValues: baseValues as never,
      })
    if (!exact) {
      for (const [values, base] of [
        [{ title: value }, { title: "t" }],
        [{ title: "t" }, { title: value }],
      ] as const)
        expect(() => call(values, base)).toThrow(NOT_COPYABLE)
      expect(got).toEqual([])
      return
    }
    call({ title: value }, { title: value })
    const [, , values, options] = got[0] as [
      unknown,
      unknown,
      { title: unknown },
      { baseValues: { title: unknown } },
    ]
    for (const { title } of [values, options.baseValues]) {
      // `toStrictEqual` порівнює примітиви через `Object.is`.
      expect(title).toStrictEqual(value)
      if (Object(value) === value) expect(title).not.toBe(value)
    }
  })

  // Те, чого `JSON.stringify` не бачить, не є даними, тож у копії його немає.
  it.each([
    {
      name: "a function beside items",
      make: () => tagged(() => 1),
      own: "extra",
      data: [1, 2],
    },
    {
      name: "a key that is not enumerable",
      make: () => Object.defineProperty({ a: 1 }, "b", { value: () => 1 }),
      own: "b",
      data: { a: 1 },
    },
  ])("$name is no part of the value", ({ make, own, data }) => {
    const { writer, got } = stub()
    writer.create(TASK, { title: make() } as never)
    const { title } = got[0]![1] as { title: object }
    expect(title).toStrictEqual(data)
    expect(Object.hasOwn(title, own)).toBe(false)
  })
})

describe("a value without a full copy is refused at the call", () => {
  const SECRET = "SECRET-5f1c"
  const bad = () => ({ [SECRET]: new Date(0), text: SECRET })
  type W = ReturnType<typeof stub>["writer"]
  const V1 = { expectedVersion: 1 }
  type Call = (w: W, record: never) => unknown
  const row = { key: key(1), ...V1 }
  // Вхід, де він (`on`), реквізит, який текст називає, і виклик.
  const calls = (
    [
      [
        "values",
        `update on ${TASK}`,
        "title",
        (w, r) => w.update(TASK, key(1), r, V1),
      ],
      [
        "baseValues",
        `update on ${TASK}`,
        "title",
        (w, r) => w.update(TASK, key(1), {}, { ...V1, baseValues: r }),
      ],
      ["values", `create on ${TASK}`, "title", (w, r) => w.create(TASK, r)],
      [
        "creatorMember",
        `create on ${ORG}`,
        "user",
        (w, r) => w.create(ORG, {}, { creatorMember: r }),
      ],
      [
        "values",
        `perform on ${TASK}`,
        "title",
        (w, r) => w.perform(TASK, "update", row, { values: r }),
      ],
      [
        "creatorMember",
        `perform on ${ORG}`,
        "user",
        (w, r) => w.perform(ORG, "create", { new: true, creatorMember: r }),
      ],
    ] satisfies [string, string, string, Call][]
  ).map(([input, on, field, run]) => ({ input, on, field, run: run as Call }))

  it.each(calls)(
    "$on, $input: names the field, never the value or an unknown name",
    ({ input, on, field, run }) => {
      const { writer, got } = stub()
      const message = (record: object) => {
        try {
          run(writer, record as never)
        } catch (error) {
          expect(error).toMatchObject({ code: "data.value-not-copyable" })
          return (error as Error).message
        }
        throw new Error("no error")
      }
      const known = message({ [field]: bad() })
      expect(known).toContain(`${on}: ${input} has no full copy of ${field}.`)
      const unknown = message({ [SECRET]: bad() })
      expect(unknown).toContain("of a field outside the attributes.")
      for (const text of [known, unknown]) {
        expect(text).not.toContain(SECRET)
        expect(text).not.toContain("1970")
      }
      const getter = Object.defineProperty({}, field, {
        enumerable: true,
        get: () => {
          throw new Error(SECRET)
        },
      })
      expect(message(getter)).toBe(known)
      expect(got).toEqual([])
    }
  )

  it.each(calls.filter((c) => c.input !== "baseValues"))(
    "$on, $input: an array or a function with fields is no record",
    ({ input, on, field, run }) => {
      const { writer, got } = stub()
      for (const live of [[], () => 1])
        expect(() =>
          run(writer, Object.assign(live, { [field]: "x" }) as never)
        ).toThrow(`${on}: ${input} is not a plain object of fields.`)
      expect(got).toEqual([])
    }
  )

  it("an object outside the catalog is not repeated", () => {
    const { writer } = stub()
    expect(() =>
      writer.create(SECRET as never, { title: new Date(0) } as never)
    ).toThrow(
      "create on an object outside the catalog: values has no full copy of a field outside the attributes."
    )
  })

  it("the payload of markDeletion: ignored values are not judged", () => {
    const { writer, got } = stub()
    const payload = { mark: true, values: { title: new Date(0) } } as never
    writer.perform(TASK, "markDeletion", { key: key(1), ...V1 }, payload)
    expect(got).toHaveLength(1)
  })

  it("nothing starts and nothing shows: one row, and a selection as a whole", async () => {
    const h = await opened(JSON_TITLE)
    const list = runtimeHandleOf(h.runtime).core.view({
      kind: "keys",
      object: TASK,
      keys: [key(1), key(2)],
    })
    watch(list)
    await settle()
    const before = list.getSnapshot()
    const rows = [row, { key: key(2), ...V1 }]
    const values = { title: new Point() } as never
    expect(() => h.writer.update(TASK, key(1), values, V1)).toThrow(
      NOT_COPYABLE
    )
    expect(() => h.writer.perform(TASK, "update", rows, { values })).toThrow(
      NOT_COPYABLE
    )
    // Лише друга ціль без копії: перша не сміє вже летіти.
    const second = { ...rows[1], creatorMember: { user: new Date(0) } }
    expect(() =>
      h.writer.perform(TASK, "update", [row, second] as never, {
        values: { title: "x" },
      })
    ).toThrow(NOT_COPYABLE)
    await settle()
    expect(h.sent()).toBe("[]")
    expect(list.getSnapshot()).toBe(before)
  })
})

describe("the copy keeps the verdict on a value", () => {
  const doc = (text: unknown) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  })
  const PAIR = {
    type: "Ref" as const,
    pair: {
      typeColumn: "title_type",
      targets: [
        { object: { kind: "Catalog" as const, name: "Task" }, label: "task" },
      ],
    },
  }
  type Kind = Parameters<typeof withTitle>[0]
  const NUMBERS: Kind = { type: "Integer", array: true }
  const TEXTS: Kind = { type: "String", array: true }
  const JSON_KIND: Kind = { type: "Json" }
  const RICH: Kind = { type: "RichText" }
  it.each<[string, () => unknown, Kind, unknown, string]>([
    ["NaN in an array of numbers", () => [1, NaN], NUMBERS, [], "title.1"],
    ["undefined in an array", () => [1, undefined], NUMBERS, [], "title.1"],
    ["a lone surrogate in an array", () => ["\ud800"], TEXTS, [], "title.0"],
    ["a zero byte in Json", () => ({ a: ["x\0"] }), JSON_KIND, {}, "title"],
    ["a surrogate in Json", () => ({ a: "\ud800" }), JSON_KIND, {}, "title"],
    ["a zero byte in RichText", () => doc("x\0"), RICH, doc("x"), "title"],
    ["a surrogate in RichText", () => doc("\ud800"), RICH, doc("x"), "title"],
    [
      "an unfinished pair",
      () => ({ type: "Catalog.Task", id: undefined }),
      PAIR,
      { type: "Catalog.Task", id: key(5) },
      "title",
    ],
  ])(
    "%s settles command.invalid and stays in the field",
    async (_, make, kind, start, path) => {
      const h = await opened(withTitle({ ...kind, maxLength: undefined }))
      const version = h.fake.edit(TASK, key(1), { title: start })
      const card = runtimeHandleOf(h.runtime).core.view({
        kind: "card",
        object: TASK,
        key: key(1),
      })
      watch(card)
      await settle()
      const mutation = h.writer.update(
        TASK,
        key(1),
        { title: make() } as never,
        {
          expectedVersion: version,
        }
      )
      expect(await mutation.settled).toMatchObject({
        ok: false,
        error: { code: "command.invalid", path },
      })
      const row = card.getSnapshot().rows[0]
      if (row === undefined || !("fields" in row)) throw new Error("no fields")
      expect(row.fields.title!.value).toStrictEqual(make())
      expect(h.sent()).toBe("[]")
    }
  )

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
    const inputs = Array.from({ length: 5 }, list) as {
      title: [{ a: number }]
    }[]
    const [v0, m0, v1, m1, b2] = inputs as never[]
    writer.create(TASK, v0!, { creatorMember: m0! })
    writer.perform(
      TASK,
      "create",
      { new: true, creatorMember: m1! },
      {
        values: v1!,
      }
    )
    writer.update(TASK, key(1), {}, { expectedVersion: 1, baseValues: b2! })
    for (const input of inputs) input.title[0].a = 9
    const [create, perform, update] = got as Record<string, unknown>[][]
    expect([
      seen(create![1]),
      seen(create![2]!.creatorMember),
      seen(perform![2]!.creatorMember),
      seen(perform![3]!.values),
      seen(update![3]!.baseValues),
    ]).toEqual(Array(5).fill(1))
  })
})

describe("the base of an edit is a copy and a record", () => {
  // Покриття судять за іменами полів, тож такий об'єкт пройшов би перевірку й
  // лишився б посиланням викликача: чуже, рівне зміненій базі, перезаписалось би.
  // Форму судять і за порожніх `values`, коли покривати нічого.
  it.each(
    [
      { name: "an array", make: (f: object): unknown => Object.assign([], f) },
      { name: "a function", make: (f: object) => Object.assign(() => 1, f) },
      { name: "null", make: () => null },
    ].flatMap((row) => [
      { ...row, given: "a field", pick: (f: object) => f },
      { ...row, given: "no field", pick: () => ({}) },
    ])
  )(
    "baseValues that are $name are refused, values with $given",
    async ({ make, pick }) => {
      const h = await opened(JSON_TITLE)
      const refusal = expect.objectContaining({
        code: "data.base-values-incomplete",
        message: expect.stringContaining("pass a plain object") as string,
      }) as Error
      expect(() =>
        h.writer.update(TASK, key(1), pick({ title: ["c"] }) as never, {
          expectedVersion: 1,
          baseValues: make({ title: ["a"] }) as never,
        })
      ).toThrow(refusal)
      await settle()
      expect(h.sent()).toBe("[]")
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

/*
 * Рядки ТЧ беруть ту саму межу, що й `values`: у журнал іде повна копія, тож
 * правка масиву викликачем після виклику не міняє ні `run`, ні повтору.
 */
describe("the lines of perform are a full copy", () => {
  const perform = (h: { writer: ReturnType<typeof stub>["writer"] }) => ({
    with: (tabularSections: unknown) =>
      h.writer.perform(TASK, "create", { new: true, key: key(9) }, {
        values: { org: S, title: "x" },
        tabularSections,
      } as never),
  })

  it("a later change of the array, a line or a value inside reaches neither the run nor the retry", async () => {
    const h = await opened()
    h.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    const lines = [
      { ref: key(12), comment: "b" },
      { ref: key(11), comment: "a" },
    ]
    const sent = structuredClone(lines)
    const sections: Record<string, unknown> = { lines }
    const m = perform(h).with(sections)
    lines[0]!.comment = "changed"
    lines.pop()
    sections.lines = []
    expect(await m.settled).toMatchObject({ ok: false })
    await settle()
    const status = mutationStatus(m)
    if (status.state !== "failed") throw new Error(status.state)
    expect(await status.retry!()!.settled).toMatchObject({ ok: true })
    const runs = JSON.parse(h.sent()) as { operation: object }[]
    expect(runs).toHaveLength(2)
    expect(runs[0]!.operation).toHaveProperty("tabularSections")
    expect(runs[1]!.operation).toEqual(runs[0]!.operation)
    expect(h.fake.linesOf(TASK, key(9), "lines")).toEqual(sent)
  })

  it("the copy is frozen at every level and each getter is read once", () => {
    const { writer, got } = stub()
    const line = flip({ ref: key(11) }, "comment")
    perform({ writer }).with({ lines: [line] })
    const { tabularSections } = got[0]![3] as {
      tabularSections: { lines: Record<string, unknown>[] }
    }
    const { lines } = tabularSections
    expect(lines).toEqual([{ ref: key(11), comment: "first-read" }])
    for (const level of [tabularSections, lines, lines[0]])
      expect(Object.isFrozen(level)).toBe(true)
  })

  const SECRET = "SECRET-5f1c"
  const thrower = (name: string) =>
    Object.defineProperty({}, name, {
      enumerable: true,
      get: () => {
        throw new Error(SECRET)
      },
    })
  it.each<[string, unknown, string]>([
    [
      "a value in a line",
      { lines: [{ comment: "a" }, { comment: new Date(0), text: SECRET }] },
      "tabularSections.lines has no full copy of comment.",
    ],
    [
      "a getter of a line",
      { lines: [thrower("comment")] },
      "tabularSections.lines has no full copy of comment.",
    ],
    [
      "a value in an unknown field",
      { lines: [{ [SECRET]: new Date(0) }] },
      "tabularSections.lines has no full copy of a field outside the attributes.",
    ],
    [
      "a value in an unknown section",
      { [SECRET]: [{ comment: new Date(0) }] },
      "a section outside the object in tabularSections has no full copy of a field outside the attributes.",
    ],
    [
      "a getter of a section",
      thrower("lines"),
      "tabularSections.lines is not an array of lines, each a plain object of fields.",
    ],
    [
      "a line that is an array",
      { lines: [Object.assign([], { comment: "a" })] },
      "tabularSections.lines is not an array of lines, each a plain object of fields.",
    ],
    [
      "a section that is an object",
      { lines: { 0: { comment: "a" } } },
      "tabularSections.lines is not an array of lines, each a plain object of fields.",
    ],
    [
      "sections that are an array",
      Object.assign([], { lines: [] }),
      "tabularSections is not a plain object of fields.",
    ],
  ])("%s has no copy: refused at the call", (_, sections, text) => {
    const { writer, got } = stub()
    const call = () => perform({ writer }).with(sections)
    expect(call).toThrow(NOT_COPYABLE)
    expect(call).toThrow(`perform on ${TASK}: ${text}`)
    expect(call).not.toThrow(SECRET)
    expect(got).toEqual([])
  })

  // Копія власних полів була б `{}`: документ створився б без рядків.
  class Sections {
    get lines() {
      return [{ ref: key(11) }]
    }
  }
  it.each([
    ["a Map", new Map([["lines", [{ ref: key(11) }]]])],
    ["a class instance", new Sections()],
  ])("sections that are %s: refused before the journal", async (_, given) => {
    const h = await opened()
    expect(() => perform(h).with(given)).toThrow(
      expect.objectContaining({ code: "data.perform-payload-invalid" })
    )
    expect(h.sent()).toBe("[]")
  })

  it("a hole in the array of lines is refused before the journal", async () => {
    const h = await opened()
    // eslint-disable-next-line no-sparse-arrays
    const lines = [{ ref: key(11) }, , { ref: key(12) }]
    expect(() => perform(h).with({ lines })).toThrow(
      expect.objectContaining({ code: "data.perform-payload-invalid" })
    )
    expect(h.sent()).toBe("[]")
  })

  it("content of fill: values and lines", async () => {
    const h = stub()
    const values = flip({}, "title")
    const line = { ref: key(2), qty: 1 }
    void h.writer.fill({
      ...{ object: TASK, target: { new: true }, cause: { type: "new" } },
      content: { values, tabularSections: { lines: [line] } },
    })
    // Форма живе далі, доки запит чекає знімка прав.
    line.qty = 2
    await settle()
    expect(h.got[0]![0]).toMatchObject({
      content: {
        values: { title: "first-read" },
        tabularSections: { lines: [{ qty: 1 }] },
      },
    })
  })
})
