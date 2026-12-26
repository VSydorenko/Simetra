// @vitest-environment jsdom
import { act } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { cardReader } from "simetra/data"
import {
  isCard,
  isPage,
  key,
  settle,
} from "../../../data/store/__tests__/core-support"
import type { SettingsBodyBase } from "../documents"
import { OBJECT, note } from "./documents.support"
import { EPOCH, OTHER, TARGET, conflict, flush, mount } from "./port.support"

/** Документи порту над справжнім ядром даних (#1406). */

type Port = Awaited<ReturnType<typeof mount>>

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

  // Номер версії після відновлення бази збігається: чужий вміст видно лише за
  // епохою.
  it.each<[string, (o: Port, base: SettingsBodyBase) => Promise<unknown>]>([
    [
      "save",
      (o, base) =>
        o.run((a) => a.save({ id: key(1), base, body: note("mine") })),
    ],
    ["deletion", (o, base) => o.run((a) => a.remove({ id: key(1), base }))],
  ])(
    "a %s after the database was restored under the same version is a conflict",
    async (_, act) => {
      const o = await mount({ opened: 1 })
      const { base } = o.ready()
      const version = o.fake.restore("f".repeat(64), OBJECT, key(1), {
        body: note("restored"),
      })
      expect(version).toBe(base.version)
      await o.refresh()
      await o.refresh()
      const before = o.stored(1)
      expect(await act(o, base)).toMatchObject(conflict)
      expect(o.stored(1)).toEqual(before)
    }
  )

  it("three actions called together from one base all succeed", async () => {
    const o = await mount({ opened: 1 })
    const { base } = o.ready()
    expect(
      await o.run((a) =>
        Promise.all([
          a.rename({ id: key(1), base, name: "Second" }),
          a.rename({ id: key(1), base, name: "Third" }),
          a.save({ id: key(1), base, body: note("new") }),
        ])
      )
    ).toMatchObject([{ ok: true }, { ok: true }, { ok: true }])
    expect(o.stored(1)).toMatchObject({
      description: "Third",
      body: note("new"),
    })
  })

  // Черга дій — у межах одного екземпляра: база другого не рухається.
  describe("of two instances of the actions", () => {
    it("the second change from one base is a conflict, nothing is lost", async () => {
      const o = await mount({ opened: 1 })
      const { base } = o.ready()
      const [renamed, saved] = await o.run((a) =>
        Promise.all([
          a.rename({ id: key(1), base, name: "New" }),
          o.seen.others!.save({ id: key(1), base, body: note("mine") }),
        ])
      )
      expect(renamed).toMatchObject({ ok: true })
      expect(saved).toMatchObject(conflict)
      expect(o.stored(1)).toMatchObject({
        description: "New",
        body: note("text 1"),
      })
    })

    // Відоме обмеження: новий текст лишається в позначеному документі.
    it("a deletion after a save from one base succeeds, and the text stays under the mark", async () => {
      const o = await mount({ opened: 1 })
      const { base } = o.ready()
      const [saved, removed] = await o.run((a) =>
        Promise.all([
          a.save({ id: key(1), base, body: note("mine") }),
          o.seen.others!.remove({ id: key(1), base }),
        ])
      )
      expect(saved).toMatchObject({ ok: true })
      expect(removed).toMatchObject({ ok: true })
      expect(o.stored(1)).toMatchObject({
        body: note("mine"),
        deletionMark: true,
      })
    })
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

  // Сесія ще нічого не читала: база — версія власного запису в епосі відповіді.
  it.each([
    ["is saved over its own version", false],
    ["changed by someone else is a conflict", true],
  ])("before anything was read the new document %s", async (_, foreign) => {
    const o = await mount({ listed: false })
    const created = await create(o, "one")
    if (!created.ok) throw new Error(created.error.code)
    if (foreign) o.foreign(8, { description: "Theirs" })
    const saved = await o.run((a) =>
      a.save({ id: key(8), base: created.base!, body: note("two") })
    )
    expect(saved).toMatchObject(
      foreign
        ? { ok: false, error: { code: "command.conflict" } }
        : { ok: true }
    )
    expect(o.stored(8).body).toEqual(note(foreign ? "one" : "two"))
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
