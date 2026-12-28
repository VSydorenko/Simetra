import type { CommandError } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DataError } from "../../errors"
import { coreInternals } from "../core"
import { JOURNAL_MAX, type Mutation, type RowView } from "../types"
import { TASK, key, S, seed, settle, watch, mutationOf } from "./core-support"
import {
  EPOCH,
  K,
  harness,
  type Harness,
  cardOf,
  rowOf,
  shown,
  mounted,
  withoutRows,
  holdReads,
  keyReads,
} from "./overlay-harness"

/*
 * Журнал мутацій і write-back (`docs/architecture/client-write.md`; `docs/architecture/client-data.md` «Стани рядка й правило
 * стабільності»): справжнє ядро над фейковим сервером. Порт запису керований: тест
 * тримає відповідь `run`, підміняє її форму чи відмовляє, а сервер виконує
 * запис лише на мить відповіді.
 */

afterEach(() => {
  vi.useRealTimers()
})

describe("the write lease of a run (realtime.md «Свіжість після розриву»)", () => {
  const leases = (h: Harness) => coreInternals(h.core).pendingWrites(TASK)

  it("is held from the send to the commit that settles the run", async () => {
    const h = harness()
    const { version } = await mounted(h)
    expect(leases(h)).toBe(0)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    expect(leases(h)).toBe(1)
    h.port.release()
    await settle()
    expect((await m.settled).ok).toBe(true)
    expect(leases(h)).toBe(0)
  })

  it("is held through the confirmation re-read of a result without a row", async () => {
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
    expect(h.fake.pending).toHaveLength(1)
    // Оренда `run` і оренда польоту перечитування.
    expect(leases(h)).toBe(2)
    h.fake.hold = undefined
    h.fake.take().answer()
    h.fake.deliverAll()
    await settle()
    expect((await m.settled).ok).toBe(true)
    expect(leases(h)).toBe(0)
  })

  it("is released by a refusal, and a cancelled attempt holds it until its answer", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.unavailable", fate: "unknown" }
    const failed = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect((await failed.settled).ok).toBe(false)
    await settle()
    expect(leases(h)).toBe(0)
    h.port.refuse = undefined
    h.port.hold = true
    h.core.update(TASK, K, { title: "b" }, { expectedVersion: version })
    await settle()
    expect(leases(h)).toBe(1)
    // Рядок без видимого скоупу — `removed`: тоді скасування `pending` дозволене.
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    mutationOf(rowOf(card))!.cancel!()
    expect(leases(h)).toBe(1)
    h.port.release()
    await settle()
    expect(leases(h)).toBe(0)
  })

  it("each run of the version path holds its own lease and none outlives its settle", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    expect(leases(h)).toBe(1)
    // Відмова `version` осідає в `commit` перечитування повтору: до нього
    // оренда першого `run` тримається разом з орендою перечитування.
    holdReads(h.fake)
    h.port.release()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    expect(leases(h)).toBe(2)
    h.fake.hold = undefined
    h.fake.take().answer()
    await settle()
    expect(h.port.runs).toBe(2)
    expect(leases(h)).toBe(1)
    h.port.release()
    await settle()
    expect((await m.settled).ok).toBe(true)
    expect(leases(h)).toBe(0)
  })
})

describe("DataWriter.update — the await policy", () => {
  it("shows the confirmed values with the state pending until the answer", async () => {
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
    const view = shown(rowOf(card))
    expect(view).toMatchObject({
      state: "pending",
      version,
      values: { title: "t1" },
      mutation: { id: m.id, state: "pending" },
    })
    expect(mutationOf(view)).not.toHaveProperty("retry")
    expect(mutationOf(view)).not.toHaveProperty("cancel")
    expect(h.port.runs).toBe(1)
  })

  it("writes the confirmed row and drops the mutation in one notification", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    await settle()
    const before = seen.seen.length
    h.port.release()
    await settle()
    const result = await m.settled
    expect(result.ok).toBe(true)
    const row = result.ok ? result.rows[0] : undefined
    expect(row).toMatchObject({ key: K, values: { title: "new" } })
    expect(row!.version).toBeGreaterThan(version)
    const after = seen.seen.slice(before).map((s) => shown(s.rows[0]!))
    // Жодного кадру з новим значенням і мутацією чи зі старим без мутації.
    expect(after[0]).toMatchObject({
      state: "synced",
      version: row!.version,
      values: { title: "new" },
    })
    expect(after[0]).not.toHaveProperty("mutation")
    for (const frame of after)
      expect(
        frame.values.title === "new" && mutationOf(frame) === undefined
      ).toBe(true)
    expect(shown(rowOf(card)).values.title).toBe("new")
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("a new mutation carries the write mode await (the seam of #208)", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    expect(h.inspect.mutations()).toEqual([
      {
        object: TASK,
        key: K,
        id: m.id,
        policy: "await",
        state: "pending",
        erased: false,
      },
    ])
  })

  it("sends one run of one update with the base and only the given fields", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const m = h.core.update(
      TASK,
      K,
      { title: "x" },
      { expectedVersion: version }
    )
    await m.settled
    expect(h.port.requests).toEqual([
      {
        operation: {
          action: "update",
          object: h.fake.index.byRef.get(TASK)!.id,
          id: K,
          expectedVersion: version,
          values: { title: "x" },
        },
        kernels: {
          [h.fake.index.byRef.get(TASK)!.id]:
            h.fake.index.byRef.get(TASK)!.kernelHash,
        },
        versionEpoch: EPOCH,
      },
    ])
  })
})

describe("DataWriter.update — developer errors before the journal (client-write.md «Мутація»)", () => {
  it("refuses an update without expectedVersion with data.version-required", async () => {
    const h = harness()
    await mounted(h)
    for (const options of [
      undefined,
      {},
      { expectedVersion: 0 },
      { expectedVersion: 1.5 },
    ]) {
      expect(() =>
        h.core.update(TASK, K, { title: "x" }, options as never)
      ).toThrow(expect.objectContaining({ code: "data.version-required" }))
    }
    expect(h.port.runs).toBe(0)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("refuses a name outside the catalog synchronously, without the transport", async () => {
    const h = harness()
    const { version } = await mounted(h)
    expect(() =>
      h.core.update("Catalog.Nope", K, {}, { expectedVersion: version })
    ).toThrow(expect.objectContaining({ code: "data.unknown-object" }))
    expect(() =>
      h.core.update(TASK, K, { nope: 1 }, { expectedVersion: version })
    ).toThrow(expect.objectContaining({ code: "data.unknown-attribute" }))
    expect(h.port.runs).toBe(0)
  })

  it("names the attributes of the object in unknown-attribute, never the unknown name", async () => {
    const h = harness()
    const { version } = await mounted(h)
    let message = ""
    try {
      h.core.update(TASK, K, { zzUnknown: 1 }, { expectedVersion: version })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain("title")
    expect(message).not.toContain("zzUnknown")
  })

  it("an update of a failed key replaces its mutation", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await first.settled).toEqual({
      ok: false,
      error: { code: "command.busy", fate: "not_applied" },
    })
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({ state: "failed" })
    h.port.refuse = undefined
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    expect(second.id).not.toBe(first.id)
    const result = await second.settled
    expect(result).toMatchObject({
      ok: true,
      rows: [{ values: { title: "b" } }],
    })
    expect(h.port.runs).toBe(2)
    expect(mutationOf(shown(rowOf(card)))).toBeUndefined()
  })
})

/*
 * Стан запису (повний журнал) — не помилка викликача, а
 * відмова запису: `update` не кидає, а повертає мутацію, що осідає `failed`
 * з кодом, — одна форма відмови для всього шляху запису (`client-write.md`, «Мутація»; #242).
 */
describe("DataWriter.update — a refusal by the write state settles failed (client-write.md «Мутація»)", () => {
  /** The refusal of a mutation: a `DataError` with its code in `settled`. */
  async function refusedWith(mutation: Mutation, code: DataError["code"]) {
    const result = await mutation.settled
    expect(result).toMatchObject({ ok: false, error: { code } })
    expect(result.ok === false && result.error).toBeInstanceOf(DataError)
  }

  it(`the journal holds ${JOURNAL_MAX} mutations: the next key settles failed with data.journal-full without the transport`, async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    h.port.hold = true
    for (let n = 2; n <= JOURNAL_MAX + 1; n++)
      h.core.update(TASK, key(n), { title: "x" }, { expectedVersion: 1 })
    expect(h.port.runs).toBe(JOURNAL_MAX)
    const journal = h.inspect.mutations()
    const size = h.inspect.serviceSizes().journal
    const row = rowOf(card)
    const notified = seen.seen.length
    const refused = h.core.update(
      TASK,
      K,
      { title: "x" },
      { expectedVersion: version }
    )
    await refusedWith(refused, "data.journal-full")
    expect(h.port.runs).toBe(JOURNAL_MAX)
    expect(h.inspect.mutations()).toEqual(journal)
    expect(h.inspect.serviceSizes().journal).toBe(size)
    expect(rowOf(card)).toBe(row)
    expect(row).not.toHaveProperty("mutation")
    expect(seen.seen.length).toBe(notified)
  })
  it(`the limit counts mutations, not keys: a key queue fills the ${JOURNAL_MAX}`, async () => {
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
      { expectedVersion: version, baseValues: { title: "a" } }
    )
    // Два записи черги одного ключа й ще JOURNAL_MAX - 2 ключі — межа.
    for (let n = 2; n <= JOURNAL_MAX - 1; n++)
      h.core.update(TASK, key(n), { title: "x" }, { expectedVersion: 1 })
    expect(h.inspect.mutations()).toHaveLength(JOURNAL_MAX)
    const runs = h.port.runs
    await refusedWith(
      h.core.update(TASK, K, { title: "c" }, { expectedVersion: version }),
      "data.journal-full"
    )
    await refusedWith(
      h.core.update(
        TASK,
        key(JOURNAL_MAX),
        { title: "x" },
        { expectedVersion: 1 }
      ),
      "data.journal-full"
    )
    expect(h.port.runs).toBe(runs)
    expect(h.inspect.mutations()).toHaveLength(JOURNAL_MAX)
    h.port.hold = false
    h.port.release()
    await settle()
    expect(await first.settled).toMatchObject({ ok: true })
    expect(await second.settled).toMatchObject({ ok: true })
  })
})

/*
 * Черга ключа (`client-write.md` «Черга ключа запису й доказ бази»; спека ядра §5.3 `key-busy`): мутації
 * одного ключа йдуть по одній — наступна стартує в `commit`, що осідає
 * попередню разом з її перечитуванням підтвердження, і бере базу з неї.
 */
describe("the key queue (client-write.md «Черга ключа запису й доказ бази»)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)

  /** A mutation erased before its start: terminal, never sent (`client-data.md` «Стани рядка й правило стабільності», «Дії мутації в рядку»). */
  async function erasedWith(mutation: Mutation) {
    const result = await mutation.settled
    expect(result).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    expect(result.ok === false && result.error).toBeInstanceOf(DataError)
  }

  it("a second update of a busy key waits queued and starts in the commit that settles the first", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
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
      { expectedVersion: version, baseValues: { title: "a" } }
    )
    expect(second.id).not.toBe(first.id)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "pending"],
      [second.id, "queued"],
    ])
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({
      id: first.id,
      state: "pending",
    })
    const before = seen.seen.length
    h.port.release()
    await settle()
    expect(await first.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "a" } }],
    })
    // Друга спроба стартувала тим самим `commit`: жодного кадру без мутації.
    expect(h.port.runs).toBe(2)
    const frames = seen.seen.slice(before).map((f) => shown(f.rows[0]!))
    expect(frames[0]).toMatchObject({
      state: "pending",
      values: { title: "a" },
      mutation: { id: second.id, state: "pending" },
    })
    for (const frame of frames) expect(mutationOf(frame)).toBeDefined()
    h.port.release()
    await settle()
    expect(await second.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "b" } }],
    })
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "b" },
    })
    expect(h.port.runs).toBe(2)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("after a refusal that re-reads the key the successor starts only in the commit that settles the re-read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.internal", fate: "not_applied" }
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
    holdReads(h.fake)
    h.port.release()
    expect(await first.settled).toMatchObject({
      ok: false,
      error: { code: "command.internal" },
    })
    h.port.refuse = undefined
    h.port.hold = false
    await settle()
    // Перечитування підтвердження в дорозі: ключ зайнятий, без повтору.
    expect(h.fake.pending.length).toBeGreaterThan(0)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({ state: "failed" })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(h.port.runs).toBe(2)
    expect(await second.settled).toMatchObject({ ok: true })
  })

  it("a retry while the confirmation re-read of the refusal is open waits queued", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    // Повторюваний код з `not_applied` перечитує ключ і дає `retry`.
    h.port.refuse = { code: "command.unavailable", fate: "not_applied" }
    holdReads(h.fake)
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await first.settled
    await settle()
    h.port.refuse = undefined
    const failed = mutationOf(shown(rowOf(card)))!
    expect(failed.state).toBe("failed")
    const again = failed.retry!()!
    expect(again.id).not.toBe(first.id)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([
      { id: again.id, state: "queued" },
    ])
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({
      id: again.id,
      state: "pending",
    })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(h.port.runs).toBe(2)
    expect(await again.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "a" } }],
    })
  })

  it("command.internal not applied re-reads the key and offers no retry: the code is not retryable", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.internal", fate: "not_applied" }
    const reads = keyReads(h.fake).length
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await first.settled
    await settle()
    const failed = mutationOf(shown(rowOf(card)))!
    expect(failed.state).toBe("failed")
    // Поле дії є, дії немає (`client-data.md` «Стани рядка й правило стабільності», «Дії за станом»).
    expect(failed).toHaveProperty("retry", undefined)
    expect(keyReads(h.fake).length).toBe(reads + 1)
    expect(h.port.runs).toBe(1)
  })

  it("an answer without rows: the successor waits for the confirmation re-read", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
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
      { expectedVersion: version, baseValues: { title: "a" } }
    )
    await settle()
    expect(h.fake.pending.length).toBeGreaterThan(0)
    expect(h.port.runs).toBe(1)
    h.port.transform = undefined
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(await first.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "a" } }],
    })
    expect(h.port.runs).toBe(2)
    expect(await second.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "b" } }],
    })
  })

  it("a confirmation re-read without an answer: the successor starts at its 5 s limit", async () => {
    vi.useFakeTimers()
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = { code: "command.unavailable", fate: "unknown" }
    holdReads(h.fake)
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
    expect(await first.settled).toMatchObject({ ok: false })
    h.port.refuse = undefined
    await settle()
    // Перечитування першої лишається без відповіді; наступні читання — ні.
    h.fake.hold = undefined
    vi.advanceTimersByTime(4_999)
    await settle()
    expect(h.port.runs).toBe(1)
    vi.advanceTimersByTime(1)
    await settle()
    expect(h.port.runs).toBe(2)
    expect(await second.settled).toMatchObject({ ok: true })
  })

  it("an attempt cancelled in flight holds the key until its answer", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await settle()
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    mutationOf(rowOf(card))!.cancel!()
    expect(h.inspect.mutations()).toEqual([])
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([
      { id: second.id, state: "queued" },
    ])
    h.port.release()
    await settle()
    expect(await first.settled).toEqual({
      ok: true,
      key: K,
      rows: [undefined],
      writtenVersions: [3],
      versionEpoch: EPOCH,
    })
    expect(h.port.runs).toBe(2)
  })

  it("an attempt cancelled during its confirmation re-read frees the key with the answer of the re-read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.transform = withoutRows
    holdReads(h.fake)
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await settle()
    // Рядок власника `removed`, поки читання утримано: `run` уже відповів,
    // тож ключ тримає саме перечитування підтвердження.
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
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([
      { id: second.id, state: "queued" },
    ])
    h.port.transform = undefined
    h.fake.hold = undefined
    while (h.fake.pending.length > 0) h.fake.take(0).answer()
    await settle()
    expect(await first.settled).toMatchObject({ ok: true, key: K })
    expect(h.port.runs).toBe(2)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("two quick edits of one field pass without conflict: the successor's base is the predecessor's value", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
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
      { expectedVersion: version, baseValues: { title: "a" } }
    )
    h.port.release()
    await settle()
    const written = await first.settled
    expect(written.ok).toBe(true)
    const confirmed = written.ok ? written.rows[0]!.version : 0
    expect(confirmed).toBeGreaterThan(version)
    h.port.release()
    await settle()
    expect(await second.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "b" } }],
    })
    // Клітинку `title` звірено з підтвердженим рядком першої: версія — його.
    expect(ops(h).map((op) => op.expectedVersion)).toEqual([version, confirmed])
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "b" },
    })
  })

  it("a refused predecessor covered only in part stays with its actions; the successor runs from the caller's version", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a", notes: "n" },
      { expectedVersion: version }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    const before = seen.seen.length
    h.port.release()
    expect(await first.settled).toMatchObject({
      ok: false,
      error: { code: "command.busy" },
    })
    h.port.refuse = undefined
    // Відмова першої й старт другої — один `commit`, один кадр; рядок показує
    // відмову: вона старша за спробу в польоті.
    expect(seen.seen.length).toBe(before + 1)
    expect(shown(rowOf(card))).toMatchObject({
      state: "failed",
      values: { title: "t1" },
      mutation: { id: first.id, state: "failed" },
    })
    h.port.release()
    expect(await second.settled).toMatchObject({ ok: true })
    await settle()
    expect(ops(h).map((op) => op.expectedVersion)).toEqual([version, version])
    expect(shown(rowOf(card)).values.title).toBe("b")
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "failed"],
    ])
  })

  it("two quick edits, the first refused: the second goes through, the first stays failed with its actions (client-data.md «Дії мутації в рядку»)", async () => {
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
    expect(await first.settled).toMatchObject({ ok: false })
    h.port.refuse = undefined
    // Наступник стартував тим самим `commit`, що осів відмову.
    expect(h.port.runs).toBe(2)
    h.port.release()
    await settle()
    expect(ops(h)[1]).toMatchObject({
      expectedVersion: version,
      values: { notes: "b" },
    })
    expect(await second.settled).toMatchObject({ ok: true })
    await settle()
    // Відмова `title` лишається в журналі й у рядку, доки користувач не діє.
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "failed"],
    ])
    const view = shown(rowOf(card))
    expect(view).toMatchObject({
      state: "failed",
      values: { title: "t1", notes: "b" },
      mutation: { id: first.id, state: "failed" },
    })
    expect(Object.keys(mutationOf(view)!).sort()).toEqual([
      "action",
      "cancel",
      "carries",
      "error",
      "id",
      "retry",
      "state",
    ])
    mutationOf(view)!.cancel!()
    expect(h.inspect.mutations()).toEqual([])
  })

  it("an update without cells behind a live predecessor sends the caller's version: conflict (client-write.md «Черга ключа запису й доказ бази»)", async () => {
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
      { title: "b", status: "Closed" },
      { expectedVersion: version }
    )
    h.port.release()
    await settle()
    expect(await first.settled).toMatchObject({ ok: true })
    // Клітинок немає: версія викликача — усе, що каже серверу про запис
    // першої, якого автор другої не бачив.
    expect(ops(h).map((op) => op.expectedVersion)).toEqual([version, version])
    h.port.release()
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({ title: "a" })
  })

  it("a stale lazy cell is not checked: the caller's version", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    const list = h.core.view({ kind: "keys", object: TASK, keys: [K] })
    watch(list)
    // Картка дочитує ліниве поле й звільняється: його версія лишається старою.
    const card = cardOf(h.core)
    const unsubscribe = card.subscribe(() => {})
    await settle()
    unsubscribe()
    const version = shown(rowOf(list)).version
    h.fake.edit(TASK, K, { title: "theirs" })
    list.refresh()
    await settle()
    const stored = shown(rowOf(list))
    expect(stored.version).toBeGreaterThan(version)
    expect(stored.values.notes).toBe("body 1")
    expect(stored.staleFields).toEqual(["notes"])
    h.port.hold = true
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    h.core.update(
      TASK,
      K,
      { notes: "body 1" },
      { expectedVersion: stored.version }
    )
    h.core.update(TASK, K, { notes: "mine" }, { expectedVersion: version })
    h.port.release()
    await settle()
    h.port.refuse = undefined
    expect(ops(h)[1]).toMatchObject({
      expectedVersion: version,
      values: { notes: "mine" },
    })
    h.port.release()
    await settle()
  })

  it("a hidden row is no confirmed base: its cells are not checked", async () => {
    const h = harness()
    const { version } = await mounted(h)
    holdReads(h.fake)
    h.port.hold = true
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    h.core.update(TASK, K, { title: "a" }, { expectedVersion: version })
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    h.port.release()
    await settle()
    h.port.refuse = undefined
    // Значення сховано: передперевірки немає, звіряє сервер.
    expect(h.port.runs).toBe(2)
    expect(ops(h)[1]).toMatchObject({ expectedVersion: version })
    h.port.release()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(await second.settled).toMatchObject({ ok: true })
  })

  it("«Перезаписати» replaces only the refusals whose fields it covers; a refusal of other fields stays (client-data.md «Дії мутації в рядку»)", async () => {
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
    h.port.refuse = undefined
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    const notes = h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: version }
    )
    expect(await notes.settled).toMatchObject({ ok: true })
    await settle()
    // Відмова `title` лишається з діями: правка `notes` її не покриває.
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "failed"],
    ])
    expect(mutationOf(shown(rowOf(card)))).toMatchObject({
      id: first.id,
      state: "failed",
    })
    // `title` разом з `notes` покриває її: відмову замінено.
    const both = h.core.update(
      TASK,
      K,
      { title: "c", notes: "d" },
      { expectedVersion: shown(rowOf(card)).version }
    )
    expect(h.inspect.mutations().map((m) => m.id)).toEqual([both.id])
    expect(await both.settled).toMatchObject({ ok: true })
    // Та сама поля — так само.
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const again = h.core.update(
      TASK,
      K,
      { title: "e" },
      { expectedVersion: shown(rowOf(card)).version }
    )
    await again.settled
    h.port.refuse = undefined
    const over = h.core.update(
      TASK,
      K,
      { title: "f" },
      { expectedVersion: shown(rowOf(card)).version }
    )
    expect(h.inspect.mutations().map((m) => m.id)).toEqual([over.id])
    expect(await over.settled).toMatchObject({ ok: true })
  })

  it("values erased between the start and the send: the attempt settles erased without a run", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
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
    // Слухач сповіщення того `commit`, що стартує другу, стирає ключ до
    // відправлення її `run`.
    let purged = false
    card.subscribe(() => {
      if (purged || mutationOf(rowOf(card))?.id !== second.id) return
      purged = true
      h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    })
    h.port.release()
    await settle()
    expect(await first.settled).toMatchObject({ ok: true })
    expect(purged).toBe(true)
    await erasedWith(second)
    expect(h.inspect.mutations()).toEqual([])
    expect(h.port.runs).toBe(1)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
  })

  it("a cancel in the notification of the commit that starts the attempt frees the key; no run is sent", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card).state).toBe("removed")
    // «Скасувати» на `removed` з `pending` — у сповіщенні того самого
    // `commit`, що стартує спробу, до відправлення її `run`.
    let cancelled = false
    const unsubscribe = card.subscribe(() => {
      const mutation = mutationOf(rowOf(card))
      if (cancelled || mutation?.state !== "pending") return
      cancelled = true
      mutation.cancel!()
    })
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(cancelled).toBe(true)
    await erasedWith(first)
    await settle()
    expect(h.port.runs).toBe(0)
    expect(h.inspect.mutations()).toEqual([])
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    unsubscribe()
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version }
    )
    expect(h.inspect.mutations()).toMatchObject([
      { id: second.id, state: "pending" },
    ])
    await second.settled
    expect(h.port.runs).toBe(1)
  })

  it("a refusal stays and erases nothing: an update of a refused key that does not cover it grows the journal", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const refusal = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await refusal.settled
    h.port.refuse = undefined
    h.port.hold = true
    for (let n = 2; n <= JOURNAL_MAX; n++)
      h.core.update(TASK, key(n), { title: "x" }, { expectedVersion: 1 })
    expect(h.inspect.mutations()).toHaveLength(JOURNAL_MAX)
    const runs = h.port.runs
    // `notes` відмови `title` не покриває: журнал росте — межа.
    const notes = await h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: version }
    ).settled
    expect(notes).toMatchObject({
      ok: false,
      error: { code: "data.journal-full" },
    })
    expect(h.port.runs).toBe(runs)
    // `title` її покриває: заміна журналу не росте — допущено.
    const title = h.core.update(
      TASK,
      K,
      { title: "c" },
      { expectedVersion: version }
    )
    expect(h.port.runs).toBe(runs + 1)
    expect(h.inspect.mutations()).toHaveLength(JOURNAL_MAX)
    expect(h.inspect.mutations().some((m) => m.id === title.id)).toBe(true)
    h.port.hold = false
    h.port.release()
    await settle()
  })

  it("an erased refusal is covered by any update of the key", async () => {
    const h = harness()
    const { version } = await mounted(h)
    holdReads(h.fake)
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    const refusal = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await refusal.settled
    h.port.refuse = undefined
    h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token())
    expect(h.inspect.mutations()).toMatchObject([
      { id: refusal.id, state: "failed", erased: true },
    ])
    const next = h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: version }
    )
    expect(h.inspect.mutations().map((m) => m.id)).toEqual([next.id])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
  })

  it("removed erases every mutation of the queue; the erased one never starts", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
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
    await settle()
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card).state).toBe("removed")
    // Запис, що ще не стартував, виходить з журналу й осідає `failed`
    // з `data.mutation-erased`; спроба в польоті лишається без значень.
    expect(h.inspect.mutations().map((m) => [m.id, m.erased])).toEqual([
      [first.id, true],
    ])
    await erasedWith(second)
    h.port.release()
    await settle()
    await first.settled
    expect(h.port.runs).toBe(1)
  })

  it("the purge of a pair erases every mutation of the queue", async () => {
    const h = harness()
    await mounted(h)
    h.port.hold = true
    // Ключ без рядка в сховищі: його черги торкається лише `eraseScope`.
    const loose = key(9)
    const first = h.core.update(
      TASK,
      loose,
      { title: "a" },
      { expectedVersion: 1 }
    )
    const second = h.core.update(
      TASK,
      loose,
      { title: "b" },
      { expectedVersion: 1 }
    )
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(h.inspect.mutations().map((m) => [m.id, m.erased])).toEqual([
      [first.id, true],
    ])
    await erasedWith(second)
    h.port.release()
    await settle()
    await first.settled
    expect(h.port.runs).toBe(1)
  })

  it("close settles every mutation of the queue; none is sent after it", async () => {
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
    h.core.close("disposed")
    // Доля — кожної спроби своя (`docs/architecture/client-write.md` «Помилки»): перша передана джерелу без
    // відповіді — `unknown`, друга чекала в черзі й не пішла — `not_applied`.
    const disposed = { code: "command.unavailable", reason: "disposed" }
    expect(await first.settled).toEqual({
      ok: false,
      error: { ...disposed, fate: "unknown" },
    })
    expect(await second.settled).toEqual({
      ok: false,
      error: { ...disposed, fate: "not_applied" },
    })
    h.port.release()
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })
})

/*
 * Мутація рядка за пріоритетом: серед записів черги ключа
 * рядок показує запис зі станом найвищого пріоритету, за рівності — старший;
 * голова черги — лише окремий випадок.
 */
describe("the row shows the mutation by priority", () => {
  const BUSY = { code: "command.busy", fate: "not_applied" } as const
  const UNAVAILABLE = { code: "command.unavailable", fate: "unknown" } as const
  const CONFLICT = {
    code: "command.conflict",
    reason: "version",
    fate: "not_applied",
  } as const

  /** Two refused mutations of other fields: the older one, then the newer. */
  async function refusedPair(
    older: CommandError,
    newer: CommandError
  ): Promise<{ row: RowView; first: Mutation; second: Mutation }> {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = older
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
    expect(await first.settled).toMatchObject({ ok: false })
    await settle()
    h.port.refuse = newer
    h.port.release()
    expect(await second.settled).toMatchObject({ ok: false })
    await settle()
    expect(h.port.runs).toBe(2)
    return { row: rowOf(card), first, second }
  }

  it.each([
    ["failed", "conflict", BUSY, CONFLICT, "newer"],
    ["conflict", "failed", CONFLICT, BUSY, "older"],
    ["unknown", "failed", UNAVAILABLE, BUSY, "newer"],
    ["failed", "unknown", BUSY, UNAVAILABLE, "older"],
    ["failed", "failed", BUSY, BUSY, "older"],
  ] as const)(
    "older %s, newer %s: the row shows the one of the higher priority, the older of equals",
    async (olderState, newerState, older, newer, which) => {
      const { row, first, second } = await refusedPair(older, newer)
      const m = which === "newer" ? second : first
      const state = which === "newer" ? newerState : olderState
      expect(row).toMatchObject({ state, mutation: { id: m.id, state } })
    }
  )

  it("unknown outranks pending: the refusal stays shown while the successor's run is held", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = UNAVAILABLE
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
    expect(await first.settled).toMatchObject({ ok: false })
    await settle()
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "unknown"],
      [second.id, "pending"],
    ])
    expect(rowOf(card)).toMatchObject({
      state: "unknown",
      mutation: { id: first.id, state: "unknown" },
    })
    h.port.refuse = undefined
    h.port.release()
    await second.settled
  })
})
