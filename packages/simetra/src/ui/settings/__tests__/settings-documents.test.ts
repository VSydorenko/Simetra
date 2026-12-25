// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement, useState } from "react"
import { afterEach, beforeAll, describe, expect, it } from "vitest"
import { cardReader, writerOf } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import {
  operationFromWire,
  operationToWire,
  type CatalogEntry,
} from "simetra/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  isCard,
  isPage,
  key,
  settle,
} from "../../../data/store/__tests__/core-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CatalogProvider } from "../../catalog"
import type { SettingsDocumentActions } from "../actions"
import type { SettingsBodyBase, SettingsDocument } from "../documents"
import {
  BodySchemasContext,
  SettingsDocuments,
  useSettingsDocument,
  useSettingsDocumentActions,
  type SettingsDocumentList,
} from "../settings-documents"
import {
  NOTE,
  OBJECT,
  SCHEMAS,
  documentsCatalog,
  documentsEntry,
  note,
} from "./documents.support"

/**
 * Порт особистих документів над справжнім ядром даних (#1406): відмову й
 * версію дає фейковий сервер, а не підмінений хук.
 */

const TARGET = "00000000-0000-4000-8000-0000000000f1"
const OTHER = "00000000-0000-4000-8000-0000000000f2"
const EPOCH = "e".repeat(64)
const at = (n: number) => new Date(Date.UTC(2031, 0, 1, 0, 0, n)).toISOString()

let entry: CatalogEntry
beforeAll(async () => {
  // Без контракту прав: права судить DB-тест.
  const { rights, ...rest } = documentsEntry(await documentsCatalog())
  expect(rights).toBeDefined()
  entry = rest
})

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const undo of cleanups.splice(0)) undo()
})

const flush = () => act(async () => void (await settle(1_000)))

/**
 * Колонки, які на записі заповнює база: типове значення позначки й службові
 * дати (`now()` в обох на вставці). Фейк зберігає лише те, що прийшло.
 */
function fillColumns(fake: FakeSource) {
  const serve = fake.server.run
  let clock = 100
  type Request = Parameters<typeof serve>[0]
  type Wire = NonNullable<Request["operation"]>
  const filled = (wire: Wire): Wire => {
    const op = operationFromWire(fake.index, wire)
    if (!op.ok || !("values" in op.value)) return wire
    const now = at(++clock)
    const wired = operationToWire(fake.index, {
      ...op.value,
      values: {
        ...op.value.values,
        ...(op.value.action === "create"
          ? { deletionMark: false, createdAt: now }
          : {}),
        updatedAt: now,
      },
    })
    if (!wired.ok) throw new Error("fillColumns: the row does not encode")
    return wired.value
  }
  fake.server.run = (request) =>
    serve({
      ...request,
      ...(request.operation && { operation: filled(request.operation) }),
      ...(request.batch && { batch: request.batch.map(filled) }),
    } as Request)
}

interface Options {
  opened?: number
  listed?: boolean
  seed?: number
  without?: true
}

async function mount(options: Options = {}) {
  const { role, ...ordinary } = entry
  expect(role).toBe("personalVariants")
  const objects = [options.without === true ? ordinary : entry]
  const fake = createFakeSource({ objects, epoch: EPOCH })
  fillColumns(fake)
  const seed = (n: number, values: Record<string, unknown> = {}) =>
    fake.insert(OBJECT, {
      ref: key(n),
      description: `Doc ${n}`,
      documentKind: "note",
      target: TARGET,
      sharing: "personal",
      deletionMark: false,
      createdAt: at(n),
      updatedAt: at(n),
      body: note(`text ${n}`),
      ...values,
    })
  for (let n = 1; n <= (options.seed ?? 2); n++) seed(n)
  const catalog = testCatalog(objects)
  const { runtime, wire } = createTestRuntime({ fake, catalog })
  cleanups.push(() => runtime.dispose())
  const holder = createRuntimeHolder(runtime)

  const seen: {
    list?: SettingsDocumentList
    doc?: SettingsDocument
    actions?: SettingsDocumentActions
    states: string[]
  } = { states: [] }
  const host: {
    show?: (next: boolean) => void
    open?: (next: string | null) => void
  } = {}
  function Host() {
    const [listed, show] = useState(options.listed !== false)
    const [id, open] = useState(
      options.opened === undefined ? null : key(options.opened)
    )
    Object.assign(host, { show, open })
    seen.doc = useSettingsDocument({ kind: NOTE, id })
    seen.states.push(seen.doc.state)
    seen.actions = useSettingsDocumentActions()
    if (!listed) return null
    return createElement(SettingsDocuments, {
      kind: NOTE,
      target: TARGET,
      children: (list) => {
        seen.list = list
        return list.documents.map((d) =>
          createElement("li", { key: d.id }, d.name)
        )
      },
    })
  }
  render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        BodySchemasContext.Provider,
        { value: SCHEMAS },
        createElement(DataRuntimeProvider, { holder }, createElement(Host))
      )
    )
  )
  await flush()
  return {
    fake,
    wire,
    seed,
    seen,
    holder,
    runtime,
    writer: writerOf(runtime),
    /** Рядок сховища разом зі станом власних мутацій, повз порт. */
    row: (n: number) =>
      cardReader(runtime, { object: OBJECT, id: key(n) }).getSnapshot().row,
    names: () => seen.list!.documents.map((d) => d.name),
    pages: () => fake.log.filter(isPage).length,
    /** Документ із тілом, як його бачить людина на цю мить. */
    ready: () => {
      if (seen.doc?.state !== "ready")
        throw new Error(`the document is ${seen.doc?.state}`)
      return seen.doc
    },
    show: async (next: boolean) => {
      await act(async () => host.show!(next))
      await flush()
    },
    open: async (n: number | null) => {
      await act(async () => host.open!(n === null ? null : key(n)))
      await flush()
    },
    run: async <T>(call: (actions: SettingsDocumentActions) => T) => {
      let result: Awaited<T>
      await act(async () => {
        result = await call(seen.actions!)
        await settle(1_000)
      })
      return result!
    },
    refresh: async () => {
      await act(async () => {
        seen.list!.refresh()
        await settle(1_000)
      })
    },
    /** Чужий запис: інша вкладка чи пристрій, сигналу немає. */
    foreign: (n: number, values: Record<string, unknown>) =>
      fake.edit(OBJECT, key(n), { updatedAt: at(500), ...values }),
    stored: (n: number) => fake.row(OBJECT, key(n))!.values,
    runs: () => wire.calls.filter((c) => c.request.type === "run"),
  }
}

const conflict = { ok: false, error: { code: "command.conflict" } }

describe("the list of documents", () => {
  it("shows the documents of the kind and target, the latest changed first, without the bodies", async () => {
    const o = await mount()
    o.seed(3, { documentKind: "defaultVariant" })
    o.seed(4, { target: OTHER })
    o.seed(5, { deletionMark: true })
    await o.refresh()
    expect(o.names()).toEqual(["Doc 2", "Doc 1"])
    expect(o.seen.list).toMatchObject({
      available: true,
      status: "ready",
      atEnd: true,
    })
    const page = o.fake.log.filter(isPage).at(-1)!
    // Відсіює сервер: сторінка з чужими рядками показала б менше документів.
    expect(page.query).toMatchObject({
      where: {
        and: [
          { attribute: "documentKind", op: "eq", value: "note" },
          { attribute: "target", op: "eq", value: TARGET },
          { attribute: "deletionMark", op: "eq", value: false },
        ],
      },
    })
    expect(JSON.stringify(page.response)).not.toContain("text 1")
  })

  it("reads once when it is shown first, and anew when it is shown again at once", async () => {
    const o = await mount()
    expect(o.pages()).toBe(1)
    await o.show(false)
    o.seed(3)
    await o.show(true)
    expect(o.pages()).toBe(2)
    expect(o.names()).toEqual(["Doc 3", "Doc 2", "Doc 1"])
  })

  it("says there are more documents and reads them", async () => {
    const o = await mount({ seed: 120 })
    expect(o.names()).toHaveLength(100)
    expect(o.seen.list!.atEnd).toBe(false)
    await act(async () => {
      o.seen.list!.loadMore()
      await settle(1_000)
    })
    expect(o.names()).toHaveLength(120)
    expect(o.seen.list!.atEnd).toBe(true)
  })

  it("leaves out a deleted document the view keeps because of a refusal", async () => {
    const o = await mount({ opened: 1 })
    // Нерозв'язана відмова поза портом тримає рядок у вигляді.
    await act(async () => {
      o.writer.update(
        OBJECT,
        key(1),
        { description: "x" },
        { expectedVersion: 99, versionEpoch: EPOCH }
      )
      await settle(1_000)
    })
    o.foreign(1, { deletionMark: true })
    // Картка перечитує рядок, а перелік — ні: склад вигляду лишається старим.
    await act(async () => {
      await cardReader(o.runtime, { object: OBJECT, id: key(1) }).reread()
      await settle(1_000)
    })
    expect(o.row(1)).toMatchObject({
      state: "conflict",
      values: { deletionMark: true },
    })
    expect(o.names()).toEqual(["Doc 2"])
  })

  it("without the object there are no actions and no requests", async () => {
    const o = await mount({ without: true, opened: 1 })
    expect(o.seen.list).toMatchObject({ available: false, documents: [] })
    expect(o.seen.doc).toEqual({ state: "absent" })
    expect(o.seen.actions).toBeUndefined()
    expect(o.fake.log).toEqual([])
  })

  it("after the session ends no document is left in the tree", async () => {
    const o = await mount({ opened: 1 })
    expect(document.body.textContent).toContain("Doc 1")
    expect(o.ready().name).toBe("Doc 1")
    await act(async () => o.holder.replace(undefined, "signed-out"))
    await flush()
    expect(document.body.textContent).toBe("")
    expect(o.seen.list!.documents).toEqual([])
    expect(o.seen.doc).toEqual({ state: "absent" })
  })
})

describe("the open document", () => {
  it("a row that came with the list is being read, never damaged", async () => {
    const o = await mount()
    o.seen.states.length = 0
    o.fake.hold = isCard
    await o.open(1)
    expect(o.seen.doc).toEqual({ state: "reading" })
    await act(async () => {
      o.fake.hold = undefined
      o.fake.deliverAll()
      await settle(1_000)
    })
    expect(o.ready().body).toEqual(note("text 1"))
    expect(o.seen.states).not.toContain("unreadable")
  })

  it("a failed read is repeated", async () => {
    const o = await mount()
    o.fake.hold = isCard
    await o.open(1)
    await act(async () => {
      o.fake.hold = undefined
      o.fake.take().fail("command.forbidden")
      await settle(1_000)
    })
    const failed = o.seen.doc!
    if (failed.state !== "failed") throw new Error(failed.state)
    expect(failed.error).toMatchObject({ code: "command.forbidden" })
    await act(async () => {
      failed.retry!()
      await settle(1_000)
    })
    expect(o.ready().body).toEqual(note("text 1"))
  })

  it("a document that does not exist is absent, and nothing opened reads nothing", async () => {
    const o = await mount({ listed: false })
    expect(o.seen.doc).toEqual({ state: "absent" })
    expect(o.fake.log).toEqual([])
    await o.open(9)
    expect(o.seen.doc).toEqual({ state: "absent" })
  })
})

describe("the base of an action", () => {
  // Послідовність, на якій версія рядка замість бази стирала чужий запис.
  it("opened, a foreign write, the list is read again, saved: conflict", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    o.foreign(1, { body: note("foreign"), description: "Foreign" })
    await o.refresh()
    // Рядок у цій вкладці вже новіший за тіло, яке бачила людина.
    expect(o.names()).toContain("Foreign")
    expect(
      await o.run((a) => a.save({ id: key(1), base, body: note("mine") }))
    ).toMatchObject(conflict)
    expect(o.stored(1).body).toEqual(note("foreign"))
    // Нове тіло читається саме, і його база вже придатна.
    expect(o.ready().body).toEqual(note("foreign"))
    const again = o.ready().base
    expect(
      await o.run((a) =>
        a.save({ id: key(1), base: again, body: note("mine") })
      )
    ).toMatchObject({ ok: true })
    expect(o.stored(1).body).toEqual(note("mine"))
  })

  it.each(["rename first", "save first"])(
    "a rename and a save called together both succeed: %s",
    async (order) => {
      const o = await mount({ opened: 1 })
      const { base } = o.ready()
      const results = await o.run((a) => {
        const rename = () => a.rename({ id: key(1), base, name: "New" })
        const save = () => a.save({ id: key(1), base, body: note("new") })
        return Promise.all(
          order === "rename first" ? [rename(), save()] : [save(), rename()]
        )
      })
      expect(results).toMatchObject([{ ok: true }, { ok: true }])
      expect(o.stored(1)).toMatchObject({
        description: "New",
        body: note("new"),
      })
      // База, яку лишила остання дія, придатна для наступної.
      const last = results[1] as { base: SettingsBodyBase }
      const next = last.base
      expect(
        await o.run((a) => a.save({ id: key(1), base: next, body: note("3") }))
      ).toMatchObject({ ok: true })
    }
  )

  it("a foreign write between two own actions is a conflict", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    expect(
      await o.run((a) => a.rename({ id: key(1), base, name: "New" }))
    ).toMatchObject({ ok: true })
    o.foreign(1, { body: note("foreign") })
    expect(
      await o.run((a) => a.save({ id: key(1), base, body: note("mine") }))
    ).toMatchObject(conflict)
    expect(o.stored(1).body).toEqual(note("foreign"))
  })

  it("a document deleted in another tab is not written over", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    o.foreign(1, { deletionMark: true })
    expect(
      await o.run((a) => a.save({ id: key(1), base, body: note("mine") }))
    ).toMatchObject(conflict)
    expect(o.stored(1).body).toEqual(note("text 1"))
  })

  it("a save called after a deletion is a conflict, not a write into a deleted document", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    const [removed, saved] = await o.run((a) =>
      Promise.all([
        a.remove({ id: key(1), base }),
        a.save({ id: key(1), base, body: note("mine") }),
      ])
    )
    expect(removed).toEqual({ ok: true, base: undefined })
    expect(saved).toMatchObject(conflict)
    expect(o.names()).toEqual(["Doc 2"])
    expect(o.seen.doc).toEqual({ state: "absent" })
  })

  it("a refusal is handed to the caller and does not stay with the row", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    o.foreign(1, { description: "Foreign" })
    const save = () =>
      o.run((a) => a.save({ id: key(1), base, body: note("mine") }))
    expect(await save()).toMatchObject(conflict)
    expect(o.row(1)).toMatchObject({ state: "synced", fields: {} })
  })

  it("a save whose request was lost is reported as unknown and can be repeated", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    o.wire.replies.push(new Error("the transport broke"))
    const save = () =>
      o.run((a) => a.save({ id: key(1), base, body: note("mine") }))
    expect(await save()).toMatchObject({
      ok: false,
      error: { fate: "unknown" },
    })
    expect(o.stored(1).body).toEqual(note("text 1"))
    expect(o.row(1)).toMatchObject({ state: "synced", fields: {} })
    expect(await save()).toMatchObject({ ok: true })
    expect(o.stored(1).body).toEqual(note("mine"))
  })
})

describe("a document whose body is unreadable", () => {
  it("is renamed without its body and deleted, and cannot be saved over", async () => {
    const o = await mount({ seed: 1 })
    const future = note("future", { format: 9 })
    o.seed(2, { body: future })
    await o.open(2)
    const doc = o.seen.doc!
    if (doc.state !== "unreadable") throw new Error(doc.state)
    expect(doc).toMatchObject({ name: "Doc 2", reason: "format-unknown" })

    const save = () =>
      o.seen.actions!.save({
        id: key(2),
        // @ts-expect-error a base handed out without a body is no base of a save
        base: doc.base,
        body: note("x"),
      })
    await expect(save()).rejects.toThrow("ui.settings-body-unseen")
    expect(o.runs()).toEqual([])

    const renamed = await o.run((a) =>
      a.rename({ id: key(2), base: doc.base, name: "Renamed" })
    )
    expect(renamed).toMatchObject({ ok: true, base: { bodySeen: false } })
    expect(o.runs()).toHaveLength(1)
    expect(JSON.stringify(o.runs())).not.toContain('"body"')
    expect(o.stored(2)).toMatchObject({ description: "Renamed", body: future })
    expect(
      await o.run((a) => a.remove({ id: key(2), base: doc.base }))
    ).toMatchObject({ ok: true })
    expect(o.stored(2).deletionMark).toBe(true)
  })

  it("a body the server would refuse is refused before it is sent", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    const bad = note("x", { color: 1 })
    const refusal = {
      ok: false,
      error: {
        code: "command.invalid",
        path: "body",
        reason: "body-shape",
        detail: "color",
      },
    }
    expect(
      await o.run((a) => a.save({ id: key(1), base, body: bad }))
    ).toMatchObject(refusal)
    expect(
      await o.run((a) =>
        a.create({ key: key(8), target: TARGET, name: "n", body: bad })
      )
    ).toMatchObject(refusal)
    expect(o.runs()).toEqual([])
  })
})

describe("creating a document", () => {
  const create = (
    o: Awaited<ReturnType<typeof mount>>,
    text: string,
    name = "Mine"
  ) =>
    o.run((a) =>
      a.create({ key: key(8), target: TARGET, name, body: note(text) })
    )

  it("shows it in the list at once and gives a base for the next save", async () => {
    const o = await mount()
    const created = await create(o, "one")
    if (!created.ok) throw new Error(created.error.code)
    expect(o.names()).toContain("Mine")
    expect(o.stored(8)).toMatchObject({
      documentKind: "note",
      target: TARGET,
      body: note("one"),
    })
    expect(
      await o.run((a) =>
        a.save({ id: key(8), base: created.base!, body: note("two") })
      )
    ).toMatchObject({ ok: true })
  })

  // Епоху версій клієнт дістає лише читанням: без неї бази немає звідки взяти.
  it("before anything was read there is no base: the document is opened for it", async () => {
    const o = await mount({ listed: false })
    expect(await create(o, "one")).toEqual({ ok: true, base: undefined })
    await o.open(8)
    const { base } = o.ready()
    expect(
      await o.run((a) => a.save({ id: key(8), base, body: note("two") }))
    ).toMatchObject({ ok: true })
  })

  it("a lost answer: the document is found by its key, without another write", async () => {
    const o = await mount()
    o.fake.afterWrite = "lost"
    const created = await create(o, "one")
    expect(created).toMatchObject({ ok: true, base: { bodySeen: true } })
    expect(o.runs()).toHaveLength(1)
  })

  it("the request never came: it is repeated with the same key", async () => {
    const o = await mount()
    o.wire.replies.push(new Error("the transport broke"))
    expect(await create(o, "one")).toMatchObject({ ok: true })
    expect(o.runs()).toHaveLength(2)
    expect(o.stored(8).body).toEqual(note("one"))
  })

  /** Документ записано, а відповідь і читання за ключем загублено. */
  const lose = async (o: Awaited<ReturnType<typeof mount>>) => {
    o.fake.afterWrite = "lost"
    o.fake.hold = isCard
    let settled = false
    const pending = o.seen
      .actions!.create({
        key: key(8),
        target: TARGET,
        name: "Mine",
        body: note("one"),
      })
      .finally(() => (settled = true))
    await act(async () => {
      while (!settled) {
        await settle(200)
        while (o.fake.pending.length > 0)
          o.fake.take().fail("command.forbidden")
      }
    })
    o.fake.hold = undefined
    o.fake.afterWrite = undefined
    expect(await pending).toMatchObject({
      ok: false,
      error: { fate: "unknown" },
    })
    expect(o.stored(8).body).toEqual(note("one"))
  }

  it("a lost answer and a changed body: one document with the second body", async () => {
    const o = await mount()
    await lose(o)
    expect(await create(o, "two", "Second")).toMatchObject({ ok: true })
    expect(o.stored(8)).toMatchObject({
      description: "Second",
      body: note("two"),
    })
    // Відповіді на створення не було, тож у перелік документ приходить читанням.
    await o.refresh()
    expect(o.names()).toContain("Second")
    expect(o.names()).toHaveLength(3)
  })

  it.each<[string, Record<string, unknown>]>([
    ["changed", { body: note("foreign") }],
    ["deleted", { deletionMark: true }],
  ])(
    "a lost answer, then the document is %s in another tab: conflict",
    async (_, values) => {
      const o = await mount()
      await lose(o)
      o.foreign(8, values)
      const before = o.stored(8)
      expect(await create(o, "two")).toMatchObject(conflict)
      expect(o.stored(8)).toEqual(before)
    }
  )

  it("a deleted document with the same body is a conflict too", async () => {
    const o = await mount()
    await lose(o)
    o.foreign(8, { deletionMark: true })
    expect(await create(o, "one")).toMatchObject(conflict)
  })
})
