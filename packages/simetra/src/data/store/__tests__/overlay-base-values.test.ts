import { afterEach, describe, expect, it, vi } from "vitest"
import { statusSourceOf } from "../mutation-status"
import { type Mutation, type ViewHandle } from "../types"
import {
  TASK,
  isCard,
  key,
  readsOf,
  seed,
  settle,
  taskValues,
  watch,
  mutationOf,
  type AnyMutationStatus,
} from "./core-support"
import {
  EPOCH,
  OTHER_EPOCH,
  K,
  harness,
  type Harness,
  cardOf,
  rowOf,
  shown,
  mounted,
  holdReads,
} from "./overlay-harness"

afterEach(() => {
  vi.useRealTimers()
})

/*
 * База — клітинки й версія (`client-write.md` «`update`: база — клітинки й версія»): `baseValues` дає
 * клітинки змінених полів; поле, рівне клітинці, не йде на сервер; клітинка,
 * що розійшлась із підтвердженим рядком, — `conflict` без `run`; на дроті —
 * `expectedValues` (ADR-0096). Об'єкт з `beforeWrite` сервер звіряє лише за
 * версією, тож розбіжну базу там тримає тільки передперевірка.
 */
describe("update with baseValues (client-write.md «update: база — клітинки й версія»)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)
  const beforeWrite = () => harness(undefined, { beforeWrite: [TASK] })
  // Обидві відмови клієнт будує до порту: `run` не пішов (`docs/architecture/client-write.md` «Помилки»).
  const conflict = {
    code: "command.conflict",
    reason: "fields",
    fate: "not_applied",
  }
  const unread = {
    code: "command.unavailable",
    reason: "base-unread",
    fate: "not_applied",
  }

  it("sends the given fields with their cells as expectedValues; a foreign change of another field survives", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toMatchObject({ ok: true })
    expect(ops(h)).toEqual([
      {
        action: "update",
        object: h.fake.index.byRef.get(TASK)!.id,
        id: K,
        expectedVersion: version,
        values: { title: "a" },
        expectedValues: { title: "t1" },
      },
    ])
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "theirs",
    })
  })

  it("a cell that diverged from the confirmed row settles conflict without a run", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.fake.edit(TASK, K, { title: "theirs" })
    card.refresh()
    await settle()
    expect(shown(rowOf(card)).values.title).toBe("theirs")
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(0)
    expect(shown(rowOf(card))).toMatchObject({
      state: "conflict",
      values: { title: "theirs" },
      mutation: { id: m.id, state: "conflict" },
    })
  })

  it("beforeWrite: a diverged cell under the current version is never sent — the server would not check fields", async () => {
    const h = beforeWrite()
    const { card } = await mounted(h)
    h.fake.edit(TASK, K, { title: "theirs" })
    card.refresh()
    await settle()
    // Хост бере версію з поточного рядка, а базу — з початку редагування.
    const current = shown(rowOf(card)).version
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: current, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(0)
    expect(h.fake.row(TASK, K)!.values.title).toBe("theirs")
  })

  /**
   * A beforeWrite key held by a list, its lazy `notes` read once by a card at
   * the first version and now stale: the list brought a newer version.
   */
  async function staleLazy(foreign: Record<string, unknown>) {
    const h = beforeWrite()
    seed(h.fake, 1, 1)
    const list = h.core.view({ kind: "keys", object: TASK, keys: [K] })
    watch(list)
    // Картка дочитує ліниве поле й звільняється: його версія лишається старою.
    const card = cardOf(h.core)
    const unsubscribe = card.subscribe(() => {})
    await settle()
    unsubscribe()
    const version = shown(rowOf(list)).version
    h.fake.edit(TASK, K, foreign)
    list.refresh()
    await settle()
    const stored = shown(rowOf(list))
    expect(stored.version).toBeGreaterThan(version)
    expect(stored.values.notes).toBe("body 1")
    expect(stored.staleFields).toEqual(["notes"])
    return { h, list, version, current: stored.version }
  }

  it("beforeWrite: a stale lazy cell is re-read in card form before the attempt — a foreign change under the current version is a conflict without a run", async () => {
    const { h, list, current } = await staleLazy({ notes: "theirs" })
    const cards = readsOf(h.fake, TASK).filter(isCard).length
    // Хост бере версію з поточного рядка, а базу — з початку редагування.
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: current, baseValues: { notes: "body 1" } }
    )
    expect(mutationOf(shown(rowOf(list)))).toMatchObject({
      id: m.id,
      state: "pending",
    })
    expect(await m.settled).toEqual({ ok: false, error: conflict })
    await settle()
    expect(readsOf(h.fake, TASK).filter(isCard).length).toBe(cards + 1)
    expect(h.port.runs).toBe(0)
    expect(h.fake.row(TASK, K)!.values.notes).toBe("theirs")
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("beforeWrite: the start re-read confirms the lazy cell — the attempt goes with the stored version", async () => {
    const { h, current } = await staleLazy({ title: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: 1, baseValues: { notes: "body 1" } }
    )
    expect(await m.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(1)
    expect(ops(h)[0]).toMatchObject({ expectedVersion: current })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "theirs",
      notes: "mine",
    })
  })

  it("removed during the start re-read: erased, or cancelled, the attempt frees the key without a run", async () => {
    for (const cancel of [false, true]) {
      const { h, list, current } = await staleLazy({ notes: "theirs" })
      h.fake.hold = (read) => isCard(read)
      const m = h.core.update(
        TASK,
        K,
        { notes: "mine" },
        { expectedVersion: current, baseValues: { notes: "body 1" } }
      )
      await settle()
      h.fake.setVisibleScopes([])
      list.refresh()
      await settle()
      expect(rowOf(list)).toMatchObject({
        state: "removed",
        mutation: { id: m.id, state: "pending" },
      })
      if (cancel) mutationOf(rowOf(list))!.cancel!()
      h.fake.hold = undefined
      h.fake.deliverAll()
      expect(await m.settled).toMatchObject({
        ok: false,
        error: { code: "data.mutation-erased" },
      })
      await settle()
      expect(h.inspect.mutations()).toEqual([])
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
      expect(h.port.runs).toBe(0)
    }
  })

  it("a cancel in the notification of the start, before its re-read: erased, nothing read or sent, the key free", async () => {
    const { h, list, current } = await staleLazy({ notes: "theirs" })
    const cards = readsOf(h.fake, TASK).filter(isCard).length
    h.fake.setVisibleScopes([])
    list.refresh()
    await settle()
    let reached = false
    list.subscribe(() => {
      const mutation = mutationOf(rowOf(list))
      if (reached || mutation?.state !== "pending") return
      reached = true
      mutation.cancel!()
    })
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: current, baseValues: { notes: "body 1" } }
    )
    expect(reached).toBe(true)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    await settle()
    expect(readsOf(h.fake, TASK).filter(isCard).length).toBe(cards)
    expect(h.port.runs).toBe(0)
    expect(h.inspect.mutations()).toEqual([])
  })

  it.each([
    ["confirms the base", { title: "theirs" }, true],
    ["finds no row", { title: "theirs" }, false],
    ["finds another value", { notes: "theirs" }, true],
  ])(
    "a cancel during the start re-read of an edit made on a removed row, the re-read %s: erased, nothing sent",
    async (_, foreign, back) => {
      const { h, list, current } = await staleLazy(foreign)
      const before = h.fake.row(TASK, K)!.values.notes
      h.fake.setVisibleScopes([])
      list.refresh()
      await settle()
      expect(rowOf(list).state).toBe("removed")
      h.fake.hold = (read) => isCard(read)
      const m = h.core.update(
        TASK,
        K,
        { notes: "mine" },
        { expectedVersion: current, baseValues: { notes: "body 1" } }
      )
      await settle()
      // Правку зроблено вже на `removed`, тож її значень ніхто не стирав.
      expect(h.inspect.mutations()).toMatchObject([
        { id: m.id, state: "pending", erased: false },
      ])
      mutationOf(rowOf(list))!.cancel!()
      if (back) h.fake.setVisibleScopes(undefined)
      h.fake.hold = undefined
      h.fake.deliverAll()
      expect(await m.settled).toMatchObject({
        ok: false,
        error: { code: "data.mutation-erased" },
      })
      await settle()
      expect(h.port.runs).toBe(0)
      expect(h.fake.row(TASK, K)!.values.notes).toBe(before)
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    }
  )

  /** No row from the start re-read: `failed` with `retry`, nothing sent (S2). */
  async function unreadWith(
    h: Harness,
    m: Mutation,
    list: ViewHandle
  ): Promise<void> {
    expect(await m.settled).toEqual({ ok: false, error: unread })
    await settle()
    expect(h.port.runs).toBe(0)
    expect(h.fake.row(TASK, K)!.values.notes).toBe("theirs")
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    const view = shown(rowOf(list))
    expect(mutationOf(view)).toMatchObject({ id: m.id, state: "failed" })
    expect(mutationOf(view)).toHaveProperty("retry")
  }

  it("beforeWrite: the start re-read failed — failed with retry and no run, never the caller's current version", async () => {
    const { h, list, current } = await staleLazy({ notes: "theirs" })
    h.fake.hold = (read) => isCard(read)
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: current, baseValues: { notes: "body 1" } }
    )
    await settle()
    expect(h.port.runs).toBe(0)
    h.fake.take((read) => isCard(read)).fail("command.unavailable")
    h.fake.hold = undefined
    await unreadWith(h, m, list)
  })

  it("beforeWrite: the start re-read answered from an abandoned epoch — failed with retry and no run (S2)", async () => {
    const { h, list, current } = await staleLazy({ notes: "theirs" })
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    h.fake.hold = (read) => isCard(read)
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: current, baseValues: { notes: "body 1" } }
    )
    await settle()
    const reread = h.fake.take((read) => isCard(read))
    h.fake.hold = undefined
    h.fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    expect(h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    h.fake.epoch = EPOCH
    reread.answer()
    await unreadWith(h, m, list)
  })

  it("beforeWrite: the start re-read without an answer for 5 s — failed with retry and no run (S2)", async () => {
    const { h, list, current } = await staleLazy({ notes: "theirs" })
    vi.useFakeTimers()
    h.fake.hold = (read) => isCard(read)
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: current, baseValues: { notes: "body 1" } }
    )
    await settle()
    vi.advanceTimersByTime(5_000)
    await settle()
    vi.useRealTimers()
    await unreadWith(h, m, list)
  })

  it("beforeWrite: a revert to the base sends nothing, also over a foreign change, which stays", async () => {
    for (const foreign of [false, true]) {
      const h = beforeWrite()
      const { version } = await mounted(h)
      if (foreign) h.fake.edit(TASK, K, { notes: "theirs" })
      const m = h.core.update(
        TASK,
        K,
        { title: "t1", notes: "body 1" },
        {
          expectedVersion: version,
          baseValues: { title: "t1", notes: "body 1" },
        }
      )
      expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
      expect(h.port.runs).toBe(0)
      expect(h.fake.row(TASK, K)!.values.notes).toBe(
        foreign ? "theirs" : "body 1"
      )
    }
  })

  it("beforeWrite: two changed fields go with the checked row's version; a foreign change of one of them refuses both", async () => {
    for (const foreign of [false, true]) {
      const h = beforeWrite()
      const { version } = await mounted(h)
      const theirs = foreign ? h.fake.edit(TASK, K, { notes: "theirs" }) : 0
      const values = { title: "c", notes: "n" }
      const m = h.core.update(TASK, K, values, {
        expectedVersion: version,
        baseValues: { title: "t1", notes: "body 1" },
      })
      const result = await m.settled
      expect(h.port.runs).toBe(1)
      expect(ops(h)[0]).toMatchObject({ expectedVersion: version, values })
      if (!foreign) {
        expect(result).toMatchObject({ ok: true })
        continue
      }
      // Сервер з `beforeWrite` судить версією: відмова `version`, а повтор
      // версійного шляху бачить розбіжну клітинку `notes`.
      expect(result).toMatchObject({
        ok: false,
        error: { code: "command.conflict", reason: "version" },
      })
      await settle()
      expect(h.port.runs).toBe(1)
      expect(h.fake.row(TASK, K)!.version).toBe(theirs)
      expect(h.fake.row(TASK, K)!.values).toMatchObject({
        title: "t1",
        notes: "theirs",
      })
    }
  })

  it("two quick edits of one field: the second runs over the shown value of the first", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    // Поле показує значення першої, ще в польоті: воно й база другої.
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "a" } }
    )
    h.port.release()
    await settle()
    const written = await first.settled
    const confirmed = written.ok ? written.rows[0]!.version : 0
    h.port.release()
    await settle()
    expect(await second.settled).toMatchObject({ ok: true })
    expect(ops(h)[1]).toMatchObject({
      expectedVersion: confirmed,
      values: { title: "b" },
      expectedValues: { title: "a" },
    })
    expect(shown(rowOf(card)).values.title).toBe("b")
  })

  it("two quick edits of one field: a stale base behind the own ok write settles conflict without a run", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    // База з початку редагування: її людина бачила до першої правки.
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    h.port.release()
    expect(await first.settled).toMatchObject({ ok: true })
    await settle()
    h.port.release()
    expect(await second.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("a")
  })

  it("a refused predecessor: the successor runs over the caller's base and the server checks it", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    h.port.release()
    expect(await first.settled).toMatchObject({ ok: false })
    h.port.refuse = undefined
    await settle()
    h.port.release()
    expect(await second.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    expect(ops(h)[1]).toMatchObject({
      expectedVersion: version,
      values: { title: "b" },
      expectedValues: { title: "t1" },
    })
  })

  it("a successor repeating a refused predecessor's value still sends it", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "a", notes: "x" },
      { expectedVersion: version, baseValues: { title: "t1", notes: "body 1" } }
    )
    h.port.release()
    await first.settled
    h.port.refuse = undefined
    await settle()
    h.port.release()
    // `run` несе й `title`: «збережено» без нього хост не почує.
    expect(await second.settled).toMatchObject({ ok: true })
    await settle()
    expect(h.port.runs).toBe(2)
    expect(ops(h)[1]).toMatchObject({
      expectedVersion: version,
      values: { title: "a", notes: "x" },
      expectedValues: { title: "t1", notes: "body 1" },
    })
    expect(h.inspect.mutations()).toEqual([])
    expect(shown(rowOf(card)).values).toMatchObject({
      title: "a",
      notes: "x",
    })
  })

  it("an object marked stale-client before the start re-read: failed, no run, the key free", async () => {
    const { h, list, current } = await staleLazy({ notes: "theirs" })
    // Позначка stale-client — у сповіщенні того `commit`, що стартує спробу,
    // до її перечитування: відповідь читання відмовляє пізня відмова.
    let marked = false
    list.subscribe(() => {
      if (marked || mutationOf(rowOf(list)) === undefined) return
      marked = true
      h.core.staleClient(TASK)
    })
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: current, baseValues: { notes: "body 1" } }
    )
    expect(await m.settled).toEqual({ ok: false, error: unread })
    await settle()
    expect(marked).toBe(true)
    expect(h.port.runs).toBe(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(h.fake.row(TASK, K)!.values.notes).toBe("theirs")
  })

  it("a hidden row is checked against the start re-read's answer (S1)", async () => {
    for (const foreign of [true, false]) {
      const h = beforeWrite()
      const { card, version } = await mounted(h)
      // Перечитування, яке ставить `hide`, тримається: рядок лишається
      // прихованим.
      holdReads(h.fake)
      h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
      await settle()
      expect(rowOf(card)).toEqual({ key: K, state: "hidden" })
      const current = foreign
        ? h.fake.edit(TASK, K, { title: "theirs" })
        : version
      const held = h.fake.pending.length
      const m = h.core.update(
        TASK,
        K,
        { title: "a" },
        { expectedVersion: current, baseValues: { title: "t1" } }
      )
      await settle()
      // Відповідь перечитування на старті — сам рядок сервера.
      expect(h.fake.pending.length).toBe(held + 1)
      h.fake.take(held).answer()
      if (foreign) {
        expect(await m.settled).toEqual({ ok: false, error: conflict })
        expect(h.port.runs).toBe(0)
        expect(h.fake.row(TASK, K)!.values.title).toBe("theirs")
      } else {
        expect(await m.settled).toMatchObject({ ok: true })
        expect(ops(h)[0]).toMatchObject({ expectedVersion: version })
      }
      await settle()
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
      h.fake.hold = undefined
      h.fake.deliverAll()
      await settle()
    }
  })

  it("a key without an owner is checked against the start re-read's answer (S1)", async () => {
    for (const foreign of [true, false]) {
      const h = beforeWrite()
      await mounted(h)
      seed(h.fake, 2, 2)
      const loose = key(2)
      const version = h.fake.row(TASK, loose)!.version
      const current = foreign
        ? h.fake.edit(TASK, loose, { title: "theirs" })
        : version
      const m = h.core.update(
        TASK,
        loose,
        { title: "a" },
        { expectedVersion: current, baseValues: { title: "t2" } }
      )
      if (foreign) {
        expect(await m.settled).toEqual({ ok: false, error: conflict })
        expect(h.port.runs).toBe(0)
        expect(h.fake.row(TASK, loose)!.values.title).toBe("theirs")
      } else {
        expect(await m.settled).toMatchObject({ ok: true })
        expect(ops(h)[0]).toMatchObject({
          expectedVersion: version,
          expectedValues: { title: "t2" },
        })
      }
      await settle()
      expect(h.inspect.keyBusy(TASK, loose)).toBe(false)
    }
  })

  it("a value equal to a live predecessor's is no noop: it waits, and its start judges the caller's base", async () => {
    for (const refused of [true, false]) {
      const h = harness()
      const { version } = await mounted(h)
      h.port.hold = true
      if (refused) h.port.refuse = { code: "command.busy", fate: "not_applied" }
      const first = h.core.update(
        TASK,
        K,
        { title: "a" },
        { expectedVersion: version, baseValues: { title: "t1" } }
      )
      const repeat = h.core.update(
        TASK,
        K,
        { title: "a" },
        { expectedVersion: version, baseValues: { title: "t1" } }
      )
      let early: unknown
      void repeat.settled.then((r) => (early = r))
      await settle()
      expect(early).toBeUndefined()
      h.port.release()
      const result = await first.settled
      expect(result.ok).toBe(!refused)
      h.port.refuse = undefined
      h.port.hold = false
      h.port.release()
      if (refused) {
        expect(await repeat.settled).toMatchObject({ ok: true })
        expect(h.port.runs).toBe(2)
        expect(ops(h)[1]).toMatchObject({
          expectedVersion: version,
          values: { title: "a" },
          expectedValues: { title: "t1" },
        })
      } else {
        // База з-перед успішного попередника застаріла.
        expect(await repeat.settled).toEqual({ ok: false, error: conflict })
        expect(h.port.runs).toBe(1)
      }
    }
  })

  it("baseValues must cover every given field: a DataError before the journal and the transport", async () => {
    const h = beforeWrite()
    const { card } = await mounted(h)
    const v2 = h.fake.edit(TASK, K, { title: "theirs" })
    expect(() =>
      h.core.update(
        TASK,
        K,
        { title: "a", notes: "x" },
        { expectedVersion: v2, baseValues: { title: "t1" } }
      )
    ).toThrow(expect.objectContaining({ code: "data.base-values-incomplete" }))
    await settle()
    expect(h.port.runs).toBe(0)
    expect(h.inspect.mutations()).toEqual([])
    expect(rowOf(card)).not.toHaveProperty("mutation")
    expect(h.fake.row(TASK, K)!.values.title).toBe("theirs")
  })

  it("beforeWrite: a stored row the version-epoch switch left unproved is no base — the start re-read checks it (G1)", async () => {
    const h = beforeWrite()
    const { version } = await mounted(h)
    // Сесія переходить у нову епоху версій читанням іншого ключа.
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    h.fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    expect(h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    // Відновлення бази: той самий номер версії, інші значення.
    const server = h.fake.row(TASK, K)!
    ;(server.values as Record<string, unknown>).title = "theirs"
    expect(h.fake.row(TASK, K)!.version).toBe(version)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toEqual({ ok: false, error: conflict })
    await settle()
    expect(h.port.runs).toBe(0)
    expect(h.fake.row(TASK, K)!.values.title).toBe("theirs")
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })
})

/*
 * Одна повторна спроба версійного шляху (`client-write.md` «Конфлікт»): сервер
 * з `beforeWrite` звіряє лише версію, тож на відмову `version` ядро
 * перечитує ключ і, якщо кожна клітинка звірена й дорівнює новішому рядку,
 * повторює спробу рівно раз — лише зі зміненими полями.
 */
describe("the status of a mutation for a host (Е3, client-data.md «Стан мутації для хоста»)", () => {
  const sourceOf = (m: Mutation) => statusSourceOf(m)!
  const statusOf = (m: Mutation): AnyMutationStatus => sourceOf(m).status()

  it("in the journal: queued and pending, then settled with the result; the same object while unchanged", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    expect(statusOf(first)).toEqual({ id: first.id, state: "pending" })
    expect(statusOf(second)).toEqual({ id: second.id, state: "queued" })
    expect(statusOf(first)).toBe(statusOf(first))
    const heard = vi.fn()
    const stop = sourceOf(first).subscribe(heard)
    h.port.release()
    const result = await first.settled
    expect(heard).toHaveBeenCalled()
    expect(statusOf(first)).toEqual({ id: first.id, state: "settled", result })
    expect(statusOf(second)).toEqual({ id: second.id, state: "pending" })
    stop()
  })

  it("a refusal behind the head of the key queue has the state and actions of the journal; its retry runs", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const second = h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: version }
    )
    h.port.release()
    await first.settled
    h.port.release()
    await second.settled
    await settle()
    h.port.refuse = undefined
    h.port.hold = false
    // Рядок показує голову черги; стан наступниці — лише з журналу.
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({ id: first.id })
    const refused = statusOf(second)
    expect(refused).toMatchObject({
      id: second.id,
      state: "failed",
      error: { code: "command.busy" },
    })
    expect(Object.keys(refused).sort()).toEqual([
      "cancel",
      "error",
      "id",
      "retry",
      "state",
    ])
    const again = refused.retry!()!
    expect(await again.settled).toMatchObject({ ok: true })
    await settle()
    expect(h.port.runs).toBe(3)
    expect(shown(rowOf(card)).values).toMatchObject({ notes: "b" })
    // Повтор — дія користувача: стара мутація осідає термінальною.
    expect(statusOf(second)).toMatchObject({
      state: "settled",
      result: { ok: false, error: { code: "command.busy" } },
    })
    expect(statusOf(again)).toMatchObject({ state: "settled" })
    statusOf(first).cancel!()
    expect(h.inspect.mutations()).toEqual([])
    expect(statusOf(first)).toMatchObject({
      state: "settled",
      result: { ok: false },
    })
  })

  it("a refusal before the journal (closed runtime): refused with dismiss only, then settled", () => {
    const h = harness()
    h.core.close("disposed")
    const m = h.core.update(TASK, K, { title: "a" }, { expectedVersion: 1 })
    const refused = statusOf(m)
    expect(refused).toMatchObject({
      id: m.id,
      state: "refused",
      error: { code: "command.unavailable" },
    })
    expect(Object.keys(refused).sort()).toEqual([
      "dismiss",
      "error",
      "id",
      "state",
    ])
    const heard = vi.fn()
    sourceOf(m).subscribe(heard)
    refused.dismiss!()
    expect(heard).toHaveBeenCalledTimes(1)
    expect(statusOf(m)).toEqual({
      id: m.id,
      state: "settled",
      result: { ok: false, error: refused.error },
    })
  })

  it("erased before its start: dropped with data.mutation-erased and dismiss only", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.core.update(TASK, K, { title: "a" }, { expectedVersion: version })
    const queued = h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: version }
    )
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    await queued.settled
    const erased = statusOf(queued)
    expect(erased).toMatchObject({
      state: "dropped",
      error: { code: "data.mutation-erased" },
    })
    expect(Object.keys(erased).sort()).toEqual([
      "dismiss",
      "error",
      "id",
      "state",
    ])
  })

  it("an update equal to its base is settled at once: nothing is sent", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "t1" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(statusOf(m)).toMatchObject({
      id: m.id,
      state: "settled",
      result: { ok: true, rows: [undefined] },
    })
    expect(h.port.runs).toBe(0)
  })
})

describe("the successor of a refused head keeps the caller's base (K1, client-write.md «Черга ключа запису й доказ бази»)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)
  const base = (version: number) => ({
    expectedVersion: version,
    baseValues: { title: "t1" },
  })

  /**
   * The head `{ title: "a" }` is refused with its confirmation re-read still
   * open, so `successor` waits queued. A successor with a base covers the
   * head, which has left; one without does not, and the user cancels the head
   * before the re-read settles and starts the successor.
   * `committed` — the server did write the head's `"a"` before it answered
   * `internal`: only the re-read can tell.
   */
  async function refusedHead(
    successor: (h: Harness, version: number) => Mutation,
    { committed = false }: { committed?: boolean } = {}
  ) {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.internal", fate: "not_applied" }
    const head = h.core.update(TASK, K, { title: "a" }, base(version))
    const next = successor(h, version)
    holdReads(h.fake)
    if (committed) h.fake.edit(TASK, K, { title: "a" })
    h.port.release()
    await head.settled
    h.port.refuse = undefined
    h.port.hold = false
    await settle()
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    const left = h.inspect.mutations().every((m) => m.id !== head.id)
    let settled = false
    void next.settled.then(() => (settled = true))
    if (!left) mutationOf(shown(rowOf(card)))!.cancel!()
    await settle()
    // Re-read still held: the successor must not have settled without it.
    const settledEarly = settled
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    return { h, card, version, next, left, settledEarly }
  }

  it("the refused head has left and its successor runs over the caller's base", async () => {
    const { h, card, next, left, settledEarly } = await refusedHead(
      (h, version) => h.core.update(TASK, K, { title: "b" }, base(version))
    )
    expect(left).toBe(true)
    expect(settledEarly).toBe(false)
    expect(await next.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "b" } }],
    })
    expect(h.port.runs).toBe(2)
    expect(ops(h)[1]).toMatchObject({
      values: { title: "b" },
      expectedValues: { title: "t1" },
    })
    expect(shown(rowOf(card)).values).toMatchObject({ title: "b" })
  })

  it("a successor without baseValues: the head stays until cancelled, then the caller's version goes without expectedValues", async () => {
    const { h, version, next, left } = await refusedHead((h, version) =>
      h.core.update(TASK, K, { title: "b" }, { expectedVersion: version })
    )
    expect(left).toBe(false)
    expect(await next.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    expect(ops(h)[1]).toEqual({
      action: "update",
      object: expect.anything(),
      id: K,
      expectedVersion: version,
      values: { title: "b" },
    })
  })

  it("a field equal to the refused value is sent over the caller's base", async () => {
    const { h, card, next } = await refusedHead((h, version) =>
      h.core.update(
        TASK,
        K,
        { title: "a", notes: "n" },
        {
          expectedVersion: version,
          baseValues: { title: "t1", notes: "body 1" },
        }
      )
    )
    expect(await next.settled).toMatchObject({ ok: true })
    expect(ops(h)[1]).toMatchObject({
      values: { title: "a", notes: "n" },
      expectedValues: { title: "t1", notes: "body 1" },
    })
    expect(shown(rowOf(card)).values).toMatchObject({
      title: "a",
      notes: "n",
    })
  })

  it("P1: the refused head did commit — a changed successor gets conflict against the confirmed row, not ok", async () => {
    const { h, card, next, settledEarly } = await refusedHead(
      (h, version) => h.core.update(TASK, K, { title: "b" }, base(version)),
      { committed: true }
    )
    expect(settledEarly).toBe(false)
    expect(await next.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([
      { id: next.id, state: "conflict" },
    ])
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({
      id: next.id,
      state: "conflict",
    })
  })

  it("P2: the refused head did commit — conflict without a run, no partial write of the other field", async () => {
    const { h, next } = await refusedHead(
      (h, version) =>
        h.core.update(
          TASK,
          K,
          { title: "b", notes: "n" },
          {
            expectedVersion: version,
            baseValues: { title: "t1", notes: "body 1" },
          }
        ),
      { committed: true }
    )
    expect(await next.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "body 1",
    })
  })

  // Повернення до бази — не правка (спека відмови поля §5.2, рядок 1), і не
  // твердження про сервер (§5.11): `noop` не чекає голови й не судить, що вона
  // записала. Значення голови лишається її відмовою, доки людина не діє.
  it.each([{ committed: false }, { committed: true }])(
    "an update equal to its base behind the head is a noop, and the refused head stays (committed: $committed)",
    async ({ committed }) => {
      const { h, next, left, settledEarly } = await refusedHead(
        (h, version) => h.core.update(TASK, K, { title: "t1" }, base(version)),
        { committed }
      )
      expect(left).toBe(false)
      expect(settledEarly).toBe(true)
      expect(await next.settled).toMatchObject({ ok: true, rows: [undefined] })
      expect(h.port.runs).toBe(1)
      expect(h.fake.row(TASK, K)!.values.title).toBe(committed ? "a" : "t1")
    }
  )

  it.each([{ committed: false }, { committed: true }])(
    "a field equal to its base is not sent: the run carries the other one, and the title stays the server's (committed: $committed)",
    async ({ committed }) => {
      const { h, next, left } = await refusedHead(
        (h, version) =>
          h.core.update(
            TASK,
            K,
            { title: "t1", notes: "n" },
            {
              expectedVersion: version,
              baseValues: { title: "t1", notes: "body 1" },
            }
          ),
        { committed }
      )
      expect(left).toBe(false)
      expect(await next.settled).toMatchObject({ ok: true })
      const { values, expectedValues } = ops(h)[1]!
      expect({ values, expectedValues }).toEqual({
        values: { notes: "n" },
        expectedValues: { notes: "body 1" },
      })
      expect(h.fake.row(TASK, K)!.values).toMatchObject({
        title: committed ? "a" : "t1",
        notes: "n",
      })
    }
  )
})
