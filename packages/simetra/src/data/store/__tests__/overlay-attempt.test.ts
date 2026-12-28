import { type CommandError } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  coreInternals,
  createCore,
  inspectCore,
  type CoreSession,
} from "../core"
import { DISCARDS_MAX } from "../session"
import { statusSourceOf } from "../mutation-status"
import { createCoreSource, createReadLimiter } from "../source"
import { createFakeSource, type FakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type CoreSnapshot,
  type RowView,
  type Values,
  type ViewHandle,
} from "../types"
import {
  OBJECTS,
  TASK,
  isCard,
  isKeys,
  key,
  keysOf,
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
  withoutRows,
  holdReads,
} from "./overlay-harness"

afterEach(() => {
  vi.useRealTimers()
})

/*
 * Хост чує `ok` лише з відповіді сервера на `run` цієї спроби; `run` несе
 * кожне поле, що відрізняється від бази; локальна перевірка може лише
 * відмовити. Виняток — локальний `noop`: слати нічого (`client-write.md` «`update`: база — клітинки й версія», «`ok` лише з `run`»).
 */
describe("ok only from the attempt's own run, which carries every changed field (client-write.md «update: база — клітинки й версія»)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)
  // Повернення до бази не є твердженням про сервер (спека відмови поля §5.11):
  // `noop` не чекає перечитування M1 і чужого чи загубленого `B` не чіпає.
  const noop = {
    ok: true,
    rows: [undefined],
    writtenVersions: [undefined],
  }
  // Розбіжна база: ту саму відмову дають і передперевірка до порту, і CAS
  // сервера; розрізняє їх лічильник `run`.
  const conflict = {
    code: "command.conflict",
    reason: "fields",
    fate: "not_applied",
  }
  const both = (version: number) => ({
    expectedVersion: version,
    baseValues: { title: "t1", notes: "body 1" },
  })

  /**
   * P `{ title: "a" }` is refused with `refusal`; S `{ title: "a", notes:
   * "n" }` waits behind it. `committed` — the server wrote P's `"a"` before
   * it answered.
   */
  async function refusedPredecessor(
    refusal: CommandError,
    committed: boolean,
    base = "t1",
    title = "a"
  ) {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = refusal
    const p = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const s = h.core.update(
      TASK,
      K,
      { title, notes: "n" },
      {
        expectedVersion: version,
        baseValues: { title: base, notes: "body 1" },
      }
    )
    if (committed) h.fake.edit(TASK, K, { title: "a" })
    h.port.release()
    await p.settled
    h.port.refuse = undefined
    h.port.hold = false
    await settle()
    return { h, s, version }
  }

  for (const code of ["command.forbidden", "command.internal"] as const) {
    it(`P refused ${code}, nothing committed: S sends title too and settles ok over the caller's base`, async () => {
      const { h, s, version } = await refusedPredecessor(
        { code, fate: "not_applied" },
        false
      )
      expect(await s.settled).toMatchObject({ ok: true })
      expect(ops(h)[1]).toMatchObject({
        expectedVersion: version,
        values: { title: "a", notes: "n" },
        expectedValues: { title: "t1", notes: "body 1" },
      })
      expect(h.fake.row(TASK, K)!.values).toMatchObject({
        title: "a",
        notes: "n",
      })
    })
  }

  it("P refused command.internal after it committed: S shown that title runs with notes alone", async () => {
    const { h, s } = await refusedPredecessor(
      { code: "command.internal", fate: "applied" },
      true,
      "a"
    )
    expect(await s.settled).toMatchObject({ ok: true })
    const { values, expectedValues } = ops(h)[1]!
    expect({ values, expectedValues }).toEqual({
      values: { notes: "n" },
      expectedValues: { notes: "body 1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "n",
    })
  })

  it("P refused command.internal after it committed: S changing both fields runs with both over the confirmed row", async () => {
    const { h, s } = await refusedPredecessor(
      { code: "command.internal", fate: "applied" },
      true,
      "a",
      "c"
    )
    expect(await s.settled).toMatchObject({ ok: true })
    expect(ops(h)[1]).toMatchObject({
      values: { title: "c", notes: "n" },
      expectedValues: { title: "a", notes: "body 1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "c",
      notes: "n",
    })
  })

  /**
   * M1 `{ title: "B" }` reaches the server and answers with `refusal`; its
   * confirmation re-read is held, so the key stays busy. `then` acts on M1
   * (or not); M2 sets the title back to the caller's base `t1`, or to `title`.
   */
  async function revertBehind(
    refusal: CommandError,
    then: (h: Harness, m1: RowView) => void = () => {},
    {
      deliverFirst = false,
      title = "t1",
    }: { deliverFirst?: boolean; title?: string } = {}
  ) {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = refusal
    holdReads(h.fake)
    h.fake.edit(TASK, K, { title: "B" })
    const m1 = h.core.update(
      TASK,
      K,
      { title: "B" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await m1.settled
    h.port.refuse = undefined
    await settle()
    if (deliverFirst) {
      h.fake.hold = undefined
      h.fake.deliverAll()
      await settle()
    }
    then(h, rowOf(card))
    const m2 = h.core.update(
      TASK,
      K,
      { title },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    let early: unknown
    void m2.settled.then((r) => (early = r))
    await settle()
    const settledBeforeRead = early
    const busyBeforeRead = h.inspect.keyBusy(TASK, K)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    return { h, card, m2, settledBeforeRead, busyBeforeRead }
  }

  const unknown = { code: "command.unavailable", fate: "unknown" } as const

  it("M1 unknown, its re-read open: M2 back to the base is a noop, M1 stays", async () => {
    const { h, m2, settledBeforeRead } = await revertBehind(unknown)
    expect(settledBeforeRead).toMatchObject(noop)
    expect(await m2.settled).toMatchObject(noop)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([{ state: "unknown" }])
    expect(h.fake.row(TASK, K)!.values.title).toBe("B")
  })

  it("M1 failed command.internal, its re-read open: M2 back to the base is a noop, M1 stays", async () => {
    const { h, m2, settledBeforeRead } = await revertBehind(
      { code: "command.internal", fate: "not_applied" },
      // Шлях `failed`, не `unknown` сусіднього випадку.
      (_, m1) => expect(mutationOf(shown(m1))!.state).toBe("failed")
    )
    expect(settledBeforeRead).toMatchObject(noop)
    expect(await m2.settled).toMatchObject(noop)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([{ state: "failed" }])
  })

  it("M1 unknown and dismissed, its re-read open: the key is busy, M2 is a noop all the same", async () => {
    const { h, card, m2, settledBeforeRead, busyBeforeRead } =
      await revertBehind(unknown, (h, m1) => {
        mutationOf(shown(m1))!.dismiss!()
        expect(h.inspect.mutations()).toEqual([])
        expect(h.inspect.keyBusy(TASK, K)).toBe(true)
      })
    expect(settledBeforeRead).toMatchObject(noop)
    expect(await m2.settled).toMatchObject(noop)
    expect(h.port.runs).toBe(1)
    // `noop` не каже, що `t1` на сервері: вимога перечитати стоїть далі, і
    // саме вона показує записане `B`.
    expect(busyBeforeRead).toBe(true)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "B" },
    })
  })

  it("M1 unknown after its re-read: the key is free, M2 is a noop and the journal still holds M1", async () => {
    const { h, m2 } = await revertBehind(
      unknown,
      (h) => {
        expect(h.inspect.keyBusy(TASK, K)).toBe(false)
        expect(h.inspect.mutations()).toHaveLength(1)
      },
      { deliverFirst: true }
    )
    expect(await m2.settled).toMatchObject(noop)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([{ state: "unknown" }])
  })

  // Ті самі стани з правкою замість повернення: `noop` тут був би загубленою
  // правкою, а `run` без звірки — тихим перезаписом `B`.
  it.each<{
    name: string
    refusal: CommandError
    act?: (h: Harness, m1: RowView) => void
    deliverFirst?: boolean
  }>([
    { name: "unknown, its re-read open", refusal: unknown },
    {
      name: "failed, its re-read open",
      refusal: { code: "command.internal", fate: "not_applied" },
    },
    {
      name: "unknown and dismissed, its re-read open",
      refusal: unknown,
      act: (h, m1) => {
        mutationOf(shown(m1))!.dismiss!()
        expect(h.inspect.keyBusy(TASK, K)).toBe(true)
      },
    },
    {
      name: "unknown after its re-read",
      refusal: unknown,
      act: (h) => expect(h.inspect.keyBusy(TASK, K)).toBe(false),
      deliverFirst: true,
    },
  ])(
    "M1 $name: a changed M2 waits for the row and gets conflict against the confirmed B",
    async ({ refusal, act, deliverFirst = false }) => {
      const { h, m2, settledBeforeRead } = await revertBehind(refusal, act, {
        deliverFirst,
        title: "c",
      })
      if (!deliverFirst) expect(settledBeforeRead).toBeUndefined()
      expect(await m2.settled).toEqual({ ok: false, error: conflict })
      expect(h.port.runs).toBe(1)
      expect(h.fake.row(TASK, K)!.values.title).toBe("B")
    }
  )

  /**
   * M1 `{ title: "B" }` (base t1): the server commits B, then answers with
   * `refusal`. Reads are held; `act` acts on M1's row; the 5 s limit of the
   * confirmation re-read passes, so the key is free and the stored row
   * still reads t1. M2 then gives `values` back over the base.
   */
  async function afterTimedOutReread(
    refusal: CommandError,
    act: (m1: RowView) => void,
    values: Record<string, unknown>
  ) {
    vi.useFakeTimers()
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = refusal
    holdReads(h.fake)
    h.fake.edit(TASK, K, { title: "B" })
    const m1 = h.core.update(
      TASK,
      K,
      { title: "B" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await m1.settled
    h.port.refuse = undefined
    await settle()
    act(rowOf(card))
    vi.advanceTimersByTime(5_000)
    await settle()
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(h.inspect.mutations()).toEqual([])
    const m2 = h.core.update(TASK, K, values, both(version))
    // Спроба вже стартувала над старим рядком: `ok` запису лінивого поля
    // чекає читання, якого відповідь `run` не несе.
    h.fake.hold = undefined
    h.fake.deliverAll()
    const result = await m2.settled
    vi.useRealTimers()
    return { h, result }
  }

  it("PA: M1 answered internal after its commit (applied — unknown), dismissed, re-read timed out — M2 back to the base sends nothing and writes nothing over B", async () => {
    const { h, result } = await afterTimedOutReread(
      { code: "command.internal", fate: "applied" },
      (m1) => mutationOf(shown(m1))!.dismiss!(),
      { title: "t1" }
    )
    expect(result).toMatchObject(noop)
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("B")
  })

  it("PA2: M1 unknown, dismissed, re-read timed out — M2 back to the base sends nothing and writes nothing over B", async () => {
    const { h, result } = await afterTimedOutReread(
      unknown,
      (m1) => mutationOf(shown(m1))!.dismiss!(),
      { title: "t1" }
    )
    expect(result).toMatchObject(noop)
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("B")
  })

  it("PA3: as PA, M2 with another changed field — the run carries that field alone; B stays", async () => {
    const { h, result } = await afterTimedOutReread(
      { code: "command.internal", fate: "applied" },
      (m1) => mutationOf(shown(m1))!.dismiss!(),
      { title: "t1", notes: "n" }
    )
    expect(result).toMatchObject({ ok: true })
    const { values, expectedValues } = ops(h)[1]!
    expect({ values, expectedValues }).toEqual({
      values: { notes: "n" },
      expectedValues: { notes: "body 1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "B",
      notes: "n",
    })
  })

  // Рядок сховища застарів, і передперевірка розбіжності не бачить: чуже чи
  // загублене `B` береже лише CAS сервера за полями.
  it.each<{ name: string; refusal: CommandError; values: Values }>([
    {
      name: "PA, applied",
      refusal: { code: "command.internal", fate: "applied" },
      values: { title: "c" },
    },
    { name: "PA2, unknown", refusal: unknown, values: { title: "c" } },
    {
      name: "PA3, applied, with another field",
      refusal: { code: "command.internal", fate: "applied" },
      values: { title: "c", notes: "n" },
    },
  ])(
    "$name: M1 dismissed, its re-read timed out — a changed M2 runs over the stale row and the server refuses it by fields",
    async ({ refusal, values }) => {
      const { h, result } = await afterTimedOutReread(
        refusal,
        (m1) => mutationOf(shown(m1))!.dismiss!(),
        values
      )
      expect(result).toMatchObject({ ok: false, error: conflict })
      expect(h.port.runs).toBe(2)
      expect(ops(h)[1]).toMatchObject({
        values,
        expectedValues: { title: "t1" },
      })
      expect(h.fake.row(TASK, K)!.values).toMatchObject({
        title: "B",
        notes: "body 1",
      })
    }
  )

  it.each([
    { title: "t2", outcome: noop, does: "back to the base sends nothing" },
    {
      title: "c",
      outcome: { ok: false, error: conflict },
      does: "with a change gets conflict, not ok",
    },
  ])(
    "PB: a key without an owner — M1 committed B and answered internal (applied — unknown), dismissed; M2 $does, B stays",
    async ({ title, outcome }) => {
      const h = harness()
      await mounted(h)
      seed(h.fake, 2, 2)
      const loose = key(2)
      const version = h.fake.row(TASK, loose)!.version
      h.port.hold = true
      h.port.refuse = { code: "command.internal", fate: "applied" }
      const m1 = h.core.update(
        TASK,
        loose,
        { title: "B" },
        { expectedVersion: version, baseValues: { title: "t2" } }
      )
      await settle()
      h.fake.edit(TASK, loose, { title: "B" })
      h.port.release()
      await m1.settled
      h.port.refuse = undefined
      h.port.hold = false
      await settle()
      expect(h.inspect.keyBusy(TASK, loose)).toBe(false)
      const refused: AnyMutationStatus = statusSourceOf(m1)!.status()
      refused.dismiss!()
      const m2 = h.core.update(
        TASK,
        loose,
        { title },
        { expectedVersion: version, baseValues: { title: "t2" } }
      )
      expect(await m2.settled).toMatchObject(outcome)
      expect(h.port.runs).toBe(1)
      expect(h.fake.row(TASK, loose)!.values.title).toBe("B")
    }
  )

  it("a free key with an empty journal: the run carries the changed field alone", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const m = h.core.update(TASK, K, { title: "t1", notes: "n" }, both(version))
    expect(await m.settled).toMatchObject({ ok: true })
    const { values, expectedValues } = ops(h)[0]!
    expect({ values, expectedValues }).toEqual({
      values: { notes: "n" },
      expectedValues: { notes: "body 1" },
    })
  })
})

describe("the one retry of the version path (client-write.md «Конфлікт»)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)
  const beforeWrite = () => harness(undefined, { beforeWrite: [TASK] })
  const versionRefusal = { code: "command.conflict", reason: "version" }

  it("a foreign change of another field survives the retry; the retry carries the given fields", async () => {
    const h = beforeWrite()
    const { card, version } = await mounted(h)
    const theirs = h.fake.edit(TASK, K, { notes: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toMatchObject({
      ok: true,
      // Рядок `run` — без лінивих колонок (`data-read.md` «Конверт і обробник»).
      rows: [{ values: { title: "a" } }],
    })
    expect(ops(h)).toHaveLength(2)
    expect(ops(h)[0]).toMatchObject({ expectedVersion: version })
    expect(ops(h)[1]).toEqual({
      action: "update",
      object: h.fake.index.byRef.get(TASK)!.id,
      id: K,
      expectedVersion: theirs,
      values: { title: "a" },
      expectedValues: { title: "t1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "theirs",
    })
    await settle()
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "a", notes: "theirs" },
    })
    expect(h.inspect.mutations()).toEqual([])
  })

  it("the mutation stays pending through the re-read of the retry", async () => {
    const h = beforeWrite()
    const { card, seen, version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    holdReads(h.fake)
    const before = seen.seen.length
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    expect(h.port.runs).toBe(1)
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({
      id: m.id,
      state: "pending",
    })
    h.fake.hold = undefined
    h.fake.deliverAll()
    expect(await m.settled).toMatchObject({ ok: true })
    await settle()
    expect(h.port.runs).toBe(2)
    for (const frame of seen.seen.slice(before))
      expect(mutationOf(shown(frame.rows[0]!))?.state ?? "none").not.toBe(
        "conflict"
      )
  })

  it("a changed base cell: conflict after the re-read, no second run", async () => {
    const h = beforeWrite()
    const { card, version } = await mounted(h)
    h.fake.edit(TASK, K, { title: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("theirs")
    expect(shown(rowOf(card))).toMatchObject({
      state: "conflict",
      values: { title: "theirs" },
      mutation: { id: m.id, state: "conflict" },
    })
  })

  it("exactly one retry: a second version refusal settles conflict", async () => {
    const h = beforeWrite()
    const { version } = await mounted(h)
    // Чужа зміна іншого поля перед кожним із трьох перших `run`.
    let edits = 0
    h.port.before = () => {
      if (edits < 3) h.fake.edit(TASK, K, { notes: `theirs ${++edits}` })
    }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    await settle()
    expect(h.port.runs).toBe(2)
    expect(h.fake.row(TASK, K)!.values.title).toBe("t1")
  })

  // Хук пише й інші об'єкти тією самою транзакцією: їхня версія — не версія
  // цього рядка, тож повтор стер би чуже, а питати людину нема про що.
  it.each<[string, CommandError["object"], string, number]>([
    ["this object", { kind: "Catalog", name: "Task" }, "conflict", 2],
    ["no object", undefined, "conflict", 2],
    ["another object", { kind: "Catalog", name: "Order" }, "failed", 1],
    [
      "a register of the same name",
      { kind: "InformationRegister", name: "Task" },
      "failed",
      1,
    ],
  ])(
    "a version refusal about %s: the row is read again",
    async (_, object, state, runs) => {
      const h = harness()
      const { card, version } = await mounted(h)
      h.fake.edit(TASK, K, { title: "theirs" })
      expect(shown(rowOf(card)).values.title).toBe("t1")
      const refusal: CommandError = {
        code: "command.conflict",
        reason: "version",
        fate: "not_applied",
        ...(object === undefined ? {} : { object }),
      }
      h.port.refuse = refusal
      const m = h.core.update(
        TASK,
        K,
        { notes: "mine" },
        { expectedVersion: version, baseValues: { notes: "body 1" } }
      )
      expect(await m.settled).toEqual({ ok: false, error: refusal })
      await settle()
      expect(shown(rowOf(card))).toMatchObject({
        state,
        values: { title: "theirs" },
        mutation: { id: m.id, state },
      })
      expect(h.port.runs).toBe(runs)
    }
  )

  it("a lazy cell the re-read could not confirm is not checked: conflict, no retry", async () => {
    const h = beforeWrite()
    seed(h.fake, 1, 1)
    const list = h.core.view({ kind: "keys", object: TASK, keys: [K] })
    watch(list)
    const card = cardOf(h.core)
    const unsubscribe = card.subscribe(() => {})
    await settle()
    unsubscribe()
    const version = shown(rowOf(list)).version
    h.fake.edit(TASK, K, { notes: "theirs" })
    // Перечитування повтору (форма картки) тримається й падає, а список тим
    // часом приносить новішу версію з лінивим полем застарілим.
    h.fake.hold = (read) => isCard(read)
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: version, baseValues: { notes: "body 1" } }
    )
    await settle()
    expect(h.port.runs).toBe(1)
    list.refresh()
    await settle()
    expect(shown(rowOf(list)).staleFields).toEqual(["notes"])
    expect(shown(rowOf(list)).values.notes).toBe("body 1")
    h.fake.take((read) => isCard(read)).fail("command.unavailable")
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.notes).toBe("theirs")
  })

  it("a retry re-read with no proving row checks nothing: no retry with the caller's older version", async () => {
    const h = beforeWrite()
    const { card, version } = await mounted(h)
    // Сховище підтверджує новішу версію за чужою зміною іншого поля: спроба
    // шле її, а не старішу версію викликача.
    const checked = h.fake.edit(TASK, K, { notes: "x" })
    card.refresh()
    await settle()
    expect(shown(rowOf(card)).version).toBe(checked)
    let edits = 0
    h.port.before = () => {
      if (edits++ === 0) h.fake.edit(TASK, K, { notes: "theirs" })
    }
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    expect(ops(h)).toMatchObject([{ expectedVersion: checked }])
    // Перечитування повтору падає: рядка, що доводить базу, немає.
    h.fake.take(() => true).fail("command.unavailable")
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("t1")
  })

  it("a lazy cell is checked over the card form re-read: the retry goes through", async () => {
    const h = beforeWrite()
    const { version } = await mounted(h)
    h.fake.edit(TASK, K, { title: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { notes: "mine" },
      { expectedVersion: version, baseValues: { notes: "body 1" } }
    )
    expect(await m.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "theirs",
      notes: "mine",
    })
  })

  /** A version refusal whose retry re-read is held; the row then goes `removed`. */
  async function removedDuringRetry() {
    const h = beforeWrite()
    const { card, version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.fake.hold = (read) => isKeys(read)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    expect(h.port.runs).toBe(1)
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card)).toMatchObject({
      state: "removed",
      mutation: { id: m.id, state: "pending" },
    })
    const deliver = async () => {
      h.fake.hold = undefined
      h.fake.deliverAll()
      await settle()
    }
    return { h, card, m, deliver }
  }

  it("a cancel during the retry re-read settles the refusal and frees the key; no second run", async () => {
    const { h, card, m, deliver } = await removedDuringRetry()
    mutationOf(rowOf(card))!.cancel!()
    expect(h.inspect.mutations()).toEqual([])
    await deliver()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(h.port.runs).toBe(1)
  })

  /**
   * The host takes the mutation out in the notification of the `commit` that
   * queued its next step, before the step leaves: `at` names that frame.
   */
  function cancelInFrame(h: Harness, card: ViewHandle, at: () => boolean) {
    const seen = { runs: -1 }
    card.subscribe(() => {
      if (seen.runs >= 0 || rowOf(card).state === "removed" || !at()) return
      seen.runs = h.port.runs
      h.core.commit(
        (w) =>
          w.apply(
            TASK,
            { rows: [], absent: [K] },
            coreInternals(h.core).epochs.next(),
            EPOCH
          ),
        h.core.token()
      )
      mutationOf(rowOf(card))!.cancel!()
    })
    return seen
  }

  it("a cancel between the retry re-read and the second run settles the refusal of the first and frees the key", async () => {
    const h = beforeWrite()
    const { card, version } = await mounted(h)
    const theirs = h.fake.edit(TASK, K, { notes: "theirs" })
    // Кадр перечитування повтору: рядок чужої версії, база звірена.
    const seen = cancelInFrame(
      h,
      card,
      () => shown(rowOf(card)).version === theirs
    )
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { ...versionRefusal, fate: "not_applied" },
    })
    await settle()
    // Стану досягнуто: перший `run` відмовлено, другий ще не пішов.
    expect(seen.runs).toBe(1)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toEqual([])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a cancel with the second run in flight: its ok is the outcome, not the refusal of the first", async () => {
    const h = beforeWrite()
    const { card, version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    h.port.release()
    await settle()
    expect(h.port.runs).toBe(2)
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    mutationOf(rowOf(card))!.cancel!()
    h.port.release()
    expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
    expect(h.fake.row(TASK, K)!.values.title).toBe("a")
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("values erased during the retry re-read: conflict, no second run", async () => {
    const { h, m, deliver } = await removedDuringRetry()
    await deliver()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    expect(h.inspect.mutations()).toMatchObject([
      { id: m.id, state: "conflict", erased: true },
    ])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(h.port.runs).toBe(1)
  })

  it("a key without an owner: the retry checks the cells against the re-read's answer", async () => {
    const h = beforeWrite()
    await mounted(h)
    seed(h.fake, 2, 2)
    const loose = key(2)
    const version = h.fake.row(TASK, loose)!.version
    // Чужа зміна іншого поля — між звіркою на старті й `run`.
    let edited = false
    h.port.before = () => {
      if (edited) return
      edited = true
      h.fake.edit(TASK, loose, { notes: "theirs" })
    }
    const m = h.core.update(
      TASK,
      loose,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t2" } }
    )
    expect(await m.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    expect(h.fake.row(TASK, loose)!.values).toMatchObject({
      title: "a",
      notes: "theirs",
    })
  })

  it("without baseValues a version refusal is a conflict without a retry", async () => {
    const h = beforeWrite()
    const { version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("t1")
  })
})

/*
 * За межею відкинутих (спека ядра §5.3, рядок 8 §5.14 для K4): сесія перейшла
 * в нову епоху версій, а база далі відповідає з покинутої — кожна відповідь
 * перечитування відкинута. Запитувач однаково отримує наслідок, тож спроба
 * осідає й відпускає ключ.
 */
describe("past the discard bound a write still settles and frees the key", () => {
  async function pastBound(h: Harness) {
    vi.useFakeTimers()
    const views = await mounted(h)
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    h.fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    h.fake.epoch = EPOCH
    other.refresh()
    for (let i = 0; i < DISCARDS_MAX + 1; i++) {
      await settle()
      vi.advanceTimersByTime(60_000)
    }
    await settle()
    expect(h.inspect.versionEpochs()).toMatchObject({ unavailable: true })
    return views
  }

  it("the confirmation re-read of a refusal", async () => {
    const h = harness()
    const { version } = await pastBound(h)
    h.port.refuse = { code: "command.internal", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.internal" },
    })
    await settle()
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("the confirmation re-read of a result without rows", async () => {
    const h = harness()
    const { version } = await pastBound(h)
    h.port.transform = withoutRows
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    let result: unknown
    void m.settled.then((r) => (result = r))
    await settle()
    expect(result).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [undefined],
    })
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a write with baseValues over a row the epoch switch left unproved: the start re-read settles it, nothing sent", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await pastBound(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    let result: unknown
    void m.settled.then((r) => (result = r))
    await settle()
    expect(result).toEqual({
      ok: false,
      error: {
        code: "command.unavailable",
        reason: "base-unread",
        fate: "not_applied",
      },
    })
    expect(h.port.runs).toBe(0)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("the start re-read of an unchecked cell: failed with retry, no run", async () => {
    const h = harness()
    await pastBound(h)
    // Ключ без рядка в сховищі: клітинку звіряє лише перечитування.
    seed(h.fake, 3, 3)
    const m = h.core.update(
      TASK,
      key(3),
      { title: "a" },
      { expectedVersion: 1, baseValues: { title: "t3" } }
    )
    let result: unknown
    void m.settled.then((r) => (result = r))
    await settle()
    expect(result).toEqual({
      ok: false,
      error: {
        code: "command.unavailable",
        reason: "base-unread",
        fate: "not_applied",
      },
    })
    expect(h.port.runs).toBe(0)
    expect(h.inspect.keyBusy(TASK, key(3))).toBe(false)
  })
})

/*
 * «Рядок підтверджено» (`client-write.md` «`update`: база — клітинки й версія») — заборона за замовчуванням: базою запису з
 * `baseValues` є лише рядок без позначок `epoch` і `minVersion`, з версією
 * відомої поточної епохи. Інакше — перечитування ключа на старті й звірка з
 * його відповіддю. Сценарії межі гідратації: серверне ядро перемкнуло епоху
 * посеред рендера, знімок змішаний; база відновлена з тим самим номером
 * версії й іншими значеннями.
 */
describe("a confirmed row is the only stored base (client-write.md «update: база — клітинки й версія»)", () => {
  const conflict: CommandError = {
    code: "command.conflict",
    reason: "fields",
    fate: "not_applied",
  }
  // Перечитування не довело бази: `run` не пішов (`docs/architecture/client-write.md` «`update`: база —
  // клітинки й версія», «Помилки»).
  const unread: CommandError = {
    code: "command.unavailable",
    reason: "base-unread",
    fate: "not_applied",
  }

  function coreOver(fake: FakeSource) {
    const runs = { n: 0 }
    const source = createCoreSource(
      () => fake.adapter,
      fake.index,
      createReadLimiter(DEFAULT_CORE_LIMITS.readParallel),
      {
        run: (request) => {
          runs.n++
          return fake.server.run(request)
        },
        read: (items) => fake.server.read(items),
      }
    )
    const core = createCore({
      subject: "u1",
      sortLanguage: "en-US",
      timezone: "UTC",
      source,
      index: fake.index,
      log: () => {},
    })
    return { core, runs, inspect: inspectCore(core) }
  }

  const stored = (core: CoreSession, k = K) =>
    coreInternals(core).objects.get(TASK)!.rows.get(k)!

  /**
   * The snapshot of a server core; `switched` — it switched the epoch
   * mid-render (K stays of the old one).
   */
  async function snapshotOf(switched: boolean, epoch: string | null = EPOCH) {
    const fake = createFakeSource({
      objects: OBJECTS,
      epoch,
      beforeWrite: [TASK],
    })
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2))
    const server = coreOver(fake)
    watch(server.core.view({ kind: "keys", object: TASK, keys: [K] }))
    await settle()
    const other = server.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    await settle()
    if (switched) {
      fake.epoch = OTHER_EPOCH
      other.refresh()
      await settle()
    }
    const snapshot = JSON.parse(
      JSON.stringify(server.core.dehydrate())
    ) as CoreSnapshot
    const version = fake.row(TASK, K)!.version
    // Відновлення бази: той самий номер версії, інші значення.
    fake.restore(fake.epoch, TASK, K, { title: "theirs" })
    expect(fake.row(TASK, K)!.version).toBe(version)
    return { fake, snapshot, version }
  }

  /** A based write over the restored row: a start re-read, `conflict`, 0 runs. */
  async function refusedOver(
    fake: FakeSource,
    client: ReturnType<typeof coreOver>,
    version: number,
    error: CommandError = conflict
  ) {
    const cards = readsOf(fake, TASK).filter(isCard).length
    const m = client.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toEqual({ ok: false, error })
    await settle()
    expect(readsOf(fake, TASK).filter(isCard).length).toBe(cards + 1)
    expect(client.runs.n).toBe(0)
    expect(fake.row(TASK, K)!.values.title).toBe("theirs")
    expect(client.inspect.keyBusy(TASK, K)).toBe(false)
  }

  it("after hydration with no known current epoch the row is no base (PROBE-H)", async () => {
    const { fake, snapshot, version } = await snapshotOf(true)
    const client = coreOver(fake)
    client.core.hydrate(snapshot)
    watch(client.core.view({ kind: "keys", object: TASK, keys: [K] }))
    expect(client.inspect.versionEpochs().current).toBeNull()
    await refusedOver(fake, client, version)
  })

  // Без `baseValues` перечитування старту немає: пару доводить лише дріт.
  it("after hydration a command without a base carries the epoch of the row, not of the session: conflict, the foreign value is kept", async () => {
    const { fake, snapshot, version } = await snapshotOf(true)
    const client = coreOver(fake)
    client.core.hydrate(snapshot)
    watch(client.core.view({ kind: "keys", object: TASK, keys: [K] }))
    expect(client.inspect.versionEpochs().current).toBeNull()
    expect(stored(client.core)).toMatchObject({ version, versionEpoch: EPOCH })
    expect(fake.epoch).toBe(OTHER_EPOCH)
    const m = client.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(client.runs.n).toBe(1)
    expect(fake.row(TASK, K)).toMatchObject({
      version,
      values: { title: "theirs" },
    })
  })

  it("the first answer of another epoch after a mixed snapshot: a command without a base carries the epoch of the held row (PROBE-H2)", async () => {
    const { fake, snapshot, version } = await snapshotOf(true)
    const client = coreOver(fake)
    client.core.hydrate(snapshot)
    fake.hold = (read) => isKeys(read) && keysOf(read.query).includes(K)
    watch(client.core.view({ kind: "keys", object: TASK, keys: [K] }))
    const other = client.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    other.refresh()
    await settle()
    expect(client.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    expect(stored(client.core)).toMatchObject({ version, versionEpoch: EPOCH })
    const m = client.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(fake.row(TASK, K)!.version).toBe(version)
    expect(fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("the first answer of another epoch after a mixed snapshot: a row of the old epoch is no base (PROBE-H2)", async () => {
    const { fake, snapshot, version } = await snapshotOf(true)
    const client = coreOver(fake)
    client.core.hydrate(snapshot)
    fake.hold = (read) => isKeys(read) && keysOf(read.query).includes(K)
    watch(client.core.view({ kind: "keys", object: TASK, keys: [K] }))
    const other = client.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    other.refresh()
    await settle()
    expect(client.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    const e = stored(client.core)
    expect(e.versionEpoch).toBe(EPOCH)
    expect(e.stale.epoch).toBeUndefined()
    fake.hold = undefined
    await refusedOver(fake, client, version)
  })

  it("a row of a snapshot without an epoch, once an answer sets the current one: no base (row epoch ≠ current)", async () => {
    const { fake, snapshot, version } = await snapshotOf(false, null)
    // Знімок бази без епохи; перша відповідь клієнта несе епоху: поточна
    // стає нею без перемикання, рядок K лишається без епохи й без позначок.
    fake.epoch = OTHER_EPOCH
    const client = coreOver(fake)
    client.core.hydrate(snapshot)
    fake.hold = (read) => isKeys(read) && keysOf(read.query).includes(K)
    watch(client.core.view({ kind: "keys", object: TASK, keys: [K] }))
    const other = client.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    other.refresh()
    await settle()
    expect(client.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    const e = stored(client.core)
    expect(e.versionEpoch).toBeNull()
    expect(e.stale).toEqual({})
    fake.hold = undefined
    await refusedOver(fake, client, version)
  })

  it("a row marked with a newer known version is no base, though of the current epoch (minVersion)", async () => {
    const { fake, snapshot, version } = await snapshotOf(true)
    // Клієнт читає з епохи рядка: поточна епоха — та сама.
    fake.epoch = EPOCH
    const client = coreOver(fake)
    client.core.hydrate(snapshot)
    const other = client.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    other.refresh()
    await settle()
    expect(client.inspect.versionEpochs().current).toBe(EPOCH)
    const e = stored(client.core)
    expect(e.versionEpoch).toBe(EPOCH)
    expect(e.stale.epoch).toBeUndefined()
    expect(e.stale.minVersion).toBeDefined()
    await refusedOver(fake, client, version)
  })

  it("a database without version epochs: no current epoch is known, neither the stored row nor a re-read answer proves a base — failed, nothing sent", async () => {
    const fake = createFakeSource({
      objects: OBJECTS,
      epoch: null,
      beforeWrite: [TASK],
    })
    seed(fake, 1, 1)
    const client = coreOver(fake)
    watch(client.core.view({ kind: "card", object: TASK, key: K }))
    await settle()
    expect(client.inspect.versionEpochs().current).toBeNull()
    const e = stored(client.core)
    expect(e.versionEpoch).toBeNull()
    expect(e.stale).toEqual({})
    const version = fake.row(TASK, K)!.version
    fake.restore(fake.epoch, TASK, K, { title: "theirs" })
    await refusedOver(fake, client, version, unread)
  })

  it("a row with only the epoch mark (a null-epoch answer after the switch) is no base (PROBE-S)", async () => {
    const fake = createFakeSource({
      objects: OBJECTS,
      epoch: EPOCH,
      beforeWrite: [TASK],
    })
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2))
    const client = coreOver(fake)
    const card = client.core.view({ kind: "card", object: TASK, key: K })
    watch(card)
    await settle()
    const other = client.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    await settle()
    fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    card.refresh()
    await settle()
    fake.epoch = null
    card.refresh()
    await settle()
    const e = stored(client.core)
    expect(e.stale.epoch).toBe(true)
    expect(e.versionEpoch).toBe(OTHER_EPOCH)
    expect(client.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    // Перечитування на старті відповідає первинна база поточної епохи.
    fake.epoch = OTHER_EPOCH
    const version = fake.row(TASK, K)!.version
    fake.restore(fake.epoch, TASK, K, { title: "theirs" })
    await refusedOver(fake, client, version)
  })

  it("a re-read answer without an epoch proves no base — failed, nothing sent (PROBE-N)", async () => {
    const fake = createFakeSource({
      objects: OBJECTS,
      epoch: EPOCH,
      beforeWrite: [TASK],
    })
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2))
    const client = coreOver(fake)
    const card = client.core.view({ kind: "card", object: TASK, key: K })
    watch(card)
    await settle()
    const other = client.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    await settle()
    fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    card.refresh()
    await settle()
    // Відповідь без епохи лишає рядок з позначкою епохи: база — лише через
    // перечитування на старті.
    fake.epoch = null
    card.refresh()
    await settle()
    expect(stored(client.core).stale.epoch).toBe(true)
    fake.epoch = OTHER_EPOCH
    expect(client.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    // Первинна база поточної епохи: відновлено на місці з тією самою версією.
    const version = fake.row(TASK, K)!.version
    fake.restore(OTHER_EPOCH, TASK, K, { title: "theirs" })
    fake.hold = (read) => isCard(read)
    const m = client.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    // Перечитування на старті відповідає репліка без епохи зі старим рядком.
    fake.restore(null, TASK, K, { title: "t1" })
    fake.take((read) => isCard(read)).answer()
    fake.restore(OTHER_EPOCH, TASK, K, { title: "theirs" })
    fake.hold = undefined
    expect(await m.settled).toEqual({ ok: false, error: unread })
    await settle()
    expect(client.runs.n).toBe(0)
    expect(fake.row(TASK, K)!.values.title).toBe("theirs")
    expect(client.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("past the discard bound the retry's re-read settles conflict and frees the key (PROBE-R)", async () => {
    vi.useFakeTimers()
    const fake = createFakeSource({
      objects: OBJECTS,
      epoch: EPOCH,
      beforeWrite: [TASK],
    })
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2))
    const client = coreOver(fake)
    const card = client.core.view({ kind: "card", object: TASK, key: K })
    watch(card)
    await settle()
    const other = client.core.view({
      kind: "keys",
      object: TASK,
      keys: [key(2)],
    })
    watch(other)
    await settle()
    // K доведено в новій епосі, потім база відповідає з покинутої.
    fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    card.refresh()
    await settle()
    fake.epoch = EPOCH
    other.refresh()
    for (let i = 0; i < DISCARDS_MAX + 1; i++) {
      await settle()
      vi.advanceTimersByTime(60_000)
    }
    await settle()
    expect(client.inspect.versionEpochs()).toMatchObject({ unavailable: true })
    const version = fake.row(TASK, K)!.version
    fake.edit(TASK, K, { notes: "theirs" })
    const m = client.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    let result: unknown
    void m.settled.then((r) => (result = r))
    for (let i = 0; i < 5; i++) {
      await settle()
      vi.advanceTimersByTime(6_000)
    }
    await settle()
    expect(result).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(client.runs.n).toBe(1)
    expect(client.inspect.keyBusy(TASK, K)).toBe(false)
    expect(fake.row(TASK, K)!.values.title).toBe("t1")
  })
})
