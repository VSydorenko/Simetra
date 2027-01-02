import { failureOf, skipOf, type Attempts, type SettleDetail } from "./attempts"
import {
  CommandFailure,
  LIMIT_REASONS,
  type CatalogIndex,
  type CommandError,
  type FilterCollator,
  type ReadCells,
} from "simetra/model"
import {
  DataError,
  count,
  ident,
  isDataCallerCode,
  what,
  type DataStateCode,
} from "../errors"
import type { Defects } from "./defects"
import {
  askedRow,
  forgetRow,
  forgetRows,
  heldCells,
  holdCells,
  placeOf,
} from "./cells"
import { formOf, type Form, type ObjectState } from "./forms"
import { includeKeys, refsOf } from "./include"
import { lazyFieldStale, visibleRow } from "./object-store"
import { sectionConfirmed, sectionLinesStale } from "./section-store"
import {
  cancelPages,
  diffOwn,
  placeLeft,
  readForm,
  type TargetOwner,
  readGated,
  readWindowMore,
  recordPlacement,
  requireConfirmation,
  type GatedRead,
  type IncludeOwner,
  type PageRead,
  type ReaderTarget,
  type ServiceTarget,
  type StoreOps,
  type WriteReport,
} from "./readers"
import {
  EMPTY_WINDOW,
  cursorOf,
  unknownCursor,
  keysOfPages,
  type WindowCursor,
  type WindowState,
} from "./window"
import { DISCARD_PAUSE_MS, type Scope, type Session } from "./session"
import {
  LOADING,
  purgedSnapshot,
  shareSnapshot,
  withRefs,
  type RowViews,
} from "./snapshot"
import {
  RESULT_LOADING,
  closedResult,
  FIRST_STEP,
  keepEqualRows,
  nextStep,
  readResult,
  resultFormOf,
  resultSnapshot,
  type HeldResult,
  type PreloadedResult,
  type ResultForm,
  type ResultSnapshot,
  type ResultSpec,
  type ResultStep,
} from "./result-view"
import type { RightsLoss, RightsLosses } from "./rights-loss"
import { ReadLimiterClosed, type StoreSource } from "./source"
import { isPermit, type Flight, type Permit } from "./sync/flight"
import {
  rulesOf,
  settlePass,
  type SettleEntry,
  type SettleHooks,
} from "./sync/settle-pass"
import {
  addRequirement,
  changeVisibility,
  createTargetState,
  derivedInputChanged,
  derivedNeedsRefresh,
  dropRequirementForDefect,
  isVisible,
  promisedFrom,
  requirementOf,
  rightsLost,
  settleFlight,
  slotChanged,
  startFlight,
  type SettleInput,
  type TargetState,
} from "./sync/target-state"
import type {
  AdmissionCondition,
  ReadTarget,
  ReadWhy,
  SettleOutcome,
} from "./sync/vocabulary"
import type {
  CoreLimits,
  CoreLogEntry,
  Key,
  ObjectName,
  RowState,
  RowView,
  SectionLine,
  Values,
  ViewHandle,
  PreloadedView,
  ViewSnapshot,
  ViewSpec,
} from "./types"

/*
 * Реєстр виглядів (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Життєвий
 * цикл»):
 * мемо хендлів за канонічним ключем форми, утримання (підписка, `preload`)
 * зі звільненням через `releaseDelayMs`, межа утриманих форм, single-flight
 * з одним хвостовим запитом і знімки виглядів. Форми — `forms.ts`, читання
 * форм — `readers.ts`.
 */

export interface RegistryContext {
  readonly session: Session
  /**
   * The gate's query of `tab-hidden`: the page settle point and the
   * public `needsRefresh` ask it, not the tab state.
   */
  readonly tabHidden: () => boolean
  /**
   * The gate's query of `closed`: `preload` of a closed core is
   * refused before it holds a view, as a public call of a closed core.
   */
  readonly closed: () => boolean
  readonly source: StoreSource
  readonly index: CatalogIndex
  readonly limits: CoreLimits
  readonly strict: boolean
  readonly filterCollator: FilterCollator
  readonly log: (entry: CoreLogEntry) => void
  readonly ops: StoreOps
  readonly rowViews: RowViews
  /**
   * Whether the key has an own mutation or an own write still to be judged:
   * the journal then decides its exit from the filter (`Overlay.ownPending`).
   */
  ownPending(object: ObjectName, key: Key): boolean
  /**
   * Whether an own mutation of the key still waits for its outcome
   * (`Overlay.keyBusy`). A refused one does not: the row shows what the
   * server has, until the person decides.
   */
  keyBusy(object: ObjectName, key: Key): boolean
  objectOf(name: ObjectName): ObjectState
  dirtySections(): ReadonlyMap<ObjectName, ReadonlySet<Key>>
  /** Objects whose stale-client mark changed in the current `commit`. */
  dirtyObjects(): ReadonlySet<ObjectName>
  /**
   * Whether the object is marked stale-client
   * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»).
   */
  isStale(object: ObjectName): boolean
  /** The purged snapshot once the core closes. */
  closedSnapshot(): ViewSnapshot | undefined
  /** The losses of the right to a register, which every result obeys. */
  readonly losses: RightsLosses
  /** Deliberate defects of the model test's self-check. */
  readonly defects: Defects
  /** The monotonic clock in ms (`performance.now()`; a test substitutes it). */
  readonly now: () => number
  /** Diagnostics of the attempts to read a view (the `watchAttempts` events). */
  readonly attempts: Attempts
  /**
   * A view just became visible (a subscription or `setVisible(true)`): it is
   * read if it holds hydration-only rows (`client-data.md` «SSR-гідратація») or its composition is not
   * confirmed (`unconfirmedSince`, `client-data.md` «Ціль і вимога»).
   */
  becameVisible(s: HeldTarget): void
  /** The set of visible views changed: the scheduler re-plans its timer. */
  touchSchedule(): void
  /** A subset was created: the signal receiver re-plans its channels. */
  touchSubscriptions(): void
}

type Timer = ReturnType<typeof setTimeout>

/**
 * What every held view has, whatever it reads: the life of the target. A view
 * of an object is a {@link Subset}, a result of a register a {@link ResultView}.
 */
export interface HeldView extends TargetOwner {
  /**
   * Opaque id of the target, stable for the life of the subset and the same
   * in the `watchReads` events and in `sync()` (diagnostics only; it never
   * decides anything).
   */
  readonly targetId: number
  readonly listeners: Set<{ readonly fn: () => void }>
  preloads: number
  readonly preloadTimers: Set<Timer>
  /**
   * Taken from a core snapshot and not yet subscribed: the snapshot holds the
   * view until the first subscription or `endHydration` (`client-data.md` «SSR-гідратація»).
   */
  hydrated: boolean
  releaseTimer: Timer | undefined
  alive: boolean
  /** At least one load finished (or a card showed its stored row). */
  settled: boolean
  /** A load succeeded: a later read is `refreshing`, not `loading` (`client-data.md` «Стани рядка й правило стабільності», «Словник станів»). */
  loaded: boolean
  /** The system re-reads started for this view; the model test counts them. */
  rereads: number
  status: "loading" | "ready" | "refreshing" | "error"
  error: CommandError | DataError<DataStateCode> | undefined
  waiters: Array<() => void>
  /** The record revision the cached `snapshot` was built at. */
  snapshotRevision: number | undefined
}

/** A held result of a register: its rows live in the view, not in the store. */
export interface ResultView extends HeldView, IncludeOwner {
  readonly result: ResultForm
  /** How many rows to read; the shown ones came with `held.step`. */
  step: ResultStep
  held: HeldResult | undefined
  /**
   * A preload or a core snapshot has just brought the rows: the first
   * subscription shows them without a read of its own.
   */
  fresh: boolean
  snapshot: ResultSnapshot | undefined
}

export type HeldTarget = Subset | ResultView

export const isResult = (s: HeldTarget): s is ResultView => "result" in s

/**
 * Вигляд у журналі рантайму: вид і об'єкт чи регістр. Не `specKey`: у ньому
 * значення умови, а журнал читає застосунок.
 */
const loggedName = (s: HeldTarget): string =>
  isResult(s)
    ? `view result ${s.result.register}`
    : `view ${s.form.spec.kind} ${s.form.object.name}`

/** The name every read of the target carries: its object or its register. */
export const targetName = (s: HeldTarget): ObjectName =>
  isResult(s) ? s.result.register : s.form.object.name

/** The result views among the held ones. */
export const resultViews = (
  registry: Pick<SubsetRegistry, "held">
): ResultView[] => [...registry.held()].filter(isResult)

/** The result views of one register. */
export const resultsOf = (
  registry: Pick<SubsetRegistry, "held">,
  register: ObjectName
): ResultView[] =>
  resultViews(registry).filter((s) => s.result.register === register)

/** A held view of an object. */
export interface Subset extends ReaderTarget, HeldView {
  readonly form: Form
  /**
   * The user's refresh is due (the new-rows banner of a system re-read,
   * `client-data.md` «Стани рядка й правило стабільності», «Правило стабільності»). The snapshot's `needsRefresh`
   * also shows an unconfirmed composition (the requirement of the record, `client-data.md` «Ціль і вимога») of an
   * invisible view or of any view on a hidden tab: that part is derived, not
   * stored here.
   */
  needsRefresh: boolean
  hasNewRows: boolean
  snapshot: ViewSnapshot | undefined
  refViews: Map<Key, RowView>
  checkQueued: boolean
  /** The queued check comes from a hold without a listener (`preload`). */
  checkHeld: boolean
  /**
   * The key (card) or owner (section) was purged (`client-data.md` «Стани рядка й правило стабільності», «Виняток безпеки»): the view shows
   * `purged` and reads nothing until a user action or a new hold opens it again.
   */
  purged: boolean
  /**
   * A card shown from the store without its own read, so nobody has asked the
   * server for its `include` targets. A hydrated card was read on the server.
   */
  shownFromStore: boolean
  /** The standing `error` is the one of a page: only such one a page success lifts. */
  errorOfPage: boolean
}

/** The state of a view taken from a core snapshot (the hydration). */
export interface AdoptedView {
  /** The composition in list order: keys that have an entry in the store. */
  readonly layout: readonly Key[]
  /** Owned without being shown (a `full` filter drops them locally). */
  readonly unshown: readonly Key[]
  /** The keys of `layout` that were not in their place in the donor core. */
  readonly misplaced: ReadonlySet<Key>
  /** The cells of the order fields through references the donor showed. */
  readonly cells: ReadonlyMap<Key, ReadCells>
  readonly window: WindowState | undefined
  readonly atEnd: boolean
  readonly truncated: boolean
  readonly ownerState: RowState | undefined
  /** The epoch of the hydration: the read epoch of a section it brings. */
  readonly at: number
}

/** The handle of a result view; memoised by the form, as `ViewHandle`. */
export interface ResultHandle {
  getSnapshot(): ResultSnapshot
  subscribe(listener: () => void): () => void
  /** Reads as many rows again as the view was last asked for. */
  refresh(): void
  /** Reads the next step of rows; the shown ones stay until it comes. */
  grow(): void
}

/** The view registry of a core. */
/** Ціль з вимогою шапки, яку покриває чуже читання, і її повнота після запису. */
export interface CoveredTarget {
  readonly target: Subset
  readonly complete: boolean
}

export interface SubsetRegistry {
  view(spec: ViewSpec): ViewHandle
  preload(spec: ViewSpec, options?: { ttlMs?: number }): Promise<PreloadedView>
  /** The same hold for a result; a view nobody watches is read again. */
  preload(
    spec: ResultSpec,
    options?: { ttlMs?: number }
  ): Promise<PreloadedResult>
  /** The handle of a result view: `view` for a register. */
  result(spec: ResultSpec): ResultHandle
  /**
   * Inside a `commit`: the rows read before the loss leave every view of its
   * registers, and the views read by their requirement. `spares` — the loss
   * excepts the answer of one request (the first snapshot).
   */
  loseResults(scope: Scope, loss: RightsLoss, spares: boolean): void
  /** Inside the `commit` that marks a register stale: its rows leave the views. */
  clearResults(scope: Scope, register: ObjectName): void
  /** The held views of objects. */
  subsets(): Iterable<Subset>
  /** Every held view, a result of a register too. */
  held(): Iterable<HeldTarget>
  /** The current snapshot of a held subset (the cached one while its record revision stands). */
  snapshotOf(s: Subset): ViewSnapshot
  /** The key of the composition is not in its place: the judge of `needsRefresh`. */
  misplaced(s: Subset, key: Key): boolean
  /**
   * The cells of the order fields through references of a shown row; `undefined`
   * — not read: the row or its version moved on, or an own mutation of it waits
   * for its outcome.
   */
  cellsOf(s: Subset, key: Key): ReadCells | undefined
  /**
   * The shown rows whose cells are to be read now: none are held for the row, no
   * own mutation of it waits for its outcome, and they were not asked for since
   * the row last changed. Whence the row came does not matter. Empty while a
   * read of them is in flight: the rest waits for its end.
   */
  missingCells(s: Subset): readonly Key[]
  /** A page that waited for cells ({@link ReaderTarget.pagesWaiting}) has its cursor now. */
  hasPageToAsk(s: Subset): boolean
  /** Asks for the pages that waited for cells. */
  askWaitingPages(s: Subset): void
  /**
   * The list cannot be read on now: rows are shown, but none of them has its
   * cells, so there is no cursor to read from until the cells are read again.
   */
  waitsForCells(s: Subset): boolean
  /**
   * The stored row of the key took another pair: every view that holds the key
   * forgets what it kept of the old pair, inside the same `commit`.
   */
  pairChanged(object: ObjectName, key: Key): void
  /** The held subset of a form, if any; throws on a refused form as `view` does. */
  find(spec: ViewSpec): Subset | undefined
  /**
   * The validated form of a spec. Throws a `DataError` on a refused form as
   * `view` does, also `data.view-spec-invalid` for a `kind` outside the kinds.
   */
  formOf(spec: ViewSpec): Form
  /** The validated form of a result; throws on a refused one as `result` does. */
  resultFormOf(spec: ResultSpec): ResultForm
  /**
   * Creates the held subset of a form from a core snapshot, loaded and ready,
   * and owns its rows (the hydration, inside its `commit`). The snapshot holds
   * it until the first subscription.
   */
  adopt(scope: Scope, form: Form, state: AdoptedView): void
  /** As {@link SubsetRegistry.adopt}, for a result with its rows. */
  adoptResult(scope: Scope, form: ResultForm, held: HeldResult): void
  /** Lets go of the subsets the snapshot still holds: released after the delay. */
  endHydration(): void
  /**
   * Starts a load (single-flight: merges into one trailing request); `why` is
   * the row of the inventory (Додаток Б) the read comes from.
   */
  load(s: HeldTarget, why: ReadWhy): void
  /**
   * After a `commit`: moves the revision of the affected subsets and returns
   * the subscribed ones whose snapshot changed.
   */
  afterCommit(closing: boolean): HeldTarget[]
  /**
   * Вигляди, чию вимогу «ціль відстала від шапки» читання вигляду `by` може
   * зняти як читання іншого польоту (рядок 20): вони тримають ключ шапки, який
   * `by` тримає, а `complete` — ціль повна за предикатом після запису.
   */
  covered(by: Subset): readonly CoveredTarget[]
  /**
   * Перевірка вигляду після `commit` (`check`) сама прочитає ТЧ за вимогою
   * шапки: другого читання тримачем не треба (рядок 22).
   */
  readsByCheck(s: Subset): boolean
  /** Cancels every timer, resolves waiters and forgets every subset and handle. */
  close(): void
}

const NO_LINES: readonly SectionLine[] = Object.freeze([])

/** Відповідь `preload` закритого ядра: читати вже нічого й нікому. */
const CLOSED_VIEW: PreloadedView & PreloadedResult = Object.freeze({
  status: "purged",
  rows: Object.freeze([]),
})
// Лише для дефекту самотесту `window-copies-values`.
const COPIES = new WeakMap<Subset, Map<Key, RowView>>()
const copiesOf = (s: Subset): Map<Key, RowView> => {
  const found = COPIES.get(s) ?? new Map<Key, RowView>()
  COPIES.set(s, found)
  return found
}

/**
 * The pause after `failures` failed reads in a row (`docs/architecture/client-data.md` «Стан цілі»,
 * «Пауза збоїв»):
 * `min(I, 0.1 × I × 2^(n − 1))` from the start of the failed attempt.
 */
export const failurePause = (failures: number, intervalMs: number): number =>
  Math.min(intervalMs, 0.1 * intervalMs * 2 ** (failures - 1))

/**
 * The due time of a loaded view (one function for the `revalidate` filter and
 * the scheduler): after a discarded answer or failures — the end of the pause, else
 * `refreshedAt + ageMs` (the interval by default). A card shown from the store
 * counts from the moment it was shown: it never waits for another view of its
 * row. A view neither read nor shown this way has no due time: a hydrated view
 * is read by the reconciliation of the hydration.
 */
export const viewDueAt = (
  state: TargetState,
  intervalMs: number,
  ageMs: number = intervalMs,
  /** Лише дефект самотесту `scheduler-no-pause`: строк не бачить збоїв. */
  ignoreFailures = false
): number =>
  state.retryAt ??
  (!ignoreFailures && state.failures > 0 && state.failedAt !== undefined
    ? state.failedAt + failurePause(state.failures, intervalMs)
    : state.refreshedAt === undefined
      ? Number.POSITIVE_INFINITY
      : state.refreshedAt + ageMs)

/**
 * The view requirement stands and waits for a read nobody else promises
 * (`docs/architecture/client-data.md` «Ціль і вимога»): the view is visible, no read of it started at the
 * requirement's epoch or later is in flight or queued after the current one
 * (a `revalidate` tail, a trailing load), no page of it is in flight, it is in
 * no pause (failures, discarded answers). The
 * hidden tab and the discard limit of the session are judged by the gate at
 * the read (sync kernel spec §5.3).
 */
export function requirementPending(s: HeldTarget): boolean {
  return requirementHold(s) === undefined
}

/**
 * Why the view requirement «composition not confirmed» is not read now — the
 * one decision of `requirementPending` and of the settle point, named by the
 * condition of the gate (sync kernel spec §5.3); `undefined` — it is pending: read it now.
 * `"absent"` — no requirement; `"page-in-flight"` — a page flies: not a promise, a page lifts no
 * requirement. Test diagnostics (`sync()`) combine it with the
 * gate's `tab-hidden`.
 */
export function requirementHold(
  s: HeldTarget
):
  | "absent"
  | "page-in-flight"
  | Extract<AdmissionCondition, "target-invisible" | "promised" | "paused">
  | undefined {
  const state = s.targetState
  const since = requirementOf(state, "composition-unconfirmed")?.since
  if (since === undefined) return "absent"
  if (!isVisible(state)) return "target-invisible"
  // Читання зі стартом не раніше e летить, або хвіст `revalidate` чи
  // завантаження-наступник стартують після осідання поточного читання, тобто
  // з e чи пізніше: вимогу знімуть вони, повтор був би другим читанням того
  // самого.
  if (promisedFrom(state, since)) return "promised"
  // Читання зараз зняло б вимогу, а сторінка, що стартувала раніше, принесла б
  // після нього старий рядок, якого читання не бачило.
  if (!isResult(s) && s.paging.size > 0) return "page-in-flight"
  // Збій і відкинуту відповідь повторює кінець паузи (планувальник), не негайне коло.
  // Межу відкинутих і вкладку судить шлюз у мить читання (M7, R13, R18).
  return inPause(state) || waitsForPerson(s) ? "paused" : undefined
}

/**
 * The view waits for a person (`docs/architecture/client-data.md` «Стан цілі»,
 * «Межа часу порядку через посилання»): a read of it did not fit the time of the
 * database, and the same read would not fit again. The state is the error the
 * host shows, so what replaces the error lifts the wait: `refresh()`, and for a
 * page its next read. Nothing of the system reads such a view.
 */
export const waitsForPerson = (s: HeldTarget): boolean =>
  s.status === "error" && s.error !== undefined && isNarrowFilter(s.error)

const isNarrowFilter = (error: NonNullable<HeldTarget["error"]>): boolean =>
  error.code === "command.timeout" &&
  error.reason === LIMIT_REASONS.narrowFilter

/** The view waits for the end of its pause: after failures or a discarded answer. */
export const inPause = (state: TargetState): boolean =>
  state.failures > 0 || state.retryAt !== undefined

/**
 * Читання ключів, яке не застосувалось, лишає виглядам вимогу «склад не
 * підтверджено» — одне правило приймача (K1, K2) й хвоста (K3): його клітинку
 * вибирає наслідок проходу. Відмова `stale-client` — не збій: об'єкт
 * несумісний, і повторне читання рядків не дало б.
 */
export function requireUnreadKeys(
  views: Iterable<Subset>,
  flight: Flight,
  outcome: SettleOutcome,
  failure: { readonly error: unknown } | undefined,
  since: number
) {
  const rules = rulesOf(flight)
  const left =
    outcome === "discarded-by-epoch"
      ? rules.discardedAnswer
      : outcome === "failed" && skipOf(failure?.error) === undefined
        ? rules.keysFailure
        : undefined
  if (left !== "composition-unconfirmed") return
  for (const s of views)
    settleTarget(s, flight, outcome, failure, { unconfirmedSince: since })
}

/**
 * Єдине місце, що ставить вигляду помилку. `by` — чия вона: помилку сторінки
 * знімає успіх наступної, помилку самого вигляду — ні, і збій сторінки її не
 * заступає: інакше успіх наступної сторінки зняв би її.
 */
export function failView(
  s: HeldTarget,
  error: NonNullable<HeldTarget["error"]>,
  by: "view" | "page"
) {
  if (by === "page" && s.status === "error" && !pageError(s)) return
  s.status = "error"
  s.error = error
  if (!isResult(s)) s.errorOfPage = by === "page"
}

/**
 * Крок 7 проходу осідання (ядро даних «Осідання») — єдиний шов стану
 * цілі-вигляду для завантаження, сторінки й системного перечитування. Другого
 * тіла немає: лічильник збоїв і відновлення `status` колись уже розійшлись у
 * двох копіях. Правила — клітинки виду польоту (`rulesOf`), а не гілки за
 * точкою. Повертає, чи треба повторити читання (вимога лишилась чи сторінка
 * відхилена); яким повтором — вирішує шлях. Перехід «політ осів»
 * (`settleFlight`: строк, доказ, зняття вимоги) кличе лише він.
 *
 * Завантаження підтверджує весь вигляд: знімає вимогу, а коли вона лишилась,
 * бо читання стартувало раніше за e, і її ніхто інший не прочитає, — той самий
 * політ ще не показаного вигляду читає ще раз (П15; на прихованій вкладці —
 * `needsRefresh` і читання на `resume()`), а показаний читає строк вимоги.
 * Сторінка підтверджує лише себе: повторюється тільки на власне відхилення, а
 * чужу вимогу читає її строк, щойно сторінка осіла.
 * Збій читання тут не повторює: його повторює пауза збоїв.
 */
export function settleTarget(
  s: HeldTarget | ServiceTarget,
  flight: Flight,
  outcome: SettleOutcome,
  failure: { readonly error: unknown } | undefined,
  context: {
    /** Потрібна лише сторінці: системне перечитування вкладку не судить. */
    readonly tabHidden?: () => boolean
    /** Звіт запису кроку 5 (епоха читання ТЧ, яку взяло сховище). */
    readonly report?: WriteReport
    /**
     * Збій читання ключів (`requireUnreadKeys`): вигляд об'єкта
     * лише чекає перечитування з цієї епохи — вимога «склад не підтверджено»,
     * без збереженого банера, `status` і паузи збоїв: сам вигляд не збійнув.
     * Так само — відповідь, відкинута за епохою чи не застосована.
     */
    readonly unconfirmedSince?: number
    /** Цілі, чию вимогу шапки це читання може зняти як чужий політ (рядок 20). */
    readonly covered?: readonly CoveredTarget[]
    /** Мить осідання: строк повтору вимоги знімка прав (спека ядра §5.2). */
    readonly settledAt?: number
  }
): boolean {
  if (context.unconfirmedSince !== undefined && !("part" in s)) {
    requireConfirmation(s, context.unconfirmedSince)
    // Повне перечитування, яким ця вимога лікує збій, довше за нього: межу часу
    // бази бачить людина, а не наступна спроба.
    if (failure !== undefined) {
      const error = errorOf(failure.error)
      if (isNarrowFilter(error)) failView(s, error, "view")
    }
    s.targetState = derivedInputChanged(s.targetState, "registry-flag")
    return false
  }
  const rules = rulesOf(flight)
  // Поля запису цілі (вимоги, доказ, строк) пише перехід «політ осів»; тут —
  // лише ознаки реєстру (`loaded`, `status`, `error`, банери).
  // Час старту потрібен лише тому осіданню, що рухає строк чи паузу збоїв.
  const counts = (applied: boolean) =>
    applied ? rules.successMovesDeadline : rules.failureCounts === "always"
  // Вхід переходу, а не сам перехід: поле запису присвоюється лише прямим
  // результатом виклику переходу (страж).
  // Строк `rights` — мить відправки частини: її пише спроба польоту, і
  // осідання лишає її. `version` відправки не відмічає, тож кожне осідання
  // зсуває строк на час старту свого польоту.
  const sentAt =
    "part" in s && s.part === "rights" ? s.targetState.refreshedAt : undefined
  const settle = (applied: boolean): SettleInput => ({
    outcome: applied ? "applied" : "failed",
    flight: required(flight.kind, "its kind"),
    evidence: applied
      ? {
          // Службова частина доводить мить відправки, а не відповідь читання.
          kind: flight.kind === "service" ? "service-sent" : "session-start",
          epoch: required(flight.epoch, "its start epoch"),
        }
      : undefined,
    own: true,
    epoch: required(flight.epoch, "its start epoch"),
    // Ревізія шапки на старті спроби: доказ шапки пише осідання застосованого
    // завантаження з неї, а не старт спроби (рядок 20).
    ...(flight.kind === "load" && s.targetState.flightRevision !== undefined
      ? { headerRevision: s.targetState.flightRevision }
      : {}),
    startedAt:
      sentAt ??
      (counts(applied)
        ? required(flight.startedAt, "its start time")
        : (flight.startedAt ?? 0)),
    ...(context.report?.sectionRead === undefined
      ? {}
      : { sectionRead: context.report.sectionRead }),
    // Читання ТЧ несло шапку власника: доказ рядка 22.
    ...(context.report?.carriedHeader === true ? { carriedHeader: true } : {}),
    ...(context.settledAt === undefined
      ? {}
      : { settledAt: context.settledAt }),
  })
  if ("part" in s) {
    // Службова ціль: ознак реєстру (`status`, `error`, банери) у
    // неї немає, тож осідання — лише перехід запису; збій входить у
    // лік (`failureCounts`), а паузи з нього службова ціль не бере.
    if (outcome === "applied" || outcome === "failed")
      s.targetState = settleFlight(s.targetState, settle(outcome === "applied"))
    return false
  }
  // Показаний вигляд вимогу читає строк системним перечитуванням: складу
  // й прокрутки воно не чіпає (ADR-0080). Повтор тим самим польотом — лише
  // поки показувати ще нічого.
  const shown = s.loaded
  // Сторінка підтверджує лише себе (`own-page`): чужої вимоги шапки вона не
  // знімає, бо шапки могла не нести, хоч вигляд її ключ і тримає (рядок 20), а
  // з помилок виправляє лише помилку сторінки.
  const wholeView = rules.confirms !== "own-page"
  if (outcome === "applied") {
    // `loaded` ставить лише завантаження: системне перечитування його не
    // чіпає (R12 перечитує й ТЧ, що не завантажилась).
    if (
      rules.successMovesDeadline &&
      rules.confirms === "view-with-composition"
    )
      s.loaded = true
    s.targetState = settleFlight(s.targetState, settle(true))
    // Читання іншого польоту, що покриває ключ шапки, знімає вимогу цілі,
    // яка після нього повна: так `main` не шле зайвого читання (рядок 20).
    if (wholeView)
      for (const { target, complete } of context.covered ?? [])
        target.targetState = settleFlight(target.targetState, {
          ...settle(true),
          own: false,
          coversHeader: true,
          complete,
        })
    // Підтверджене завантаженням — весь вигляд готовий; системне читання лише
    // виправляє помилку, яку лишила попередниця.
    if (
      rules.confirms === "view-with-composition" ||
      (s.status === "error" && (wholeView ? !unknownEdge(s) : pageError(s)))
    ) {
      s.status = "ready"
      s.error = undefined
      if (!isResult(s)) s.errorOfPage = false
    }
    // Банерів і сторінок вікна результат не має: він замінюється цілком.
    if (isResult(s)) return !shown && requirementPending(s)
    if (rules.liftsBanners) {
      s.needsRefresh = false
      s.hasNewRows = false
    }
    // Вимогу, що лишилась (читання стартувало раніше за e) і яку ніхто інший
    // не прочитає, той самий політ ще не показаного вигляду читає ще раз; на
    // прихованій вкладці повтор відкладає шлюз, а знімок виводить
    // `needsRefresh` з вимоги.
    if (rules.confirms !== "own-page") return !shown && requirementPending(s)
    if (
      requirementOf(s.targetState, "composition-unconfirmed") === undefined ||
      !s.answerRejected ||
      !isVisible(s.targetState)
    )
      return false
    // Прихована вкладка й тут — гілка невидимого (`docs/architecture/client-data.md` «Ціль і вимога»): без запиту;
    // `needsRefresh` знімок виводить із вимоги, а `resume()` читає вигляд.
    // Іменована перевірка, наслідок осідання (рішення архітекторки 25.11): вона
    // судить не читання, а мить зняття позначки сторінки — у цьому `commit`.
    return !required(context.tabHidden, "its tab check")()
  }
  if (outcome === "failed" && failure !== undefined) {
    // Збій застосування — теж збій читання (рядок 27 §5.14 спеки ядра): без
    // паузи вигляд читався б поспіль, доки відповідь не застосовується.
    s.targetState = settleFlight(s.targetState, settle(false))
    failView(s, errorOf(failure.error), wholeView ? "view" : "page")
  }
  // Відкинуте за епохою вимог не знімає, доказу й строку не рухає: запис лише
  // пам'ятає ревізію шапки на старті спроби (рядок 20), щоб власний `commit`
  // осідання не став приводом читати вдруге.
  if (outcome === "discarded-by-epoch")
    s.targetState = settleFlight(s.targetState, {
      ...settle(false),
      outcome: "discarded-by-epoch",
    })
  return false
}

const pageError = (s: HeldTarget): boolean => !isResult(s) && s.errorOfPage

/**
 * Далі від краю вікна не гортається: сторінку зупинило невідоме значення
 * (`window.ts::pageCondition`). Перечитування показаних рядків цього не міняє,
 * тож без помилки список лише вічно «завантажувався» б; знімає її вдала
 * сторінка чи нове завантаження.
 */
const unknownEdge = (s: HeldTarget): boolean =>
  pageError(s) && s.error?.code === "command.stale-client"

// Дочитування картки чи ТЧ, яке запускає підписка чи `preload` (рядок M3), і
// дія користувача над завантаженням (рядок M5).
const CHECK_ON_MOUNT: ReadWhy = { reason: "mount", site: "M3" }
const CHECK_AFTER_COMMIT: ReadWhy = {
  reason: "requirement",
  requirement: "target-behind-header",
  site: "M4",
}
const USER_LOAD: ReadWhy = { reason: "user", site: "M5" }
const USER_PAGE: ReadWhy = { reason: "user", site: "P1" }

const ACCESS_CHANGED = purgedSnapshot("access-changed")

/**
 * The error of a view once the session discarded too many answers in a row
 * (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Епоха версій»): the database keeps answering from an epoch the
 * session left; only a new session reads again.
 */
export const EPOCH_UNAVAILABLE: CommandError = Object.freeze({
  code: "command.unavailable",
})

/** The error a view shows for a failed read. */
export const errorOf = (
  error: unknown
): CommandError | DataError<DataStateCode> => {
  if (error instanceof CommandFailure) return error.error
  // Помилка викликача, що дійшла сюди через `sources.override`, — як будь-який
  // інший виняток: код викликача не осідає у `view.error`.
  if (error instanceof DataError && !isDataCallerCode(error.code)) return error
  return { code: "command.internal" }
}

/**
 * Осідання вигляду чи сторінки: політ і те, що прохід віддає шляху. `verdict` —
 * не стан читання (його несе політ), а результат проходу: політ замінений
 * замороженим значенням, а обидва рішення ухвалює область запису в свою мить
 * (`versions.unavailable()` і `confirm` після запису), тож шлях не може
 * перерахувати їх після неї.
 */
interface ViewEntry extends SettleEntry {
  readonly number: number
  readonly read?: GatedRead
  /** Звіт запису кроку 5 для кроку 7 (завантаження). */
  readonly report?: WriteReport
  readonly verdict: { again: boolean; discarded: boolean }
}

/** Поле польоту, яке шлях вигляду мусив видати: його відсутність — дефект. */
export function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`a view flight carries ${what}`)
  return value
}

// Покоління читань сторінок вікна: одне число на ядро, тож жодне не повторюється.
let pageGenerations = 0

export function createRegistry(ctx: RegistryContext): SubsetRegistry {
  const { session, limits, ops, rowViews } = ctx
  const subsets = new Map<string, HeldTarget>()
  const ownViews = () =>
    [...subsets.values()].filter((s): s is Subset => !isResult(s))
  let nextTargetId = 0
  // Мемо хендлів з межею: хендл шукає підмножину за ключем форми, тож новий
  // хендл після витіснення під'єднується до тієї самої підмножини.
  const handles = new Map<string, ViewHandle>()
  // Кеш знімка картки без утримання — на хендл мемо; закриття його чистить.
  const idleCaches = new Map<string, { snapshot?: ViewSnapshot }>()
  const isClosed = () => ctx.closedSnapshot() !== undefined
  // Рішення читати вигляд чи сторінку — шлюзу (спека ядра §5.3), не шляху.
  const admitView = (why: ReadWhy, target: ReadTarget) => {
    const { site, ...cause } = why
    return ctx.source.admit(cause, target, site)
  }

  // ------------------------------------------------------------ завантаження

  const headerKey = (s: Subset): Key | undefined => {
    const spec = s.form.spec
    return spec.kind === "card"
      ? spec.key
      : spec.kind === "section"
        ? spec.owner
        : undefined
  }

  const hasData = (s: Subset) =>
    s.layout.some((key) => s.form.object.rows.get(key) !== undefined) ||
    (s.form.spec.kind === "section" &&
      s.form.object.sections.get(s.form.spec.owner, s.form.spec.section) !==
        undefined)

  /** Чому відповідь вигляду чи його сторінки вже нікому писати. */
  const lostOutcome = (s: HeldTarget): SettleOutcome =>
    !session.token().valid ? "closed" : !s.alive ? "evicted" : "after-purge"

  /**
   * Осідання відповіді вигляду чи сторінки одним проходом (ядро даних
   * «Осідання»). Спільне для обох точок — тут; відмінності — клітинки виду
   * (`rulesOf`) і гачки `extra`. Стан читання (епоха, час старту, токен)
   * бере з польоту.
   */
  function settleView(
    s: HeldTarget,
    target: Extract<ReadTarget, { kind: "view" | "page" }>,
    what: string,
    entry: ViewEntry,
    extra: Pick<
      SettleHooks<ViewEntry, SettleDetail>,
      "beforeGate" | "apply"
    > & {
      finish(scope: Scope): void
    }
  ) {
    const { flight, verdict } = entry
    const kind = required(flight.kind, "its kind")
    if (kind !== "load" && kind !== "page")
      throw new Error("a view settles as a load or a page")
    const epoch = required(flight.epoch, "its start epoch")
    return settlePass<ViewEntry, SettleDetail>(session, [entry], {
      token: required(flight.token, "its token"),
      what,
      lost: () => lostOutcome(s),
      refused: (error) => error instanceof ReadLimiterClosed,
      failureDetail: failureOf,
      beforeGate: extra.beforeGate,
      gate: (e) =>
        session.acceptEpochs(required(e.read, "its answer").epochs, epoch) ===
        "discard"
          ? "discard"
          : "apply",
      // Відповідь відкинута: поки межа не вичерпана, шлях повторить її після
      // паузи; інакше вигляд — `command.unavailable`.
      discarded: () => {
        verdict.discarded = !session.versions.unavailable()
        if (!verdict.discarded) {
          failView(s, EPOCH_UNAVAILABLE, "view")
        }
      },
      apply: extra.apply,
      // Дефект застосування — вигляд у `error`, рядки без власника прибирає
      // `sweep`; відмова не стає необробленою.
      applyFailed: (_e, error) => ctx.log({ kind: "listener-failed", error }),
      settleTarget: (f, outcome, _evidence, failure) => {
        const again = settleTarget(s, f, outcome, failure, {
          tabHidden: ctx.tabHidden,
          ...(entry.report === undefined ? {} : { report: entry.report }),
          ...(outcome === "applied" && !isResult(s)
            ? { covered: coveredBy(s) }
            : {}),
        })
        if (outcome === "applied") verdict.again = again
      },
      sweep: ops.sweep,
      finish: (_e, _outcome, scope) => extra.finish(scope),
      // Відмова після відкинутого регіону лишає код збою в діагностиці, як
      // на `main`; закритий обмежувач коду не має.
      settled: (e, outcome, detail) =>
        ctx.attempts.settle(
          e.number,
          kind,
          target,
          outcome,
          detail ??
            (e.failure !== undefined &&
            !(e.failure.error instanceof ReadLimiterClosed)
              ? failureOf(e.failure.error)
              : undefined)
        ),
    })
  }

  function resolveWaiters(s: HeldTarget) {
    for (const resolve of s.waiters.splice(0)) resolve()
  }

  // Число підписників — вхід ефективної видимості запису: одна точка на
  // кожну зміну `listeners`.
  function subscribersChanged(s: HeldTarget) {
    s.targetState = changeVisibility(s.targetState, {
      subscribers: s.listeners.size,
    })
  }

  /**
   * `grows` — людина просить ще рядків, а не свіжих: лише для результату. Ріст із
   * черги читає все: відповідь перед ним мала інший крок, тож її відкинуто.
   */
  function load(s: HeldTarget, why: ReadWhy, grows = false) {
    if (!s.alive || (!isResult(s) && s.purged)) return
    const target = {
      kind: "view",
      object: targetName(s),
      id: s.targetId,
    } as const
    // Рішення читати — шлюзу (спека ядра §5.3): закрита сесія відмовляє тут, до черги
    // `trailing` і до будь-якого запису стану.
    const admitted = admitView(why, target)
    if (!isPermit(admitted)) {
      // Прибраний результат за межею відкинутих не прочитає вже ніхто до нової
      // сесії: без помилки він лишився б у `loading` назавжди.
      if (isResult(s) && !s.loaded && ctx.source.settledPastBound())
        session.commit(
          () => {
            failView(s, EPOCH_UNAVAILABLE, "view")
            s.targetState = derivedInputChanged(s.targetState, "registry-flag")
          },
          session.token(),
          loggedName(s)
        )
      return
    }
    // Політ стоїть: запит зливається в чергу (рядок M6), черга пам'ятає
    // перший виклик, що її поставив.
    if (s.targetState.flight !== undefined) {
      s.targetState = startFlight(s.targetState, { kind: "load", cause: why })
      return
    }
    {
      const { site, ...cause } = why
      void site
      s.targetState = startFlight(s.targetState, { kind: "load", cause })
    }
    const gen = s.targetState.gen
    // Токен покоління: недійсний після звільнення й нового запиту (`client-data.md` «Сесія й рантайм», «Токени й надгробки»).
    // Читання регістра, старше за втрату права на нього, нічого не пише: його
    // токен недійсний, хоч би де воно стояло — у польоті, у паузі повтору чи
    // з відповіддю, що чекає свого `commit`.
    const sent: { start?: number; request?: number | undefined } = {}
    let growth = grows
    const lost = () =>
      isResult(s) &&
      sent.start !== undefined &&
      ctx.losses.lost(s.result.register, sent.start, sent.request)
    const token = session.childToken(
      () => s.alive && s.targetState.gen === gen && !lost()
    )
    const what = loggedName(s)
    const header = isResult(s) ? undefined : headerKey(s)
    session.commit(
      () => {
        const shown = isResult(s)
          ? s.held !== undefined
          : hasData(s) || s.loaded
        // Звірка гідратації стану не міняє, як і в списку: екран на межі
        // Suspense ще не взяв розмітки сервера, і «оновлюється» її розбило б.
        const isQuiet =
          why.reason === "requirement" && why.requirement === "hydration-trust"
        s.status = !shown ? "loading" : isQuiet ? s.status : "refreshing"
        s.targetState = derivedInputChanged(s.targetState, "registry-flag")
      },
      token,
      what
    )
    // Відкинута відповідь — те саме завантаження з паузою, що зростає:
    // покоління й політ не змінюються, тож це й далі дія, що його почала.
    // Повтор тієї самої дії питає шлюз у мить рішення, після дочірнього токена.
    const retry = (site: "M7" | "M8") => {
      const again = admitView({ reason: "retry", site }, target)
      return isPermit(again) ? attempt(again) : undefined
    }
    const attempt = (permit: Permit): Promise<void> => {
      const { why } = permit
      const number = ctx.attempts.start("load", target, why)
      const flight = permit.flight({
        attempt: number,
        caller: s,
        kind: "load",
        token,
      })
      const readEpoch = required(flight.epoch, "its start epoch")
      // Спроба польоту, що стоїть: її відповідь ще може писати рядки. Ревізію
      // шапки на старті несе запис: доказ шапки він пише лише в мить
      // застосування завантаження (рядок 20).
      s.targetState = startFlight(s.targetState, {
        kind: "load",
        cause: why,
        epoch: readEpoch,
        retry: true,
        ...(header === undefined
          ? {}
          : { headerRevision: rowViews.revision(targetName(s), header) }),
      })
      sent.start = readEpoch
      delete sent.request
      const verdict = { again: false, discarded: false }
      const settleLoad = (entry: ViewEntry) => {
        try {
          settleView(s, target, what, entry, {
            apply: (e, scope) =>
              required(e.read, "its answer").write(scope, e.report),
            finish: () => {
              s.targetState = derivedInputChanged(
                s.targetState,
                "registry-flag"
              )
            },
          })
        } finally {
          // Остання спроба осіла: політ лишається до свого `finally`, але
          // рядків не принесе (#465); прохід синхронний, тож `purge` не
          // втискається між областю запису й цим скиданням.
          if (s.targetState.flight === gen)
            s.targetState = slotChanged(s.targetState, { kind: "answered" })
        }
      }
      // Триманих цілей не читає лише ріст підтвердженого вигляду: інакше він
      // зняв би чужу вимогу чи помилку, а застаріла назва лишилась би. Повтор
      // після відкинутої відповіді читає все.
      const spares =
        growth &&
        s.error === undefined &&
        requirementOf(s.targetState, "composition-unconfirmed") === undefined
      growth = false
      const reading: Promise<GatedRead> = isResult(s)
        ? readResult(
            ctx,
            s.result,
            { start: readEpoch, step: s.step, spares },
            token,
            {
              answered(request) {
                sent.request = request
              },
              hold(held) {
                // Регістр застарів, поки летіли цілі: його рядків уже не
                // показують, а втрата права такий вигляд минає.
                if (ctx.isStale(s.result.register)) return false
                // Поки летіло, бажаний крок змінився — людина просить більше чи
                // рядки сховано: цю відповідь уже не просять, а бажану прочитає
                // хвіст чи ця вимога.
                if (held.step !== s.step) {
                  requireConfirmation(s, session.epochs.next())
                  return false
                }
                s.held = keepEqualRows(held, s.held)
                return true
              },
              owner: s,
            },
            flight
          )
        : readForm(ctx, s, readEpoch, token, flight)
      return reading.then(
        (read) => {
          settleLoad({ flight, number, read, verdict, report: {} })
          // Вимога стала, поки летіло читання (M7): повтор тієї самої дії.
          if (verdict.again && token.valid) return retry("M7")
          if (!verdict.discarded || !token.valid) return
          // Цей прохід вичерпав межу (лічильник рухається після commit):
          // повтору не буде, вигляд — `command.unavailable`. Наслідок осідання
          // за межею; повтор M8 після паузи судить шлюз.
          if (ctx.source.settledPastBound()) {
            session.commit(
              () => {
                failView(s, EPOCH_UNAVAILABLE, "view")
                s.targetState = derivedInputChanged(
                  s.targetState,
                  "registry-flag"
                )
              },
              token,
              what
            )
            return
          }
          // Мутація самотесту: відкинуте за епохою завантаження не повторюється.
          if (ctx.defects.has("discard-no-retry")) return
          if (rulesOf(flight).discardedAnswer !== "pause-then-retry") return
          const pause =
            DISCARD_PAUSE_MS * 2 ** Math.max(0, session.versions.discards() - 1)
          s.targetState = slotChanged(s.targetState, {
            kind: "paused",
            retryAt: ctx.now() + pause,
          })
          // Мутація самотесту: пауза не кінчається.
          const slept = ctx.defects.has("retry-sleeps-forever")
            ? new Promise<void>(() => {})
            : session.sleep(pause)
          return slept.then(() => {
            // Втрата права звільнила місце: пауза вже не ця.
            if (s.targetState.flight !== gen) return
            // Мутація самотесту: кінець паузи губить наступника, поставленого в ній.
            s.targetState = slotChanged(s.targetState, {
              kind: "pause-ended",
              ...(ctx.defects.has("pause-drops-trailing")
                ? { dropsTrailing: true }
                : {}),
            })
            return token.valid ? retry("M8") : undefined
          })
        },
        (error: unknown) => {
          // Збій рядків не приніс: втрачати за правом нічого, і вигляд показує
          // помилку, а не читає ще раз.
          delete sent.start
          settleLoad({
            flight,
            number,
            verdict,
            failure: { error },
            report: {},
          })
        }
      )
    }
    // Відмову читання обробляє `attempt`, тож ланцюг не відхиляється.
    void attempt(admitted).finally(() => {
      if (s.targetState.flight !== gen) return
      // Відповідь утратила право, поки летіла: показувати нічого, і читає
      // вигляд вимога з теперішньої епохи, а не цей ланцюг.
      if (isResult(s) && s.alive && lost()) {
        session.commit(
          (scope) => dropResult(scope, s, session.epochs.now()),
          session.token(),
          what
        )
        ctx.touchSchedule()
        s.settled = true
        resolveWaiters(s)
        return ctx.becameVisible(s)
      }
      // Кінець ланцюга: місце вільне; черга й відкладена перевірка — забрані
      // (наступне завантаження — лише живої цілі), їх запускає код нижче.
      const queued = s.targetState.trailing
      const rechecked = s.targetState.recheck
      s.targetState = slotChanged(s.targetState, {
        kind: "freed",
        alive: s.alive,
      })
      // Вигляд у польоті — не ціль планувальника: `commit` відповіді був до
      // цього рядка, тож перепланування потрібне й тут.
      ctx.touchSchedule()
      s.settled = true
      resolveWaiters(s)
      // Закриття гасить `alive` (`close()` реєстру), а `closed` наступного
      // завантаження судить шлюз у `load`.
      if (queued !== undefined && s.alive) load(s, { ...queued, site: "M6" })
      // Шапка змінилась під час польоту: перевірка, відкладена до кінця
      // читання, не губиться (захист ревізією — від повторів). Її ставив і
      // `preload` без слухачів (`hide` власника в польоті першого
      // завантаження ТЧ), тож слухачі тут не умова: інакше ТЧ лишається
      // порожньою й `ready` до монтування.
      if (rechecked !== undefined && !isResult(s)) {
        if (
          s.alive &&
          (s.listeners.size > 0 || !ctx.defects.has("recheck-needs-listeners"))
        )
          queueCheck(s, true, rechecked)
      }
    })
  }

  /**
   * The cursor of a window edge: the visible value of the edge row, or of
   * the nearest row inward when the edge row shows no value (removed,
   * hidden) or its order cells are not read: taken for NULL or for «no access»,
   * they would end the list there. In an order through references a row that left
   * its place is the last to choose. `undefined` — no row shows a value, so there is nothing to
   * continue from.
   */
  function edgeCursor(
    s: Subset,
    direction: "after" | "before"
  ): { cursor: WindowCursor | undefined } | undefined {
    if (s.window === undefined) return undefined
    const spec = s.form.spec
    if (spec.kind !== "full" && spec.kind !== "window") return undefined
    const orderBy = spec.orderBy ?? []
    const { keyName } = s.form.object.entry
    const frontier = s.window.frontier[direction]
    if (frontier !== undefined) {
      // Значення, невідоме в мить читання, рядок міг відтоді змінити на відоме.
      const values = unknownCursor(orderBy, keyName, frontier)
        ? placeIn(s, frontier.key)
        : undefined
      return {
        cursor:
          values === undefined ? frontier : cursorOf(orderBy, keyName, values),
      }
    }
    const keys = keysOfPages(s.window.pages)
    // Вікно без рядків, що не дійшло до кінця (фільтр нічого не знайшов у
    // першому читанні, чи сторінки спорожнив purge), іде далі від початку
    // порядку: сторінка читає серверний фільтр.
    // Лише не перезапущене читання: інакше це було б другим читанням того самого.
    if (keys.length === 0)
      return direction === "after" && s.targetState.flight === undefined
        ? { cursor: undefined }
        : undefined
    if (direction === "after") keys.reverse()
    // Рядок, що переїхав, краєм не є: за його новим місцем список міг би скінчитись,
    // а непоказані рядки перед ним лишились би без слова. Порядок через посилання
    // читає далі крізь уже показані рядки, тож край може бути й глибше; немає
    // жодного рядка на своєму місці — край той, що є.
    const moved =
      s.form.foreign.size === 0 ? [] : keys.filter((key) => misplaced(s, key))
    for (const key of [
      ...keys.filter((key) => !moved.includes(key)),
      ...moved,
    ]) {
      const place = placeIn(s, key)
      if (place !== undefined)
        return { cursor: cursorOf(orderBy, keyName, place) }
    }
    return undefined
  }

  /**
   * Reads the page next to an edge of the window (a user action or a host
   * reaching the edge). One read per direction; its generation lives in
   * `s.paging` and the result is written only while it is still there: a new
   * chain or a purge takes it away. A read whose answer the session
   * discarded repeats after a growing pause, as a load.
   */
  function loadMore(s: Subset, direction: "after" | "before") {
    const w = s.window
    // Сторінка продовжує завантажене вікно. До базового завантаження (летить чи
    // збійнуло) вікно тримає хіба власні створені рядки: сторінка від них
    // показала б частину списку як весь.
    if (w === undefined || !s.alive || s.purged || !s.loaded) return
    const target = {
      kind: "page",
      object: s.form.object.name,
      id: s.targetId,
    } as const
    const admitted = admitView(USER_PAGE, target)
    if (!isPermit(admitted)) return
    if (direction === "after" ? s.atEnd : w.atStart) return
    if (s.paging.has(direction)) return
    const edge = edgeCursor(s, direction)
    if (edge === undefined) {
      // Хост просить сторінку лише за зміни видимого діапазону: відмови він не
      // повторить, тож повторює ядро, щойно клітинки дадуть курсор.
      if (waitsForCells(s)) s.pagesWaiting.add(direction)
      return
    }
    const { cursor } = edge
    // Токен читання сторінки: покоління цього читання. Новий ланцюжок
    // чи `purge` прибирає його з `paging`, і пізня відповідь нічого не пише:
    // вона могла б принести рядок, якого на мить `purge` у сховищі не було.
    const generation = ++pageGenerations
    const page: PageRead = {
      generation,
      epoch: undefined,
      settleLost: () => {},
    }
    s.paging.set(direction, page)
    const token = session.childToken(
      () =>
        s.alive &&
        (ctx.defects.has("page-without-generation") ||
          s.paging.get(direction)?.generation === generation)
    )
    const what = `${loggedName(s)} page ${direction}`
    // Позначку знімаємо всередині `commit`, що пише результат, — до
    // сповіщення: підписник цієї сторінки може одразу просити наступну.
    // Покоління нового ланцюжка чи `purge` вона не чіпає.
    const release = () => {
      if (s.paging.get(direction)?.generation === generation)
        s.paging.delete(direction)
    }
    // Повтор сторінки питає шлюз у мить рішення, після дочірнього токена.
    const retry = (site: "P2" | "P3") => {
      const again = admitView({ reason: "retry", site }, target)
      return isPermit(again) ? attempt(again) : undefined
    }
    const attempt = (permit: Permit): Promise<void> => {
      const { why } = permit
      const number = ctx.attempts.start("page", target, why)
      page.settleLost = () =>
        ctx.attempts.settle(number, "page", target, lostOutcome(s))
      const flight = permit.flight({
        attempt: number,
        caller: s,
        kind: "page",
        token,
      })
      const readEpoch = required(flight.epoch, "its start epoch")
      page.epoch = readEpoch
      const verdict = { again: false, discarded: false }
      const settlePage = (entry: ViewEntry) =>
        settleView(s, target, what, entry, {
          // Відповідь, що вже відкинута чи ще не застосована, вимогу не
          // тримає: прапорець скидає лише ця спроба, до брами епох.
          beforeGate: () => {
            s.answerRejected = false
          },
          apply: ({ read }, scope) => {
            required(read, "its answer").write(scope)
            // Мутація самотесту: осідання сторінки знімає чужу вимогу «склад не
            // підтверджено», яку може зняти лише читання всього вигляду.
            if (ctx.defects.has("page-drops-requirement"))
              s.targetState = dropRequirementForDefect(
                s.targetState,
                "composition-unconfirmed"
              )
          },
          finish: () => {
            s.targetState = derivedInputChanged(s.targetState, "registry-flag")
            // Відкинуте читання чи повтор за вимогою ще піде: позначка
            // тримає дублікати.
            if (!verdict.discarded && !verdict.again) release()
            // У паузі відповіді в польоті немає: повтор почнеться вже за
            // новими правами, тож звуженню скасовувати нічого.
            if (verdict.discarded) page.epoch = undefined
          },
        })
      return readGated(
        ctx,
        (c) => readWindowMore(c, s, readEpoch, token, direction, cursor),
        flight
      ).then(
        (read) => {
          settlePage({ flight, number, read, verdict })
          if (verdict.again) {
            // Вимогу поставила власна відповідь сторінки (П15): P3.
            if (token.valid) {
              const repeated = retry("P3")
              if (repeated !== undefined) return repeated
            }
            release()
            return
          }
          // Сторінка вимоги не знімає (вона підтверджує лише себе): вимогу, що
          // чекала сторінки, читає строк вигляду — його переплановує `commit`
          // осідання.
          if (!verdict.discarded || !token.valid) return
          if (rulesOf(flight).discardedAnswer !== "pause-then-retry") return
          const pause =
            DISCARD_PAUSE_MS * 2 ** Math.max(0, session.versions.discards() - 1)
          return session
            .sleep(pause)
            .then(() => (token.valid ? retry("P2") : undefined))
        },
        (error: unknown) => {
          settlePage({ flight, number, verdict, failure: { error } })
        }
      )
    }
    // Відмову читання обробляє `attempt`, тож ланцюг не відхиляється.
    void attempt(admitted)
  }

  /**
   * Mounted card: lazy fields absent or read with an older row version, or an
   * `include` target of the row the card does not hold.
   */
  function cardStale(s: Subset): boolean {
    const o = s.form.object
    const key = s.form.keys[0]!
    const e = o.rows.get(key)
    if (e === undefined || e.removed !== undefined || e.row === undefined)
      return false
    if (e.stale.hidden !== undefined) return false
    const values = e.row.values
    return (
      o.lazyFields.some(
        (f) => !Object.hasOwn(values, f) || lazyFieldStale(e, f)
      ) || lacksTarget(s, values)
    )
  }

  /**
   * The row refers to a target the card shown from the store does not hold.
   * Only before the first load of the card: its answer settles the targets, and
   * one without a row (deleted, or the reader has no right) must not ask again.
   */
  const lacksTarget = (s: Subset, values: Values): boolean =>
    s.shownFromStore &&
    s.targetState.gen === 0 &&
    [...includeKeys(s.form.include, [values])].some(([name, keys]) =>
      keys.some((key) => s.included.get(name)?.has(key) !== true)
    )

  /**
   * The owner of a section was hidden by `hide` after `epoch`; `evicted` — or
   * an evicted mark might have been that `hide`. Without it a horizon is not
   * one: the tail re-read of the header resolves it, and the section follows
   * the header revision (Р36).
   */
  function hiddenAfter(
    o: ObjectState,
    owner: Key,
    epoch: number,
    evicted = false
  ): boolean {
    const header = o.rows.get(owner)
    // Пару не питають: `hide` і його горизонт стоять на ключі власника.
    return session.verdict
      .marks(o.name, owner, header, undefined, epoch)
      .some(
        ({ kind, role }) =>
          role === "key" && (kind === "hide" || (evicted && kind === "horizon"))
      )
  }

  /**
   * A held section is stale (the single decision point for
   * mount, `preload` and the check after a `commit`): its owner was hidden
   * after the last accepted section read, there is neither a header nor
   * lines in the store, or the lines are older than the header.
   */
  function sectionStale(s: Subset): boolean {
    const spec = s.form.spec
    if (spec.kind !== "section") return false
    const o = s.form.object
    const e = o.rows.get(spec.owner)
    // Власник `removed` рядків не показує, і читання ТЧ їх не поверне (`client-data.md` «Сховища, власність рядка й версія»,
    // «Відсутній рядок»): перечитувати нічого.
    if (e?.removed !== undefined) return false
    // `hide` прибрав рядки ТЧ (`clearOwner`), а вентиль сховища відкидає
    // рядки з читання, старшого за позначку: значення повертає лише нове
    // читання ТЧ — хоч власника тримає вигляд без шапки в сховищі, хоч
    // перше завантаження було в польоті під час `hide`.
    if (
      !ctx.defects.has("section-ignores-hide") &&
      hiddenAfter(o, spec.owner, s.targetState.sectionRead ?? -1)
    )
      return true
    const lines = o.sections.get(spec.owner, spec.section)
    // Без шапки й без рядків стан ТЧ невідомий: позначку `hide` могло
    // витіснити (`tombstonesMax`), а рядки прибрано.
    if (e === undefined) return lines === undefined
    if (e.stale.hidden !== undefined) return false
    return (
      lines === undefined ||
      lines.staleEpoch === true ||
      sectionLinesStale(lines, e)
    )
  }

  /**
   * A `hide` of the section's owner (or an evicted mark that might have
   * been one) came after the start of its last read: the read cannot have
   * seen it, so the re-read is not a repeat of a discarded answer.
   */
  function hiddenSinceRead(s: Subset, start = s.targetState.readStart ?? -1) {
    const spec = s.form.spec
    if (spec.kind !== "section") return false
    const o = s.form.object
    return hiddenAfter(o, spec.owner, start, true)
  }

  /**
   * Дочитування змонтованого вигляду (`client-data.md` «Сховища, власність рядка й версія», «Часткове злиття»): лише коли шапка
   * змінилась після останнього читання — відкинута відповідь не крутить
   * повторів. ТЧ-підмножину перечитує й `hide` власника, новіший за
   * останнє читання: шапки без запису ревізія не бачить. `held` — перевірка
   * з `preload`, без слухача.
   */
  function check(s: Subset, held: boolean, why: ReadWhy) {
    if (!s.alive || s.purged) return
    if (!held && s.listeners.size === 0) return
    if (s.targetState.flight !== undefined) {
      s.targetState = slotChanged(s.targetState, { kind: "recheck", why })
      return
    }
    placeBehindHeader(s)
    placeOwnerHeader(s)
    if (readsBehindHeader(s)) load(s, why)
    // Лише вимога шапки власника: читання називає її, а не вимогу рядка 20.
    else if (readsOwnerHeader(s))
      load(
        s,
        why.reason === "requirement"
          ? { ...why, requirement: "owner-header" }
          : why
      )
  }

  /**
   * Картка чи ТЧ відстала від шапки — умова постановки вимоги «ціль відстала
   * від шапки» (рядок 20): ціль неповна за `cardStale`/`sectionStale`,
   * а шапка змінилась (ревізія), чи `hide` власника новіший за застосоване
   * завантаження. Дешеві перевірки — першими: умова питається на кожен `commit`.
   */
  function headerChanged(s: Subset): boolean {
    const header = headerKey(s)
    if (header === undefined) return false
    return (
      rowViews.revision(s.form.object.name, header) !==
        s.targetState.readRevision || hiddenSinceRead(s)
    )
  }

  /**
   * Ставить вимогу «ціль відстала від шапки» (збережена, знімає її лише
   * осідання з доказом). Стоячу вимогу не зсуває: читання, що вже летить зі
   * стартом після неї, її знімає, а нова зміна шапки після його старту ставить
   * вимогу наново (доказ шапки — ревізія на старті, див. `headerChanged`).
   */
  function placeBehindHeader(s: Subset) {
    if (!s.alive || s.purged || headerKey(s) === undefined) return
    if (requirementOf(s.targetState, "target-behind-header") !== undefined)
      return
    if (!headerChanged(s)) return
    if (!(s.form.spec.kind === "card" ? cardStale(s) : sectionStale(s))) return
    s.targetState = addRequirement(s.targetState, {
      kind: "target-behind-header",
      since: session.epochs.now(),
      barrier: false,
      tried: undefined,
    })
  }

  /**
   * Стоїть вимога шапки, і її є що читати: спроби ще не було, або шапка (ревізія
   * чи `hide` власника) змінилась після старту спроби, що збилась. Власний `commit` збою чи відкинутого
   * завантаження повтору не дає (ревізія та сама), як на `main`.
   */
  function readsBehindHeader(s: Subset): boolean {
    const stands = requirementOf(s.targetState, "target-behind-header")
    if (stands === undefined) return false
    const header = headerKey(s)
    return (
      stands.tried === undefined ||
      (header !== undefined &&
        rowViews.revision(s.form.object.name, header) !==
          stands.tried.revision) ||
      hiddenSinceRead(s, stands.tried.start)
    )
  }

  /**
   * Ставить вимогу «шапка власника» (рядок 22): власник ТЧ `removed`
   * позначкою, яку не покриває доказ запису цілі. Позначку покриває читання ТЧ
   * з шапкою, що стартувало не раніше читання, яке її поставило (власна
   * позначка завантаження покрита ним самим); `since` — епоха позначки, тож
   * доказ — читання після неї. Повторна позначка того самого ідентифікатора
   * зсуває лише `since`.
   */
  function placeOwnerHeader(s: Subset) {
    const spec = s.form.spec
    if (!s.alive || s.purged || spec.kind !== "section") return
    const mark = s.form.object.rows.get(spec.owner)?.removed
    if (mark === undefined) return
    const proved = s.targetState.ownerHeaderRead
    if (proved !== undefined && proved >= mark.proof) return
    const stands = requirementOf(s.targetState, "owner-header")
    if (
      stands !== undefined &&
      stands.mark === mark.id &&
      // eslint-disable-next-line no-restricted-syntax -- порядок доказів шапки: вимога проти епохи слота, а не епоха читання (А.7)
      stands.since >= mark.epoch
    )
      return
    s.targetState = addRequirement(s.targetState, {
      kind: "owner-header",
      // eslint-disable-next-line no-restricted-syntax -- постановка вимоги з епохи слота, без порівняння з читанням (А.7)
      since: mark.epoch,
      mark: mark.id,
      tried: undefined,
    })
  }

  /**
   * Вимога шапки власника стоїть, і її є що читати: спроби ще не було, або
   * позначка повторена після старту спроби, що збилась. Власний `commit` збою
   * чи відкинутого завантаження повтору не дає.
   */
  function readsOwnerHeader(s: Subset): boolean {
    const stands = requirementOf(s.targetState, "owner-header")
    return (
      stands !== undefined &&
      (stands.tried === undefined || stands.since > stands.tried)
    )
  }

  /** Див. `SubsetRegistry.covered`. */
  function coveredBy(by: Subset): CoveredTarget[] {
    const found: CoveredTarget[] = []
    for (const t of ownViews()) {
      if (t === by || !t.alive || t.purged || t.form.object !== by.form.object)
        continue
      const header = headerKey(t)
      if (header === undefined || !by.owned.has(header)) continue
      if (requirementOf(t.targetState, "target-behind-header") === undefined)
        continue
      found.push({
        target: t,
        complete: !(t.form.spec.kind === "card"
          ? cardStale(t)
          : sectionStale(t)),
      })
    }
    return found
  }

  /**
   * A view shown without its own read (a card over a stored row, a hydrated
   * view) owns the `include` targets of its rows the store has: the view that
   * brought them may go first.
   */
  function ownStoredTargets(scope: Scope, s: Subset) {
    const { object: o, include } = s.form
    const wanted = includeKeys(
      include,
      s.layout.flatMap((key) => {
        const e = o.rows.get(key)
        const values = e === undefined ? undefined : visibleRow(e)
        return values === undefined ? [] : [values]
      })
    )
    for (const [name, keys] of wanted) {
      const held = s.included.get(name) ?? new Set<Key>()
      s.included.set(name, diffOwn(ops, scope, ctx.objectOf(name), held, keys))
    }
  }

  /**
   * The first hold starts the subset; a card with a stored row shows it
   * without a read and takes its due time from this moment. A held subset is checked on mount, and a section on
   * `preload` too: a stale section (`sectionStale`) is re-read once observed.
   */
  function start(s: Subset, mounted: boolean) {
    if (s.targetState.gen > 0 || s.settled) {
      if (mounted) check(s, false, CHECK_ON_MOUNT)
      else if (s.form.spec.kind === "section") check(s, true, CHECK_ON_MOUNT)
      return
    }
    const spec = s.form.spec
    if (
      spec.kind === "card" &&
      s.form.object.rows.get(spec.key) !== undefined
    ) {
      const token = session.childToken(() => s.alive)
      session.commit(
        (scope) => {
          s.owned = diffOwn(ops, scope, s.form.object, s.owned, [spec.key])
          ownStoredTargets(scope, s)
          s.shownFromStore = true
          s.loaded = true
          s.status = "ready"
          // Власний строк — із миті показу: тримач рядка може піти чи не
          // читатися (невидимий, така сама картка з іншим `include`), і тоді
          // картку не свіжив би ніхто.
          s.targetState = slotChanged(s.targetState, {
            kind: "shown-from-store",
            at: ctx.now(),
          })
          s.targetState = derivedInputChanged(s.targetState, "registry-flag")
        },
        token,
        loggedName(s)
      )
      s.settled = true
      resolveWaiters(s)
      if (mounted) check(s, false, CHECK_ON_MOUNT)
      return
    }
    load(s, { reason: "mount", site: mounted ? "M1" : "M2" })
  }

  // ------------------------------------------------------------ утримання

  function cancelTimers(s: HeldTarget) {
    if (s.releaseTimer !== undefined) clearTimeout(s.releaseTimer)
    s.releaseTimer = undefined
    for (const timer of s.preloadTimers) clearTimeout(timer)
    s.preloadTimers.clear()
  }

  const otherSection = (s: Subset, owner: Key) =>
    ownViews().some(
      (x) =>
        x !== s &&
        x.form.spec.kind === "section" &&
        x.form.object === s.form.object &&
        x.form.spec.owner === owner
    )

  function release(s: HeldTarget) {
    if (!s.alive) return
    cancelTimers(s)
    if (isResult(s)) {
      session.commit(
        (scope) => {
          s.alive = false
          subsets.delete(s.result.specKey)
          // Функція відписки ще тримає вигляд, а втрату права він уже не чує.
          clearHeld(scope, s)
        },
        session.token(),
        "release"
      )
      return resolveWaiters(s)
    }
    const o = s.form.object
    session.commit(
      (scope) => {
        s.alive = false
        subsets.delete(s.form.specKey)
        for (const key of s.owned) ops.disown(scope, o, key)
        for (const [name, keys] of s.included) {
          const target = ctx.objectOf(name)
          for (const key of keys) ops.disown(scope, target, key)
        }
        s.owned = new Set()
        s.included = new Map()
        // Функція відписки ще тримає вигляд, а пізніший `purge` його вже не бачить.
        forgetRows(s)
        const spec = s.form.spec
        // Останній вигляд ТЧ власника забирає його рядки ТЧ (`client-data.md` «Сховища, власність рядка й версія», «Власник рядка»).
        if (spec.kind === "section" && !otherSection(s, spec.owner))
          ops.clearOwner(scope, o, spec.owner)
      },
      session.token(),
      "release"
    )
    resolveWaiters(s)
  }

  function idle(s: HeldTarget) {
    return s.listeners.size === 0 && s.preloads === 0 && !s.hydrated
  }

  function scheduleRelease(s: HeldTarget) {
    if (s.releaseTimer !== undefined) clearTimeout(s.releaseTimer)
    s.releaseTimer = setTimeout(() => {
      s.releaseTimer = undefined
      if (idle(s)) release(s)
    }, limits.releaseDelayMs)
  }

  /**
   * Дія користувача над виглядом. Над `purged` це нове відкриття: доступ
   * судить сервер, а підписники лишаються. Рядки й ТЧ прибрав сам `purge`,
   * старшу відповідь відкидають надгробки й покоління завантаження.
   */
  function userLoad(form: Form) {
    const s = heldOf(form)
    if (s === undefined || !s.alive) return
    if (s.purged) {
      session.commit(
        () => {
          s.purged = false
          s.loaded = false
          s.status = "loading"
          s.error = undefined
          s.headerState = undefined
          s.targetState = derivedInputChanged(s.targetState, "registry-flag")
        },
        session.token(),
        loggedName(s)
      )
    }
    load(s, USER_LOAD)
  }

  /** The held view of an object by its form. */
  const heldOf = (form: Form): Subset | undefined => {
    const s = subsets.get(form.specKey)
    return s === undefined || isResult(s) ? undefined : s
  }

  /**
   * Єдине місце, що кладе вигляд у реєстр: межа утриманих форм — одна на всі
   * види (П16). Звільнення місця сповіщає слухачів, а слухач міг відкрити
   * вигляд, тож після кожного звільнення форму й місце питаємо знову. Другий
   * вигляд цієї форми заступив би першого в реєстрі, а той лишився б з
   * підписниками, але без жодного сповіщення.
   */
  function register<S extends HeldTarget>(
    form: Form | ResultForm,
    held: () => S | undefined,
    create: () => S
  ): S {
    let opened = held()
    while (opened === undefined && subsets.size >= limits.viewsMax) {
      const spare = [...subsets.values()].find((x) => x.listeners.size === 0)
      if (spare === undefined)
        throw new DataError(
          "data.views-limit",
          what`A form of ${ident("object" in form ? form.object.name : form.register)} needs a new subset, but ${count(limits.viewsMax)} forms are held`
        )
      release(spare)
      opened = held()
    }
    if (opened !== undefined) return opened
    const s = create()
    subsets.set(form.specKey, s)
    ctx.touchSubscriptions()
    return s
  }

  const newHeld = (): HeldView => ({
    targetId: nextTargetId++,
    listeners: new Set(),
    preloads: 0,
    preloadTimers: new Set(),
    hydrated: false,
    releaseTimer: undefined,
    alive: true,
    targetState: createTargetState(),
    settled: false,
    loaded: false,
    rereads: 0,
    status: "loading",
    error: undefined,
    waiters: [],
    snapshotRevision: undefined,
  })

  /**
   * The subset of a form, created on its first hold. A new held form over
   * `viewsMax` first releases a hold without a subscription (preload,
   * release delay), oldest first, then refuses synchronously (П16).
   */
  function acquire(form: Form): Subset {
    const found = heldOf(form)
    // `purged` без підписників нікому нічого не показує й сам не прочитає:
    // нове утримання — нове відкриття, а не чекання `releaseDelayMs` чи строку
    // `preload`.
    if (found !== undefined && !(found.purged && found.listeners.size === 0))
      return found
    if (found !== undefined) release(found)
    return register<Subset>(
      form,
      () => heldOf(form),
      () => ({
        ...newHeld(),
        form,
        owned: new Set(),
        included: new Map(),
        layout: form.spec.kind === "card" ? [form.spec.key] : [],
        layoutSet: new Set(form.spec.kind === "card" ? [form.spec.key] : []),
        needsRefresh: false,
        hasNewRows: false,
        strategy:
          form.spec.kind === "full"
            ? "full"
            : form.spec.kind === "window"
              ? "window"
              : undefined,
        truncated: false,
        atEnd: form.spec.kind === "full",
        window: form.spec.kind === "window" ? EMPTY_WINDOW : undefined,
        paging: new Map(),
        placement: new Map(),
        cells: new Map(),
        cellReads: 0,
        cellsAsked: new Map(),
        rereadRows: new Map(),
        cellsFlight: undefined,
        pagesWaiting: new Set(),
        // Знімок без утримання — той самий LOADING: перша підписка не дає
        // зайвого кадру з рівним знімком.
        snapshot: form.spec.kind === "card" ? undefined : LOADING,
        refViews: new Map(),
        checkQueued: false,
        checkHeld: false,
        purged: false,
        shownFromStore: false,
        errorOfPage: false,
        headerState: undefined,
        answerRejected: false,
      })
    )
  }

  // ------------------------------------------------------------ знімки

  const viewOf = (o: ObjectState, key: Key) =>
    rowViews.get(o.name, key, o.rows.get(key), o.lazyFields)

  const cellsOf = (s: Subset, key: Key): ReadCells | undefined =>
    s.cells.size === 0 || ctx.keyBusy(s.form.object.name, key)
      ? undefined
      : heldCells(s, key)

  // Не «вже не чекає клітинок»: рядки могло ще й сховати звуження прав на них, і
  // тоді курсора теж немає звідки взяти.
  const pagesToAsk = (s: Subset) =>
    [...s.pagesWaiting].filter((way) => edgeCursor(s, way) !== undefined)

  const missingCells = (s: Subset): Key[] => {
    const { foreign, object } = s.form
    if (foreign.size === 0 || s.cellsFlight !== undefined) return []
    return s.layout.filter((key) => {
      const e = object.rows.get(key)
      return (
        e !== undefined &&
        visibleRow(e) !== undefined &&
        s.cellsAsked.get(key) !== askedRow(e) &&
        heldCells(s, key) === undefined &&
        !ctx.keyBusy(object.name, key)
      )
    })
  }

  /** The place of a shown row now (`placeOf`); `undefined` — no values, or not read. */
  function placeIn(s: Subset, key: Key): Values | undefined {
    const e = s.form.object.rows.get(key)
    const shown = e === undefined ? undefined : visibleRow(e)
    return shown === undefined
      ? undefined
      : placeOf(s.form, shown, cellsOf(s, key) ?? emptyForDefect(s))
  }

  // Дефект самотесту: «не прочитано» взято за «порожньо».
  const emptyForDefect = (s: Subset): ReadCells | undefined =>
    ctx.defects.has("unread-cell-as-empty")
      ? {
          values: Object.fromEntries(
            [...s.form.foreign.keys()].map((name) => [name, null])
          ),
        }
      : undefined

  function waitsForCells(s: Subset): boolean {
    if (s.form.foreign.size === 0 || s.window === undefined) return false
    const directions = [
      ...(s.atEnd ? [] : (["after"] as const)),
      ...(s.window.atStart ? [] : (["before"] as const)),
    ]
    return (
      s.layout.some((key) => {
        const e = s.form.object.rows.get(key)
        return e !== undefined && visibleRow(e) !== undefined
      }) && directions.some((way) => edgeCursor(s, way) === undefined)
    )
  }

  /** The cells of the shown rows, for the snapshot; a row without them is absent. */
  function shownCells(s: Subset): ReadonlyMap<Key, ReadCells> {
    const out = new Map<Key, ReadCells>()
    for (const key of s.layout) {
      const cells = cellsOf(s, key)
      if (cells !== undefined) out.set(key, cells)
    }
    return out
  }

  /**
   * The key of a `full` or `window` composition is not in its place
   * (`docs/architecture/client-data.md` «Стани рядка й правило стабільності»):
   * the values it was placed by are unknown, the order tells them from the
   * visible ones, or the filter took them and refuses the visible ones while
   * no own mutation decides that exit ({@link placeLeft}). A row whose cells are
   * not read stays in place until they are.
   */
  function misplaced(s: Subset, key: Key): boolean {
    const { compare, object } = s.form
    if (compare === undefined) return false
    const shown = placeIn(s, key)
    if (shown === undefined) return false
    const by = s.placement.get(key)
    if (by === undefined) return !ctx.defects.has("unknown-place-in-place")
    const left = placeLeft(s.form, by, shown)
    return (
      left === "order" ||
      (left === "filter" && !ctx.ownPending(object.name, key))
    )
  }

  /** The row of a key `s` holds changed its pair: the values of the old one go. */
  function rowChangedPair(s: Subset, key: Key) {
    if (ctx.defects.has("pair-change-keeps-place")) return
    forgetRow(s, key)
  }

  function computeSnapshot(s: Subset): ViewSnapshot {
    const closed = ctx.closedSnapshot()
    if (closed !== undefined) return closed
    if (s.purged) return ACCESS_CHANGED
    const { form } = s
    const o = form.object
    const rows: RowView[] = []
    let section: ViewSnapshot["section"]
    const spec = form.spec
    if (spec.kind === "section") {
      const entry = o.sections.get(spec.owner, spec.section)
      const header = viewOf(o, spec.owner)
      // Власник `removed` чи схований горизонтом рядків не показує: у
      // другому випадку вони лишаються в сховищі, а вирішує хвіст (Р36).
      const hidden =
        header?.state === "removed" ||
        o.rows.get(spec.owner)?.stale.hidden !== undefined
      section = {
        ownerVersion: hidden ? undefined : entry?.ownerVersion,
        // Факт сховища «рядки прочитано повністю» лишається істинним і тоді,
        // коли шапка вже новіша за них: вигляд судить їх проти шапки, яку
        // має сам. Правило одне й під час гідратації: суд сервера застарів би,
        // бо про новішу шапку, якої сховище не тримає, воно не дізнається.
        complete: sectionConfirmed(
          o.rows.get(spec.owner),
          entry,
          ctx.session.versions.current()
        ),
        lines: hidden ? NO_LINES : (entry?.lines ?? NO_LINES),
        // Без шапки в сховищі стан власника невідомий. `RowState` не має
        // `hidden`: схована шапка — застарілий власник, як і до варіанта
        // показу `hidden` (позначка сховування — факт запису сховища).
        ownerState:
          header?.state === "hidden"
            ? "stale"
            : (header?.state ?? s.headerState ?? "unknown"),
      }
    } else {
      const refViews = new Map<Key, RowView>()
      for (const key of s.layout) {
        let base = viewOf(o, key)
        // Дефект самотесту: вікно тримає копію показаних значень і показує
        // її, коли сховище значень уже не дає (копія значень у вікні заборонена, `client-data.md` «Публічний API читання», «Вікно `useRows`»).
        if (ctx.defects.has("window-copies-values") && s.window !== undefined) {
          const kept = copiesOf(s)
          if (
            base !== undefined &&
            base.state !== "removed" &&
            base.state !== "hidden"
          )
            kept.set(key, base)
          else if (kept.has(key)) base = kept.get(key)
        }
        if (base === undefined) continue
        // Рядок без значень (`removed`, `hidden`) ключів цілей не має.
        if (
          form.include.length === 0 ||
          base.state === "removed" ||
          base.state === "hidden"
        ) {
          rows.push(base)
          continue
        }
        const refs = refsOf(form.include, base.values, (name, k) =>
          viewOf(ctx.objectOf(name), k)
        )
        const shown = withRefs(base, refs, s.refViews.get(key))
        refViews.set(key, shown)
        rows.push(shown)
      }
      s.refViews = refViews
    }
    // `loading` — лише без даних (`client-data.md` «Стани рядка й правило стабільності», «Словник станів»): картка зі сховища — одразу рядок.
    const data = rows.length > 0 || section?.ownerVersion !== undefined
    return shareSnapshot(s.snapshot, {
      status: s.status === "loading" && data ? "refreshing" : s.status,
      ...(s.error === undefined ? {} : { error: s.error }),
      rows,
      hasNewRows: s.hasNewRows,
      // Невидимий вигляд читає непідтверджений склад лише на переході у
      // видимість, а будь-який на прихованій вкладці — на `resume()` (`client-data.md`
      // «Ціль і вимога»): до того знімок це показує. Це вивід із вимоги, не збережена
      // ознака: її знімає те саме читання, що знімає вимогу.
      needsRefresh:
        s.needsRefresh ||
        s.layout.some((key) => misplaced(s, key)) ||
        derivedNeedsRefresh(s.targetState, ctx.tabHidden()),
      ...(ctx.isStale(o.name) ? { isStale: true } : {}),
      ...(section === undefined ? {} : { section }),
      ...(spec.kind === "full" || spec.kind === "window"
        ? { strategy: s.strategy, truncated: s.truncated, atEnd: s.atEnd }
        : {}),
      ...(form.foreign.size === 0 ? {} : { cells: shownCells(s) }),
      ...(s.window === undefined
        ? {}
        : {
            atStart: s.window.atStart,
            chain: s.window.chain,
            target: s.window.target,
          }),
    })
  }

  // Кеш знімка тримає ревізію запису, з якою його побудовано.
  const snapshotFresh = (s: HeldTarget) =>
    s.snapshotRevision === s.targetState.revision

  function snapshotOf(s: Subset): ViewSnapshot {
    if (!snapshotFresh(s) || s.snapshot === undefined) {
      s.snapshot = computeSnapshot(s)
      s.snapshotRevision = s.targetState.revision
    }
    return s.snapshot
  }

  function affected(s: Subset): boolean {
    const o = s.form.object
    if (ctx.dirtyObjects().has(o.name)) return true
    const rows = rowViews.dirty()
    const spec = s.form.spec
    if (spec.kind === "section") {
      return (
        ctx.dirtySections().get(o.name)?.has(spec.owner) === true ||
        rows.get(o.name)?.has(spec.owner) === true
      )
    }
    const own = rows.get(o.name)
    if (own !== undefined) {
      for (const key of own) if (s.layoutSet.has(key)) return true
    }
    // Цілі `include`: зміна будь-якого рядка цільового об'єкта.
    return s.form.include.some((step) => (rows.get(step.target)?.size ?? 0) > 0)
  }

  function queueCheck(s: Subset, held: boolean, why: ReadWhy) {
    if (held) s.checkHeld = true
    if (s.checkQueued || headerKey(s) === undefined) return
    s.checkQueued = true
    // Не з середини сповіщення: дочитування — власний `commit`.
    queueMicrotask(() => {
      s.checkQueued = false
      const heldCheck = s.checkHeld
      s.checkHeld = false
      try {
        // `why` — виклику, що поставив перевірку в чергу: наступні виклики до
        // мікрозадачі вже вийшли на `checkQueued`.
        // Закриття гасить `alive` раніше, ніж біжить мікрозадача: `closed`
        // завантаження судить шлюз у `load`.
        check(s, heldCheck, why)
      } finally {
        // Хвіст `revalidate` чекав цю перевірку як продовження польоту: без
        // нового читання його будимо тут (#312), зокрема й після винятку.
        if (s.targetState.flight === undefined) resolveWaiters(s)
      }
    })
  }

  // ------------------------------------------------------------ хендли

  function idleSnapshot(
    form: Form,
    prev: { snapshot?: ViewSnapshot }
  ): ViewSnapshot {
    const spec = form.spec
    if (spec.kind !== "card") return LOADING
    // Картка без утримання показує рядок зі сховища, якщо він є (`client-data.md` «Публічний API читання», «Картка `useRow`»).
    const row = viewOf(form.object, spec.key)
    if (row === undefined) return LOADING
    prev.snapshot = shareSnapshot(prev.snapshot, {
      status: "ready",
      rows: [row],
      hasNewRows: false,
      needsRefresh: false,
      ...(ctx.isStale(form.object.name) ? { isStale: true } : {}),
    })
    return prev.snapshot
  }

  const closedHandle = (): ViewHandle => ({
    getSnapshot: () => ctx.closedSnapshot()!,
    subscribe: () => () => {},
    refresh() {},
    showNew() {},
    loadBefore() {},
    loadAfter() {},
    setVisibleRange() {},
  })

  /** Одна підписка на вигляд будь-якого виду; `open` — його перше читання. */
  function hold<S extends HeldTarget>(
    s: S,
    listener: () => void,
    open: (s: S) => void
  ): () => void {
    const entry = { fn: listener }
    s.listeners.add(entry)
    // Знімок показує непідтверджений склад залежно від видимості: ревізію
    // рухає перехід видимості, лише коли ефективна видимість змінилась.
    subscribersChanged(s)
    if (s.releaseTimer !== undefined) clearTimeout(s.releaseTimer)
    s.releaseTimer = undefined
    // Перша підписка знімає утримання `preload` і знімка гідратації.
    s.preloads = 0
    for (const timer of s.preloadTimers) clearTimeout(timer)
    s.preloadTimers.clear()
    s.hydrated = false
    open(s)
    ctx.becameVisible(s)
    ctx.touchSchedule()
    let done = false
    return () => {
      if (done) return
      done = true
      s.listeners.delete(entry)
      subscribersChanged(s)
      ctx.touchSchedule()
      if (s.alive && idle(s) && !isClosed()) scheduleRelease(s)
    }
  }

  /** Утримання без підписки: до першої підписки чи строку. */
  function keep(s: HeldTarget, ttlMs = limits.preloadTtlMs) {
    if (s.listeners.size > 0) return
    s.preloads++
    if (s.releaseTimer !== undefined) clearTimeout(s.releaseTimer)
    s.releaseTimer = undefined
    const timer = setTimeout(() => {
      s.preloadTimers.delete(timer)
      if (!s.alive || s.preloads === 0) return
      s.preloads--
      if (idle(s)) release(s)
    }, ttlMs)
    s.preloadTimers.add(timer)
  }

  /** `read` — у мить виконання: доти рядки ще могли змінитись. */
  const settledOf = <T>(s: HeldTarget, read: () => T): Promise<T> =>
    s.settled || !s.alive
      ? Promise.resolve(read())
      : new Promise((resolve) => s.waiters.push(() => resolve(read())))

  // ------------------------------------------------------------ результати

  const heldResult = (form: ResultForm): ResultView | undefined => {
    const s = subsets.get(form.specKey)
    return s !== undefined && isResult(s) ? s : undefined
  }

  function acquireResult(form: ResultForm): ResultView {
    return register(
      form,
      () => heldResult(form),
      () => ({
        ...newHeld(),
        result: form,
        step: FIRST_STEP,
        included: new Map(),
        answerRejected: false,
        held: undefined,
        fresh: false,
        snapshot: RESULT_LOADING,
      })
    )
  }

  /**
   * Читання вигляду, якого досі ніхто не показував. Проведення документа
   * вигляду регістра не зачіпає, а сигналів застосунок може не мати: утримані
   * рядки могли застаріти, тож до відповіді вони непідтверджені. Читання, що
   * вже летить, не старше за утримання, і друге поруч із ним зайве.
   */
  function openResult(s: ResultView, site: "M1" | "M2") {
    if (s.targetState.flight !== undefined) return
    if (s.settled)
      session.commit(
        () => requireConfirmation(s, session.epochs.next()),
        session.token(),
        loggedName(s)
      )
    load(s, { reason: "mount", site })
  }

  // Один знімок закриття на ядро: React вимагає сталого знімка.
  let closedView: ResultSnapshot | undefined
  const closedOf = (reason: ResultSnapshot["reason"]) =>
    (closedView ??= closedResult(reason))

  function resultSnapshotOf(s: ResultView): ResultSnapshot {
    const closed = ctx.closedSnapshot()
    if (closed !== undefined) return closedOf(closed.reason)
    if (!snapshotFresh(s) || s.snapshot === undefined) {
      s.snapshot = resultSnapshot(
        s,
        {
          stale: ctx.isStale(s.result.register),
          unconfirmed:
            requirementOf(s.targetState, "composition-unconfirmed") !==
            undefined,
        },
        (name, key) => viewOf(ctx.objectOf(name), key),
        s.snapshot
      )
      s.snapshotRevision = s.targetState.revision
    }
    return s.snapshot
  }

  // Рядки, яких людина більше не бачить, зникають разом із доказом читання.
  function hideResult(scope: Scope, s: ResultView) {
    clearHeld(scope, s)
    s.loaded = false
    s.status = "loading"
    s.error = undefined
    s.targetState = derivedInputChanged(s.targetState, "registry-flag")
  }

  function dropResult(scope: Scope, s: ResultView, since: number) {
    s.targetState = rightsLost(s.targetState, since)
    hideResult(scope, s)
  }

  /**
   * Рядки йдуть з вигляду разом з цілями, які він тримав, і з кроком: стільки
   * рядків людина просила, доки їх бачила. Відповідь росту, що летить, тоді вже
   * не того кроку.
   */
  function clearHeld(scope: Scope, s: ResultView) {
    s.held = undefined
    s.step = FIRST_STEP
    // Невидимому вигляду знімка ніхто не перебудує, а старий тримав би рядки.
    s.snapshot = undefined
    for (const [name, keys] of s.included)
      for (const key of keys) ops.disown(scope, ctx.objectOf(name), key)
    s.included = new Map()
  }

  // Дія людини: наступний крок тим самим завантаженням. Показане лишається,
  // доки не прийде відповідь; бажаний крок, що не прийшов, просять ще раз.
  function growResult(s: ResultView) {
    const { held } = s
    if (!s.alive || held === undefined || !held.hasMore) return
    if (s.step === held.step) s.step = nextStep(held.step)
    else if (s.targetState.flight !== undefined) return
    load(s, USER_LOAD, true)
  }

  const resultHandles = new Map<string, ResultHandle>()
  function makeResultHandle(form: ResultForm): ResultHandle {
    return {
      getSnapshot() {
        const closed = ctx.closedSnapshot()
        if (closed !== undefined) return closedOf(closed.reason)
        const s = heldResult(form)
        return s === undefined ? RESULT_LOADING : resultSnapshotOf(s)
      },
      subscribe(listener) {
        if (isClosed()) return () => {}
        return hold(acquireResult(form), listener, (s) => {
          if (s.listeners.size > 1) return
          if (!s.fresh || s.status === "error") openResult(s, "M1")
          // StrictMode підписується, відписується й підписується в одному
          // ході: це один показ, а не два.
          s.fresh = true
          queueMicrotask(() => {
            s.fresh = false
          })
        })
      },
      refresh() {
        const s = heldResult(form)
        if (s !== undefined && s.alive) load(s, USER_LOAD)
      },
      grow() {
        const s = heldResult(form)
        if (s !== undefined) growResult(s)
      },
    }
  }

  function makeHandle(form: Form): ViewHandle {
    const idleCache: { snapshot?: ViewSnapshot } = {}
    idleCaches.set(form.specKey, idleCache)
    const live = () => heldOf(form)
    return {
      getSnapshot() {
        const closed = ctx.closedSnapshot()
        if (closed !== undefined) return closed
        const s = live()
        return s === undefined ? idleSnapshot(form, idleCache) : snapshotOf(s)
      },
      subscribe(listener) {
        if (isClosed()) return () => {}
        return hold(acquire(form), listener, (s) => start(s, true))
      },
      // Несумісний об'єкт не читається (ядро даних «Звірка сумісності й
      // контракт сесії»): `load` питає шлюз (M5), і вигляд лишається `isStale`.
      refresh() {
        userLoad(form)
      },
      showNew() {
        userLoad(form)
      },
      loadBefore() {
        const s = live()
        if (s !== undefined) loadMore(s, "before")
      },
      loadAfter() {
        const s = live()
        if (s !== undefined) loadMore(s, "after")
      },
      // Без дії в М3: яруси, які він веде, — #206.
      setVisibleRange() {},
    }
  }

  function preloadView(form: Form, ttlMs?: number): Promise<PreloadedView> {
    const s = acquire(form)
    keep(s, ttlMs)
    start(s, false)
    return settledOf(s, () => {
      if (!s.alive) return CLOSED_VIEW
      const { status, rows } = snapshotOf(s)
      return { status, rows }
    })
  }

  function preloadResult(
    form: ResultForm,
    ttlMs?: number
  ): Promise<PreloadedResult> {
    const s = acquireResult(form)
    keep(s, ttlMs)
    if (s.listeners.size === 0 && !s.fresh) {
      openResult(s, "M2")
      s.fresh = true
    }
    return settledOf(s, () => {
      if (!s.alive) return CLOSED_VIEW
      const { status, rows } = resultSnapshotOf(s)
      return { status, rows }
    })
  }

  return {
    view(spec) {
      if (isClosed()) return closedHandle()
      const form = formOf(ctx, spec)
      const found = handles.get(form.specKey)
      if (found !== undefined) {
        handles.delete(form.specKey)
        handles.set(form.specKey, found)
        return found
      }
      const handle = makeHandle(form)
      handles.set(form.specKey, handle)
      if (handles.size > limits.viewsMax) {
        const oldest = handles.keys().next()
        if (!oldest.done) {
          handles.delete(oldest.value)
          // Хендл поза мемо тримає лише власний кеш; закриття його не бачить.
          idleCaches.delete(oldest.value)
        }
      }
      return handle
    },

    preload: ((
      spec: ViewSpec | ResultSpec,
      options?: { ttlMs?: number }
    ): Promise<PreloadedView | PreloadedResult> => {
      // Публічний виклик закритого ядра (рішення архітекторки 26.11): без
      // відмови тут `acquire` тримав би вигляд після закриття, а `load`, якому
      // шлюз відмовляє, не осідає — обіцянка не виконалась би.
      if (ctx.closed()) return Promise.resolve(CLOSED_VIEW)
      return spec.kind === "result"
        ? preloadResult(resultFormOf(ctx, spec), options?.ttlMs)
        : preloadView(formOf(ctx, spec), options?.ttlMs)
    }) as SubsetRegistry["preload"],

    result(spec) {
      const form = resultFormOf(ctx, spec)
      const found = resultHandles.get(form.specKey)
      const handle = found ?? makeResultHandle(form)
      // Мемо з межею, як у хендлів виглядів: найдавніший виходить першим.
      resultHandles.delete(form.specKey)
      resultHandles.set(form.specKey, handle)
      const oldest = resultHandles.keys().next()
      if (resultHandles.size > limits.viewsMax && !oldest.done)
        resultHandles.delete(oldest.value)
      return handle
    },

    clearResults(scope, register) {
      for (const s of subsets.values()) {
        if (!isResult(s) || s.result.register !== register) continue
        clearHeld(scope, s)
        s.targetState = derivedInputChanged(s.targetState, "registry-flag")
      }
    },

    loseResults(scope, { registers, since }, spares) {
      for (const s of subsets.values()) {
        if (!isResult(s)) continue
        const { register } = s.result
        if (registers !== "all" && !registers.has(register)) continue
        // Застарілий регістр рядків уже не показує й не читається: `loading`
        // тут не скінчився б до перезавантаження.
        if (ctx.isStale(register)) continue
        if (!spares) {
          dropResult(scope, s, since)
          resolveWaiters(s)
          continue
        }
        // Перший знімок щадить відповідь власного запиту.
        const { held, targetState } = s
        if (
          held !== undefined &&
          !ctx.losses.lost(register, held.start, held.request)
        )
          continue
        // Чий запит у польоті, видно лише з його відповіді: політ лишається, і
        // суд — тоді. Пауза збою чи відкинутої відповіді нікого не чекає.
        const answering =
          targetState.flight !== undefined && targetState.retryAt === undefined
        if (!answering) {
          dropResult(scope, s, since)
          resolveWaiters(s)
        } else if (held !== undefined) hideResult(scope, s)
      }
    },

    subsets: () => ownViews(),
    held: () => subsets.values(),
    snapshotOf,
    misplaced,
    cellsOf,
    waitsForCells,
    missingCells,
    hasPageToAsk: (s) => pagesToAsk(s).length > 0,
    askWaitingPages(s) {
      for (const direction of pagesToAsk(s)) {
        s.pagesWaiting.delete(direction)
        loadMore(s, direction)
      }
    },
    find: (spec) => heldOf(formOf(ctx, spec)),
    formOf: (spec) => formOf(ctx, spec),
    resultFormOf: (spec) => resultFormOf(ctx, spec),
    load,

    adopt(scope, form, state) {
      const s = acquire(form)
      const o = form.object
      const spec = form.spec
      // ТЧ тримає й шапку власника (рядок 22), коли її рядок у сховищі є.
      s.owned = diffOwn(ops, scope, o, new Set(), [
        ...state.layout,
        ...state.unshown,
        ...(spec.kind === "section" ? [spec.owner] : []),
      ])
      // Картка тримає склад із ключа форми, ТЧ складу не має.
      if (spec.kind !== "card" && spec.kind !== "section") {
        s.layout = state.layout.filter((key) => s.owned.has(key))
        s.layoutSet = new Set(s.layout)
      }
      // До місць: місце рядка береться і з його клітинок.
      for (const [key, cells] of state.cells) holdCells(s, key, cells)
      if (spec.kind === "full" || spec.kind === "window")
        // Ключ, що вже в донора був не на місці, стає без значень: рядок
        // знімка несе видимі значення, а не ті, за якими ключ поставлено.
        for (const key of s.layout)
          if (!state.misplaced.has(key)) recordPlacement(s, key)
      ownStoredTargets(scope, s)
      if (spec.kind === "full" || spec.kind === "window") {
        s.window = state.window
        s.strategy = state.window === undefined ? "full" : "window"
        s.atEnd = state.atEnd
        s.truncated = state.truncated
      }
      if (spec.kind === "section") {
        // Читання ТЧ, що пройшло до знімка, свіже на мить гідратації: `hide`
        // власника лише після неї вимагає перечитування. Запис — новий:
        // гідратація відмовляє ядру, що вже тримає вигляди (`hydrate`).
        s.targetState = createTargetState({
          sectionRead: state.at,
          readStart: state.at,
        })
        s.headerState = state.ownerState
      }
      s.loaded = true
      s.settled = true
      s.status = "ready"
      // Запис ТЧ щойно створено заново (ревізія 0): кеш знімка скинуто разом
      // із ревізією його побудови, тож знімок будується наново.
      s.snapshot = undefined
      s.snapshotRevision = undefined
      s.hydrated = true
    },

    adoptResult(scope, form, held) {
      const s = acquireResult(form)
      s.held = held
      s.step = held.step
      const wanted = includeKeys(
        form.include,
        held.rows.map(({ values }) => values)
      )
      for (const [name, keys] of wanted)
        s.included.set(
          name,
          diffOwn(ops, scope, ctx.objectOf(name), new Set(), keys)
        )
      s.loaded = true
      s.settled = true
      s.status = "ready"
      s.snapshot = undefined
      s.snapshotRevision = undefined
      s.hydrated = true
      s.fresh = true
    },

    endHydration() {
      for (const s of subsets.values()) {
        if (!s.hydrated) continue
        s.hydrated = false
        if (idle(s)) scheduleRelease(s)
      }
    },

    covered: coveredBy,

    readsByCheck(s) {
      if (!s.alive || s.purged || s.listeners.size === 0) return false
      if (s.targetState.flight !== undefined) return false
      placeBehindHeader(s)
      placeOwnerHeader(s)
      return readsBehindHeader(s) || readsOwnerHeader(s)
    },

    afterCommit(closing) {
      const notify: HeldTarget[] = []
      for (const s of subsets.values()) {
        if (isResult(s)) {
          const rows = rowViews.dirty()
          const affected = s.result.include.some(
            (step) => (rows.get(step.target)?.size ?? 0) > 0
          )
          if (!closing && snapshotFresh(s) && !affected) continue
          if (snapshotFresh(s))
            s.targetState = derivedInputChanged(s.targetState, "affected")
          if (s.listeners.size === 0) continue
          const before = s.snapshot
          if (resultSnapshotOf(s) !== before) notify.push(s)
          continue
        }
        // Вимогу шапки ставить `commit`, а не перевірка, що біжить пізніше:
        // `sync()` бачить її одразу, і в цілі без слухачів теж (рядок 17).
        placeBehindHeader(s)
        placeOwnerHeader(s)
        if (!closing && snapshotFresh(s) && !affected(s)) continue
        // Уже застарілий кеш ревізії не потребує: повторний рух нічого не
        // змінив би.
        if (snapshotFresh(s))
          s.targetState = derivedInputChanged(s.targetState, "affected")
        if (s.listeners.size === 0) continue
        const before = s.snapshot
        if (snapshotOf(s) !== before) notify.push(s)
        // Пачка закриття теж ставить перевірку: її мікрозадача біжить уже
        // після `close()` реєстру й бачить `alive === false`; `closed`
        // дочитування судить шлюз у `load`.
        queueCheck(s, false, CHECK_AFTER_COMMIT)
      }
      return notify
    },

    pairChanged(object, key) {
      for (const s of ownViews())
        if (s.form.object.name === object && s.owned.has(key))
          rowChangedPair(s, key)
    },

    close() {
      // Жодне значення рядка не переживає закриття навіть у пам'яті
      // підмножин чи хендлів, на які ще тримають посилання.
      for (const s of subsets.values()) {
        s.alive = false
        s.listeners.clear()
        subscribersChanged(s)
        cancelTimers(s)
        resolveWaiters(s)
        s.snapshot = undefined
        if (isResult(s)) {
          s.held = undefined
          continue
        }
        s.refViews.clear()
        s.owned = new Set()
        s.included = new Map()
        s.layout = []
        s.layoutSet = new Set()
        forgetRows(s)
        s.window = undefined
        cancelPages(s)
      }
      for (const cache of idleCaches.values()) delete cache.snapshot
      idleCaches.clear()
      subsets.clear()
      handles.clear()
      resultHandles.clear()
    },
  }
}
