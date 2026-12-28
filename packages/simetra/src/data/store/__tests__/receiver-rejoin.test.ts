import {
  ZERO_UUID,
  channelTopic,
  type CatalogEntry,
  type RightsRow,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  SCOPE_KIND_ID,
  catalogEntry,
} from "../../../model/runtime/__tests__/entries"
import { runtimeHandleOf } from "../../runtime/handle"
import { createDataRuntime } from "../../runtime/runtime"
import { SERVER_HASH, clientCatalog } from "../../__tests__/support"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import { createFakeSource } from "../testing/fake-source"
import { coreInternals } from "../core"
import { QUIET_MS, REJOIN_JITTER_MS } from "../receiver"
import { DISCARD_PAUSE_MS } from "../session"
import { failurePause } from "../subsets"
import { DEFAULT_CORE_LIMITS, type Key, type ViewSpec } from "../types"
import {
  ORG,
  TASK,
  gapStateOf,
  gapStates,
  isPage,
  key,
  keysIn,
  keysOf,
  org,
  S,
  seed,
  settle,
  setup,
  task,
  taskValues,
  isValued,
} from "./core-support"

/*
 * Приєднання, розрив і відмови каналів (`docs/architecture/realtime.md` «Свіжість після розриву»,
 * «Відмова й розрив»): хвиля приєднання з одним строком у ядрі, `recovered`, позначки
 * «розрив», відмови `auth` і `final`. Фейковий канал над справжнім ядром;
 * кожен кейс рахує запити сервера. Позначку розриву читає `gapStates` зі
 * сховища: публічний вигляд її не показує.
 */

const USER = "00000000-0000-4000-8000-0000000000a1"
const PLAIN_ID = "00000000-0000-4000-8000-0000000000d1"
const PLAIN = "Catalog.Plain"

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const plain: CatalogEntry = (() => {
  const entry: CatalogEntry = catalogEntry({
    id: PLAIN_ID,
    name: "Plain",
    kindLabel: "plain",
    table: { schema: "public", name: "plain" },
    attributes: [],
    tabularSections: [],
  })
  delete entry.scopeKindId
  delete entry.scopeColumn
  return entry
})()

const read = (scope: string): RightsRow => ({
  level: "scope",
  levelId: null,
  scope,
  container: null,
  object: "task",
  action: "read",
  extent: "any",
  dimensionId: null,
})
const channelOf = (scope: string) =>
  channelTopic({
    kind: "changes",
    scopeKindId: SCOPE_KIND_ID,
    scope,
    object: task.id,
  })
const channel = channelOf(S)
const scopeN = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

const keysView = (...keys: Key[]): ViewSpec => ({
  kind: "keys",
  object: TASK,
  keys,
})
const full: ViewSpec = { kind: "full", object: TASK }

function harness(scopes: readonly string[] = [S]) {
  const transport = createFakeSignalTransport()
  const h = setup({
    rightsSnapshot: true,
    signals: transport,
    objects: [task, org, plain],
    // Читання летить довше за такт: межа часу читання тут не судиться.
    limits: { readTimeoutMs: 600_000 },
  })
  h.fake.rightsSnapshot = {
    userId: USER,
    scopeSets: scopes.map((scope) => ({ scopeKind: SCOPE_KIND_ID, scope })),
    rights: [
      ...scopes.map(read),
      {
        ...read(S),
        object: "plain",
        level: "global" as const,
        scope: null,
      },
    ],
    members: [],
    heldContainers: [],
    dimensionValues: [],
  }
  h.fake.rightsVersion = "1".repeat(64)
  return { ...h, transport }
}

async function open(
  spec: ViewSpec,
  rows = 3,
  scopes?: readonly string[],
  epoch?: string
) {
  const h = harness(scopes)
  // Умовне читання (`known`) вимагає епохи версій.
  if (epoch !== undefined) h.fake.epoch = epoch
  // Рядок з усіма полями: лише такий іде в `known`.
  for (let n = 1; n <= rows; n++)
    h.fake.insert(TASK, taskValues(n, { status: null, subject: null }))
  const handle = h.core.view(spec)
  handle.subscribe(() => {})
  await settle()
  expect(h.transport.subscribed().has(channelOf(scopes?.[0] ?? S))).toBe(true)
  return { ...h, handle, from: h.fake.requests.length }
}
type Opened = Awaited<ReturnType<typeof open>>

const requestsSince = (h: Opened, from = h.from) => h.fake.requests.slice(from)
const keyReads = (h: Opened, from = h.from) =>
  h.fake.log.filter((r) => r.request >= from && keysOf(r.query).length > 0)
const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}
const states = (h: Opened) => gapStates(h.core, h.handle)

describe("the rejoin wave", () => {
  it("re-reads once after the jitter, with known versions, and nothing before it", async () => {
    const h = await open(full, 3, undefined, "a".repeat(64))
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS / 2 - 1)
    expect(requestsSince(h)).toHaveLength(0)
    await advance(1)
    expect(requestsSince(h)).toHaveLength(1)
    // Пакет хвилі: `version`, `rights` з `known` і читання вигляду з `known`.
    expect(requestsSince(h)).toEqual([3])
    const reads = h.fake.log.filter((r) => r.request >= h.from && r.query)
    expect(reads).toHaveLength(1)
    expect(reads[0]!.known).toBeDefined()
    expect(h.fake.rightsLog.at(-1)!.known).toBeDefined()
    // Нічого не змінилось: рядки ті самі, позначок немає.
    expect(states(h)).toEqual(["synced", "synced", "synced"])
  })

  // Хвиля, чий строк настав під час службового запиту, чекає його осідання:
  // три хвости однієї відповіді пішли б трьома запитами.
  it.each(["answered", "failed"] as const)(
    "a wave due while the reconcile request is in flight reads once, in one request, after it is %s",
    async (outcome) => {
      const h = await open(full, 3, undefined, "a".repeat(64))
      await advance(DEFAULT_CORE_LIMITS.resumeMinIntervalMs)
      h.fake.mode = "manual"
      h.core.suspend()
      h.core.resume()
      await settle()
      expect(requestsSince(h)).toEqual([3])
      h.transport.join(channel, false)
      await advance(REJOIN_JITTER_MS)
      expect(requestsSince(h)).toEqual([3])
      h.fake.mode = "auto"
      for (const read of [...h.fake.pending])
        if (outcome === "answered") read.answer()
        else read.fail("command.unavailable")
      await settle()
      await advance(1)
      const wave = requestsSince(h).slice(1)
      expect(wave).toEqual([outcome === "answered" ? 3 : 2])
      await advance(REJOIN_JITTER_MS)
      expect(requestsSince(h).slice(1)).toEqual(wave)
      expect(h.handle.getSnapshot().staleComposition).toBe(
        outcome === "answered" ? undefined : true
      )
    }
  )

  it.each(["version", "rights"] as const)(
    "a wave due while a %s part flies with a view goes in one request once both settle",
    async (part) => {
      const h = await open(full)
      h.fake.mode = "manual"
      if (part === "version") h.core.requestVersion()
      else h.core.requestRights()
      void h.core.revalidate(TASK, { visibleOnly: true })
      await settle()
      h.transport.join(channel, false)
      await advance(REJOIN_JITTER_MS)
      expect(requestsSince(h)).toEqual([2])
      h.fake.mode = "auto"
      h.fake.take(0).answer()
      await settle()
      await advance(1)
      expect(requestsSince(h)).toEqual([2, 3])
    }
  )

  it("a slow rights listener does not make the released wave overtake the views of the answer", async () => {
    const h = await open(full)
    const clock = performance.now.bind(performance)
    let spent = 0
    vi.spyOn(performance, "now").mockImplementation(() => clock() + spent)
    h.core.onRightsChange(() => (spent += 5))
    h.fake.mode = "manual"
    h.core.requestRights()
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(requestsSince(h)).toEqual([2])
    h.fake.mode = "auto"
    const before = spent
    h.fake.take(0).answer()
    await settle()
    expect(spent).toBeGreaterThan(before)
    await advance(1)
    expect(requestsSince(h)).toEqual([2, 3])
  })

  // Такт іншого строку хвилі не бере, а сама вона таймера не крутить.
  it("a held wave neither fires at the tick of the interval nor spins the timer", async () => {
    const h = await open(full)
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    h.transport.join(channel, false)
    await settle()
    const plans = h.inspect.schedulerPlans()
    await advance(DEFAULT_CORE_LIMITS.revalidateIntervalMs)
    expect(requestsSince(h)).toEqual([1, 1])
    expect(h.inspect.schedulerPlans() - plans).toBeLessThan(10)
  })

  it("a wave held by the service flight waits for the rights tail too, then goes", async () => {
    const h = await open(full)
    h.fake.holdRights = true
    h.core.requestRights()
    await settle()
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    // Запит під час польоту: хвіст стартує тим самим ходом, що й осідання.
    h.core.requestRights()
    h.fake.releaseRights()
    await advance(1)
    expect(requestsSince(h)).toEqual([1, 1])
    h.fake.holdRights = false
    h.fake.releaseRights()
    await advance(1)
    expect(requestsSince(h)).toEqual([1, 1, 3])
  })

  // `client-data.md` «Ціль і вимога»: вимогу «склад не підтверджено» хвиля ставить кожному
  // вигляду, і видимому; хвіст, якого не взято, бо вигляд тим часом сховали,
  // її просто не знімає.
  it("keeps the requirement of a view visible at the wave that turns invisible before its tail: needsRefresh, no read, then one read on becoming visible", async () => {
    const h = await open(full)
    const rowReads = (from: number) =>
      h.fake.log.filter((r) => r.request >= from && r.query)
    h.fake.mode = "manual"
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    // Хвиля застала вигляд у польоті: йому лише хвіст, нового читання немає.
    expect(h.fake.pending).toHaveLength(1)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
    h.core.setVisible(full, false)
    h.fake.mode = "auto"
    const from = h.fake.requests.length
    h.fake.take(0).answer()
    await settle()
    expect(rowReads(from)).toHaveLength(0)
    // Читання стартувало до хвилі: вимоги воно не знімає.
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
    h.core.setVisible(full, true)
    await settle()
    expect(rowReads(from)).toHaveLength(1)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
    h.core.setVisible(full, false)
    h.core.setVisible(full, true)
    await settle()
    expect(rowReads(from)).toHaveLength(1)
  })

  // Вимога хвилі — з миті спрацювання: читання, що стартувало вже після
  // приєднання, але до неї, вимоги не знімає.
  it("a re-read started between the join and the wave does not lift the requirement: one more read after it settles", async () => {
    const h = await open(full)
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS / 4)
    h.fake.hold = (read) => isPage(read)
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    const older = h.fake.take(isPage)
    h.fake.hold = undefined
    await advance(REJOIN_JITTER_MS)
    const from = h.fake.log.length
    older.answer(older.issuedAt)
    await settle()
    expect(h.fake.log.slice(from).filter(isPage)).toHaveLength(1)
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
  })

  // Рядок 28 §5.14 спеки ядра: сигнал чекає паузи збоїв, дія користувача — ні.
  it.each(["the end of the pause", "refresh()"] as const)(
    "a wave in the failure pause of a view reads it only at %s, in one read",
    async (by) => {
      const h = await open(full)
      const rowReads = (from: number) =>
        h.fake.log.filter((r) => r.request >= from && r.query).length
      h.fake.mode = "manual"
      void h.core.revalidate(TASK, { visibleOnly: true })
      await settle()
      h.fake.take(0).fail("command.unavailable")
      h.fake.mode = "auto"
      await settle()
      const pause = failurePause(1, DEFAULT_CORE_LIMITS.revalidateIntervalMs)
      expect(pause).toBeGreaterThan(REJOIN_JITTER_MS)
      const from = h.fake.requests.length
      h.log.length = 0
      h.transport.join(channel, false)
      await advance(REJOIN_JITTER_MS)
      // Хвиля спрацювала: `version` і `rights` пішли, вигляд чекає паузи.
      expect(requestsSince(h, from)).toEqual([2])
      expect(rowReads(from)).toBe(0)
      expect(h.handle.getSnapshot().staleComposition).toBe(true)
      // Сплеск рахує вигляди, яким хвиля поставила вимогу, у її мить.
      expect(h.log).toContainEqual({
        kind: "revalidate-burst",
        objects: 1,
        views: 1,
      })
      if (by === "refresh()") h.handle.refresh()
      else {
        await advance(pause - REJOIN_JITTER_MS - 1)
        expect(rowReads(from)).toBe(0)
        await advance(1)
      }
      await settle()
      expect(rowReads(from)).toBe(1)
      expect(h.handle.getSnapshot()).toMatchObject({ status: "ready" })
      expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    }
  )

  // Пауза відкинутих відповідей: без неї у вимозі хвиля читала б вигляд
  // одразу, доки база відповідає з покинутої епохи.
  it("a wave in the pause of discarded answers waits for its end: one read per pause, no error", async () => {
    const [abandoned, current] = ["a".repeat(64), "b".repeat(64)]
    const h = await open(full, 3, undefined, abandoned)
    const rowReads = (from: number) =>
      h.fake.log.filter((r) => r.request >= from && r.query).length
    // Перемикання епохи й перечитування, що доводить рядки нової.
    h.fake.epoch = current
    h.handle.refresh()
    await settle()
    await advance(DEFAULT_CORE_LIMITS.revalidateIntervalMs)
    expect(h.inspect.versionEpochs()).toMatchObject({ current, discards: 0 })
    const statuses: string[] = []
    h.handle.subscribe(() => statuses.push(h.handle.getSnapshot().status))
    h.fake.epoch = abandoned
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.inspect.versionEpochs().discards).toBe(1)
    const from = h.fake.requests.length
    // Хвиля без розкиду спрацьовує посеред паузи.
    vi.spyOn(Math, "random").mockReturnValue(0)
    h.transport.join(channel, false)
    await settle()
    await advance(0)
    expect(requestsSince(h, from)).toEqual([2])
    await advance(DISCARD_PAUSE_MS - 1)
    expect(rowReads(from)).toBe(0)
    await advance(1)
    expect(rowReads(from)).toBe(1)
    h.fake.epoch = current
    await advance(2 * DISCARD_PAUSE_MS - 1)
    expect(rowReads(from)).toBe(1)
    await advance(1)
    expect(rowReads(from)).toBe(2)
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    expect(statuses).not.toContain("error")
  })

  // Сигнал не змінює складу й прокрутки показаного списку (ADR-0080): вимогу
  // хвилі читає системне перечитування, навіть коли летить `refresh()`.
  it.each(["during refresh()", "without a load"] as const)(
    "a wave over a shown window %s keeps the composition: one system re-read, the new row under the banner",
    async (when) => {
      const spec: ViewSpec = { kind: "window", object: TASK }
      const h = await open(spec)
      const loading = when === "during refresh()"
      const chains = new Set<number | undefined>()
      h.handle.subscribe(() => chains.add(h.handle.getSnapshot().chain))
      const started: string[] = []
      h.inspect.watchAttempts((event) => {
        if (event.phase === "started") started.push(event.site)
      })
      if (loading) h.fake.hold = (read) => isPage(read)
      if (loading) h.handle.refresh()
      await settle()
      h.fake.insert(TASK, taskValues(50))
      h.transport.join(channel, false)
      await advance(REJOIN_JITTER_MS)
      if (loading) {
        // Вигляд у польоті: вимога чекає його осідання.
        expect(started).toEqual(["M5"])
        h.fake.hold = undefined
        const load = h.fake.take(isPage)
        load.answer(load.issuedAt)
        await settle()
      }
      const snap = h.handle.getSnapshot()
      expect(started).toEqual(loading ? ["M5", "R13"] : ["R13"])
      expect(snap.chain).toBe(loading ? 2 : 1)
      expect([...chains].filter((n) => n !== 1)).toEqual(loading ? [2] : [])
      expect(keysIn(snap)).toEqual([key(1), key(2), key(3)])
      expect(snap).toMatchObject({ status: "ready", hasNewRows: true })
      expect(snap.staleComposition).toBeUndefined()
    }
  )

  it("a wave during the first load of a window: the load repeats itself once and shows the new row in its place", async () => {
    const h = await open(keysView(key(3)))
    h.fake.hold = (read) => isPage(read)
    const view = h.core.view({ kind: "window", object: TASK })
    const started: string[] = []
    h.inspect.watchAttempts((event) => {
      if (
        event.phase === "started" &&
        (event.kind === "load" || event.kind === "page")
      )
        started.push(event.site)
    })
    view.subscribe(() => {})
    await settle()
    h.fake.insert(TASK, taskValues(0))
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    const load = h.fake.take(isPage)
    h.fake.hold = undefined
    const from = h.fake.log.length
    load.answer(load.issuedAt)
    await settle()
    expect(started).toEqual(["M1", "M7"])
    expect(h.fake.log.slice(from).filter(isPage)).toHaveLength(1)
    expect(keysIn(view.getSnapshot())).toEqual([key(0), key(1), key(2), key(3)])
    expect(view.getSnapshot()).toMatchObject({
      status: "ready",
      hasNewRows: false,
    })
  })

  // Знімок показує вимогу за видимістю: перехід її змінює й без запису.
  it("keeps the requirement of a visible view whose wave read failed and shows it once the view turns invisible", async () => {
    const h = await open(full)
    h.fake.mode = "manual"
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.fake.take(0).fail("command.unavailable")
    h.fake.mode = "auto"
    await settle()
    // Видимий вигляд вимогу має, але знімок її не показує.
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
    h.core.setVisible(full, false)
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
    const from = h.fake.requests.length
    h.core.setVisible(full, true)
    await settle()
    // Збій читання повторює пауза збоїв, а не перехід у видимість
    // (`requirementPending`, `client-data.md` «Ціль і вимога»): вимога стоїть, читання — у строк.
    expect(requestsSince(h, from)).toHaveLength(0)
    // До кінця паузи — стан збою й непідтверджений склад, а не чистий кадр.
    expect(h.handle.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.unavailable" },
      staleComposition: true,
    })
    await advance(failurePause(1, DEFAULT_CORE_LIMITS.revalidateIntervalMs))
    expect(requestsSince(h, from)).toHaveLength(1)
    expect(h.handle.getSnapshot().needsRefresh).toBe(false)
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    expect(h.handle.getSnapshot().status).toBe("ready")
  })

  it("shows the requirement of a view left without subscribers", async () => {
    const h = await open(keysView(key(1)))
    const view = h.core.view(full)
    const off = view.subscribe(() => {})
    await settle()
    h.fake.mode = "manual"
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    // Читання хвилі обох виглядів збоїть: вимога лишається.
    expect(h.fake.pending).toHaveLength(2)
    while (h.fake.pending.length > 0) h.fake.take(0).fail("command.unavailable")
    h.fake.mode = "auto"
    await settle()
    expect(view.getSnapshot().needsRefresh).toBe(false)
    off()
    expect(view.getSnapshot().needsRefresh).toBe(true)
  })

  it("lifts the disconnect mark only after the re-read settled", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    await settle()
    expect(states(h)).toEqual(["gap"])
    expect(requestsSince(h)).toHaveLength(0)
    h.transport.join(channel, false)
    await settle()
    expect(states(h)).toEqual(["gap"])
    await advance(REJOIN_JITTER_MS)
    expect(requestsSince(h)).toHaveLength(1)
    expect(states(h)).toEqual(["synced"])
  })

  it("sends one request for 19 scopes of Task and the unscoped Plain, whatever the random", async () => {
    const scopes = Array.from({ length: 19 }, (_, n) => scopeN(100 + n))
    const h = await open(full, 3, scopes)
    h.core
      .view({ kind: "keys", object: PLAIN, keys: [key(1)] })
      .subscribe(() => {})
    h.fake.insert(PLAIN, { ref: key(1) })
    await settle()
    const zero = channelTopic({
      kind: "changes",
      scopeKindId: ZERO_UUID,
      scope: ZERO_UUID,
      object: PLAIN_ID,
    })
    expect(h.transport.subscribed().has(zero)).toBe(true)
    const from = h.fake.requests.length
    let n = 0
    vi.spyOn(Math, "random").mockImplementation(() => (n++ % 5) / 5)
    for (const scope of scopes) h.transport.join(channelOf(scope), false)
    h.transport.join(zero, false)
    await advance(REJOIN_JITTER_MS)
    // `version`, `rights`, Task і Plain — один пакет.
    expect(requestsSince(h, from)).toEqual([4])
  })

  it("lifts the mark of a row of an invisible view only when that row is read, and sends nothing for it in the wave", async () => {
    const h = await open(keysView(key(1)))
    const hidden = keysView(key(2))
    const other = h.core.view(hidden)
    other.subscribe(() => {})
    await settle()
    h.core.setVisible(hidden, false)
    const from = h.fake.requests.length
    h.transport.fail({ kind: "transport", channel })
    expect(states(h)).toEqual(["gap"])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    // Невидимому вигляду — лише `needsRefresh`, у пакеті його читання немає.
    expect(other.getSnapshot().needsRefresh).toBe(true)
    expect(h.fake.log.filter((r) => r.request >= from && r.query)).toHaveLength(
      1
    )
    // Рядок, який хвиля прочитала після приєднання, доведено; рядок
    // невидимого вигляду — ні, і склад цього вигляду теж.
    expect(states(h)).toEqual(["synced"])
    expect(gapStates(h.core, other)).toEqual(["gap"])
    expect(other.getSnapshot().staleComposition).toBe(true)
    await advance(20_000)
    expect(gapStates(h.core, other)).toEqual(["gap"])
    h.core.setVisible(hidden, true)
    await advance(0)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(gapStates(h.core, other)).toEqual(["synced"])
    expect(other.getSnapshot().staleComposition).toBeUndefined()
  })

  it("lifts the mark on a later successful re-read after the wave read failed", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.fake.mode = "manual"
    await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
    h.fake.take(0).fail("command.unavailable")
    h.fake.mode = "auto"
    await settle()
    expect(h.handle.getSnapshot().status).toBe("error")
    expect(states(h)).toEqual(["gap"])
    const from = h.fake.requests.length
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.handle.getSnapshot().status).not.toBe("error")
    expect(states(h)).toEqual(["synced"])
    // Знімає саме відстежене читання: нових запитів для цього не було.
    expect(h.fake.requests.length - from).toBe(1)
  })

  it("keeps the marks when the re-read fails and the view goes to error", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.fake.mode = "manual"
    await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
    h.fake.take(0).fail("command.unavailable")
    h.fake.mode = "auto"
    await settle()
    expect(h.handle.getSnapshot().status).toBe("error")
    // Вигляд в `error` не довів, що дані свіжі: позначка «розрив» лишається.
    expect(states(h)).toEqual(["gap"])
  })

  it("sends one request for 20 channels of one window, whatever the random", async () => {
    const scopes = Array.from({ length: 20 }, (_, n) => scopeN(100 + n))
    const h = await open(full, 3, scopes)
    h.fake.insert(TASK, taskValues(50, { org: scopes[3]! }))
    const from = h.fake.requests.length
    let n = 0
    vi.spyOn(Math, "random").mockImplementation(() => (n++ % 7) / 7)
    for (const scope of scopes) h.transport.join(channelOf(scope), false)
    await advance(REJOIN_JITTER_MS)
    expect(requestsSince(h, from)).toHaveLength(1)
  })

  it.each([0, 0.999999])(
    "fires within the window at random = %s",
    async (value) => {
      vi.spyOn(Math, "random").mockReturnValue(value)
      const h = await open(keysView(key(1)))
      h.transport.join(channel, false)
      await advance(REJOIN_JITTER_MS)
      expect(requestsSince(h)).toHaveLength(1)
    }
  )

  it("does not fire more often than once per REJOIN_JITTER_MS under flapping", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    const h = await open(keysView(key(1)))
    const times: number[] = []
    let seen = h.from
    for (let at = 0; at < 20; at++) {
      h.transport.join(channel, false)
      await advance(300)
      if (h.fake.requests.length > seen) {
        times.push(at)
        seen = h.fake.requests.length
      }
    }
    // 20 × 300 мс = 6 с: хвилі не частіше разу на 2 с (кроки по 300 мс).
    expect(times.length).toBeGreaterThanOrEqual(3)
    expect(times.length).toBeLessThanOrEqual(4)
    for (let i = 1; i < times.length; i++)
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(6)
    expect(requestsSince(h)).toHaveLength(times.length)
  })

  it("sends one request before the jitter (the open view) and one after it", async () => {
    const h = harness()
    seed(h.fake, 1, 2)
    h.core.view(keysView(key(1))).subscribe(() => {})
    await settle()
    const mount = h.fake.requests.length
    expect(mount).toBeGreaterThan(0)
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(h.fake.requests.length).toBe(mount + 1)
  })

  it("reads nothing on a hidden tab until resume()", async () => {
    const h = await open(keysView(key(1)))
    h.core.suspend()
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    await advance(10 * REJOIN_JITTER_MS)
    expect(requestsSince(h)).toHaveLength(0)
    expect(states(h)).toEqual(["gap"])
    h.core.resume()
    await settle()
    expect(requestsSince(h).length).toBeGreaterThan(0)
    // Хвилю бере `resume()`: вона ж знімає «розрив» після осідання.
    expect(states(h)).toEqual(["synced"])
  })

  it("takes a wave that is not due yet on resume(), and lifts the mark after it", async () => {
    const h = await open(keysView(key(1)))
    h.core.suspend()
    h.transport.fail({ kind: "transport", channel })
    expect(states(h)).toEqual(["gap"])
    h.transport.join(channel, false)
    await advance(1)
    h.core.resume()
    await settle()
    expect(states(h)).toEqual(["synced"])
    expect(requestsSince(h)).toHaveLength(1)
  })

  // Об'єкт, що став несумісним, поки хвиля чекала, пропускає іменована
  // перевірка `fireWave`, а несумісного до приєднання `joinWave` не бере
  // (запит умови шлюзу): ні `commit` позначок, ні слухача, ні сплеску, а
  // `sync()` до спрацювання — як у `main`. Контроль — та сама хвиля без
  // позначки.
  it.each([
    ["live", "live"],
    ["marked stale-client after the join", "after"],
    ["marked stale-client before the join", "before"],
  ] as const)(
    "a wave over an object %s: marks, the signal read and the burst follow the object",
    async (_, mark) => {
      const stale = mark !== "live"
      const h = await open(full)
      const seen: string[] = []
      h.inspect.watchSignalReads((object, signal) => {
        if (signal.by === "wave") seen.push(object)
      })
      const requirementsOf = () =>
        h.inspect
          .sync()
          .filter((t) => t.target.kind === "view")
          .map((t) => t.requirements.map((r) => r.kind))
      if (mark === "before") h.core.staleClient(TASK)
      h.transport.join(channel, false)
      if (mark === "after") h.core.staleClient(TASK)
      await settle()
      // До спрацювання хвиля чекає й над несумісним об'єктом, приєднаним
      // раніше за позначку.
      expect(requirementsOf()).toEqual([
        mark === "before" ? [] : ["channel-rejoin"],
      ])
      const logged = h.log.length
      const from = h.fake.log.length
      await advance(REJOIN_JITTER_MS)
      const bursts = h.log
        .slice(logged)
        .filter((e) => e.kind === "revalidate-burst")
      const taskReads = h.fake.log
        .slice(from)
        .filter((r) => r.query?.object.name === "Task")
      if (stale) {
        expect(seen).toEqual([])
        expect(bursts).toEqual([])
        expect(taskReads).toEqual([])
        // Позначки «склад не підтверджено» хвиля не ставить.
        expect(requirementsOf()).toEqual([[]])
      } else {
        expect(seen).toEqual([TASK])
        expect(bursts).toHaveLength(1)
        expect(taskReads).toHaveLength(1)
      }
    }
  )

  it("sends nothing and leaves no timer when the core closes during the jitter", async () => {
    const h = await open(keysView(key(1)))
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS / 4)
    h.core.close("disposed")
    await advance(10 * REJOIN_JITTER_MS)
    expect(requestsSince(h)).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("recovered: true is not trusted for freshness", () => {
  it("joins the wave: the mark stays until the jitter, then one re-read lifts it", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, true)
    await advance(REJOIN_JITTER_MS / 2 - 1)
    // Тиші після `recovered` немає, що її можна було б брати за доказ свіжості.
    expect(states(h)).toEqual(["gap"])
    expect(requestsSince(h)).toHaveLength(0)
    await advance(1)
    expect(requestsSince(h)).toHaveLength(1)
    expect(states(h)).toEqual(["synced"])
  })

  it.each([
    ["recovered, then not", true, false],
    ["not recovered, then recovered", false, true],
  ])(
    "lifts no mark before the wave when two joins follow a gap (%s)",
    async (_, first, second) => {
      const h = await open(keysView(key(1), key(2)))
      h.fake.edit(TASK, key(2), { title: "missed" })
      h.transport.fail({ kind: "transport", channel })
      h.transport.join(channel, first)
      h.transport.join(channel, second)
      await advance(REJOIN_JITTER_MS / 2 - 1)
      expect(states(h)).toEqual(["gap", "gap"])
      expect(requestsSince(h)).toHaveLength(0)
      await advance(1)
      expect(requestsSince(h)).toHaveLength(1)
      expect(states(h)).toEqual(["synced", "synced"])
      expect(h.handle.getSnapshot().rows[1]).toMatchObject({
        values: { title: "missed" },
      })
    }
  )

  // `client-data.md` «Ціль і вимога»: вимога, поставлена видимому вигляду, чиє перше завантаження
  // в польоті, лишається після нього (readEpoch < e) — той самий політ читає
  // ще раз, а не чекає інтервалу.
  it.each(["wave", "invalidate"] as const)(
    "re-reads a visible view whose first load was in flight when the %s raised the requirement",
    async (by) => {
      const h = await open(keysView(key(3)))
      if (by === "wave") {
        h.transport.join(channel, false)
        await advance(REJOIN_JITTER_MS)
      }
      h.fake.mode = "manual"
      const view = h.core.view(keysView(key(1), key(2)))
      view.subscribe(() => {})
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      if (by === "wave") {
        h.transport.join(channel, false)
        await advance(REJOIN_JITTER_MS)
      } else {
        h.transport.emit(channel, {
          id: "9401",
          object: task.id,
          op: "invalidate",
        })
        await advance(QUIET_MS)
      }
      const from = h.fake.requests.length
      h.fake.mode = "auto"
      h.fake.deliverAll()
      await settle()
      expect(view.getSnapshot().status).toBe("ready")
      expect(view.getSnapshot().staleComposition).toBeUndefined()
      // Той самий політ — одне повторне читання, без інтервалу.
      expect(h.fake.requests.length).toBeGreaterThan(from)
    }
  )

  // `client-data.md` «Ціль і вимога»: системне перечитування підтверджує весь вигляд — те саме
  // правило, що в завантаження (`requirementPending`): вимога, поставлена,
  // поки воно летіло, лишається після нього (startEpoch < e), і той самий
  // системний шлях читає ще раз, а не чекає інтервалу; склад не змінюється.
  it.each(["wave", "invalidate"] as const)(
    "re-reads a visible view whose system re-read was in flight when the %s raised the requirement",
    async (by) => {
      const h = await open(keysView(key(1), key(2)))
      h.fake.mode = "manual"
      const reread = h.core.revalidate(TASK, { visibleOnly: true })
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      if (by === "wave") {
        h.transport.join(channel, false)
        await advance(REJOIN_JITTER_MS)
      } else {
        h.transport.emit(channel, {
          id: "9402",
          object: task.id,
          op: "invalidate",
        })
        await advance(QUIET_MS)
      }
      const from = h.fake.requests.length
      h.fake.mode = "auto"
      h.fake.deliverAll()
      await reread
      await settle()
      expect(h.handle.getSnapshot().status).toBe("ready")
      expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
      expect(keysIn(h.handle.getSnapshot())).toEqual([key(1), key(2)])
      // Повтор — системним шляхом: читань вигляду після відповіді — одне.
      expect(requestsSince(h, from)).toHaveLength(1)
    }
  )

  it("keeps the mark when a recovered invalidate settles only an invisible view", async () => {
    const h = await open(keysView(key(1)))
    h.core.setVisible(keysView(key(1)), false)
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, true)
    h.transport.emit(channel, {
      id: "9101",
      object: task.id,
      op: "invalidate",
    })
    await advance(QUIET_MS)
    expect(states(h)).toEqual(["gap"])
    // І хвиля невидимому вигляду дає лише `needsRefresh`: рядок не прочитано.
    await advance(REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["gap"])
    expect(h.handle.getSnapshot().needsRefresh).toBe(true)
  })

  it("does not stick: a view in error recovers by a later successful re-read", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, true)
    h.fake.mode = "manual"
    await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
    h.fake.take(0).fail("command.unavailable")
    h.fake.mode = "auto"
    await settle()
    expect(h.handle.getSnapshot().status).toBe("error")
    expect(states(h)).toEqual(["gap"])
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(states(h)).toEqual(["synced"])
  })
})

describe("refusals and breaks", () => {
  it("purges the pair of a refused channel with no request, and does not re-subscribe it", async () => {
    const h = await open(keysView(key(1)))
    const calls = vi.spyOn(h.transport, "subscribe")
    h.transport.fail({ kind: "auth", channel })
    await advance(REJOIN_JITTER_MS)
    expect(requestsSince(h)).toHaveLength(0)
    // Пара зникла з пам'яті: вигляд лишається, рядків у ньому немає.
    expect(h.handle.getSnapshot().rows).toEqual([])
    expect(h.inspect.rowCount()).toBe(0)
    expect(h.transport.subscribed().has(channel)).toBe(false)
    expect(calls).not.toHaveBeenCalled()
  })

  it("a channel refused after a gap drops its rows in the same turn: no frame shows them", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    await settle()
    expect(states(h)).toEqual(["gap"])
    const frames: string[][] = []
    h.handle.subscribe(() => frames.push(states(h)))
    h.transport.fail({ kind: "auth", channel })
    // Синхронно, до будь-якої мікрозадачі: рядків без прав уже немає.
    expect(states(h)).toEqual([])
    await settle()
    expect(frames.length).toBeGreaterThan(0)
    for (const frame of frames) expect(frame).toEqual([])
  })

  it("purges an unscoped object by ZERO_UUID", async () => {
    const h = harness()
    h.fake.insert(PLAIN, { ref: key(1) })
    const handle = h.core.view({ kind: "keys", object: PLAIN, keys: [key(1)] })
    handle.subscribe(() => {})
    await settle()
    const zero = channelTopic({
      kind: "changes",
      scopeKindId: ZERO_UUID,
      scope: ZERO_UUID,
      object: PLAIN_ID,
    })
    expect(h.transport.subscribed().has(zero)).toBe(true)
    const from = h.fake.requests.length
    h.transport.fail({ kind: "auth", channel: zero })
    await settle()
    expect(handle.getSnapshot().rows).toEqual([])
    expect(h.fake.requests.length).toBe(from)
  })

  it("drops the unclosed batch of a refused channel", async () => {
    const h = await open(keysView(key(1)))
    const version = h.fake.edit(TASK, key(1), { title: "new" })
    h.transport.emit(channel, {
      id: "7001",
      object: task.id,
      op: "update",
      keys: { id: key(1) },
      row_ver: version,
    })
    h.transport.fail({ kind: "auth", channel })
    await advance(QUIET_MS)
    expect(keyReads(h)).toHaveLength(0)
  })

  it("sends one version request for auth without a channel, however many in one microtask", async () => {
    const h = await open(keysView(key(1)))
    for (let i = 0; i < 5; i++) h.transport.fail({ kind: "auth" })
    await settle()
    expect(requestsSince(h)).toHaveLength(1)
    expect(h.fake.log.filter((r) => r.request >= h.from)).toHaveLength(0)
  })

  it("marks the rows of the channel on a transport error with no request, and all rows without a channel", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport" })
    await advance(REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["gap"])
    expect(requestsSince(h)).toHaveLength(0)
  })

  it("closes the core with connection-refused on a final auth", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "auth", final: true })
    await settle()
    expect(h.handle.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "connection-refused",
    })
    expect(requestsSince(h)).toHaveLength(0)
  })
})

describe("a refused connection closes the runtime", () => {
  function world() {
    const fake = createFakeSource({ objects: [task, org] })
    fake.rightsSnapshot = {
      userId: USER,
      scopeSets: [{ scopeKind: SCOPE_KIND_ID, scope: S }],
      rights: [read(S)],
      members: [],
      heldContainers: [],
      dimensionValues: [],
    }
    fake.rightsVersion = "1".repeat(64)
    seed(fake, 1, 1)
    const wire = async (body: { request: unknown }) => {
      const { items } = body.request as { items: unknown[] }
      const rows = await fake.adapter.read(
        items as Parameters<typeof fake.adapter.read>[0]
      )
      return {
        ok: true as const,
        value: { ...rows, epoch: null },
        serverHash: SERVER_HASH,
      }
    }
    const transport = createFakeSignalTransport()
    const onSessionChanged = vi.fn()
    const runtime = createDataRuntime({
      catalog: {
        ...clientCatalog(),
        objects: [task, org],
        rightsSnapshot: true,
      },
      transport: wire,
      subject: "user-1",
      signals: () => transport,
      log: () => {},
      onSessionChanged,
    })
    return { runtime, transport, onSessionChanged }
  }

  it("answers a mutation and a request with command.unavailable, not unauthenticated", async () => {
    const { runtime, transport, onSessionChanged } = world()
    const { core, send } = runtimeHandleOf(runtime)
    const handle = core.view(keysView(key(1)))
    handle.subscribe(() => {})
    await settle()
    transport.fail({ kind: "auth", final: true })
    await settle()
    expect(runtime.disposed).toBe(true)
    expect(transport.closed()).toBe(true)
    expect(handle.getSnapshot()).toMatchObject({
      status: "purged",
      reason: "connection-refused",
    })
    const mutation = core.update(
      TASK,
      key(1),
      { title: "x" },
      { expectedVersion: 1 }
    )
    await expect(mutation.settled).resolves.toMatchObject({
      ok: false,
      error: { code: "command.unavailable" },
    })
    await expect(send({ type: "read", items: [] })).rejects.toMatchObject({
      error: { code: "command.unavailable" },
    })
    expect(onSessionChanged).not.toHaveBeenCalled()
  })
})

describe("a newer gap is not lifted by an older wave", () => {
  const hiddenSpec = keysView(key(2))
  async function withHiddenView() {
    const h = await open(keysView(key(1)))
    const other = h.core.view(hiddenSpec)
    other.subscribe(() => {})
    await settle()
    h.core.setVisible(hiddenSpec, false)
    return h
  }

  it("keeps the mark of a new transport gap when the row is read later without a new join", async () => {
    const h = await withHiddenView()
    h.transport.fail({ kind: "transport", channel })
    expect(states(h)).toEqual(["gap"])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["synced"])
    await advance(5_000)
    // Новий розрив без нового `onSubscribed`.
    h.transport.fail({ kind: "transport", channel })
    await settle()
    h.core.setVisible(hiddenSpec, true)
    await advance(0)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    // Вигляд ключа 1 читався до нового розриву: позначка лишається.
    expect(states(h)).toEqual(["gap"])
  })

  it("keeps the mark of a new gap when the wave read failed earlier and a view recovers", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.fake.mode = "manual"
    await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
    h.fake.take(0).fail("command.unavailable")
    h.fake.mode = "auto"
    await settle()
    h.transport.fail({ kind: "transport", channel })
    await settle()
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(states(h)).toEqual(["gap"])
  })

  it("keeps the mark of a gap that came while the wave read was in flight", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.fake.mode = "manual"
    await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
    h.transport.fail({ kind: "transport", channel })
    await settle()
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await settle()
    expect(states(h)).toEqual(["gap"])
  })

  it.each([
    ["of the channel", { kind: "transport", channel } as const],
    ["without a channel", { kind: "transport" } as const],
  ])(
    "keeps the mark when a new gap %s comes before the jitter of the wave",
    async (_, error) => {
      const h = await open(keysView(key(1)))
      h.transport.fail({ kind: "transport", channel })
      h.transport.join(channel, false)
      h.transport.fail(error)
      await advance(REJOIN_JITTER_MS)
      expect(requestsSince(h)).toHaveLength(1)
      expect(states(h)).toEqual(["gap"])
    }
  )

  it("keeps the mark when a new gap comes after a recovered join, before the jitter", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, true)
    h.transport.fail({ kind: "transport", channel })
    await advance(REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["gap"])
  })

  it("a view that fails after the wave read keeps its proved row; the other row waits for its own read", async () => {
    const h = await withHiddenView()
    const other = h.core.view(hiddenSpec)
    h.transport.fail({ kind: "transport", channel })
    expect(states(h)).toEqual(["gap"])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["synced"])
    // Вигляд ключа 1 уже прочитано після приєднання; збій пізнішого читання
    // доказу не відбирає.
    h.fake.mode = "manual"
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    h.fake.take(0).fail("command.unavailable")
    h.fake.mode = "auto"
    await settle()
    expect(h.handle.getSnapshot().status).toBe("error")
    expect(states(h)).toEqual(["synced"])
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    expect(gapStates(h.core, other)).toEqual(["gap"])
    h.core.setVisible(hiddenSpec, true)
    h.core.setVisible(keysView(key(1)), false)
    await advance(0)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(gapStates(h.core, other)).toEqual(["synced"])
  })
})

describe("the disconnect mark and the composition on session epochs", () => {
  it("lifts the mark by a read after the last join when an older wave read answers last", async () => {
    const h = await open(keysView(key(1)))
    const v1 = keysView(key(1))
    const v2 = keysView(key(2))
    h.core.view(v2).subscribe(() => {})
    await settle()
    h.core.setVisible(v2, false)
    // Хвиля A: читання вигляду ключа 1 затримане.
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.fake.mode = "manual"
    await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
    expect(h.fake.pending.length).toBe(1)
    const slowA = h.fake.take(0)
    h.fake.mode = "auto"
    // Новий розрив і приєднання — хвиля B, перед нею видимість міняється.
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.core.setVisible(v1, false)
    h.core.setVisible(v2, true)
    await advance(0)
    await advance(2 * REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["gap"])
    // Читання хвилі A почалось до другого розриву: не доводить нічого.
    slowA.answer()
    await settle()
    expect(states(h)).toEqual(["gap"])
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    h.core.setVisible(v1, true)
    await advance(0)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(states(h)).toEqual(["synced"])
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
  })

  it("does not take a read started before the gap in the same clock tick for proof", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0)
    const h = await open(keysView(key(1)))
    await advance(5)
    h.fake.mode = "manual"
    void h.core.revalidate(TASK, { visibleOnly: true })
    await Promise.resolve()
    expect(h.fake.pending.length).toBe(1)
    // Той самий такт годинника: розрив і тихе приєднання.
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.core.setVisible(keysView(key(1)), false)
    h.fake.deliverAll()
    h.fake.mode = "auto"
    await settle()
    expect(h.handle.getSnapshot().status).not.toBe("error")
    expect(states(h)).toEqual(["gap"])
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
  })

  it("marks a row read between fail and join: an edit in the gap is not shown synced", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport", channel })
    await settle()
    const second = h.core.view(keysView(key(2)))
    second.subscribe(() => {})
    await settle()
    expect(gapStates(h.core, second)).toEqual(["gap"])
    // Правка в розриві: сигнал не дійшов.
    h.fake.edit(TASK, key(2), { title: "missed" })
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(gapStates(h.core, second)).toEqual(["gap"])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(gapStates(h.core, second)).toEqual(["synced"])
    expect(second.getSnapshot().rows[0]).toMatchObject({
      state: "synced",
      values: { title: "missed" },
    })
  })

  it("keeps the composition unconfirmed after a missed create until a read after the join", async () => {
    const h = await open(full)
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    h.transport.fail({ kind: "transport", channel })
    await settle()
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    // Створення в розриві: сигнал не дійшов.
    h.fake.insert(TASK, taskValues(4, { status: null, subject: null }))
    h.transport.join(channel, true)
    await settle()
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    await advance(REJOIN_JITTER_MS)
    expect(h.handle.getSnapshot()).toMatchObject({ hasNewRows: true })
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
  })

  it("keeps the composition of a first load started before the gap unconfirmed", async () => {
    const h = await open(keysView(key(1)))
    h.fake.mode = "manual"
    const list = h.core.view(full)
    list.subscribe(() => {})
    await Promise.resolve()
    h.transport.fail({ kind: "transport", channel })
    h.transport.join(channel, false)
    h.core.setVisible(full, false)
    h.fake.deliverAll()
    h.fake.mode = "auto"
    await settle()
    expect(list.getSnapshot().status).toBe("ready")
    expect(list.getSnapshot().staleComposition).toBe(true)
  })

  it("keeps the composition unconfirmed when the only successful read started before the gap", async () => {
    const h = await open(full)
    h.fake.mode = "manual"
    void h.core.revalidate(TASK, { visibleOnly: true })
    await Promise.resolve()
    h.transport.fail({ kind: "transport", channel })
    h.fake.insert(TASK, taskValues(4, { status: null, subject: null }))
    h.transport.join(channel, false)
    h.core.setVisible(full, false)
    h.fake.deliverAll()
    h.fake.mode = "auto"
    await settle()
    expect(h.handle.getSnapshot().status).not.toBe("error")
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
  })

  it("an unsubscribed channel keeps the mark of an include target until a read after the release", async () => {
    const h = harness()
    h.fake.rightsSnapshot = {
      ...h.fake.rightsSnapshot!,
      rights: [
        ...h.fake.rightsSnapshot!.rights,
        { ...read(S), object: "organization" },
      ],
    }
    h.fake.insert(ORG, { ref: S })
    h.fake.insert(TASK, taskValues(1, { org: S }))
    const tasks = h.core.view({ kind: "full", object: TASK, include: ["org"] })
    tasks.subscribe(() => {})
    const orgs: ViewSpec = { kind: "keys", object: ORG, keys: [S] }
    const off = h.core.view(orgs).subscribe(() => {})
    await settle()
    const orgChannel = channelTopic({
      kind: "changes",
      scopeKindId: SCOPE_KIND_ID,
      scope: S,
      object: org.id,
    })
    expect(h.transport.subscribed().has(orgChannel)).toBe(true)
    h.transport.fail({ kind: "transport", channel: orgChannel })
    await settle()
    const target = () => {
      const row = tasks.getSnapshot().rows[0]
      const ref = !isValued(row) ? undefined : row?.refs?.org
      return ref ? gapStateOf(h.core, ORG, ref) : undefined
    }
    expect(target()).toBe("gap")
    off()
    // Відписка — після затримки звільнення, до будь-якого перечитування.
    await advance(1_000)
    expect(h.transport.subscribed().has(orgChannel)).toBe(false)
    expect(target()).toBe("gap")
    // Відпущений канал сигналів не чекає: читання цілі після відпускання
    // доводить її на свою мить (такт інтервалу перечитує вигляд з цілями).
    await advance(60_000)
    expect(target()).toBe("synced")
  })
})

describe("held and released channels (liveness, R-a…R-c)", () => {
  const S2 = scopeN(2)
  const rightsOf = (scopeSets: readonly string[], reads = scopeSets) => ({
    userId: USER,
    scopeSets: scopeSets.map((scope) => ({ scopeKind: SCOPE_KIND_ID, scope })),
    rights: reads.map(read),
    members: [],
    heldContainers: [],
    dimensionValues: [],
  })
  let version = 2
  const replaceRights = async (
    h: Pick<Opened, "fake" | "core">,
    scopeSets: readonly string[],
    reads?: readonly string[],
    snapshot: typeof rightsOf = rightsOf
  ) => {
    h.fake.rightsSnapshot = snapshot(scopeSets, reads)
    // Версія не повторює ні попередньої, ні початкової («1»×64): інакше
    // заміни не буде.
    h.fake.rightsVersion = (version++).toString(16).padStart(64, "0")
    h.core.requestRights()
    await settle()
    await advance(1_000)
  }
  const withOrgTarget = async () => {
    const h = harness()
    h.fake.rightsSnapshot = {
      ...h.fake.rightsSnapshot!,
      rights: [
        ...h.fake.rightsSnapshot!.rights,
        { ...read(S), object: "organization" },
      ],
    }
    return h
  }

  it("A: a channel dropped by a rights replacement does not keep the composition unconfirmed after a connection gap", async () => {
    const h = await open(full, 3, [S, S2])
    const dropped = channelOf(S2)
    h.transport.join(channel, false)
    h.transport.join(dropped, false)
    await advance(REJOIN_JITTER_MS)
    await replaceRights(h, [S])
    expect(h.transport.subscribed().has(dropped)).toBe(false)
    h.transport.fail({ kind: "transport" })
    expect(states(h)).toEqual(["gap", "gap", "gap"])
    await settle()
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["synced", "synced", "synced"])
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
  })

  it("A2: a gap of a channel that is then dropped does not stick the composition", async () => {
    const h = await open(full, 3, [S, S2])
    const dropped = channelOf(S2)
    h.transport.join(channel, false)
    h.transport.join(dropped, false)
    await advance(REJOIN_JITTER_MS)
    h.transport.fail({ kind: "transport", channel: dropped })
    await settle()
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    await replaceRights(h, [S])
    // Відпущений у розриві канал судить склад точково: до читання після
    // відпускання склад непідтверджений, після нього — не застрягає.
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
    expect(states(h)).toEqual(["synced", "synced", "synced"])
  })

  it("B: a connection gap does not mark an include target of an object the receiver holds no channel for", async () => {
    const h = await withOrgTarget()
    h.fake.insert(ORG, { ref: S })
    h.fake.insert(TASK, taskValues(1, { org: S }))
    const tasks = h.core.view({ kind: "full", object: TASK, include: ["org"] })
    tasks.subscribe(() => {})
    await settle()
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    const target = () => {
      const row = tasks.getSnapshot().rows[0]
      const ref = !isValued(row) ? undefined : row?.refs?.org
      return ref ? gapStateOf(h.core, ORG, ref) : undefined
    }
    h.transport.fail({ kind: "transport" })
    await settle()
    expect(target()).toBe("synced")
    expect(gapStates(h.core, tasks)).toEqual(["gap"])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(target()).toBe("synced")
    expect(gapStates(h.core, tasks)).toEqual(["synced"])
  })

  it("B2: an include target first read after a connection gap is not marked", async () => {
    const h = await withOrgTarget()
    h.fake.insert(TASK, taskValues(1, {}))
    const tasks = h.core.view({ kind: "full", object: TASK, include: ["org"] })
    tasks.subscribe(() => {})
    await settle()
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.transport.fail({ kind: "transport" })
    expect(gapStates(h.core, tasks)).toEqual(["gap"])
    await settle()
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.fake.insert(ORG, { ref: S })
    h.fake.insert(TASK, taskValues(2, { org: S }))
    tasks.showNew()
    await settle()
    const rows = tasks.getSnapshot().rows
    expect(
      rows.map((r) => {
        const ref = isValued(r) ? r.refs?.org : undefined
        return ref ? gapStateOf(h.core, ORG, ref) : null
      })
    ).toEqual(["synced", "synced"])
  })

  it("C: a connection gap before the first onSubscribed counts for the held channel", async () => {
    const h = await open(keysView(key(1)))
    h.transport.fail({ kind: "transport" })
    await settle()
    expect(states(h)).toEqual(["gap"])
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    expect(states(h)).toEqual(["synced"])
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
  })

  it("judges a released channel point-in-time: a create lost in a gap keeps the composition unconfirmed until a read after the release", async () => {
    const h = await open(full, 3, [S, S2])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.transport.fail({ kind: "transport", channel })
    await settle()
    h.fake.insert(TASK, taskValues(4, { status: null, subject: null }))
    await replaceRights(h, [S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(false)
    expect(h.handle.getSnapshot().staleComposition).toBe(true)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.handle.getSnapshot()).toMatchObject({ hasNewRows: true })
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
  })

  it("keeps the entry of a released channel without rows while an empty view is unconfirmed by it (Codex)", async () => {
    // Порожній `full` скоупленого `publicRead`: рядків каналу в сховищі
    // немає, а створення в розриві пройшло повз.
    const transport = createFakeSignalTransport()
    const h = setup({
      rightsSnapshot: true,
      signals: transport,
      objects: [{ ...task, publicRead: "anon" as const }, org],
    })
    h.fake.rightsSnapshot = rightsOf([S, S2])
    h.fake.rightsVersion = "1".repeat(64)
    const handle = h.core.view(full)
    handle.subscribe(() => {})
    await settle()
    expect(transport.subscribed().has(channel)).toBe(true)
    transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    transport.fail({ kind: "transport", channel })
    await settle()
    h.fake.insert(TASK, taskValues(1, { status: null, subject: null }))
    h.fake.rightsSnapshot = rightsOf([S2], [S, S2])
    h.fake.rightsVersion = "2".repeat(64)
    h.core.requestRights()
    await settle()
    await advance(1_000)
    expect(transport.subscribed().has(channel)).toBe(false)
    expect(handle.getSnapshot()).toMatchObject({ status: "ready", rows: [] })
    expect(handle.getSnapshot().staleComposition).toBe(true)
    expect(coreInternals(h.core).epochs.releasedAt(channel)).toBeGreaterThan(0)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(handle.getSnapshot()).toMatchObject({ hasNewRows: true })
    expect(handle.getSnapshot().staleComposition).toBeUndefined()
    // Доведений і без рядків — запис забуто на такті.
    await advance(60_000)
    expect(coreInternals(h.core).epochs.releasedAt(channel)).toBe(0)
  })

  // `realtime.md` «Свіжість після розриву»: читання в польоті ще запише рядки каналу — запис
  // відпущеного каналу тримається, хоч сховище їх поки не має.
  it("keeps the entry of a released channel without rows while a view read that will write its row is in flight", async () => {
    const h = await open(keysView(key(9)), 3, [S, S2])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.fake.mode = "manual"
    const spec = keysView(key(1))
    const view = h.core.view(spec)
    view.subscribe(() => {})
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    await replaceRights(h, [S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(false)
    await advance(60_000)
    expect(coreInternals(h.core).epochs.releasedAt(channel)).toBeGreaterThan(0)
    h.fake.take(0).answer()
    h.fake.mode = "auto"
    await settle()
    expect(gapStates(h.core, view)).toEqual(["synced"])
    // Правка без нагляду: повторна підписка з записом позначає рядок.
    h.fake.edit(TASK, key(1), { title: "missed" })
    await replaceRights(h, [S], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(true)
    expect(gapStates(h.core, view)).toEqual(["gap"])
  })

  // `realtime.md` «Свіжість після розриву»: читання сторінки вікна в польоті ще запише рядки
  // каналу — вікно, чиї рядки поки лише з іншого скоупу, тримає запис.
  it("keeps the entry of a released channel without rows while a window page read that will write its row is in flight", async () => {
    const transport = createFakeSignalTransport()
    const h = setup({
      rightsSnapshot: true,
      signals: transport,
      objects: [task, org],
      limits: { windowPage: 2 },
    })
    h.fake.rightsSnapshot = rightsOf([S, S2])
    h.fake.rightsVersion = "1".repeat(64)
    h.fake.insert(TASK, taskValues(1, { org: S2 }))
    h.fake.insert(TASK, taskValues(2, { org: S2 }))
    h.fake.insert(TASK, taskValues(3))
    const win = h.core.view({ kind: "window", object: TASK })
    win.subscribe(() => {})
    await settle()
    transport.join(channel, false)
    transport.join(channelOf(S2), false)
    await advance(REJOIN_JITTER_MS)
    expect(win.getSnapshot().rows.map((r) => r.key)).toEqual([key(1), key(2)])
    h.fake.mode = "manual"
    win.loadAfter()
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    await replaceRights(h, [S2], [S, S2])
    expect(transport.subscribed().has(channel)).toBe(false)
    h.fake.mode = "auto"
    h.fake.take(0).answer()
    await settle()
    expect(gapStates(h.core, win)).toEqual(["synced", "synced", "synced"])
    // Правка без нагляду: повторна підписка з записом позначає рядок сторінки.
    h.fake.edit(TASK, key(3), { title: "missed" })
    await replaceRights(h, [S, S2], [S, S2])
    expect(transport.subscribed().has(channel)).toBe(true)
    expect(gapStates(h.core, win)).toEqual(["synced", "synced", "gap"])
  })

  // `realtime.md` «Свіжість після розриву»: читання ключів приймача в польоті ще запише рядок, що
  // переїхав у скоуп відпущеного каналу, — запис тримається до його осідання.
  it("keeps the entry of a released channel without rows while a receiver key read that will write its row is in flight", async () => {
    const h = harness([S, S2])
    h.fake.insert(TASK, taskValues(1, { org: S2 }))
    const spec = keysView(key(1))
    const view = h.core.view(spec)
    view.subscribe(() => {})
    await settle()
    h.transport.join(channel, false)
    h.transport.join(channelOf(S2), false)
    await advance(REJOIN_JITTER_MS)
    expect(gapStates(h.core, view)).toEqual(["synced"])
    // Рядок переїжджає зі скоупу S2 у S; сигнал — читання ключа в польоті.
    const moved = h.fake.edit(TASK, key(1), { org: S })
    h.fake.mode = "manual"
    h.transport.emit(channel, {
      id: "9301",
      object: task.id,
      op: "update",
      keys: { id: key(1) },
      row_ver: moved,
    })
    await advance(QUIET_MS)
    expect(h.fake.pending).toHaveLength(1)
    await replaceRights(h, [S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(false)
    h.fake.mode = "auto"
    h.fake.take(0).answer()
    await settle()
    expect(gapStates(h.core, view)).toEqual(["synced"])
    // Правка без нагляду: повторна підписка з записом позначає рядок.
    h.fake.edit(TASK, key(1), { title: "missed" })
    await replaceRights(h, [S, S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(true)
    expect(gapStates(h.core, view)).toEqual(["gap"])
  })

  // `realtime.md` «Свіжість після розриву», з цілями `include`: читання вигляду іншого об'єкта, що
  // включає організацію, ще запише її рядок — запис каналу організації
  // тримається, хоч її власний вигляд рядків не має.
  const withOrgRights = (
    scopeSets: readonly string[],
    reads: readonly string[] = scopeSets
  ) => ({
    ...rightsOf(scopeSets, reads),
    rights: reads.flatMap((scope) => [
      read(scope),
      { ...read(scope), object: "organization" },
    ]),
  })
  const orgChannelOf = (scope: string) =>
    channelTopic({
      kind: "changes",
      scopeKindId: SCOPE_KIND_ID,
      scope,
      object: org.id,
    })
  const includeTarget = async (answerBeforeRelease: boolean) => {
    const h = harness([S, S2])
    h.fake.rightsSnapshot = withOrgRights([S, S2])
    h.fake.insert(ORG, { ref: S })
    h.fake.insert(TASK, taskValues(1, { org: S }))
    const orgChannel = orgChannelOf(S)
    // Власний вигляд організації без рядків: канал утримується, а рядків
    // каналу в сховищі немає.
    h.core
      .view({ kind: "keys", object: ORG, keys: [key(77)] })
      .subscribe(() => {})
    await settle()
    expect(h.transport.subscribed().has(orgChannel)).toBe(true)
    h.transport.join(orgChannel, false)
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.fake.mode = "manual"
    const tasks = h.core.view({ kind: "full", object: TASK, include: ["org"] })
    tasks.subscribe(() => {})
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    if (answerBeforeRelease) {
      h.fake.mode = "auto"
      h.fake.take(0).answer()
      await settle()
    }
    await replaceRights(h, [S2], [S, S2], withOrgRights)
    expect(h.transport.subscribed().has(orgChannel)).toBe(false)
    h.fake.mode = "auto"
    while (h.fake.pending.length > 0) {
      h.fake.take(0).answer()
      await settle()
    }
    const target = () => {
      const row = tasks.getSnapshot().rows[0]
      const ref = !isValued(row) ? undefined : row?.refs?.org
      return ref ? { ...ref, gap: gapStateOf(h.core, ORG, ref) } : undefined
    }
    expect(target()).toMatchObject({ gap: "synced", version: 1 })
    // Правка без нагляду: повторна підписка з записом позначає ціль.
    h.fake.edit(ORG, S, {})
    await replaceRights(h, [S, S2], [S, S2], withOrgRights)
    expect(h.transport.subscribed().has(orgChannel)).toBe(true)
    expect(target()).toMatchObject({ gap: "gap", version: 1 })
  }

  it("keeps the entry of a released channel while a read of another object's view that includes it is in flight", async () => {
    await includeTarget(false)
  })

  it("keeps the entry of a released channel whose row an include read wrote before the release", async () => {
    await includeTarget(true)
  })

  // Одне джерело (`realtime.md` «Свіжість після розриву»): читання знімає свій облік на кожному
  // кінці польоту, інакше запис відпущеного каналу застряг би назавжди.
  const ends = [
    "success",
    "refusal",
    "error",
    "cancel",
    "purge",
    "close",
  ] as const
  it.each(ends)(
    "forgets the entry of a released channel once a read in flight ends by %s",
    async (end) => {
      const transport = createFakeSignalTransport()
      let broken = false
      const h = setup({
        rightsSnapshot: true,
        signals: transport,
        objects: [task, org],
        // Збій читання (не відмова сервера): відповідь джерела відхилено.
        adapter: (fake) => ({
          capabilities: fake.adapter.capabilities,
          read: async (items) => {
            const result = await fake.adapter.read(items)
            if (broken) throw new Error("network")
            return result
          },
        }),
      })
      h.fake.rightsSnapshot = rightsOf([S, S2])
      h.fake.rightsVersion = "1".repeat(64)
      h.fake.insert(TASK, taskValues(1, { org: S2 }))
      const internals = coreInternals(h.core)
      h.core.view(keysView(key(9))).subscribe(() => {})
      await settle()
      transport.join(channel, false)
      await advance(REJOIN_JITTER_MS)
      h.fake.mode = "manual"
      const off = h.core.view(keysView(key(1))).subscribe(() => {})
      await settle()
      expect(h.fake.pending).toHaveLength(1)
      await replaceRights(h, [S2], [S, S2])
      expect(transport.subscribed().has(channel)).toBe(false)
      expect(internals.pendingWrites(TASK)).toBeGreaterThan(0)
      expect(internals.epochs.releasedAt(channel)).toBeGreaterThan(0)
      if (end === "cancel") {
        off()
        await advance(DEFAULT_CORE_LIMITS.releaseDelayMs)
      }
      if (end === "purge") await replaceRights(h, [S2], [S])
      if (end === "close") h.core.close("disposed")
      if (end === "error") broken = true
      h.fake.mode = "auto"
      while (h.fake.pending.length > 0) {
        const read = h.fake.take(0)
        if (end === "refusal") read.fail("command.unavailable")
        else read.answer()
        await settle()
      }
      broken = false
      await settle()
      // Закрите ядро такту не має: лишається лише облік.
      if (end !== "close") {
        // Такт приймача забуває запис без рядків каналу й без читань у польоті.
        await advance(60_000)
        expect(internals.epochs.releasedAt(channel)).toBe(0)
      }
      expect(internals.pendingWrites(TASK)).toBe(0)
    }
  )

  // Облік — на кожне читання окремо: кінець одного не знімає облік іншого,
  // що ще летить і запише рядок каналу.
  it("keeps the entry of a released channel while a second read is in flight after the first one ended", async () => {
    const h = await open(keysView(key(9)), 0, [S, S2])
    h.fake.insert(TASK, taskValues(1, { org: S2 }))
    h.fake.insert(TASK, taskValues(2))
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.fake.mode = "manual"
    const first = h.core.view(keysView(key(1)))
    first.subscribe(() => {})
    await settle()
    const second = h.core.view(keysView(key(2)))
    second.subscribe(() => {})
    await settle()
    expect(h.fake.pending).toHaveLength(2)
    await replaceRights(h, [S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(false)
    h.fake.mode = "auto"
    h.fake.take(0).answer()
    await settle()
    expect(gapStates(h.core, first)).toEqual(["synced"])
    // Такт приймача під час другого читання: запис тримається.
    await advance(60_000)
    h.fake.take(0).answer()
    await settle()
    expect(gapStates(h.core, second)).toEqual(["synced"])
    // Правка без нагляду: повторна підписка з записом позначає рядок.
    h.fake.edit(TASK, key(2), { title: "missed" })
    await replaceRights(h, [S, S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(true)
    expect(gapStates(h.core, second)).toEqual(["gap"])
  })

  it("a release without a gap leaves the composition confirmed", async () => {
    const h = await open(full, 3, [S, S2])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    await replaceRights(h, [S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(false)
    expect(h.handle.getSnapshot().staleComposition).toBeUndefined()
  })

  it("D: unsubscribe, an edit, resubscribe — the stored row is not shown synced with the old value", async () => {
    // Читання лишається, канал знімає лише перелік скоупів.
    const h = await open(keysView(key(1)), 3, [S])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    h.core.setVisible(keysView(key(1)), false)
    await replaceRights(h, [S2], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(false)
    expect(states(h)).toEqual(["synced"])
    h.fake.edit(TASK, key(1), { title: "missed" })
    await replaceRights(h, [S], [S, S2])
    expect(h.transport.subscribed().has(channel)).toBe(true)
    expect(states(h)).toEqual(["gap"])
    h.transport.join(channel, false)
    await advance(REJOIN_JITTER_MS)
    // Невидимий вигляд хвиля не читає: позначка лишається, не старе значення.
    expect(states(h)).toEqual(["gap"])
    h.core.setVisible(keysView(key(1)), true)
    await advance(0)
    await h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(states(h)).toEqual(["synced"])
    expect(h.handle.getSnapshot().rows[0]).toMatchObject({
      state: "synced",
      values: { title: "missed" },
    })
  })
})
