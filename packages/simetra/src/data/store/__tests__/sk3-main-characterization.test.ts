import { isDeepStrictEqual } from "node:util"
import { channelTopic, type RightsRow } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { coreInternals, type SyncState, type SyncTarget } from "../core"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type { ViewHandle, ViewSnapshot, ViewSpec } from "../types"
import {
  S,
  TASK,
  key,
  seed,
  isCard,
  isKeys,
  isSection,
  settle,
  setup,
  task,
  watch,
  type CoreHarness,
} from "./core-support"

/*
 * Характеризація `main` для SK-3 (план задача 1): знімки виглядів, число
 * побудов знімка й сповіщень, діагностика `sync()` у місцях, де частина Б
 * переносить свіжість у запис цілі. Поведінка `main` не змінюється, тож до
 * кінця частини В цей файл не міняється. У частині Г змінюються лише блоки
 * «ROW 20» і «ROW 22» — вони описують те, що §5.14 рядків 20 і 22 міняє.
 */

// Число побудов знімка — виклики `shareSnapshot` (одна побудова = один виклик):
// ідентичність знімка їх не рахує, бо `shareSnapshot` повертає попередній.
const built = vi.hoisted(() => ({ count: 0 }))
vi.mock("../snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../snapshot")>()
  return {
    ...actual,
    shareSnapshot: (...args: Parameters<typeof actual.shareSnapshot>) => {
      built.count++
      return actual.shareSnapshot(...args)
    },
  }
})

const USER = "00000000-0000-4000-8000-0000000000a1"
const INTERVAL = 60_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const keysView: ViewSpec = {
  kind: "keys",
  object: TASK,
  keys: [key(1), key(2)],
}
const cardView: ViewSpec = { kind: "card", object: TASK, key: key(1) }
const sectionView: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: key(1),
  section: "lines",
}
const pageView: ViewSpec = { kind: "window", object: TASK }
const LINES = [{ ref: key(901), qty: 1, lineNumber: 1 }]

const write = (
  h: CoreHarness,
  fn: Parameters<CoreHarness["core"]["commit"]>[0]
) => h.core.commit(fn, h.core.token())

const stateOf = (h: CoreHarness, spec: ViewSpec): SyncState | undefined =>
  h.inspect.sync().find((s) => {
    const target = s.target as SyncTarget
    return target.kind === "view" && isDeepStrictEqual(target.spec, spec)
  })
const requirementsOf = (h: CoreHarness, spec: ViewSpec) =>
  stateOf(h, spec)?.requirements.map((r) => r.kind)

/** Те, що знімок показує споживачеві, без посилань на внутрішні структури. */
const shown = (s: ViewSnapshot) => ({
  status: s.status,
  keys: s.rows.map((r) => r.key),
  states: s.rows.map((r) => r.state),
  needsRefresh: s.needsRefresh,
  staleComposition: s.staleComposition,
  hasNewRows: s.hasNewRows,
  section:
    s.section === undefined
      ? undefined
      : {
          complete: s.section.complete,
          ownerState: s.section.ownerState,
          ownerVersionKnown: s.section.ownerVersion !== undefined,
          lines: s.section.lines.length,
        },
  atEnd: s.atEnd,
})

/** Ядро з видимим завантаженим виглядом; годинник — тиктаючий. */
async function loaded(
  spec: ViewSpec,
  options: Parameters<typeof setup>[0] = {},
  lines = false
) {
  const h = setup({
    now: () => Date.now(),
    limits: { revalidateIntervalMs: INTERVAL },
    ...options,
  })
  seed(h.fake, 1, 3)
  if (lines) h.fake.setLines(TASK, key(1), "lines", LINES)
  const handle = h.core.view(spec)
  const watched = watch(handle)
  await settle()
  if (h.fake.mode === "manual") {
    h.fake.deliverAll()
    await settle()
  }
  return { ...h, handle, watched, spec }
}
type Loaded = Awaited<ReturnType<typeof loaded>>

/** Побудови знімка, сповіщення й запити сервера за дію (разом із її хвостом). */
async function counted(h: Loaded, act: () => void | Promise<void>) {
  const builds = built.count
  const notes = h.watched.seen.length
  const requests = h.fake.requests.length
  await act()
  await settle()
  // Знімок будується ліниво: читання після дії показує, чи він залишився
  // «брудним» для наступного читача.
  h.handle.getSnapshot()
  return {
    builds: built.count - builds,
    notes: h.watched.seen.length - notes,
    requests: h.fake.requests.length - requests,
  }
}

const unconfirm = (h: CoreHarness) =>
  write(h, (w) => w.markViews(TASK, { unconfirmedSince: h.core.readEpoch() }))

describe("snapshots of the views at the start of part A", () => {
  it("keys", async () => {
    const h = await loaded(keysView)
    expect(shown(h.handle.getSnapshot())).toEqual({
      status: "ready",
      keys: [key(1), key(2)],
      states: ["synced", "synced"],
      needsRefresh: false,
      staleComposition: undefined,
      hasNewRows: false,
      section: undefined,
      atEnd: undefined,
    })
  })

  it("card", async () => {
    const h = await loaded(cardView)
    expect(shown(h.handle.getSnapshot())).toEqual({
      status: "ready",
      keys: [key(1)],
      states: ["synced"],
      needsRefresh: false,
      staleComposition: undefined,
      hasNewRows: false,
      section: undefined,
      atEnd: undefined,
    })
  })

  it("section", async () => {
    const h = await loaded(sectionView, {}, true)
    expect(shown(h.handle.getSnapshot())).toEqual({
      status: "ready",
      keys: [],
      states: [],
      needsRefresh: false,
      staleComposition: undefined,
      hasNewRows: false,
      section: {
        complete: true,
        // Рядок 22: ТЧ тримає шапку власника, тож її стан відомий.
        ownerState: "synced",
        ownerVersionKnown: true,
        lines: 1,
      },
      atEnd: undefined,
    })
  })

  it("page (window)", async () => {
    const h = await loaded(pageView)
    expect(shown(h.handle.getSnapshot())).toEqual({
      status: "ready",
      keys: [key(1), key(2), key(3)],
      states: ["synced", "synced", "synced"],
      needsRefresh: false,
      staleComposition: undefined,
      hasNewRows: false,
      section: undefined,
      atEnd: true,
    })
  })

  it("a view with the requirement «composition unconfirmed»: stale composition, needsRefresh only while invisible", async () => {
    const h = await loaded(keysView)
    unconfirm(h)
    expect(h.handle.getSnapshot()).toMatchObject({
      staleComposition: true,
      needsRefresh: false,
    })
    h.core.setVisible(keysView, false)
    expect(h.handle.getSnapshot()).toMatchObject({
      staleComposition: true,
      needsRefresh: true,
    })
  })
})

describe("counts of snapshot builds and notifications on main", () => {
  it("suspend() then resume() without a requirement", async () => {
    const h = await loaded(keysView)
    expect({
      suspend: await counted(h, () => h.core.suspend()),
      resume: await counted(h, () => h.core.resume()),
    }).toEqual({
      suspend: { builds: 0, notes: 0, requests: 0 },
      // `resume()` читає вигляд без вимоги: це системне перечитування.
      resume: { builds: 0, notes: 0, requests: 1 },
    })
  })

  it("suspend() then resume() with the requirement «composition unconfirmed»", async () => {
    const h = await loaded(keysView)
    unconfirm(h)
    expect({
      suspend: await counted(h, () => h.core.suspend()),
      resume: await counted(h, () => h.core.resume()),
    }).toEqual({
      // Вимога на прихованій вкладці міняє `needsRefresh`: побудова без сповіщення.
      suspend: { builds: 1, notes: 0, requests: 0 },
      resume: { builds: 2, notes: 2, requests: 1 },
    })
  })

  it("setVisible(false) then setVisible(true) without a requirement", async () => {
    const h = await loaded(keysView)
    expect({
      hide: await counted(h, () => h.core.setVisible(keysView, false)),
      show: await counted(h, () => h.core.setVisible(keysView, true)),
    }).toEqual({
      hide: { builds: 0, notes: 0, requests: 0 },
      show: { builds: 0, notes: 0, requests: 0 },
    })
  })

  it("setVisible(false) then setVisible(true) with the requirement «composition unconfirmed»", async () => {
    const h = await loaded(keysView)
    unconfirm(h)
    expect({
      hide: await counted(h, () => h.core.setVisible(keysView, false)),
      show: await counted(h, () => h.core.setVisible(keysView, true)),
    }).toEqual({
      // Без вимоги склад не підтверджено, тож видимість ревізії не рухає;
      // з вимогою — рухає, а перехід у видимість читає вигляд.
      hide: { builds: 1, notes: 0, requests: 0 },
      show: { builds: 1, notes: 1, requests: 1 },
    })
  })

  describe("a channel", () => {
    const rightsRow: RightsRow = {
      level: "scope",
      levelId: null,
      scope: S,
      container: null,
      object: "task",
      action: "read",
      extent: "any",
      dimensionId: null,
    }
    const channel = channelTopic({
      kind: "changes",
      scopeKindId: SCOPE_KIND_ID,
      scope: S,
      object: task.id,
    })
    async function withSignals() {
      const transport = createFakeSignalTransport()
      const h = setup({
        now: () => Date.now(),
        rightsSnapshot: true,
        signals: transport,
        limits: { revalidateIntervalMs: INTERVAL },
      })
      h.fake.rightsSnapshot = {
        userId: USER,
        scopeSets: [{ scopeKind: SCOPE_KIND_ID, scope: S }],
        rights: [rightsRow],
        members: [],
        dimensionValues: [],
      }
      h.fake.rightsVersion = "1".repeat(64)
      seed(h.fake, 1, 3)
      const handle = h.core.view(keysView)
      const watched = watch(handle)
      await settle()
      return { ...h, handle, watched, spec: keysView, transport }
    }

    it("a break of the connection, then the join of the channel recovering the stream", async () => {
      const h = await withSignals()
      expect({
        break: await counted(h, () =>
          h.transport.fail({ kind: "transport", channel })
        ),
        join: await counted(h, async () => {
          h.transport.join(channel, false)
          await vi.advanceTimersByTimeAsync(5_000)
        }),
      }).toEqual({
        break: { builds: 1, notes: 1, requests: 0 },
        join: { builds: 2, notes: 1, requests: 1 },
      })
    })

    it("a join of the channel without a break: the wave of re-reads", async () => {
      const h = await withSignals()
      expect(
        await counted(h, async () => {
          h.transport.join(channel, false)
          await vi.advanceTimersByTimeAsync(5_000)
        })
      ).toEqual({ builds: 2, notes: 2, requests: 1 })
    })
  })

  it("a failed re-read, then the retry by the failure pause", async () => {
    const h = await loaded(keysView, { mode: "manual" })
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    const failed = await counted(h, () =>
      h.fake.take().fail("command.unavailable")
    )
    const status = h.handle.getSnapshot().status
    const retried = await counted(h, async () => {
      await vi.advanceTimersByTimeAsync(INTERVAL)
      h.fake.deliverAll()
    })
    expect({ failed, status, retried }).toEqual({
      failed: { builds: 1, notes: 1, requests: 0 },
      status: "error",
      retried: { builds: 1, notes: 1, requests: 1 },
    })
  })

  it("a re-read discarded by the epoch of versions", async () => {
    const h = await loaded(keysView, { mode: "manual" })
    for (const epoch of ["a", "b"]) {
      h.fake.epoch = epoch.repeat(64)
      h.handle.refresh()
      await settle()
      h.fake.deliverAll()
      await settle()
    }
    h.handle.refresh()
    await settle()
    expect(
      await counted(h, () => {
        h.fake.epoch = "a".repeat(64)
        h.fake.deliverAll()
      })
    ).toEqual({ builds: 1, notes: 0, requests: 0 })
  })
})

/*
 * `ops.disown` (вхід #360 частини Г): звільнення одного з кількох власників
 * ключа значень не міняє, тож ревізія шапки не рухається й вигляд, що ключ
 * тримає, не перебудовує знімок.
 */
describe("disown of one of several owners of a key", () => {
  it("the card over the key builds no snapshot when the keys view over it is released", async () => {
    const h = await loaded(cardView, { mode: "manual" })
    const list = h.core.view(keysView)
    const watchedList = watch(list)
    await settle()
    h.fake.deliverAll()
    await settle()
    watchedList.unsubscribe()
    expect(
      await counted(h, async () => {
        await vi.advanceTimersByTimeAsync(1_500)
      })
    ).toEqual({
      builds: 0,
      notes: 0,
      requests: 0,
    })
  })
})

/*
 * ROW 20 (§5.14), після частини Г: «ціль відстала від шапки» — збережена
 * вимога. На `main` вона жила в предикаті, а ревізію шапки той тримав зі
 * СТАРТУ спроби: збій чи відкинуте читання знімали вимогу без застосованого
 * завантаження. Тепер вимога стоїть, поки її не зніме осідання з доказом
 * (застосоване завантаження цілі чи чуже читання, після якого ціль повна), або
 * поки її не заберуть разом із ціллю; власний `commit` збою читати вдруге не
 * змушує, а нова зміна шапки — змушує.
 */
describe("ROW 20: the requirement «target behind header» stands until a proof or the release of the target", () => {
  const lists = new WeakMap<Loaded, ViewHandle>()
  /** Зміна шапки, яка лишає ціль неповною за `cardStale` / `sectionStale`. */
  const headerChange: Record<string, (h: Loaded) => Promise<void>> = {
    // Новіше читання списком піднімає версію рядка: ліниве поле картки старе.
    card: async (h) => {
      const list = lists.get(h) ?? h.core.view(keysView)
      if (!lists.has(h)) {
        lists.set(h, list)
        watch(list)
        await settle()
        h.fake.deliverAll()
        await settle()
      }
      h.fake.edit(TASK, key(1), { title: `newer ${h.fake.requests.length}` })
      list.refresh()
      await settle()
      h.fake.take().answer()
    },
    section: (h) => {
      write(h, (w) => w.hide(TASK, [key(1)]))
      return Promise.resolve()
    },
  }
  const target = { card: isCard, section: isSection }
  const specs: Record<string, [ViewSpec, boolean]> = {
    card: [cardView, false],
    section: [sectionView, true],
  }

  const REQUESTS: Record<string, number> = { card: 4, section: 2 }
  const BEHIND = ["target-behind-header"]
  const probe = (h: Loaded) => ({
    requirements: requirementsOf(h, h.spec),
    flights: stateOf(h, h.spec)?.flights.map((f) => f.kind),
    requests: h.fake.requests.length,
  })
  it("ROW 20 section: right after the hide of the owner the requirement stands and nothing flies", async () => {
    const h = await loaded(sectionView, { mode: "manual" }, true)
    expect(probe(h)).toEqual({ requirements: [], flights: [], requests: 1 })
    write(h, (w) => w.hide(TASK, [key(1)]))
    expect(probe(h)).toEqual({
      requirements: BEHIND,
      flights: [],
      requests: 1,
    })
  })

  for (const name of ["card", "section"]) {
    const [spec, lines] = specs[name]!
    const read = target[name as "card"]
    /** Ціль після зміни шапки й збою завантаження (тримач — підписник). */
    const failed = async () => {
      const h = await loaded(spec, { mode: "manual" }, lines)
      await headerChange[name]!(h)
      await settle()
      h.fake.take(read).fail("command.unavailable")
      // Рядок 22: запит ТЧ має ще й частину шапки, її відповідає решта пачки.
      if (lines) h.fake.deliverAll()
      await settle()
      return h
    }

    it(`ROW 20 ${name}: the failure of the load keeps the requirement, and the failure itself starts no read`, async () => {
      const h = await loaded(spec, { mode: "manual" }, lines)
      await headerChange[name]!(h)
      await settle()
      const flying = probe(h)
      h.fake.take(read).fail("command.unavailable")
      // Рядок 22: запит ТЧ має ще й частину шапки, її відповідає решта пачки.
      if (lines) h.fake.deliverAll()
      await settle()
      expect({
        flying,
        failed: probe(h),
        status: h.handle.getSnapshot().status,
      }).toEqual({
        flying: {
          requirements: BEHIND,
          flights: ["load"],
          requests: REQUESTS[name],
        },
        failed: {
          requirements: BEHIND,
          flights: [],
          requests: REQUESTS[name],
        },
        status: "error",
      })
    })

    it(`ROW 20 ${name}: the load discarded by the epoch of versions keeps the requirement`, async () => {
      const h = await loaded(spec, { mode: "manual" }, lines)
      await headerChange[name]!(h)
      await settle()
      const flying = probe(h)
      // Епоха EA покинута: відповідь спроби, що летить, відкидається й чекає
      // повтору після паузи (політом пауза не є).
      const abandon = (epoch: string) =>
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
      abandon("a".repeat(64))
      abandon("b".repeat(64))
      h.fake.epoch = "a".repeat(64)
      h.fake.take(read).answer()
      // Рядок 22: запит ТЧ має ще й частину шапки, її відповідає решта пачки.
      if (lines) h.fake.deliverAll()
      await settle()
      expect({ flying, discarded: probe(h) }).toEqual({
        flying: {
          requirements: BEHIND,
          flights: ["load"],
          requests: REQUESTS[name],
        },
        discarded: {
          requirements: BEHIND,
          flights: [],
          requests: REQUESTS[name],
        },
      })
    })

    it(`ROW 20 ${name}: a new change of the header after the failure reads the target again, and the applied load lifts the requirement`, async () => {
      const h = await failed()
      await headerChange[name]!(h)
      await settle()
      const again = probe(h)
      h.fake.take(read).answer()
      // Рядок 22: запит ТЧ має ще й частину шапки, її відповідає решта пачки.
      if (lines) h.fake.deliverAll()
      await settle()
      expect({ again, lifted: probe(h) }).toEqual({
        again: {
          requirements: BEHIND,
          flights: ["load"],
          requests: REQUESTS[name] + (name === "card" ? 2 : 1),
        },
        lifted: {
          requirements: [],
          flights: [],
          requests: REQUESTS[name] + (name === "card" ? 2 : 1),
        },
      })
    })

    it(`ROW 20 ${name}: the release of the holder keeps the requirement until the target goes with it`, async () => {
      const h = await failed()
      h.watched.unsubscribe()
      await vi.advanceTimersByTimeAsync(500)
      const held = probe(h)
      await vi.advanceTimersByTimeAsync(1_000)
      expect({ held, released: stateOf(h, spec) }).toEqual({
        held: {
          requirements: BEHIND,
          flights: [],
          requests: REQUESTS[name],
        },
        released: undefined,
      })
    })

    it(`ROW 20 ${name}: the purge of the owner key keeps the requirement and reads nothing`, async () => {
      const h = await failed()
      write(h, (w) => w.purge(TASK, { keys: [key(1)] }))
      await settle()
      expect(probe(h)).toEqual({
        requirements: BEHIND,
        flights: [],
        requests: REQUESTS[name],
      })
    })
  }

  it("ROW 20 card: the system re-read does not lift the requirement, the load applied after it does", async () => {
    const h = await loaded(cardView, { mode: "manual" })
    await headerChange.card!(h)
    await settle()
    const load = h.fake.take(isCard)
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    h.fake.take(isKeys).answer()
    await settle()
    const rereadApplied = probe(h)
    load.answer()
    await settle()
    expect({ rereadApplied, lifted: probe(h).requirements }).toEqual({
      rereadApplied: {
        requirements: BEHIND,
        flights: ["load"],
        requests: REQUESTS.card! + 1,
      },
      lifted: [],
    })
  })

  it("ROW 20 card: a target made complete by the read of another view needs no read of its own", async () => {
    // Картку без слухача тримає лише `preload`: вимога стоїть без читання (рядок 17).
    const h = await loaded(cardView, { mode: "manual" })
    h.watched.unsubscribe()
    await headerChange.card!(h)
    await settle()
    const before = {
      requirements: requirementsOf(h, cardView),
      requests: h.fake.requests.length,
    }
    // Те саме читання картки іншим виглядом (з `include`) робить ціль повною.
    watch(h.core.view({ ...cardView, include: ["org"] }))
    await settle()
    h.fake.take(isCard).answer()
    await settle()
    expect({
      before,
      after: {
        requirements: requirementsOf(h, cardView),
        requests: h.fake.requests.length,
      },
    }).toEqual({
      before: { requirements: BEHIND, requests: before.requests },
      after: { requirements: [], requests: before.requests + 1 },
    })
  })
})

/*
 * ROW 22 (§5.14): ТЧ над власником `removed`. ТЧ — тримачка шапки: вимога «шапка
 * власника» стоїть у її записі, завантаження читає шапку в пачці з рядками, і
 * пачку судить правило сховища рядків (Р-SK3-12).
 */
describe("ROW 22: a section over an owner marked removed holds the header and reads it", () => {
  /** Власника тримає ще й вигляд-ключ: шапка в сховищі, а потім `removed`. */
  async function removedOwner() {
    const h = await loaded(sectionView, { mode: "manual" }, true)
    watch(h.core.view(keysView))
    await settle()
    h.fake.deliverAll()
    await settle()
    const before = h.fake.requests.length
    const { epochs } = coreInternals(h.core)
    write(h, (w) =>
      w.apply(TASK, { rows: [], absent: [key(1)] }, epochs.next(), null)
    )
    await settle()
    return { h, before }
  }

  it("ROW 22 section: the requirement stands, the load reads the header with the rows, the server returns the owner and the requirement is lifted", async () => {
    const { h, before } = await removedOwner()
    expect({
      requirements: requirementsOf(h, sectionView),
      flights: stateOf(h, sectionView)?.flights.map((f) => f.kind),
      requests: h.fake.requests.length - before,
      parts: h.fake.requestParts.at(-1)?.length,
      owner: h.handle.getSnapshot().section?.ownerState,
    }).toEqual({
      requirements: ["owner-header"],
      flights: ["load"],
      requests: 1,
      // Шапка — частина тієї самої пачки, що й рядки ТЧ (рядок 22).
      parts: 2,
      owner: "removed",
    })
    h.fake.deliverAll()
    await settle()
    expect({
      requirements: requirementsOf(h, sectionView),
      requests: h.fake.requests.length - before,
      snapshot: shown(h.handle.getSnapshot()),
    }).toEqual({
      requirements: [],
      requests: 1,
      snapshot: {
        status: "ready",
        keys: [],
        states: [],
        needsRefresh: false,
        staleComposition: undefined,
        hasNewRows: false,
        section: {
          complete: true,
          ownerState: "synced",
          ownerVersionKnown: true,
          lines: 1,
        },
        atEnd: undefined,
      },
    })
  })

  it("ROW 22 section: no owner on the server — the mark is confirmed, the requirement is lifted, the section stays removed and nothing is asked again", async () => {
    const { h, before } = await removedOwner()
    h.fake.setVisibleScopes([])
    h.fake.deliverAll()
    await settle()
    await vi.advanceTimersByTimeAsync(1_000)
    expect({
      requirements: requirementsOf(h, sectionView),
      requests: h.fake.requests.length - before,
      owner: h.handle.getSnapshot().section?.ownerState,
      lines: h.handle.getSnapshot().section?.lines.length,
    }).toEqual({
      requirements: [],
      requests: 1,
      owner: "removed",
      lines: 0,
    })
  })

  it("ROW 22 section: the interval re-read of the keys view after the lifted requirement costs the same two requests as on main", async () => {
    const { h } = await removedOwner()
    h.fake.deliverAll()
    await settle()
    const before = h.fake.requests.length
    await vi.advanceTimersByTimeAsync(INTERVAL * 2)
    for (let round = 0; round < 3; round++) {
      h.fake.deliverAll()
      await settle()
    }
    expect({
      requirements: requirementsOf(h, sectionView),
      requests: h.fake.requests.length - before,
      snapshot: shown(h.handle.getSnapshot()).section,
    }).toEqual({
      requests: 2,
      requirements: [],
      snapshot: {
        complete: true,
        ownerState: "synced",
        ownerVersionKnown: true,
        lines: 1,
      },
    })
  })
})
