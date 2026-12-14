import { CommandFailure, LIMIT_REASONS, type CommandError } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DataError } from "../../errors"
import {
  coreInternals,
  createCore,
  inspectCore,
  type CoreSession,
} from "../core"
import { DISCARDS_MAX } from "../session"
import { statusSourceOf } from "../mutation-status"
import {
  createCoreSource,
  createReadLimiter,
  type CoreRunResult,
  type ServerPort,
} from "../source"
import { createFakeSource, type FakeSource } from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  JOURNAL_MAX,
  type CoreLimits,
  type CoreSnapshot,
  type Mutation,
  type RowView,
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
  S,
  seed,
  settle,
  taskValues,
  watch,
} from "./core-support"
import { collectCore } from "./oracles"

/*
 * Журнал мутацій і write-back (спека П4-B §6.5, §7.1,
 * §7.2): справжнє ядро над фейковим сервером. Порт запису керований: тест
 * тримає відповідь `run`, підміняє її форму чи відмовляє, а сервер виконує
 * запис лише на мить відповіді.
 */

const EPOCH = "e".repeat(64)
const OTHER_EPOCH = "f".repeat(64)
const K = key(1)

interface Port {
  /** Holds each `run` until {@link release}; the server writes on release. */
  hold: boolean
  /** Rewrites the raw value of a `run` answer (drop `rows`, another epoch). */
  transform: ((value: Record<string, unknown>) => unknown) | undefined
  /** Refuses each `run` with this error instead of serving it. */
  refuse: CommandError | undefined
  runs: number
  /** The `version` requests the server received. */
  versions: number
  /** The wire requests of every `run`, in order. */
  readonly requests: Parameters<ServerPort["run"]>[0][]
  /** Runs on the server right before it serves a `run` (a foreign change). */
  before: (() => void) | undefined
  release(): void
}

function harness(
  limits?: Partial<CoreLimits>,
  fakeInit: { readonly beforeWrite?: readonly string[] } = {},
  // Відповідь `run` після декодування — лише для гілок, яких сервер не дає.
  decoded?: (result: CoreRunResult) => CoreRunResult
) {
  const fake = createFakeSource({ objects: OBJECTS, epoch: EPOCH, ...fakeInit })
  const queue: (() => void)[] = []
  const port: Port = {
    hold: false,
    transform: undefined,
    refuse: undefined,
    before: undefined,
    runs: 0,
    versions: 0,
    requests: [],
    release() {
      for (const go of queue.splice(0)) go()
    },
  }
  const serve: ServerPort["run"] = async (request) => {
    if (port.refuse !== undefined) throw new CommandFailure(port.refuse)
    port.before?.()
    const value = (await fake.server.run(request)) as Record<string, unknown>
    return port.transform === undefined ? value : port.transform(value)
  }
  const server: ServerPort = {
    run(request) {
      port.runs++
      port.requests.push(request)
      if (!port.hold) return serve(request)
      return new Promise((resolve, reject) =>
        queue.push(() => void serve(request).then(resolve, reject))
      )
    },
    read(items) {
      port.versions += items.filter((item) => item.type === "version").length
      return fake.server.read(items)
    },
  }
  const created = createCoreSource(
    () => fake.adapter,
    fake.index,
    createReadLimiter(DEFAULT_CORE_LIMITS.readParallel),
    server
  )
  const source =
    decoded === undefined
      ? created
      : {
          ...created,
          run: async (operation: Parameters<typeof created.run>[0]) =>
            decoded(await created.run(operation)),
        }
  const onStaleClient = vi.fn<(object: string) => void>()
  const core = createCore({
    subject: "u1",
    source,
    index: fake.index,
    log: () => {},
    onStaleClient,
    ...(limits === undefined ? {} : { limits }),
  })
  collectCore(core, fake)
  return { fake, core, port, onStaleClient, inspect: inspectCore(core) }
}

type Harness = ReturnType<typeof harness>

const cardOf = (core: CoreSession, k = K): ViewHandle =>
  core.view({ kind: "card", object: TASK, key: k })

const rowOf = (handle: ViewHandle): RowView => handle.getSnapshot().rows[0]!

const shown = (view: RowView) => {
  if (view.state === "removed") throw new Error("removed")
  return view
}

/** A mounted card of a seeded task, loaded. */
async function mounted(h: Harness) {
  seed(h.fake, 1, 1)
  const card = cardOf(h.core)
  const seen = watch(card)
  await settle()
  return { card, seen, version: shown(rowOf(card)).version }
}

const keyReads = (fake: FakeSource) =>
  readsOf(fake, TASK).filter((r) => isKeys(r) || isCard(r))

// Відповідь понад бюджет приходить без `rows` (Рд26).
const withoutRows = (value: Record<string, unknown>) => {
  const rest = { ...value }
  delete rest.rows
  return rest
}

const holdReads = (fake: FakeSource) => {
  fake.hold = () => true
}

afterEach(() => {
  vi.useRealTimers()
})

describe("the write lease of a run (§8.4, rule 2)", () => {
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
    h.port.refuse = { code: "command.unavailable" }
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
    rowOf(card).mutation!.cancel!()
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
    expect(view.mutation).not.toHaveProperty("retry")
    expect(view.mutation).not.toHaveProperty("cancel")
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
      expect(frame.values.title === "new" && frame.mutation === undefined).toBe(
        true
      )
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
      },
    ])
  })
})

describe("DataWriter.update — developer errors before the journal (§6.1)", () => {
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
    ).toThrow(TypeError)
    expect(() =>
      h.core.update(TASK, K, { nope: 1 }, { expectedVersion: version })
    ).toThrow(TypeError)
    expect(h.port.runs).toBe(0)
  })

  it("an update of a failed key replaces its mutation", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy" }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await first.settled).toEqual({
      ok: false,
      error: { code: "command.busy" },
    })
    expect(shown(rowOf(card)).mutation).toMatchObject({ state: "failed" })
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
    expect(shown(rowOf(card)).mutation).toBeUndefined()
  })
})

/*
 * Стан запису (повний журнал) — не помилка викликача, а
 * відмова запису: `update` не кидає, а повертає мутацію, що осідає `failed`
 * з кодом, — одна форма відмови для всього шляху запису (§7.1, #242).
 */
describe("DataWriter.update — a refusal by the write state settles failed (§7.1)", () => {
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
      { expectedVersion: version }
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
 * Черга ключа (§7.1 «Черга ключа», спека ядра §5.3 `key-busy`): мутації
 * одного ключа йдуть по одній — наступна стартує в `commit`, що осідає
 * попередню разом з її перечитуванням підтвердження, і бере базу з неї.
 */
describe("the key queue (§7.1)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)

  /** A mutation erased before its start: terminal, never sent (§6.5). */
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
      { expectedVersion: version }
    )
    expect(second.id).not.toBe(first.id)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "pending"],
      [second.id, "queued"],
    ])
    expect(shown(rowOf(card)).mutation).toMatchObject({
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
    for (const frame of frames) expect(frame.mutation).toBeDefined()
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
    h.port.refuse = { code: "command.internal" }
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
    expect(shown(rowOf(card)).mutation).toMatchObject({ state: "failed" })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(h.port.runs).toBe(2)
    expect(await second.settled).toMatchObject({ ok: true })
  })

  it("a retry while the confirmation re-read of the refusal is open waits queued", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.internal" }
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
    const failed = shown(rowOf(card)).mutation!
    expect(failed.state).toBe("failed")
    const again = failed.retry!()!
    expect(again.id).not.toBe(first.id)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([
      { id: again.id, state: "queued" },
    ])
    expect(shown(rowOf(card)).mutation).toMatchObject({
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
      { expectedVersion: version }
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
    h.port.refuse = { code: "command.unavailable" }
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
    rowOf(card).mutation!.cancel!()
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
    expect(await first.settled).toEqual({ ok: true, rows: [undefined] })
    expect(h.port.runs).toBe(2)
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
      { expectedVersion: version }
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

  it("a refused predecessor: the successor carrying its field settles conflict without a run", async () => {
    const h = harness()
    const { card, seen, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy" }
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
    const before = seen.seen.length
    h.port.release()
    expect(await first.settled).toMatchObject({
      ok: false,
      error: { code: "command.busy" },
    })
    expect(await second.settled).toEqual({
      ok: false,
      error: { code: "command.conflict", reason: "fields" },
    })
    await settle()
    expect(h.port.runs).toBe(1)
    // Обидві осіли тим самим `commit`; рядок показує відмову попередника з її
    // діями, стан наступника — журнал (§6.5).
    expect(seen.seen.length).toBe(before + 1)
    expect(shown(rowOf(card))).toMatchObject({
      state: "failed",
      values: { title: "t1" },
      mutation: { id: first.id, state: "failed" },
    })
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "failed"],
      [second.id, "conflict"],
    ])
  })

  it("two quick edits, the first refused: the second goes through, the first stays failed with its actions (§6.5)", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy" }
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
    expect(Object.keys(view.mutation!).sort()).toEqual([
      "cancel",
      "error",
      "id",
      "retry",
      "state",
    ])
    view.mutation!.cancel!()
    expect(h.inspect.mutations()).toEqual([])
  })

  it("a field without a cell behind a live predecessor sends the version the server answered for its write, with a proved base (§7.1 «Черга ключа»)", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    h.core.update(
      TASK,
      K,
      { title: "b", status: "Closed" },
      { expectedVersion: version }
    )
    h.port.release()
    await settle()
    expect(await first.settled).toMatchObject({ ok: true })
    // `status` клітинки не має: версія — з відповіді сервера на запис першої
    // (доведена база: перша слала версію викликача), а не викликача, що
    // дала б `conflict` між своїми правками.
    expect(ops(h).map((op) => op.expectedVersion)).toEqual([
      version,
      version + 1,
    ])
    h.port.release()
    await settle()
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
    h.port.refuse = { code: "command.busy" }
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
    h.port.refuse = { code: "command.busy" }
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

  it("«Перезаписати» replaces only the refusals whose fields it covers; a refusal of other fields stays (§6.5)", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy" }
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
    expect(shown(rowOf(card)).mutation).toMatchObject({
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
    h.port.refuse = { code: "command.busy" }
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
      if (purged || rowOf(card).mutation?.id !== second.id) return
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
      const mutation = rowOf(card).mutation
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
    h.port.refuse = { code: "command.busy" }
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
    h.port.refuse = { code: "command.busy" }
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
    const disposed = {
      ok: false,
      error: { code: "command.unavailable", reason: LIMIT_REASONS.disposed },
    }
    expect(await first.settled).toEqual(disposed)
    expect(await second.settled).toEqual(disposed)
    h.port.release()
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })
})

/*
 * База — клітинки й версія (§7.1): `baseValues` дає
 * клітинки змінених полів; поле, рівне клітинці, не йде на сервер; клітинка,
 * що розійшлась із підтвердженим рядком, — `conflict` без `run`; на дроті —
 * `expectedValues` (ADR-0096). Об'єкт з `beforeWrite` сервер звіряє лише за
 * версією, тож розбіжну базу там тримає тільки передперевірка.
 */
describe("update with baseValues (§7.1 «База — клітинки й версія»)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)
  const beforeWrite = () => harness(undefined, { beforeWrite: [TASK] })
  const conflict = { code: "command.conflict", reason: "fields" }
  const unread = { code: "command.unavailable" }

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
    expect(shown(rowOf(list)).mutation).toMatchObject({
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
      if (cancel) rowOf(list).mutation!.cancel!()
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
    expect(view.mutation).toMatchObject({ id: m.id, state: "failed" })
    expect(view.mutation).toHaveProperty("retry")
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

  it("an update equal to its base still runs: ok only from the server's answer to its own run", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    const m = h.core.update(
      TASK,
      K,
      { title: "t1" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    let early: unknown
    void m.settled.then((r) => (early = r))
    expect(h.inspect.mutations()).toMatchObject([{ id: m.id }])
    expect(early).toBeUndefined()
    expect(await m.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "t1" } }],
    })
    expect(h.port.runs).toBe(1)
    expect(ops(h)[0]).toMatchObject({
      values: { title: "t1" },
      expectedValues: { title: "t1" },
    })
    await settle()
    expect(h.inspect.mutations()).toEqual([])
    expect(rowOf(card)).not.toHaveProperty("mutation")
  })

  it("beforeWrite: a revert to the base runs with the checked row's version; over a foreign change — honest conflict", async () => {
    for (const foreign of [false, true]) {
      const h = beforeWrite()
      const { version } = await mounted(h)
      const theirs = foreign ? h.fake.edit(TASK, K, { notes: "theirs" }) : 0
      const m = h.core.update(
        TASK,
        K,
        { title: "t1", notes: "body 1" },
        {
          expectedVersion: version,
          baseValues: { title: "t1", notes: "body 1" },
        }
      )
      if (!foreign) {
        expect(await m.settled).toMatchObject({ ok: true })
        expect(h.port.runs).toBe(1)
        expect(ops(h)[0]).toMatchObject({
          expectedVersion: version,
          values: { title: "t1", notes: "body 1" },
        })
        continue
      }
      // Сервер з `beforeWrite` судить версією: відмова `version`, а повтор
      // версійного шляху бачить розбіжну клітинку `notes`.
      expect(await m.settled).toMatchObject({
        ok: false,
        error: { code: "command.conflict", reason: "version" },
      })
      expect(h.port.runs).toBe(1)
      await settle()
      expect(h.fake.row(TASK, K)!.version).toBe(theirs)
      expect(h.fake.row(TASK, K)!.values.notes).toBe("theirs")
    }
  })

  it("two quick edits of one field: the successor's cell is the predecessor's value, not the caller's base", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    // Хост дає базу з початку редагування — значення до першої правки.
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "t1" } }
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

  it("a refused predecessor: the successor with its field settles conflict without a run, though the caller's base matches", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy" }
    h.core.update(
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
    expect(await second.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(1)
  })

  it("a successor repeating a refused predecessor's value still sends it: the start pre-check gives conflict without a run", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.busy" }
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
    // Клітинка `title` — значення відмовленого попередника, а не
    // підтвердженого рядка: «збережено» без `title` хост не почує.
    expect(await second.settled).toEqual({ ok: false, error: conflict })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations().map((m) => [m.id, m.state])).toEqual([
      [first.id, "failed"],
      [second.id, "conflict"],
    ])
    expect(shown(rowOf(card)).values).toMatchObject({
      title: "t1",
      notes: "body 1",
    })
  })

  it("an object marked stale-client before the start re-read: failed, no run, the key free", async () => {
    const { h, list, current } = await staleLazy({ notes: "theirs" })
    // Позначка stale-client — у сповіщенні того `commit`, що стартує спробу,
    // до її перечитування: відповідь читання відмовляє пізня відмова.
    let marked = false
    list.subscribe(() => {
      if (marked || rowOf(list).mutation === undefined) return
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
      expect(shown(rowOf(card))).toMatchObject({ hidden: true, values: {} })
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

  it("a value equal to a live predecessor's cell is no noop: it waits and the start pre-check judges it", async () => {
    for (const refused of [true, false]) {
      const h = harness()
      const { version } = await mounted(h)
      h.port.hold = true
      if (refused) h.port.refuse = { code: "command.busy" }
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
        expect(await repeat.settled).toEqual({ ok: false, error: conflict })
        expect(h.port.runs).toBe(1)
      } else {
        // Зайвий `run` «a поверх a» — не дефект (принцип 8).
        expect(await repeat.settled).toMatchObject({ ok: true })
        expect(h.port.runs).toBe(2)
        expect(ops(h)[1]).toMatchObject({
          values: { title: "a" },
          expectedValues: { title: "a" },
        })
      }
    }
  })

  it("baseValues must cover every given field: a TypeError before the journal and the transport", async () => {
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
    ).toThrow(
      new TypeError("update: baseValues must cover every field of values")
    )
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
 * Одна повторна спроба версійного шляху (§7.1 «Конфлікт»): сервер
 * з `beforeWrite` звіряє лише версію, тож на відмову `version` ядро
 * перечитує ключ і, якщо кожна клітинка звірена й дорівнює новішому рядку,
 * повторює спробу рівно раз — лише зі зміненими полями.
 */
describe("the status of a mutation for a host (Е3, §6.5 «Стан мутації для хоста»)", () => {
  const sourceOf = (m: Mutation) => statusSourceOf(m)!
  const statusOf = (m: Mutation) => sourceOf(m).status()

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
    h.port.refuse = { code: "command.busy" }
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
    expect(shown(rowOf(card)).mutation).toMatchObject({ id: first.id })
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

  it("a refusal before the journal (closed runtime): failed with dismiss only, then settled", () => {
    const h = harness()
    h.core.close("disposed")
    const m = h.core.update(TASK, K, { title: "a" }, { expectedVersion: 1 })
    const refused = statusOf(m)
    expect(refused).toMatchObject({
      id: m.id,
      state: "failed",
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

  it("erased before its start: failed with data.mutation-erased and dismiss only", async () => {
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
      state: "failed",
      error: { code: "data.mutation-erased" },
    })
    expect(Object.keys(erased).sort()).toEqual([
      "dismiss",
      "error",
      "id",
      "state",
    ])
  })

  it("an update equal to its base is pending until its run answers, then settled", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const m = h.core.update(
      TASK,
      K,
      { title: "t1" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(statusOf(m)).toMatchObject({ id: m.id, state: "pending" })
    h.port.release()
    await m.settled
    expect(statusOf(m)).toMatchObject({
      id: m.id,
      state: "settled",
      result: { ok: true },
    })
    expect(h.port.runs).toBe(1)
  })
})

describe("a cancelled predecessor gives no cells (K1, §7.1 «Черга ключа»)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)
  const base = (version: number) => ({
    expectedVersion: version,
    baseValues: { title: "t1" },
  })

  /**
   * The head `{ title: "a" }` is refused with its confirmation re-read still
   * open, so `successor` waits queued with the head's cell; the user cancels
   * the head before the re-read settles and starts the successor.
   * `committed` — the server did write the head's `"a"` before it answered
   * `internal`: only the re-read can tell.
   */
  async function cancelledHead(
    successor: (h: Harness, version: number) => Mutation,
    { committed = false }: { committed?: boolean } = {}
  ) {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.internal" }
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
    const refused = shown(rowOf(card)).mutation!
    expect(refused).toMatchObject({ id: head.id, state: "failed" })
    let settled = false
    void next.settled.then(() => (settled = true))
    refused.cancel!()
    await settle()
    // Re-read still held: whatever settled by now settled at the cancel.
    const settledAtCancel = settled
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    return { h, card, version, next, settledAtCancel }
  }

  it("the successor's cell is the caller's base again: it runs with it as expectedValues", async () => {
    const { h, card, next } = await cancelledHead((h, version) =>
      h.core.update(TASK, K, { title: "b" }, base(version))
    )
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

  it("without baseValues the field has no cell: the caller's version, no expectedValues", async () => {
    const { h, version, next } = await cancelledHead((h, version) =>
      h.core.update(TASK, K, { title: "b" }, { expectedVersion: version })
    )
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

  it("a field equal to the cancelled cell is sent all along: after the cancel its cell is the caller's base", async () => {
    const { h, card, next } = await cancelledHead((h, version) =>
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

  it("a successor that now equals its base does not settle at the cancel: it starts after the re-read and runs over its base", async () => {
    const { h, next, settledAtCancel } = await cancelledHead((h, version) =>
      h.core.update(TASK, K, { title: "t1" }, base(version))
    )
    expect(settledAtCancel).toBe(false)
    expect(await next.settled).toMatchObject({ ok: true })
    expect(h.port.runs).toBe(2)
    expect(ops(h)[1]).toMatchObject({
      values: { title: "t1" },
      expectedValues: { title: "t1" },
    })
  })

  it("P1: the cancelled head did commit — a successor equal to its base gets conflict against the confirmed row, not ok", async () => {
    const { h, card, next, settledAtCancel } = await cancelledHead(
      (h, version) => h.core.update(TASK, K, { title: "t1" }, base(version)),
      { committed: true }
    )
    expect(settledAtCancel).toBe(false)
    expect(await next.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations()).toMatchObject([
      { id: next.id, state: "conflict" },
    ])
    expect(shown(rowOf(card)).mutation).toMatchObject({
      id: next.id,
      state: "conflict",
    })
  })

  it("P2: a field equal to its new base stays sent — the run carries it", async () => {
    const { h, next } = await cancelledHead((h, version) =>
      h.core.update(
        TASK,
        K,
        { title: "t1", notes: "n" },
        {
          expectedVersion: version,
          baseValues: { title: "t1", notes: "body 1" },
        }
      )
    )
    expect(await next.settled).toMatchObject({ ok: true })
    expect(ops(h)[1]).toMatchObject({
      values: { title: "t1", notes: "n" },
      expectedValues: { title: "t1", notes: "body 1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "t1",
      notes: "n",
    })
  })

  it("P2: the cancelled head did commit — conflict without a run, no partial write of the other field", async () => {
    const { h, next } = await cancelledHead(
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

  it("the cell falls to the predecessor before the cancelled one, though that one has settled", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(TASK, K, { title: "a" }, base(version))
    const second = h.core.update(TASK, K, { title: "b" }, base(version))
    const third = h.core.update(TASK, K, { title: "c" }, base(version))
    h.port.release()
    expect(await first.settled).toMatchObject({ ok: true })
    await settle()
    // Друга стартувала з клітинкою першої; її відхиляє сервер, а
    // перечитування підтвердження тримає ключ.
    h.port.refuse = { code: "command.internal" }
    holdReads(h.fake)
    h.port.release()
    await second.settled
    h.port.refuse = undefined
    h.port.hold = false
    await settle()
    shown(rowOf(card)).mutation!.cancel!()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(await third.settled).toMatchObject({
      ok: true,
      rows: [{ values: { title: "c" } }],
    })
    expect(h.port.runs).toBe(3)
    expect(ops(h)[2]).toMatchObject({
      values: { title: "c" },
      expectedValues: { title: "a" },
    })
  })
})

/*
 * Хост чує `ok` лише з відповіді сервера на `run` цієї спроби; `run` несе
 * кожне дане поле; локальна перевірка може лише відмовити (§7.1).
 */
describe("ok only from the attempt's own run, which carries every given field (§7.1)", () => {
  const ops = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)
  const conflict = { code: "command.conflict", reason: "fields" }
  const both = (version: number) => ({
    expectedVersion: version,
    baseValues: { title: "t1", notes: "body 1" },
  })

  /**
   * P `{ title: "a" }` is refused with `refusal`; S `{ title: "a", notes:
   * "n" }` waits behind it. `committed` — the server wrote P's `"a"` before
   * it answered.
   */
  async function refusedPredecessor(refusal: CommandError, committed: boolean) {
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
    const s = h.core.update(TASK, K, { title: "a", notes: "n" }, both(version))
    if (committed) h.fake.edit(TASK, K, { title: "a" })
    h.port.release()
    await p.settled
    h.port.refuse = undefined
    h.port.hold = false
    await settle()
    return { h, s }
  }

  for (const code of ["command.forbidden", "command.internal"] as const) {
    it(`P refused ${code}, nothing committed: S sends title too — conflict without a run, never ok without title`, async () => {
      const { h, s } = await refusedPredecessor({ code }, false)
      expect(await s.settled).toEqual({ ok: false, error: conflict })
      expect(h.port.runs).toBe(1)
      expect(h.fake.row(TASK, K)!.values).toMatchObject({
        title: "t1",
        notes: "body 1",
      })
    })
  }

  it("P refused command.internal after it committed: S runs with title and notes over the confirmed row", async () => {
    const { h, s } = await refusedPredecessor(
      { code: "command.internal" },
      true
    )
    expect(await s.settled).toMatchObject({ ok: true })
    expect(ops(h)[1]).toMatchObject({
      values: { title: "a", notes: "n" },
      expectedValues: { title: "a", notes: "body 1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "n",
    })
  })

  /**
   * M1 `{ title: "B" }` reaches the server and answers with `refusal`; its
   * confirmation re-read is held, so the key stays busy. `then` acts on M1
   * (or not); M2 sets the title back to the caller's base `t1`.
   */
  async function revertBehind(
    refusal: CommandError,
    then: (h: Harness, m1: RowView) => void = () => {},
    { deliverFirst = false }: { deliverFirst?: boolean } = {}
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
      { title: "t1" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    let early: unknown
    void m2.settled.then((r) => (early = r))
    await settle()
    const settledBeforeRead = early
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    return { h, m2, settledBeforeRead }
  }

  const unknown = { code: "command.unavailable" } as const

  it("M1 unknown, its re-read open: M2 back to the base is no noop — conflict against the confirmed B", async () => {
    const { h, m2, settledBeforeRead } = await revertBehind(unknown)
    expect(settledBeforeRead).toBeUndefined()
    expect(await m2.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(1)
    expect(h.fake.row(TASK, K)!.values.title).toBe("B")
  })

  it("M1 failed command.internal, its re-read open: M2 back to the base is no noop — conflict", async () => {
    const { h, m2, settledBeforeRead } = await revertBehind({
      code: "command.internal",
    })
    expect(settledBeforeRead).toBeUndefined()
    expect(await m2.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(1)
  })

  it("M1 unknown and dismissed, its re-read open: the key is busy, so M2 is no noop — conflict", async () => {
    const { h, m2, settledBeforeRead } = await revertBehind(
      unknown,
      (h, m1) => {
        shown(m1).mutation!.dismiss!()
        expect(h.inspect.mutations()).toEqual([])
        expect(h.inspect.keyBusy(TASK, K)).toBe(true)
      }
    )
    expect(settledBeforeRead).toBeUndefined()
    expect(await m2.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(1)
  })

  it("M1 unknown after its re-read: the key is free but the journal holds M1, so M2 is no noop — conflict", async () => {
    const { h, m2 } = await revertBehind(
      unknown,
      (h) => {
        expect(h.inspect.keyBusy(TASK, K)).toBe(false)
        expect(h.inspect.mutations()).toHaveLength(1)
      },
      { deliverFirst: true }
    )
    expect(await m2.settled).toEqual({ ok: false, error: conflict })
    expect(h.port.runs).toBe(1)
  })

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
    const result = await m2.settled
    vi.useRealTimers()
    return { h, result }
  }

  it("PA: M1 failed internal, cancelled, re-read timed out — M2 back to the base runs and the server refuses it", async () => {
    const { h, result } = await afterTimedOutReread(
      { code: "command.internal" },
      (m1) => shown(m1).mutation!.cancel!(),
      { title: "t1" }
    )
    expect(result).toMatchObject({ ok: false, error: conflict })
    expect(h.port.runs).toBe(2)
    expect(ops(h)[1]).toMatchObject({
      values: { title: "t1" },
      expectedValues: { title: "t1" },
    })
    expect(h.fake.row(TASK, K)!.values.title).toBe("B")
  })

  it("PA2: M1 unknown, dismissed, re-read timed out — M2 back to the base runs and the server refuses it", async () => {
    const { h, result } = await afterTimedOutReread(
      unknown,
      (m1) => shown(m1).mutation!.dismiss!(),
      { title: "t1" }
    )
    expect(result).toMatchObject({ ok: false, error: conflict })
    expect(h.port.runs).toBe(2)
    expect(h.fake.row(TASK, K)!.values.title).toBe("B")
  })

  it("PA3: as PA, M2 with another changed field — the run carries title too; nothing is written", async () => {
    const { h, result } = await afterTimedOutReread(
      { code: "command.internal" },
      (m1) => shown(m1).mutation!.cancel!(),
      { title: "t1", notes: "n" }
    )
    expect(result).toMatchObject({ ok: false, error: conflict })
    expect(ops(h)[1]).toMatchObject({
      values: { title: "t1", notes: "n" },
      expectedValues: { title: "t1", notes: "body 1" },
    })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "B",
      notes: "body 1",
    })
  })

  it("PB: a key without an owner — M1 committed B and answered internal, cancelled; M2 back to the base gets conflict, not ok", async () => {
    const h = harness()
    await mounted(h)
    seed(h.fake, 2, 2)
    const loose = key(2)
    const version = h.fake.row(TASK, loose)!.version
    h.port.hold = true
    h.port.refuse = { code: "command.internal" }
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
    statusSourceOf(m1)!.status().cancel!()
    const m2 = h.core.update(
      TASK,
      loose,
      { title: "t2" },
      { expectedVersion: version, baseValues: { title: "t2" } }
    )
    expect(await m2.settled).toEqual({ ok: false, error: conflict })
    expect(h.fake.row(TASK, loose)!.values.title).toBe("B")
  })

  it("a free key with an empty journal: a revert to the base still runs with every given field", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const m = h.core.update(TASK, K, { title: "t1", notes: "n" }, both(version))
    expect(await m.settled).toMatchObject({ ok: true })
    expect(ops(h)[0]).toMatchObject({
      values: { title: "t1", notes: "n" },
      expectedValues: { title: "t1", notes: "body 1" },
    })
  })
})

describe("the one retry of the version path (§7.1 «Конфлікт»)", () => {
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
      // Рядок `run` — без лінивих колонок (§4.5).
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
    expect(shown(rowOf(card)).mutation).toMatchObject({
      id: m.id,
      state: "pending",
    })
    h.fake.hold = undefined
    h.fake.deliverAll()
    expect(await m.settled).toMatchObject({ ok: true })
    await settle()
    expect(h.port.runs).toBe(2)
    for (const frame of seen.seen.slice(before))
      expect(shown(frame.rows[0]!).mutation?.state ?? "none").not.toBe(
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
    rowOf(card).mutation!.cancel!()
    expect(h.inspect.mutations()).toEqual([])
    await deliver()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: versionRefusal,
    })
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(h.port.runs).toBe(1)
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
    h.port.refuse = { code: "command.internal" }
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
    expect(result).toEqual({ ok: true, rows: [undefined] })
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
      error: { code: "command.unavailable" },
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
      error: { code: "command.unavailable" },
    })
    expect(h.port.runs).toBe(0)
    expect(h.inspect.keyBusy(TASK, key(3))).toBe(false)
  })
})

/*
 * «Рядок підтверджено» (§7.1) — заборона за замовчуванням: базою запису з
 * `baseValues` є лише рядок без позначок `epoch` і `minVersion`, з версією
 * відомої поточної епохи. Інакше — перечитування ключа на старті й звірка з
 * його відповіддю. Сценарії межі гідратації: серверне ядро перемкнуло епоху
 * посеред рендера, знімок змішаний; база відновлена з тим самим номером
 * версії й іншими значеннями.
 */
describe("a confirmed row is the only stored base (§7.1 «рядок підтверджено»)", () => {
  const conflict: CommandError = { code: "command.conflict", reason: "fields" }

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
    ;(fake.row(TASK, K)!.values as Record<string, unknown>).title = "theirs"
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
    ;(fake.row(TASK, K)!.values as Record<string, unknown>).title = "theirs"
    await refusedOver(fake, client, version, { code: "command.unavailable" })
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
    ;(fake.row(TASK, K)!.values as Record<string, unknown>).title = "theirs"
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
    const values = fake.row(TASK, K)!.values as Record<string, unknown>
    values.title = "theirs"
    fake.hold = (read) => isCard(read)
    const m = client.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    // Перечитування на старті відповідає репліка без епохи зі старим рядком.
    fake.epoch = null
    values.title = "t1"
    fake.take((read) => isCard(read)).answer()
    values.title = "theirs"
    fake.epoch = OTHER_EPOCH
    fake.hold = undefined
    expect(await m.settled).toEqual({
      ok: false,
      error: { code: "command.unavailable" },
    })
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
    expect(first.mutation).toBeUndefined()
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
    expect(first.mutation).toBeUndefined()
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
    // не пише (спека П4-B §7.2): осідання без читання.
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
    await settle()
    expect(h.fake.log).toHaveLength(0)
    expect(h.inspect.rowCount()).toBe(0)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  // Р-ПМ1-9: `null` — операції без рядка, видимого клієнту; осідає без
  // write-back і без перечитування навіть на ключі з власником. Журнал таких
  // операцій не будує, тож `null` підставляє обгортка джерела.
  it("a null row settles with rows [undefined], no write-back and no read, even on an owned key", async () => {
    const h = harness(undefined, {}, (result) =>
      result.ok ? { ...result, rows: [null] } : result
    )
    const { card, version } = await mounted(h)
    const reads = h.fake.log.length
    const m = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version }
    )
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
    await settle()
    expect(h.fake.log.length).toBe(reads)
    // Без write-back: рядок сховища лишається тим, що було до запису.
    expect(shown(rowOf(card))).toMatchObject({
      version,
      values: { title: "t1" },
    })
    expect(shown(rowOf(card)).mutation).toBeUndefined()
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
    expect(shown(rowOf(card))).toMatchObject({
      state: "stale",
      values: { title: "t1" },
    })
    expect(shown(rowOf(card)).mutation).toBeUndefined()
  })

  it("an unconfirmed-write mark takes the flight start epoch: the late answer after the limit clears it (row 12 of §5.14)", async () => {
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(result).toEqual({ ok: true, rows: [undefined] })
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    h.port.transform = (value) => ({ ...value, epoch: EPOCH })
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
      { expectedVersion: version }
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(shown(rowOf(card))).toMatchObject({
      hidden: true,
      state: "stale",
      values: {},
      mutation: { state: "pending" },
    })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    const view = shown(rowOf(card))
    expect(view.hidden).toBeUndefined()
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
    // рядка новішої за спробу позначки не віддає (§7.1).
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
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
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
    await settle()
    expect(h.fake.log).toHaveLength(0)
  })
})

describe("mutation actions", () => {
  it("failed offers retry and cancel; retry is a new attempt with a new Mutation", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy" }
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
    expect(Object.keys(failed.mutation!).sort()).toEqual([
      "cancel",
      "error",
      "id",
      "retry",
      "state",
    ])
    h.port.refuse = undefined
    h.port.hold = true
    const again = failed.mutation!.retry!()!
    expect(again.id).not.toBe(first.id)
    expect(shown(rowOf(card)).mutation).toMatchObject({
      id: again.id,
      state: "pending",
    })
    // Дія старого вигляду після повтору нічого не робить.
    expect(failed.mutation!.retry!()).toBeUndefined()
    failed.mutation!.cancel!()
    expect(shown(rowOf(card)).mutation).toMatchObject({ id: again.id })
    h.port.release()
    expect(await again.settled).toMatchObject({ ok: true })
    expect(await first.settled).toMatchObject({ ok: false })
    expect(h.port.runs).toBe(2)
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
    expect(Object.keys(view.mutation!).sort()).toEqual([
      "cancel",
      "error",
      "id",
      "state",
    ])
    const before = seen.seen.length
    view.mutation!.cancel!()
    expect(seen.seen.length).toBe(before + 1)
    expect(shown(rowOf(card))).toMatchObject({
      state: "synced",
      values: { title: "t1" },
    })
    expect(shown(rowOf(card)).mutation).toBeUndefined()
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
    // Стан мутації затуляє показ `stale` (§6.5), але факт лишається в рядку.
    expect(shown(rowOf(card))).toMatchObject({
      state: "conflict",
      version,
      stale: true,
    })
    h.fake.deliverAll()
    await settle()
    const after = shown(rowOf(card))
    expect(after).toMatchObject({ state: "conflict", version: current })
    expect(after.stale).toBeUndefined()
  })

  it("unavailable on run is unknown with dismiss only, and the key is re-read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.unavailable" }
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
    expect(Object.keys(view.mutation!).sort()).toEqual([
      "dismiss",
      "error",
      "id",
      "state",
    ])
    expect(keyReads(h.fake).length).toBe(reads + 1)
    view.mutation!.dismiss!()
    expect(shown(rowOf(card)).mutation).toBeUndefined()
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("command.internal on run is failed and re-reads the key without values of the answer", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.internal" }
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
    expect(removed.mutation).not.toHaveProperty("retry")
    removed.mutation!.cancel!()
    expect(rowOf(card)).toEqual({ key: K, state: "removed" })
    const reads = keyReads(h.fake).length
    h.port.release()
    await settle()
    expect(await m.settled).toEqual({ ok: true, rows: [undefined] })
    expect(rowOf(card)).toEqual({ key: K, state: "removed" })
    expect(keyReads(h.fake).length).toBe(reads)
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

  it("a failed mutation of a hidden key offers no retry", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    holdReads(h.fake)
    h.port.refuse = { code: "command.busy" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    await m.settled
    h.core.commit((w) => w.hide(TASK, [K]), h.core.token())
    await settle()
    const view = shown(rowOf(card))
    expect(view).toMatchObject({ hidden: true, mutation: { state: "failed" } })
    expect(view.mutation).not.toHaveProperty("retry")
    expect(view.mutation).toHaveProperty("cancel")
  })

  it("removed erases the fields of the mutation: no retry after the row returns", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy" }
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
    expect(rowOf(card).mutation).not.toHaveProperty("retry")
    h.fake.setVisibleScopes(undefined)
    card.refresh()
    await settle()
    const back = shown(rowOf(card))
    expect(back).toMatchObject({ state: "failed", values: { title: "t1" } })
    expect(back.mutation).not.toHaveProperty("retry")
    expect(back.mutation).toHaveProperty("cancel")
  })

  it("a purge erases the fields of the mutation: no retry, only cancel", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const list = h.core.view({ kind: "keys", object: TASK, keys: [K] })
    watch(list)
    await settle()
    h.port.refuse = { code: "command.busy" }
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
    const kept = shown(rowOf(list)).mutation!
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
    h.port.refuse = { code: "command.busy" }
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: shown(rowOf(card)).version }
    )
    await m.settled
    await settle()
    const kept = shown(rowOf(card)).mutation!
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
    h.port.refuse = { code: "command.busy" }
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
    const kept = shown(rowOf(card)).mutation!
    expect(kept).toHaveProperty("retry")
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(kept.retry!()).toBeUndefined()
    // Поля `key(9)` теж стерто: новий вигляд показує мутацію без `retry`.
    h.fake.insert(TASK, taskValues(9))
    const nine = cardOf(h.core, key(9))
    watch(nine)
    await settle()
    expect(rowOf(nine).mutation).toMatchObject({ state: "failed" })
    expect(rowOf(nine).mutation).not.toHaveProperty("retry")
    expect(h.port.runs).toBe(2)
  })
})

describe("close (§6.1)", () => {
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
    const disposed = {
      ok: false,
      error: { code: "command.unavailable", reason: LIMIT_REASONS.disposed },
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
        reason: LIMIT_REASONS.sessionChanged,
      },
    })
    expect(h.port.runs).toBe(0)
  })
})

describe("the table of refusals of a write (§7.3)", () => {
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
    readonly shown?: "stale"
    /** The key is re-read by key after the refusal. */
    readonly reread: boolean
    readonly actions: readonly string[]
  }
  const FAILED = ["cancel", "retry"]
  const rows: Row[] = [
    {
      name: "conflict",
      error: { code: "command.conflict", reason: "version" },
      state: "conflict",
      reread: true,
      actions: ["cancel"],
    },
    {
      name: "forbidden",
      error: { code: "command.forbidden" },
      state: "failed",
      reread: true,
      actions: FAILED,
    },
    {
      name: "invalid",
      error: { code: "command.invalid", path: "title", pathKind: "attribute" },
      state: "failed",
      reread: false,
      actions: FAILED,
    },
    {
      name: "stale-client",
      error: { code: "command.stale-client" },
      state: "failed",
      shown: "stale",
      reread: false,
      // Схований рядок не показує значень мутації, тож повтор не пропонується.
      actions: ["cancel"],
    },
    {
      name: "unavailable (transport broke or timed out)",
      error: { code: "command.unavailable" },
      state: "unknown",
      reread: true,
      actions: ["dismiss"],
    },
    {
      name: "busy",
      error: { code: "command.busy" },
      state: "failed",
      reread: false,
      actions: FAILED,
    },
    {
      name: "timeout",
      error: { code: "command.timeout" },
      state: "failed",
      reread: false,
      actions: FAILED,
    },
    {
      name: "internal",
      error: { code: "command.internal" },
      state: "failed",
      reread: true,
      actions: FAILED,
    },
    {
      name: "the rest (constraint)",
      error: { code: "command.constraint" },
      state: "failed",
      reread: false,
      actions: FAILED,
    },
  ]

  it.each(rows)(
    "$name: state $state, re-read $reread, actions $actions",
    async ({ error, state, shown: shownState, reread, actions }) => {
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
      const view = shown(rowOf(card))
      expect(view.state).toBe(shownState ?? state)
      expect(view.mutation!.state).toBe(state)
      expect(view.mutation!.error).toEqual(error)
      expect(
        Object.keys(view.mutation!)
          .filter((k) => k !== "id" && k !== "state" && k !== "error")
          .sort()
      ).toEqual([...actions].sort())
      expect(keyReads(h.fake).length).toBe(reads + (reread ? 1 : 0))
      // Без автоповтору на жодному коді.
      expect(h.port.runs).toBe(1)
    }
  )

  it.each([
    ["conflict", { code: "command.conflict", reason: "version" } as const],
    ["forbidden", { code: "command.forbidden" } as const],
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
    h.port.refuse = { code: "command.forbidden" }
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
    expect(view.mutation).toMatchObject({ state: "failed" })
    expect(view.mutation!.cancel).toBeTypeOf("function")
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
    h.port.refuse = { code: "command.stale-client" }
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
    expect(shown(rowOf(card)).state).toBe("stale")
    expect(shown(rowOf(card)).mutation!.state).toBe("failed")
    expect(shown(rowOf(card)).hidden).toBe(true)
  })

  it("unavailable disposed: nothing — no state, no re-read, no version request", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = {
      code: "command.unavailable",
      reason: LIMIT_REASONS.disposed,
    }
    const reads = keyReads(h.fake).length
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toMatchObject({ ok: false })
    await settle()
    expect(keyReads(h.fake).length).toBe(reads)
    expect(h.port.versions).toBe(0)
    expect(h.onStaleClient).not.toHaveBeenCalled()
  })

  it("session-changed: settles with the refusal, leaves no mutation, re-reads nothing", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = SESSION_CHANGED
    const reads = keyReads(h.fake).length
    const m = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    expect(await m.settled).toEqual({ ok: false, error: SESSION_CHANGED })
    await settle()
    expect(keyReads(h.fake).length).toBe(reads)
    expect(shown(rowOf(card)).mutation).toBeUndefined()
    expect(h.inspect.serviceSizes().journal).toBe(0)
  })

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
    expect(shown(rowOf(card)).state).toBe("stale")
    expect(shown(rowOf(card)).mutation!.state).toBe("failed")
  })
})

describe("DataWriter.markDeletion — the version path through the key queue (§7.1, §7.3)", () => {
  const wire = (h: Harness) =>
    h.port.requests.at(-1)!.operation as Record<string, unknown>

  it("always runs, even when the mark equals the current value; ok only from its own answer; the row shows pending until then", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const m = h.core.markDeletion(TASK, K, false, { expectedVersion: version })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(wire(h)).toMatchObject({
      action: "markDeletion",
      id: K,
      expectedVersion: version,
      mark: false,
    })
    // Ні значень, ні `expectedValues`: лише версійний шлях.
    expect(wire(h)).not.toHaveProperty("values")
    expect(wire(h)).not.toHaveProperty("expectedValues")
    expect(shown(rowOf(card))).toMatchObject({
      state: "pending",
      version,
      mutation: { id: m.id, state: "pending" },
    })
    h.port.release()
    const result = await m.settled
    expect(result.ok).toBe(true)
    await settle()
    expect(shown(rowOf(card)).version).toBeGreaterThan(version)
    expect(shown(rowOf(card)).mutation).toBeUndefined()
  })

  it("a second markDeletion of a busy key waits queued, starts when the first settles and sends the version the server answered for the first, with a proved base", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    const second = h.core.markDeletion(TASK, K, false, {
      expectedVersion: version,
    })
    await settle()
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations().map((x) => x.state)).toEqual([
      "pending",
      "queued",
    ])
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    // Версія наступника — з відповіді сервера на запис попередника, лише з
    // доведеною базою (§7.1 «Черга ключа»), а не викликача: між своїми
    // правками `conflict` немає.
    expect(await second.settled).toMatchObject({ ok: true })
    expect(wire(h)).toMatchObject({ expectedVersion: version + 1 })
    expect(h.port.runs).toBe(2)
  })

  it.each<[CommandError, string]>([
    [{ code: "command.conflict", reason: "version" }, "conflict"],
    [{ code: "command.forbidden" }, "failed"],
    [{ code: "command.busy" }, "failed"],
    [{ code: "command.unavailable" }, "unknown"],
  ])(
    "the answer %j gives the state %s of the table (§7.3)",
    async (error, state) => {
      const h = harness()
      const { version } = await mounted(h)
      h.port.refuse = error
      const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
      expect(await m.settled).toMatchObject({ ok: false, error })
      await settle()
      expect(h.inspect.mutations().map((x) => x.state)).toEqual([state])
    }
  )

  it("the server stores the mark; a list holding the key shows no hasNewRows after the settle", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const list = h.core.view({ kind: "full", object: TASK })
    watch(list)
    await settle()
    const result = await h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    }).settled
    await settle()
    expect(result.ok).toBe(true)
    expect(h.fake.row(TASK, K)!.values.deletionMark).toBe(true)
    expect(list.getSnapshot()).toMatchObject({
      hasNewRows: false,
      rows: [{ key: K }],
    })
  })

  it("unknown re-reads its key (§7.3): not a root create, whose slot key is never read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.unavailable" }
    const reads = keyReads(h.fake).length
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
    expect(await m.settled).toMatchObject({ ok: false })
    await settle()
    expect(shown(rowOf(card)).state).toBe("unknown")
    expect(keyReads(h.fake).length).toBe(reads + 1)
  })

  it("the purge of a pair erases a queued markDeletion", async () => {
    const h = harness()
    await mounted(h)
    h.port.hold = true
    // Ключ без рядка в сховищі: його черги торкається лише `eraseScope`.
    const loose = key(9)
    const first = h.core.markDeletion(TASK, loose, true, {
      expectedVersion: 1,
    })
    const second = h.core.markDeletion(TASK, loose, false, {
      expectedVersion: 1,
    })
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(h.inspect.mutations().map((m) => [m.id, m.erased])).toEqual([
      [first.id, true],
    ])
    expect(await second.settled).toMatchObject({
      ok: false,
      error: { code: "data.mutation-erased" },
    })
    h.port.release()
    await settle()
    await first.settled
    expect(h.port.runs).toBe(1)
  })

  it("stale-client: failed, the object is marked and nothing is retried", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = { code: "command.stale-client" }
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.stale-client" },
    })
    await settle()
    expect(h.onStaleClient).toHaveBeenCalledTimes(1)
    expect(h.port.runs).toBe(1)
    expect(h.inspect.mutations().map((x) => x.state)).toEqual(["failed"])
  })

  it("a failed markDeletion offers retry, which runs it again", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.refuse = { code: "command.busy" }
    await h.core.markDeletion(TASK, K, true, { expectedVersion: version })
      .settled
    await settle()
    h.port.refuse = undefined
    const retried = shown(rowOf(card)).mutation!.retry!()!
    expect((await retried.settled).ok).toBe(true)
    expect(wire(h)).toMatchObject({ action: "markDeletion", mark: true })
    expect(h.port.runs).toBe(2)
  })

  it("«Перезаписати»: a refused markDeletion is replaced by another one, not by an update; an update leaves it in the journal", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.refuse = { code: "command.busy" }
    await h.core.markDeletion(TASK, K, true, { expectedVersion: version })
      .settled
    await h.core.update(TASK, K, { title: "a" }, { expectedVersion: version })
      .settled
    await settle()
    expect(h.inspect.mutations()).toHaveLength(2)
    h.port.refuse = undefined
    await h.core.markDeletion(TASK, K, false, { expectedVersion: version })
      .settled
    await settle()
    // Нова позначка замінила відмовлену позначку; відмовлений `update` лишився.
    expect(h.inspect.mutations()).toHaveLength(1)
    expect(h.inspect.mutations()[0]!.state).toBe("failed")
  })

  it(`the journal holds ${JOURNAL_MAX} mutations: markDeletion settles failed with data.journal-full without the transport`, async () => {
    const h = harness()
    await mounted(h)
    h.port.hold = true
    for (let n = 2; n <= JOURNAL_MAX + 1; n++)
      h.core.update(TASK, key(n), { title: "x" }, { expectedVersion: 1 })
    const runs = h.port.runs
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: 1 })
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "data.journal-full" },
    })
    expect(h.port.runs).toBe(runs)
    h.port.hold = false
    h.port.release()
    await settle()
  })

  it("a closed core settles with the close reason", async () => {
    const h = harness()
    h.core.close("disposed")
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: 1 })
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.unavailable", reason: "disposed" },
    })
    expect(h.port.runs).toBe(0)
  })

  it("developer errors throw before the journal and the transport: no version, a name outside the catalog", async () => {
    const h = harness()
    await mounted(h)
    expect(() =>
      h.core.markDeletion(TASK, K, true, {} as { expectedVersion: number })
    ).toThrow(DataError)
    expect(() =>
      h.core.markDeletion("nothing", K, true, { expectedVersion: 1 })
    ).toThrow(TypeError)
    expect(h.port.runs).toBe(0)
    expect(h.inspect.mutations()).toHaveLength(0)
  })
})

// Наступник шляху версії позаду живого власного попередника черги ключа
// бере версію, яку сервер відповів на запис попередника, лише з доведеною
// базою ланцюга власних записів (§7.1 «Черга ключа»).
describe("the version of a key queue successor on the version path (§7.1)", () => {
  const sent = (h: Harness) =>
    h.port.requests.map((r) => r.operation as Record<string, unknown>)

  it("an update, then a markDeletion of the key: both ok, the mark sends the update's version", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version + 1,
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).toBe(true)
  })

  it("an update without baseValues of another field behind an update: both ok", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    // Поле `notes` попередник не несе: клітинки немає, лише версія.
    const second = h.core.update(
      TASK,
      K,
      { notes: "b" },
      { expectedVersion: version }
    )
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await second.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version + 1 })
    expect(h.fake.row(TASK, K)!.values).toMatchObject({
      title: "a",
      notes: "b",
    })
  })

  it("a predecessor refused after a foreign change gives no version: the mark sends the caller's and gets the server's conflict", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    let foreign = true
    h.port.before = () => {
      if (!foreign) return
      foreign = false
      h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect(await first.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    await settle()
    h.port.release()
    // Чужу зміну, якої користувач не бачив, позначка не перекриває.
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h)[1]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version,
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("a chain of own version-path writes: an update, a mark, then an update of another field — all ok", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    const calls = [
      h.core.update(TASK, K, { title: "a" }, { expectedVersion: version }),
      h.core.markDeletion(TASK, K, true, { expectedVersion: version }),
      h.core.update(TASK, K, { notes: "b" }, { expectedVersion: version }),
    ]
    for (const call of calls) {
      h.port.release()
      expect(await call.settled).toMatchObject({ ok: true })
      await settle()
    }
    expect(sent(h).map((op) => op.expectedVersion)).toEqual([
      version,
      version + 1,
      version + 2,
    ])
  })

  it("a predecessor with baseValues proves no version: CAS by fields lets it pass a foreign change, so the mark gets the server's conflict", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    let foreign = true
    h.port.before = () => {
      if (!foreign) return
      foreign = false
      h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    // Чужу зміну `notes` користувач не бачив: позначка її не перекриває.
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version })
  })

  /**
   * #645: на об'єкті з `beforeWrite` сервер судить `update` з `baseValues`
   * версією (`reconciliation: "version"`), тож його `ok` доводить базу так
   * само, як шлях версії.
   */
  it("a predecessor with baseValues judged by version proves the base: update(base), then markDeletion — no conflict, the mark sends the written version", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version + 1,
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).toBe(true)
  })

  it("the chain: update(base), update(base), markDeletion on beforeWrite — no conflict, the mark sends the last written version", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.port.hold = true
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
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect((await second.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 1],
      ["markDeletion", version + 2],
    ])
  })

  it("the chain is broken when the link sent another version than the predecessor wrote: the mark gets the server's conflict over a foreign change", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.transform = withoutRows
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    // Каретка викликача — версія запису першої: за нею ланка здавалася б
    // продовженням, але старт другої перечитає рядок після чужої зміни.
    const second = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version + 1, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    holdReads(h.fake)
    h.port.release()
    await settle()
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.fake.hold = undefined
    h.port.transform = undefined
    h.fake.deliverAll()
    await settle()
    expect((await first.settled).ok).toBe(true)
    h.port.release()
    await settle()
    h.port.release()
    await settle()
    expect((await second.settled).ok).toBe(true)
    // Друга шле версію перечитаного рядка (після чужої зміни), а не версію
    // запису першої: ланцюг уривається, позначка шле версію викликача.
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 2],
      ["markDeletion", version],
    ])
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  /**
   * #645 (І-4): `rebase` змінює версію спроби з базою, тож база ланцюга
   * рахується з остаточної `attempt.version`, а не з версії старту.
   */
  it("a rebased update(base) proves its final version, not the one it started with: the mark sends the caller's and gets the server's conflict", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    let runs = 0
    h.port.before = () => {
      // Чужа зміна іншого поля між стартом спроби й її `run`.
      if (runs++ === 0) h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    expect((await first.settled).ok).toBe(true)
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    // Перша спроба й повтор від версії рядка після чужої зміни; позначка — від
    // версії викликача, не успадкованої.
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 1],
      ["markDeletion", version],
    ])
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("the chain: a rebased link after an ok predecessor does not continue the chain — the mark sends the caller's version", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    let runs = 0
    h.port.before = () => {
      // Чужа зміна перед другим `run`: ланка шле версію запису попередника.
      if (runs++ === 1) h.fake.edit(TASK, K, { notes: "theirs" })
    }
    const p = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const b = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    expect((await p.settled).ok).toBe(true)
    expect((await b.settled).ok).toBe(true)
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 1],
      ["update", version + 2],
      ["markDeletion", version],
    ])
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("a predecessor sent from another version than the caller saw proves nothing: the caller's version", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.port.hold = true
    // Перша правка — від новішої версії, друга — від тієї, що бачив викликач.
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version + 1 }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version })
  })

  it("an answer without rows: the mark takes the version of its change", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.transform = withoutRows
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    h.port.transform = undefined
    h.port.release()
    await settle()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[1]).toMatchObject({ expectedVersion: version + 1 })
  })

  it("a predecessor that sent the row version of a foreign re-read, not the inherited one, proves no base: the mark sends the caller's and gets the server's conflict", async () => {
    const h = harness()
    const { version } = await mounted(h)
    h.port.hold = true
    h.port.transform = withoutRows
    const first = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "a" },
      { expectedVersion: version }
    )
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    holdReads(h.fake)
    h.port.release()
    await settle()
    // Чужий запис до перечитування підтвердження першої: друга звіряє
    // клітинку з рядком перечитування й шле його версію, а не успадковану.
    h.fake.edit(TASK, K, { notes: "theirs" })
    h.fake.hold = undefined
    h.port.transform = undefined
    h.fake.deliverAll()
    await settle()
    expect((await first.settled).ok).toBe(true)
    h.port.release()
    await settle()
    expect((await second.settled).ok).toBe(true)
    h.port.release()
    await settle()
    expect(sent(h).map((op) => [op.action, op.expectedVersion])).toEqual([
      ["update", version],
      ["update", version + 2],
      ["markDeletion", version],
    ])
    expect(await mark.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(h.fake.row(TASK, K)!.values.deletionMark).not.toBe(true)
  })

  it("a cancelled predecessor gives no version: the mark takes the one before it", async () => {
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
    const mark = h.core.markDeletion(TASK, K, true, {
      expectedVersion: version,
    })
    h.port.release()
    expect((await first.settled).ok).toBe(true)
    await settle()
    // Другий відмовлено; поки перечитування підтвердження в дорозі,
    // користувач його скасовує, тож позначка ще не стартувала.
    h.port.refuse = { code: "command.internal" }
    holdReads(h.fake)
    h.port.release()
    expect(await second.settled).toMatchObject({ ok: false })
    await settle()
    h.port.refuse = undefined
    expect(h.port.runs).toBe(2)
    rowOf(card).mutation!.cancel!()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    h.port.release()
    expect(await mark.settled).toMatchObject({ ok: true })
    expect(sent(h)[2]).toMatchObject({
      action: "markDeletion",
      expectedVersion: version + 1,
    })
  })
})
