import { versionEpochSchema } from "simetra/model"
import { NO_DEFECTS, type Defects } from "./defects"
import type { CoreLimits } from "./types"

/**
 * Session epoch counter with key/pair tombstones, version memory and the
 * eviction horizon (`docs/architecture/client-data.md` «Сесія й рантайм», «Токени й надгробки»;
 * «Сховища, власність рядка й версія», «Правило версії»). Ids are
 * `"<object>\u0000<key>"` for a key and `"<object>\u0000scope\u0000<scope>"`
 * for a pair.
 */
export interface Epochs {
  now(): number
  /** Increments first, then returns. */
  next(): number
  /** A tombstone with the next epoch, or with `at` (a mark's epoch, never lowering a newer tombstone). */
  bury(id: string, at?: number): void
  /**
   * The tombstone epoch is greater than `readEpoch`, or the id is a pair the
   * rights barrier denies and the read started before the barrier.
   */
  buriedSince(id: string, readEpoch: number): boolean
  /**
   * Records a version with epoch `next()`: the max with the known one in the
   * same version epoch; a known version of another non-empty version epoch
   * is replaced (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Епоха версій»).
   */
  remember(id: string, version: number, versionEpoch: string | null): void
  seen(id: string): Seen | undefined
  /**
   * Gives memory entries without a version epoch the epoch `previous` that a
   * switch left: a `null` answer compared with it before the switch,
   * so after it the entry belongs to the old epoch, not to the new one.
   */
  adopt(previous: string): void
  /** The horizon of the id's bucket is greater than `readEpoch`. */
  evictedSince(id: string, readEpoch: number): boolean
  /**
   * `buriedSince` or `evictedSince`: the one question "was the id buried
   * since the read started", where an evicted tombstone counts as the burial
   * it may have been (`client-data.md` «Сховища, власність рядка й версія», «Правило версії»). The paths that only skip a stale answer
   * ask this; the stores that treat a horizon differently (hide the value, do
   * not drop the row) ask the two predicates separately.
   */
  buriedOrEvictedSince(id: string, readEpoch: number): boolean
  /**
   * Records that the key was hidden (`Writer.hide`) at a
   * fresh epoch and returns it. The mark outlives the store entry: a read
   * older than it must not show the row after the entry went away.
   */
  hide(id: string): number
  /** The hide mark of the id is greater than `readEpoch`. */
  hiddenSince(id: string, readEpoch: number): boolean
  /**
   * The epoch of the recorded tombstone of the id; `undefined` — none. The
   * rights barrier and `buryObject` write no tombstone: whether a pair is
   * buried for a read is `buriedSince`.
   */
  tombstoneAt(id: string): number | undefined
  /** The epoch of the `hide` mark of the id; `undefined` — none. */
  hiddenMarkAt(id: string): number | undefined
  /**
   * The id is a pair the current rights snapshot denies, whenever the read
   * started; outside the window of a root-create exception.
   */
  denied(id: string): boolean
  /**
   * Buries the pair (scope, object) and records it as the last pair burial of
   * the object; every pair purge goes through it, not through `bury`.
   */
  buryPair(object: string, scope: string | null): void
  /**
   * The epoch of the last `buryPair` of the object (0 — none); under a rights
   * barrier that guards the object, at least its `appliedEpoch`; at least
   * the object's `buryObject` epoch.
   */
  lastPairBurial(object: string): number
  /**
   * Sets the rights barrier of the current snapshot (`docs/architecture/client-data.md` «Сховища, власність
   * рядка й версія», «Втрата доступу»):
   * a virtual tombstone of every pair the snapshot denies, newer than any
   * read that started before its `appliedEpoch`. `undefined` — none.
   */
  setBarrier(barrier: PairBarrier | undefined): void
  /**
   * Buries every pair of the object for a read that started before `at`
   * (a snapshot reopened pairs the previous one denied); unlike a pair tombstone it is never evicted; never lowers an
   * earlier mark.
   */
  buryObject(object: string, at: number): void
  /**
   * The receiver holds the channel (subscribed or subscribing;
   * `docs/architecture/realtime.md` «Свіжість після розриву»). A channel released before whose entry is still kept rejoins
   * after a gap: its `gapAt` becomes the release epoch, which is returned —
   * the caller marks the channel's stored rows with it. Otherwise (never
   * held, or the entry was forgotten) no gap: `undefined`.
   */
  hold(channel: string): number | undefined
  /**
   * The receiver released the channel (unsubscribed or refused): it is no
   * longer held and its `releasedAt` becomes `next()`.
   */
  release(channel: string): number
  /** Drops the entry of a released channel: the store holds no row of it. */
  forget(channel: string): void
  /** Released channels whose entry is kept. */
  released(): IterableIterator<string>
  /** Channels the receiver holds. */
  heldChannels(): IterableIterator<string>
  held(channel: string): boolean
  /**
   * A gap began on a held channel, or on every held channel when omitted (the
   * connection broke): `gapAt` becomes `next()`. A channel not held has no gap.
   */
  gap(channel?: string): void
  /** The held channel (re)joined — `recovered` or not: `joinAt` becomes `next()`. */
  join(channel: string): void
  /** The epoch of the held channel's last gap; 0 — none. */
  gapAt(channel: string): number
  /** The epoch of the held channel's last join; 0 — none. */
  joinAt(channel: string): number
  /** The release epoch of a released channel with an entry; 0 — none. */
  releasedAt(channel: string): number
  /**
   * A read that started at `readEpoch` saw every change of the channel it
   * was not told of — for a row it writes and for a view's composition read
   * then. Held: the channel never had a gap, or it rejoined after its last
   * gap and the read started at or after that join
   * (`gapAt < joinAt <= readEpoch`). Released with an entry: point-in-time —
   * the read started at or after the release, or the channel was proven for
   * it at the release (the same test with the values of that moment, or no
   * gap). Without an entry the channel waits for no signal: a read proves it
   * at its own moment.
   */
  channelProven(channel: string, readEpoch: number): boolean
  /**
   * A read lifts the mark `g` of the channel: held — the channel joined after
   * the mark and the read started at or after that join; not held — the read
   * started at or after the release (none kept — any read).
   */
  liftsMark(channel: string, mark: number, readEpoch: number): boolean
  /** Some held channel had a gap (a fast path for the store's apply). */
  gapped(): boolean
  /** Drops both maps, the horizon, the last pair burials and the channel registers. */
  clear(): void
  /** Sizes of the service maps (inspection); `horizon` counts raised buckets. */
  sizes(): {
    seen: number
    tombstones: number
    hidden: number
    horizon: number
    pairBurials: number
  }
}

/**
 * The rights barrier of one snapshot (`docs/architecture/client-data.md` «Сховища, власність рядка й
 * версія», «Втрата доступу»). A read that
 * started before `appliedEpoch` may have run before the snapshot's
 * transaction, in any request of the packet: a pair it denies is buried for
 * such a read on the one path both stores ask (`buriedSince`).
 */
export interface PairBarrier {
  /**
   * The epoch the current barrier acts from: it judges the reads that started
   * before it. `epochs.next()` when the snapshot was applied, or when a
   * `known` confirmation of it lifted a root-create exception.
   */
  readonly appliedEpoch: number
  /** The snapshot denies reading the pair (scope, object). */
  denies(object: string, scope: string | null): boolean
  /**
   * The scope is a root-create exception: neither `denies` nor an object
   * burial (`buryObject`) judges its pairs.
   */
  exempts(scope: string | null): boolean
  /**
   * The snapshot judges the object's pairs (a rights contract and a scope
   * column): lines of an owner with unknown scope are not written from a
   * read that started before `appliedEpoch`.
   */
  guards(object: string): boolean
}

/** A remembered version, the session epoch it was recorded at and its version epoch. */
export interface Seen {
  readonly version: number
  readonly epoch: number
  /** The version epoch of `version`; `null` — the database has none. */
  readonly versionEpoch: string | null
}

/**
 * Two version epochs that cannot be ordered: both non-empty and different
 * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Епоха версій»). `null` or absent — a replica or a database without
 * an epoch — compares with any epoch by version as usual.
 */
export function differentEpochs(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  return a != null && b != null && a !== b
}

/** Whether a value a caller gave is a row version epoch at all. */
export const isVersionEpoch = (value: unknown): value is string =>
  versionEpochSchema.safeParse(value).success

/**
 * Whether the shown row is newer than the base of an edit. Call it when you
 * keep a draft of your own: hold `version` and `versionEpoch` of the
 * `RowView` the edit started from as one pair, and pass that pair as `base`
 * and the row shown now as `row`. `true` — a save over this base without
 * `baseValues` gives `conflict`; with them only when an edited field of the
 * row differs from its base. Warn the user, or let them accept the shown row
 * as the new base. Do not compare the numbers yourself: a number is comparable only
 * within its version epoch.
 *
 * - Another epoch: always newer, whatever the numbers, a lower one too.
 * - The same epoch: newer when the number of the row is higher.
 * - One side, or both, without an epoch: the numbers alone decide, so an
 *   equal number of another epoch is not noticed.
 *
 * The base of a write: `docs/architecture/client-write.md` «`update`: база —
 * клітинки й версія».
 */
export function rowNewerThanBase(
  row: { readonly version: number; readonly versionEpoch?: string },
  base: { readonly version: number; readonly versionEpoch?: string }
): boolean {
  return (
    differentEpochs(row.versionEpoch, base.versionEpoch) ||
    row.version > base.version
  )
}

/**
 * The epoch a write keeps in store state (`docs/architecture/client-data.md` «Сховища, власність рядка й
 * версія», «Епоха версій»): the incoming
 * one, and for a `null` answer (a replica, a database without an epoch) the
 * epoch already held. Every write of an epoch into the store goes through it
 * (guarded by `__tests__/epoch-write-guard.test.ts`).
 */
export function effectiveEpoch(
  incoming: string | null | undefined,
  held: string | null | undefined
): string | null {
  return incoming ?? held ?? null
}

/**
 * The epoch an entry keeps when the store copies its own state (a stale
 * mark, a remembered lower bound): its own epoch, no incoming one. A write of
 * an answer never uses it — `effectiveEpoch` with a literal `null` held epoch
 * is refused by the guard, so the held epoch cannot be dropped by accident.
 */
export function heldEpoch(own: string | null | undefined): string | null {
  return own ?? null
}

/** The epoch id of a key: `"<object>\u0000<key>"`. */
export const keyId = (object: string, key: string): string =>
  `${object}\u0000${key}`

/**
 * The epoch id of a pair (scope, object): `"<object>\u0000scope\u0000<scope>"`;
 * the scope of an unscoped object (`null`) is the empty string.
 */
export const pairId = (object: string, scope: string | null): string =>
  `${object}${PAIR_MARK}${scope ?? ""}`

const PAIR_MARK = "\u0000scope\u0000"

/**
 * A mark of an own write newer than the start of its attempt
 * (`docs/architecture/client-write.md` «Спроба й write-back»): a key or pair tombstone, a `hide` of the key, or an eviction
 * horizon — an evicted tombstone may have been the purge of this key, as on
 * the read path (`client-data.md` «Сховища, власність рядка й версія», «Правило версії»). `scope` `undefined` — the pair is unknown and
 * not asked.
 */
export function markedSince(
  epochs: Pick<Epochs, "buriedOrEvictedSince" | "hiddenSince">,
  object: string,
  key: string,
  scope: string | null | undefined,
  readEpoch: number
): boolean {
  const id = keyId(object, key)
  return (
    epochs.buriedOrEvictedSince(id, readEpoch) ||
    epochs.hiddenSince(id, readEpoch) ||
    (scope !== undefined &&
      epochs.buriedOrEvictedSince(pairId(object, scope), readEpoch))
  )
}

/** The (object, scope) of a pair id; `undefined` for a key id. */
function pairOf(
  id: string
): { object: string; scope: string | null } | undefined {
  const at = id.indexOf(PAIR_MARK)
  // Ключ id має один NUL — одразу за об'єктом; ключ «scope…» з NUL у ньому
  // ядро не створює.
  if (at < 0 || id.indexOf("\u0000") !== at) return undefined
  const scope = id.slice(at + PAIR_MARK.length)
  return { object: id.slice(0, at), scope: scope === "" ? null : scope }
}

// FNV-1a 32 біти: стабільний хеш, тож один id завжди в одному кошику.
function fnv1a(id: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

export function createEpochs(
  limits: Pick<CoreLimits, "seenMax" | "tombstonesMax" | "horizonBuckets">,
  defects: Defects = NO_DEFECTS
): Epochs {
  let epoch = 0
  const seen = new Map<string, Seen>()
  const tombstones = new Map<string, number>()
  const hiddenMarks = new Map<string, number>()
  // Горизонт за хеш-кошиками, а не глобальний: на безперервному витісненні
  // вікна глобальна межа робила б `stale` майже кожну відповідь.
  // `Float64Array`: епоха — `number`, і 32 біти обрізали б її, тож горизонт
  // упав би нижче за епохи читань.
  const horizon = new Float64Array(limits.horizonBuckets)
  const bucket = (id: string) => fnv1a(id) % limits.horizonBuckets

  const evicted = (id: string, at: number) => {
    const b = bucket(id)
    if (at > (horizon[b] ?? 0)) horizon[b] = at
  }

  // Map зберігає порядок вставки: перший ключ — найстаріший (LRU за вставкою).
  function trim<V>(
    map: Map<string, V>,
    max: number,
    epochOf: (v: V) => number,
    skipHorizon: () => boolean
  ) {
    while (map.size > max) {
      const oldest = map.entries().next()
      if (oldest.done) return
      map.delete(oldest.value[0])
      if (!skipHorizon()) evicted(oldest.value[0], epochOf(oldest.value[1]))
    }
  }

  // Одне число на об'єкт без LRU: власник ТЧ з невідомим скоупом
  // перевіряється за будь-якою парою об'єкта, і витіснення його не губить.
  const pairBurials = new Map<string, number>()
  let barrier: PairBarrier | undefined
  // Регістри каналів сигналів: максимуми епох, а не лічильники поколінь —
  // порівнюються з епохою старту читання, як позначки й надгробки. Розрив і
  // приєднання — лише утримуваних каналів; відпущений канал тримає епоху
  // відпускання, поки в сховищі є його рядки.
  const heldSet = new Set<string>()
  const gaps = new Map<string, number>()
  const joins = new Map<string, number>()
  // Відпущений канал: епоха відпускання й регістри тієї миті — склад
  // вигляду судиться точково (читання після відпускання чи доведений тоді).
  const releases = new Map<string, { at: number; gap: number; join: number }>()
  const gapAt = (channel: string) => gaps.get(channel) ?? 0
  // Поховання всіх пар об'єкта (`buryObject`): одне число на об'єкт.
  const objectBurials = new Map<string, number>()

  // Віртуальний надгробок знімка: судить лише читання, що стартувало до
  // застосування знімка (пізніше читання сервер виконав після транзакції
  // знімка — його судила RLS).
  const barred = (id: string, readEpoch: number): boolean => {
    const judging =
      barrier !== undefined && readEpoch < barrier.appliedEpoch
        ? barrier
        : undefined
    if (judging === undefined && objectBurials.size === 0) return false
    const pair = pairOf(id)
    if (pair === undefined) return false
    // Підлога об'єкта — частина того самого бар'єра: пар R вона не судить,
    // як і `denies` (`client-data.md` «Сховища, власність рядка й версія», «Виняток `create` кореня»).
    if (
      readEpoch < (objectBurials.get(pair.object) ?? 0) &&
      barrier?.exempts(pair.scope) !== true
    )
      return true
    return judging !== undefined && judging.denies(pair.object, pair.scope)
  }

  // Предикати винесено, щоб `bury`/`remember` не створювали замикання на виклик.
  const skipTombstoneHorizon = () => defects.has("no-horizon-tombstones")
  const skipSeenHorizon = () => defects.has("no-horizon-seen")

  function bury(id: string, markEpoch?: number) {
    // Надгробок із явною епохою (позначка `removed`) не знижує новішого.
    const at =
      markEpoch === undefined
        ? ++epoch
        : Math.max(markEpoch, tombstones.get(id) ?? 0)
    tombstones.delete(id)
    tombstones.set(id, at)
    trim(tombstones, limits.tombstonesMax, (v) => v, skipTombstoneHorizon)
  }

  return {
    now: () => epoch,
    next: () => ++epoch,
    bury,
    buryPair(object, scope) {
      bury(pairId(object, scope))
      pairBurials.set(object, epoch)
    },
    lastPairBurial(object) {
      const real = pairBurials.get(object) ?? 0
      const all = Math.max(real, objectBurials.get(object) ?? 0)
      return barrier !== undefined && barrier.guards(object)
        ? Math.max(all, barrier.appliedEpoch)
        : all
    },
    setBarrier(next) {
      barrier = next
    },
    buryObject(object, at) {
      objectBurials.set(object, Math.max(at, objectBurials.get(object) ?? 0))
    },
    buriedSince: (id, readEpoch) =>
      (tombstones.get(id) ?? -1) > readEpoch || barred(id, readEpoch),
    remember(id, version, versionEpoch) {
      const at = ++epoch
      // Версії різних непорожніх епох не впорядковані: запис іншої заміняється.
      const found = seen.get(id)
      const held =
        found === undefined || differentEpochs(found.versionEpoch, versionEpoch)
          ? undefined
          : found
      seen.delete(id)
      seen.set(id, {
        version: Math.max(held?.version ?? -Infinity, version),
        epoch: at,
        versionEpoch: effectiveEpoch(versionEpoch, held?.versionEpoch),
      })
      if (!defects.has("unbounded-seen"))
        trim(seen, limits.seenMax, (v) => v.epoch, skipSeenHorizon)
    },
    seen: (id) => seen.get(id),
    adopt(previous) {
      // Порядок LRU не змінюється: це та сама пам'ять, лише з епохою.
      for (const [id, s] of seen) {
        if (s.versionEpoch !== null) continue
        seen.set(id, { ...s, versionEpoch: effectiveEpoch(null, previous) })
      }
    },
    evictedSince: (id, readEpoch) => (horizon[bucket(id)] ?? 0) > readEpoch,
    buriedOrEvictedSince: (id, readEpoch) =>
      (tombstones.get(id) ?? -1) > readEpoch ||
      barred(id, readEpoch) ||
      (horizon[bucket(id)] ?? 0) > readEpoch,
    hide(id) {
      const at = ++epoch
      hiddenMarks.delete(id)
      hiddenMarks.set(id, at)
      // Та сама межа й той самий горизонт, що в надгробків: витіснена позначка
      // `hide` піднімає горизонт кошика, тож читання, старше за неї, ховається.
      trim(hiddenMarks, limits.tombstonesMax, (v) => v, skipTombstoneHorizon)
      return at
    },
    hiddenSince: (id, readEpoch) => (hiddenMarks.get(id) ?? -1) > readEpoch,
    tombstoneAt: (id) => tombstones.get(id),
    hiddenMarkAt: (id) => hiddenMarks.get(id),
    denied(id) {
      if (barrier === undefined) return false
      const pair = pairOf(id)
      return pair !== undefined && barrier.denies(pair.object, pair.scope)
    },
    hold(channel) {
      if (heldSet.has(channel)) return undefined
      heldSet.add(channel)
      const released = releases.get(channel)
      releases.delete(channel)
      joins.delete(channel)
      if (released === undefined) {
        gaps.delete(channel)
        return undefined
      }
      gaps.set(channel, released.at)
      return released.at
    },
    release(channel) {
      const at = ++epoch
      const gap = heldSet.has(channel) ? gapAt(channel) : 0
      const join = joins.get(channel) ?? 0
      heldSet.delete(channel)
      gaps.delete(channel)
      joins.delete(channel)
      releases.set(channel, { at, gap, join })
      return at
    },
    forget(channel) {
      if (!heldSet.has(channel)) releases.delete(channel)
    },
    released: () => releases.keys(),
    heldChannels: () => heldSet.values(),
    held: (channel) => heldSet.has(channel),
    gap(channel) {
      if (channel !== undefined && !heldSet.has(channel)) return
      const at = ++epoch
      if (channel !== undefined) gaps.set(channel, at)
      else for (const held of heldSet) gaps.set(held, at)
    },
    join(channel) {
      if (heldSet.has(channel)) joins.set(channel, ++epoch)
    },
    gapAt,
    joinAt: (channel) => joins.get(channel) ?? 0,
    releasedAt: (channel) => releases.get(channel)?.at ?? 0,
    channelProven(channel, readEpoch) {
      if (heldSet.has(channel)) {
        const gap = gapAt(channel)
        const join = joins.get(channel) ?? 0
        return gap === 0 || (gap < join && join <= readEpoch)
      }
      // Читання, що почалось у розриві утримуваного каналу й лягло після його
      // відпускання, не доведене: «на свою мить» — лише канал без запису.
      const released = releases.get(channel)
      if (released === undefined || readEpoch >= released.at) return true
      const { gap, join } = released
      return gap === 0 || (gap < join && join <= readEpoch)
    },
    liftsMark(channel, mark, readEpoch) {
      if (!heldSet.has(channel))
        return readEpoch >= (releases.get(channel)?.at ?? 0)
      const join = joins.get(channel) ?? 0
      return join > mark && readEpoch >= join
    },
    gapped: () => gaps.size > 0 || releases.size > 0,
    clear() {
      heldSet.clear()
      gaps.clear()
      joins.clear()
      releases.clear()
      seen.clear()
      tombstones.clear()
      hiddenMarks.clear()
      horizon.fill(0)
      pairBurials.clear()
      barrier = undefined
      objectBurials.clear()
    },
    sizes: () => ({
      seen: seen.size,
      tombstones: tombstones.size,
      hidden: hiddenMarks.size,
      horizon: horizon.reduce((n, at) => (at > 0 ? n + 1 : n), 0),
      pairBurials: pairBurials.size,
    }),
  }
}
