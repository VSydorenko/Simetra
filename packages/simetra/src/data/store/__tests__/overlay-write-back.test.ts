import { LIMIT_REASONS, type CommandError } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import { mutationStatus } from "../mutation-status"
import {
  TASK,
  isCard,
  isKeys,
  key,
  keysOf,
  readsOf,
  S,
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
  cardOf,
  rowOf,
  shown,
  mounted,
  keyReads,
  withoutRows,
  holdReads,
} from "./overlay-harness"

afterEach(() => {
  vi.useRealTimers()
})

describe("write-back without a full row", () => {
  it("an answer without rows re-reads the key before settling, in one notification", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const reads = keyReads(h.fake).length
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    // Відповідь прийшла, перечитування в дорозі: мутація ще `pending`.
    expect(keyReads(h.fake).length).toBe(reads + 1)
    expect(shown(rowOf(card))).toMatchObject({
      state: "pending",
      values: { title: "t1" },
    })
    const before = seen.seen.length
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    const first = shown(seen.seen[before]!.rows[0]!)
    expect(first).toMatchObject({ state: "synced", values: { title: "new" } })
    expect(mutationOf(first)).toBeUndefined()
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ key: K, values: { title: "new" } }],
    })
  })

  it("a changed lazy field settles only after the card form read of the key, with its value", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    // Повний список над тим самим об'єктом: перечитування за ключем його не
    // перечитує (відповідь архітекторки, правила (a), (b)).
    const list = h.core.view({ kind: "full", object: TASK })
    watch(list)
    await settle()
    holdReads(h.fake)
    const reads = h.fake.log.length
    const m = h.core.update(
      TASK,
      K,
      { notes: "n2" },
      { expectedVersion: version }
    )
    await settle()
    expect(shown(rowOf(card))).toMatchObject({
      state: "pending",
      values: { notes: "body 1" },
    })
    const sent = h.fake.log.slice(reads)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.query).toEqual({
      object: { kind: "Catalog", name: "Task" },
      id: K,
    })
    const before = seen.seen.length
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(h.fake.log.length).toBe(reads + 1)
    const result = await m.settled
    expect(result).toMatchObject({
      ok: true,
      rows: [{ key: K, values: { notes: "n2" } }],
    })
    const first = shown(seen.seen[before]!.rows[0]!)
    expect(first).toMatchObject({
      state: "synced",
      values: { notes: "n2" },
      staleFields: [],
    })
    expect(mutationOf(first)).toBeUndefined()
  })

  it("an answer without rows under a full list and a card is one read by key", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const list = h.core.view({ kind: "full", object: TASK })
    watch(list)
    await settle()
    h.port.transform = withoutRows
    const reads = h.fake.log.length
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "new" } }],
    })
    await settle()
    const sent = h.fake.log.slice(reads)
    // Після осідання картка дочитує ліниві поля своєю формою — це її
    // перевірка, не перечитування запису.
    expect(sent.filter((r) => !isCard(r))).toHaveLength(1)
    expect(keysOf(sent.find((r) => !isCard(r))!.query)).toEqual([K])
  })

  // Рядок перечитування може нести чужу новішу зміну: базою наступного
  // збереження він не є, інакше воно мовчки стерло б її (#1150).
  it("writtenVersions is the version of the own write, though the re-read brought a newer foreign row", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "mine" },
      { expectedVersion: version }
    )
    await settle()
    const theirs = h.fake.edit(TASK, K, { notes: "theirs" })
    h.port.transform = undefined
    h.fake.hold = undefined
    h.fake.deliverAll()
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ version: theirs }],
      writtenVersions: [version + 1],
      versionEpoch: EPOCH,
    })
    expect(theirs).toBe(version + 2)
  })

  // Ключ результату `update` і `markDeletion` — ключ цілі.
  it("update and markDeletion settle with the key of their target", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    const updated = await h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    ).settled
    expect(updated).toEqual({
      ok: true,
      key: K,
      rows: [expect.objectContaining({ key: K })],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
    await settle()
    const marked = await h.core.markDeletion(TASK, K, true, {
      expectedVersion: shown(rowOf(card)).version,
    }).settled
    expect(marked).toEqual({
      ok: true,
      key: K,
      rows: [expect.objectContaining({ key: K })],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
  })

  it("a key without an owner settles from the run row with no read", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: h.fake.row(TASK, K)!.version }
    )
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ key: K, values: { title: "new" } }],
    })
    await settle()
    expect(h.fake.log).toHaveLength(0)
    expect(h.inspect.rowCount()).toBe(0)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("a key without an owner and a result of another epoch settles with rows [undefined] and no read", async () => {
    const h = harness()
    seed(h.fake, 1, 2)
    // Картка іншого ключа дає сесії поточну епоху; ключ K без власника.
    const other = cardOf(h.core, key(2))
    watch(other)
    await settle()
    const reads = h.fake.log.length
    h.port.transform = (value) => ({ ...value, epoch: OTHER_EPOCH })
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: h.fake.row(TASK, K)!.version }
    )
    // Значень іншої епохи немає, а перечитування ключа без власника нічого
    // не пише (`docs/architecture/client-write.md` «Спроба й write-back»): осідання без читання.
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [undefined],
      versionEpoch: undefined,
    })
    await settle()
    expect(h.fake.log.slice(reads)).toHaveLength(0)
    expect(h.inspect.rowCount()).toBe(1)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("a key without an owner and an answer without rows settles with rows [undefined] and no read", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    h.port.transform = withoutRows
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: h.fake.row(TASK, K)!.version }
    )
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      // Сесія ще нічого не читала: версія власного запису — в епосі відповіді.
      writtenVersions: [h.fake.row(TASK, K)!.version],
      versionEpoch: EPOCH,
    })
    await settle()
    expect(h.fake.log).toHaveLength(0)
    expect(h.inspect.rowCount()).toBe(0)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("a failed re-read settles with rows [undefined] and leaves the row stale", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.fake.take().fail("command.internal")
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
    expect(shown(rowOf(card))).toMatchObject({
      state: "stale",
      values: { title: "t1" },
    })
    expect(mutationOf(shown(rowOf(card)))).toBeUndefined()
  })

  it("an unconfirmed-write mark takes the flight start epoch: the late answer after the limit clears it (row 12 of kernel spec §5.14)", async () => {
    vi.useFakeTimers()
    const h = harness()
    const { version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    vi.advanceTimersByTime(5_000)
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
    const stored = () => coreInternals(h.core).objects.get(TASK)!.rows.get(K)!
    expect(stored().stale.minVersion).toBeDefined()
    // Лише політ підтвердження: решта читань тримається, тож картка мітки не знімає.
    expect(h.fake.pending).toHaveLength(1)
    h.fake.take().answer()
    await settle()
    expect(stored().version).toBeGreaterThan(version)
    expect(stored().stale.minVersion).toBeUndefined()
  })

  it("a core close while the re-read waits for its 5 s limit leaves no timer and the write settles", async () => {
    vi.useFakeTimers()
    const h = harness()
    const { version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    let settled = false
    void m.settled.then(() => (settled = true))
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    h.core.close("disposed")
    // Годинник не рухається: таймер знято закриттям, а не добіг.
    expect(vi.getTimerCount()).toBe(0)
    await settle()
    expect(settled).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("a re-read without an answer for 5 s settles with rows [undefined] and stale", async () => {
    vi.useFakeTimers()
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    let result: unknown
    void m.settled.then((r) => (result = r))
    await settle()
    vi.advanceTimersByTime(4_999)
    await settle()
    expect(result).toBeUndefined()
    expect(shown(rowOf(card)).state).toBe("pending")
    vi.advanceTimersByTime(1)
    await settle()
    expect(result).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
    expect(shown(rowOf(card))).toMatchObject({ state: "stale" })
    // Перечитування триває: пізня відповідь пише рядок, мутації вже немає.
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "new" },
    })
  })

  it("a result of another epoch writes no values and re-reads the key", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.transform = (value) => ({ ...value, epoch: OTHER_EPOCH })
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    expect(shown(rowOf(card))).toMatchObject({
      state: "pending",
      version,
      values: { title: "t1" },
    })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "new" } }],
    })
    expect(shown(rowOf(card))).toMatchObject({ values: { title: "new" } })
  })

  it("a result of another epoch whose re-read fails leaves the row stale", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.transform = (value) => ({ ...value, epoch: OTHER_EPOCH })
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.fake.take().fail("command.internal")
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [undefined],
      versionEpoch: undefined,
    })
    expect(shown(rowOf(card))).toMatchObject({
      state: "stale",
      values: { title: "t1" },
    })
  })

  it("a re-read answer of the epoch the session left writes nothing and settles with rows [undefined]", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    const reread = h.fake.take()
    h.fake.hold = undefined
    h.fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    expect(h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    // Відповідь перечитування приходить з покинутої епохи.
    h.fake.epoch = EPOCH
    reread.answer()
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [undefined],
      versionEpoch: undefined,
    })
    expect(shown(rowOf(card))).toMatchObject({ values: { title: "t1" } })
  })

  it("a result of the epoch the session left is not written, though the stored row is of it", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    h.port.hold = true
    // Сервер записав ще в старій епосі, а відповідь дійшла вже після
    // перемикання: запит у новій епосі він відхилив би.
    h.port.before = () => {
      h.fake.epoch = EPOCH
    }
    h.port.transform = (value) => {
      expect(value.epoch).toBe(EPOCH)
      h.fake.epoch = OTHER_EPOCH
      return value
    }
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    // Інший вигляд читає вже нову епоху: сесія перемикається, а рядок `K`
    // лишається в старій.
    h.fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    expect(h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    // Перечитування за ключем — списочною формою (картка дочитує ліниві поля
    // своєю формою й рахується окремо).
    const byKey = () => readsOf(h.fake, TASK).filter(isKeys).length
    const reads = byKey()
    h.port.release()
    await settle()
    expect(byKey()).toBe(reads + 1)
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "new" } }],
    })
  })

  it("a result of the current epoch is not written over a stored row of the epoch the session left", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      // Викликач уже знає нову епоху (власний запис), а рядок сховища — ні.
      { expectedVersion: version, versionEpoch: OTHER_EPOCH }
    )
    await settle()
    h.fake.epoch = OTHER_EPOCH
    other.refresh()
    await settle()
    expect(h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    const byKey = () => readsOf(h.fake, TASK).filter(isKeys).length
    const reads = byKey()
    h.port.release()
    await settle()
    // Версії різних епох не порівнюються: рядок дає лише перечитування.
    expect(byKey()).toBe(reads + 1)
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "new" } }],
    })
  })

  it("a key with a newer tombstone and no owner settles without a write and without a re-read", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    const reads = keyReads(h.fake).length
    h.port.release()
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
    // Ключ без власника осідає з відповіді `run` (відповідь архітекторки,
    // правило (c)): перечитувати нема для кого.
    expect(keyReads(h.fake).length).toBe(reads)
    expect(h.inspect.rowCount()).toBe(0)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("a purge whose tombstone was evicted in flight still settles without a row (the horizon)", async () => {
    const h = harness({ tombstonesMax: 1 })
    const { version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    // Надгробок K витісняє надгробок іншого ключа: лишається лише горизонт.
    h.core.commit((w) => w.purge(TASK, { keys: [key(2)] }), h.core.token())
    h.port.release()
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
  })

  it("a tombstone newer than the attempt refuses the write also when a later read brought the key back", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    // Новий вигляд читає ключ після purge (картка прибраного ключа лишається
    // `purged`): слот є, але надгробок новіший за старт спроби.
    const again = h.core.view({ kind: "keys", object: TASK, keys: [K] })
    watch(again)
    await settle()
    expect(rowOf(again)).toMatchObject({ values: { title: "t1" } })
    const reads = keyReads(h.fake).length
    h.port.release()
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
    expect(keyReads(h.fake).length).toBe(reads + 1)
    expect(card.getSnapshot().status).toBe("purged")
  })

  it("write-back keeps hidden: the values return only with the re-read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    h.port.release()
    await settle()
    // `hidden` старший за стан мутації; варіант несе лише ключ, стан і
    // мутацію.
    expect(rowOf(card)).toMatchObject({
      state: "hidden",
      mutation: { state: "pending" },
    })
    expect(Object.keys(rowOf(card)).sort()).toEqual([
      "key",
      "mutation",
      "state",
    ])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    const view = shown(rowOf(card))
    expect(view).toMatchObject({ state: "synced", values: { title: "new" } })
    expect((await m.settled).ok).toBe(true)
  })

  it("a hide of the key in flight settles with rows [undefined] (a mark newer than the attempt)", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    h.port.release()
    await settle()
    // Перечитування після `hide` повертає рядок у сховище, але `settled`
    // рядка новішої за спробу позначки не віддає (`client-write.md` «Спроба й write-back»).
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "new" },
    })
  })

  it("a hide of the key during the post-write re-read settles with rows [undefined]", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
  })

  // Рядок став `removed` після старту підтверджувального перечитування, а
  // відповідь того перечитування ще несе рядок: `rows` — за слотом сховища в
  // мить осідання.
  it("a row removed after the start of the confirmation re-read settles with rows [undefined]", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    const reread = h.fake.take()
    const at = h.fake.clock
    h.fake.hold = undefined
    h.fake.remove(TASK, K)
    card.refresh()
    await settle()
    expect(rowOf(card).state).toBe("removed")
    reread.answer(at)
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [2],
      versionEpoch: EPOCH,
    })
  })

  it("a hide of a key without an owner in flight settles with rows [undefined]", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: h.fake.row(TASK, K)!.version }
    )
    await settle()
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    h.port.release()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      // Сесія ще нічого не читала: версія власного запису — в епосі відповіді.
      writtenVersions: [h.fake.row(TASK, K)!.version],
      versionEpoch: EPOCH,
    })
    await settle()
    expect(h.fake.log).toHaveLength(0)
  })
})

describe("mutation actions", () => {
  it("failed offers retry and cancel; retry is a new attempt with a new Mutation", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await first.settled
    await settle()
    const failed = shown(rowOf(card))
    expect(failed).toMatchObject({
      state: "failed",
      values: { title: "t1" },
      mutation: { state: "failed", error: { code: "command.busy" } },
    })
    expect(Object.keys(mutationOf(failed)!).sort()).toEqual([
      "action",
      "cancel",
      "carries",
      "error",
      "id",
      "retry",
      "state",
    ])
    h.port.refuse = undefined
    h.port.hold = true
    const again = mutationOf(failed)!.retry!()!
    expect(again.id).not.toBe(first.id)
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({
      id: again.id,
      state: "pending",
    })
    // Дія старого вигляду після повтору нічого не робить.
    expect(mutationOf(failed)!.retry!()).toBeUndefined()
    mutationOf(failed)!.cancel!()
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({ id: again.id })
    h.port.release()
    expect(await again.settled).toMatchObject({ ok: true })
    expect(await first.settled).toMatchObject({ ok: false })
    expect(h.port.runs).toBe(2)
  })

  // Замикання переживає свій вигляд: чи воно ще дія, `retry` перевіряє сам.
  it("a retry kept from an earlier refusal does nothing after the next one", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await first.settled
    await settle()
    const stale = mutationOf(shown(rowOf(card)))!.retry!
    const again = stale()!
    await again.settled
    await settle()
    expect(stale()).toBeUndefined()
    expect(h.port.runs).toBe(2)
  })

  it("a retry kept from a shown row does nothing once the row is hidden", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    holdReads(h.fake)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    const kept = mutationOf(shown(rowOf(card)))!.retry!
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    expect(kept()).toBeUndefined()
    expect(h.port.runs).toBe(1)
  })

  it("conflict offers only cancel; cancel returns to the confirmed row in one notification", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version + 100 }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    await settle()
    const view = shown(rowOf(card))
    expect(view.state).toBe("conflict")
    // `overwrite` — обов'язкове поле, до #813 без дії.
    expect(Object.keys(mutationOf(view)!).sort()).toEqual([
      "cancel",
      "error",
      "id",
      "overwrite",
      "state",
    ])
    expect(mutationOf(view)!.overwrite).toBeUndefined()
    const before = seen.seen.length
    mutationOf(view)!.cancel!()
    expect(seen.seen.length).toBe(before + 1)
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "t1" },
    })
    expect(mutationOf(shown(rowOf(card)))).toBeUndefined()
  })

  it("a conflict row older than the known version carries stale: true until a read proves the current one", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    for (let i = 0; i < 3; i++) h.fake.edit(TASK, K, { title: `theirs ${i}` })
    const current = h.fake.row(TASK, K)!.version
    // Сигнал приніс новішу версію: рядок сховища — нижчий за відомий.
    h.core.commit((w) => w.markStale(TASK, [K], current), h.core.token())
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "mine" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    await settle()
    // Стан мутації затуляє показ `stale` (`client-data.md` «Стани рядка й правило стабільності», «Стан показу»), але факт лишається в рядку.
    expect(shown(rowOf(card))).toMatchObject({
      state: "conflict",
      version,
      stale: true,
    })
    h.fake.deliverAll()
    await settle()
    const after = shown(rowOf(card))
    expect(after).toMatchObject({ state: "conflict", version: current })
    expect(after.stale).toBe(false)
  })

  it("unavailable on run is unknown with dismiss only, and the key is re-read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.unavailable", fate: "unknown" }
    const reads = keyReads(h.fake).length
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({ ok: false })
    await settle()
    const view = shown(rowOf(card))
    expect(view.state).toBe("unknown")
    expect(Object.keys(mutationOf(view)!).sort()).toEqual([
      "dismiss",
      "error",
      "id",
      "state",
    ])
    expect(keyReads(h.fake).length).toBe(reads + 1)
    mutationOf(view)!.dismiss!()
    expect(mutationOf(shown(rowOf(card)))).toBeUndefined()
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("command.internal on run is failed and re-reads the key without values of the answer", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.internal", fate: "not_applied" }
    const reads = keyReads(h.fake).length
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({ ok: false })
    await settle()
    expect(shown(rowOf(card)).state).toBe("failed")
    expect(keyReads(h.fake).length).toBe(reads + 1)
  })

  it("a removed row carries a pending mutation with cancel; the answer after cancel writes nothing", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    const removed = rowOf(card)
    expect(removed).toMatchObject({
      state: "removed",
      mutation: { state: "pending" },
    })
    expect(mutationOf(removed)).not.toHaveProperty("retry")
    mutationOf(removed)!.cancel!()
    expect(rowOf(card)).toEqual({ key: K, state: "removed" })
    const reads = keyReads(h.fake).length
    h.port.release()
    await settle()
    expect(await m.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(rowOf(card)).toEqual({ key: K, state: "removed" })
    expect(keyReads(h.fake).length).toBe(reads)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  // #1066: людина тисне кнопку кадру, стан якого вже минув.
  it("a cancel kept from a removed pending row does nothing once the purge took the row, and the refusal shows", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
    const stale = mutationOf(rowOf(card))!.cancel!
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    const before = mutationStatus(m)
    expect(before).toMatchObject({ state: "pending", cancel: undefined })
    stale()
    expect(mutationStatus(m)).toBe(before)
    h.port.refuse = { code: "command.forbidden", fate: "not_applied" }
    h.port.release()
    await settle()
    expect(mutationStatus(m)).toMatchObject({
      state: "failed",
      error: { code: "command.forbidden" },
      cancel: expect.any(Function),
    })
  })

  it("a cancel kept from a pending frame does not drop the refusal that came after it", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
    const stale = mutationOf(rowOf(card))!.cancel!
    h.port.refuse = { code: "command.forbidden", fate: "not_applied" }
    h.port.release()
    await settle()
    stale()
    const failed = mutationStatus(m) as AnyMutationStatus
    expect(failed).toMatchObject({ state: "failed" })
    // Дія теперішнього стану працює.
    failed.cancel!()
    expect(mutationStatus(m)).toMatchObject({ state: "settled" })
  })

  it("a refusal that comes after the cancel in flight settles the mutation with that refusal, not as erased", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    // Живу спробу ця відмова веде на перечитування ключа, скасовану — ні.
    const refusal: CommandError = {
      code: "command.internal",
      fate: "not_applied",
    }
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    mutationOf(rowOf(card))!.cancel!()
    expect(mutationStatus(m).state).toBe("pending")
    const reads = keyReads(h.fake).length
    h.port.refuse = refusal
    h.port.release()
    expect(await m.settled).toEqual({ ok: false, error: refusal })
    await settle()
    expect(keyReads(h.fake).length).toBe(reads)
    expect(h.inspect.mutations()).toEqual([])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a mutation started on a removed row and cancelled during its confirmation re-read settles ok without the row the re-read brings", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card).state).toBe("removed")
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    expect(h.port.runs).toBe(1)
    mutationOf(rowOf(card))!.cancel!()
    expect(mutationStatus(m).state).toBe("pending")
    // Рядок знову видно: перечитування приносить його з записаним значенням.
    h.fake.setVisibleScopes(undefined)
    h.fake.hold = undefined
    h.fake.deliverAll()
    expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
    await settle()
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a failed mutation of a hidden key offers no retry", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    holdReads(h.fake)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    await settle()
    const view = rowOf(card)
    expect(view).toMatchObject({
      state: "hidden",
      mutation: { state: "failed" },
    })
    // `RowMutation<"hidden">` у `failed` — лише `cancel`.
    expect(Object.keys(mutationOf(view)!).sort()).toEqual([
      "cancel",
      "error",
      "id",
      "state",
    ])
  })

  it("removed erases the fields of the mutation: no retry after the row returns", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card)).toMatchObject({
      state: "removed",
      mutation: { state: "failed" },
    })
    expect(mutationOf(rowOf(card))).not.toHaveProperty("retry")
    h.fake.setVisibleScopes(undefined)
    card.refresh()
    await settle()
    const back = shown(rowOf(card))
    expect(back).toMatchObject({ state: "failed", values: { title: "t1" } })
    // Стерті поля: `retry` — обов'язкове поле без дії.
    expect(mutationOf(back)).toHaveProperty("retry", undefined)
    expect(mutationOf(back)).toHaveProperty("cancel")
  })

  it("a purge erases the fields of the mutation: no retry, only cancel", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const list = h.core.view({ kind: "keys", object: TASK, keys: [K] })
    watch(list)
    await settle()
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    h.core.commit((w) => w.purge(TASK, { scope: null }), h.core.token())
    // Скоуп ключа — `S`: purge іншої пари полів не стирає.
    await settle()
    const kept = mutationOf(shown(rowOf(list)))!
    expect(kept).toHaveProperty("retry")
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    // Ключа в сховищі вже немає: мутація лишається в журналі без полів.
    expect(h.inspect.serviceSizes().journal).toBe(1)
    expect(kept.retry!()).toBeUndefined()
    expect(h.port.runs).toBe(1)
  })

  it("the purge of a pair erases the fields of a key that moved into it after the attempt", async () => {
    const h = harness()
    const S2 = "00000000-0000-4000-8000-0000000000b2"
    h.fake.insert(TASK, taskValues(1, { org: S2 }))
    const card = cardOf(h.core)
    watch(card)
    await settle()
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: shown(rowOf(card)).version }
    )
    await m.settled
    await settle()
    const kept = mutationOf(shown(rowOf(card)))!
    // Рядок переїжджає в скоуп `S` уже після старту спроби.
    h.fake.edit(TASK, K, { org: S })
    card.refresh()
    await settle()
    expect(shown(rowOf(card)).values.org).toBe(S)
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(kept.retry!()).toBeUndefined()
    expect(h.port.runs).toBe(1)
  })

  it("the purge of the pair erases the fields of a mutation of that scope or of an unknown one", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    // Ключ без рядка в сховищі: скоуп спроби невідомий.
    const loose = h.core.update(
      TASK,
      key(9),
      { title: "b" },
      { expectedVersion: 1 }
    )
    await loose.settled
    await settle()
    const kept = mutationOf(shown(rowOf(card)))!
    expect(kept).toHaveProperty("retry")
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(kept.retry!()).toBeUndefined()
    // Поля `key(9)` теж стерто: новий вигляд показує мутацію без `retry`.
    h.fake.insert(TASK, taskValues(9))
    const nine = cardOf(h.core, key(9))
    watch(nine)
    await settle()
    expect(mutationOf(rowOf(nine))).toMatchObject({ state: "failed" })
    expect(mutationOf(rowOf(nine))).toHaveProperty("retry", undefined)
    expect(h.port.runs).toBe(2)
  })
})

describe("close (client-write.md «Помилки»)", () => {
  it("settles every live mutation with disposed; the late answer writes nothing", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    h.core.close("disposed")
    // `run` передано джерелу, відповіді ще немає — `unknown` (`docs/architecture/client-write.md` «Помилки»).
    const disposed = {
      ok: false,
      error: {
        code: "command.unavailable",
        reason: "disposed",
        fate: "unknown",
      },
    }
    expect(await m.settled).toEqual(disposed)
    h.port.release()
    await settle()
    expect(await m.settled).toEqual(disposed)
    expect(h.inspect.rowCount()).toBe(0)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("an update after close settles with the close reason and is never sent", async () => {
    const h = harness()
    h.core.close("session-changed")
    const m = h.core.update(TASK, K, { title: "x" }, { expectedVersion: 1 })
    expect(await m.settled).toEqual({
      ok: false,
      error: {
        code: "command.unauthenticated",
        reason: "session-changed",
        fate: "not_applied",
      },
    })
    expect(h.port.runs).toBe(0)
  })
})

describe("the table of refusals of a write (client-write.md «Помилки»)", () => {
  const SESSION_CHANGED: CommandError = {
    code: "command.unauthenticated",
    reason: LIMIT_REASONS.sessionChanged,
  }
  interface Row {
    readonly name: string
    readonly error: CommandError
    readonly state: "conflict" | "failed" | "unknown"
    /**
     * The state the row shows when it differs from the mutation's: a
     * `stale-client` refusal marks the object (sticky,
     * `docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»)
     * and hides its rows, and `hidden` outranks the mutation state in the row
     * view.
     */
    readonly shown?: "hidden"
    /** The key is re-read by key after the refusal. */
    readonly reread: boolean
    /** The member's action fields (`client-data.md` «Стани рядка й правило стабільності», «Дії за станом»): a field may hold no action. */
    readonly actions: readonly string[]
    /**
     * `retry` holds an action: nothing written (`not_applied`) and a code of
     * the T0 retryable table; otherwise the input has to change.
     */
    readonly retry: boolean
  }
  const FAILED = ["action", "cancel", "carries", "retry"]
  const rows: Row[] = [
    {
      name: "conflict",
      error: {
        code: "command.conflict",
        reason: "version",
        fate: "not_applied",
      },
      state: "conflict",
      reread: true,
      // `overwrite` — поле члена `conflict`, до #813 без дії.
      actions: ["cancel", "overwrite"],
      retry: false,
    },
    {
      name: "forbidden",
      error: { code: "command.forbidden", fate: "not_applied" },
      state: "failed",
      reread: true,
      actions: FAILED,
      retry: false,
    },
    {
      name: "invalid",
      error: {
        code: "command.invalid",
        path: "title",
        pathKind: "attribute",
        fate: "not_applied",
      },
      state: "failed",
      reread: false,
      actions: FAILED,
      retry: false,
    },
    {
      name: "stale-client",
      error: { code: "command.stale-client", fate: "not_applied" },
      state: "failed",
      shown: "hidden",
      reread: false,
      // Схований рядок не показує значень мутації, тож повтор не пропонується.
      actions: ["cancel"],
      retry: false,
    },
    {
      name: "unavailable (transport broke or timed out)",
      error: { code: "command.unavailable", fate: "unknown" },
      state: "unknown",
      reread: true,
      actions: ["dismiss"],
      retry: false,
    },
    {
      name: "busy",
      error: { code: "command.busy", fate: "not_applied" },
      state: "failed",
      reread: false,
      actions: FAILED,
      retry: true,
    },
    {
      name: "timeout",
      error: { code: "command.timeout", fate: "not_applied" },
      state: "failed",
      reread: false,
      actions: FAILED,
      retry: true,
    },
    {
      name: "internal",
      error: { code: "command.internal", fate: "not_applied" },
      state: "failed",
      reread: true,
      actions: FAILED,
      retry: false,
    },
    {
      name: "the rest (constraint)",
      error: { code: "command.constraint", fate: "not_applied" },
      state: "failed",
      reread: false,
      actions: FAILED,
      retry: false,
    },
    {
      name: "unavailable not applied (a refusal before the write)",
      error: { code: "command.unavailable", fate: "not_applied" },
      state: "failed",
      reread: true,
      actions: FAILED,
      retry: true,
    },
    {
      name: "unavailable applied (the write stands)",
      error: { code: "command.unavailable", fate: "applied" },
      state: "unknown",
      reread: true,
      actions: ["dismiss"],
      retry: false,
    },
    {
      name: "retry-exhausted unknown",
      error: { code: "command.retry-exhausted", fate: "unknown" },
      state: "unknown",
      reread: true,
      actions: ["dismiss"],
      retry: false,
    },
    {
      name: "internal applied (the answer failed after the commit)",
      error: { code: "command.internal", fate: "applied" },
      state: "unknown",
      reread: true,
      actions: ["dismiss"],
      retry: false,
    },
  ]

  it.each(rows)(
    "$name: state $state, re-read $reread, actions $actions, retry $retry",
    async ({ error, state, shown: shownState, reread, actions, retry }) => {
      const h = harness()
      const { card, version } = await mounted(h)
      h.port.refuse = error
      const reads = keyReads(h.fake).length
      const m = h.core.update(
        TASK,
        K,
        { title: "a" },
        { expectedVersion: version }
      )
      expect(await m.settled).toEqual({ ok: false, error })
      await settle()
      const view = rowOf(card)
      expect(view.state).toBe(shownState ?? state)
      const member = mutationOf(view)!
      expect(member.state).toBe(state)
      // Кожен стан таблиці несе помилку; `pending` тут — дефект.
      if (member.state === "pending") throw new Error("a refused pending")
      expect(member.error).toEqual(error)
      expect(
        Object.keys(mutationOf(view)!)
          .filter((k) => k !== "id" && k !== "state" && k !== "error")
          .sort()
      ).toEqual([...actions].sort())
      expect((member as { retry?: unknown }).retry !== undefined).toBe(retry)
      expect(keyReads(h.fake).length).toBe(reads + (reread ? 1 : 0))
      // Без автоповтору на жодному коді.
      expect(h.port.runs).toBe(1)
    }
  )

  it.each([
    [
      "conflict",
      {
        code: "command.conflict",
        reason: "version",
        fate: "not_applied",
      } as const,
    ],
    ["forbidden", { code: "command.forbidden", fate: "not_applied" } as const],
  ])("%s re-reads the card form for a lazy field", async (_, error) => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = error
    const reads = readsOf(h.fake, TASK).filter(isCard).length
    const m = h.core.update(
      TASK,
      K,
      { notes: "lazy" },
      { expectedVersion: version }
    )
    await m.settled
    await settle()
    expect(readsOf(h.fake, TASK).filter(isCard).length).toBe(reads + 1)
  })

  it("conflict on an owner with a mounted section view: the section shows the lines of the new owner version", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, K, "lines", [
      { ref: key(901), qty: 1, lineNumber: 1 },
    ])
    const card = cardOf(h.core)
    watch(card)
    const section = h.core.view({
      kind: "section",
      object: TASK,
      owner: K,
      section: "lines",
    })
    watch(section)
    await settle()
    const version = shown(rowOf(card)).version
    // Чужа зміна ТЧ підвищує версію власника; наш запис за старою базою — conflict.
    const next = h.fake.setLines(TASK, K, "lines", [
      { ref: key(902), qty: 2, lineNumber: 1 },
    ])
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    await settle()
    expect(section.getSnapshot().section).toMatchObject({
      ownerVersion: next,
      complete: true,
      lines: [{ key: key(902) }],
    })
  })

  it("forbidden with the row gone from the server makes the row removed", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.forbidden", fate: "not_applied" }
    h.fake.remove(TASK, K)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    await settle()
    const view = rowOf(card)
    expect(view.state).toBe("removed")
    expect(mutationOf(view)).toMatchObject({ state: "failed" })
    expect(mutationOf(view)!.cancel).toBeTypeOf("function")
  })

  it("invalid: a value that does not encode is failed with the logical path, never sent", async () => {
    const h = harness()
    const { card } = await mounted(h)
    const m = h.core.update(
      TASK,
      K,
      { title: { not: "encodable" } as never },
      { expectedVersion: 1 }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.invalid", path: "title", pathKind: "attribute" },
    })
    await settle()
    expect(h.port.runs).toBe(0)
    expect(shown(rowOf(card)).state).toBe("failed")
  })

  it("stale-client: failed, one version request, onStaleClient(object), no second run", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.stale-client", fate: "not_applied" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    await settle()
    expect(h.port.versions).toBe(1)
    expect(h.onStaleClient.mock.calls).toEqual([[TASK]])
    expect(h.port.runs).toBe(1)
    // Відмова ставить липку позначку: рядок схований, стан мутації — `failed`.
    expect(rowOf(card).state).toBe("hidden")
    expect(mutationOf(rowOf(card))!.state).toBe("failed")
  })

  // Ядро рантайму, що закривається, живе ще до мікрозадачі: відмова виходить із
  // журналу з наслідком закриття за будь-якої долі, а ключ дістає наступниця.
  it.each(["not_applied", "applied", "unknown"] as const)(
    "disposed (%s): dropped with the close error, no re-read, no version request; the key goes to the queued successor",
    async (fate) => {
      const h = harness()
      const { version } = await mounted(h)
      const refusal: CommandError = {
        code: "command.unavailable",
        reason: LIMIT_REASONS.disposed,
        fate,
      }
      h.port.refuse = refusal
      h.port.hold = true
      const reads = keyReads(h.fake).length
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
      expect(await first.settled).toEqual({ ok: false, error: refusal })
      await settle()
      expect(mutationStatus(first)).toMatchObject({
        state: "dropped",
        error: refusal,
      })
      expect(keyReads(h.fake).length).toBe(reads)
      expect(h.port.versions).toBe(0)
      expect(h.onStaleClient).not.toHaveBeenCalled()
      expect(h.inspect.mutations()).toMatchObject([
        { id: second.id, state: "pending" },
      ])
      expect(h.port.runs).toBe(2)
      h.port.refuse = undefined
      h.port.release()
      expect(await second.settled).toMatchObject({ ok: true })
      await settle()
      expect(h.inspect.mutations()).toEqual([])
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
      expect(coreInternals(h.core).pendingWrites(TASK)).toBe(0)
    }
  )

  // `session-changed` закриває сесію за будь-якої долі: перевірка йде до
  // долі, інакше `unknown` лишився б у журналі закритої сесії (рішення 5).
  it.each(["not_applied", "unknown"] as const)(
    "session-changed (%s): settles with the refusal, leaves no mutation, re-reads nothing",
    async (fate) => {
      const h = harness()
      const { card, version } = await mounted(h)
      const refusal: CommandError = { ...SESSION_CHANGED, fate }
      h.port.refuse = refusal
      const reads = keyReads(h.fake).length
      const m = h.core.update(
        TASK,
        K,
        { title: "a" },
        { expectedVersion: version }
      )
      expect(await m.settled).toEqual({ ok: false, error: refusal })
      await settle()
      expect(keyReads(h.fake).length).toBe(reads)
      expect(mutationOf(shown(rowOf(card)))).toBeUndefined()
      expect(h.inspect.serviceSizes().journal).toBe(0)
    }
  )

  it("a write to a marked object is stale-client without the transport and without onStaleClient", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    // Позначка — відповіддю `version` з чужим kernelHash.
    h.fake.kernelHashes[h.fake.index.byRef.get(TASK)!.id] = "1".repeat(64)
    h.core.requestVersion()
    await settle()
    expect(
      h.core.view({ kind: "card", object: TASK, key: K }).getSnapshot()
    ).toMatchObject({ isStale: true })
    expect(h.onStaleClient).toHaveBeenCalledTimes(1)
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.stale-client" },
    })
    await settle()
    expect(h.port.runs).toBe(0)
    expect(h.onStaleClient).toHaveBeenCalledTimes(1)
    expect(rowOf(card).state).toBe("hidden")
    expect(mutationOf(rowOf(card))!.state).toBe("failed")
  })
})
