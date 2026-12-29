import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  frozenValues,
  channelTopic,
  type CatalogEntry,
  type RightsSnapshot,
} from "simetra/model"
import type { ServerPort } from "../source"
import {
  SCOPE_KIND_ID,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { coreInternals, type CoreSession } from "../core"
import { pairId } from "../epoch"
import { answerOf, type CanAnswer, type CanOptions } from "../rights"
import { DISCARDS_MAX } from "../session"
import { MIN_VERSION_RETRIES } from "../sync/retry-budget"
import type { FakeSource } from "../testing/fake-source"
import {
  createFakeSignalTransport,
  type FakeSignalTransport,
} from "../testing/fake-signal-transport"
import type { CoreLimits, ServerRow, Values, ViewSpec } from "../types"
import {
  ORG,
  S,
  TASK,
  isPage,
  isSection,
  key,
  keysOf,
  org,
  readsOf,
  seed,
  settle,
  setup,
  takeSection,
  task,
  taskValues,
  watch,
  isValued,
  writeInto,
  unconfirmed,
} from "./core-support"
import { withoutRows } from "./overlay-harness"
import {
  T,
  USER,
  grant,
  orgRoot,
  readRow,
  scopes,
  snapshotOf,
  taskR,
} from "./rights-support"

/*
 * Правило втрати доступу й звуження на заміні знімка прав (`docs/architecture/client-data.md`
 * «Сховища, власність рядка й версія», «Втрата доступу»): прохід пар сховища, бар'єр
 * знімка як віртуальний надгробок пари в `Epochs`, звуження, перший
 * знімок і зміна користувача.
 */

const OTHER_USER = "00000000-0000-4000-8000-0000000000a2"
const CONTAINER = "00000000-0000-4000-8000-0000000000c1"

const orgR: CatalogEntry = { ...org, rights: catalogRights() }

// Епохи версій фейкового сервера: перемикання A → B, далі відповіді A
// відкидаються.
const EA = "a".repeat(64)
const EB = "b".repeat(64)

const BOTH = () => snapshotOf([readRow(S), readRow(T)])
const ONLY_T = () => snapshotOf([readRow(T)])
/** Ширше лише для організацій: зріз фактів задачі той самий. */
const ORG_WIDER = () =>
  snapshotOf([readRow(S), readRow(T), readRow(S, { object: "organization" })])
/** Обсяг `any` → `own` у скоупі S: пара лишається дозволеною. */
const ONLY_T_PLUS_OWN = () =>
  snapshotOf([readRow(S, { extent: "own" }), readRow(T)])

function harness(options: Parameters<typeof setup>[0] = {}) {
  const h = setup({ rightsSnapshot: true, objects: [taskR, org], ...options })
  grant(h.fake, BOTH())
  return h
}

const card = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})
const section = (n: number): ViewSpec => ({
  kind: "section",
  object: TASK,
  owner: key(n),
  section: "lines",
})
const keys = (...ns: number[]): ViewSpec => ({
  kind: "keys",
  object: TASK,
  keys: ns.map(key),
})
const lines = [{ ref: key(901), qty: 1, lineNumber: 1 }]

const rowsOf = (core: CoreSession) =>
  coreInternals(core).objects.get(TASK)!.rows
const linesOf = (core: CoreSession, n: number) =>
  coreInternals(core).objects.get(TASK)!.sections.get(key(n), "lines")

/** Reads of the fake that asked for the key (by keys, card or section owner). */
const readsOfKey = (fake: FakeSource, n: number) =>
  readsOf(fake, TASK).filter(
    (r) =>
      keysOf(r.query).includes(key(n)) ||
      (r.query !== undefined && "id" in r.query && r.query.id === key(n)) ||
      (r.query !== undefined && "owner" in r.query && r.query.owner === key(n))
  )

/** The answer layer over the internal answer of the core. */
const canOf = (
  core: CoreSession,
  action: string,
  object: string,
  options?: CanOptions
): CanAnswer => answerOf(core.can(action, object, options))

/** Applies the first snapshot (a packet of its own) and lets it settle. */
async function firstSnapshot(core: CoreSession) {
  core.requestRights()
  await settle()
  expect(core.rights()).toBeDefined()
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("the pass on a snapshot replacement", () => {
  it("purges a pair of the first snapshot that the store held before it", async () => {
    const { core, fake } = harness()
    // Перший пакет без знімка: рядки пари вже в сховищі, коли знімок прийде.
    fake.rightsError = { code: "command.unavailable" }
    seed(fake, 1, 1)
    const handle = core.view(card(1))
    watch(handle)
    await settle()
    expect(handle.getSnapshot().rows).toHaveLength(1)
    expect(core.rights()).toBeUndefined()
    fake.rightsError = undefined
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
    expect(handle.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
      rows: [],
    })
  })

  it("purges a pair granted, read and then revoked between two snapshots", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2, { org: T }))
    const one = core.view(card(1))
    const two = core.view(card(2))
    watch(one)
    watch(two)
    await settle()
    expect(rowsOf(core).get(key(1))).toBeDefined()
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(one.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
    })
    // Пара, що лишилась дозволеною, не страждає.
    expect(two.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(2) }],
    })
  })

  it("reaches every holder of the pair: a window page, an include target, a card and its pending mutation", async () => {
    const { core, fake, inspect } = harness({
      objects: [task, orgR],
      // Запис висить: мутація картки лишається `pending`, поки її не стерто.
      server: (fake) => ({ ...fake.server, run: () => new Promise(() => {}) }),
    })
    grant(
      fake,
      snapshotOf([
        readRow(S, { object: "organization" }),
        readRow(T, { object: "organization" }),
      ])
    )
    fake.insert(ORG, { ref: S })
    fake.insert(ORG, { ref: T })
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2, { org: T }))
    const window = core.view({ kind: "window", object: ORG })
    const list = core.view({ kind: "full", object: TASK, include: ["org"] })
    const owner = core.view({ kind: "card", object: ORG, key: S })
    watch(window)
    watch(list)
    watch(owner)
    await settle()
    const row = owner.getSnapshot().rows[0]!
    core.update(
      ORG,
      S,
      {},
      { expectedVersion: !isValued(row) ? 0 : row.version }
    )
    expect(inspect.mutations()).toMatchObject([{ key: S, erased: false }])
    expect(list.getSnapshot().rows[0]).toMatchObject({
      refs: { org: { key: S } },
    })
    const listPages = readsOf(fake, TASK).filter(isPage).length
    const listReads = readsOf(fake, TASK).length
    grant(fake, snapshotOf([readRow(T, { object: "organization" })]))
    // Права змінились лише на організаціях.
    fake.setObjectScopes(ORG, [T])
    core.requestRights()
    await settle()
    expect(coreInternals(core).objects.get(ORG)!.rows.get(S)).toBeUndefined()
    expect(window.getSnapshot().rows.map((r) => r.key)).toEqual([T])
    // Слот цілі показує причину без значень.
    expect(list.getSnapshot().rows[0]).toMatchObject({ refs: { org: null } })
    expect(list.getSnapshot().rows[1]).toMatchObject({
      refs: { org: { key: T } },
    })
    // Звужений об'єкт (зріз фактів організацій змінився) ховає й ціль T, що
    // лишилась дозволеною, тож батька перечитано раз.
    expect(readsOf(fake, TASK).filter(isPage)).toHaveLength(listPages + 1)
    // Хвоста ключів задачі немає: сховано лише організацію.
    expect(readsOf(fake, TASK)).toHaveLength(listReads + 1)
    expect(owner.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
    })
    expect(inspect.mutations()).toMatchObject([{ key: S, erased: true }])
  })

  it("purges a row held only as an include target of another object's view", async () => {
    const { core, fake, inspect } = harness({ objects: [task, orgR] })
    grant(
      fake,
      snapshotOf([
        readRow(S, { object: "organization" }),
        readRow(T, { object: "organization" }),
      ])
    )
    fake.insert(ORG, { ref: S })
    seed(fake, 1, 1)
    const list = core.view({ kind: "full", object: TASK, include: ["org"] })
    watch(list)
    await settle()
    // Рядок організації тримає лише ціль `include` чужого вигляду.
    expect(inspect.owners(ORG, S)).toBe(1)
    const listReads = readsOf(fake, TASK).length
    grant(fake, snapshotOf([readRow(T, { object: "organization" })]))
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(coreInternals(core).objects.get(ORG)!.rows.get(S)).toBeUndefined()
    expect(list.getSnapshot().rows[0]).toMatchObject({ refs: { org: null } })
    expect(readsOf(fake, TASK)).toHaveLength(listReads)
  })

  it("drops lines of an owner without a header when the object lost a read tuple", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    watch(core.view(section(1)))
    await settle()
    // Рядок 22: ТЧ тримає шапку власника, тож скоуп рядків відомий.
    expect(linesOf(core, 1)?.scope).toBe(S)
    // Пари власника в сховищі немає: судити нема за чим, тож рядки прибрано.
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
  })

  it("drops lines of an owner without a header stored before a first snapshot that denies a pair", async () => {
    const { core, fake } = harness({ mode: "manual" })
    // Перший пакет без знімка: рядки ТЧ без шапки вже в сховищі, коли знімок
    // прийде; порівняти його нема з чим, тож він судиться проти «дозволено все».
    fake.rightsError = { code: "command.unavailable" }
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    watch(core.view(section(1)))
    await settle()
    fake.deliverAll()
    await settle()
    expect(core.rights()).toBeUndefined()
    // Рядок 22: ТЧ тримає шапку власника, тож скоуп рядків відомий.
    expect(linesOf(core, 1)?.scope).toBe(S)
    fake.rightsError = undefined
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    // Перечитування першого знімка ще в польоті: рядки прибрало саме правило заміни.
    expect(core.rights()?.snapshot).toEqual(ONLY_T())
    expect(linesOf(core, 1)).toBeUndefined()
  })

  it("drops lines of an owner without a header on a replacement that lost nothing, and the re-read of the allowed pair shows them", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    // Рядок 22: ТЧ тримає шапку власника, тож скоуп рядків відомий.
    expect(linesOf(core, 1)?.scope).toBe(S)
    const reads = fake.log.filter(isSection).length
    // Рядок 22 (рішення про R12): скоуп власника відомий (шапку тримає ТЧ) і пара дозволена,
    // тож заміна нічого не прибирає й ТЧ не перечитується. Заміна змінює лише
    // факти іншого об'єкта: зміна зрізу задачі сама ховає й перечитує
    // (зріз фактів прав об'єкта).
    grant(fake, ORG_WIDER())
    core.requestRights()
    await settle()
    expect(fake.log.filter(isSection)).toHaveLength(reads)
    expect(linesOf(core, 1)?.lines).toHaveLength(1)
    expect(owned.getSnapshot().section?.lines).toHaveLength(1)
  })

  it("an unmounted section view whose lines the replacement dropped re-reads them on remount", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const handle = core.view(section(1))
    const first = watch(handle)
    await settle()
    // Рядок 22: ТЧ тримає шапку власника, тож скоуп рядків відомий.
    expect(linesOf(core, 1)?.scope).toBe(S)
    // Вигляд живий (gcTime), але без слухача: перечитування заміни його
    // не бере.
    first.unsubscribe()
    await settle()
    // Лише факти іншого об'єкта.
    grant(fake, ORG_WIDER())
    core.requestRights()
    await settle()
    // Рядок 22 (рішення про R12): скоуп відомий і дозволений, заміна рядків не прибрала.
    expect(linesOf(core, 1)?.lines).toHaveLength(1)
    const reads = fake.log.filter(isSection).length
    watch(core.view(section(1)))
    await settle()
    expect(fake.log.filter(isSection)).toHaveLength(reads)
    expect(linesOf(core, 1)?.lines).toHaveLength(1)
  })

  // Рядки без шапки, які вже в сховищі, прибирає прохід (`the known lift drops
  // stored lines of an unknown owner scope …`); тут — вхід для них.
  it("takes no lines of a denied pair from a lagging replica, nor after the same snapshot again", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    // Репліка, що відстає в правах, і далі віддає ТЧ і шапку забороненої пари:
    // шапку сховище відкидає, а пару рядків каже лише сама відповідь.
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    expect(fake.pending.length).toBeGreaterThan(0)
    fake.deliverAll()
    await settle()
    expect(fake.pending).toEqual([])
    expect(linesOf(core, 1)).toBeUndefined()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
    // Той самий заборонний знімок ще раз.
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
  })

  it("drops the tabular section lines of a purged owner (client-data.md «Сховища, власність рядка й версія»)", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const header = core.view(card(1))
    const owned = core.view(section(1))
    watch(header)
    watch(owned)
    await settle()
    expect(linesOf(core, 1)?.lines).toHaveLength(1)
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
    expect(owned.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
    })
  })

  it("drops lines of a known owner scope whose header the store no longer holds", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const header = watch(core.view(card(1)))
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    expect(linesOf(core, 1)?.scope).toBe(S)
    // Картку закрито й звільнено: шапки в сховищі немає, а рядки ТЧ тримає
    // вигляд ТЧ зі скоупом шапки на мить запису. Пару тримають лише вони, тож
    // прибирає їх лише `purge` пари в ТЧ — ні `clearOwner` прибраних шапок,
    // ні правило рядків без відомого скоупу.
    header.unsubscribe()
    vi.advanceTimersByTime(2_000)
    await settle()
    // Рядок 22: шапку власника тримає вигляд ТЧ, тож її рядок лишається.
    expect(rowsOf(core).get(key(1))).toBeDefined()
    expect(linesOf(core, 1)?.scope).toBe(S)
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
    expect(owned.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
    })
  })

  it("keeps a pair held by a container right only, and purges it when that goes too", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    const handle = core.view(card(1))
    watch(handle)
    await settle()
    grant(
      fake,
      snapshotOf([
        readRow(S, { level: "container", container: CONTAINER }),
        readRow(T),
      ])
    )
    core.requestRights()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "ready" })
    expect(rowsOf(core).get(key(1))).toBeDefined()
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ status: "purged" })
  })

  it("does not judge an object without a rights contract", async () => {
    const { core, fake } = harness({ objects: [task, org] })
    seed(fake, 1, 1)
    const handle = core.view(card(1))
    watch(handle)
    await settle()
    grant(fake, snapshotOf([]))
    core.requestRights()
    await settle()
    expect(handle.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(1) }],
    })
  })

  it("makes no request and no write for a replacement without changes", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    const { seen } = watch(handle)
    await settle()
    const requests = fake.requests.length
    const commit = vi.spyOn(coreInternals(core).ops, "sweep")
    seen.length = 0
    // Той самий вміст, інша версія: знімок замінено, а правила нічого не дають.
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    expect(core.rights()?.rightsVersion).toBe(fake.rightsVersion)
    expect(fake.requests.length).toBe(requests + 1)
    expect(commit).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)
  })

  it("purges every denied pair of one replacement in one commit and one notification", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2, { org: T }))
    const handle = core.view(keys(1, 2))
    const { seen } = watch(handle)
    await settle()
    const commit = vi.spyOn(coreInternals(core).ops, "sweep")
    seen.length = 0
    grant(fake, snapshotOf([]))
    fake.setVisibleScopes([])
    core.requestRights()
    await settle()
    expect(commit).toHaveBeenCalledOnce()
    expect(seen.filter((s) => s.rows.length === 0)).toHaveLength(1)
    expect(seen[0]!.rows).toEqual([])
  })

  it("applies two snapshots in a row, each with its own rule", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2, { org: T }))
    const one = core.view(card(1))
    const two = core.view(card(2))
    watch(one)
    watch(two)
    await settle()
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    grant(fake, snapshotOf([]))
    fake.setVisibleScopes([])
    core.requestRights()
    await settle()
    expect(one.getSnapshot().status).toBe("purged")
    expect(two.getSnapshot().status).toBe("purged")
  })
})

describe("the snapshot barrier", () => {
  it("writes neither the header nor the lines of a pair read before the snapshot that denies it", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    // Обидва читання стартують в одну епоху, до відправки знімка; пари в
    // сховищі на заміні немає — прибирати проходу нічого.
    const header = core.view(card(1))
    const owned = core.view(section(1))
    watch(header)
    watch(owned)
    await settle()
    // Рядок 22: запит ТЧ — дві частини (рядки й шапка), картка — одна.
    expect(fake.pending).toHaveLength(3)
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    expect(core.rights()?.snapshot).toEqual(ONLY_T())
    fake.deliverAll()
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
    expect(linesOf(core, 1)).toBeUndefined()
    expect(header.getSnapshot().rows).toEqual([])
  })

  it("judges lines of an owner that moved after its stored header as lines without a header, and re-reads them after the snapshot", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const header = core.view(card(1))
    watch(header)
    await settle()
    fake.deliverAll()
    await settle()
    expect(rowsOf(core).get(key(1))?.scope).toBe(S)
    // Власник переїхав у T; шапка в сховищі лишилась старшою, у S.
    fake.edit(TASK, key(1), { org: T })
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    const reads = fake.log.filter(isSection).length
    // Рядок 22: запит ТЧ — дві частини (рядки й шапка).
    expect(fake.pending).toHaveLength(2)
    // ТЧ стартувала до знімка, що забороняє T: її версія власника — у T.
    grant(fake, snapshotOf([readRow(S)]))
    core.requestRights()
    await settle()
    fake.deliverAll()
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
    expect(owned.getSnapshot().section?.lines ?? []).toEqual([])
    // Відкинута бар'єром ТЧ не рухає `sectionRead`, і змонтований вигляд
    // читає її ще раз, уже після знімка.
    expect(
      coreInternals(core).registry.find(section(1))?.targetState.sectionRead
    ).toBeUndefined()
    expect(fake.log.filter(isSection)).toHaveLength(reads + 1)
  })

  // Бар'єр читає всі змонтовані ТЧ власника (R12), і ту, чиє перше завантаження
  // збійнуло. Системного перечитування за строком вона не має, тож після паузи
  // відкинутих її читає те саме завантаження (M7).
  it("a section whose first load failed and whose re-read behind the barrier is discarded is loaded after the pause", async () => {
    const extras = {
      ...taskR.tabularSections[0]!,
      id: "00000000-0000-4000-8000-000000000198",
      name: "extras",
      table: { schema: "public", name: "task_extras" },
    }
    const { core, fake, inspect } = harness({
      mode: "manual",
      objects: [
        { ...taskR, tabularSections: [...taskR.tabularSections, extras] },
        org,
      ],
    })
    const answerAll = async () => {
      await settle()
      fake.deliverAll()
      await settle()
    }
    fake.epoch = EA
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    await firstSnapshot(core)
    // Перемикання A → B: далі відповіді A відкидаються.
    const header = core.view(card(1))
    watch(header)
    await answerAll()
    fake.epoch = EB
    header.refresh()
    await answerAll()
    expect(inspect.versionEpochs().current).toBe(EB)
    // Сусідня ТЧ перечитується: старт — до зміни шапки й до нового знімка.
    const sibling = core.view({ ...section(1), section: "extras" } as ViewSpec)
    watch(sibling)
    await answerAll()
    sibling.refresh()
    await settle()
    const late = fake.take(isSection)
    fake.edit(TASK, key(1), { title: "moved on" })
    header.refresh()
    await answerAll()
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    fake.take(isSection).fail("command.internal")
    await answerAll()
    // Читання за зміною шапки (M4) теж збійнуло: далі його повторює лише нова
    // зміна шапки, тож відповідь сусідньої ТЧ його не запускає.
    fake.edit(TASK, key(1), { title: "moved on again" })
    header.refresh()
    await settle()
    fake.take((read) => !isSection(read)).answer()
    await settle()
    fake.take(isSection).fail("command.internal")
    await answerAll()
    const target = coreInternals(core).registry.find(section(1))!
    expect(target).toMatchObject({ loaded: false, status: "error" })
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    const sites: string[] = []
    inspect.watchAttempts((event) => {
      if (event.phase === "started" && event.target.id === target.targetId)
        sites.push(event.site)
    })
    late.answer(late.issuedAt)
    await settle()
    expect(sites).toEqual(["R12"])
    fake.epoch = EA
    await answerAll()
    expect(inspect.versionEpochs().discards).toBe(1)
    expect(target.loaded).toBe(false)
    fake.epoch = EB
    vi.advanceTimersByTime(99)
    await settle()
    expect(sites).toEqual(["R12"])
    vi.advanceTimersByTime(1)
    await answerAll()
    expect(sites).toEqual(["R12", "M7"])
    expect(owned.getSnapshot()).toMatchObject({ status: "ready" })
    expect(owned.getSnapshot().section?.lines).toHaveLength(1)
  })

  it("judges lines of another version epoch than the stored header as lines without a header", async () => {
    const { core, fake } = harness({ mode: "manual" })
    fake.epoch = "a".repeat(64)
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    // Власник побував у T і повернувся в S: шапка в сховищі — новіша версія, у S.
    fake.edit(TASK, key(1), { org: T })
    const inT = fake.clock
    fake.edit(TASK, key(1), { org: S })
    const header = core.view(card(1))
    watch(header)
    await settle()
    fake.deliverAll()
    await settle()
    expect(rowsOf(core).get(key(1))?.scope).toBe(S)
    // Інша база (епоха версій): версія власника ТЧ з неї не впорядкована з
    // версією шапки, тож шапка скоупу власника не підтверджує.
    fake.epoch = "b".repeat(64)
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    grant(fake, snapshotOf([readRow(S)]))
    core.requestRights()
    await settle()
    // Рядок 22: запит ТЧ — дві частини (рядки й шапка), відповідь пізня в обох.
    const read = fake.take()
    const head = fake.take()
    read.answer(inT)
    head.answer(inT)
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
  })

  it("judges lines older than the stored header as lines without a header: the owner may have moved since their version", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    // ТЧ стартує, коли власник ще в S.
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    const read = fake.take()
    // Власник переїхав у T, і новіша шапка вже в сховищі.
    fake.edit(TASK, key(1), { org: T })
    const header = core.view(card(1))
    watch(header)
    await settle()
    fake.deliverAll()
    await settle()
    expect(rowsOf(core).get(key(1))?.scope).toBe(T)
    // Знімок забороняє S уже після старту ТЧ.
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    // Відповідь на мить старту: рядки версії власника, коли він був у S.
    read.answer(read.issuedAt)
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
  })

  it("shows lines judged without a known owner scope once their re-read lands, when the pair is allowed", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    const read = fake.take()
    // Власник лишився в S, але його версія зросла: шапка в сховищі — іншої
    // версії, ніж рядки відповіді, тож скоуп власника для них невідомий.
    fake.edit(TASK, key(1), { title: "moved on" })
    const header = core.view(card(1))
    watch(header)
    await settle()
    fake.deliverAll()
    await settle()
    // Знімок, що пару дозволяє, застосовано після старту ТЧ: бар'єр
    // відкидає рядки без відомого скоупу з того читання.
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    read.answer(read.issuedAt)
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
    // Бар'єр не тримає їх завжди: перечитування після знімка їх показує.
    fake.deliverAll()
    await settle()
    expect(linesOf(core, 1)?.scope).toBe(S)
    expect(owned.getSnapshot().section?.lines).toHaveLength(1)
  })

  // Рядок 20 звіту вердикту: заборона діє за будь-якого віку читання.
  it("refuses a read of the pair that started after the snapshot was applied", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    // Рядок віддала репліка, що відстає в правах: сервер після транзакції знімка
    // його вже не показав би.
    const header = core.view(card(1))
    watch(header)
    await settle()
    expect(fake.pending).toHaveLength(1)
    fake.deliverAll()
    await settle()
    expect(header.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    expect(rowsOf(core).get(key(1))).toBeUndefined()
    expect(fake.pending).toEqual([])
  })

  it("re-reads once the lines of an owner without a header that the barrier dropped from the first packet (row 22: a replica answers the header part with no row, R12 decision)", async () => {
    const { core, fake } = harness({ mode: "manual" })
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    // Та сама транзакція, що й `rights`, але бар'єр запиту не знає: ТЧ без
    // шапки (репліка не повертає рядка шапки) відкинуто, і вигляд читає її ще
    // раз — уже після знімка.
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    takeSection(fake, isSection).answer(0)
    await settle()
    fake.deliverAll()
    await settle()
    expect(fake.log.filter(isSection)).toHaveLength(2)
    expect(linesOf(core, 1)?.lines).toHaveLength(1)
  })

  // Рядок 22 (рішення про R12): секція, що тримає шапку, має відомий скоуп, тож
  // бар'єр її не відкидає; єдиний обмін читає рядки зі стартом не раніше
  // бар'єра (пачка з шапкою), і значення сервера лишається на екрані.
  it("row 22: a section that holds the header is not dropped by the barrier; its one exchange reads the lines from a start not earlier than the barrier", async () => {
    const { core, fake } = harness({ mode: "manual" })
    grant(fake, snapshotOf([readRow(S, { extent: "any" }), readRow(T)]))
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    fake.deliverAll()
    await settle()
    expect(linesOf(core, 1)?.scope).toBe(S)
    const reads = fake.log.filter(isSection).length
    // Рядки змінились на сервері; новий знімок звужує об'єкт (пара T втрачена),
    // а пара власника S лишається (обсяг `any` → `own`): ТЧ перечитує прохід
    // звуження, після бар'єра.
    const edited = [{ ref: key(902), qty: 5, lineNumber: 1 }]
    fake.setLines(TASK, key(1), "lines", edited)
    grant(fake, snapshotOf([readRow(S, { extent: "own" }), readRow(T)]))
    core.requestRights()
    await settle()
    // Мить бар'єра: знімок прав уже відповів, читання рядків ще не стартувало.
    const barrier = fake.clock
    fake.deliverAll()
    await settle()
    // Єдине читання рядків після знімка принесло значення сервера, що лишилось
    // видимим, а ТЧ не відкинуто бар'єром (скоуп відомий).
    const rereads = fake.log.filter(isSection)
    expect(rereads).toHaveLength(reads + 1)
    expect(rereads.at(-1)?.issuedAt).toBeGreaterThanOrEqual(barrier)
    expect(owned.getSnapshot().section?.lines).toMatchObject([
      { key: key(902) },
    ])
  })

  it("row 22: a section whose row the new rights hide disappears after the barrier", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    fake.deliverAll()
    await settle()
    expect(owned.getSnapshot().section?.lines).toHaveLength(1)
    // Нові права забороняють пару власника: рядки ТЧ не лишаються на екрані.
    const exchanges = fake.requests.length
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    fake.deliverAll()
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
    expect(owned.getSnapshot().section?.lines ?? []).toEqual([])
    // Один обмін бар'єра (знімок прав) знімає рядок: ТЧ не перечитується.
    expect(fake.requests.length - exchanges).toBe(1)
  })

  it("keeps a pair out of a read that started before a snapshot denied it and lands after the next one allowed it", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    const header = core.view(card(1))
    watch(header)
    await settle()
    expect(fake.pending).toHaveLength(1)
    // Пари в сховищі немає: прохід нічого не ховає, надгробок дає лише бар'єр.
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    fake.take().answer()
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
  })

  it("keeps every pair out of an older read when a snapshot opens the object by publicRead", async () => {
    const shared: CatalogEntry = { ...taskR, publicRead: "authenticated" }
    const { core, fake } = harness({ objects: [shared, org], mode: "manual" })
    // Гість: `publicRead` для автентифікованих пару не відкриває.
    grant(fake, snapshotOf([], [], null))
    await firstSnapshot(core)
    seed(fake, 1, 1)
    const header = core.view(card(1))
    watch(header)
    await settle()
    // Ще один знімок гостя застосовано після старту читання, далі —
    // знімок користувача відкриває кожну пару.
    grant(fake, snapshotOf([], [], null))
    core.requestRights()
    await settle()
    grant(fake, snapshotOf([], [], USER))
    core.requestRights()
    await settle()
    fake.take().answer()
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
  })

  it("does not write lines of an owner without a header read between sending and applying a snapshot that denies it", async () => {
    const { core, fake } = harness({ mode: "manual" })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    grant(fake, ONLY_T())
    fake.holdRights = true
    core.requestRights()
    await settle()
    // ТЧ стартує після відправки знімка, іншим запитом, до його застосування.
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    fake.releaseRights()
    await settle()
    fake.deliverAll()
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
  })

  it("a re-read in flight across the rights purge writes the rows of the allowed pair, not of the lost one, is not repeated and does not show hasNewRows", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    fake.insert(TASK, taskValues(2, { org: T }))
    const handle = core.view(keys(1, 2))
    watch(handle)
    await settle()
    fake.hold = (read) => keysOf(read.query).includes(key(1))
    void core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const late = fake.take()
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
    const reads = readsOf(fake, TASK).length
    // Відповідь на мить старту несе обидва рядки: S ховається бар'єром.
    late.answer(late.issuedAt)
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
    expect(rowsOf(core).get(key(2))).toBeDefined()
    expect(readsOf(fake, TASK)).toHaveLength(reads)
    expect(handle.getSnapshot().hasNewRows).toBe(false)
  })

  it.each([
    ["full", { kind: "full", object: TASK } as ViewSpec],
    ["window", { kind: "window", object: TASK } as ViewSpec],
  ])(
    "a %s re-read in flight across the rights purge does not show hasNewRows for the lost pair",
    async (_, spec) => {
      const { core, fake } = harness()
      seed(fake, 1, 1)
      fake.insert(TASK, taskValues(2, { org: T }))
      const handle = core.view(spec)
      watch(handle)
      await settle()
      fake.hold = () => true
      void core.revalidate(TASK, { visibleOnly: false })
      await settle()
      const held = fake.pending.length
      expect(held).toBeGreaterThan(0)
      grant(fake, ONLY_T())
      fake.setVisibleScopes([T])
      core.requestRights()
      await settle()
      fake.hold = undefined
      for (let i = 0; i < held; i++) {
        const read = fake.take()
        read.answer(read.issuedAt)
      }
      await settle()
      expect(rowsOf(core).get(key(1))).toBeUndefined()
      expect(handle.getSnapshot().hasNewRows).toBe(false)
    }
  )

  it("a window page emptied by the rights purge: the other pages are refreshed by exactly one more read", async () => {
    const { core, fake } = harness({ limits: { windowPage: 2 } })
    seed(fake, 1, 2)
    for (const n of [3, 4]) fake.insert(TASK, taskValues(n, { org: T }))
    const handle = core.view({ kind: "window", object: TASK })
    watch(handle)
    await settle()
    handle.loadAfter()
    await settle()
    expect(handle.getSnapshot().rows.map((r) => r.key)).toEqual([
      key(1),
      key(2),
      key(3),
      key(4),
    ])
    fake.hold = () => true
    void core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const held = fake.pending.length
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    fake.hold = undefined
    const reads = readsOf(fake, TASK).length
    for (let i = 0; i < held; i++) {
      const read = fake.take()
      read.answer(read.issuedAt)
    }
    await settle()
    expect(handle.getSnapshot().rows.map((r) => r.key)).toEqual([
      key(3),
      key(4),
    ])
    expect(readsOf(fake, TASK)).toHaveLength(reads + 1)
  })

  describe("an object without a scope column", () => {
    // Скоуп власника нескоупленого об'єкта — `null` за означенням, не
    // невідомий: рядки ТЧ без шапки судить бар'єр пари `(об'єкт, null)` і її
    // надгробок, як і рядки зі шапкою.
    const plain: CatalogEntry = { ...taskR }
    delete plain.scopeKindId
    delete plain.scopeColumn
    const ANY = (userId: string | null = USER) =>
      snapshotOf([readRow(S, { level: "global", scope: null })], [S, T], userId)
    const NONE = () => snapshotOf([])

    /** A section view of key 1 without a header, its re-read held in flight. */
    async function heldSection(core: CoreSession, fake: FakeSource) {
      seed(fake, 1, 1)
      fake.setLines(TASK, key(1), "lines", lines)
      const owned = core.view(section(1))
      watch(owned)
      await settle()
      expect(linesOf(core, 1)?.lines).toHaveLength(1)
      fake.hold = () => true
      void core.revalidate(TASK, { visibleOnly: false })
      await settle()
      // Рядок 22: запит ТЧ — дві частини (рядки й шапка); відповідь пізня в обох.
      expect(fake.pending).toHaveLength(2)
      fake.hold = undefined
      const parts = [fake.take(), fake.take()]
      const late = {
        issuedAt: parts[0]!.issuedAt,
        answer: (at: number) => parts.forEach((part) => part.answer(at)),
      }
      return { owned, late }
    }

    it("does not write lines in flight across a snapshot that denies the object", async () => {
      const { core, fake } = harness({ objects: [plain, org] })
      grant(fake, ANY())
      const { owned, late } = await heldSection(core, fake)
      grant(fake, NONE())
      core.requestRights()
      await settle()
      expect(linesOf(core, 1)).toBeUndefined()
      late.answer(late.issuedAt)
      await settle()
      expect(linesOf(core, 1)).toBeUndefined()
      expect(owned.getSnapshot().section?.lines ?? []).toEqual([])
    })

    it("does not write lines read before a denying snapshot after the next one reopens the object", async () => {
      const { core, fake } = harness({ objects: [plain, org] })
      grant(fake, ANY())
      const { late } = await heldSection(core, fake)
      grant(fake, NONE())
      core.requestRights()
      await settle()
      grant(fake, ANY())
      core.requestRights()
      await settle()
      expect(core.rights()?.snapshot).toEqual(ANY())
      late.answer(late.issuedAt)
      await settle()
      expect(linesOf(core, 1)).toBeUndefined()
    })
  })

  it("does not write back the result of a run started before a reopened pair once the pair tombstone is evicted", async () => {
    let release: (() => void) | undefined
    const { core, fake } = harness({
      mode: "manual",
      limits: { tombstonesMax: 1 },
      // Запис висить, поки тест його не відпустить: сервер виконує його вже
      // за відкритою знову парою.
      server: (fake) => ({
        ...fake.server,
        run: (request) =>
          new Promise((resolve, reject) => {
            release = () => fake.server.run(request).then(resolve, reject)
          }),
      }),
    })
    // `run` іде на primary: його епоха не `null` (`client-write.md` «Спроба й write-back», «Правило епохи write-back»).
    fake.epoch = "a".repeat(64)
    grant(fake, ONLY_T())
    await firstSnapshot(core)
    seed(fake, 1, 1)
    // Спроба стартує, коли пару S заборонено; наступний знімок, що теж її
    // забороняє, застосовано вже після старту спроби.
    core.update(TASK, key(1), { title: "x" }, { expectedVersion: 1 })
    await settle()
    expect(release).toBeDefined()
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    // Пару S відкрито: надгробок пари з епохою попереднього знімка — новіший
    // за старт спроби.
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    const card1 = core.view(card(1))
    watch(card1)
    await settle()
    fake.deliverAll()
    await settle()
    expect(rowsOf(core).get(key(1))?.version).toBe(1)
    // Відкриття пари T ставить свій надгробок і витісняє надгробок пари S:
    // далі про нього знає лише горизонт кошика пари.
    grant(fake, snapshotOf([readRow(S)]))
    core.requestRights()
    await settle()
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    fake.deliverAll()
    await settle()
    const reads = readsOfKey(fake, 1).length
    release!()
    await settle()
    // Рядок результату старшої спроби не пишеться: ключ перечитується під RLS.
    expect(rowsOf(core).get(key(1))?.version).toBe(1)
    expect(readsOfKey(fake, 1)).toHaveLength(reads + 1)
    fake.deliverAll()
    await settle()
    expect(rowsOf(core).get(key(1))?.version).toBe(2)
  })

  it("does not write lines read before a reopened pair once the pair tombstone is evicted, though a newer header confirms the scope", async () => {
    const { core, fake } = harness({
      mode: "manual",
      limits: { tombstonesMax: 1 },
    })
    await firstSnapshot(core)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    // ТЧ стартує, поки пара S дозволена; її відповідь висить.
    const owned = core.view(section(1))
    watch(owned)
    await settle()
    const read = fake.take()
    // Пару S заборонено й знову відкрито: надгробок пари — новіший за
    // старт ТЧ.
    grant(fake, ONLY_T())
    core.requestRights()
    await settle()
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    // Новіше читання записує шапку тієї самої версії в S.
    const header = core.view(card(1))
    watch(header)
    await settle()
    fake.deliverAll()
    await settle()
    expect(rowsOf(core).get(key(1))?.scope).toBe(S)
    // Відкриття пари T ставить свій надгробок і витісняє надгробок пари S.
    grant(fake, snapshotOf([readRow(S)]))
    core.requestRights()
    await settle()
    grant(fake, BOTH())
    core.requestRights()
    await settle()
    fake.deliverAll()
    await settle()
    // Рядки ТЧ з читання, старшого за знову відкриту пару, не пишуться.
    read.answer(read.issuedAt)
    await settle()
    expect(linesOf(core, 1)).toBeUndefined()
    // Змонтований вигляд читає ТЧ ще раз, і вже після знімків вона видима.
    fake.deliverAll()
    await settle()
    expect(owned.getSnapshot().section?.lines).toHaveLength(1)
  })

  it("keeps a purged row out of a late answer even after the right returns", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    watch(handle)
    await settle()
    fake.hold = (read) => keysOf(read.query).includes(key(1))
    void core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(fake.pending).toHaveLength(1)
    const late = fake.take()
    grant(fake, ONLY_T())
    fake.setVisibleScopes([T])
    core.requestRights()
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
    // Право повернулось: бар'єр нового знімка пари не забороняє, тож відповідь
    // зупиняє лише надгробок пари з проходу.
    grant(fake, BOTH())
    fake.setVisibleScopes(undefined)
    core.requestRights()
    await settle()
    late.answer()
    await settle()
    expect(rowsOf(core).get(key(1))).toBeUndefined()
  })
})

describe("narrowing", () => {
  const ORG_RIGHTS = (extent: string) =>
    snapshotOf([
      readRow(S, { object: "organization", extent }),
      readRow(T, { object: "organization" }),
    ])

  /**
   * Re-reads of the task held, the snapshot `next` applied: every
   * notification of `handle` records the rights version it saw and whether
   * the row `n` showed its values.
   */
  async function narrowWith(
    h: ReturnType<typeof harness>,
    handle: ReturnType<CoreSession["view"]>,
    next: RightsSnapshot,
    shown: () => boolean,
    object = TASK
  ) {
    const frames: Array<[string | undefined, boolean]> = []
    handle.subscribe(() =>
      frames.push([h.core.rights()?.rightsVersion, shown()])
    )
    h.fake.hold = (read) =>
      read.query !== undefined &&
      `${read.query.object.kind}.${read.query.object.name}` === object
    grant(h.fake, next)
    h.core.requestRights()
    await settle()
    const version = h.core.rights()?.rightsVersion
    expect(version).toBe(h.fake.rightsVersion)
    // Тим самим `commit`: жодне сповіщення під новим знімком не показало
    // значень.
    expect(frames.filter(([v]) => v === version)).not.toEqual([])
    expect(frames.filter(([v, values]) => v === version && values)).toEqual([])
    expect(shown()).toBe(false)
  }

  const shownIn = (handle: ReturnType<CoreSession["view"]>, n: number) => () =>
    handle
      .getSnapshot()
      .rows.some(
        (r) => r.key === key(n) && r.state !== "removed" && r.state !== "hidden"
      )

  const DIM = "00000000-0000-4000-8000-0000000000d1"
  const MEMBER = "00000000-0000-4000-8000-0000000000d2"
  const OTHER_KIND = "00000000-0000-4000-8000-0000000000d3"
  const uuid = (n: number) =>
    `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`
  const cap = Array.from({ length: 1000 }, (_, n) => uuid(0x1000 + n))
  const withDim = (values: string[], digest?: string) => ({
    dimension: DIM,
    values,
    ...(digest === undefined ? {} : { truncated: true as const, digest }),
  })
  const dimTask: CatalogEntry = {
    ...task,
    rights: catalogRights({
      access: [
        { dimensionId: DIM, carrier: { attribute: "org" }, fresh: true },
      ],
    }),
  }
  const usersTask: CatalogEntry = {
    ...task,
    rights: catalogRights({ readBoundary: ["tenant", "users"] }),
  }
  const both = BOTH()
  const plus = (over: Partial<RightsSnapshot>): RightsSnapshot => ({
    ...both,
    ...over,
  })
  const containerRow = readRow(S, { level: "container", container: CONTAINER })

  // Вид зміни фактів × сторінка задачі: пара S лишається дозволеною, тож не
  // purge, а `hide` і перечитування; сервер уже не дає рядок S.
  it.each<[string, CatalogEntry, RightsSnapshot, RightsSnapshot]>([
    ["обсяг any → own", taskR, both, ONLY_T_PLUS_OWN()],
    [
      "значення виміру зникло",
      dimTask,
      plus({ dimensionValues: [withDim([uuid(1), uuid(2)])] }),
      plus({ dimensionValues: [withDim([uuid(1)])] }),
    ],
    [
      "вимір урізано",
      dimTask,
      plus({ dimensionValues: [withDim(cap)] }),
      plus({ dimensionValues: [withDim(cap, "1".repeat(64))] }),
    ],
    [
      "лише digest",
      dimTask,
      plus({ dimensionValues: [withDim(cap, "1".repeat(64))] }),
      plus({ dimensionValues: [withDim(cap, "2".repeat(64))] }),
    ],
    [
      "контейнер зник (heldContainers)",
      taskR,
      plus({
        heldContainers: [{ object: "task", container: CONTAINER, scope: S }],
      }),
      both,
    ],
    [
      "рядок container зник",
      taskR,
      plus({ rights: [...both.rights, containerRow] }),
      both,
    ],
    [
      "скоуп свого виду додано (scopeSets)",
      taskR,
      both,
      plus({
        scopeSets: [
          ...both.scopeSets,
          { scopeKind: SCOPE_KIND_ID, scope: CONTAINER },
        ],
      }),
    ],
    [
      "членство свого виду зникло",
      taskR,
      plus({
        members: [{ scopeKind: SCOPE_KIND_ID, scope: S, member: MEMBER }],
      }),
      both,
    ],
    [
      "«Користувачі»: скоуп іншого виду",
      usersTask,
      both,
      plus({
        scopeSets: [...both.scopeSets, { scopeKind: OTHER_KIND, scope: S }],
      }),
    ],
  ])(
    "%s: сховано тим самим commit, видно лише відповідь сервера",
    async (_, entry, prev, next) => {
      const h = harness({ objects: [entry, org] })
      grant(h.fake, prev)
      seed(h.fake, 1, 1)
      h.fake.insert(TASK, taskValues(2, { org: T }))
      const view = h.core.view(keys(1, 2))
      watch(view)
      await settle()
      expect(shownIn(view, 1)()).toBe(true)
      const requests = h.fake.requests.length
      // Сервер уже не дає рядка S, хоча пару знімок лишив.
      h.fake.setVisibleScopes([T])
      await narrowWith(h, view, next, shownIn(view, 1))
      expect(shownIn(view, 2)()).toBe(false)
      // Перечитування тримачів — один запит після частини `rights`.
      expect(h.fake.requests.slice(requests)).toHaveLength(2)
      h.fake.hold = undefined
      h.fake.deliverAll()
      await settle()
      expect(view.getSnapshot().rows).toMatchObject([
        { key: key(1), state: "removed" },
        { key: key(2), state: "synced" },
      ])
      expect(shownIn(view, 2)()).toBe(true)
    }
  )

  // Вид цілі × звуження обсягу: усі тримачі, а не лише власні сторінки.
  it.each<
    [
      string,
      (h: ReturnType<typeof harness>) => Promise<{
        handle: ReturnType<CoreSession["view"]>
        shown: () => boolean
        gone: () => boolean
        object: string
      }>,
    ]
  >([
    [
      "сторінка вікна",
      async ({ core }) => {
        const handle = core.view({ kind: "window", object: TASK })
        watch(handle)
        await settle()
        return {
          handle,
          shown: shownIn(handle, 1),
          gone: () =>
            !handle
              .getSnapshot()
              .rows.some((r) => r.key === key(1) && r.state !== "removed"),
          object: TASK,
        }
      },
    ],
    [
      "картка",
      async ({ core }) => {
        const handle = core.view(card(1))
        watch(handle)
        await settle()
        return {
          handle,
          shown: shownIn(handle, 1),
          gone: () => handle.getSnapshot().rows[0]?.state === "removed",
          object: TASK,
        }
      },
    ],
    [
      "ТЧ",
      async ({ core, fake }) => {
        fake.setLines(TASK, key(1), "lines", lines)
        const handle = core.view(section(1))
        watch(handle)
        await settle()
        expect(linesOf(core, 1)?.lines).toHaveLength(1)
        const has = () => (handle.getSnapshot().section?.lines.length ?? 0) > 0
        return { handle, shown: has, gone: () => !has(), object: TASK }
      },
    ],
  ])("%s: сховано тим самим commit і перечитано", async (_, mount) => {
    const h = harness()
    seed(h.fake, 1, 1)
    const { handle, shown, gone, object } = await mount(h)
    expect(shown()).toBe(true)
    h.fake.setVisibleScopes([T])
    await narrowWith(h, handle, ONLY_T_PLUS_OWN(), shown, object)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(gone()).toBe(true)
  })

  // Чернетка `card`: мутація висить, звуження ховає рядок разом
  // з чернеткою; що поверне перечитування, те й видно.
  it.each<[string, boolean]>([
    ["сервер ще дає рядок — видно з мутацією", true],
    ["сервер відповів removed — чернетку скинуто", false],
  ])("чернетка card: сховано тим самим commit; %s", async (_, visible) => {
    const h = harness({
      // Запис висить: мутація картки лишається `pending`.
      server: (fake) => ({ ...fake.server, run: () => new Promise(() => {}) }),
    })
    seed(h.fake, 1, 1)
    const handle = h.core.view(card(1))
    watch(handle)
    await settle()
    h.core.update(TASK, key(1), { title: "mine" }, { expectedVersion: 1 })
    await settle()
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      state: "pending",
      mutation: { state: "pending" },
    })
    expect(h.inspect.mutations()).toMatchObject([
      { key: key(1), erased: false },
    ])
    if (!visible) h.fake.setVisibleScopes([T])
    await narrowWith(h, handle, ONLY_T_PLUS_OWN(), shownIn(handle, 1))
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    if (visible) {
      expect(handle.getSnapshot().rows[0]).toMatchObject({
        state: "pending",
        mutation: { state: "pending" },
      })
      expect(shownIn(handle, 1)()).toBe(true)
      expect(h.inspect.mutations()).toMatchObject([
        { key: key(1), erased: false },
      ])
    } else {
      expect(handle.getSnapshot().rows[0]?.state).toBe("removed")
      expect(h.inspect.mutations()).toMatchObject([
        { key: key(1), erased: true },
      ])
    }
  })

  it("ціль include чужого вигляду: сховано тим самим commit і перечитано", async () => {
    const h = harness({ objects: [task, orgR] })
    grant(h.fake, ORG_RIGHTS("any"))
    h.fake.insert(ORG, { ref: S })
    seed(h.fake, 1, 1)
    const list = h.core.view({ kind: "full", object: TASK, include: ["org"] })
    watch(list)
    await settle()
    const ref = () => {
      const row = list.getSnapshot().rows[0]
      const target = !isValued(row) ? undefined : row?.refs?.org
      return target === null || target === undefined ? undefined : target
    }
    const shown = () => {
      const target = ref()
      return (
        target !== undefined &&
        target.state !== "removed" &&
        target.state !== "hidden"
      )
    }
    expect(shown()).toBe(true)
    const pages = h.fake.log.filter(isPage).length
    h.fake.setObjectScopes(ORG, [T])
    await narrowWith(h, list, ORG_RIGHTS("own"), shown, TASK)
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    // Тримача-список перечитано раз; ціль, якої сервер не дає, без значень.
    expect(h.fake.log.filter(isPage)).toHaveLength(pages + 1)
    expect(shown()).toBe(false)
  })

  it("re-reads an invisible view of a narrowed object as that view", async () => {
    const { core, fake } = harness({ objects: [task, orgR] })
    grant(fake, ORG_RIGHTS("any"))
    fake.insert(ORG, { ref: S })
    const spec: ViewSpec = { kind: "full", object: ORG }
    const hidden = core.view(spec)
    watch(hidden)
    await settle()
    core.setVisible(spec, false)
    const pages = readsOf(fake, ORG).filter(isPage).length
    // `any` → `own` у тому самому скоупі: пара лишилась, обсяг звузився.
    grant(fake, ORG_RIGHTS("own"))
    core.requestRights()
    await settle()
    expect(readsOf(fake, ORG).filter(isPage)).toHaveLength(pages + 1)
    expect(hidden.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: S, state: "synced" }],
    })
    expect(hidden.getSnapshot().rows[0]).not.toMatchObject({ state: "hidden" })
  })

  it("re-reads a view once when one snapshot narrows its object and its include target", async () => {
    const { core, fake } = harness({ objects: [taskR, orgR] })
    const rows = (extent: string) =>
      snapshotOf([
        readRow(S, { extent }),
        readRow(T),
        readRow(S, { object: "organization", extent }),
        readRow(T, { object: "organization" }),
      ])
    grant(fake, rows("any"))
    fake.insert(ORG, { ref: S })
    seed(fake, 1, 1)
    watch(core.view({ kind: "full", object: TASK, include: ["org"] }))
    await settle()
    const pages = readsOf(fake, TASK).filter(isPage).length
    const reads = readsOf(fake, TASK).length
    grant(fake, rows("own"))
    core.requestRights()
    await settle()
    expect(readsOf(fake, TASK).filter(isPage)).toHaveLength(pages + 1)
    // Сторінка списку раз і хвіст схованого ключа задачі.
    expect(readsOf(fake, TASK)).toHaveLength(reads + 2)
  })

  it("re-reads the views of a Users-bounded unscoped object when scopeSets change", async () => {
    const unscoped: CatalogEntry = {
      ...taskR,
      rights: catalogRights({ readBoundary: ["users"] }),
      scopeKindId: undefined,
      scopeColumn: undefined,
    }
    const { core, fake } = harness({ objects: [unscoped, org] })
    grant(fake, snapshotOf([readRow(S, { level: "global", scope: null })]))
    seed(fake, 1, 1)
    watch(core.view(keys(1)))
    await settle()
    const reads = readsOf(fake, TASK).length
    grant(fake, snapshotOf([readRow(S, { level: "global", scope: null })], [S]))
    core.requestRights()
    await settle()
    expect(readsOf(fake, TASK).length).toBeGreaterThan(reads)
  })

  // Додавання теж ховає й перечитує — ціна безпечного боку.
  it("hides and re-reads on a widening of the object's facts too", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 1)
    watch(core.view(keys(1)))
    await settle()
    const requests = fake.requests.length
    grant(
      fake,
      snapshotOf(
        [readRow(S), readRow(T), readRow(S, { extent: "own" })],
        [S, T, CONTAINER]
      )
    )
    core.requestRights()
    await settle()
    // Частина `rights` і одне перечитування.
    expect(fake.requests.slice(requests)).toHaveLength(2)
  })

  it("hides nothing, sends nothing and writes nothing when the object's facts did not change", async () => {
    const { core, fake, inspect } = harness({ objects: [taskR, orgR] })
    seed(fake, 1, 1)
    const view = core.view(keys(1))
    const { seen } = watch(view)
    await settle()
    const requests = fake.requests.length
    const frames = seen.length
    const sizes = inspect.serviceSizes()
    // Змінились лише факти іншого об'єкта (організації).
    grant(
      fake,
      snapshotOf([
        readRow(S),
        readRow(T),
        readRow(S, { object: "organization" }),
      ])
    )
    core.requestRights()
    await settle()
    // Лише частина `rights`: 0 перечитувань, 0 позначок `hide`, 0 надгробків.
    expect(fake.requests.slice(requests)).toHaveLength(1)
    expect(seen).toHaveLength(frames)
    expect(inspect.serviceSizes().hidden).toBe(sizes.hidden)
    expect(view.getSnapshot().rows[0]).not.toMatchObject({ state: "hidden" })
  })

  it("hides N keys of one object with one request", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 5)
    watch(core.view(keys(1, 2, 3, 4, 5)))
    await settle()
    const requests = fake.requests.length
    grant(fake, ONLY_T_PLUS_OWN())
    core.requestRights()
    await settle()
    expect(fake.requests.slice(requests)).toHaveLength(2)
  })

  // Збійне перечитування лишає рядки схованими; вимога стоїть, повтор —
  // пауза збоїв, успіх показує.
  it("a failed re-read keeps the rows hidden; the requirement stands and the failure pause retries it", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    const view = h.core.view(keys(1))
    watch(view)
    await settle()
    h.fake.hold = (read) => read.object === TASK
    grant(h.fake, ONLY_T_PLUS_OWN())
    h.core.requestRights()
    await settle()
    expect(h.fake.pending.length).toBeGreaterThan(0)
    for (const read of [...h.fake.pending])
      h.fake.take((r) => r === read).fail("command.unavailable")
    h.fake.hold = undefined
    await settle()
    expect(view.getSnapshot().rows[0]).toMatchObject({ state: "hidden" })
    expect(
      h.inspect
        .sync()
        .find((x) => x.target.kind === "row" && x.target.key === key(1))
        ?.requirements
    ).toContainEqual(expect.objectContaining({ kind: "value-hidden" }))
    const reads = readsOf(h.fake, TASK).length
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(readsOf(h.fake, TASK).length).toBeGreaterThan(reads)
    expect(view.getSnapshot().rows[0]).toMatchObject({ state: "synced" })
    expect(view.getSnapshot().rows[0]).not.toMatchObject({ state: "hidden" })
  })
})

// Читання в польоті: читання, що стартувало до звуження, після нього не пише; тримача
// перечитує вимога складу, і видно лише відповідь сервера після звуження.
describe("reads in flight during a narrowing", () => {
  const U = CONTAINER
  const shown = (handle: ReturnType<CoreSession["view"]>, n: number) =>
    handle
      .getSnapshot()
      .rows.some(
        (r) => r.key === key(n) && r.state !== "removed" && r.state !== "hidden"
      )

  /** A loaded full list of tasks whose refresh is held from now on. */
  async function heldRefresh(h: ReturnType<typeof harness>) {
    const list = h.core.view({ kind: "full", object: TASK })
    const { seen } = watch(list)
    await settle()
    return {
      list,
      seen,
      // Системне перечитування звуження не перезапускає: стару відповідь судить
      // сховище, а не покоління завантаження.
      async hold(by: "refresh" | "reread" = "refresh") {
        h.fake.hold = (read) => read.object === TASK
        if (by === "refresh") list.refresh()
        else void h.core.revalidate(TASK, { visibleOnly: false })
        await settle()
        expect(h.fake.pending).toHaveLength(1)
        const held = h.fake.take(0)
        h.fake.hold = undefined
        return held
      },
    }
  }

  it("a refresh started before, answered after: a row of a pair without a stored row is not written; the load runs again", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    const { list, seen, hold } = await heldRefresh(h)
    // Рядок пари S, якого сховище не має, — лише в утриманому читанні.
    h.fake.insert(TASK, taskValues(2))
    const held = await hold()
    h.fake.setVisibleScopes([T])
    grant(h.fake, ONLY_T_PLUS_OWN())
    const from = seen.length
    h.core.requestRights()
    await settle()
    const pages = h.fake.log.filter(isPage).length
    held.answer(held.issuedAt)
    await settle()
    expect(rowsOf(h.core).get(key(2))).toBeUndefined()
    expect(shown(list, 1) || shown(list, 2)).toBe(false)
    // Склад не підтверджено: вигляд перечитано читанням після звуження.
    expect(h.fake.log.filter(isPage).length).toBeGreaterThan(pages)
    // «Оновити» перезапущено: список складено заново, тож місця `removed`
    // прихований рядок не лишає; рядка, якого список не показував, немає й під
    // банером.
    expect(list.getSnapshot()).toMatchObject({
      status: "ready",
      hasNewRows: false,
      rows: [],
    })
    const narrowed = [...seen.slice(from), list.getSnapshot()]
    expect(narrowed.length).toBeGreaterThan(1)
    for (const snap of narrowed) {
      expect(snap.hasNewRows).toBe(false)
      expect(snap.rows.map((r) => r.key)).not.toContain(key(2))
      for (const place of snap.rows) expect(place).not.toHaveProperty("values")
    }
  })

  // Місце `removed` має лише рядок, який список уже показував: про рядок, що
  // приїхав лише старшою відповіддю, не дізнатися з жодного знімка.
  it.each(["full", "window"] as const)(
    "%s: an older answer with a shown and a never shown forbidden row leaves a place without values for the first until the list is composed anew, and no trace of the second in any snapshot",
    async (kind) => {
      const h = harness()
      seed(h.fake, 1, 1)
      h.fake.insert(TASK, taskValues(3, { org: T }))
      const list = h.core.view({ kind, object: TASK })
      const { seen } = watch(list)
      await settle()
      expect(list.getSnapshot().rows.map((r) => r.key)).toEqual([
        key(1),
        key(3),
      ])
      h.fake.insert(TASK, taskValues(2))
      h.fake.hold = (read) => read.object === TASK
      list.refresh()
      await settle()
      const held = h.fake.take(0)
      h.fake.hold = undefined
      h.fake.setVisibleScopes([T])
      grant(h.fake, ONLY_T_PLUS_OWN())
      const from = seen.length
      h.core.requestRights()
      await settle()
      const trace = () => rowsOf(h.core).get(key(2))
      expect(trace()).toBeUndefined()
      // Читання після відповіді тримаються: видно кадр самої старшої відповіді.
      h.fake.hold = (read) => read.object === TASK
      held.answer(held.issuedAt)
      await settle()
      expect(trace()).toBeUndefined()
      h.fake.hold = undefined
      h.fake.deliverAll()
      await settle()
      expect(trace()).toBeUndefined()
      const last = list.getSnapshot()
      expect(last).toMatchObject({ status: "ready", hasNewRows: false })
      expect(unconfirmed(h.core, list)).toBe(false)
      // «Оновити» перезапущено: у новому складі місця забороненого рядка немає.
      expect(last.rows).toMatchObject([{ key: key(3), state: "synced" }])
      expect(last.rows).toHaveLength(1)
      const narrowed = [...seen.slice(from), last]
      expect(narrowed.length).toBeGreaterThan(1)
      for (const snap of narrowed) {
        expect(snap.hasNewRows).toBe(false)
        expect(snap.rows.map((r) => r.key)).not.toContain(key(2))
        const places = snap.rows.filter((r) => r.key === key(1))
        // Місце тримає кожен знімок, доки список не складено заново.
        if (snap.status !== "ready") expect(places).toHaveLength(1)
        expect(places.filter((r) => "values" in r)).toEqual([])
      }
    }
  )

  // Вигляд, що не тримає жодного схованого рядка, хвіст схованих рядків не
  // перечитав би: дозволений рядок приносить лише перезапуск завантаження.
  it("a view holding no stored row: the older answer is rejected and the load runs again", async () => {
    const h = harness()
    const { list, seen, hold } = await heldRefresh(h)
    expect(list.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    h.fake.insert(TASK, taskValues(2))
    const held = await hold()
    grant(h.fake, ONLY_T_PLUS_OWN())
    h.core.requestRights()
    await settle()
    const pages = h.fake.log.filter(isPage).length
    h.fake.hold = (read) => read.object === TASK
    held.answer(held.issuedAt)
    await settle()
    // Відповідь старшого читання не записано; перечитування — після звуження.
    expect(rowsOf(h.core).get(key(2))).toBeUndefined()
    expect(h.fake.log.filter(isPage)).toHaveLength(pages + 1)
    for (const snap of [...seen, list.getSnapshot()])
      expect(snap).toMatchObject({ rows: [], hasNewRows: false })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    // «Оновити» перезапущено: дозволений рядок — у новому складі, без банера.
    expect(list.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(2), state: "synced" }],
      hasNewRows: false,
    })
  })

  // Хвіст поставила вимога звуження, а вигляд сховали до його старту: хвіст
  // вигляду не читає, тож вимога мусить дочекатися видимості.
  it("the requirement of a narrowing outlives a tail skipped over a hidden view: one read, newer than the narrowing, once it is visible", async () => {
    const h = harness()
    const spec: ViewSpec = { kind: "full", object: TASK }
    const list = h.core.view(spec)
    watch(list)
    await settle()
    expect(list.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    // Рядок, якого сховище не має, — лише в утриманому читанні.
    h.fake.insert(TASK, taskValues(2))
    h.fake.hold = (read) => read.object === TASK
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    const older = h.fake.take(0)
    h.fake.hold = undefined
    grant(h.fake, ONLY_T_PLUS_OWN())
    h.core.requestRights()
    await settle()
    const stateOf = () =>
      h.inspect.sync().find((x) => x.target.kind === "view")!
    const narrowedAt = stateOf().requirements.find(
      (r) => r.kind === "composition-unconfirmed"
    )!.epoch!
    h.core.setVisible(spec, false)
    h.core.setVisible(spec, true)
    expect(stateOf().queued).toMatchObject([{ kind: "reread" }])
    h.core.setVisible(spec, false)
    const reads = readsOf(h.fake, TASK).length
    older.answer(older.issuedAt)
    await settle()
    // Старше читання нічого не показало, а хвіст пішов без читання.
    expect(rowsOf(h.core).get(key(2))).toBeUndefined()
    expect(stateOf().queued).toEqual([])
    expect(readsOf(h.fake, TASK)).toHaveLength(reads)
    expect(stateOf().requirements).toContainEqual(
      expect.objectContaining({
        kind: "composition-unconfirmed",
        epoch: narrowedAt,
      })
    )
    h.core.setVisible(spec, true)
    await settle()
    expect(readsOf(h.fake, TASK)).toHaveLength(reads + 1)
    expect(stateOf().requirements).toEqual([])
    expect(stateOf().proof!).toBeGreaterThanOrEqual(narrowedAt)
    // Новий рядок показаного списку — під банером.
    expect(list.getSnapshot()).toMatchObject({ rows: [], hasNewRows: true })
  })

  // Сторінка вікна в польоті старша за звуження: її відповідь не пише, а склад
  // вікна не підтверджено з епохи звуження.
  it("a window page in flight across a narrowing writes nothing; the composition requirement stands until a later read", async () => {
    const h = harness({ limits: { windowPage: 2 } })
    seed(h.fake, 1, 4)
    const spec: ViewSpec = { kind: "window", object: TASK }
    const win = h.core.view(spec)
    watch(win)
    await settle()
    expect(win.getSnapshot().rows.map((r) => r.key)).toEqual([key(1), key(2)])
    h.fake.hold = (read) => read.object === TASK
    win.loadAfter()
    await settle()
    const page = h.fake.take(0)
    grant(h.fake, ONLY_T_PLUS_OWN())
    h.core.requestRights()
    await settle()
    const requirementsOf = () =>
      h.inspect
        .sync()
        .find(
          (x) => x.target.kind === "view" && x.target.spec.kind === "window"
        )?.requirements ?? []
    expect(requirementsOf()).toContainEqual(
      expect.objectContaining({ kind: "composition-unconfirmed" })
    )
    page.answer(page.issuedAt)
    await settle()
    // Рядки старої сторінки не записано.
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    expect(rowsOf(h.core).get(key(4))).toBeUndefined()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(requirementsOf()).toEqual([])
  })

  it("a scope that appeared in the new snapshot and narrowed before it applied: an older read does not write it", async () => {
    const h = harness()
    h.fake.setVisibleScopes([S, T])
    seed(h.fake, 1, 1)
    const { list, hold } = await heldRefresh(h)
    // Сервер видав U з обсягом `any`, тоді звузив до `own` — обидва між
    // знімками клієнта; утримане читання бачило рядок U.
    h.fake.setVisibleScopes(undefined)
    h.fake.insert(TASK, taskValues(3, { org: U }))
    const held = await hold("reread")
    h.fake.setVisibleScopes([S, T])
    grant(
      h.fake,
      snapshotOf(
        [readRow(S), readRow(T), readRow(U, { extent: "own" })],
        [S, T, U]
      )
    )
    h.core.requestRights()
    await settle()
    held.answer(held.issuedAt)
    await settle()
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    expect(shown(list, 3)).toBe(false)
    expect(list.getSnapshot().hasNewRows).toBe(false)
    expect(shown(list, 1)).toBe(true)
  })

  it("the tabular section of a read started before is not written", async () => {
    const h = harness()
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", lines)
    const view = h.core.view(section(1))
    watch(view)
    await settle()
    h.fake.hold = (read) => read.object === TASK
    view.refresh()
    await settle()
    const held = takeSection(h.fake, isSection)
    h.fake.setVisibleScopes([T])
    grant(h.fake, ONLY_T_PLUS_OWN())
    h.core.requestRights()
    await settle()
    // Перечитування ще утримано: стара відповідь ТЧ (обидві частини — на мить
    // старту) приходить першою.
    held.section.answer(held.section.issuedAt)
    held.header.answer(held.header.issuedAt)
    await settle()
    expect(linesOf(h.core, 1)?.lines ?? []).toEqual([])
    expect(view.getSnapshot().section?.lines ?? []).toEqual([])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(linesOf(h.core, 1)?.lines ?? []).toEqual([])
    expect(view.getSnapshot().section?.lines ?? []).toEqual([])
  })

  it("an own command started before: settled.rows is undefined though the key has no stored row", async () => {
    const port = { hold: true, release: () => {} }
    const h = harness({
      epoch: "e".repeat(64),
      server: (fake): ServerPort => ({
        read: (items) => fake.server.read(items),
        run: async (request) => {
          if (port.hold)
            await new Promise<void>((resolve) => (port.release = resolve))
          return fake.server.run(request)
        },
      }),
    })
    seed(h.fake, 1, 1)
    const handle = h.core.view(card(1))
    const { unsubscribe } = watch(handle)
    await settle()
    const row = handle.getSnapshot().rows[0]!
    const version = !isValued(row) ? 0 : row.version
    unsubscribe()
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()
    expect(rowsOf(h.core).get(key(1))).toBeUndefined()
    const settled = h.core.update(
      TASK,
      key(1),
      { title: "mine" },
      { expectedVersion: version }
    ).settled
    await settle()
    // Звуження пари S, поки `run` летить.
    grant(h.fake, ONLY_T_PLUS_OWN())
    h.core.requestRights()
    await settle()
    port.release()
    const result = await settled
    await settle()
    expect(result).toEqual({
      ok: true,
      key: key(1),
      rows: [undefined],
      writtenVersions: [version + 1],
      versionEpoch: "e".repeat(64),
    })
    expect(rowsOf(h.core).get(key(1))).toBeUndefined()
  })
})

// Надгробки пар звуження упираються в `tombstonesMax`: витіснений надгробок
// заступає горизонт кошика (`client-data.md` «Сховища, власність рядка й версія», «Правило версії»), тож старше читання значень не
// показує й тоді.
describe("narrowing tombstones past tombstonesMax", () => {
  const U = CONTAINER
  const WIDE = (extent: string) =>
    snapshotOf([readRow(S, { extent }), readRow(T), readRow(U)], [S, T, U])
  const valuesShown = (handle: ReturnType<CoreSession["view"]>, n: number) =>
    handle
      .getSnapshot()
      .rows.some(
        (r) => r.key === key(n) && r.state !== "removed" && r.state !== "hidden"
      )

  it.each([
    ["a key the store does not hold", false],
    ["a removed slot of the key", true],
  ])("%s: an older read does not show it", async (_, removedFirst) => {
    const h = harness({ limits: { tombstonesMax: 1 } })
    grant(h.fake, WIDE("any"))
    seed(h.fake, 1, removedFirst ? 2 : 1)
    const spec = keys(1, 2)
    const view = h.core.view(spec)
    const frames = watch(view)
    await settle()
    if (removedFirst) {
      // Рядок 2 на мить зник з видимості: слот `removed`.
      h.fake.setObjectScopes(TASK, [T, U])
      view.refresh()
      await settle()
      expect(rowsOf(h.core).get(key(2))?.removed).toBeDefined()
      h.fake.setObjectScopes(TASK, undefined)
    } else {
      // Рядок пари S з'явився на сервері.
      h.fake.insert(TASK, taskValues(2))
    }
    frames.seen.length = 0
    // Читання, що несе рядок 2, утримано. Це системне перечитування: звуження
    // його не перезапускає, тож відповідь судить горизонт надгробків.
    h.fake.hold = (read) => read.object === TASK
    void h.core.revalidate(TASK, { visibleOnly: false })
    await settle()
    const held = h.fake.take(0)
    h.fake.hold = undefined
    // Звуження ставить три надгробки пар (S, T, U) при межі в один.
    h.fake.setVisibleScopes([T, U])
    grant(h.fake, WIDE("own"))
    h.core.requestRights()
    await settle()
    expect(h.inspect.serviceSizes().tombstones).toBeLessThanOrEqual(1)
    held.answer(held.issuedAt)
    await settle()
    h.fake.deliverAll()
    await settle()
    expect(
      frames.seen.some((snapshot) =>
        snapshot.rows.some(
          (r) =>
            r.key === key(2) && r.state !== "removed" && r.state !== "hidden"
        )
      )
    ).toBe(false)
    expect(valuesShown(view, 2)).toBe(false)
  })
})

describe("the first snapshot", () => {
  it("re-reads the views of parts that went in another request than rights", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 17)
    // 16 частин запиту (`rights` + 15) і ще два запити по одній — понад межу.
    for (let n = 1; n <= 16; n++) watch(core.view(keys(n)))
    void core.preload(keys(17))
    await settle()
    expect(fake.requests.slice(0, 2)).toEqual([16, 2])
    expect(core.rights()).toBeDefined()
    // Частини другого запиту, зокрема невидимого вигляду, перечитано.
    expect(readsOfKey(fake, 16)).toHaveLength(2)
    expect(readsOfKey(fake, 17)).toHaveLength(2)
    // Перший знімок звужує об'єкт, а прохід ховає всі його рядки — і частин
    // запиту `rights` теж (без винятку запиту знімка): кожен ключ
    // перечитано раз, одним пакетом понад межу.
    for (let n = 1; n <= 15; n++) expect(readsOfKey(fake, n)).toHaveLength(2)
    expect(fake.requests).toEqual([16, 2, 16, 1])
  })

  // Ціль `include` прийшла тією самою відповіддю, що й об'єкт частини: перший
  // знімок звужує й її об'єкт.
  it("hides the include targets a part answered before the first snapshot", async () => {
    const { core, fake } = harness({ objects: [task, orgR] })
    grant(
      fake,
      snapshotOf([
        readRow(S, { object: "organization" }),
        readRow(T, { object: "organization" }),
      ])
    )
    fake.rightsError = { code: "command.unavailable" }
    fake.insert(ORG, { ref: S })
    seed(fake, 1, 1)
    const list = core.view({ kind: "full", object: TASK, include: ["org"] })
    watch(list)
    await settle()
    expect(core.rights()).toBeUndefined()
    fake.rightsError = undefined
    fake.hold = (read) => read.object === TASK || read.object === ORG
    core.requestRights()
    await settle()
    expect(core.rights()).toBeDefined()
    const target = () => {
      const row = list.getSnapshot().rows[0]
      return row === undefined || !isValued(row) ? undefined : row.refs?.org
    }
    expect(target()).toMatchObject({ key: S, state: "hidden" })
    fake.hold = undefined
    fake.deliverAll()
    await settle()
    expect(target()).toMatchObject({ key: S, state: "synced" })
    expect(target()).not.toMatchObject({ state: "hidden" })
  })

  it("re-reads nothing when the first packet is one request", async () => {
    const { core, fake } = harness()
    seed(fake, 1, 3)
    for (let n = 1; n <= 3; n++) watch(core.view(keys(n)))
    await settle()
    expect(fake.requests).toEqual([4])
    for (let n = 1; n <= 3; n++) expect(readsOfKey(fake, n)).toHaveLength(1)
  })

  it("re-reads views that settled before the first snapshot", async () => {
    const { core, fake } = harness()
    fake.rightsError = { code: "command.unavailable" }
    seed(fake, 1, 1)
    watch(core.view(keys(1)))
    await settle()
    expect(readsOfKey(fake, 1)).toHaveLength(1)
    fake.rightsError = undefined
    const requests = fake.requests.length
    core.requestRights()
    await settle()
    // Частина `rights` і одне перечитування схованого ключа: хвіст ключа й
    // вигляд-тримач (`hide`) — одним запитом.
    expect(fake.requests.slice(requests)).toHaveLength(2)
    expect(readsOfKey(fake, 1)).toHaveLength(3)
  })
})

describe("a change of the user", () => {
  it("goes the session-changed path and writes nothing of the packet", async () => {
    const changed = vi.fn()
    const { core, fake } = harness({ onSessionChanged: changed })
    seed(fake, 1, 1)
    const handle = core.view(card(1))
    const { seen } = watch(handle)
    await settle()
    const first = core.rights()
    fake.edit(TASK, key(1), { title: "other user" })
    grant(fake, snapshotOf([readRow(S), readRow(T)], [S, T], OTHER_USER))
    // Знімок і перечитування картки — одним пакетом.
    core.requestRights()
    void core.revalidate(TASK, { visibleOnly: false })
    await settle()
    expect(changed).toHaveBeenCalledOnce()
    expect(core.rights()).toBe(first)
    expect(handle.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "session-changed",
      rows: [],
    })
    expect(inspectRows(core)).toBe(0)
    // Жодне сповіщення не несло рядка пакета.
    expect(
      seen.some((snapshot) =>
        snapshot.rows.some(
          (row) => isValued(row) && row.values.title === "other user"
        )
      )
    ).toBe(false)
  })

  it.each([
    ["a guest by a user", null, USER],
    ["a user by a guest", USER, null],
  ])("replaces %s as a normal replacement", async (_, before, after) => {
    const changed = vi.fn()
    const { core, fake } = harness({ onSessionChanged: changed })
    seed(fake, 1, 1)
    grant(fake, snapshotOf([readRow(S), readRow(T)], [S, T], before))
    const handle = core.view(card(1))
    watch(handle)
    await settle()
    grant(fake, snapshotOf([readRow(S), readRow(T)], [S, T], after))
    core.requestRights()
    await settle()
    expect(changed).not.toHaveBeenCalled()
    expect(core.rights()?.snapshot.userId).toBe(after)
    expect(handle.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(1) }],
    })
  })

  it("replaces a guest snapshot by a guest snapshot as usual", async () => {
    const changed = vi.fn()
    const { core, fake } = harness({ onSessionChanged: changed })
    grant(fake, snapshotOf([], [], null))
    await firstSnapshot(core)
    grant(fake, snapshotOf([], [S], null))
    core.requestRights()
    await settle()
    expect(changed).not.toHaveBeenCalled()
    expect(core.rights()?.snapshot.scopeSets).toHaveLength(1)
  })
})

describe("the root create exception (client-data.md «Виняток create кореня»)", () => {
  // Скоуплений об'єкт з правами іншого виду скоупу.
  const PROJECT = "Catalog.Project"
  const PROJECT_KIND = "00000000-0000-4000-8000-0000000000e2"
  const project: CatalogEntry = {
    ...taskR,
    id: "00000000-0000-4000-8000-0000000000e1",
    name: "Project",
    kindLabel: "project",
    table: { schema: "public", name: "project" },
    scopeKindId: PROJECT_KIND,
    tabularSections: [],
  }
  /** `snapshot` plus a read of projects in their own scope `CONTAINER`. */
  const withProject = (snapshot: RightsSnapshot): RightsSnapshot => ({
    ...snapshot,
    scopeSets: [
      ...snapshot.scopeSets,
      { scopeKind: PROJECT_KIND, scope: CONTAINER },
    ],
    rights: [...snapshot.rights, readRow(CONTAINER, { object: "project" })],
  })

  /**
   * The first snapshot (S, T) applied, rows of T in the store: the root
   * `T` and a task in T; `run` waits for `port.release` when `port.hold`.
   */
  async function opened(
    taskEntry: CatalogEntry = taskR,
    extra: readonly CatalogEntry[] = [],
    limits?: Partial<CoreLimits>,
    signals?: FakeSignalTransport
  ) {
    const port: {
      hold: boolean
      release: () => void
      /** Rewrites the `run` answer of the fake (`rows`, `changes`). */
      transform?: (value: Record<string, unknown>) => unknown
    } = {
      hold: false,
      release: () => {},
    }
    const h = setup({
      rightsSnapshot: true,
      objects: [taskEntry, orgRoot, ...extra],
      ...(limits === undefined ? {} : { limits }),
      ...(signals === undefined ? {} : { signals, now: () => Date.now() }),
      // Власний запис фейк відповідає лише з епохою версій.
      epoch: "e".repeat(64),
      server: (fake): ServerPort => ({
        read: (items) => fake.server.read(items),
        run: async (request) => {
          if (port.hold)
            await new Promise<void>((resolve) => (port.release = resolve))
          const value = await fake.server.run(request)
          return port.transform === undefined
            ? value
            : port.transform(value as Record<string, unknown>)
        },
      }),
    })
    grant(h.fake, scopes(S, T))
    await firstSnapshot(h.core)
    h.fake.insert(ORG, { ref: T })
    h.fake.insert(TASK, taskValues(2, { org: T }))
    // Власний рядок кореня тримає склад вигляду `full` коренів (`client-write.md`, «`create`»).
    watch(h.core.view({ kind: "full", object: ORG }))
    watch(h.core.view(card(2)))
    await settle()
    expect(orgsOf(h.core).get(T)).toBeDefined()
    expect(rowsOf(h.core).get(key(2))).toBeDefined()
    return { ...h, port }
  }
  type Opened = Awaited<ReturnType<typeof opened>>

  const orgsOf = (core: CoreSession) =>
    coreInternals(core).objects.get(ORG)!.rows

  /** Creates the root; R is the id of its answer row. */
  async function createRoot(h: Opened): Promise<string> {
    const result = await h.core.create(ORG, {}).settled
    await settle()
    expect(result.ok).toBe(true)
    const row = (result as { rows: readonly (ServerRow | undefined)[] }).rows[0]
    expect(row).toBeDefined()
    return row!.key
  }

  /** A task of R read into the store after the settle (a child pair of R). */
  async function childOf(h: Opened, r: string) {
    h.fake.insert(TASK, taskValues(3, { org: r }))
    const child = h.core.view(card(3))
    watch(child)
    await settle()
    expect(rowsOf(h.core).get(key(3))?.scope).toBe(r)
    return child
  }

  /**
   * A snapshot part sent before the settle (held), then the root create and
   * a child of R: the stale part's answer comes with `stale`.
   */
  async function staleBeforeSettle(h: Opened, stale: RightsSnapshot) {
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    const r = await createRoot(h)
    const child = await childOf(h, r)
    grant(h.fake, stale)
    // Відповідь першої частини; частина вимоги осідання йде за нею й чекає.
    const sent = h.fake.rightsReads.length
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(stale)
    expect(h.fake.rightsReads).toHaveLength(sent + 1)
    return { r, child }
  }

  it("(а) a snapshot requested before the settle and without R keeps the rows of R", async () => {
    const h = await opened()
    const { r, child } = await staleBeforeSettle(h, scopes(S, T))
    expect(orgsOf(h.core).get(r)).toBeDefined()
    expect(child.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3) }],
    })
  })

  it("(в) the exception is R only: the same snapshot purges another scope of the kind", async () => {
    const h = await opened()
    const { r, child } = await staleBeforeSettle(h, scopes(S))
    expect(orgsOf(h.core).get(T)).toBeUndefined()
    expect(rowsOf(h.core).get(key(2))).toBeUndefined()
    expect(orgsOf(h.core).get(r)).toBeDefined()
    expect(child.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3) }],
    })
  })

  it("(б) the first snapshot requested after the settle and without R purges its pairs", async () => {
    const h = await opened()
    const { r, child } = await staleBeforeSettle(h, scopes(S, T))
    grant(h.fake, scopes(S, T))
    h.fake.releaseRights()
    await settle()
    expect(orgsOf(h.core).get(r)).toBeUndefined()
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    expect(child.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
    })
    // Пари поза R лишаються.
    expect(rowsOf(h.core).get(key(2))).toBeDefined()
  })

  it("(б) a creator without rights: the known confirmation after the settle purges the pairs of R", async () => {
    const h = await opened()
    h.fake.holdRights = true
    const r = await createRoot(h)
    const child = await childOf(h, r)
    const applied = h.core.rights()
    const sent = h.fake.rightsReads.length
    h.fake.releaseRights()
    await settle()
    // Відповідь — підтвердження `known` без нового знімка.
    expect(h.fake.rightsReads).toHaveLength(sent)
    expect(h.fake.rightsReads.at(-1)).toBe(applied?.rightsVersion)
    // `appliedEpoch` — епоха чинного бар'єра: зняття переставило бар'єр, тож
    // пару, якої в сховищі не було, він судить рівно до цієї епохи.
    const at = h.core.rights()!.appliedEpoch
    expect(at).toBeGreaterThan(applied!.appliedEpoch)
    const { epochs } = coreInternals(h.core)
    const denied = pairId(TASK, CONTAINER)
    expect(epochs.buriedSince(denied, at - 1)).toBe(true)
    expect(epochs.buriedSince(denied, at)).toBe(false)
    expect(orgsOf(h.core).get(r)).toBeUndefined()
    expect(child.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "access-changed",
    })
    expect(orgsOf(h.core).get(T)).toBeDefined()
    expect(rowsOf(h.core).get(key(2))).toBeDefined()
  })

  it("can awaits the snapshot for R in the window and notifies on its set and on the known lift", async () => {
    const h = await opened()
    let calls = 0
    // Слухач host-а пише в ядро: сповіщення всередині `commit` осідання
    // кореня кинуло б на вкладеному `commit`.
    h.core.onRightsChange(() => {
      calls++
      h.core.commit(() => {}, h.core.token())
    })
    h.fake.holdRights = true
    const r = await createRoot(h)
    // R ще не в `scopeSets`: без винятку відповідь була б `false`.
    // Вимога знімка після осідання кореня стоїть: R чекає знімка.
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("awaiting-snapshot")
    // Виняток і вимога знімка — одне сповіщення на flush осідання; старт
    // польоту `rights` після `commit` — друге.
    expect(calls).toBe(2)
    expect(h.log.filter((e) => e.kind === "listener-failed")).toEqual([])
    h.fake.releaseRights()
    await settle()
    // Підтвердження `known` без заміни знімає виняток: R поза `scopeSets`.
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("denied")
    // Зняття винятку й звільнення місця польоту.
    expect(calls).toBe(4)
    expect(h.log.filter((e) => e.kind === "listener-failed")).toEqual([])
  })

  // Вимога сигналу
  // прав поновлює вичерпаний бюджет — R знову чекає знімка одразу, ще до
  // польоту після джитера.
  it("a rights signal after a spent budget awaits the snapshot for R at once", async () => {
    const transport = createFakeSignalTransport()
    const h = await opened(taskR, [], undefined, transport)
    const seen: CanAnswer[] = []
    h.fake.rightsError = { code: "command.unavailable" }
    const r = await createRoot(h)
    h.core.onRightsChange(() =>
      seen.push(canOf(h.core, "read", ORG, { scope: r }))
    )
    for (let i = 0; i < 50; i++) {
      await vi.advanceTimersByTimeAsync(200)
      await settle()
    }
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("server-decides")
    h.fake.rightsError = undefined
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const reads = h.fake.rightsReads.length
    const rights = channelTopic({
      kind: "rights",
      scopeKindId: SCOPE_KIND_ID,
      scope: S,
    })
    expect(transport.subscribed().get(rights)).toBe(1)
    transport.emit(rights, {})
    await settle()
    // Читання ще не пішло (джитер), а відповідь уже чекає й сповіщена.
    expect(h.fake.rightsReads).toHaveLength(reads)
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("awaiting-snapshot")
    expect(seen.at(-1)).toBe("awaiting-snapshot")
  })

  it("can of an unscoped object ignores the scope R of the window", async () => {
    // Нескоуплений об'єкт скоуп не читає (`CanOptions.scope`): виняток R
    // його відповіді не змінює.
    const note: CatalogEntry = {
      ...taskR,
      id: "00000000-0000-4000-8000-0000000000d1",
      name: "Note",
      kindLabel: "note",
      table: { schema: "public", name: "note" },
      scopeKindId: undefined,
      scopeColumn: undefined,
    }
    const h = await opened(taskR, [note])
    h.fake.holdRights = true
    const r = await createRoot(h)
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("awaiting-snapshot")
    expect(canOf(h.core, "read", "Catalog.Note", { scope: r })).toBe("denied")
  })

  it("a snapshot after the settle that carries R keeps its rows", async () => {
    const h = await opened()
    const { r, child } = await staleBeforeSettle(h, scopes(S, T))
    grant(h.fake, scopes(S, T, r))
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(scopes(S, T, r))
    expect(orgsOf(h.core).get(r)).toBeDefined()
    expect(child.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3) }],
    })
  })

  /**
   * A root create whose `run` answer carries no `row` (over the answer
   * budget) and the `changes` `shape` makes of the one create change of the
   * root; R is the id of that change, `slot` — the local key of the journal
   * slot. The rights read after the settle is held. `rows: true` keeps the
   * answer row.
   */
  async function rootAnswered(
    h: Opened,
    shape: (change: Record<string, unknown>) => unknown[] = (c) => [c],
    options: { rows?: boolean } = {}
  ) {
    let r: string | undefined
    h.port.transform = (value) => {
      const [change] = value.changes as Record<string, unknown>[]
      r = change!.id as string
      const answer = options.rows === true ? value : withoutRows(value)
      return { ...answer, changes: shape(change!) }
    }
    h.fake.holdRights = true
    h.port.hold = true
    const m = h.core.create(ORG, {})
    await settle()
    const slot = h.inspect.mutations().find((e) => e.object === ORG)!.key
    h.port.hold = false
    h.port.release()
    const result = await m.settled
    await settle()
    expect(result.ok).toBe(true)
    expect(typeof r).toBe("string")
    expect(slot).not.toBe(r)
    return { r: r!, slot, result }
  }
  const rootWithoutRow: typeof rootAnswered = async (h, shape, options) => {
    const answered = await rootAnswered(h, shape, options)
    expect(answered.result).toMatchObject({ rows: [undefined] })
    return answered
  }

  // Ключ винятку R — id
  // єдиної зміни `create` кореня з `changes`, і без рядка відповіді.
  it("a root create answered without rows: R awaits the snapshot, then a snapshot without R denies it", async () => {
    const h = await opened()
    const { r, result } = await rootWithoutRow(h)
    expect(result).toMatchObject({ key: r })
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("awaiting-snapshot")
    h.fake.releaseRights()
    await settle()
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("denied")
  })

  it("a root create answered without rows: a snapshot after the settle that carries R allows it", async () => {
    const h = await opened()
    const { r } = await rootWithoutRow(h)
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("awaiting-snapshot")
    grant(h.fake, scopes(S, T, r))
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(scopes(S, T, r))
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("allowed")
  })

  const SECOND = "00000000-0000-4000-8000-0000000000f9"
  const NO_CREATE = (c: Record<string, unknown>): unknown[] => [
    // Зміна R є, але не `create`: виняток не бере id будь-якої зміни кореня.
    { ...c, operation: "update" },
  ]
  const TWO_CREATES = (c: Record<string, unknown>): unknown[] => [
    c,
    { ...c, id: SECOND },
  ]

  it.each([
    ["no create change", NO_CREATE],
    ["two create changes", TWO_CREATES],
  ])(
    "a root create answered without rows and with %s of the root: no exception, R, the other id and the slot key stay denied",
    async (_, shape) => {
      const h = await opened()
      const { r, slot, result } = await rootWithoutRow(h, shape)
      expect(result).toMatchObject({ key: undefined })
      // Ні id зміни, ні локальний ключ слота журналу винятку не дають.
      for (const scope of [r, SECOND, slot])
        expect(canOf(h.core, "read", ORG, { scope })).toBe("denied")
      h.fake.releaseRights()
      await settle()
      for (const scope of [r, SECOND, slot])
        expect(canOf(h.core, "read", ORG, { scope })).toBe("denied")
    }
  )

  // Рядок відповіді є: ключ винятку — ключ рядка, хоч `changes` і не дають
  // рівно однієї зміни `create` кореня (рішення архітекторки 19.12).
  it("a root create with its answer row and two create changes of the root: the exception by the row key", async () => {
    const h = await opened()
    const { r, slot, result } = await rootAnswered(h, TWO_CREATES, {
      rows: true,
    })
    // Проєкція `key` результату — лише з `changes`.
    expect(result).toMatchObject({
      key: undefined,
      rows: [expect.objectContaining({ key: r })],
    })
    expect(canOf(h.core, "read", ORG, { scope: r })).toBe("awaiting-snapshot")
    for (const scope of [SECOND, slot])
      expect(canOf(h.core, "read", ORG, { scope })).toBe("denied")
    h.fake.releaseRights()
    await settle()
    // Підтвердження `known` без R знімає виняток.
    for (const scope of [r, SECOND, slot])
      expect(canOf(h.core, "read", ORG, { scope })).toBe("denied")
  })

  it("the own row lands though a snapshot without R was applied while run was in flight (registration before write-back)", async () => {
    const h = await opened()
    h.port.hold = true
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    const created = h.core.create(ORG, {}).settled
    await settle()
    grant(h.fake, scopes(S, T))
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(scopes(S, T))
    h.port.release()
    const result = await created
    await settle()
    expect(result.ok).toBe(true)
    const row = (result as { rows: readonly (ServerRow | undefined)[] }).rows[0]
    expect(row).toBeDefined()
    expect(orgsOf(h.core).get(row!.key)).toBeDefined()
  })

  /**
   * A read of `n` in R held from inside the window; the server hides R from
   * then on, and the read answers with its own moment (R still visible).
   */
  async function heldInWindow(h: Opened, n: number, r: string) {
    h.fake.insert(TASK, taskValues(n, { org: r }))
    h.fake.hold = (read) => read.object === TASK
    const view = h.core.view(card(n))
    watch(view)
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const held = h.fake.pending[0]!
    h.fake.hold = undefined
    h.fake.setVisibleScopes([S, T])
    return { view, held }
  }

  // Чинний знімок уже забороняє T, а відстала в правах репліка віддає її рядок
  // після нього: пара не належить кореню, тож його вікно її не відкриває.
  it("a row of another denied pair that a lagging replica gives after the snapshot is not stored, in the window or after its known lift", async () => {
    const h = await opened()
    grant(h.fake, scopes(S))
    h.core.requestRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(scopes(S))
    h.fake.holdRights = true
    await createRoot(h)
    // Сервер ще бачить T: видимість фейка не звужено.
    h.fake.insert(TASK, taskValues(5, { org: T }))
    const view = h.core.view(card(5))
    watch(view)
    await settle()
    const none = { status: "ready", rows: [] }
    expect(rowsOf(h.core).get(key(5))).toBeUndefined()
    expect(view.getSnapshot()).toMatchObject(none)
    h.fake.releaseRights()
    await settle()
    expect(rowsOf(h.core).get(key(5))).toBeUndefined()
    expect(view.getSnapshot()).toMatchObject(none)
  })

  /**
   * A section view of the task `n` of S, its read held: the lines are of a
   * newer owner version than the header at `before`, so `answer(before)`
   * leaves the owner scope of the lines unknown. Reads of tasks stay held.
   */
  async function sectionInFlight(h: Opened, n: number) {
    h.fake.insert(TASK, taskValues(n, { org: S }))
    const before = h.fake.clock
    h.fake.setLines(TASK, key(n), "lines", lines)
    h.fake.hold = (read) => read.object === TASK
    const view = h.core.view(section(n))
    watch(view)
    await settle()
    const held = takeSection(h.fake, isSection)
    return { view, held, before }
  }

  const sectionReads = (h: Opened) => h.fake.log.filter(isSection).length

  it("the known lift drops stored lines of an unknown owner scope though the object holds no row of a denied pair", async () => {
    const h = await opened()
    h.fake.holdRights = true
    const r = await createRoot(h)
    const { view, held, before } = await sectionInFlight(h, 6)
    held.answer(before)
    await settle()
    expect(linesOf(h.core, 6)?.scope).toBe("unknown")
    expect(view.getSnapshot().section?.lines).toHaveLength(1)
    // Власник переїхав у пару, якої знімок не дозволяє; шапка в сховищі ще
    // стара, тож клієнт про це не знає.
    h.fake.edit(TASK, key(6), { org: CONTAINER })
    h.fake.setVisibleScopes([S, T])
    // Рядків забороненої пари в задач немає: інакше ТЧ прибрав би її `purge`.
    const stored = [...rowsOf(h.core).keys()].map(
      (k) => rowsOf(h.core).get(k)!.scope
    )
    expect(new Set(stored)).toEqual(new Set([S, T]))
    h.fake.releaseRights()
    await settle()
    expect(orgsOf(h.core).get(r)).toBeUndefined()
    expect(linesOf(h.core, 6)).toBeUndefined()
    expect(view.getSnapshot().section?.lines ?? []).toEqual([])
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(linesOf(h.core, 6)).toBeUndefined()
  })

  // Ціна проходу: дозволену ТЧ без відомого скоупу теж прибрано, і повертає
  // її перечитування.
  it("the known lift drops lines of an unknown owner scope of an allowed pair, and the re-read shows them", async () => {
    const h = await opened()
    h.fake.holdRights = true
    await createRoot(h)
    const { view, held, before } = await sectionInFlight(h, 6)
    held.answer(before)
    await settle()
    expect(linesOf(h.core, 6)?.scope).toBe("unknown")
    h.fake.releaseRights()
    await settle()
    expect(linesOf(h.core, 6)).toBeUndefined()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(linesOf(h.core, 6)?.scope).toBe(S)
    expect(view.getSnapshot().section?.lines).toHaveLength(1)
  })

  // Пара кореня заборонена — перечитування ставить лише позначка «відкинуто
  // бар'єром»; дозволена (`publicRead`) — ще й прохід звуження.
  it.each<[string, CatalogEntry]>([
    ["denied", taskR],
    ["allowed", { ...taskR, publicRead: "anon" }],
  ])(
    "lines without a header in flight across the known lift are read once more: the pair of R is %s",
    async (_, entry) => {
      const h = await opened(entry)
      h.fake.holdRights = true
      await createRoot(h)
      const { view, held } = await sectionInFlight(h, 6)
      h.fake.hold = undefined
      const reads = sectionReads(h)
      h.fake.releaseRights()
      await settle()
      // Мить 0: шапки у відповіді немає.
      held.answer(0)
      await settle()
      expect(sectionReads(h)).toBe(reads + 1)
      expect(linesOf(h.core, 6)?.scope).toBe(S)
      expect(view.getSnapshot().section?.lines).toHaveLength(1)
    }
  )

  it("lines without a header in flight across a known confirmation that lifts nothing are not read once more", async () => {
    const h = await opened()
    const { held } = await sectionInFlight(h, 6)
    h.fake.hold = undefined
    const reads = sectionReads(h)
    const sent = h.fake.rightsReads.length
    h.core.requestRights()
    await settle()
    expect(h.fake.rightsReads).toHaveLength(sent + 1)
    held.answer(0)
    await settle()
    expect(sectionReads(h)).toBe(reads)
    expect(linesOf(h.core, 6)).toBeUndefined()
  })

  it("a known confirmation that lifts nothing neither moves the barrier nor rejects lines in flight", async () => {
    const h = await opened()
    const { view, held, before } = await sectionInFlight(h, 6)
    const applied = h.core.rights()
    const reads = sectionReads(h)
    const sent = h.fake.rightsReads.length
    h.core.requestRights()
    await settle()
    expect(h.fake.rightsReads).toHaveLength(sent + 1)
    expect(h.fake.rightsReads.at(-1)).toBe(applied?.rightsVersion)
    held.answer(before)
    await settle()
    expect(linesOf(h.core, 6)?.scope).toBe("unknown")
    expect(view.getSnapshot().section?.lines).toHaveLength(1)
    expect(sectionReads(h)).toBe(reads)
    expect(h.core.rights()?.appliedEpoch).toBe(applied?.appliedEpoch)
  })

  it("the known lift neither hides nor re-reads the rows and lines of an allowed pair outside R", async () => {
    const h = await opened()
    h.fake.insert(TASK, taskValues(6, { org: S }))
    h.fake.setLines(TASK, key(6), "lines", lines)
    const owned = h.core.view(section(6))
    const row = h.core.view(card(2))
    watch(owned)
    watch(row)
    await settle()
    expect(linesOf(h.core, 6)?.scope).toBe(S)
    h.fake.holdRights = true
    const r = await createRoot(h)
    // Заборонена пара R в тому самому об'єкті: проходові є що прибирати.
    const child = await childOf(h, r)
    h.fake.setVisibleScopes([S, T])
    const reads = readsOf(h.fake, TASK).length
    h.fake.releaseRights()
    await settle()
    expect(child.getSnapshot().status).toBe("purged")
    expect(readsOf(h.fake, TASK)).toHaveLength(reads)
    expect(row.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(2), state: "synced" }],
    })
    expect(linesOf(h.core, 6)?.scope).toBe(S)
    expect(owned.getSnapshot().section?.lines).toHaveLength(1)
  })

  it("(б) a read of R started in the window and answered after the known lift writes nothing", async () => {
    const h = await opened()
    h.fake.holdRights = true
    const r = await createRoot(h)
    const { view, held } = await heldInWindow(h, 3, r)
    h.fake.releaseRights()
    await settle()
    expect(orgsOf(h.core).get(r)).toBeUndefined()
    held.answer(held.issuedAt)
    await settle()
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    expect(view.getSnapshot().rows).toEqual([])
  })

  it("(б) the same for another key of a pair the known lift already purged", async () => {
    const h = await opened()
    h.fake.holdRights = true
    const r = await createRoot(h)
    await childOf(h, r)
    const { view, held } = await heldInWindow(h, 4, r)
    h.fake.releaseRights()
    await settle()
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    held.answer(held.issuedAt)
    await settle()
    expect(rowsOf(h.core).get(key(4))).toBeUndefined()
    expect(view.getSnapshot().rows).toEqual([])
  })

  // #604: гарантія зняття не тримається на надгробку пари, який можна
  // витіснити, — пари R, заборонені на `known`, судить бар'єр зняття.
  it("(б) a read of R started in the window writes nothing after the known lift even once the pair tombstones are evicted", async () => {
    const h = await opened(taskR, [], { tombstonesMax: 1 })
    h.fake.holdRights = true
    const r = await createRoot(h)
    const { view, held } = await heldInWindow(h, 3, r)
    h.fake.releaseRights()
    await settle()
    expect(orgsOf(h.core).get(r)).toBeUndefined()
    // Надгробки ключів іншого об'єкта витісняють надгробки пар R; `purge`
    // ключів самого об'єкта задач відкинув би старше читання своєю позначкою.
    for (const other of [key(8), key(9)])
      h.core.commit((w) => w.purge(ORG, { keys: [other] }), h.core.token())
    held.answer(held.issuedAt)
    await settle()
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    expect(view.getSnapshot().rows).toEqual([])
  })

  // #604: підлога об'єкта знову відкритої пари (`buryObject`) не судить пар R,
  // як і `denies`: власний рядок кореня, чия спроба стартувала до двох замін.
  it("the own row lands though a snapshot reopened a pair of the root object while run was in flight", async () => {
    const h = await opened()
    h.port.hold = true
    const created = h.core.create(ORG, {}).settled
    await settle()
    // Пару T заборонено, потім знову відкрито списком: R немає в жодному.
    grant(h.fake, scopes(S))
    h.core.requestRights()
    await settle()
    grant(h.fake, scopes(S, T))
    h.core.requestRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(scopes(S, T))
    // Вимога знімка після осідання чекає: інакше `known` зняв би виняток.
    h.fake.holdRights = true
    h.port.release()
    const result = await created
    await settle()
    expect(result.ok).toBe(true)
    const row = (result as { rows: readonly (ServerRow | undefined)[] }).rows[0]
    expect(row).toBeDefined()
    expect(orgsOf(h.core).get(row!.key)).toBeDefined()
  })

  // Пара R, яку знімок дозволяє й без R (`publicRead`), на незавантаженій
  // картці: прохід перезапускає її перше завантаження (`invalidateLoads`),
  // тож стара відповідь не пише, а рядок повертає перечитування під RLS.
  // Надгробок пари R на завантаженому тримачі — таблиця нижче.
  it("(б) a read of an allowed pair of R started in the window and answered after the known lift: the re-read shows the row", async () => {
    const h = await opened({ ...taskR, publicRead: "anon" })
    h.fake.holdRights = true
    const r = await createRoot(h)
    const { view, held } = await heldInWindow(h, 3, r)
    // `publicRead` відкриває задачі будь-якого скоупу: RLS ховає лише корені.
    h.fake.setVisibleScopes(undefined)
    h.fake.setObjectScopes(ORG, [S, T])
    h.fake.hold = (read) => read.object === TASK
    h.fake.releaseRights()
    await settle()
    expect(orgsOf(h.core).get(r)).toBeUndefined()
    // Незавантажену картку прохід перезапускає (`invalidateLoads`), а стара
    // відповідь ще чекає й приходить після зняття — і не пише.
    expect(h.fake.pending).toContain(held)
    h.fake.take((x) => x === held).answer(held.issuedAt)
    await settle()
    // Відповідь, почата у вікні, не пише.
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(rowsOf(h.core).get(key(3))?.scope).toBe(r)
    expect(view.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3) }],
    })
  })

  // Виняток R один: прохід звуження читає той самий реєстр винятку, що й `deny`.
  it("a narrowing snapshot in the window neither hides the rows of R nor buries its pairs", async () => {
    const h = await opened()
    const { r, child } = await staleBeforeSettle(h, scopes(S))
    expect(child.getSnapshot().rows[0]).not.toMatchObject({ state: "hidden" })
    expect(orgsOf(h.core).get(r)).toBeDefined()
    // Рядок R не ховано: його не перечитано ні хвостом, ні тримачем.
    expect(readsOfKey(h.fake, 3)).toHaveLength(1)
    // Читання R, що стартувало до наступної заміни у вікні, пишеться.
    h.fake.insert(TASK, taskValues(4, { org: r }))
    const late = h.core.view(card(4))
    watch(late)
    await settle()
    expect(rowsOf(h.core).get(key(4))?.scope).toBe(r)
  })

  it("the known lift hides the rows of an allowed pair of R and re-reads them", async () => {
    const h = await opened({ ...taskR, publicRead: "anon" })
    h.fake.holdRights = true
    const r = await createRoot(h)
    const child = await childOf(h, r)
    h.fake.hold = (read) => read.object === TASK
    h.fake.releaseRights()
    await settle()
    expect(child.getSnapshot().rows[0]).toMatchObject({ state: "hidden" })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(child.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3), state: "synced" }],
    })
    expect(child.getSnapshot().rows[0]).not.toMatchObject({ state: "hidden" })
  })

  // Знімок без R, що змінює лише факти організацій: зріз задачі той самий,
  // тож рядки R задачі ховає не заміна, а зняття винятку цією заміною.
  const orgOnly = () => {
    const base = scopes(S, T)
    return {
      ...base,
      rights: [
        ...base.rights,
        readRow(S, { object: "organization", extent: "own" }),
      ],
    }
  }

  it("a replacement that lifts R hides the rows of an allowed pair of R and re-reads them", async () => {
    const h = await opened({ ...taskR, publicRead: "anon" })
    h.fake.holdRights = true
    const r = await createRoot(h)
    const child = await childOf(h, r)
    grant(h.fake, orgOnly())
    h.fake.hold = (read) => read.object === TASK
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(orgOnly())
    expect(child.getSnapshot().rows[0]).toMatchObject({ state: "hidden" })
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(child.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3), state: "synced" }],
    })
    expect(child.getSnapshot().rows[0]).not.toMatchObject({ state: "hidden" })
  })

  // Те саме на заміні, що знімає R: механізм — `invalidateLoads`
  // незавантаженої картки, не надгробок пари (його — таблиця нижче).
  it("a replacement that lifts R: a read of an allowed pair of R started in the window writes nothing; the re-read shows the row", async () => {
    const h = await opened({ ...taskR, publicRead: "anon" })
    h.fake.holdRights = true
    const r = await createRoot(h)
    const { view, held } = await heldInWindow(h, 3, r)
    // `publicRead` відкриває задачі будь-якого скоупу: RLS ховає лише корені.
    h.fake.setVisibleScopes(undefined)
    h.fake.setObjectScopes(ORG, [S, T])
    h.fake.hold = (read) => read.object === TASK
    grant(h.fake, orgOnly())
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(orgOnly())
    expect(h.fake.pending).toContain(held)
    h.fake.take((x) => x === held).answer(held.issuedAt)
    await settle()
    expect(rowsOf(h.core).get(key(3))).toBeUndefined()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(rowsOf(h.core).get(key(3))?.scope).toBe(r)
    expect(view.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3) }],
    })
  })

  /**
   * A loaded full list of tasks whose refresh, held from inside the window,
   * carries the row `3` of R; the server keeps showing tasks of every scope
   * (`publicRead`) and hides only the root. Reads of tasks stay held.
   */
  async function heldListInWindow(h: Opened, r: string) {
    const list = h.core.view({ kind: "full", object: TASK })
    const { seen } = watch(list)
    await settle()
    h.fake.insert(TASK, taskValues(3, { org: r }))
    h.fake.hold = (read) => read.object === TASK
    list.refresh()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const held = h.fake.take(0)
    h.fake.setVisibleScopes(undefined)
    h.fake.setObjectScopes(ORG, [S, T])
    return { list, seen, held }
  }

  const listKeys = (list: ReturnType<CoreSession["view"]>) =>
    list
      .getSnapshot()
      .rows.filter((row) => row.state !== "removed")
      .map((row) => row.key)

  // Завантажений тримач: зняття R перезапускає його завантаження
  // (`invalidateLoads`), стара відповідь нічого не пише, а рядок дозволеної пари
  // R приносить нове.
  it.each<[string, (h: Opened) => void]>([
    ["the known lift", () => {}],
    ["a replacement that lifts R", (h) => grant(h.fake, orgOnly())],
  ])(
    "%s: a refresh of a loaded list started in the window writes no row of an allowed pair of R; the load that runs again shows it",
    async (_, lift) => {
      const h = await opened({ ...taskR, publicRead: "anon" })
      h.fake.holdRights = true
      const r = await createRoot(h)
      const { list, seen, held } = await heldListInWindow(h, r)
      lift(h)
      h.fake.releaseRights()
      await settle()
      expect(orgsOf(h.core).get(r)).toBeUndefined()
      held.answer(held.issuedAt)
      await settle()
      expect(rowsOf(h.core).get(key(3))).toBeUndefined()
      expect(listKeys(list)).toEqual([key(2)])
      for (const snap of [...seen, list.getSnapshot()])
        expect(snap.rows.map((row) => row.key)).not.toContain(key(3))
      // Нове завантаження вигляду ще в польоті.
      expect(h.fake.pending).toHaveLength(1)
      h.fake.hold = undefined
      h.fake.deliverAll()
      await settle()
      // Список складено заново: дозволений рядок — на місці, без банера.
      expect(list.getSnapshot().hasNewRows).toBe(false)
      expect(rowsOf(h.core).get(key(3))?.scope).toBe(r)
      expect(listKeys(list)).toEqual([key(2), key(3)])
    }
  )

  // Об'єкт іншого виду скоупу пари R не має: зняття його не звужує, тож
  // перше завантаження його вигляду не перезапускається.
  it.each<[string, (h: Opened) => void]>([
    ["the known lift", () => {}],
    [
      "a replacement that lifts R",
      (h) => grant(h.fake, withProject(orgOnly())),
    ],
  ])(
    "%s sends no request for a view of an object of another scope kind",
    async (_, lift) => {
      const h = await opened(taskR, [project])
      grant(h.fake, withProject(scopes(S, T)))
      h.core.requestRights()
      await settle()
      expect(h.core.rights()?.snapshot).toEqual(withProject(scopes(S, T)))
      h.fake.holdRights = true
      const r = await createRoot(h)
      h.fake.insert(PROJECT, taskValues(7, { org: CONTAINER }))
      h.fake.hold = (read) => read.object === PROJECT
      const view = h.core.view({ kind: "card", object: PROJECT, key: key(7) })
      watch(view)
      await settle()
      expect(readsOf(h.fake, PROJECT)).toHaveLength(1)
      lift(h)
      h.fake.releaseRights()
      await settle()
      expect(orgsOf(h.core).get(r)).toBeUndefined()
      expect(readsOf(h.fake, PROJECT)).toHaveLength(1)
      h.fake.hold = undefined
      h.fake.take(0).answer()
      await settle()
      expect(readsOf(h.fake, PROJECT)).toHaveLength(1)
      expect(view.getSnapshot()).toMatchObject({
        status: "ready",
        rows: [{ key: key(7) }],
      })
    }
  )

  it("the barrier lets in a read of R started before a snapshot without R", async () => {
    const h = await opened()
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    const r = await createRoot(h)
    h.fake.insert(TASK, taskValues(3, { org: r }))
    h.fake.hold = (read) => read.object === TASK
    const child = h.core.view(card(3))
    watch(child)
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    grant(h.fake, scopes(S, T))
    h.fake.releaseRights()
    await settle()
    expect(h.core.rights()?.snapshot).toEqual(scopes(S, T))
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(rowsOf(h.core).get(key(3))?.scope).toBe(r)
    expect(child.getSnapshot()).toMatchObject({
      status: "ready",
      rows: [{ key: key(3) }],
    })
  })
})

const inspectRows = (core: CoreSession) =>
  [...coreInternals(core).objects.values()].reduce(
    (n, o) => n + [...o.rows.keys()].length,
    0
  )

// `docs/architecture/client-data.md` «Кеш прав клієнта» «Обчислювач»: грубий
// `can` ядра читає лише знімок `core.rights()`.
describe("the coarse can of the core (client-data «Кеш прав клієнта» «Обчислювач»)", () => {
  it("server-decides before the first snapshot without a holder; a replacement changes the answer and notifies outside commit", async () => {
    const h = harness()
    // Без підписника читання немає: не вічне очікування.
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("server-decides")
    const seen: CanAnswer[] = []
    h.core.onRightsChange(() => {
      // Поза `commit`: слухач може писати ядро.
      h.core.commit(() => {}, h.core.token())
      seen.push(canOf(h.core, "read", TASK, { scope: S }))
    })
    // Вимога першого утримувача без знімка — сповіщення одразу.
    expect(seen).toEqual(["awaiting-snapshot"])
    await firstSnapshot(h.core)
    // Старт польоту, заміна знімка, звільнення місця польоту.
    expect(seen).toEqual([
      "awaiting-snapshot",
      "awaiting-snapshot",
      "allowed",
      "allowed",
    ])
    grant(h.fake, ONLY_T())
    h.core.requestRights()
    await settle()
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("denied")
    expect(canOf(h.core, "read", TASK, { scope: T })).toBe("allowed")
    expect(seen).toEqual([
      "awaiting-snapshot",
      "awaiting-snapshot",
      "allowed",
      "allowed",
      "allowed",
      "denied",
      "denied",
    ])
    expect(h.log.filter((e) => e.kind === "listener-failed")).toEqual([])
  })

  it("an `own` replacement answers server-decides; unsubscribe stops the notifications", async () => {
    const h = harness()
    await firstSnapshot(h.core)
    let calls = 0
    const off = h.core.onRightsChange(() => calls++)
    grant(h.fake, ONLY_T_PLUS_OWN())
    h.core.requestRights()
    await settle()
    // Старт польоту, заміна знімка, звільнення місця польоту.
    expect(calls).toBe(3)
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("server-decides")
    off()
    grant(h.fake, BOTH())
    h.core.requestRights()
    await settle()
    expect(calls).toBe(3)
  })

  it("notifies on the close; an object outside the catalog throws", async () => {
    const h = harness()
    await firstSnapshot(h.core)
    let calls = 0
    h.core.onRightsChange(() => calls++)
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("allowed")
    expect(() => h.core.can("read", "Catalog.Nope")).toThrow(
      expect.objectContaining({ code: "data.unknown-object" })
    )
    h.core.close("disposed")
    expect(calls).toBe(1)
  })
  // `awaiting-snapshot`
  // лише поки читання `rights` у польоті чи заплановане.
  it("a spent retry budget answers server-decides; the next read awaits again, with no foreign notification between", async () => {
    const h = harness({ now: () => Date.now() })
    h.fake.rightsError = { code: "command.unavailable" }
    const seen: CanAnswer[] = []
    h.core.onRightsChange(() =>
      seen.push(canOf(h.core, "read", TASK, { scope: S }))
    )
    await settle()
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("awaiting-snapshot")
    // Повтори вимоги з паузою (0,5 + 1 + 2 с): поки бюджет не вичерпано,
    // відповідь чекає. Строк знімка (60 с) ще не настав.
    for (let i = 0; i < 50; i++) {
      await vi.advanceTimersByTimeAsync(200)
      await settle()
    }
    expect(h.fake.rightsReads).toHaveLength(1 + MIN_VERSION_RETRIES)
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("server-decides")
    // Кінець очікування сповіщено (звільнення місця польоту), і проміжного
    // `server-decides` до вичерпання не було.
    expect(seen.at(-1)).toBe("server-decides")
    expect(seen.filter((a) => a !== "awaiting-snapshot")).toEqual([
      "server-decides",
    ])
    // Наступне читання (`requestRights`) знову чекає, доки не осяде.
    h.fake.rightsError = undefined
    h.fake.holdRights = true
    const before = seen.length
    h.core.requestRights()
    await settle()
    expect(seen.slice(before)).toEqual(["awaiting-snapshot"])
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("awaiting-snapshot")
    h.fake.releaseRights()
    await settle()
    expect(seen.at(-1)).toBe("allowed")
  })

  // Гідратоване ядро вважає читання прав
  // запланованим — і сповіщає про це утримувача, чий бюджет уже вичерпано.
  it("hydrate without a rights part awaits the snapshot again and notifies a holder with a spent budget", async () => {
    const server = harness()
    // Читання прав сервера не вдалося: знімок рендера без частини `rights`.
    server.fake.rightsError = { code: "command.unavailable" }
    seed(server.fake, 1, 1)
    watch(server.core.view(keys(1)))
    await settle()
    const snapshot = JSON.parse(JSON.stringify(server.core.dehydrate()))
    expect(snapshot.rights).toBeUndefined()

    const h = harness({ now: () => Date.now() })
    h.fake.rightsError = { code: "command.unavailable" }
    const seen: CanAnswer[] = []
    h.core.onRightsChange(() =>
      seen.push(canOf(h.core, "read", TASK, { scope: S }))
    )
    for (let i = 0; i < 50; i++) {
      await vi.advanceTimersByTimeAsync(200)
      await settle()
    }
    expect(seen.at(-1)).toBe("server-decides")
    h.core.hydrate(snapshot)
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("awaiting-snapshot")
    expect(seen.at(-1)).toBe("awaiting-snapshot")
  })

  // Гідратація ставить читання прав «з новим
  // бюджетом» — збій звірки після `endHydration` ще чекає з повтором.
  it("hydrate renews a spent budget: a failed reconcile still awaits and retries", async () => {
    const server = harness()
    server.fake.rightsError = { code: "command.unavailable" }
    seed(server.fake, 1, 1)
    watch(server.core.view(keys(1)))
    await settle()
    const snapshot = JSON.parse(JSON.stringify(server.core.dehydrate()))
    expect(snapshot.rights).toBeUndefined()

    const h = harness({ now: () => Date.now() })
    h.fake.rightsError = { code: "command.unavailable" }
    h.core.onRightsChange(() => {})
    for (let i = 0; i < 50; i++) {
      await vi.advanceTimersByTimeAsync(200)
      await settle()
    }
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("server-decides")
    h.core.hydrate(snapshot)
    watch(h.core.view(keys(1)))
    h.core.endHydration()
    await settle()
    const reads = h.fake.rightsReads.length
    // Читання звірки не вдалося: вимога з новим бюджетом чекає повтору.
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("awaiting-snapshot")
    await vi.advanceTimersByTimeAsync(1_000)
    await settle()
    expect(h.fake.rightsReads.length).toBeGreaterThan(reads)
    expect(canOf(h.core, "read", TASK, { scope: S })).toBe("awaiting-snapshot")
  })

  /** Сесія без знімка прав, що бачила обидві епохи: далі відповіді A відкидаються. */
  const withoutSnapshot = async () => {
    const h = harness({ now: () => Date.now() })
    seed(h.fake, 1, 2)
    // Перший пакет несе частину `rights`: її збій лишає ядро без знімка.
    h.fake.rightsError = { code: "command.unavailable" }
    h.fake.epoch = EA
    watch(h.core.view(keys(1)))
    await settle()
    h.fake.epoch = EB
    watch(h.core.view(keys(2)))
    await settle()
    expect(h.core.rights()).toBeUndefined()
    const pass = async (ms: number) => {
      for (let i = 0; i < ms / 200; i++) {
        await vi.advanceTimersByTimeAsync(200)
        await settle()
      }
    }
    const crossBound = async () => {
      h.fake.epoch = EA
      for (let i = 0; i < 4 * DISCARDS_MAX; i++) {
        if (h.inspect.versionEpochs().unavailable) break
        void h.core.revalidate(TASK, { visibleOnly: false })
        await pass(1_000)
      }
      expect(h.inspect.versionEpochs().unavailable).toBe(true)
    }
    const seen: CanAnswer[] = []
    return {
      ...h,
      pass,
      crossBound,
      seen,
      answer: () => canOf(h.core, "read", TASK, { scope: S }),
      hold: () =>
        h.core.onRightsChange(() =>
          seen.push(canOf(h.core, "read", TASK, { scope: S }))
        ),
    }
  }

  // Межа відкинутих прав не зупиняє, тож очікування скінченне з тієї самої
  // причини, що й до неї: збої вичерпують бюджет повтору.
  it("past the discard bound failing reads of the rights spend the budget: the answer stops awaiting and notifies", async () => {
    const h = await withoutSnapshot()
    await h.crossBound()
    const reads = h.fake.rightsReads.length
    h.hold()
    expect(h.answer()).toBe("awaiting-snapshot")
    await h.pass(10_000)
    expect(h.fake.rightsReads.length - reads).toBe(1 + 3)
    expect(h.answer()).toBe("server-decides")
    expect(h.seen.at(-1)).toBe("server-decides")
    // Далі — лише інтервал: одне читання, і відповідь знову суд бази.
    await h.pass(2 * 60_000)
    expect(h.fake.rightsReads.length - reads).toBe(1 + 3 + 2)
    expect(h.answer()).toBe("server-decides")
    expect(h.seen.at(-1)).toBe("server-decides")
  })

  it("a hanging read of the rights awaits past the discard bound as before it; its answer decides", async () => {
    const h = await withoutSnapshot()
    h.fake.rightsError = undefined
    h.fake.holdRights = true
    h.hold()
    await settle()
    expect(h.answer()).toBe("awaiting-snapshot")
    await h.crossBound()
    expect(h.answer()).toBe("awaiting-snapshot")
    h.fake.holdRights = false
    h.fake.releaseRights()
    await settle()
    expect(h.answer()).toBe("allowed")
    expect(h.seen.at(-1)).toBe("allowed")
  })
})

// Ключ без власника переїхав у дозволену T: сховище судить пару відповіді, а
// пару старту — лише журнал. Перший знімок надгробка не ставить: діє сам бар'єр.
it("the row of an attempt from a pair the first snapshot denies is not given, wherever it moved", async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const { core, fake } = setup({
    rightsSnapshot: true,
    objects: [taskR, orgRoot],
    epoch: EA,
    server: (fake) => ({
      read: (items) => fake.server.read(items),
      async run(request) {
        await held
        const value = (await fake.server.run(request)) as {
          operations: { row: Values }[]
        }
        const operations = value.operations.map((o) => ({
          ...o,
          row: { ...o.row, org_id: T },
        }))
        return { ...value, operations }
      },
    }),
  })
  fake.holdRights = true
  grant(fake, scopes(T))
  // Перша відповідь дає ядру поточну епоху версій.
  watch(core.view({ kind: "full", object: ORG }))
  await settle()
  fake.insert(TASK, taskValues(1, { org: S }))
  const { epochs } = coreInternals(core)
  const rows = rowsOf(core)
  const write = writeInto(core)
  const values = taskValues(1, { org: S })
  const kept = {
    key: key(1),
    version: 1,
    versionEpoch: EA,
    values: frozenValues(values),
  }
  write((s) => rows.put(s, kept, epochs.next(), true))
  const expectedVersion = fake.row(TASK, key(1))!.version
  const change = { title: "new" }
  const { settled } = core.update(TASK, key(1), change, { expectedVersion })
  await settle()
  write((s) => {
    rows.own(s, key(1))
    rows.disown(s, key(1))
  })
  expect(rows.get(key(1))).toBeUndefined()
  const start = epochs.now()
  core.requestRights()
  fake.releaseRights()
  await settle()
  const pair = pairId(TASK, S)
  expect(epochs.tombstoneAt(pair)).toBeUndefined()
  expect(epochs.buriedSince(pair, start)).toBe(true)
  release()
  expect(await settled).toMatchObject({ ok: true, rows: [undefined] })
})
