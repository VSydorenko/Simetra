import { channelTopic } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { coreInternals, createCore, type CoreSession } from "../core"
import { mutationStatus } from "../mutation-status"
import { QUIET_MS } from "../receiver"
import { DISCARDS_MAX } from "../session"
import { createCoreSource, createReadLimiter } from "../source"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type {
  CoreLimits,
  Key,
  Mutation,
  Values,
  ViewHandle,
  ViewSpec,
} from "../types"
import { REREAD_TIMEOUT_MS } from "../writer"
import {
  ORG,
  S,
  TASK,
  isCard,
  isKeys,
  key,
  mutationOf,
  org,
  readsOf,
  seed,
  settle,
  setup,
  task,
  taskValues,
  watch,
  unconfirmed,
} from "./core-support"
import {
  EPOCH,
  K,
  OTHER_EPOCH,
  harness,
  mounted,
  rowOf,
  shown,
  type Harness,
} from "./overlay-harness"
import { collectCore } from "./oracles"
import { T, grant, readRow, snapshotOf, taskR } from "./rights-support"

/*
 * Показаний вигляд завжди має строк, вимогу або читання в польоті
 * (`docs/architecture/client-data.md` «Ціль і вимога», «Строк і такт»): читання,
 * якого не застосовано, лишає вимогу, а не чекає інтервалу. Значення сервера
 * мусить з'явитись раніше за інтервал (60 с), тож вікна тут — секунди.
 */

const EA = "a".repeat(64)
const EB = "b".repeat(64)
const INTERVAL = 60_000
/** Перша пауза збоїв — десята частина інтервалу; у вікно входить і вона. */
const BEFORE_INTERVAL = 10_000

const keysView = (...ns: number[]): ViewSpec => ({
  kind: "keys",
  object: TASK,
  keys: ns.map((n) => key(n)),
})

const cardView = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})

const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

type Refusal = NonNullable<Harness["port"]["refuse"]>
const FIELDS: Refusal = {
  code: "command.conflict",
  fate: "not_applied",
  reason: "fields",
}
const VERSION: Refusal = { ...FIELDS, reason: "version" }

/** Запис, якому сервер відмовить: чужа зміна вже лягла, вигляд її не бачив. */
const refused = (h: Harness, version: number, refusal: Refusal) => {
  h.port.refuse = refusal
  return h.core.update(
    TASK,
    K,
    { title: "mine" },
    { expectedVersion: version, baseValues: { title: "t1" } }
  )
}

const failPending = async (h: Pick<Harness, "fake">, from = 0) => {
  expect(h.fake.pending.length).toBeGreaterThan(from)
  while (h.fake.pending.length > from)
    h.fake.take(from).fail("command.unavailable")
  await settle()
}

/** Ядро бачило обидві епохи версій: відповідь із першої тепер відкидається. */
const abandonFirstEpoch = async (h: Harness) => {
  const { card } = await mounted(h)
  h.fake.epoch = OTHER_EPOCH
  card.refresh()
  await settle()
  // Відповідь, що перемкнула епоху, рядка нової не доводить: без другого
  // читання запис спершу звіряв би базу й до сервера не дійшов би.
  card.refresh()
  await settle()
  expect(h.inspect.versionEpochs()).toMatchObject({
    current: OTHER_EPOCH,
    discards: 0,
  })
  expect(h.inspect.sync().flatMap((s) => s.requirements)).toEqual([])
  return { card, version: shown(rowOf(card)).version }
}

describe("a refused write whose key re-read was not applied (row 5)", () => {
  it.each([
    ["the conflict of fields", FIELDS],
    ["the retry of the version path", VERSION],
  ] as const)(
    "%s: a failed re-read is read before the interval",
    async (_, refusal) => {
      const h = harness()
      const { card, version } = await mounted(h)
      h.fake.edit(TASK, K, { title: "theirs" })
      h.fake.mode = "manual"
      const m = refused(h, version, refusal)
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      await failPending(h)
      expect(await m.settled).toMatchObject({ ok: false, error: refusal })
      expect(shown(rowOf(card))).toMatchObject({ state: "conflict", version })
      h.fake.mode = "auto"
      h.fake.deliverAll()
      await advance(BEFORE_INTERVAL)
      expect(shown(rowOf(card)).version).toBeGreaterThan(version)
    }
  )

  it.each([
    ["the conflict of fields", FIELDS],
    ["the retry of the version path", VERSION],
  ] as const)(
    "%s: a re-read discarded by the epoch is read before the interval",
    async (_, refusal) => {
      const h = harness()
      const { card, version } = await abandonFirstEpoch(h)
      h.fake.edit(TASK, K, { title: "theirs" })
      h.fake.epoch = EPOCH
      h.fake.mode = "manual"
      const m = refused(h, version, refusal)
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      h.fake.take(0).answer()
      await settle()
      expect(await m.settled).toMatchObject({ ok: false, error: refusal })
      expect(h.inspect.versionEpochs().discards).toBe(1)
      h.fake.epoch = OTHER_EPOCH
      h.fake.mode = "auto"
      h.fake.deliverAll()
      await advance(BEFORE_INTERVAL)
      expect(shown(rowOf(card)).version).toBeGreaterThan(version)
    }
  )

  it("the attempt cancelled on a removed row while the version path re-reads: the row that came back is read before the interval", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    const theirs = h.fake.edit(TASK, K, { title: "theirs" })
    h.fake.hold = (read) => isKeys(read)
    const m = refused(h, version, VERSION)
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card)).toMatchObject({
      state: "removed",
      mutation: { state: "pending" },
    })
    mutationOf(rowOf(card))!.cancel!()
    h.fake.setVisibleScopes(undefined)
    h.fake.hold = undefined
    await failPending(h)
    expect(await m.settled).toMatchObject({ ok: false })
    expect(h.inspect.mutations()).toEqual([])
    await advance(BEFORE_INTERVAL)
    expect(rowOf(card)).toMatchObject({ state: "synced", version: theirs })
  })

  it("an older read of the view that lands after the refusal does not stand for the re-read", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.fake.mode = "manual"
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const older = h.fake.pending[0]!.issuedAt
    h.fake.edit(TASK, K, { title: "theirs" })
    const m = refused(h, version, FIELDS)
    await settle()
    expect(h.fake.pending).toHaveLength(2)
    await failPending(h, 1)
    await m.settled
    // Стан до чужої зміни: читання стартувало до відмови й нічого про неї не каже.
    h.fake.take(0).answer(older)
    h.fake.mode = "auto"
    await settle()
    h.fake.deliverAll()
    await advance(BEFORE_INTERVAL)
    expect(shown(rowOf(card)).version).toBeGreaterThan(version)
  })
})

/*
 * Відмову забрала новіша правка (`supersede`), доки перечитування ключа ще
 * летить: вимога збою — виглядам об'єкта, а не запису журналу, тож вихід
 * відмови її не скасовує. Стерта картка ключа стає `purged` і не читається,
 * тому наслідок видно на картці іншого рядка.
 */
describe("a refusal left the journal while its key re-read was open, then the re-read fails", () => {
  const BUSY: Refusal = { code: "command.busy", fate: "not_applied" }
  const INTERNAL: Refusal = { code: "command.internal", fate: "not_applied" }
  const LOST: Refusal = { code: "command.unavailable", fate: "unknown" }

  /** Two cards, foreign changes of both rows, the key re-reads and `run`s held. */
  const world = async () => {
    const h = harness()
    seed(h.fake, 2, 2)
    const { card, version } = await mounted(h)
    const other = h.core.view(cardView(2))
    watch(other)
    await settle()
    h.port.hold = true
    h.fake.hold = isKeys
    for (const n of [1, 2]) h.fake.edit(TASK, key(n), { notes: "theirs" })
    const notesOf = (view: ViewHandle) => shown(rowOf(view)).values.notes
    return {
      h,
      card,
      notesOf,
      edit: (title: string) =>
        h.core.update(
          TASK,
          K,
          { title },
          { expectedVersion: version, baseValues: { title: "t1" } }
        ),
      command: (values: Values) =>
        h.core.update(TASK, K, values, { expectedVersion: version }),
      answer: async (refusal: Refusal) => {
        h.port.refuse = refusal
        h.port.release()
        await settle()
        h.port.refuse = undefined
      },
      purge: () =>
        h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token()),
      /** The open re-read of the key fails: the other card is read before the interval. */
      failReread: async () => {
        expect(h.fake.pending.filter(isKeys)).toHaveLength(1)
        await advance(REREAD_TIMEOUT_MS - 1_000)
        expect(notesOf(other)).not.toBe("theirs")
        h.fake.take(isKeys).fail("command.unavailable")
        // Вигляди за вимогою читають теж ключами.
        h.fake.hold = undefined
        await advance(BEFORE_INTERVAL)
        expect(notesOf(other)).toBe("theirs")
      },
    }
  }
  const stateOf = (m: Mutation) => mutationStatus(m)!.state

  it.each([
    { name: "command.internal", refusal: INTERNAL, purged: false },
    { name: "unknown", refusal: LOST, purged: false },
    { name: "command.internal, erased", refusal: INTERNAL, purged: true },
    { name: "unknown, erased", refusal: LOST, purged: true },
  ])(
    "$name, taken out by a newer edit: the views are read, the newer edit starts",
    async ({ refusal, purged }) => {
      const t = await world()
      const older = t.edit("mine")
      await t.answer(refusal)
      if (purged) t.purge()
      const newer = t.edit("c")
      expect(stateOf(older)).toBe("settled")
      expect(stateOf(newer)).toBe("queued")
      expect(t.h.inspect.mutations().map((m) => m.id)).toEqual([newer.id])
      await t.failReread()
      if (!purged) expect(t.notesOf(t.card)).toBe("theirs")
      expect(stateOf(newer)).toBe("pending")
      expect(t.h.port.runs).toBe(2)
    }
  )

  // Ключ під відкритим перечитуванням відмови зайнятий, тож правка, що вже
  // стартувала, має своє перечитування — версійного шляху.
  it("a refusal erased behind a started edit whose own re-read is open: the views are read, the key is free", async () => {
    const t = await world()
    const older = t.command({ notes: "z" })
    await t.answer(BUSY)
    const newer = t.edit("c")
    await t.answer(VERSION)
    expect([older, newer].map(stateOf)).toEqual(["failed", "pending"])
    t.purge()
    expect(stateOf(older)).toBe("settled")
    expect(t.h.inspect.mutations()).toMatchObject([
      { id: newer.id, state: "pending", erased: true },
    ])
    await t.failReread()
    expect(t.h.inspect.keyBusy(TASK, K)).toBe(false)
    expect(stateOf(t.edit("d"))).toBe("pending")
  })
})

describe("a signal whose key answer was not applied", () => {
  const signalled = async () => {
    const transport = createFakeSignalTransport()
    const h = setup({
      rightsSnapshot: true,
      signals: transport,
      objects: [taskR, org],
    })
    grant(h.fake, snapshotOf([readRow(S)], [S]))
    seed(h.fake, 1, 1)
    h.fake.epoch = EA
    const channel = channelTopic({
      kind: "changes",
      scopeKindId: SCOPE_KIND_ID,
      scope: S,
      object: task.id,
    })
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    transport.join(channel, false)
    await advance(5_000)
    h.fake.epoch = EB
    view.refresh()
    await settle()
    expect(h.inspect.versionEpochs()).toMatchObject({ current: EB })
    const emit = async (rowVer: number) => {
      transport.emit(channel, {
        id: "1",
        object: task.id,
        op: "update",
        keys: { id: key(1) },
        row_ver: rowVer,
      })
      await advance(QUIET_MS)
    }
    return { ...h, view, emit }
  }

  /** Перший запис рядка кидає: відповідь прийшла, але не застосована. */
  const failNextApply = (h: { core: CoreSession }) =>
    vi
      .spyOn(coreInternals(h.core).objects.get(TASK)!.rows, "put")
      .mockImplementationOnce(() => {
        throw new Error("apply defect")
      })

  it("the apply of the first answer (K1) fails: read before the interval", async () => {
    const h = await signalled()
    const version = h.fake.edit(TASK, key(1), { title: "new" })
    const put = failNextApply(h)
    await h.emit(version)
    expect(put.mock.results[0]).toMatchObject({ type: "throw" })
    expect(h.log.some((e) => e.kind === "listener-failed")).toBe(true)
    await advance(5_000)
    expect(h.view.getSnapshot().rows[0]).toMatchObject({ version })
  })

  it("the apply of the minimal version (K2) fails: read before the interval", async () => {
    const h = await signalled()
    const sites: string[] = []
    h.inspect.watchReads((e) => sites.push(e.site))
    const served = h.fake.edit(TASK, key(1), { title: "v" })
    await h.emit(served + 1)
    const version = h.fake.edit(TASK, key(1), { title: "v2" })
    const put = failNextApply(h)
    for (let ms = 0; ms < 2_000 && !sites.includes("K2"); ms += 50)
      await advance(50)
    expect(sites.slice(0, 2)).toEqual(["K1", "K2"])
    expect(put.mock.results[0]).toMatchObject({ type: "throw" })
    await advance(5_000)
    expect(h.view.getSnapshot().rows[0]).toMatchObject({ version })
  })

  it("`stale-client` for the first read (K1) is a refusal: no requirement", async () => {
    const h = await signalled()
    const version = h.fake.edit(TASK, key(1), { title: "new" })
    h.fake.mode = "manual"
    await h.emit(version)
    h.fake.take(isKeys).fail("command.stale-client")
    await settle()
    const views = h.inspect.sync().filter((s) => s.target.kind === "view")
    expect(views.map((s) => s.requirements)).toEqual([[]])
  })

  it("the first read of the signal (K1): read before the interval", async () => {
    const h = await signalled()
    const version = h.fake.edit(TASK, key(1), { title: "new" })
    h.fake.epoch = EA
    await h.emit(version)
    expect(h.inspect.versionEpochs().discards).toBeGreaterThan(0)
    h.fake.epoch = EB
    await advance(5_000)
    expect(h.view.getSnapshot().rows[0]).toMatchObject({ version })
  })

  it("the read of the minimal version (K2): read before the interval", async () => {
    const h = await signalled()
    const sites: string[] = []
    h.inspect.watchReads((e) => sites.push(e.site))
    const served = h.fake.edit(TASK, key(1), { title: "v" })
    await h.emit(served + 1)
    expect(h.view.getSnapshot().rows[0]).toMatchObject({
      state: "stale",
      version: served,
    })
    expect(sites).toEqual(["K1"])
    const version = h.fake.edit(TASK, key(1), { title: "v2" })
    expect(version).toBe(served + 1)
    h.fake.epoch = EA
    for (let ms = 0; ms < 2_000 && !sites.includes("K2"); ms += 50)
      await advance(50)
    expect(sites).toContain("K2")
    expect(h.inspect.versionEpochs().discards).toBeGreaterThan(0)
    h.fake.epoch = EB
    await advance(5_000)
    expect(h.view.getSnapshot().rows[0]).toMatchObject({ version })
  })
})

describe("a re-read of a requirement that failed", () => {
  it("R10: the re-read of a hidden value fails while an older one lands: the value is read before the interval", async () => {
    const h = setup({ mode: "manual", now: () => performance.now() })
    seed(h.fake, 1, 1)
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    h.fake.deliverAll()
    await settle()
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    await failPending(h, 1)
    h.fake.take(0).answer()
    await settle()
    expect(view.getSnapshot().rows[0]).toMatchObject({ state: "hidden" })
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await advance(BEFORE_INTERVAL)
    expect(view.getSnapshot().rows[0]).toMatchObject({ state: "synced" })
  })

  it("a failed interval read takes no proof away: no requirement, one read at the end of the pause", async () => {
    const h = setup({ now: () => performance.now() })
    seed(h.fake, 1, 1)
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    h.fake.mode = "manual"
    await advance(INTERVAL)
    await failPending(h)
    expect(view.getSnapshot()).toMatchObject({ status: "error" })
    expect(unconfirmed(h.core, view)).toBe(false)
    h.fake.mode = "auto"
    const from = readsOf(h.fake, TASK).length
    await advance(0.1 * INTERVAL - 1)
    expect(readsOf(h.fake, TASK)).toHaveLength(from)
    await advance(1)
    expect(readsOf(h.fake, TASK)).toHaveLength(from + 1)
  })
})

describe("the requirement of an unapplied read makes no loop", () => {
  /** Запити рядка: ключем після відмови й самого вигляду. */
  const rowReads = (h: Harness) =>
    readsOf(h.fake, TASK).filter((r) => isKeys(r) || isCard(r)).length
  const cancel = (card: ViewHandle) => mutationOf(shown(rowOf(card)))!.cancel!()

  /** Миті (від `from`), коли пішли запити, за `forMs` часу кроком `stepMs`. */
  const readTimes = async (
    h: Harness,
    forMs: number,
    stepMs: number,
    answer: () => Promise<void> = async () => {}
  ) => {
    const times: number[] = []
    let was = rowReads(h)
    for (let at = stepMs; at <= forMs; at += stepMs) {
      await advance(stepMs)
      await answer()
      for (; was < rowReads(h); was++) times.push(at)
    }
    return times
  }

  it("two refusals in a row while every read fails: one read of the view per failure pause", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.fake.edit(TASK, K, { title: "theirs" })
    h.fake.mode = "manual"
    // Одне коло: читання без паузи мусить дати зайвий запит, а не вічний цикл.
    const failAll = async () => {
      if (h.fake.pending.length > 0) await failPending(h)
    }
    const from = rowReads(h)
    const first = refused(h, version, FIELDS)
    await settle()
    await failAll()
    await advance(0)
    await failAll()
    await first.settled
    // Ключ і вигляд за вимогою; збій вигляду ставить паузу.
    expect(rowReads(h) - from).toBe(2)
    cancel(card)
    const second = refused(h, version, FIELDS)
    await settle()
    await failAll()
    await advance(0)
    await second.settled
    // Лише ключ: вимога другої відмови чекає паузи.
    expect(rowReads(h) - from).toBe(3)
    expect(await readTimes(h, 40_000, 1_000, failAll)).toEqual([6_000, 18_000])
  })

  it("two refusals in a row while every answer is discarded: one read of the view per discard pause, none past the bound", async () => {
    const h = harness()
    const { card, version } = await abandonFirstEpoch(h)
    h.fake.edit(TASK, K, { title: "theirs" })
    h.fake.epoch = EPOCH
    const from = rowReads(h)
    const first = refused(h, version, FIELDS)
    await settle()
    await advance(0)
    await first.settled
    // Ключ і вигляд за вимогою: дві відкинуті поспіль, пауза 200 мс.
    expect(rowReads(h) - from).toBe(2)
    cancel(card)
    const second = refused(h, version, FIELDS)
    await settle()
    await advance(0)
    await second.settled
    expect(rowReads(h) - from).toBe(3)
    // Пауза подвоюється з кожною відкинутою; восьма закриває сесію.
    expect(await readTimes(h, 40_000, 100)).toEqual([
      200, 1_000, 2_600, 5_800, 12_200,
    ])
    expect(h.inspect.versionEpochs().unavailable).toBe(true)
  })
})

/*
 * За межею відкинутих відповіді рядків відкидаються до нової сесії, а права
 * читаються далі: звуження мусить сховати вже показане значення. Прочитати
 * його знову ця сесія не може, тож запит рядків був би без шансу.
 */
describe("the rights past the discard bound (#1182)", () => {
  const ANY = () => snapshotOf([readRow(S), readRow(T)])
  const LOST = () => snapshotOf([readRow(T)])
  const OWN = () => snapshotOf([readRow(S, { extent: "own" }), readRow(T)])

  /** Показаний рядок і сесія, яку вісім відкинутих проходів завели за межу. */
  const pastBound = async () => {
    const h = setup({ rightsSnapshot: true, objects: [taskR, org] })
    grant(h.fake, ANY())
    seed(h.fake, 1, 1)
    h.fake.epoch = EA
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    h.fake.epoch = EB
    view.refresh()
    await settle()
    h.fake.epoch = EA
    for (let i = 0; i < 4 * DISCARDS_MAX; i++) {
      if (h.inspect.versionEpochs().unavailable) break
      void h.core.revalidate(TASK, { visibleOnly: false })
      await advance(1_000)
    }
    expect(h.inspect.versionEpochs().unavailable).toBe(true)
    // Рядок покинутої епохи позначено застарілим, але значення видно.
    expect(view.getSnapshot().rows).toMatchObject([
      { state: "stale", values: { title: "t1" } },
    ])
    const rows = readsOf(h.fake, TASK).length
    const rights = h.fake.rightsReads.length
    return {
      ...h,
      view,
      rowReads: () => readsOf(h.fake, TASK).length - rows,
      rightsReads: () => h.fake.rightsReads.length - rights,
    }
  }

  const LINES = [{ ref: key(901), qty: 1, lineNumber: 1 }]
  const LINES_VIEW: ViewSpec = {
    kind: "section",
    object: TASK,
    owner: key(1),
    section: "lines",
  }

  /**
   * Сесія зі знімком прав, що бачила обидві епохи; `cross` заводить її за межу
   * записами покинутої епохи, а не читаннями виглядів, тож їхній стан — власний.
   */
  const atBound = async (limits: Partial<CoreLimits> = {}) => {
    const h = setup({ rightsSnapshot: true, objects: [taskR, org], limits })
    grant(h.fake, ANY())
    seed(h.fake, 1, 9)
    const pass = (epoch: string) =>
      h.core.commit(
        (w) =>
          void w.apply(
            TASK,
            { rows: [], absent: [] },
            h.core.readEpoch(),
            epoch
          ),
        h.core.token()
      )
    pass(EA)
    pass(EB)
    h.fake.epoch = EB
    h.core.requestRights()
    await settle()
    const cross = () => {
      for (let i = 0; i < DISCARDS_MAX; i++) pass(EA)
      expect(h.inspect.versionEpochs().unavailable).toBe(true)
    }
    return { ...h, cross }
  }

  it("the lost scope hides the value: one read of the rights, no read of rows", async () => {
    const h = await pastBound()
    grant(h.fake, LOST())
    h.fake.setVisibleScopes([T])
    await advance(INTERVAL)
    expect(h.view.getSnapshot().rows).toHaveLength(0)
    // Рядків у сховищі не лишилось, тож строку інтервалу права більше не мають.
    await advance(2 * INTERVAL)
    expect(h.rightsReads()).toBe(1)
    expect(h.rowReads()).toBe(0)
  })

  it("the scope narrowed within the pair (any to own) hides the value: no read of rows", async () => {
    const h = await pastBound()
    grant(h.fake, OWN())
    await advance(INTERVAL)
    expect(h.view.getSnapshot().rows).toMatchObject([{ state: "hidden" }])
    await advance(2 * INTERVAL)
    expect(h.rightsReads()).toBe(3)
    expect(h.rowReads()).toBe(0)
  })

  it("any to own to any: the hidden value stays hidden", async () => {
    const h = await pastBound()
    grant(h.fake, OWN())
    await advance(INTERVAL)
    expect(h.view.getSnapshot().rows).toMatchObject([{ state: "hidden" }])
    grant(h.fake, ANY())
    await advance(INTERVAL)
    expect(h.core.rights()?.rightsVersion).toBe(h.fake.rightsVersion)
    expect(h.view.getSnapshot().rows).toMatchObject([{ state: "hidden" }])
    await advance(INTERVAL)
    expect(h.view.getSnapshot().rows).toMatchObject([{ state: "hidden" }])
    expect(h.rowReads()).toBe(0)
  })

  // Вигляди показані й `ready`: їх не позначено межею, тож читання спиняє лише
  // таблиця допуску. ТЧ ховає рядки разом із власником.
  it("a shown row and its section: no read on any change of the rights, a new session reads both", async () => {
    const h = await atBound()
    h.fake.setLines(TASK, key(1), "lines", LINES)
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    const section = h.core.view(LINES_VIEW)
    watch(section)
    await settle()
    expect(section.getSnapshot()).toMatchObject({
      status: "ready",
      section: { complete: true, lines: [{ values: { qty: 1 } }] },
    })
    h.cross()
    const from = readsOf(h.fake, TASK).length
    for (const next of [OWN, ANY, OWN, ANY]) {
      grant(h.fake, next())
      await advance(INTERVAL)
      expect(h.core.rights()?.rightsVersion).toBe(h.fake.rightsVersion)
      expect(view.getSnapshot()).toMatchObject({
        status: "ready",
        rows: [{ state: "hidden" }],
      })
      expect(section.getSnapshot()).toMatchObject({
        status: "ready",
        section: { complete: false, lines: [] },
      })
      expect(readsOf(h.fake, TASK)).toHaveLength(from)
    }

    const fresh = createCore({
      subject: "u1",
      sortLanguage: "en-US",
      timezone: "UTC",
      source: createCoreSource(
        () => h.fake.adapter,
        h.fake.index,
        createReadLimiter(4),
        h.fake.server
      ),
      index: h.fake.index,
      rightsSnapshot: true,
    })
    collectCore(fresh, h.fake)
    const again = fresh.view(keysView(1))
    watch(again)
    const lines = fresh.view(LINES_VIEW)
    watch(lines)
    await settle()
    expect(again.getSnapshot().rows).toMatchObject([
      { state: "synced", values: { title: "t1" } },
    ])
    expect(lines.getSnapshot()).toMatchObject({
      status: "ready",
      section: { complete: true, lines: [{ values: { qty: 1 } }] },
    })
    fresh.close("disposed")
  })

  // Завантаження, що вже почалось, мусить дійти кінцевого стану: дає його
  // відкинута відповідь, тож один запит за межею — ціна цього.
  const UNAVAILABLE = {
    status: "error",
    error: { code: "command.unavailable" },
  }

  // Завантажений вигляд за межею сам не читає, тож про потребу нової сесії
  // людині каже повернення на вкладку.
  it("resume() gives a loaded view the error after exactly one read; a second resume() reads nothing", async () => {
    const h = await atBound()
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    h.cross()
    expect(view.getSnapshot().status).toBe("ready")
    const from = readsOf(h.fake, TASK).length
    const rights = h.fake.rightsReads.length
    const back = async () => {
      h.core.suspend()
      await advance(2 * INTERVAL)
      h.core.resume()
      await settle()
    }
    await back()
    expect(readsOf(h.fake, TASK)).toHaveLength(from + 1)
    expect(view.getSnapshot()).toMatchObject(UNAVAILABLE)
    await back()
    expect(readsOf(h.fake, TASK)).toHaveLength(from + 1)
    expect(view.getSnapshot()).toMatchObject(UNAVAILABLE)
    // Друге повернення справді відбулось: права воно прочитало.
    expect(h.fake.rightsReads).toHaveLength(rights + 2)
  })

  it("a first load in its discard pause at the crossing (M8): one read, then the error", async () => {
    const h = await atBound()
    h.fake.epoch = EA
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    expect(h.inspect.versionEpochs().discards).toBe(1)
    expect(view.getSnapshot().status).toBe("loading")
    h.cross()
    const from = readsOf(h.fake, TASK).length
    await advance(3 * INTERVAL)
    expect(readsOf(h.fake, TASK)).toHaveLength(from + 1)
    expect(view.getSnapshot()).toMatchObject(UNAVAILABLE)
  })

  it("a page in its discard pause at the crossing (P2): one read, then the error; the direction is free", async () => {
    const h = await atBound({ windowPage: 3 })
    const view = h.core.view({ kind: "window", object: TASK })
    watch(view)
    await settle()
    expect(view.getSnapshot().rows).toHaveLength(3)
    h.fake.epoch = EA
    view.loadAfter()
    await settle()
    expect(h.inspect.versionEpochs().discards).toBe(1)
    h.cross()
    const from = readsOf(h.fake, TASK).length
    await advance(3 * INTERVAL)
    expect(readsOf(h.fake, TASK)).toHaveLength(from + 1)
    expect(view.getSnapshot()).toMatchObject(UNAVAILABLE)
    // Нова дія користувача читає: зайнятий напрямок її проковтнув би.
    view.loadAfter()
    await settle()
    expect(readsOf(h.fake, TASK)).toHaveLength(from + 2)
  })

  /** Перше завантаження в польоті за межею; `narrow` застосовує знімок прав. */
  const loadingPastBound = async () => {
    const h = await atBound()
    h.fake.hold = () => true
    const view = h.core.view(keysView(1))
    watch(view)
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.cross()
    const from = readsOf(h.fake, TASK).length
    const narrow = async (snapshot: ReturnType<typeof ANY>) => {
      grant(h.fake, snapshot)
      h.core.requestRights()
      await settle()
      expect(h.core.rights()?.rightsVersion).toBe(h.fake.rightsVersion)
    }
    return {
      ...h,
      view,
      narrow,
      reads: () => readsOf(h.fake, TASK).length - from,
    }
  }

  it("a first load superseded by narrowed rights (M6): one read, then the error; later snapshots read nothing", async () => {
    const h = await loadingPastBound()
    await h.narrow(OWN())
    h.fake.hold = undefined
    h.fake.deliverAll()
    await advance(INTERVAL)
    expect(h.reads()).toBe(1)
    expect(h.view.getSnapshot()).toMatchObject(UNAVAILABLE)
    for (const next of [ANY, OWN]) {
      await h.narrow(next())
      await advance(INTERVAL)
    }
    expect(h.reads()).toBe(1)
    expect(h.view.getSnapshot()).toMatchObject(UNAVAILABLE)
  })

  it("two narrowings in a row over one load: one read per superseded flight, none after the error", async () => {
    const h = await loadingPastBound()
    // Обидва знімки заступають той самий політ: наступник у черзі один.
    await h.narrow(OWN())
    await h.narrow(ANY())
    expect(h.reads()).toBe(0)
    h.fake.take(0).answer()
    await settle()
    expect(h.reads()).toBe(1)
    expect(h.view.getSnapshot().status).toBe("loading")
    // Тепер летить наступник: його заступає ще один знімок.
    await h.narrow(OWN())
    expect(h.reads()).toBe(1)
    h.fake.take(0).answer()
    await settle()
    expect(h.reads()).toBe(2)
    h.fake.take(0).answer()
    await settle()
    expect(h.view.getSnapshot()).toMatchObject(UNAVAILABLE)
    await h.narrow(ANY())
    await advance(INTERVAL)
    expect(h.reads()).toBe(2)
    expect(h.fake.pending).toHaveLength(0)
    expect(h.view.getSnapshot()).toMatchObject(UNAVAILABLE)
  })

  it("failing reads of the rights without a requirement: one per interval, the value stays", async () => {
    const h = await pastBound()
    h.fake.rightsError = { code: "command.unavailable" }
    await advance(INTERVAL)
    expect(h.rightsReads()).toBe(1)
    await advance(3 * INTERVAL)
    expect(h.rightsReads()).toBe(4)
    expect(h.rowReads()).toBe(0)
    expect(h.view.getSnapshot().rows).toMatchObject([
      { state: "stale", values: { title: "t1" } },
    ])
  })
})

/*
 * Картка, показана зі сховища, читання на показі не шле, але строк має свій, із
 * миті показу: тримач її рядка може піти чи не читатися (#361).
 */
describe("a card shown from the store has its own due time", () => {
  const ROW = S as Key
  const orgList = { kind: "keys", object: ORG, keys: [ROW] } as const

  /** Список тримає рядок, картка показана зі сховища — без запиту. */
  const shownCard = async () => {
    const h = setup()
    h.fake.insert(ORG, { ref: ROW, name: "old" })
    const list = h.core.view(orgList)
    const offList = list.subscribe(() => {})
    await settle()
    const card = h.core.view({ kind: "card", object: ORG, key: ROW })
    const offCard = card.subscribe(() => {})
    await settle()
    expect(card.getSnapshot().status).toBe("ready")
    expect(h.fake.requests).toEqual([1])
    return { ...h, card, offCard, offList }
  }

  it("#361: the last other holder of the row leaves — the card is read an interval after it was shown", async () => {
    const h = await shownCard()
    h.offList()
    await advance(5_000)
    const version = h.fake.edit(ORG, ROW, { name: "new" })
    await advance(INTERVAL - 5_000 - 1)
    expect(h.fake.requests).toEqual([1])
    await advance(1)
    expect(h.fake.requests).toEqual([1, 1])
    expect(h.card.getSnapshot().rows[0]).toMatchObject({ version })
  })

  it("#361: an invisible holder of the row does not stand for the card", async () => {
    const h = await shownCard()
    h.core.setVisible(orgList, false)
    const version = h.fake.edit(ORG, ROW, { name: "new" })
    await advance(INTERVAL)
    expect(h.fake.requests).toEqual([1, 1])
    expect(h.card.getSnapshot().rows[0]).toMatchObject({ version })
  })

  it("#361: two cards of one row with different include do not wait for each other", async () => {
    // Без лінивих атрибутів: рядка списку картці досить, і на показі вона не
    // читає (інакше строк дало б власне читання).
    const eager = {
      ...task,
      attributes: task.attributes.filter((a) => a.load !== "lazy"),
    }
    const h = setup({ objects: [eager, org] })
    const orgKey = key(10_001)
    h.fake.insert(ORG, { ref: orgKey, name: "o" })
    h.fake.insert(
      TASK,
      taskValues(1, { org: orgKey, status: null, subject: null })
    )
    const off = h.core
      .view({ kind: "full", object: TASK, include: ["org"] })
      .subscribe(() => {})
    await settle()
    const plain = h.core.view(cardView(1))
    const included = h.core.view({
      kind: "card",
      object: TASK,
      key: key(1),
      include: ["org"],
    })
    watch(plain)
    watch(included)
    await settle()
    expect(h.fake.requests).toHaveLength(1)
    off()
    const version = h.fake.edit(TASK, key(1), { title: "new" })
    await advance(INTERVAL)
    expect(plain.getSnapshot().rows[0]).toMatchObject({ version })
    expect(included.getSnapshot().rows[0]).toMatchObject({ version })
  })

  it("a repeated show without a new mount does not put the due time off", async () => {
    const h = await shownCard()
    h.offList()
    await advance(30_000)
    watch(h.card)
    h.offCard()
    watch(h.card)
    await advance(30_000 - 1)
    expect(h.fake.requests).toEqual([1])
    await advance(1)
    expect(h.fake.requests).toEqual([1, 1])
  })

  // Число запитів за два інтервали від миті показу картки. Разом зі списком
  // картка їде тим самим пакетом такту; показана посеред інтервалу — своїм.
  it.each([
    ["at once", 0, [2, 2]],
    ["half an interval later", INTERVAL / 2, [1, 1, 1, 1]],
  ])(
    "a list and a card of the same row shown %s: the requests of two intervals",
    async (_, after, expected) => {
      const h = setup()
      h.fake.insert(ORG, { ref: ROW, name: "old" })
      watch(h.core.view(orgList))
      await settle()
      await advance(after)
      const from = h.fake.requests.length
      watch(h.core.view({ kind: "card", object: ORG, key: ROW }))
      await settle()
      expect(h.fake.requests).toHaveLength(from)
      await advance(2 * INTERVAL)
      // Перший запит списку, до показу картки, у вікно лічби не входить.
      expect(h.fake.requests.slice(from)).toEqual(expected)
    }
  )
})
