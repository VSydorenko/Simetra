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
  /** The entry was hidden after the read started. */
  | "hidden-newer"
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
  /**
   * `read` only. No entry — insert the row with hidden values; a live entry —
   * hide it and write nothing: the slot takes a fresh epoch, as by `renews`.
   */
  | {
      readonly act: "hide"
      readonly reason: HideReason
      /**
       * No entry, and a `hide` mark is the only one: its epoch, which the
       * hidden values and `hiddenAt` of the new row take. None — a fresh epoch:
       * a horizon does not name the epoch of what it evicted.
       */
      readonly since?: number
    }
  | {
      readonly act: "reject"
      readonly reason: RejectReason
      /**
       * `read` only: the epoch of the mark a repeated read lifts, of the slot
       * `removed` or of the key tombstone. None — a repeat lifts nothing.
       */
      readonly since?: number
      /**
       * `read` only, over a hidden entry or the slot `removed`: a mark stands
       * on the other pair the answer moved the row into, whichever mark refused
       * it first. The entry or the slot takes a fresh epoch, or an answer in
       * flight would lift it and show the row in its old pair.
       */
      readonly renews?: true
    }

/**
 * What asks: `read` — a row a read answered; without `entry` it judges the
 * marks alone, over no entry; `absence` — the proof "the server has no such row" over a stored
 * entry; `section` — lines of a tabular section; `write-back` — the row an own
 * command returned, `write-back-new` — of an own `create`; the read epoch is
 * the start of the attempt. A write-back without `entry` judges the marks
 * alone: the row has no owner, so its state is not a reason.
 */
export type VerdictKind =
  "read" | "absence" | "section" | "write-back" | "write-back-new"

/** The key a write is about (of the owner for `section`) and its pair. */
export interface JudgedKey {
  readonly object: ObjectName
  readonly key: Key
  readonly scope: JudgedScope
  /**
   * `read` only: the version of the answer is comparable with the stored one
   * and lower, so it proves no move. The version rule is the caller's.
   */
  readonly older?: boolean
  /**
   * `section` with an `"unknown"` pair only: the pair of the header the same
   * answer brought with the version of the lines. The store may have refused
   * that header, and only its denial is asked.
   */
  readonly header?: string | null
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

/**
 * The freshness judge of the store. Paths that still compare marks themselves
 * are listed in `STORE_VERDICT_PENDING` (`eslint.store-verdict.js`).
 */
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
   * Whether a row outside the composition of a view may be hinted at
   * (`hasNewRows`): no certain mark over the key or the pair of the row, and
   * the pair is not denied, or the hint would tell that a purged or a denied
   * row exists. `hide` and a horizon do not silence it: a false hit of a bucket
   * would lose a really new row, which has no owner and so no tail.
   */
  newRowHint(
    object: ObjectName,
    key: Key,
    scope: string | null,
    readEpoch: number
  ): boolean
}

// Сталі: `judge` кличуть на кожен рядок сторінки, і рядок без позначок не має
// нічого створювати.
const NONE: readonly Mark[] = Object.freeze([])
const WRITE: Verdict = Object.freeze({ act: "write" })

const UNPROVEN = Object.freeze({ act: "hide", reason: "unproven" } as const)
const MOVED_DENIED: Verdict = Object.freeze({ act: "hide", reason: "denied" })
const MOVED_MARKED: Verdict = Object.freeze({
  act: "hide",
  reason: "moved-into-marked",
})

const LIFTS_NOTHING: Lifted = Object.freeze({
  minVersion: false,
  hidden: false,
  removed: false,
})

type Refusal = Extract<Verdict, { act: "reject" }>
const reject = (reason: RejectReason): Refusal => ({ act: "reject", reason })

/** A mark that proves the row is gone for the read, not only may be. */
const isSure = ({ kind }: Mark) => kind === "certain" || kind === "denied"

const isIncoming = ({ role }: Mark) => role === "incoming"

/** The mark that refuses an answer: a sure one before a possible one. */
const decisive = (found: readonly Mark[]): Mark | undefined =>
  found.find(isSure) ?? found[0]

const reasonOf = ({ kind }: Mark) =>
  kind === "denied" ? "denied" : kind === "certain" ? "buried" : "unproven"

/** The refusal of a read by one mark. */
function refusedBy(mark: Mark): Refusal {
  const { kind, role, epoch } = mark
  return {
    act: "reject",
    reason: reasonOf(mark),
    // Епоха самого надгробка, а не мить відмови: читання, що стартувало між
    // ними, рядок уже приймає. Поховання пари повтор не зніме.
    ...(kind === "certain" && role === "key" && epoch !== undefined
      ? { since: epoch }
      : {}),
  }
}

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

  /**
   * Рядок відповіді читання (А.2, вид `read`). Правила версій — після
   * `write`: версія вирішує злиття, а не допуск. Тут вона лише каже, чи
   * доводить відповідь переїзд.
   */
  function read(
    at: JudgedKey,
    readEpoch: number,
    entry: RowEntry | undefined
  ): Verdict {
    const ignoresHide = defects.has("hide-lifted-by-older-read")
    const all = marks(at.object, at.key, entry, at.scope, readEpoch)
    const found = ignoresHide ? all.filter(({ kind }) => kind !== "hide") : all
    if (entry === undefined) {
      const mark = decisive(found)
      if (mark === undefined) return WRITE
      // Горизонт і `hide` відсутності не доводять: «немає» на місці рядка, який
      // є, було б неправдою, а запис дає хвосту ключ, що його загоїть.
      if (isSure(mark)) return refusedBy(mark)
      const { kind, epoch } = mark
      return found.length === 1 && kind === "hide" && epoch !== undefined
        ? { ...UNPROVEN, since: epoch }
        : UNPROVEN
    }
    // Чужу пару судимо й тоді, коли відмовила інша позначка: переїзд від цього
    // не менш доведений, а відповідь у польоті ще показала б стару пару.
    const moved = found.some(isIncoming)
    const renewing = (verdict: Refusal, renews: boolean): Refusal =>
      renews ? { ...verdict, renews: true } : verdict
    if (entry.removed !== undefined) {
      const mark = decisive(found)
      const slot = entry.removed.epoch
      const newer =
        slot > readEpoch && !(defects.has("removed-by-older-read") && !at.older)
      // Заборона сильніша за слот: повтор її не зніме, тож хвіст ішов би дарма.
      if (newer && mark?.kind !== "denied")
        return renewing({ ...reject("absent-newer"), since: slot }, moved)
      return mark === undefined ? WRITE : renewing(refusedBy(mark), moved)
    }
    const hidden = entry.stale.hidden
    // Нижча версія переїзду не доводить, а видимому запису оновлювати нічого.
    const renews = moved && hidden !== undefined && at.older !== true
    if (hidden !== undefined && hidden.epoch > readEpoch && !ignoresHide)
      return renewing(reject("hidden-newer"), renews)
    const sure = found.find((mark) => !isIncoming(mark) && isSure(mark))
    if (sure !== undefined) return renewing(refusedBy(sure), renews)
    const into = found.find(isIncoming)
    if (into !== undefined && at.older !== true)
      return into.kind === "denied" ? MOVED_DENIED : MOVED_MARKED
    // Позначки йдуть за порядком доказів: перша не на парі відповіді — своя.
    const [own] = found
    if (own !== undefined && !isIncoming(own)) return refusedBy(own)
    // Нижча версія скоупу не доводить: рядок стоїть там, де його бачила новіша.
    return entry.scope !== at.scope && at.older === true
      ? reject("older-version")
      : WRITE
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
    const mark = decisive(marks(at.object, at.key, entry, at.scope, readEpoch))
    if (mark !== undefined) return reject(reasonOf(mark))
    // Шапку забороненої пари сховище відкинуло, тож пара рядків невідома, і без
    // цього питання вони пройшли б.
    if (at.header !== undefined && epochs.denied(pairId(at.object, at.header)))
      return reject("denied")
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
    const mark = decisive(marks(at.object, at.key, entry, at.scope, readEpoch))
    if (mark !== undefined) return reject(reasonOf(mark))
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
      if (kind === "read") return read(at, readEpoch, entry)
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
    newRowHint: (object, key, scope, readEpoch) =>
      !marks(object, key, undefined, scope, readEpoch).some(isSure),
  }
}
