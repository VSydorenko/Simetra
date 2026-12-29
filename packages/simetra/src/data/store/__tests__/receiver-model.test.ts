import fc from "fast-check"
import { channelTopic, type RightsRow } from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SCOPE_KIND_ID } from "../../../model/runtime/__tests__/entries"
import { createFakeSignalTransport } from "../testing/fake-signal-transport"
import type { AttemptEvent } from "../attempts"
import { assertEvaluated, createO2 } from "./o2"
import { trackStored } from "./view-holds"
import { REJOIN_JITTER_MS, QUIET_MS } from "../receiver"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type RowView,
  type ViewHandle,
  type ViewSnapshot,
  type ViewSpec,
} from "../types"
import {
  ORG,
  TASK,
  key,
  org,
  S,
  interruptWithin,
  modelRun,
  settle,
  settleRuns,
  setup,
  task,
  taskValues,
  isValued,
} from "./core-support"
import {
  budgetFor,
  propertyRun,
  searching,
} from "../../../../test/property-run"

/*
 * Модель приймача над справжнім ядром (`docs/architecture/realtime.md`
 * «Приймач»): кроки — правки, створення й видалення на фейковому сервері,
 * розриви й приєднання каналів (`fail`/`join`, `refreshTokens`), заміна
 * переліку скоупів (відпускання й повторна підписка каналу), час,
 * видимість, затримані й невдалі читання, нові вигляди й цілі `include`
 * об'єкта без власного вигляду.
 *
 * Оракул — правда фейкового сервера. Правка утримуваного каналу між `fail` і
 * `join` сигналу не дає, як і правка, поки канал не утримується. Її приносить
 * хвиля приєднання: щойно кожен утримуваний канал приєднано і читання осіли,
 * кожен готовий видимий вигляд дорівнює правді сервера — рядки і їхній склад, —
 * а невидимий дорівнює їй або має `needsRefresh`. Новий рядок показує банер
 * `hasNewRows`, а не склад (правило стабільності). Цілей `include` хвиля не
 * читає (`realtime.md` «Свіжість після розриву»), тож їх модель судить лише
 * після перечитування виглядів у кінці прогону.
 */

const T = "00000000-0000-4000-8000-0000000000b2"
const SCOPES = [S, T] as const
const USER = "00000000-0000-4000-8000-0000000000a1"

const channelOf = (scope: string) =>
  channelTopic({
    kind: "changes",
    scopeKindId: SCOPE_KIND_ID,
    scope,
    object: task.id,
  })
const CHANNELS = SCOPES.map(channelOf)
// Канали моделі: спершу задач (за SCOPES), далі організацій — цілі `include`,
// яку приймач тримає через її власний вигляд.
const ORG_FROM = CHANNELS.length
const ALL_CHANNELS = [
  ...CHANNELS,
  ...SCOPES.map((scope) =>
    channelTopic({
      kind: "changes",
      scopeKindId: SCOPE_KIND_ID,
      scope,
      object: org.id,
    })
  ),
]

const read = (scope: string, object = "task"): RightsRow => ({
  level: "scope",
  levelId: null,
  scope,
  container: null,
  object,
  action: "read",
  extent: "any",
  dimensionId: null,
})

// Ключі 1–2 у скоупі S, 3–4 — у T; створені моделлю — з 100.
const START_KEYS: readonly { n: number; scope: number }[] = [
  { n: 1, scope: 0 },
  { n: 2, scope: 0 },
  { n: 3, scope: 1 },
  { n: 4, scope: 1 },
]
const FULL: ViewSpec = { kind: "full", object: TASK }
const FRESH: ViewSpec = {
  kind: "window",
  object: TASK,
  where: { attribute: "title", op: "eq", value: "fresh" },
}
// Власний вигляд цілі `include` без рядків: приймач тримає канали
// організацій, а рядки організацій у сховищі — лише від `include`.
const ORG_OWN: ViewSpec = { kind: "keys", object: ORG, keys: [key(77)] }
const SPECS: readonly ViewSpec[] = [
  { kind: "keys", object: TASK, keys: [key(1), key(2)] },
  { kind: "keys", object: TASK, keys: [key(3)] },
  { kind: "card", object: TASK, key: key(4) },
  FULL,
  // Ціль `include` — організація; її канали тримає власний вигляд `ORG_OWN`.
  { kind: "full", object: TASK, include: ["org"] },
  // Порожній вигляд: вікно з фільтром сервера бере лише створені моделлю
  // рядки (`fresh`), тож спершу рядків у ньому й у сховищі від нього немає
  // (Codex: забування запису відпущеного каналу).
  FRESH,
  ORG_OWN,
]

type Step =
  | { t: "edit"; k: number }
  | { t: "editOrg"; scope: number }
  | { t: "create"; scope: number }
  | { t: "delete"; k: number }
  | { t: "fail"; ch: number }
  | { t: "join"; ch: number; recovered: boolean }
  | { t: "refreshTokens" }
  | { t: "scopes"; ch: number }
  | { t: "time"; ms: number }
  | { t: "revalidate" }
  | { t: "visible"; v: number; on: boolean }
  | { t: "hold" }
  | { t: "unsub"; v: number }
  | { t: "sub"; v: number }
  | { t: "unsubAll" }
  | { t: "rejoinFresh"; v: number; create: boolean }
  | { t: "releaseInFlight"; v: number; org: boolean; at: boolean }
  | { t: "mount" }
  // `broken` — збій читання (відповідь джерела відхилено), а не відмова сервера.
  | { t: "release"; ok: boolean; at: boolean; broken?: boolean }

const one = <T extends Step["t"]>(t: T) => fc.constant(t)
export const STEP = fc.oneof(
  { weight: 6, arbitrary: fc.record({ t: one("edit"), k: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ t: one("editOrg"), scope: fc.nat(1) }) },
  { weight: 3, arbitrary: fc.record({ t: one("create"), scope: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.record({ t: one("delete"), k: fc.nat(7) }) },
  // 0–1 — канал задач, 2 — з'єднання, 3–4 — канал організацій.
  { weight: 4, arbitrary: fc.record({ t: one("fail"), ch: fc.nat(4) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      t: one("join"),
      ch: fc.nat(ALL_CHANNELS.length - 1),
      recovered: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: one("refreshTokens") }) },
  { weight: 3, arbitrary: fc.record({ t: one("scopes"), ch: fc.nat(1) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      t: one("time"),
      ms: fc.constantFrom(0, 1, QUIET_MS, 500, REJOIN_JITTER_MS, 60_000),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: one("revalidate") }) },
  {
    weight: 2,
    arbitrary: fc.record({
      t: one("visible"),
      v: fc.nat(SPECS.length - 1),
      on: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: one("hold") }) },
  {
    weight: 1,
    arbitrary: fc.record({ t: one("unsub"), v: fc.nat(SPECS.length - 1) }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ t: one("sub"), v: fc.nat(SPECS.length - 1) }),
  },
  // Повторна підписка каналу без запису: зняти всі вигляди, відпустити
  // канал, повернути вигляд, правка без нагляду, підписати знову — одним
  // кроком, бо випадкова послідовність п'яти кроків трапляється рідко.
  {
    weight: 2,
    arbitrary: fc.record({
      t: one("rejoinFresh"),
      v: fc.constantFrom(0, 3, 4),
      create: fc.boolean(),
    }),
  },
  // Відпустити канал, поки летить читання вигляду, що запише його рядки
  // (зокрема як ціль `include`), правка без нагляду, підписати знову — одним
  // кроком, як `rejoinFresh`.
  {
    weight: 2,
    arbitrary: fc.record({
      t: one("releaseInFlight"),
      v: fc.constantFrom(0, 3, 4),
      org: fc.boolean(),
      at: fc.boolean(),
    }),
  },
  // Зняти всі вигляди, крім порожнього: у сховищі не лишається рядків.
  { weight: 3, arbitrary: fc.record({ t: one("unsubAll") }) },
  { weight: 2, arbitrary: fc.record({ t: one("mount") }) },
  {
    weight: 2,
    arbitrary: fc.record({
      t: one("release"),
      ok: fc.boolean(),
      at: fc.boolean(),
      broken: fc.boolean(),
    }),
  }
) as fc.Arbitrary<Step>

let signalId = 0
let rightsVersion = 1

const failWith = (at: string, what: string, trace: readonly string[]) => {
  throw new Error(`${at}: ${what}\n${trace.join("\n")}`)
}

/** Виглядів, які суддя складу порівняв із сервером: без них він порожній. */
let judgedViews = 0
/** Станів спокою з вимогою, які О2 оцінив за прогони: без них О2 порожній. */
let o2Checks = 0

// Прогін закриває ядро й таймери в будь-якому разі: інакше кожен прогін
// лишав би живе ядро з таймером, і тисячі прогонів одного `it` вичерпували б
// пам'ять процесу.
async function run(steps: readonly Step[]): Promise<void> {
  const transport = createFakeSignalTransport()
  const broken = { on: false }
  const h = setup({
    rightsSnapshot: true,
    signals: transport,
    objects: [task, org],
    // Збій читання (крок `release` з `broken`): відповідь джерела відхилено.
    adapter: (fake) => ({
      capabilities: fake.adapter.capabilities,
      read: async (items, readOptions) => {
        const result = await fake.adapter.read(items, readOptions)
        if (broken.on) throw new Error("network")
        return result
      },
    }),
  })
  try {
    await runOn(steps, transport, h, broken)
    // О1 над прогоном: кожен запит журналу фейка має подію з кодом і ціллю.
    const unpaired = h.reads.finish()
    if (unpaired.length > 0) throw new Error(`O1: ${unpaired.join("; ")}`)
  } finally {
    // Прогін, що впав раніше, не лишає збирача на перевірку тесту.
    h.reads.stop()
    h.core.close("disposed")
    vi.clearAllTimers()
  }
}

async function runOn(
  steps: readonly Step[],
  transport: ReturnType<typeof createFakeSignalTransport>,
  h: ReturnType<typeof setup>,
  broken: { on: boolean }
): Promise<void> {
  // Перелік скоупів задає підписки; права читання лишаються — заміна
  // переліку відпускає канал, не прибираючи рядків.
  const scopeSet = SCOPES.map(() => true)
  const snapshot = () => ({
    userId: USER,
    scopeSets: SCOPES.filter((_, n) => scopeSet[n]).map((scope) => ({
      scopeKind: SCOPE_KIND_ID,
      scope,
    })),
    rights: [
      ...SCOPES.map((scope) => read(scope)),
      ...SCOPES.map((scope) => read(scope, "organization")),
    ],
    members: [],
    heldContainers: [],
    dimensionValues: [],
  })
  h.fake.rightsSnapshot = snapshot()
  h.fake.rightsVersion = String(rightsVersion++ % 10).repeat(64)
  for (const scope of SCOPES) h.fake.insert(ORG, { ref: scope })
  const scopeOfKey = new Map<Key, number>()
  for (const { n, scope } of START_KEYS) {
    h.fake.insert(TASK, taskValues(n, { org: SCOPES[scope] }))
    scopeOfKey.set(key(n), scope)
  }
  const o2 = createO2()
  const shown = () =>
    new Set(handles.flatMap((v) => v.getSnapshot().rows.map((r) => r.key)))
  // Спроби лише цього ядра: друге ядро нумерує цілі з нуля.
  const ownAttempts: AttemptEvent[] = []
  const ownNumbers = new Set<number>()
  let joinMark: number | undefined
  const storedVersion = trackStored(h.core)
  h.inspect.watchAttempts((event) => {
    ownAttempts.push(event)
    ownNumbers.add(event.attempt)
  })
  const specs: ViewSpec[] = [...SPECS]
  const handles: ViewHandle[] = SPECS.map((spec) => h.core.view(spec))
  // Відписка слухача: вигляд звільняється після затримки звільнення.
  const offs: ((() => void) | undefined)[] = handles.map((handle) =>
    handle.subscribe(() => {})
  )
  // Видимість кожного вигляду за моделлю; підписаний знову вигляд її бере.
  const visible: boolean[] = handles.map(() => true)
  // Ключ організації — її скоуп; ключ задачі — за моделлю.
  const channelOfKey = (k: Key) =>
    scopeOfKey.get(k) ?? ORG_FROM + SCOPES.indexOf(k as (typeof SCOPES)[number])
  const sub = (v: number) => {
    if (offs[v] !== undefined) return
    offs[v] = handles[v]!.subscribe(() => {})
    h.core.setVisible(specs[v]!, visible[v]!)
  }
  const unsub = (v: number) => {
    offs[v]?.()
    offs[v] = undefined
  }
  await settle()
  for (const ch of ALL_CHANNELS)
    expect(transport.subscribed().has(ch), ch).toBe(true)
  // Справжній транспорт кличе `onSubscribed` після першої підписки; перша
  // хвиля закриває вікно активації до кроків моделі.
  for (const ch of ALL_CHANNELS) transport.join(ch, false)
  await vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS)
  await settle()

  // Правда сервера про доставку: канал утримується (підписаний) і «живий»
  // між `join` і `fail`.
  const held = ALL_CHANNELS.map(() => true)
  const live = ALL_CHANNELS.map(() => true)
  const deleted = new Set<Key>()
  let created = 100
  const trace: string[] = []

  type Op = "create" | "update" | "delete"
  const signal = (k: Key, op: Op, version: number, ch = channelOfKey(k)) => {
    if (!held[ch] || !live[ch]) return
    transport.emit(ALL_CHANNELS[ch]!, {
      id: String(++signalId),
      object: ch < ORG_FROM ? task.id : org.id,
      op,
      keys: { id: k },
      row_ver: version,
    })
  }

  // Канали, що підписка справді тримає після кроку: відпущений чи
  // підписаний знову.
  const syncHeld = () => {
    for (const [ch, channel] of ALL_CHANNELS.entries()) {
      const now = transport.subscribed().has(channel)
      if (held[ch] === now) continue
      held[ch] = now
      if (!now) continue
      // Справжній транспорт дає `onSubscribed` після підписки.
      live[ch] = true
      transport.join(channel, false)
    }
  }

  const differs = (k: Key, row: RowView, object = TASK): string | undefined => {
    const truth = h.fake.row(object, k)
    if (truth === undefined)
      return row.state === "removed"
        ? undefined
        : `${row.state} ${k}, the server has none`
    if (!isValued(row)) return `${row.state} ${k}, the server has it`
    return row.version === truth.version && row.stale !== true
      ? undefined
      : `${row.stale === true ? "stale " : ""}${k} v${row.version}, the server has v${truth.version}`
  }
  /** What a person sees in the view against the truth of the server. */
  const composition = (v: number, snap: ViewSnapshot): string | undefined => {
    const spec = specs[v]!
    const object = spec === ORG_OWN ? ORG : TASK
    for (const row of snap.rows) {
      const wrong = differs(row.key, row, object)
      if (wrong !== undefined) return wrong
    }
    if (spec.kind !== "full" && spec !== FRESH) return undefined
    const fits = (k: Key) =>
      spec !== FRESH || h.fake.row(TASK, k)?.values.title === "fresh"
    const shows = new Set(snap.rows.map((r) => r.key))
    const missed = [...scopeOfKey.keys()].find(
      (k) => !deleted.has(k) && fits(k) && !shows.has(k)
    )
    if (missed !== undefined && !snap.hasNewRows)
      return `no ${missed} and no hasNewRows`
    const extra = snap.rows.find((r) => isValued(r) && !fits(r.key))
    return extra === undefined || snap.needsRefresh
      ? undefined
      : `${extra.key} out of the filter and no needsRefresh`
  }
  // Кличеться, коли кожен утримуваний канал приєднано, а хвиля осіла. Хвиля
  // об'єкта читає всі його вигляди, також рядки скоупу без каналу; без жодного
  // утримуваного каналу задач її немає.
  const judgeComposition = (at: string) => {
    if (h.fake.pending.length > 0) return
    if (!held.slice(0, ORG_FROM).includes(true)) return
    for (const [v, handle] of handles.entries()) {
      const snap = handle.getSnapshot()
      if (snap.status !== "ready") continue
      if (!visible[v] && snap.needsRefresh) continue
      judgedViews++
      const wrong = composition(v, snap)
      if (wrong !== undefined)
        failWith(
          at,
          `${visible[v] ? "visible" : "invisible"} view ${v} shows ${wrong}`,
          trace
        )
    }
  }

  // Заміна знімка прав з іншим переліком скоупів: канал відпускається чи
  // підписується знову. Знімок читається поза затриманими читаннями.
  const toggleScope = async (ch: number) => {
    scopeSet[ch] = !scopeSet[ch]
    const mode = h.fake.mode
    h.fake.mode = "auto"
    h.fake.rightsSnapshot = snapshot()
    h.fake.rightsVersion = String(rightsVersion++ % 10).repeat(64)
    h.core.requestRights()
    await vi.advanceTimersByTimeAsync(0)
    await settle()
    h.fake.mode = mode
  }
  // Зняти всі вигляди, крім порожнього; вони звільняються після затримки,
  // тож сховище лишається без їхніх рядків у тому самому кроці.
  const unsubAll = async () => {
    for (const v of handles.keys())
      if (specs[v] !== FRESH && specs[v] !== ORG_OWN) unsub(v)
    await vi.advanceTimersByTimeAsync(DEFAULT_CORE_LIMITS.releaseDelayMs)
  }
  const createIn = (scope: number) => {
    const n = ++created
    const k = key(n)
    scopeOfKey.set(k, scope)
    const version = h.fake.insert(
      TASK,
      taskValues(n, { org: SCOPES[scope], title: "fresh" })
    )
    signal(k, "create", version)
  }

  for (const [i, s] of steps.entries()) {
    trace.push(`${i}: ${JSON.stringify(s)}`)
    switch (s.t) {
      case "edit": {
        const all = [...scopeOfKey.keys()].filter((k) => !deleted.has(k))
        if (all.length === 0) break
        const k = all[s.k % all.length]!
        const version = h.fake.edit(TASK, k, { title: `e${i}` })
        signal(k, "update", version)
        break
      }
      case "editOrg": {
        const version = h.fake.edit(ORG, SCOPES[s.scope]!, {})
        signal(SCOPES[s.scope]! as Key, "update", version, ORG_FROM + s.scope)
        break
      }
      case "create":
        createIn(s.scope)
        break
      case "delete": {
        const all = [...scopeOfKey.keys()].filter((k) => !deleted.has(k))
        if (all.length === 0) break
        const k = all[s.k % all.length]!
        const version = h.fake.row(TASK, k)!.version + 1
        h.fake.remove(TASK, k)
        deleted.add(k)
        signal(k, "delete", version)
        break
      }
      case "fail": {
        // Крок 2 — розрив з'єднання; канали організацій — після нього.
        const ch =
          s.ch < ORG_FROM ? s.ch : s.ch === ORG_FROM ? undefined : s.ch - 1
        if (ch === undefined) live.fill(false)
        else live[ch] = false
        transport.fail({
          kind: "transport",
          channel: ch === undefined ? undefined : ALL_CHANNELS[ch],
        })
        break
      }
      case "join":
        // Мітка О2: читання, що знімає вимогу приєднання, стартує після неї.
        joinMark = h.reads.events.filter(
          (e) => e.attempt === undefined || ownNumbers.has(e.attempt)
        ).length
        if (held[s.ch]) live[s.ch] = true
        transport.join(ALL_CHANNELS[s.ch]!, s.recovered)
        break
      case "refreshTokens":
        for (const [ch, on] of held.entries()) if (on) live[ch] = true
        await transport.refreshTokens()
        break
      case "scopes":
        await toggleScope(s.ch)
        break
      case "rejoinFresh": {
        const mode = h.fake.mode
        h.fake.mode = "auto"
        await unsubAll()
        if (scopeSet[0]) await toggleScope(0)
        await settle()
        syncHeld()
        sub(s.v)
        await settle()
        if (s.create) createIn(0)
        else if (!deleted.has(key(1))) {
          const version = h.fake.edit(TASK, key(1), { title: `e${i}` })
          signal(key(1), "update", version)
        }
        await toggleScope(0)
        h.fake.mode = mode
        break
      }
      case "releaseInFlight": {
        const mode = h.fake.mode
        h.fake.mode = "auto"
        await unsubAll()
        if (!scopeSet[0]) await toggleScope(0)
        await settle()
        syncHeld()
        // Читання вигляду затримано; відпускання — поки воно летить.
        h.fake.mode = "manual"
        sub(s.v)
        await settle()
        await toggleScope(0)
        await settle()
        syncHeld()
        h.fake.mode = "auto"
        while (h.fake.pending.length > 0) {
          const pending = h.fake.take(0)
          pending.answer(s.at ? pending.issuedAt : undefined)
        }
        await settle()
        syncHeld()
        if (s.org) {
          const version = h.fake.edit(ORG, SCOPES[0], {})
          signal(SCOPES[0] as Key, "update", version, ORG_FROM)
        } else if (!deleted.has(key(1))) {
          const version = h.fake.edit(TASK, key(1), { title: `e${i}` })
          signal(key(1), "update", version)
        }
        await toggleScope(0)
        h.fake.mode = mode
        break
      }
      case "time":
        await vi.advanceTimersByTimeAsync(s.ms)
        break
      case "revalidate":
        h.core.revalidate(TASK, { visibleOnly: true }).catch(() => {})
        break
      case "visible":
        if (offs[s.v] === undefined) break
        visible[s.v] = s.on
        h.core.setVisible(specs[s.v]!, s.on)
        break
      case "hold":
        h.fake.mode = "manual"
        break
      case "unsub":
        unsub(s.v)
        break
      case "sub":
        sub(s.v)
        break
      case "unsubAll":
        await unsubAll()
        break
      case "mount": {
        // Новий вигляд читає в сховище ключі, яких там ще не було (зокрема
        // між розривом і приєднанням): створені моделлю й останній вихідний.
        const keys = [...scopeOfKey.keys()].slice(-3)
        const spec: ViewSpec = { kind: "keys", object: TASK, keys }
        if (specs.some((x) => JSON.stringify(x) === JSON.stringify(spec))) break
        specs.push(spec)
        const handle = h.core.view(spec)
        handles.push(handle)
        visible.push(true)
        offs.push(handle.subscribe(() => {}))
        break
      }
      case "release":
        h.fake.mode = "auto"
        broken.on = !s.ok && s.broken === true
        while (h.fake.pending.length > 0) {
          const pending = h.fake.take(0)
          if (!s.ok && !broken.on) pending.fail("command.unavailable")
          // Сервер виконав читання в мить його надходження, а не доставки.
          else pending.answer(s.at ? pending.issuedAt : undefined)
        }
        await settle()
        broken.on = false
        break
    }
    await settle()
    syncHeld()
    await settle()
    // О2 (`docs/architecture/client-data.md` «Діагностика й оракули»): обіцянки
    // й докази вимог у стані спокою.
    const before = o2.evaluated()
    const problem = o2.step({
      // Годинник ядра, а не `clock`: строки `sync()` — у ньому, а `clock`
      // починається після першої хвилі й відстає.
      now: performance.now(),
      states: h.inspect.sync(),
      events: h.reads.events.filter(
        (e) => e.attempt === undefined || ownNumbers.has(e.attempt)
      ),
      attempts: ownAttempts,
      fake: h.fake,
      revalidateMs: DEFAULT_CORE_LIMITS.revalidateIntervalMs,
      releaseDelayMs: DEFAULT_CORE_LIMITS.releaseDelayMs,
      lastJoin: () => joinMark,
      storedVersion,
      // Тримач — підписка вигляду з кроків моделі, видима на видимій вкладці.
      purgedView: (target) =>
        target.kind === "view" &&
        handles[specs.indexOf(target.spec)]?.getSnapshot().status === "purged",
      holderPresent: (target) =>
        target.kind === "view" &&
        offs[specs.indexOf(target.spec)] !== undefined,
      holderVisible: (target) => {
        if (target.kind !== "view") return false
        const v = specs.indexOf(target.spec)
        return h.core.visible && offs[v] !== undefined && visible[v] === true
      },
      // Сховище очима моделі: рядки, які показують знімки її виглядів.
      storeEmpty: shown().size === 0,
      rowAlive: (_object, k) => shown().has(k),
    })
    o2Checks += o2.evaluated() - before
    if (problem !== undefined) failWith(`step ${i}`, `O2: ${problem}`, trace)
  }

  // Тиша й приєднання кожного утримуваного каналу; далі судиться склад, поки
  // видимість виглядів — та, яку лишили кроки, і знову, коли видимі всі.
  h.fake.mode = "auto"
  h.fake.deliverAll()
  await settle()
  // Вигляди повертаються першими: приймач підписує їхні канали знову, а
  // модель приєднує кожен утримуваний (і щойно підписаний) канал.
  for (const v of handles.keys()) sub(v)
  await settle()
  syncHeld()
  for (const [ch, channel] of ALL_CHANNELS.entries()) {
    if (!held[ch]) continue
    live[ch] = true
    transport.join(channel, false)
  }
  await vi.advanceTimersByTimeAsync(2 * REJOIN_JITTER_MS)
  await settle()
  judgeComposition("after the wave")
  for (const [v, spec] of specs.entries()) {
    visible[v] = true
    h.core.setVisible(spec, true)
  }
  await vi.advanceTimersByTimeAsync(0)
  await settle()
  judgeComposition("once every view is visible")
  await h.core.revalidate(TASK, { visibleOnly: true })
  await h.core.revalidate(ORG, { visibleOnly: true })
  await settle()
  // Вигляд, чиє перше завантаження збоїло, системне перечитування не бере:
  // успішне читання йому дає лише `refresh()`.
  for (const handle of handles)
    if (handle.getSnapshot().status === "error") handle.refresh()
  await settle()
  // Після вдалих перечитувань — кожен вигляд, зокрема цілі `include`.
  for (const [v, handle] of handles.entries()) {
    const snap = handle.getSnapshot()
    if (snap.status === "error")
      failWith("end", `view ${v} is in error after successful reads`, trace)
    const wrong =
      composition(v, snap) ??
      snap.rows
        .filter(isValued)
        .flatMap((row) => Object.values(row.refs ?? {}))
        .map((ref) => ref && differs(ref.key, ref, ORG))
        .find((at) => typeof at === "string")
    if (wrong !== undefined) failWith("end", `view ${v} shows ${wrong}`, trace)
  }
}

const RUNS = 200

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
// Прогін, перерваний межею часу, закриває ядро й таймери ще в своєму тесті.
afterEach(async () => {
  await settleRuns()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// Бюджет властивості: таймаут vitest і межа fast-check — з нього одного.
const PROPERTY_BUDGET_MS = budgetFor(90_000, RUNS)

describe("receiver model: the views against the server truth", () => {
  it(
    "holds the oracle over random steps",
    async () => {
      o2Checks = 0
      judgedViews = 0
      await fc.assert(
        fc.asyncProperty(
          fc.array(STEP, { maxLength: 40, size: "medium" }),
          (steps) => modelRun(run(steps))
        ),
        {
          ...propertyRun("receiver-model", { seed: 1, runs: RUNS }),
          ...interruptWithin(PROPERTY_BUDGET_MS),
        }
      )
      if (searching) return
      assertEvaluated(o2Checks, "the receiver property")
      expect(judgedViews).toBeGreaterThan(0)
    },
    PROPERTY_BUDGET_MS
  )

  // Регресії класу «розрив» (раунди 1–5): кожна — кроки, на яких падала
  // попередня реалізація.
  it.each<[string, Step[]]>([
    [
      "#1204: a wave over a view in its failure pause promises no read by the wave time",
      [
        { t: "hold" },
        { t: "revalidate" },
        { t: "release", ok: false, at: false, broken: false },
        { t: "releaseInFlight", v: 0, org: false, at: false },
        { t: "hold" },
        { t: "time", ms: 2000 },
        { t: "releaseInFlight", v: 0, org: false, at: false },
      ],
    ],
    [
      "C1: two joins after a gap, recovered first, no wave yet",
      [
        { t: "fail", ch: 0 },
        { t: "edit", k: 0 },
        { t: "join", ch: 0, recovered: true },
        { t: "join", ch: 0, recovered: false },
        { t: "time", ms: QUIET_MS },
      ],
    ],
    [
      "C1: two joins after a gap, recovered last",
      [
        { t: "fail", ch: 0 },
        { t: "edit", k: 1 },
        { t: "join", ch: 0, recovered: false },
        { t: "join", ch: 0, recovered: true },
        { t: "time", ms: QUIET_MS },
      ],
    ],
    [
      "C3: a recovered invalidate while the views are invisible",
      [
        { t: "visible", v: 0, on: false },
        { t: "visible", v: 3, on: false },
        { t: "fail", ch: 0 },
        { t: "edit", k: 0 },
        { t: "join", ch: 0, recovered: true },
        { t: "time", ms: REJOIN_JITTER_MS },
      ],
    ],
    [
      "C2: the wave read fails, a later read succeeds",
      [
        { t: "fail", ch: 0 },
        { t: "edit", k: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "hold" },
        { t: "time", ms: REJOIN_JITTER_MS },
        { t: "release", ok: false, at: false },
        { t: "revalidate" },
      ],
    ],
    [
      "D2: an invisible view marked needsRefresh by the wave reads once on becoming visible",
      [
        { t: "scopes", ch: 1 },
        { t: "visible", v: 5, on: false },
        { t: "rejoinFresh", v: 0, create: true },
        { t: "scopes", ch: 0 },
        { t: "time", ms: 2000 },
      ],
    ],
    [
      "W1: a view visible at the wave with a read in flight becomes invisible before its tail",
      [
        { t: "hold" },
        { t: "revalidate" },
        { t: "rejoinFresh", v: 0, create: true },
        { t: "unsubAll" },
        { t: "time", ms: 2000 },
        { t: "visible", v: 5, on: false },
        { t: "rejoinFresh", v: 0, create: false },
        { t: "release", ok: true, at: true },
      ],
    ],
    [
      "X1: a visible view whose reads fail until the first wave of the channel (seed 2048969700)",
      [
        { t: "hold" },
        { t: "rejoinFresh", v: 0, create: false },
        { t: "time", ms: 60_000 },
        { t: "release", ok: false, at: false, broken: true },
      ],
    ],
    [
      "P1: a new gap before the jitter of the wave",
      [
        { t: "fail", ch: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "fail", ch: 0 },
        { t: "edit", k: 0 },
        { t: "time", ms: REJOIN_JITTER_MS },
      ],
    ],
    [
      "P2: a connection-wide gap before the jitter of the wave",
      [
        { t: "fail", ch: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "fail", ch: 2 },
        { t: "edit", k: 1 },
        { t: "time", ms: REJOIN_JITTER_MS },
      ],
    ],
    [
      "r4: an older wave read answers after the newer wave",
      [
        { t: "fail", ch: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "hold" },
        { t: "time", ms: REJOIN_JITTER_MS },
        { t: "fail", ch: 0 },
        { t: "edit", k: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "visible", v: 0, on: false },
        { t: "time", ms: 2 * REJOIN_JITTER_MS },
        { t: "release", ok: true, at: true },
      ],
    ],
    [
      "r4: a read started before the gap in the same clock tick",
      [
        { t: "hold" },
        { t: "revalidate" },
        { t: "fail", ch: 0 },
        { t: "edit", k: 0 },
        { t: "create", scope: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "visible", v: 0, on: false },
        { t: "visible", v: 3, on: false },
        { t: "release", ok: true, at: true },
      ],
    ],
    [
      "Q3: a view mounted between fail and join, an edit in the gap",
      [
        { t: "create", scope: 0 },
        { t: "fail", ch: 0 },
        { t: "mount" },
        { t: "edit", k: 4 },
        { t: "time", ms: 1 },
      ],
    ],
    [
      "Q3: a view read between fail and join, an edit in the gap",
      [
        { t: "fail", ch: 1 },
        { t: "edit", k: 2 },
        { t: "revalidate" },
        { t: "edit", k: 2 },
        { t: "time", ms: 60_000 },
      ],
    ],
    [
      "a channel subscribed again after an unwatched edit: its first wave reads the edit",
      [
        { t: "unsubAll" },
        { t: "scopes", ch: 0 },
        { t: "sub", v: 0 },
        { t: "edit", k: 0 },
        { t: "scopes", ch: 0 },
        { t: "time", ms: 2 * REJOIN_JITTER_MS },
      ],
    ],
    [
      "r5 A: a released channel and a connection gap",
      [
        { t: "scopes", ch: 1 },
        { t: "fail", ch: 2 },
        { t: "join", ch: 0, recovered: false },
        { t: "time", ms: REJOIN_JITTER_MS },
      ],
    ],
    [
      "r5 B: a connection gap with an include target nobody holds",
      [
        { t: "fail", ch: 2 },
        { t: "editOrg", scope: 0 },
        { t: "join", ch: 0, recovered: false },
        { t: "join", ch: 1, recovered: false },
        { t: "time", ms: REJOIN_JITTER_MS },
      ],
    ],
    [
      "r5 D: release, an edit, resubscribe with an invisible view",
      [
        { t: "visible", v: 0, on: false },
        { t: "scopes", ch: 0 },
        { t: "edit", k: 0 },
        { t: "scopes", ch: 0 },
        { t: "time", ms: REJOIN_JITTER_MS },
      ],
    ],
    [
      "a lost delete",
      [
        { t: "fail", ch: 0 },
        { t: "delete", k: 0 },
        { t: "time", ms: 60_000 },
        { t: "join", ch: 0, recovered: true },
        { t: "time", ms: REJOIN_JITTER_MS },
      ],
    ],
    [
      "a create missed in the gap, the wave read started before the gap",
      [
        { t: "hold" },
        { t: "revalidate" },
        { t: "fail", ch: 1 },
        { t: "create", scope: 1 },
        { t: "refreshTokens" },
        { t: "visible", v: 3, on: false },
        { t: "release", ok: true, at: true },
      ],
    ],
  ])("%s", async (_, steps) => {
    await run(steps)
  })
})
