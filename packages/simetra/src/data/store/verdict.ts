import { NO_DEFECTS, type Defects } from "./defects"
import { differentEpochs, keyId, pairId, type Epochs } from "./epoch"
import type { RowEntry } from "./object-store"
import type { Key, ObjectName } from "./types"

/**
 * One freshness mark that a read (or an attempt) started at `readEpoch` has not
 * seen, or a pair the rights deny it.
 */
export interface Mark {
  /**
   * `certain` — a tombstone, a buried pair or object, the rights barrier over
   * an older read; `denied` — the current rights snapshot denies the pair,
   * whenever the read started; `hide` — the rights hid the key; `horizon` — an
   * evicted mark of the same bucket, which may have been of this very id.
   */
  readonly kind: "certain" | "denied" | "hide" | "horizon"
  /** The key, the pair of the stored entry, or another pair of the answer. */
  readonly role: "key" | "stored" | "incoming"
  /**
   * `undefined` — the mark has no epoch of its own: a horizon, a denied pair,
   * and a pair buried by the barrier or with its whole object.
   */
  readonly epoch: number | undefined
}

/**
 * The pair a mark is asked of: a scope (`null` — the object has no scope
 * column), `"unknown"` — any pair of the object may be it, `undefined` — the
 * pair is not asked.
 */
export type JudgedScope = string | null | "unknown" | undefined

/** Why a write is refused. */
export type RejectReason =
  /** A certain mark. */
  | "buried"
  /** The pair is denied by the rights. */
  | "denied"
  /** Only a `hide` mark or a horizon. */
  | "unproven"
  /**
   * `section` — the header is hidden after the read started, or `removed`;
   * `write-back*` — the entry is hidden or `removed`, at any epoch.
   */
  | "slot"
  /** `write-back*`: the answer is of another pair than the entry. */
  | "moved"
  /** The slot `removed` is newer than the read. */
  | "absent-newer"
  /** A marker over no entry, over another copy, or over a newer `hide`. */
  | "marker-absent"
  | "marker-mismatch"
  | "marker-hidden"
  /** The object is marked stale-client: nothing of it is written. */
  | "stale-object"
  /** A second answer without a version epoch over a row already marked for it. */
  | "null-epoch-repeat"
  /** The entry holds a newer version. */
  | "older-version"

/** Why the values are not shown although the key has an entry. */
export type HideReason =
  /** A `hide` mark or a horizon that the read has not seen. */
  | "unproven"
  /** The row moved into a pair with a mark that the read has not seen. */
  | "moved-into-marked"
  /** The row moved into a pair the rights deny. */
  | "denied"

/** What a write does with an answer. */
export type Verdict =
  | { readonly act: "write" }
  | { readonly act: "reject"; readonly reason: RejectReason }

/**
 * What asks: `absence` — the proof "the server has no such row" over a stored
 * entry; `section` — lines of a tabular section; `write-back` — the row an own
 * command returned, `write-back-new` — of an own `create`; the read epoch is
 * the start of the attempt. A write-back without `entry` judges the marks
 * alone: the row has no owner, so its state is not a reason.
 */
export type VerdictKind =
  "absence" | "section" | "write-back" | "write-back-new"

/** The key a write is about (of the owner for `section`) and its pair. */
export interface JudgedKey {
  readonly object: ObjectName
  readonly key: Key
  readonly scope: JudgedScope
}

/** The marks of an entry that a read may lift. */
export interface Lifted {
  /** `stale.minVersion`: the entry has the version, or the bound is of another version epoch. */
  readonly minVersion: boolean
  /** `stale.hidden`. */
  readonly hidden: boolean
  /** The slot `removed`; a fresh "row absent" answer of such a read marks it anew. */
  readonly removed: boolean
}

/** The freshness judge of the store: the only place that compares marks. */
export interface StoreVerdict {
  /**
   * Every mark over the key, the pair of `stored` and the pair `incoming`
   * (only when it is another one). The order is the order of the proof: the
   * key, the stored pair, the incoming pair.
   */
  marks(
    object: ObjectName,
    key: Key,
    stored: Pick<RowEntry, "scope" | "hiddenAt"> | undefined,
    incoming: JudgedScope,
    readEpoch: number
  ): readonly Mark[]
  /** What the write of an answer started at `readEpoch` does over `entry`. */
  judge(
    kind: VerdictKind,
    at: JudgedKey,
    readEpoch: number,
    entry?: RowEntry
  ): Verdict
  /**
   * Which marks of `entry` a read started at `readEpoch` lifts: only a read
   * not older than a mark does. `minVersion` is judged by the version the
   * entry has now, so the caller asks after the merge.
   */
  lifts(entry: RowEntry, readEpoch: number): Lifted
  /**
   * The epoch from which a read may bring a refused row: of the slot `removed`
   * newer than the read, otherwise of the key tombstone. `undefined` — a repeat
   * lifts nothing: the pair is buried, or no mark refused the row.
   */
  refusedSince(
    object: ObjectName,
    key: Key,
    entry: Pick<RowEntry, "removed"> | undefined,
    readEpoch: number
  ): number | undefined
}

// Сталі: `judge` кличуть на кожен рядок сторінки, і рядок без позначок не має
// нічого створювати.
const NONE: readonly Mark[] = Object.freeze([])
const WRITE: Verdict = Object.freeze({ act: "write" })

const LIFTS_NOTHING: Lifted = Object.freeze({
  minVersion: false,
  hidden: false,
  removed: false,
})

const reject = (reason: RejectReason): Verdict => ({ act: "reject", reason })

function added(found: Mark[] | undefined, mark: Mark): Mark[] {
  if (found === undefined) return [mark]
  found.push(mark)
  return found
}

// Методи `epochs` кличуться через об'єкт у мить суду: спостерігач видимості
// підміняє їх на місці, і взяте наперед посилання обминуло б його.
export function createVerdict(
  epochs: Epochs,
  defects: Defects = NO_DEFECTS
): StoreVerdict {
  function pairMarks(
    found: Mark[] | undefined,
    object: ObjectName,
    scope: string | null,
    role: "stored" | "incoming",
    readEpoch: number
  ): Mark[] | undefined {
    const id = pairId(object, scope)
    let all = found
    if (epochs.denied(id))
      all = added(all, { kind: "denied", role, epoch: undefined })
    // Бар'єр і поховання об'єкта надгробка не пишуть, тож питання — предикату,
    // а епоху дає лише надгробок, який сам новіший за читання.
    if (epochs.buriedSince(id, readEpoch)) {
      const at = epochs.tombstoneAt(id)
      const epoch = at !== undefined && at > readEpoch ? at : undefined
      all = added(all, { kind: "certain", role, epoch })
    }
    if (epochs.evictedSince(id, readEpoch))
      all = added(all, { kind: "horizon", role, epoch: undefined })
    return all
  }

  const marks: StoreVerdict["marks"] = (
    object,
    key,
    stored,
    incoming,
    readEpoch
  ) => {
    const id = keyId(object, key)
    const role = "key"
    let all: Mark[] | undefined
    if (epochs.buriedSince(id, readEpoch))
      all = added(all, { kind: "certain", role, epoch: epochs.tombstoneAt(id) })
    // Мітка `epochs` переживає запис, а `hiddenAt` запису — її витіснення.
    const hidden = Math.max(
      epochs.hiddenMarkAt(id) ?? -1,
      stored?.hiddenAt ?? -1
    )
    if (hidden > readEpoch)
      all = added(all, { kind: "hide", role, epoch: hidden })
    if (epochs.evictedSince(id, readEpoch))
      all = added(all, { kind: "horizon", role, epoch: undefined })

    if (stored !== undefined)
      all = pairMarks(all, object, stored.scope, "stored", readEpoch)
    if (incoming === "unknown") {
      const epoch = epochs.lastPairBurial(object)
      if (epoch > readEpoch)
        all = added(all, { kind: "certain", role: "incoming", epoch })
    } else if (
      incoming !== undefined &&
      (stored === undefined || stored.scope !== incoming)
    )
      all = pairMarks(all, object, incoming, "incoming", readEpoch)
    return all ?? NONE
  }

  // Напрям безпеки обернений: відкинутий доказ лишає значення видимим. Тож
  // зупиняє його лише певна позначка, новіша за читання, — вона сама вже
  // прибрала рядок чи прибере. Заборона пари за новішого читання, `hide` і
  // горизонт доказу не зупиняють.
  function absence(
    at: JudgedKey,
    readEpoch: number,
    entry: RowEntry | undefined
  ): Verdict {
    const found = marks(at.object, at.key, entry, undefined, readEpoch)
    return found.some(({ kind }) => kind === "certain")
      ? reject("buried")
      : WRITE
  }

  /** Рядки ТЧ: слота для схованих рядків немає, тож будь-яка позначка відкидає. */
  function section(
    at: JudgedKey,
    readEpoch: number,
    entry: RowEntry | undefined
  ): Verdict {
    const found = marks(at.object, at.key, entry, at.scope, readEpoch)
    if (found.length > 0) {
      const certain = found.find(({ kind }) => kind === "certain")
      if (certain !== undefined)
        return reject(
          found.some((m) => m.kind === "denied" && m.role === certain.role)
            ? "denied"
            : "buried"
        )
      // Лише заборона, без певної позначки, означає читання, новіше за знімок:
      // шапку такої пари сховище ще пише, і вигляд ТЧ без рядків читав би їх
      // по колу.
      if (found.some(({ kind }) => kind !== "denied")) return reject("unproven")
    }
    // Шапку сховано після старту читання: рядки ТЧ показали б те, що ховає
    // вона. Слот `removed` відкидає за будь-якої епохи (`client-data.md`
    // «Сховища, власність рядка й версія», «Відсутній рядок»): знімає його лише
    // перечитування шапки, а читання ТЧ її не відновлює.
    const hidden = entry?.stale.hidden
    if (hidden !== undefined && readEpoch < hidden.epoch) return reject("slot")
    return entry?.removed === undefined ? WRITE : reject("slot")
  }

  /**
   * Результат команди читанням не є: він не знімає позначок і не доводить
   * переїзду. Тож відкидає його будь-яка позначка, новіша за старт спроби, і
   * заборона пари, а далі — стан запису.
   */
  function writeBack(
    at: JudgedKey,
    readEpoch: number,
    entry: RowEntry | undefined
  ): Verdict {
    const found = marks(at.object, at.key, entry, at.scope, readEpoch)
    if (found.length > 0) {
      const sure = found.find(
        ({ kind }) => kind === "certain" || kind === "denied"
      )
      if (sure === undefined) return reject("unproven")
      return reject(sure.kind === "denied" ? "denied" : "buried")
    }
    if (entry === undefined) return WRITE
    if (
      entry.removed !== undefined ||
      (entry.stale.hidden !== undefined &&
        !defects.has("write-back-lifts-hidden"))
    )
      return reject("slot")
    return entry.scope === at.scope ? WRITE : reject("moved")
  }

  return {
    marks,
    judge(kind, at, readEpoch, entry) {
      if (kind === "absence") return absence(at, readEpoch, entry)
      if (kind === "section") return section(at, readEpoch, entry)
      return writeBack(at, readEpoch, entry)
    },
    lifts(entry, readEpoch) {
      const { removed } = entry
      const { minVersion, hidden } = entry.stale
      if (
        removed === undefined &&
        minVersion === undefined &&
        hidden === undefined
      )
        return LIFTS_NOTHING
      return {
        // Позначка іншої епохи версій не порівнюється з версією рядка.
        minVersion:
          minVersion !== undefined &&
          (differentEpochs(minVersion.versionEpoch, entry.versionEpoch) ||
            (entry.version >= minVersion.v && readEpoch >= minVersion.epoch)),
        hidden:
          hidden !== undefined &&
          !defects.has("reads-keep-hidden-mark") &&
          (readEpoch >= hidden.epoch ||
            defects.has("hide-lifted-by-older-read")),
        removed: removed !== undefined && readEpoch >= removed.epoch,
      }
    },
    refusedSince(object, key, entry, readEpoch) {
      const slot = entry?.removed?.epoch
      if (slot !== undefined && slot > readEpoch) return slot
      // Епоха самого надгробка, а не мить відмови: читання, що стартувало між
      // ними, рядок уже приймає, тож просити ще одне нема чого.
      const at = epochs.tombstoneAt(keyId(object, key))
      return at !== undefined && at > readEpoch ? at : undefined
    },
  }
}
