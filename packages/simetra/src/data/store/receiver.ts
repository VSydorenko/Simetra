import {
  ZERO_UUID,
  channelTopic,
  parseTopic,
  receivedChangeSchema,
  receivedInvalidateSchema,
  type CatalogEntry,
  type CatalogIndex,
  type SignalError,
  type SignalTransport,
  type Unsubscribe,
} from "simetra/model"
import { differentEpochs, keyId, pairId } from "./epoch"
import type { ObjectState } from "./forms"
import { scopeOf, visibleRow, type RowEntry } from "./object-store"
import { canSubscribe } from "./rights"
import { ReadLimiterClosed, readKeys, tracked } from "./source"
import type {
  CoreLogEntry,
  GenerationToken,
  Key,
  ObjectName,
  RightsState,
  ServerRow,
  Writer,
} from "./types"
import {
  required,
  requireUnreadKeys,
  resultViews,
  resultsOf,
  type Subset,
} from "./subsets"
import { isVisible as targetVisible } from "./sync/target-state"
import { isPermit, type Flight } from "./sync/flight"
import { retryLeft, retryPause } from "./sync/retry-budget"
import { settleAfter, type SettleEntry } from "./sync/settle-pass"
import {
  activeViews,
  createWriter,
  revalidateTargets,
  admitViews,
  singleFlight,
  subsetsOf,
  type WriterContext,
} from "./writer"

/*
 * Приймач сигналів (`docs/architecture/realtime.md` «Приймач»): модуль ядра, не рантайму. Життєвий
 * цикл і підписки — які канали змін тримати за знімком прав і активними
 * виглядами; розбір повідомлень, пачка й кроки 1–7 обробки пачки об'єкта.
 * Приєднання (хвиля — стан ядра; `recovered` для свіжості не береться, `realtime.md` «Потік»),
 * розрив і відмови каналів.
 */

/** Тиша, після якої пачка сигналів закривається. */
export const QUIET_MS = 50
/**
 * The longest signal batch: a continuous stream is closed no later than this
 * many milliseconds after its first signal.
 */
export const MAX_BATCH_MS = 2000
/** Джитер приєднання: одна хвиля перечитує свої об'єкти за строком у цьому вікні. */
export const REJOIN_JITTER_MS = 2000
/**
 * The jitter window of a rights signal (`docs/architecture/client-data.md` «Кеш
 * прав клієнта» «Свіжість»): the snapshot read it requires is due at a uniform
 * moment in `[0, RIGHTS_JITTER_MS)` after the signal, so one rights change does
 * not make every tab read at once.
 */
export const RIGHTS_JITTER_MS = 2000
/** Вікно дедуплікації: стільки останніх `id` повідомлень. */
export const SEEN_SIGNALS_MAX = 4096
/**
 * `liveUpdatesLost` turns `true` after this many milliseconds without a
 * moment when every held channel was joined.
 */
export const LIVE_UPDATES_LOST_MS = 10_000

/** What the receiver needs from the core. */
export interface ReceiverContext {
  /** The transport of the runtime's subject; the runtime owns and closes it. */
  readonly transport: SignalTransport
  readonly index: CatalogIndex
  readonly writer: WriterContext
  rights(): RightsState | undefined
  /**
   * The gate's query of `tab-hidden`: the batch on a hidden tab
   * sends nothing and leaves its views to `resume()`.
   */
  tabHidden(): boolean
  /**
   * The core's `commit` for the receiver's own events; the answers of its
   * reads settle through `settleAfter` with `createWriter` over the session.
   */
  commit(fn: (writer: Writer) => void, token: GenerationToken): boolean
  /**
   * A channel joined (with or without `recovered`): its object joins the
   * rejoin wave. A rights channel joins it without an object, and only on
   * its first join; a repeated join without `recovered` requires the rights
   * snapshot instead, and one with `recovered` does nothing.
   */
  joinWave(object?: ObjectName): void
  /**
   * The core's requirement «snapshot unconfirmed» (`docs/architecture/client-data.md` «Кеш прав клієнта», «Свіжість»): due within the
   * jitter window for a rights signal or a rejoin without `recovered`, at
   * once for a refusal;
   * `refreshTokens` marks a signal of the user channel.
   */
  requireRights(placed: { jitter: boolean; refreshTokens: boolean }): void
  /**
   * Every view of these registers has the requirement «the composition is not
   * confirmed since `since`»: a register has no keys to read by.
   */
  requireResults(registers: ReadonlySet<ObjectName>, since: number): void
  /**
   * The server refused a channel that was held: the right to these registers
   * is lost. `fn` writes the rest of the refusal in the same `commit`, so a
   * view hears of it once.
   */
  refuse(registers: ReadonlySet<ObjectName>, fn: (writer: Writer) => void): void
  /**
   * The core's `requestVersion` (a refusal without a channel,
   * `docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»).
   */
  requestVersion(): void
  /** The transport refused the connection for good: the runtime closes. */
  connectionRefused(): void
  /** `liveUpdatesLost` changed; called outside any `commit`. */
  liveUpdatesChanged(): void
  /**
   * `stop()` turned `liveUpdatesLost` from `true` to `false`. It may run inside
   * a `commit`: the core tells the listeners at the flush or at its close.
   */
  liveUpdatesStopped(): void
  /**
   * Test-only (`inspectCore().watchSignalReads`): the watcher of the reads a
   * batch starts, `undefined` without one — then nothing is built for it.
   */
  signalReads?(): ((object: ObjectName, read: SignalRead) => void) | undefined
}

/**
 * What the receiver does to an object, as the model test sees it: a batch —
 * its keys with the pairs (channel scopes) their signals came from, the pairs
 * of its `invalidate` signals, and whether it concerns the object whole — or
 * a rejoin wave. A whole batch and a wave only raise the requirement «the
 * composition is not confirmed»: the due time of a view reads it (a hidden
 * tab — `resume()`). `views` are the visible views that got the requirement,
 * and the sections a key read re-reads.
 */
export type SignalRead =
  | {
      readonly by: "batch"
      readonly keys: readonly {
        readonly key: Key
        readonly scopes: readonly (string | null)[]
      }[]
      readonly invalidated: readonly (string | null)[]
      readonly whole: boolean
      readonly views: readonly Subset[]
    }
  | { readonly by: "wave"; readonly views: readonly Subset[] }

export interface Receiver {
  /** `LIVE_UPDATES_LOST_MS` have passed without a moment when every held channel was joined. */
  readonly liveUpdatesLost: boolean
  /** The set of active views or the rows they show may have changed. */
  touch(): void
  /** A rights snapshot (the first one too) replaced the current one. */
  snapshotReplaced(): void
  /**
   * A pair (scope, object) or keys were purged: their unclosed signals and
   * min-version re-reads are dropped, so nothing of them is read or written
   * afterwards. One hook for every purge (a rights snapshot, a refused channel).
   */
  purged(
    object: ObjectName,
    target: { keys: readonly Key[] } | { scope: string | null }
  ): void
  /** A core tick: writes `stale-age` while an own mark exists. */
  tick(): void
  /**
   * Renews the tokens of every held channel once: a channel the
   * server no longer allows is refused with `auth`.
   */
  refreshTokens(): void
  /**
   * Test-only (`inspectCore().sync()`): the min-version re-reads waiting for
   * their pause — the row, the wake-up time and the attempt they will make.
   */
  minVersionRetries(): readonly {
    readonly object: ObjectName
    readonly key: Key
    readonly at: number
    readonly attempt: number
  }[]
  /**
   * Test-only (`inspectCore().sync()`): the keys of closed batches that wait in
   * the single-flight queue behind the read in flight. Reads only.
   */
  waitingKeys(): readonly { readonly object: ObjectName; readonly key: Key }[]
  /** Drops every subscription; the receiver sees nothing afterwards. */
  stop(): void
}

// Підписка каналу: `off` з'являється після повернення `subscribe`, а відмова
// `auth` може прийти раніше (фейк кличе її синхронно, справжній транспорт —
// пізніше), тож приймач не залежить від порядку.
interface Held {
  off: Unsubscribe | undefined
}

// Що пачка знає про ключ: найбільша версія серед сигналів не `delete`
// (`-1` — були лише `delete`), чи був `delete` і яке це дочитування
// мінімальної версії (0 — сигнал).
interface KeySignal {
  version: number
  deleted: boolean
  attempt: number
  // Пари (скоупи каналів), з яких прийшли сигнали ключа: `purge` пари скидає
  // лише їх (`null` — нескоуплений об'єкт).
  readonly scopes: Set<string | null>
}

interface ObjectBatch {
  readonly keys: Map<Key, KeySignal>
  // Скоупи, з яких прийшов `invalidate`; порожньо — не було.
  readonly invalidate: Set<string | null>
}

type Batch = Map<ObjectName, ObjectBatch>

const objectBatch = (batch: Batch, object: ObjectName): ObjectBatch => {
  let found = batch.get(object)
  if (found === undefined) {
    found = { keys: new Map(), invalidate: new Set() }
    batch.set(object, found)
  }
  return found
}

const addKey = (into: ObjectBatch, key: Key, signal: KeySignal) => {
  const prev = into.keys.get(key)
  into.keys.set(
    key,
    prev === undefined
      ? { ...signal, scopes: new Set(signal.scopes) }
      : {
          scopes: new Set([...prev.scopes, ...signal.scopes]),
          version: Math.max(prev.version, signal.version),
          deleted: prev.deleted || signal.deleted,
          // Свіжий сигнал знову дає ключу всі дочитування.
          attempt: Math.min(prev.attempt, signal.attempt),
        }
  )
}

const mergeBatch = (into: Batch, from: Batch) => {
  for (const [object, source] of from) {
    const target = objectBatch(into, object)
    for (const scope of source.invalidate) target.invalidate.add(scope)
    for (const [key, signal] of source.keys) addKey(target, key, signal)
  }
}

// Одна пачка, що збирається: тиша й найдовший строк — сни сесії, тож
// закриття сесії таймерів не лишає.
interface Open {
  readonly batch: Batch
  quiet: AbortController | undefined
  readonly max: AbortController
}

// Що робити з об'єктом пачки: ключі у сховищі (кроки 1–3), нові ключі
// (крок 5) і чи читати об'єкт цілим (кроки 6–7).
interface Plan {
  readonly stored: Key[]
  readonly fresh: Key[]
  readonly whole: boolean
}

// Читання ключів одного об'єкта в польоті.
interface Job {
  readonly object: ObjectName
  readonly o: ObjectState
  readonly plan: Plan
  readonly signals: ObjectBatch
  /**
   * The flight of the read: its start epoch, its write lease (released when
   * its answer settles) and its kind are the read state.
   */
  readonly flight: Flight
  readonly epochs: Set<string | null>
  /** The answer rows, or the error the read failed with. */
  readonly answer: Promise<{ rows: ServerRow[] } | { error: unknown }>
}

// Читання ключів одного об'єкта, що осідає: відповідь чи збій, повтори
// мінімальної версії, які шлях ставить після області запису (K2), і
// осідання ТЧ власника, після якого осідає ця відповідь.
interface LandEntry extends SettleEntry {
  readonly job: Job
  readonly rows?: readonly ServerRow[]
  readonly again: [
    object: ObjectName,
    key: Key,
    version: number,
    attempt: number,
  ][]
}

// Час власних позначок приймача (`minVersion` і «розрив»): рядок моделі часу
// не має, а метриці `stale-age` (`docs/architecture/realtime.md` «Метрики») потрібен вік найстарішої. Лише читає сховище: жива
// позначка — та, що є в рядку, який не `removed` (підтверджене видалення не
// лишає розриву, що його метрика мала б показувати). Нову позначку
// відрізняє ідентичність, а не пам'ять про попередню: `minVersion` — чи був
// він у рядку безпосередньо перед `markStale` (рішення до запису), «розрив» —
// епоха позначки каналу.
interface MarkTimes {
  /** Кличеться перед `markStale` ключа: чи позначка вже була. */
  minVersionBefore(object: ObjectName, key: Key): boolean
  /** Кличеться після `markStale`; `had` — результат `minVersionBefore`. */
  noteMinVersion(object: ObjectName, key: Key, had: boolean): void
  /** Розрив каналу (чи кожного, якого тримає приймач) щойно позначено. */
  noteDisconnect(channels: Iterable<string>): void
  /** Найстаріша жива позначка; мертві записи прибираються тут. */
  oldest(): { at: number; object?: ObjectName } | undefined
  clear(): void
}

function createMarkTimes(
  writer: WriterContext,
  pairOf: (channel: string) => { object: ObjectName } | undefined
): MarkTimes {
  const minVersion = new Map<
    string,
    { at: number; object: ObjectName; key: Key }
  >()
  // Канал-кандидат -> епоха позначки -> час. Скануються лише рядки об'єкта
  // каналу, і лише для каналів, на яких розрив було.
  const gaps = new Map<string, Map<number, number>>()
  const liveMinVersion = (object: ObjectName, key: Key) => {
    const e = writer.objectOf(object).rows.get(key)
    return e?.stale.minVersion !== undefined && e.removed === undefined
  }
  const liveGaps = (channel: string): number[] => {
    const object = pairOf(channel)?.object
    if (object === undefined) return []
    const o = writer.objectOf(object)
    const live = new Set<number>()
    for (const key of o.rows.keys()) {
      const e = o.rows.get(key)
      const at = e?.stale.disconnect?.get(channel)
      if (e !== undefined && e.removed === undefined && at !== undefined)
        live.add(at)
    }
    return [...live]
  }
  const record = (channel: string) => {
    const times = gaps.get(channel) ?? new Map<number, number>()
    for (const at of liveGaps(channel))
      if (!times.has(at)) times.set(at, writer.now())
    gaps.set(channel, times)
  }
  return {
    minVersionBefore: liveMinVersion,
    noteMinVersion(object, key, had) {
      const id = `${object}\u0000${key}`
      if (had && minVersion.has(id)) return
      if (liveMinVersion(object, key))
        minVersion.set(id, { at: writer.now(), object, key })
    },
    noteDisconnect(channels) {
      for (const channel of channels) record(channel)
    },
    clear() {
      minVersion.clear()
      gaps.clear()
    },
    oldest() {
      let found: { at: number; object?: ObjectName } | undefined
      const take = (at: number, object?: ObjectName) => {
        if (found === undefined || at < found.at) found = { at, object }
      }
      for (const [id, m] of [...minVersion]) {
        if (!liveMinVersion(m.object, m.key)) minVersion.delete(id)
        else take(m.at, m.object)
      }
      for (const [channel, times] of [...gaps]) {
        const live = new Set(liveGaps(channel))
        for (const at of [...times.keys()]) if (!live.has(at)) times.delete(at)
        // Позначка, поставлена без запису (рядок записано під час розриву),
        // вперше бачиться тут.
        for (const at of live) if (!times.has(at)) times.set(at, writer.now())
        if (times.size === 0) gaps.delete(channel)
        else {
          // Цикл, а не розгортання: епох стільки, скільки позначених рядків.
          let oldest = Infinity
          for (const at of times.values()) if (at < oldest) oldest = at
          take(oldest, pairOf(channel)?.object)
        }
      }
      return found
    },
  }
}

export function createReceiver(ctx: ReceiverContext): Receiver {
  const { transport, writer } = ctx
  // Одна межа для кожного виклику порту транспорту й слухача host-а
  // (`subscribe`, `off`, `onSubscribed`, спостерігач читань): його виняток —
  // запис у журнал, а не обірваний крок приймача (зокрема `purge` пари).
  const guarded = <T>(step: () => T): T | undefined => {
    try {
      return step()
    } catch (error) {
      writer.log({ kind: "listener-failed", error })
      return undefined
    }
  }
  const entries = [...ctx.index.byId.values()].filter((e) => e.signal)
  const registers = [...ctx.index.targetById.values()].filter(
    (t) => t.section === "registers"
  )
  const held = new Map<string, Held>()
  // Канал, відхилений `auth`, не повторюється до наступної заміни знімка.
  const refused = new Set<string>()
  let stopped = false
  let planned = false
  const { session, limits } = writer

  // Оновлень наживо немає (`realtime.md` «Відмова й розрив»): одна затримка на
  // приймач, а не на канал. Вона стоїть, доки є неприєднаний канал, і заново
  // не починається. Відмовлений канал приймач відпускає, тож його тут немає.
  let lost = false
  let untilLost: AbortController | undefined
  const setLost = (next: boolean) => {
    if (lost === next) return
    lost = next
    ctx.liveUpdatesChanged()
  }
  // Кличеться після кожної зміни `held`, обриву чи приєднання.
  const recomputeLive = () => {
    // Приймач можуть спинити посеред `sync` (синхронний `onError` із
    // `subscribe`): цикл іде далі й кладе канали в уже очищений `held`.
    if (stopped) return
    const unjoined = [...held.keys()].some(
      (channel) =>
        session.epochs.joinAt(channel) <= session.epochs.gapAt(channel)
    )
    if (!unjoined) {
      untilLost?.abort()
      untilLost = undefined
      return setLost(false)
    }
    if (untilLost !== undefined) return
    const delay = new AbortController()
    untilLost = delay
    void session.sleep(LIVE_UPDATES_LOST_MS, delay.signal).then(() => {
      if (!delay.signal.aborted) setLost(true)
    })
  }

  // Горизонт витіснення над ключем чи парою, новіший за початок читання
  // (`client-data.md` «Сховища, власність рядка й версія», «Правило версії»):
  // реакція на нього — як у сховищах.
  const evictedSinceRead = (
    object: ObjectName,
    key: Key,
    scope: string | null,
    readEpoch: number
  ) =>
    !writer.defects.has("receiver-ignores-horizon") &&
    (session.epochs.evictedSince(keyId(object, key), readEpoch) ||
      session.epochs.evictedSince(pairId(object, scope), readEpoch))
  // Власного токена приймач не має: `stop()` синхронний (гачок закриття
  // сесії), тож після нього `stopped` гасить кожну подію, а `purge` стережуть
  // епохи (`acceptEpochs`, `buriedSince`). Запис іде токеном сесії: під час
  // закриття (`closing`) він уже недійсний.
  const token = session.token()
  // Після межі відкинутих (`client-data.md` «Сховища, власність рядка й версія», «Епоха версій») кожна відповідь до нової сесії відкидається,
  // тож читання за сигналом — запит без шансу, як і читання рядків тактом. Одна
  // перевірка для всіх шляхів читання приймача: сигнали не збираються, а
  // пачка, що чекає (зокрема дочитування мінімальної версії), відкидається.
  // Наслідок осідання за межею, до будь-якого `admit` і без коду
  // й цілі: питає шлюз. Самотест (`receiver-reads-unavailable`) вимикає
  // зупинку, а шлюз під ним допускає читання приймача (K1, K2, R9).
  const halted = () =>
    writer.source.settledPastBound() &&
    !writer.defects.has("receiver-reads-unavailable")

  const scopesOfRows = (entry: CatalogEntry): string[] => {
    const o = writer.objectOf(`${entry.kind}.${entry.name}`)
    const scopes = new Set<string>()
    for (const view of activeViews(writer, o.name)) {
      for (const key of view.keys) {
        const row = o.rows.get(key)
        const values = row === undefined ? undefined : visibleRow(row)
        if (row?.scope != null && values !== undefined) scopes.add(row.scope)
      }
    }
    return [...scopes]
  }

  // Канали за знімком прав (`realtime.md` «Підписки»): скоупи `scopeSets` виду об'єкта, нескоуплений
  // — `ZERO_UUID`; скоуплений `publicRead` — ще скоупи рядків активних
  // виглядів. Кожен канал — через `canSubscribe`, дзеркало SQL.
  const wanted = (): Set<string> => {
    const channels = new Set<string>()
    const state = ctx.rights()
    if (state === undefined) return channels
    const { snapshot } = state
    // Канали прав (`docs/architecture/realtime.md` «Підписки») не залежать від виглядів: зміна прав ховає й
    // рядки без живого вигляду. Скоуп кожного `scopeSets`, глобальний і
    // користувача — той самий `canSubscribe`, що й канали змін.
    const rights = [
      ...snapshot.scopeSets.map((s) =>
        channelTopic({
          kind: "rights",
          scopeKindId: s.scopeKind,
          scope: s.scope,
        })
      ),
      channelTopic({
        kind: "rights",
        scopeKindId: ZERO_UUID,
        scope: ZERO_UUID,
      }),
      ...(snapshot.userId === null
        ? []
        : [channelTopic({ kind: "user", userId: snapshot.userId })]),
    ]
    for (const channel of rights)
      if (canSubscribe(snapshot, channel, ctx.index)) channels.add(channel)
    const addChanges = (
      id: string,
      kind: string | undefined,
      more: Iterable<string> = []
    ) => {
      const scopes = new Set<string>(
        kind === undefined
          ? [ZERO_UUID]
          : snapshot.scopeSets
              .filter((s) => s.scopeKind === kind)
              .map((s) => s.scope)
      )
      for (const scope of more) scopes.add(scope)
      for (const scope of scopes) {
        const channel = channelTopic({
          kind: "changes",
          scopeKindId: kind ?? ZERO_UUID,
          scope,
          object: id,
        })
        if (canSubscribe(snapshot, channel, ctx.index)) channels.add(channel)
      }
    }
    const withViews = new Set<CatalogEntry>()
    for (const s of writer.registry.subsets())
      if (s.alive && !s.purged) withViews.add(s.form.object.entry)
    for (const entry of entries)
      if (withViews.has(entry))
        addChanges(
          entry.id,
          entry.scopeKindId,
          entry.scopeKindId !== undefined && entry.publicRead !== undefined
            ? scopesOfRows(entry)
            : []
        )
    // Регістр: скоупів рядків немає — рядок результату скоупу не несе.
    const read = new Set(
      resultViews(writer.registry).map((s) => s.result.register)
    )
    for (const { id, name, scopeKind } of registers)
      if (read.has(name)) addChanges(id, scopeKind)
    return channels
  }

  /** Регістр каналу змін; `undefined` — канал об'єкта чи прав. */
  const registerOf = (channel: string): ObjectName | undefined => {
    const parsed = parseTopic(channel)
    if (parsed?.kind !== "changes") return undefined
    const target = ctx.index.targetById.get(parsed.object)
    return target?.section === "registers" ? target.name : undefined
  }

  // Об'єкт і скоуп пари каналу змін; `null` — нескоуплений об'єкт (`ZERO_UUID`).
  const pairOf = (channel: string) => {
    const parsed = parseTopic(channel)
    if (parsed?.kind !== "changes") return undefined
    const entry = ctx.index.byId.get(parsed.object)
    if (entry === undefined) return undefined
    return {
      object: `${entry.kind}.${entry.name}` as ObjectName,
      scope: entry.scopeColumn === undefined ? null : parsed.scope,
    }
  }

  const marks = createMarkTimes(writer, pairOf)

  // Канал прав (скоупу чи глобальний) або користувача: його сигнал — вимога
  // знімка, а не читання рядків (`docs/architecture/realtime.md` «Розбір і пачка»).
  const rightsTopic = (channel: string) => {
    const parsed = parseTopic(channel)
    return parsed?.kind === "rights" || parsed?.kind === "user"
      ? parsed
      : undefined
  }

  // Відмова `auth` каналу прав (`realtime.md` «Відмова й розрив»): скоупу — скоуп поза межею тенанта, тож
  // пари скоупу кожного об'єкта його виду йдуть з пам'яті, а знімок
  // читається без джитера; глобального чи користувача — як відмова токена
  // з'єднання: версія й знімок. Відписка — після `purge`, як у каналу змін.
  const rightsRefused = (
    channel: string,
    topic: NonNullable<ReturnType<typeof rightsTopic>>,
    slot: Held
  ) => {
    const scoped =
      topic.kind === "rights" &&
      !(topic.scopeKindId === ZERO_UUID && topic.scope === ZERO_UUID)
    // Глобальний канал чи користувача регістрів сам не прибирає: рядки судить
    // знімок, який читається одразу.
    const lost = scoped
      ? registers.filter((t) => t.scopeKind === topic.scopeKindId)
      : []
    ctx.refuse(new Set(lost.map((t) => t.name)), (w) => {
      if (scoped)
        for (const entry of ctx.index.byId.values())
          if (entry.scopeKindId === topic.scopeKindId)
            w.purge(`${entry.kind}.${entry.name}`, { scope: topic.scope })
      w.releaseChannel(channel)
    })
    if (!scoped) ctx.requestVersion()
    ctx.requireRights({ jitter: false, refreshTokens: false })
    guarded(() => slot.off?.())
  }

  const onError = (error: SignalError) => {
    handleError(error)
    recomputeLive()
  }
  const handleError = (error: SignalError) => {
    if (stopped) return
    // Розрив: рядки каналу (чи всі) не знають, що пропустили (`realtime.md` «Відмова й розрив»).
    if (error.kind === "transport") {
      if (error.channel !== undefined && !held.has(error.channel)) return
      ctx.commit((w) => w.markDisconnected(error.channel), token)
      marks.noteDisconnect(
        error.channel === undefined ? held.keys() : [error.channel]
      )
      return
    }
    // Друга відмова токена з'єднання поспіль: транспорт не відновиться.
    if (error.final === true) return ctx.connectionRefused()
    // Відмова без каналу — токен з'єднання: `version` звіряє користувача (ядро
    // даних «Звірка сумісності й контракт сесії»), N відмов однієї мікрозадачі
    // — один запит.
    if (error.channel === undefined) return ctx.requestVersion()
    const slot = held.get(error.channel)
    if (slot === undefined) return
    held.delete(error.channel)
    refused.add(error.channel)
    const topic = rightsTopic(error.channel)
    if (topic !== undefined) return rightsRefused(error.channel, topic, slot)
    // Дані пари, на які права зникли, не лишаються в пам'яті (`docs/architecture/realtime.md` «Відмова й розрив»); `purge`
    // скидає й незакриту пачку пари через `purged`. Рядки розриву каналу
    // прибирає той самий `purge`: окремого зняття позначок немає, тож і кадру
    // з ними як свіжими. Відписка — після `purge`: її виняток не лишає рядків.
    const channel = error.channel
    const pair = pairOf(channel)
    const register = registerOf(channel)
    ctx.refuse(new Set(register === undefined ? [] : [register]), (w) => {
      if (pair !== undefined) w.purge(pair.object, { scope: pair.scope })
      w.releaseChannel(channel)
    })
    guarded(() => slot.off?.())
  }

  // Канал (пере)підписано — з `recovered` чи без, зокрема тихе повторне
  // приєднання: `joinAt` каналу — нова епоха (`realtime.md` «Потік»: `recovered` для свіжості не
  // береться), а його об'єкт іде в хвилю приєднання ядра. Знімає позначки
  // лише читання, що почалось після цієї епохи.
  const handleSubscribed = (channel: string, recovered: boolean) => {
    if (stopped || !held.has(channel)) return
    if (rightsTopic(channel) !== undefined) {
      // Перше приєднання каналу прав — хвиля без об'єкта: вікно між знімком
      // і підпискою читається разом із приєднаннями каналів змін, тож
      // запиту понад хвилю немає. Повторне без `recovered` — доказ втрати
      // сигналів (той самий, що в каналу змін): вимога знімка з джитером,
      // допущена й на прихованій вкладці; з `recovered` пропущене дійшло.
      const rejoined = session.epochs.joinAt(channel) > 0
      session.epochs.join(channel)
      if (!rejoined) return ctx.joinWave()
      if (!recovered) ctx.requireRights({ jitter: true, refreshTokens: false })
      return
    }
    const name = pairOf(channel)?.object ?? registerOf(channel)
    if (name === undefined) return
    session.epochs.join(channel)
    ctx.joinWave(name)
  }
  const offSubscribed = guarded(() =>
    transport.onSubscribed(({ channel, recovered }) => {
      handleSubscribed(channel, recovered)
      recomputeLive()
    })
  )

  // ------------------------------------------------------------ пачка

  const seen = new Set<string>()
  // Дублікат за `id` відкидається; вікно — останні `SEEN_SIGNALS_MAX`.
  const isDuplicate = (id: string): boolean => {
    if (seen.has(id)) return true
    seen.add(id)
    if (seen.size > SEEN_SIGNALS_MAX) {
      const [oldest] = seen
      if (oldest !== undefined) seen.delete(oldest)
    }
    return false
  }

  let open: Open | undefined
  // Закриті пачки, що чекають осідання читання в польоті, зливаються в одну:
  // «один запит на вигляд за пачку» тримається і під зворотним тиском.
  let waiting: Batch | undefined
  let flying = false

  const closeOpen = (batch: Open) => {
    if (open !== batch) return
    open = undefined
    batch.quiet?.abort()
    batch.max.abort()
    if (stopped) return
    enqueue(batch.batch)
  }

  const startOpen = (): Open => {
    const max = new AbortController()
    const batch: Open = { batch: new Map(), quiet: undefined, max }
    void session.sleep(MAX_BATCH_MS, max.signal).then(() => {
      if (!max.signal.aborted) closeOpen(batch)
    })
    return batch
  }

  // Кожен сигнал відсуває закриття на `QUIET_MS`, але не далі за `MAX_BATCH_MS`
  // від першого.
  const collect = (fill: (batch: Batch) => void) => {
    if (stopped || halted()) return
    open ??= startOpen()
    const batch = open
    fill(batch.batch)
    batch.quiet?.abort()
    const quiet = new AbortController()
    batch.quiet = quiet
    void session.sleep(QUIET_MS, quiet.signal).then(() => {
      if (!quiet.signal.aborted) closeOpen(batch)
    })
  }

  function enqueue(batch: Batch) {
    waiting ??= new Map()
    mergeBatch(waiting, batch)
    pump()
  }

  function pump() {
    if (halted()) waiting = undefined
    if (flying || waiting === undefined || stopped) return
    const batch = waiting
    waiting = undefined
    flying = true
    run(batch)
      .catch((error: unknown) => writer.log({ kind: "listener-failed", error }))
      .finally(() => {
        flying = false
        pump()
      })
  }

  // ------------------------------------------------------------ розбір

  // Повідомлення каналу змін (`docs/architecture/realtime.md`
  // «Формат сигналу»): розібране схемою прийнятого повідомлення — схема
  // відправки `id` не несе й не пропустила б жодного.
  const onSignal = (topic: string, payload: unknown) => {
    if (stopped || !held.has(topic)) return
    // Сигнал каналу прав (будь-яке тіло, і нерозібране) — вимога знімка з
    // джитером; користувача — ще й позначка поновлення токенів (`docs/architecture/client-data.md` «Кеш прав клієнта», «Свіжість»).
    const rights = rightsTopic(topic)
    if (rights !== undefined)
      return ctx.requireRights({
        jitter: true,
        refreshTokens: rights.kind === "user",
      })
    const channel = parseTopic(topic)
    // Топік чужого формату запиту не дає.
    if (channel?.kind !== "changes") return
    const entry = ctx.index.byId.get(channel.object)
    const object: ObjectName | undefined =
      entry === undefined ? registerOf(topic) : `${entry.kind}.${entry.name}`
    if (object === undefined) return
    // Пара сигналу — скоуп каналу; нескоуплений об'єкт скоупу не має.
    const scope = entry?.scopeColumn === undefined ? null : channel.scope
    // Нерозібране — `invalidate` об'єкта топіка: сумісність уперед (реалтайм
    // «Формат сигналу»).
    const invalidate = () =>
      collect((batch) => {
        objectBatch(batch, object).invalidate.add(scope)
      })
    const change = receivedChangeSchema.safeParse(payload)
    const parsed = change.success
      ? change
      : receivedInvalidateSchema.safeParse(payload)
    if (!parsed.success) return invalidate()
    if (isDuplicate(parsed.data.id)) return
    // Регістр ключа не має: кожне повідомлення — про весь регістр.
    if (entry === undefined) return invalidate()
    // Об'єкт повідомлення — не об'єкт топіка: довіряємо топіку (його
    // авторизував сервер), а не тілу, і читаємо весь об'єкт топіка.
    if (parsed.data.object.toLowerCase() !== channel.object) return invalidate()
    if (!change.success || parsed.data.op === "invalidate") return invalidate()
    const { op, keys, row_ver: version } = change.data
    const [column, value] = Object.entries(keys)[0] ?? []
    // Колонка, якої каталог не знає як ключ, — нерозібране.
    if (column !== entry.key || value === undefined) return invalidate()
    collect((batch) =>
      addKey(objectBatch(batch, object), value.toLowerCase(), {
        version: op === "delete" ? -1 : version,
        deleted: op === "delete",
        attempt: 0,
        scopes: new Set([scope]),
      })
    )
  }

  // ------------------------------------------------------------ кроки 1–7

  // Крок 2: ключ у сховищі (чи в пам'яті версій) з підтвердженою версією не
  // меншою за `row_ver` — відлуння. Версії різних епох не впорядковані, а
  // рядок з позначкою перемикання епохи чекає перечитування і так.
  const isEcho = (
    o: ObjectState,
    key: Key,
    e: RowEntry | undefined,
    version: number
  ): boolean => {
    if (e?.stale.epoch !== undefined) return false
    const known = e ?? session.epochs.seen(keyId(o.name, key))
    if (known === undefined) return false
    if (differentEpochs(known.versionEpoch, session.versions.current()))
      return false
    return known.version >= version
  }

  const classify = (
    o: ObjectState,
    batch: ObjectBatch,
    hasViews: boolean
  ): Plan | undefined => {
    const stored: Key[] = []
    const fresh: Key[] = []
    for (const [key, signal] of batch.keys) {
      const e = o.rows.get(key)
      const live = e !== undefined && e.owners > 0 && e.removed === undefined
      // Крок 1: `delete` першим, до перевірки версії — він несе версію стану
      // «до». Ключа немає (зокрема власне відлуння) — нічого; ключ є —
      // перечитування, а `removed` лише за порожньою відповіддю.
      if (signal.deleted) {
        if (live) stored.push(key)
        else if (signal.version >= 0 && !isEcho(o, key, e, signal.version))
          fresh.push(key)
        continue
      }
      if (isEcho(o, key, e, signal.version)) continue
      // Кроки 3 і 5: ключ у сховищі з меншою версією і ключ, якого там немає.
      if (e !== undefined && e.owners > 0) stored.push(key)
      else fresh.push(key)
    }
    // Без вигляду новому ключу нікому підказувати `hasNewRows`.
    if (!hasViews) fresh.length = 0
    const count = stored.length + fresh.length
    // Кроки 6–7: `invalidate` чи пачка понад межу ключів читає об'єкт цілим.
    const whole = batch.invalidate.size > 0 || count > limits.keysPerRequest
    if (count === 0 && batch.invalidate.size === 0) return undefined
    return { stored, fresh, whole }
  }

  const startJob = (
    object: ObjectName,
    o: ObjectState,
    plan: Plan,
    signals: ObjectBatch
  ): Job | undefined => {
    // Пачка з самих дочитувань мінімальної версії — K2; щойно в ній є сигнал,
    // це читання сигналу (K1): зливаючись, пачка бере менший `attempt`.
    // Порожнього плану тут не буває (`classify` без ключів дає `whole`, і це
    // не `startJob`), але порожній випадок названо явно: це читання сигналу.
    const planned = [...plan.stored, ...plan.fresh]
    const retried =
      planned.length > 0 &&
      planned.every((key) => (signals.keys.get(key)?.attempt ?? 0) > 0)
    // Рішення читати ключі — шлюзу (спека ядра §5.3).
    const admitted = writer.source.admit(
      retried
        ? { reason: "requirement", requirement: "min-version" }
        : { reason: "signal" },
      { kind: "keys", object },
      retried ? "K2" : "K1"
    )
    if (!isPermit(admitted)) return undefined
    const lease = writer.source.lease()
    const flight = admitted.flight({ lease, kind: "keys" })
    const read = tracked(writer.source, flight)
    const owned = new Set(plan.stored)
    return {
      object,
      o,
      plan,
      signals,
      flight,
      epochs: read.epochs,
      answer: readKeys(read.source, o.entry, [...plan.stored, ...plan.fresh], {
        keysPerRequest: limits.keysPerRequest,
        known: (keys) => o.rows.knownFor(keys, { owned, form: "list" }),
      }).then(
        (rows) => ({ rows }),
        (error: unknown) => {
          // Збій читання не губить сигнал мовчки: вигляди об'єкта позначено, а
          // журнал знає (як `reread` ключа після власного запису). Закриття
          // обмежувача — не збій: так закривається рантайм.
          if (!(error instanceof ReadLimiterClosed))
            writer.log({ kind: "listener-failed", error })
          return { error }
        }
      ),
    }
  }

  const readEpochOf = (job: Job) =>
    required(job.flight.epoch, "its start epoch")

  // Крок 5: новий рядок у сховище не пишеться; `hasNewRows` лише тим виглядам
  // `full` і вікна, чий фільтр він проходить (`realtime.md` «Обробка пачки об'єкта», п. 5).
  const markNewRow = (w: Writer, job: Job, row: ServerRow) => {
    const { object, o } = job
    const scope = scopeOf(o.entry, row.values)
    if (!session.verdict.newRowHint(object, row.key, scope, readEpochOf(job)))
      return
    for (const view of activeViews(writer, object)) {
      const { kind } = view.spec
      if (kind !== "full" && kind !== "window") continue
      if (!view.form.test(row.values)) continue
      w.markViews(object, { hasNewRows: true }, view)
    }
  }

  // `at` і `attempt` — лише облік для діагностики (`sync()`): час пробудження
  // паузи й спроба, яку вона зробить; поведінки вони не змінюють.
  const retries = new Map<
    string,
    {
      chain: object
      object: ObjectName
      key: Key
      scope: string | null
      at: number
      attempt: number
    }
  >()
  // Дочитування мінімальної версії: після паузи ключ іде в ту саму чергу
  // зведених пачок, а не окремим шляхом.
  const scheduleRetry = (
    object: ObjectName,
    key: Key,
    version: number,
    attempt: number
  ) => {
    const id = `${object}\u0000${key}`
    const chain = {}
    const scope = writer.objectOf(object).rows.get(key)?.scope ?? null
    const pause = retryPause(attempt)
    retries.set(id, {
      chain,
      object,
      key,
      scope,
      at: writer.now() + pause,
      attempt,
    })
    void session.sleep(pause).then(() => {
      if (retries.get(id)?.chain !== chain) return
      retries.delete(id)
      if (stopped) return
      // Позначку вже зняло інше читання — дочитувати нічого.
      const mark = writer.objectOf(object).rows.get(key)?.stale.minVersion
      if (mark === undefined || mark.v < version) return
      const batch: Batch = new Map()
      addKey(objectBatch(batch, object), key, {
        version,
        deleted: false,
        attempt,
        scopes: new Set([scope]),
      })
      enqueue(batch)
    })
  }

  // Епохи частин і рядків відповіді читання ключів: одна множина для брами
  // проходу й для `apply` з єдиною прийнятою епохою.
  const answerEpochs = (job: Job, rows: readonly ServerRow[]) => {
    const epochs = new Set(job.epochs)
    for (const row of rows) epochs.add(row.versionEpoch ?? null)
    return epochs
  }

  // Відповідь читання ключів одного об'єкта: один шлюз епох на всю відповідь
  // (крок 4 проходу: епохи частин і рядків), далі один `apply` з єдиною
  // прийнятою епохою. Другий шлюз усередині `Writer.apply` на вже прийнятих
  // епохах нічого не змінює (`acceptEpoch` — `apply` без побічних ефектів),
  // тож відповідь без рядків теж проходить шлюз за епохою частин. Кількість
  // перевірок лишається, як на `main`: єдину форму брами дає SK-5.
  const settleJob = (
    w: Writer,
    job: Job,
    rows: readonly ServerRow[],
    retry: (object: ObjectName, key: Key, version: number, at: number) => void
  ) => {
    const { object, o, plan, signals } = job
    const readEpoch = readEpochOf(job)
    const epochs = answerEpochs(job, rows)
    const versionEpoch = [...epochs].find((epoch) => epoch !== null) ?? null
    const isHeld = (key: Key) => (o.rows.get(key)?.owners ?? 0) > 0
    const returned = new Map(rows.map((row) => [row.key.toLowerCase(), row]))
    const absent = plan.stored.filter(
      (key) => isHeld(key) && !returned.has(key)
    )
    const written = w.apply(object, { rows, absent }, readEpoch, versionEpoch)
    if (written === "discarded") return
    for (const key of plan.stored) {
      const row = returned.get(key)
      const signal = signals.keys.get(key)
      if (row === undefined || signal === undefined || !isHeld(key)) continue
      // Крок 4: повернулась версія, менша за `row_ver` сигналу (репліка,
      // затримка) — ключ чекає мінімальну версію й дочитується. Звичайне
      // перечитування `stale` не ставить.
      if (row.version >= signal.version) continue
      // Ключ чи пара рядка, поховані з початку читання (purge каналом,
      // правами, ключа): відповідь, що стартувала до purge, після нього
      // нічого не пише й не шле — ні позначки мінімальної версії рядку, який
      // вигляди тримають уже з новішого читання, ні дочитування. Рядок гоїть
      // хвіст самої відмови. Причина відмови називає лише першу позначку:
      // сховання чи слот, новіші за читання, заступають надгробок, тож ключ і
      // збережену пару питаємо окремо. Сама заборона пари сюди не входить.
      const put = written.get(row.key)
      if (put?.result === "rejected" && put.reason === "buried") continue
      const entry = o.rows.get(key)
      if (
        session.verdict
          .marks(object, key, entry, undefined, readEpoch)
          .some(({ kind }) => kind === "certain")
      )
        continue
      const scope = entry?.scope ?? null
      // Лише горизонт витіснення: надгробок міг бути purge, а міг — хибним
      // збігом кошика. Реакція та сама, що в сховищах (`client-data.md` «Сховища, власність рядка й версія», «Правило версії»):
      // сховати значення й перечитати ключ без `minVersion` — позначка, яку
      // purge зробив нездійсненною, лишилась би без строку (#374).
      if (evictedSinceRead(object, key, scope, readEpoch)) {
        w.hideByHorizon(object, [key])
        continue
      }
      const had = marks.minVersionBefore(object, key)
      w.markStale(object, [key], signal.version)
      marks.noteMinVersion(object, key, had)
      const mark = o.rows.get(key)?.stale.minVersion
      if (
        mark !== undefined &&
        mark.v >= signal.version &&
        retryLeft(signal.attempt)
      )
        retry(object, key, signal.version, signal.attempt + 1)
    }
    const fresh = new Set(plan.fresh)
    for (const row of rows) {
      if (fresh.has(row.key.toLowerCase()) && !isHeld(row.key))
        markNewRow(w, job, row)
    }
  }

  const run = async (batch: Batch): Promise<void> => {
    const jobs: Job[] = []
    // ТЧ власників читання ключів: шапка пишеться після їхнього осідання, щоб
    // нова версія шапки не застала ТЧ у польоті (зайве перечитування).
    const sectionsOf = new Map<Job, Promise<void>>()
    // Вимога «склад не підтверджено» (`realtime.md` «Обробка пачки об'єкта», п. 7) — усім виглядам об'єкта,
    // видимим і невидимим; на прихованій вкладці `needsRefresh` знімок
    // виводить із неї сам. Наступна епоха: читання пачки стартують з неї й
    // знімають вимогу, а ті, що вже в польоті, — ні.
    const since = session.epochs.next()
    const requireViews = (objects: readonly ObjectName[]) => {
      if (objects.length === 0) return
      ctx.commit((w) => {
        for (const object of objects)
          w.markViews(object, { unconfirmedSince: since })
      }, token)
    }
    const unconfirmed: ObjectName[] = []
    const results = new Set<ObjectName>()
    const keyed: {
      object: ObjectName
      stale: boolean
      signals: ObjectBatch
      o: ObjectState
      views: ReturnType<typeof activeViews>
      plan: Plan
      note: (reread: readonly Subset[]) => void
    }[] = []
    // Сплеск (`docs/architecture/realtime.md` «Метрики»): об'єкти, що читаються
    // ключами, і ті, чиїм видимим виглядам пачка поставила вимогу, — у мить
    // пачки, хоч би коли вигляд її прочитав.
    const burst = { objects: 0, views: 0 }
    const count = (views: ReturnType<typeof activeViews>) => {
      burst.objects++
      burst.views += views.filter((v) => v.visible).length
    }
    for (const [object, signals] of batch) {
      // Несумісний об'єкт (ядро даних «Звірка сумісності й контракт сесії»):
      // читання ключів судить шлюз (K1, K2) у `startJob`; цілий об'єкт і
      // непочате читання ключів стереже іменована перевірка — вона береже не
      // читання, а позначки виглядів, сплеск і діагностику (рішення
      // архітекторки 25.11).
      const stale = writer.isStale(object)
      if (ctx.index.registerByRef.has(object)) {
        const visible = resultsOf(writer.registry, object).filter((s) =>
          targetVisible(s.targetState)
        )
        if (!stale) results.add(object)
        if (!stale && !ctx.tabHidden() && visible.length > 0) {
          burst.objects++
          burst.views += visible.length
        }
        continue
      }
      const o = writer.objectOf(object)
      const views = activeViews(writer, object)
      const plan = classify(o, signals, views.length > 0)
      if (plan === undefined) continue
      const watcher = ctx.signalReads?.()
      const note = (reread: readonly Subset[]) =>
        guarded(() =>
          watcher?.(object, {
            by: "batch",
            keys: [...plan.stored, ...plan.fresh].map((key) => ({
              key,
              scopes: [...(signals.keys.get(key)?.scopes ?? [])],
            })),
            invalidated: [...signals.invalidate],
            whole: plan.whole,
            views: reread,
          })
        )
      if (plan.whole) {
        if (stale) continue
        // Прихована вкладка нічого не шле (`docs/architecture/realtime.md` «Обробка пачки об'єкта»): вигляди чекають `resume()`.
        // Іменована перевірка (рішення архітекторки 25.11): вона береже не
        // читання, а діагностику — перечитування й сплеску тут немає.
        if (ctx.tabHidden()) note([])
        else {
          if (watcher !== undefined)
            note(revalidateTargets(writer, object, { visibleOnly: true }))
          count(views)
        }
        unconfirmed.push(object)
        continue
      }
      keyed.push({ object, stale, signals, o, views, plan, note })
    }
    // Вимога — до читань ключів: перепланування від `commit` стає в чергу
    // мікрозадач раніше за скидання збирача, тож вигляди й ключі змішаної
    // пачки йдуть одним запитом. Коли читати вигляд, вирішує строк вимоги, і
    // пачка цього читання не чекає.
    requireViews(unconfirmed)
    if (results.size > 0) ctx.requireResults(results, since)
    // Сигнал, чиє читання не почалось (прихована вкладка, зокрема коли її
    // сховав слухач `commit` вище), лишає виглядам об'єкта вимогу. Судить
    // відмова шлюзу, а не друга перевірка вкладки.
    const unread: ObjectName[] = []
    for (const { object, stale, signals, o, views, plan, note } of keyed) {
      const job = startJob(object, o, plan, signals)
      if (job === undefined) {
        if (stale) continue
        note([])
        unread.push(object)
        continue
      }
      jobs.push(job)
      count(views)
      // Нова версія шапки власника з видимою ТЧ веде до перечитування ТЧ
      // (`realtime.md` «Обробка пачки об'єкта», п. 3): її читання йде в тому самому пакеті, що й шапка, а
      // не окремим запитом після неї. Відповідь ТЧ несе `ownerVersion`, тож
      // після запису шапки вигляд ТЧ уже не застарілий.
      const owners = new Set(plan.stored)
      const sections = views.flatMap((view) => {
        const spec = view.spec
        if (!view.visible || spec.kind !== "section" || !owners.has(spec.owner))
          return []
        const subset = writer.registry.find(spec)
        return subset?.loaded === true ? [subset] : []
      })
      note(sections)
      if (sections.length > 0) {
        const why = { reason: "signal", site: "R9" } as const
        const flight = singleFlight(
          writer,
          o,
          admitViews(writer, sections, why),
          {
            visibleOnly: false,
            why,
          }
        ).done.catch((error: unknown) =>
          writer.log({ kind: "listener-failed", error })
        )
        sectionsOf.set(job, flight)
      }
    }
    requireViews(unread)
    if (burst.objects > 0) writer.log({ kind: "revalidate-burst", ...burst })
    // Кожне читання ключів осідає своєю відповіддю (і ТЧ свого об'єкта), одним
    // `commit`: відповідь, що чекала б повільних перечитувань інших об'єктів
    // пачки, лягла б пізніше за новіші читання й розійшлася б із ними (П15).
    // Пачка тримає single-flight, доки не осядуть читання ключів, а з ними й ТЧ
    // власників: шапка осідає після них.
    const land = async (job: Job) => {
      const answered = await job.answer
      const entry: LandEntry = {
        flight: job.flight,
        job,
        again: [],
        ...("rows" in answered
          ? { rows: answered.rows }
          : { failure: { error: answered.error } }),
        // Шапка осідає після ТЧ власника: прохід чекає його.
        ...(sectionsOf.has(job) ? { after: sectionsOf.get(job)! } : {}),
      }
      await settleAfter<LandEntry>(writer.session, [entry], {
        token,
        what: "writer",
        // Приймач зупинено: нічого не пишеться й журналу пізньої відповіді
        // немає (Власного токена приймач не має, див. `token` вище).
        quiet: () => stopped,
        // Збій читання не губить сигнал: вигляди об'єкта чекають перечитування.
        // Вимогу ставить шов кроку 7, а не гачок кроку 3: той самий вхід, що в
        // усіх осідань стану цілі.
        settleTarget: (flight, outcome, _evidence, failure) =>
          requireUnreadKeys(
            subsetsOf(writer, entry.job.o),
            flight,
            outcome,
            failure,
            since
          ),
        gate: ({ flight, job, rows }) =>
          session.acceptEpochs(
            answerEpochs(job, required(rows, "its answer")),
            required(flight.epoch, "its start epoch")
          ),
        apply: ({ job, rows, again }, scope) =>
          settleJob(
            createWriter(writer, scope),
            job,
            required(rows, "its answer"),
            (...args) => again.push(args)
          ),
        applyFailed: (_entry, error) =>
          writer.log({ kind: "listener-failed", error }),
        // Збій застосування лишає рядки без власника так само, як відповідь.
        sweep: (scope) => writer.ops.sweep(scope),
        // Дочитування мінімальної версії (K2) — після області запису.
        settled: ({ again }) => {
          for (const args of again) scheduleRetry(...args)
        },
      })
    }
    await Promise.all(jobs.map(land))
  }

  // Відпущений канал тримає епоху відпускання, лише поки в сховищі є його
  // рядки: без них забувається, і регістри не ростуть (перевірка — на такті,
  // а не на кожному `commit`).
  const forgetReleased = () => {
    if (session.epochs.released().next().done === true) return
    ctx.commit((w) => w.forgetReleased(), token)
  }

  const join = (channel: string) => {
    const slot: Held = { off: undefined }
    held.set(channel, slot)
    // Утримання — до підписки: розрив з'єднання до першого `onSubscribed`
    // уже стосується каналу.
    ctx.commit((w) => w.holdChannel(channel), token)
    const off = guarded(() => transport.subscribe([channel], onSignal, onError))
    if (held.get(channel) === slot) slot.off = off
    else guarded(() => off?.())
  }

  const sync = () => {
    planned = false
    if (stopped || !writer.session.token().valid) return
    const next = wanted()
    for (const [channel, slot] of [...held]) {
      if (next.has(channel)) continue
      held.delete(channel)
      // Позначок відпускання не знімає: рядок, що лишився ціллю `include`,
      // доводить читання після відпускання. Відписка — після нього.
      ctx.commit((w) => w.releaseChannel(channel), token)
      guarded(() => slot.off?.())
    }
    for (const channel of next)
      if (!held.has(channel) && !refused.has(channel)) join(channel)
    recomputeLive()
  }

  const touch = () => {
    if (stopped || planned) return
    planned = true
    queueMicrotask(sync)
  }

  return {
    get liveUpdatesLost() {
      return lost
    },
    touch,
    waitingKeys: () =>
      waiting === undefined
        ? []
        : [...waiting].flatMap(([object, batch]) =>
            [...batch.keys.keys()].map((key) => ({ object, key }))
          ),
    minVersionRetries: () =>
      [...retries.values()].map(({ object, key, at, attempt }) => ({
        object,
        key,
        at,
        attempt,
      })),
    refreshTokens() {
      if (stopped || held.size === 0) return
      const channels = [...held.keys()]
      void guarded(() => transport.refreshTokens(channels))?.catch(
        (error: unknown) => writer.log({ kind: "listener-failed", error })
      )
    },
    tick() {
      if (stopped) return
      forgetReleased()
      const oldest = marks.oldest()
      if (oldest === undefined) return
      const entry: CoreLogEntry = {
        kind: "stale-age",
        ageMs: writer.now() - oldest.at,
        ...(oldest.object === undefined ? {} : { object: oldest.object }),
      }
      writer.log(entry)
    },
    snapshotReplaced() {
      refused.clear()
      touch()
    },
    purged(object, target) {
      const drop = (batch: Batch) => {
        const found = batch.get(object)
        if (found === undefined) return
        if ("keys" in target)
          for (const key of target.keys) found.keys.delete(key.toLowerCase())
        else {
          found.invalidate.delete(target.scope)
          for (const [key, signal] of found.keys) {
            signal.scopes.delete(target.scope)
            if (signal.scopes.size === 0) found.keys.delete(key)
          }
        }
        if (found.keys.size === 0 && found.invalidate.size === 0)
          batch.delete(object)
      }
      // Самотест (`receiver-purge-keeps-batch`): пачка пари, що збирається,
      // лишається після `purge` пари — модель мусить почервоніти.
      const keep =
        "scope" in target && writer.defects.has("receiver-purge-keeps-batch")
      if (open !== undefined && !keep) drop(open.batch)
      if (waiting !== undefined) drop(waiting)
      for (const [id, retry] of retries) {
        if (retry.object !== object) continue
        if (
          "keys" in target
            ? target.keys.some((k) => k.toLowerCase() === retry.key)
            : retry.scope === target.scope
        )
          retries.delete(id)
      }
    },
    stop() {
      stopped = true
      open?.quiet?.abort()
      open?.max.abort()
      open = undefined
      waiting = undefined
      retries.clear()
      guarded(() => offSubscribed?.())
      for (const slot of held.values()) guarded(() => slot.off?.())
      held.clear()
      untilLost?.abort()
      untilLost = undefined
      if (lost) {
        lost = false
        ctx.liveUpdatesStopped()
      }
      // Службові мапи не переживають приймача.
      seen.clear()
      refused.clear()
      marks.clear()
    },
  }
}
