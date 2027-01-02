import type { ReadCells } from "simetra/model"
import { failureOf, type Attempts, type SettleDetail } from "./attempts"
import type { Defects } from "./defects"
import { effectiveEpoch, heldEpoch } from "./epoch"
import {
  askedRow,
  forgetRow,
  placeOf,
  startRead,
  takeCells,
  type RowCells,
} from "./cells"
import { dropForeignValues, isWholePlace, restorePlaces } from "./cells-loss"
import type { ObjectState } from "./forms"
import {
  completeIncluded,
  includeKeys,
  readIncluded,
  type Included,
} from "./include"
import { scopeOf, seated, visibleRow, type PutResult } from "./object-store"
import {
  aliveIncluded,
  applyIncluded,
  cancelPages,
  fetchFullAgain,
  ownDeclaredKeys,
  ownsDeclaredKeys,
  placeLeft,
  readFormWrite,
  readGated,
  recordPlacement,
  requireConfirmation,
  type GatedRead,
  type ReaderHost,
  type Write,
  type WithSource,
  type WriteReport,
} from "./readers"
import {
  dropKeys,
  keysOfPages,
  pagesToRead,
  rereadCost,
  rereadPages,
  type WindowState,
  type WindowPage,
} from "./window"
import { DISCARD_PAUSE_MS, type Scope, type Session } from "./session"
import type { RowViews } from "./snapshot"
import {
  ReadLimiterClosed,
  readKeys,
  tracked,
  type BoundSource,
} from "./source"
import {
  EPOCH_UNAVAILABLE,
  failView,
  inPause,
  required,
  requirementHold,
  requirementPending,
  requireUnreadKeys,
  settleTarget,
  viewDueAt,
  waitsForPerson,
  type Subset,
  type SubsetRegistry,
  resultViews,
  type HeldTarget,
  type ResultView,
} from "./subsets"
import {
  changeVisibility,
  derivedInputChanged,
  inFlight as targetInFlight,
  isVisible as targetVisible,
  slotChanged,
  rightsLost,
  startFlight,
} from "./sync/target-state"
import {
  isPermit,
  rereadOutcomeOf,
  type Flight,
  type LoadsAtStart,
  type Permit,
  type RereadOutcome,
} from "./sync/flight"
import { rulesOf, settlePass, type SettleEntry } from "./sync/settle-pass"
import type { ReadWhy } from "./sync/vocabulary"
import type {
  ActiveView,
  GenerationToken,
  Key,
  ObjectName,
  ServerRow,
  Values,
  ViewSpec,
  Writer,
} from "./types"

/*
 * API ядра для приймача сигналів (`docs/architecture/realtime.md` «Приймач»):
 * `Writer` усередині `commit`, `purge` як виняток безпеки (`docs/architecture/client-data.md` «Стани
 * рядка й правило стабільності»), позначки, перелік активних виглядів і
 * двофазний `revalidate` (`docs/architecture/client-data.md` «Життєвий цикл»). Кожне
 * перечитування за ключем іде через `readKeys` — єдиний шлях.
 */

/** What the writer and `revalidate` need from the core. */
export interface WriterContext extends ReaderHost {
  readonly session: Session
  /**
   * Reads the view when its requirement «composition not confirmed» is
   * pending (`requirementPending`, `docs/architecture/client-data.md` «Ціль і вимога»).
   */
  readonly readRequirement: (s: Subset) => void
  readonly registry: SubsetRegistry
  readonly rowViews: RowViews
  readonly objects: ReadonlyMap<ObjectName, ObjectState>
  /**
   * The purge generation of each object, raised by every `Writer.purge`: a
   * `revalidate` that started before it drops its results (П12).
   */
  readonly purges: Map<ObjectName, number>
  /** Invalidates the tail re-read of the object in flight and re-queues its keys (П12). */
  invalidateTail(o: ObjectState): void
  /**
   * Called by every `Writer.purge` with its target: the signal receiver drops
   * the pending signals and re-reads of the purged pair or keys.
   */
  onPurge(
    object: ObjectName,
    target: { keys: readonly Key[] } | { scope: string | null }
  ): void
  /** Deliberate defects of the model test's self-check. */
  readonly defects: Defects
  /** The monotonic clock in ms (`performance.now()`; a test substitutes it). */
  readonly now: () => number
  /** Diagnostics of the attempts to read a view (the `watchAttempts` events). */
  readonly attempts: Attempts
  /**
   * Keys `Writer.hide` hid, by object: the core re-reads the views that hold
   * them once the `commit` ends (`revalidateHolders`), not inside it.
   */
  readonly hiddenKeys: Map<ObjectName, Set<Key>>
  /**
   * The mutation journal: a purge erases the fields of the mutations it
   * touches in the same `commit`.
   */
  readonly journal: {
    erase(object: ObjectName, key: Key): void
    eraseScope(object: ObjectName, scope: string | null): void
  }
}

/** The context a flight's readers get: its source carries the flight. */
type BoundWriter = WithSource<WriterContext, BoundSource>

/** The longest wait for a re-read the journal settles a mutation by (`client-write.md` «Допуск», the `write-confirm` flight). */
export const REREAD_TIMEOUT_MS = 5_000

const isVisible = (s: Subset) => targetVisible(s.targetState)

/** Held, not purged subsets of the object. */
export function subsetsOf(ctx: WriterContext, o: ObjectState): Subset[] {
  return [...ctx.registry.subsets()].filter(
    (s) => s.form.object === o && s.alive && !s.purged
  )
}

function without(set: ReadonlySet<Key>, gone: ReadonlySet<Key>): Set<Key> {
  return new Set([...set].filter((key) => !gone.has(key)))
}

/**
 * Releases the `include` targets no row of the view refers to any more: the
 * rows that referred to them were purged.
 */
function releaseTargets(ctx: WriterContext, scope: Scope, s: Subset) {
  const o = s.form.object
  const still = includeKeys(
    s.form.include,
    [...s.owned].flatMap((key) => {
      const values = o.rows.get(key)?.row?.values
      return values === undefined ? [] : [values]
    })
  )
  for (const [name, keys] of s.included) {
    const keep = new Set(still.get(name) ?? [])
    const target = ctx.objectOf(name)
    const next = new Set<Key>()
    for (const key of keys) {
      if (keep.has(key)) next.add(key)
      else ctx.ops.disown(scope, target, key)
    }
    s.included.set(name, next)
  }
}

// Завантаження, чия відповідь ще може принести рядки. Політ, чия остання
// спроба вже осіла, лишається до свого `finally`, але рядків не принесе:
// перезапуск був би системним читанням, що змінює склад (#465). Пауза повтору
// відкинутого — ще той самий політ.
const mayBringRows = (ctx: WriterContext, { targetState: state }: HeldTarget) =>
  state.flight !== undefined &&
  (state.answerPending || state.retryAt !== undefined) &&
  !ctx.defects.has("purge-keeps-flights")

/**
 * The right to an object on the paths of the view may be lost
 * (`docs/architecture/client-data.md` «Кеш прав клієнта», «Об'єкти на шляхах
 * порядку»): inside a `commit`, every value the view holds by that right goes,
 * and no answer in flight brings it back. Pages and the read of missing cells
 * are cancelled here; a whole re-read finds other page generations and repeats;
 * a load is the caller's to restart. A page the person asked for is asked for
 * again once the cells are read.
 *
 * The cells alone would not do: a shown row may now stand after rows nobody has
 * shown, and the next page, read from it, would pass them in silence. So the
 * whole list is read at once; that read brings the cells too.
 */
export function loseCells(ctx: WriterContext, s: Subset) {
  const { defects } = ctx
  if (!defects.has("path-loss-keeps-reads")) {
    s.cellsFlight = undefined
    for (const direction of s.paging.keys()) s.pagesWaiting.add(direction)
    cancelPages(s)
  }
  if (defects.has("path-loss-keeps-values")) return
  dropForeignValues(s)
  // Невидимому вигляду знімка ніхто не перебудує, а старий тримав би назви.
  s.snapshot = undefined
  // Кінець списку доведено в порядку, якого вже може не бути: за останнім рядком
  // тепер можуть стояти ті, яких ніхто не показував. Доводить його знову сторінка, і
  // просить її ядро: хост просить лише за зміни видимого діапазону, а рядки, що
  // вміщаються на екран, його не міняють.
  if (s.atEnd) s.pagesWaiting.add("after")
  s.atEnd = false
  // Відповідь, що вже летить, вимоги не зніме: покоління сторінок інші.
  requireConfirmation(s, ctx.session.epochs.now())
  s.targetState = derivedInputChanged(s.targetState, "affected")
}

/** The live views whose order goes through the object. */
export const pathViewsOf = (
  registry: Pick<SubsetRegistry, "subsets">,
  object: ObjectName
): Subset[] =>
  [...registry.subsets()].filter(
    (s) => s.alive && s.form.pathObjects.has(object)
  )

/**
 * Drops purged keys from every subset (`client-data.md` «Стани рядка й правило стабільності», «Виняток безпеки»): ownership, composition and
 * `include` targets (also those only the purged rows referred to); a card or
 * section of a purged key becomes `purged`. Loads in flight that may carry
 * rows of the object (an attempt not settled yet, or the retry pause of a
 * discarded one) are invalidated and re-run after the purge (П12): their
 * answer would bring a row that was not in the store at the purge moment.
 */
function forget(
  ctx: WriterContext,
  scope: Scope,
  o: ObjectState,
  dropped: ReadonlySet<Key>,
  purged: ReadonlySet<Key>
) {
  // Результат тримає лише цілі `include`: показані рядки лишаються без назви.
  for (const s of resultViews(ctx.registry)) {
    if (!s.result.include.some((step) => step.target === o.name)) continue
    const included = s.included.get(o.name)
    if (included !== undefined)
      s.included.set(o.name, without(included, dropped))
    // Те саме правило, що й нижче для об'єктів: доказ «рядка немає» з
    // відповіді, старшої за прибирання, не чинний. Наступне читання — за
    // вимогою, а не з черги: невидимий результат чекає, доки його відкриють.
    if (mayBringRows(ctx, s))
      s.targetState = rightsLost(s.targetState, ctx.session.epochs.now())
    s.targetState = derivedInputChanged(s.targetState, "affected")
  }
  for (const s of ctx.registry.subsets()) {
    const spec = s.form.spec
    const own = s.form.object === o
    const target = s.form.include.some((step) => step.target === o.name)
    const path = s.form.pathObjects.has(o.name)
    if (!own && !target && !path && !s.included.has(o.name)) continue
    // `purge` забирає право на пару, а не рядки: сховище може їх і не мати.
    if (path) loseCells(ctx, s)
    if (own) {
      if (!ctx.defects.has("purge-keeps-views")) {
        const any = ctx.defects.has("purge-marks-unrelated-views")
        if (spec.kind === "card" && (any || purged.has(spec.key)))
          s.purged = true
        if (spec.kind === "section" && (any || purged.has(spec.owner)))
          s.purged = true
      }
      s.owned = without(s.owned, dropped)
      if (
        spec.kind === "keys" ||
        spec.kind === "full" ||
        spec.kind === "window"
      ) {
        s.layout = s.layout.filter((key) => !dropped.has(key))
        s.layoutSet = new Set(s.layout)
        for (const key of dropped) forgetRow(s, key)
        if (s.window !== undefined) s.window = dropKeys(s.window, dropped)
      }
    }
    const included = s.included.get(o.name)
    if (included !== undefined)
      s.included.set(o.name, without(included, dropped))
    if (own && s.form.include.length > 0) releaseTargets(ctx, scope, s)
    s.targetState = derivedInputChanged(s.targetState, "affected")
    // Читання сторінок вікна в польоті могло нести рядки, яких на мить
    // `purge` у сховищі не було: їхню відповідь відкинуто, наступну
    // сторінку читає дія користувача чи край списку.
    if ((own || target) && s.window !== undefined) cancelPages(s)
    if ((own || target || path) && mayBringRows(ctx, s)) {
      // Наступне завантаження після purge — `mount` (спека ядра §5.3).
      s.targetState = startFlight(s.targetState, {
        kind: "load",
        cause: { reason: "mount" },
        supersede: true,
      })
    }
  }
}

// Запис відповіді приймача — лише через `Writer.apply`, після шлюзу епохи;
// поза цим модулем їх не викликає ніхто (`__tests__/writer-gate-guard.test.ts`).

/**
 * Patches keys with an owner (`client-data.md` «Сховища, власність рядка й версія», «Власник рядка»): a signal brings no new key in.
 * Returns the result of every `put` by its key.
 */
function patchRows(
  ctx: WriterContext,
  scope: Scope,
  o: ObjectState,
  rows: readonly ServerRow[],
  readEpoch: number,
  versionEpoch: string | null,
  lazyRead = false
): ReadonlyMap<Key, PutResult> {
  const results = new Map<Key, PutResult>()
  for (const row of rows) {
    if ((o.rows.get(row.key)?.owners ?? 0) === 0) continue
    // Епоха рядка — епоха відповіді, яку щойно прийняла сесія.
    const patch = {
      ...row,
      versionEpoch: effectiveEpoch(versionEpoch, row.versionEpoch),
    }
    results.set(row.key, ctx.ops.put(scope, o, patch, readEpoch, lazyRead))
  }
  return results
}

/** Keys the answer did not return become `removed` (`client-data.md` «Сховища, власність рядка й версія», «Відсутній рядок»). */
function removeKeys(
  ctx: WriterContext,
  scope: Scope,
  o: ObjectState,
  keys: readonly Key[],
  readEpoch: number
) {
  for (const key of keys) ctx.ops.remove(scope, o, key, readEpoch)
}

/** The writer of one `commit`: every method refuses once the commit ended. */
export function createWriter(ctx: WriterContext, scope: Scope): Writer {
  const { ops, rowViews } = ctx

  function hide(o: ObjectState, keys: readonly Key[]) {
    const hidden = o.rows.hideKeys(scope, keys)
    // Вигляд `section` ховає рядки ТЧ лише за позначкою шапки, а шапки в
    // сховищі може не бути (`disown`): збережені рядки ТЧ прибираємо самі
    // для кожного ключа, їх дочитує перечитування.
    for (const key of keys) ops.clearOwner(scope, o, key)
    for (const key of hidden) rowViews.touch(o.name, key)
    // ТЧ-підмножини сюди не входять: їх перечитує вигляд за правилом
    // свіжості (`sectionStale`) — на монтуванні, `preload` і після `commit`.
    if (hidden.length === 0) return
    const pending = ctx.hiddenKeys.get(o.name) ?? new Set<Key>()
    for (const key of hidden) pending.add(key)
    ctx.hiddenKeys.set(o.name, pending)
  }

  return {
    apply(object, answer, readEpoch, versionEpoch) {
      scope.assert()
      const o = ctx.objectOf(object)
      // Один шлюз на відповідь: і «рядка немає» без жодного рядка
      // проходить його, а відкинута відповідь не пише нічого й каже про це.
      // Шлюз бачить і епохи рядків: рядок пишеться з власною епохою, коли
      // параметр `null`, тож рядок покинутої епохи відкидає всю відповідь.
      const epochs = new Set<string | null>([versionEpoch])
      for (const row of answer.rows) epochs.add(row.versionEpoch ?? null)
      if (ctx.session.acceptEpochs(epochs, readEpoch) === "discard")
        return "discarded"
      const { rows, absent } = answer
      const results = patchRows(ctx, scope, o, rows, readEpoch, versionEpoch)
      removeKeys(ctx, scope, o, absent, readEpoch)
      return results
    },

    purge(object, target, options) {
      scope.assert()
      const o = ctx.objectOf(object)
      let dropped: Key[]
      let purged: Key[]
      // Власники, чиї рядки ТЧ прибрано, хоча їхня шапка доступна: вигляд ТЧ
      // не `purged`, а перечитує рядки (ревізія шапки змінюється нижче).
      let cleared: Key[] = []
      if ("keys" in target) {
        dropped = o.rows.purgeKeys(scope, target.keys)
        purged = [...target.keys]
      } else {
        // Пари ховає лише `purgeScope` (через `Epochs.buryPair`): власник ТЧ
        // з невідомим скоупом перевіряється за останнім похованням пари.
        dropped = o.rows.purgeScope(scope, target.scope)
        // Рядки ТЧ з невідомим скоупом прибираються на будь-якому purge
        // скоупу. Прибраним для своїх виглядів власник стає лише тоді, коли
        // шапки в сховищі немає (доступ не підтверджено); шапка в іншому
        // скоупі доступна — її картка й ТЧ не втрачають доступу хибно.
        const wiped = o.sections.purgeScope(scope, target.scope)
        const headerless = wiped.filter((key) => o.rows.get(key) === undefined)
        cleared = wiped.filter((key) => o.rows.get(key) !== undefined)
        purged = [...new Set([...dropped, ...headerless])]
      }
      // ТЧ записано зі скоупом шапки на мить запису: шапка, що відтоді
      // переїхала в прибраний скоуп, лишила б рядки ТЧ без `clearOwner`.
      // Ключ, що переїхав у прибраний скоуп після старту спроби, прибрано
      // за збереженим скоупом: його поля стираються за ключем.
      if ("keys" in target)
        for (const key of target.keys) ctx.journal.erase(o.name, key)
      else {
        ctx.journal.eraseScope(o.name, target.scope)
        for (const key of dropped) ctx.journal.erase(o.name, key)
      }
      for (const key of [...purged, ...cleared]) ops.clearOwner(scope, o, key)
      for (const key of [...dropped, ...cleared]) rowViews.touch(o.name, key)
      forget(ctx, scope, o, new Set(dropped), new Set(purged))
      ctx.invalidateTail(o)
      ctx.onPurge(o.name, target)
      // Прохід заміни знімка прав ховає пару надгробком і бар'єром: читання,
      // що стартували раніше, не принесуть її рядків, а відповіді для
      // дозволених пар чинні — повторювати їх не треба.
      if (options?.rights !== true)
        ctx.purges.set(o.name, (ctx.purges.get(o.name) ?? 0) + 1)
    },

    writeBack(object, rows, epoch, readEpoch, options) {
      scope.assert()
      const o = ctx.objectOf(object)
      const created = options?.created === true
      const skipped: Key[] = []
      for (const row of rows) {
        // Епоха рядка — епоха результату `run`, а не епоха читання; вона
        // непорожня, тож власна епоха рядка її не заміняє.
        const result = o.rows.writeBack(
          scope,
          { ...row, versionEpoch: effectiveEpoch(epoch, row.versionEpoch) },
          readEpoch,
          created
        )
        if (result === "skipped" || (created && result === "older"))
          skipped.push(row.key)
        else if (result === "written") rowViews.touch(o.name, row.key)
        else if (result === "inserted") {
          placeCreated(ctx, scope, o, row)
          // Позначка `stale-client` (`docs/architecture/client-data.md` «Звірка
          // сумісності й контракт сесії») ховала рядки, що були на її мить;
          // рядок власного створення, що осів після неї, ховає те саме правило:
          // слот у складі є, значень немає. Журнал рядок усе одно отримує —
          // запис на сервері підтверджено; `settled` — ні: його `rows` судить
          // слот.
          if (ctx.isStale(o.name)) hide(o, [row.key])
        }
      }
      return skipped
    },

    judgeOwn(object, key, values) {
      scope.assert()
      const o = ctx.objectOf(object)
      // Рядок, якого вже немає в сховищі чи значення якого сховано (чуже
      // видалення, права), судить не власний запис, а свій шлях.
      const e = o.rows.get(key)
      if (e === undefined || visibleRow(e) === undefined) return
      judgeOwnRow(ctx, scope, o, key, values)
    },

    hide(object, keys) {
      scope.assert()
      hide(ctx.objectOf(object), keys)
    },

    hideByHorizon(object, keys) {
      scope.assert()
      const o = ctx.objectOf(object)
      for (const key of o.rows.hideByHorizon(scope, keys))
        rowViews.touch(o.name, key)
    },

    markStale(object, keys, minVersion) {
      scope.assert()
      const o = ctx.objectOf(object)
      o.rows.markStale(scope, keys, minVersion)
      for (const key of keys) {
        if (o.rows.get(key) !== undefined) rowViews.touch(o.name, key)
      }
    },

    markViews(object, flags, view) {
      scope.assert()
      // За утриманою формою, а не за `spec`: пошук за `spec` компілював би
      // фільтр на кожен рядок сигналу.
      const targets = subsetsOf(ctx, ctx.objectOf(object)).filter(
        (s) => view === undefined || s.form === view.form
      )
      for (const s of targets) {
        if (flags.needsRefresh !== undefined)
          s.needsRefresh = flags.needsRefresh
        if (flags.unconfirmedSince !== undefined)
          requireConfirmation(s, flags.unconfirmedSince)
        if (flags.hasNewRows !== undefined) s.hasNewRows = flags.hasNewRows
        s.targetState = derivedInputChanged(s.targetState, "registry-flag")
      }
    },
  }
}

/**
 * Вставлений рядок власного створення стає першим у складі кожного живого
 * вигляду `full`/`window`, чий локальний фільтр його приймає (`client-write.md`, «`create`»); без
 * такого вигляду рядок у сховищі не лишається.
 */
function placeCreated(
  ctx: WriterContext,
  scope: Scope,
  o: ObjectState,
  row: ServerRow
) {
  const views = subsetsOf(ctx, o).filter(
    (s) =>
      (s.form.spec.kind === "full" || s.form.spec.kind === "window") &&
      s.form.test(row.values)
  )
  for (const s of views) placeFirst(ctx, scope, s, row)
  if (views.length === 0) o.rows.disown(scope, row.key)
  else ctx.rowViews.touch(o.name, row.key)
}

/**
 * Підтверджений власний запис (`update`, `markDeletion`) судить підтверджений
 * рядок ключа — по спорожнінні черги ключа, одним судом — фільтром кожного живого вигляду `full`/`window`, що тримає ключ
 * (`docs/architecture/client-data.md` «Стани рядка й правило стабільності»): рядок, якого фільтр не приймає, виходить зі складу без перечитування;
 * прийнятий лишається на місці, а чи місце ще його, судить знімок вигляду
 * (`subsets.ts::misplaced`). Це дія користувача, тож правило стабільності, що
 * береже від чужих і системних змін, на неї не поширюється. Зсуву сторінок
 * вікна за сортуванням немає: рядок лишається на місці з `needsRefresh`
 * («Суд власного запису — одна точка» там само).
 */
function judgeOwnRow(
  ctx: WriterContext,
  scope: Scope,
  o: ObjectState,
  rowKey: Key,
  values: Values
) {
  const gone = new Set([rowKey])
  for (const s of subsetsOf(ctx, o)) {
    if (s.form.spec.kind !== "full" && s.form.spec.kind !== "window") continue
    if (!s.layoutSet.has(rowKey)) continue
    if (s.form.test(values)) continue
    s.layout = s.layout.filter((key) => key !== rowKey)
    s.layoutSet = new Set(s.layout)
    if (s.window !== undefined) s.window = dropKeys(s.window, gone)
    forgetRow(s, rowKey)
    if (s.owned.has(rowKey)) {
      s.owned = without(s.owned, gone)
      ctx.ops.disown(scope, o, rowKey)
    }
    if (s.form.include.length > 0) releaseTargets(ctx, scope, s)
    s.targetState = derivedInputChanged(s.targetState, "affected")
  }
}

/**
 * Власне створення в складі вигляду (`client-data.md` «Стани рядка й правило стабільності», «Правило стабільності»): рядок стає
 * першим один раз — ключ, що вже в складі, місця не змінює. Вікно (і `full`
 * понад межу) тримає склад сторінками: ключ лягає на початок першої, без
 * нового покоління, тож перечитування сторінок у польоті лишається чинним.
 */
function placeFirst(
  ctx: WriterContext,
  scope: Scope,
  s: Subset,
  row: ServerRow
) {
  const { key } = row
  if (!s.owned.has(key)) {
    ctx.ops.own(scope, s.form.object, key)
    s.owned = new Set([...s.owned, key])
  }
  if (s.layoutSet.has(key)) return
  // Відповідь запису клітинок не несе: за порядком через посилання місце
  // невідоме, і прочитана клітинка попросить «оновити».
  recordPlacement(s, key, row)
  const window = s.window
  if (window === undefined) {
    s.layout = [key, ...s.layout]
    s.layoutSet = new Set(s.layout)
    return
  }
  const [first, ...rest] = window.pages
  const generation = window.generation + 1
  const pages =
    first === undefined
      ? [{ keys: [key], lower: { kind: "start" as const }, generation }]
      : [{ ...first, keys: [key, ...first.keys] }, ...rest]
  s.window = {
    ...window,
    pages,
    generation: first === undefined ? generation : window.generation,
  }
  s.layout = keysOfPages(pages)
  s.layoutSet = new Set(s.layout)
}

/** Active views of the object, visible first. */
export function activeViews(
  ctx: WriterContext,
  object: ObjectName
): ActiveView[] {
  const views = subsetsOf(ctx, ctx.objectOf(object)).map((s) => {
    const spec = s.form.spec
    const keys =
      spec.kind === "card"
        ? [spec.key]
        : spec.kind === "section"
          ? [spec.owner]
          : [...s.layout]
    return { spec, keys, visible: isVisible(s), form: s.form }
  })
  return [...views.filter((v) => v.visible), ...views.filter((v) => !v.visible)]
}

/** Sets the visibility of a held view; a form without a held subset is ignored. */
export function setVisible(
  ctx: WriterContext,
  spec: ViewSpec,
  visible: boolean
) {
  const s = ctx.registry.find(spec)
  if (s === undefined) return
  // Знімок показує непідтверджений склад залежно від видимості (`client-data.md` «Ціль і вимога»):
  // ревізію рухає перехід, лише коли ефективна видимість змінилась.
  s.targetState = changeVisibility(s.targetState, { visible })
}

// ------------------------------------------------------------ revalidate

// Дефект самотесту «системне перечитування міняє склад»: склад будується
// заново за значеннями, як у завантаження.
function rebuildLayout(ctx: WriterContext, s: Subset) {
  if (!ctx.defects.has("reread-changes-layout")) return
  const { form } = s
  const live = s.layout.flatMap((key) => {
    const e = form.object.rows.get(key)
    const values = e === undefined ? undefined : visibleRow(e)
    const place =
      values === undefined
        ? undefined
        : placeOf(form, values, ctx.registry.cellsOf(s, key))
    return place !== undefined && form.test(place) ? [{ key, place }] : []
  })
  const compare = form.compare
  if (compare !== undefined) live.sort((a, b) => compare(a.place, b.place))
  s.layout = live.map((r) => r.key)
  s.layoutSet = new Set(s.layout)
}

// Рядок перечитування поза складом — новий для вигляду (`hasNewRows`).
const isNew = (
  ctx: WriterContext,
  o: ObjectState,
  row: ServerRow,
  startEpoch: number
) =>
  ctx.session.verdict.newRowHint(
    o.name,
    row.key,
    scopeOf(o.entry, row.values),
    startEpoch
  )

// Вікна, чий прохід нічого не записав, бо purge прибрав їхню сторінку.
const pageDropped = new WeakSet<Subset>()

/**
 * Перечитування вигляду за правилом стабільності (`client-data.md` «Стани рядка й правило стабільності», «Правило стабільності»): `apply` пише лише
 * ключі складу на мить `commit`, зниклі — `removed` з епохою старту, ключі
 * поза складом лише ставлять `hasNewRows`.
 */
function applyKeys(
  ctx: WriterContext,
  s: Subset,
  requested: readonly Key[],
  rows: readonly ServerRow[],
  startEpoch: number,
  marksNew: boolean
): Write {
  const o = s.form.object
  return (scope) => {
    const got = new Set<Key>()
    let fresh = false
    for (const row of rows) {
      got.add(row.key)
      // Склад із фіксованими ключами бере оголошений ключ у власність, як у
      // завантаженні (`ownDeclaredKeys`); решта форм — лише власні.
      if (
        s.owned.has(row.key) ||
        (ownsDeclaredKeys(s) && s.form.keys.includes(row.key))
      )
        ctx.ops.put(scope, o, row, startEpoch, false)
      else if (isNew(ctx, o, row, startEpoch)) fresh = true
    }
    if (ownsDeclaredKeys(s)) {
      // Лише ключі, що їх відповідь принесла рядком; решта власності не рухається.
      const brought = rows
        .map((r) => r.key)
        .filter((k) => s.form.keys.includes(k) && !s.owned.has(k))
      if (brought.length > 0)
        ownDeclaredKeys(ctx.ops, scope, s, [...s.owned, ...brought])
    }
    for (const key of requested) {
      if (!got.has(key) && s.owned.has(key))
        ctx.ops.remove(scope, o, key, startEpoch)
    }
    if (fresh && marksNew) s.hasNewRows = true
    if (s.form.spec.kind === "keys") rebuildLayout(ctx, s)
  }
}

/** The `known` of a re-read by keys of the view's own rows (`client-data.md` «Швидкодія», «`known`»). */
const listKnown = (s: Subset) => (keys: readonly Key[]) =>
  s.form.object.rows.knownFor(keys, { owned: s.owned, form: "list" })

/**
 * The system re-read of the `include` targets of a view (`docs/architecture/client-data.md` «Швидкодія»): a `keys` part
 * per target, started in the same tick as the parts of the view, so both go in
 * one request. The keys are the ones the view holds plus the ones its
 * composition rows refer to now: a target the view never held a row for (the
 * snapshot of a hydration keeps none; a target the reader may not see) would
 * otherwise wait for the answer and cost a request of its own at every
 * re-read. `known` goes only for held rows. The view's own parts carry no
 * `include`: targets would come back whole every time.
 */
function readHeldTargets(
  ctx: BoundWriter,
  s: Subset,
  composition: readonly Key[]
): Promise<Included> {
  const o = s.form.object
  const referred = includeKeys(
    s.form.include,
    composition.flatMap((key) => {
      const e = o.rows.get(key)
      const values = e === undefined ? undefined : visibleRow(e)
      return values !== undefined && s.form.test(values) ? [values] : []
    })
  )
  const wanted = new Map<ObjectName, readonly Key[]>(
    s.form.include.map(({ target }) => [
      target,
      [
        ...new Set([
          ...(s.included.get(target) ?? []),
          ...(referred.get(target) ?? []),
        ]),
      ],
    ])
  )
  return readIncluded(
    ctx.source,
    s.form.include,
    wanted,
    ctx.limits.keysPerRequest,
    (name) => (keys) =>
      ctx.objectOf(name).rows.knownFor(keys, {
        owned: s.included.get(name) ?? new Set<Key>(),
        form: "list",
      })
  )
}

/**
 * The edge of the loaded range: the last of `keys` (in the order of the
 * composition) the server still has and whose server row stands in the place
 * the key was put to. Rows of a re-read after it lie past the range. An edge
 * the pages did not bring stands after every row they did.
 */
function loadedEdge(
  s: Subset,
  keys: readonly Key[],
  rowOf: (key: Key) => ServerRow | undefined,
  cells?: RowCells
): Key | undefined {
  // З кінця: власне створення й перший ключ сторінки `from` стоять на початку,
  // тож краєм стають, лише коли інших ключів немає.
  for (const key of [...keys].reverse()) {
    const by = s.placement.get(key)
    const row = rowOf(key)
    const place =
      row === undefined
        ? undefined
        : placeOf(s.form, row.values, cells?.get(row))
    // Рядок сервера, не видимі значення: зміну могло вже принести інше читання.
    if (
      by !== undefined &&
      isWholePlace(s, by) &&
      place !== undefined &&
      placeLeft(s.form, by, place) === undefined
    )
      return key
  }
  return undefined
}

async function readFullAgain(
  ctx: BoundWriter,
  s: Subset,
  startEpoch: number,
  token: GenerationToken,
  banners: boolean
): Promise<Write> {
  const { form } = s
  const o = form.object
  const { keysPerRequest } = ctx.limits
  const layout = s.layout
  const [fetched, held] = await Promise.all([
    fetchFullAgain(ctx, form, token, s),
    readHeldTargets(ctx, s, [...s.owned]),
  ])
  if (fetched === undefined) return () => {}
  const got = new Map(fetched.rows.map((r) => [r.key, r] as const))
  const composition = [...s.owned]
  // Ключ складу, якого немає у сторінках, не обов'язково зник: рядок міг
  // змінити поле сортування між читаннями сторінок і проскочити keyset.
  // Підтверджуємо за ключем; лише відсутній — `removed` (`client-data.md` «Сховища, власність рядка й версія», «Відсутній рядок»).
  const missing = composition.filter((k) => !got.has(k))
  if (missing.length > 0) {
    const rows = await readKeys(ctx.source, o.entry, missing, {
      keysPerRequest,
      known: listKnown(s),
    })
    for (const row of rows) got.set(row.key, row)
  }
  // Понад межу вікно тримає лише початок серверного порядку: нові — лише
  // рядки до краю завантаженого діапазону, решта — просто поза вікном.
  const order = new Map(fetched.rows.map((r, i) => [r.key, i] as const))
  let cut = fetched.rows.length
  if (fetched.over) {
    const edge = loadedEdge(s, layout, (key) => got.get(key))
    cut = edge === undefined ? -1 : (order.get(edge) ?? fetched.rows.length)
  }
  const wanted = includeKeys(
    form.include,
    composition.flatMap((key) => {
      const row = got.get(key)
      return row !== undefined && form.test(row.values) ? [row.values] : []
    })
  )
  // Цілі з відповіді, яких вигляд ще не тримав, — частиною наступного пакета.
  const included =
    form.include.length === 0
      ? undefined
      : await completeIncluded(
          ctx.source,
          form.include,
          wanted,
          held,
          keysPerRequest
        )
  return (scope) => {
    let fresh = false
    for (const row of got.values()) {
      if (s.owned.has(row.key)) {
        ctx.ops.put(scope, o, row, startEpoch, false)
        const e = o.rows.get(row.key)
        const values = e === undefined ? undefined : visibleRow(e)
        // Рядок у власності, але поза складом, увійшов у фільтр — новий.
        if (!s.layoutSet.has(row.key) && values !== undefined)
          fresh ||= form.test(values)
      } else if (
        (order.get(row.key) ?? Infinity) < cut &&
        isNew(ctx, o, row, startEpoch)
      )
        fresh ||= form.test(row.values)
    }
    for (const key of composition) {
      if (!got.has(key) && s.owned.has(key))
        ctx.ops.remove(scope, o, key, startEpoch)
    }
    // Цілі прочитано за складом на старті: склад змінило інше завантаження
    // (власник цілей — воно), тож застарілий список ключів їх би відібрав.
    const sameComposition =
      s.owned.size === composition.length &&
      composition.every((key) => s.owned.has(key))
    if (included !== undefined && sameComposition)
      applyIncluded(ctx, scope, s, included, startEpoch)
    // Банери ставить лише вид польоту, чия клітинка це каже (ядро даних
    // «Осідання»).
    if (banners && fresh) s.hasNewRows = true
    rebuildLayout(ctx, s)
  }
}

/** The window is still the one `start` was: the same chain and every its page. */
function hasPages(s: Subset, start: WindowState): boolean {
  const now = s.window
  if (now === undefined || now.chain !== start.chain) return false
  if (start.pages.length === 0) return now.pages.length === 0
  const alive = new Set(now.pages.map((page) => page.generation))
  return start.pages.every((page) => alive.has(page.generation))
}

/**
 * The system re-read of a window (`docs/architecture/client-data.md` «Швидкодія»): every
 * own page again by a keyset from its lower bound, all in one call of the
 * source, with the `known` of its own keys (`client-data.md` «Швидкодія», «Системне перечитування вікна й `full`»). The composition stays: a value goes to its place,
 * a key that is not in the pages of the answer is read by key — absent is
 * `removed`, present keeps its place — and a key the window
 * does not hold is only `hasNewRows`. The result is written only while the
 * window is in the same chain and every page keeps the generation it was
 * read with.
 */
async function readWindowAgain(
  ctx: BoundWriter,
  s: Subset,
  startEpoch: number,
  token: GenerationToken,
  banners: boolean
): Promise<Write> {
  const { form } = s
  const o = form.object
  const start = s.window!
  const read = startRead(s)
  const chain = start.chain
  // Вікно без сторінок (фільтр нічого не знайшов) теж читає початок порядку:
  // перший рядок там — новий.
  const pages: readonly Pick<WindowPage, "keys" | "lower" | "generation">[] =
    start.pages.length > 0
      ? start.pages
      : [{ keys: [], lower: { kind: "start" }, generation: 0 }]
  // Читання через посилання йдуть один по одному й коштують базі повного
  // сортування: решти не шлемо, щойно цю відповідь нікому писати — сторінки
  // змінились чи людина вже дивиться інший список.
  const isOwnOrder = form.foreign.size === 0
  if (!isOwnOrder)
    s.rereadRows = new Map(s.layout.map((key) => [key, rowNow(s, key)]))
  const wasVisible = isVisible(s)
  const going = ctx.session.childToken(
    () =>
      token.valid &&
      (isOwnOrder || (hasPages(s, start) && (!wasVisible || isVisible(s))))
  )
  const stopped: Write = () => void pageDropped.add(s)
  // Сторінка без межі (її забрала втрата права) читається слідом за попередньою;
  // попередньої немає — її рядки йдуть за ключем нижче, разом з тими, що вийшли зі
  // своїх сторінок.
  const bounded = pagesToRead(pages)
  const [answered, held] = await Promise.all([
    rereadPages(ctx.source, form, bounded, listKnown(s), going, form.pageSize),
    readHeldTargets(ctx, s, keysOfPages(start.pages)),
  ])
  if (answered === undefined) return stopped
  const cells = new Map(answered.cells)
  const got = new Map(
    answered.rows.flat().map((row) => [row.key, row] as const)
  )
  const composition = keysOfPages(start.pages)
  const missing = composition.filter((key) => !got.has(key))
  const reread =
    missing.length === 0
      ? []
      : await readKeys(ctx.source, o.entry, missing, {
          keysPerRequest: ctx.limits.keysPerRequest,
          known: listKnown(s),
          // Рядок, що вийшов зі своєї сторінки, найімовірніше й змінив чуже
          // поле: без клітинок він лишився б «на місці» за старим значенням.
          ...(isOwnOrder ? {} : { order: cellsOrder(s, cells) }),
        })
  const found = new Map(reread.map((row) => [row.key, row] as const))
  // Останню сторінку, коли край порядку ще не прочитано, читають із запасом
  // до розміру сторінки: рядки відповіді після краю лежать за завантаженим
  // діапазоном (сторінку скоротив purge) — вони не нові. Краю у відповіді
  // немає — нічого не за діапазоном. Порядок — серверний, клієнт не сортує.
  const beyond = new Set<Key>()
  const lastPage = start.pages.at(-1)
  if (lastPage !== undefined && !s.atEnd) {
    const edge = loadedEdge(
      s,
      lastPage.keys,
      (key) => got.get(key) ?? found.get(key),
      cells
    )
    // Кілька сторінок одним оператором, коли рядків поменшало, заходять за край
    // глибше, і не лише остання відповідь; власний порядок читає край одна.
    const ends = isOwnOrder ? answered.rows.slice(-1) : answered.rows
    for (const answer of ends) {
      const at = answer.findIndex((row) => row.key === edge)
      for (const row of at < 0 ? [] : answer.slice(at + 1)) beyond.add(row.key)
    }
  }
  const wanted = includeKeys(
    form.include,
    composition.flatMap((key) => {
      const row = got.get(key) ?? found.get(key)
      return row !== undefined && form.test(row.values) ? [row.values] : []
    })
  )
  const included =
    form.include.length === 0
      ? undefined
      : await completeIncluded(
          ctx.source,
          form.include,
          wanted,
          held,
          ctx.limits.keysPerRequest
        )
  return (scope) => {
    const now = s.window
    if (now === undefined) return
    if (!ctx.defects.has("page-without-generation")) {
      // Токен читання: той самий ланцюжок і те саме покоління кожної
      // сторінки; інакше відповідь нічого не пише.
      if (now.chain !== chain) return
      if (!hasPages(s, start)) {
        // Сторінку, що лишилась порожньою після purge, прибрано з тим самим
        // ланцюжком: прохід нічого не писав, тож його повторює `revalidateViews`.
        if (start.pages.length > 0) pageDropped.add(s)
        return
      }
    }
    let fresh = false
    const putShown = (row: ServerRow) =>
      putWithCells(ctx, scope, s, row, startEpoch, cells, read)
    for (const row of got.values()) {
      if (s.owned.has(row.key)) putShown(row)
      else if (!beyond.has(row.key) && isNew(ctx, o, row, startEpoch))
        fresh = true
    }
    for (const key of composition) {
      if (!s.owned.has(key) || got.has(key)) continue
      const row = found.get(key)
      if (row === undefined) {
        ctx.ops.remove(scope, o, key, startEpoch)
        continue
      }
      putShown(row)
    }
    if (included !== undefined)
      applyIncluded(ctx, scope, s, included, startEpoch, true)
    restorePlaces(s)
    if (banners && fresh) s.hasNewRows = true
    rebuildLayout(ctx, s)
  }
}

/** The order of a read by keys that brings the cells of the view into `cells`. */
const cellsOrder = (s: Subset, cells: Map<ServerRow, ReadCells>) => ({
  by: (s.form.spec as Extract<ViewSpec, { kind: "window" }>).orderBy!,
  take: (row: ServerRow, one: ReadCells) => void cells.set(row, one),
})

/** Writes a row of the composition and the cells that came beside it. */
function putWithCells(
  ctx: WriterContext,
  scope: Scope,
  s: Subset,
  row: ServerRow,
  readEpoch: number,
  cells: RowCells,
  read: number
) {
  const put = ctx.ops.put(scope, s.form.object, row, readEpoch, false)
  if (s.layoutSet.has(row.key))
    takeCells(s, row, put, cells.get(row), read, ctx.defects)
}

/**
 * The missing cells nobody else promised. A system re-read in flight brings the
 * cells of the rows as they were at its start; a row that changed since waits
 * for no such answer: a person who has just edited it would look at an empty cell
 * for as long as the whole list is read.
 */
const cellsToRead = (ctx: WriterContext, s: Subset): readonly Key[] => {
  const keys = ctx.registry.missingCells(s)
  return inFlight(s)
    ? keys.filter((key) => s.rereadRows.get(key) !== rowNow(s, key))
    : keys
}
const rowNow = (s: Subset, key: Key): string | undefined => {
  const e = s.form.object.rows.get(key)
  return e === undefined ? undefined : askedRow(e)
}

/**
 * The view has something to catch up with, and nobody else promised it: shown
 * rows whose cells are to be read, or a page that waited for them. A load of the
 * view in flight, a pause and the requirement «composition not confirmed» come
 * first: the whole read brings the cells too.
 */
const catchesUp = (ctx: WriterContext, s: Subset): boolean =>
  !ctx.defects.has("missing-cells-unread") &&
  s.form.foreign.size > 0 &&
  s.targetState.flight === undefined &&
  !inPause(s.targetState) &&
  (inFlight(s) || requirementHold(s) === "absent") &&
  (ctx.registry.hasPageToAsk(s) || cellsToRead(ctx, s).length > 0)

/** {@link catchesUp} of a view the tick may read. */
export const cellsDue = (ctx: WriterContext, s: Subset): boolean =>
  eligible(ctx, s, { visibleOnly: true }) &&
  !unavailable(s) &&
  catchesUp(ctx, s)

/**
 * Reads the missing cells of a view (`docs/architecture/client-data.md`
 * «Порядок за полем через посилання») for all its rows at once, and asks for
 * the pages that waited for a cursor. One flight per view. It proves rows, not
 * the view: a failed or a discarded answer leaves the view the requirement
 * «composition not confirmed», whose whole re-read has the pause.
 */
export function catchUp(ctx: WriterContext, s: Subset): void {
  if (ctx.registry.hasPageToAsk(s)) ctx.registry.askWaitingPages(s)
  const keys = cellsToRead(ctx, s)
  if (keys.length === 0) return
  const { session } = ctx
  const o = s.form.object
  const admitted = ctx.source.admit(
    { reason: "requirement", requirement: "row-unfinished" },
    { kind: "keys", object: o.name },
    "K5"
  )
  if (!isPermit(admitted)) return
  const number = startRead(s)
  s.cellsFlight = number
  for (const key of keys) s.cellsAsked.set(key, askedRow(o.rows.get(key)!))
  const flight = admitted.flight({
    kind: "keys",
    token: session.childToken(() => s.alive && s.cellsFlight === number),
  })
  const epoch = required(flight.epoch, "its start epoch")
  const settle = (entry: { read: GatedRead } | { failure: Failure }) => {
    settlePass<SettleEntry>(
      session,
      [{ flight, ...("failure" in entry ? { failure: entry.failure } : {}) }],
      {
        token: required(flight.token, "its token"),
        what: `cells ${o.name}`,
        refused: (error) => error instanceof ReadLimiterClosed,
        gate: () =>
          "read" in entry
            ? session.acceptEpochs(entry.read.epochs, epoch)
            : "apply",
        apply: (_entry, scope) => {
          if ("read" in entry) entry.read.write(scope)
        },
        applyFailed: (_entry, error) =>
          ctx.log({ kind: "listener-failed", error }),
        settleTarget: (settled, outcome, _evidence, failure) =>
          requireUnreadKeys([s], settled, outcome, failure, epoch),
        // Клітинка нова й тоді, коли рядок той самий.
        finish: () => {
          s.targetState = derivedInputChanged(s.targetState, "registry-flag")
        },
      }
    )
    if (s.cellsFlight === number) s.cellsFlight = undefined
  }
  void readGated(ctx, (c) => readCells(c, s, keys, epoch, number), flight).then(
    (read) => settle({ read }),
    (error: unknown) => settle({ failure: { error } })
  )
}

interface Failure {
  readonly error: unknown
}

async function readCells(
  ctx: BoundWriter,
  s: Subset,
  keys: readonly Key[],
  startEpoch: number,
  read: number
): Promise<Write> {
  const o = s.form.object
  const cells = new Map<ServerRow, ReadCells>()
  const rows = await readKeys(ctx.source, o.entry, keys, {
    keysPerRequest: ctx.limits.keysPerRequest,
    known: listKnown(s),
    order: cellsOrder(s, cells),
  })
  return (scope) => {
    const got = new Set(rows.map((row) => row.key))
    for (const row of rows)
      if (s.owned.has(row.key))
        putWithCells(ctx, scope, s, row, startEpoch, cells, read)
    for (const key of keys)
      if (!got.has(key) && s.owned.has(key))
        ctx.ops.remove(scope, o, key, startEpoch)
    restorePlaces(s)
  }
}

/**
 * Читання одного вигляду системним перечитуванням: відповідь і її епохи, без
 * брами й запису — їх судить прохід осідання (кроки 4 і 5). Стан читання
 * (епоха, токен) бере з польоту.
 */
function readAgain(
  ctx: WriterContext,
  s: Subset,
  flight: Flight
): Promise<GatedRead> {
  const startEpoch = required(flight.epoch, "its start epoch")
  const token = required(flight.token, "its token")
  const banners = rulesOf(flight).setsBanners
  return readGated(
    ctx,
    (c) => writeAgain(c, s, startEpoch, token, banners),
    flight
  )
}

async function writeAgain(
  ctx: BoundWriter,
  s: Subset,
  startEpoch: number,
  token: GenerationToken,
  banners: boolean
): Promise<Write> {
  const spec = s.form.spec
  const o = s.form.object
  const { keysPerRequest } = ctx.limits
  switch (spec.kind) {
    case "keys": {
      const rows = await readKeys(ctx.source, o.entry, s.form.keys, {
        keysPerRequest,
        known: listKnown(s),
      })
      return applyKeys(ctx, s, s.form.keys, rows, startEpoch, banners)
    }
    case "card": {
      // Шапка списочною формою; ліниві поля змонтованої картки дочитує
      // перевірка вигляду, коли версія рядка зросла (`client-data.md` «Сховища, власність рядка й версія», «Часткове злиття»).
      // Картка не має дії «показати нові»: `hasNewRows` їй не ставимо.
      const [rows, held] = await Promise.all([
        readKeys(ctx.source, o.entry, [spec.key], {
          keysPerRequest,
          known: listKnown(s),
        }),
        readHeldTargets(ctx, s, [spec.key]),
      ])
      const write = applyKeys(ctx, s, [spec.key], rows, startEpoch, false)
      if (s.form.include.length === 0) return write
      const row = rows.find((r) => r.key === spec.key)
      const included = await completeIncluded(
        ctx.source,
        s.form.include,
        includeKeys(s.form.include, row === undefined ? [] : [row.values]),
        held,
        keysPerRequest
      )
      return (scope) => {
        write(scope)
        // Рядок, чий `put` відхилено, лишається `removed` або не посаджений
        // зовсім (надгробок ключа без запису): його цілей не беремо.
        const alive = seated(o.rows.get(spec.key))
        applyIncluded(
          ctx,
          scope,
          s,
          aliveIncluded(
            included,
            includeKeys(
              s.form.include,
              alive && row !== undefined ? [row.values] : []
            )
          ),
          startEpoch
        )
      }
    }
    case "section":
      return readFormWrite(ctx, s, startEpoch, token)
    case "full":
      return readFullAgain(ctx, s, startEpoch, token, banners)
    case "window":
      return readWindowAgain(ctx, s, startEpoch, token, banners)
  }
}

/**
 * The system re-read of the object's views (`realtime.md` «Обробка пачки об'єкта»), in two phases (`client-data.md` «Життєвий цикл», «Двофазне застосування»):
 * every read first — through the shared limiter — then one `commit` applying
 * every result to the composition at commit time. A failed read sets its
 * view to `error` and stops no other view. Views that never loaded are skipped. A purge of the object (or of an `include`
 * target) after the start drops the results and re-runs the re-read of those
 * views with a new start epoch, composition kept; a view whose own load was
 * invalidated by the purge is refreshed by that load instead (П12).
 */
export async function revalidate(
  ctx: WriterContext,
  object: ObjectName,
  options: RevalidateOptions
): Promise<void> {
  const o = ctx.objectOf(object)
  // Закриття судить шлюз (спека ядра §5.3, `closed` — токен сесії недійсний): закрита
  // сесія відмовляє кожному вигляду, і прохід порожній.
  const reads = admitViews(
    ctx,
    revalidateTargets(ctx, object, options),
    options.why
  )
  if (options.minAgeMs !== undefined || options.aheadMs !== undefined) {
    // Такт і звірка вигляд у польоті не беруть (`client-data.md` «Життєвий цикл», «Single-flight»).
    await revalidateViews(
      ctx,
      o,
      reads.filter(
        ([s]) =>
          !inFlight(s) &&
          (!unavailable(s) || ctx.defects.has("scheduler-reads-unavailable"))
      )
    )
    return
  }
  await singleFlight(ctx, o, reads, options).done
}

/** The views `revalidate` of the object takes with these options. */
export function revalidateTargets(
  ctx: WriterContext,
  object: ObjectName,
  options: Eligibility
): Subset[] {
  // Вигляд без жодного завантаження складу не має: його перше читання —
  // завантаження, а не системне перечитування. ТЧ — лише змонтовані.
  return subsetsOf(ctx, ctx.objectOf(object)).filter((s) =>
    eligible(ctx, s, options)
  )
}

/**
 * The explicit-call path over a given view set (`client-data.md` «Життєвий цикл», «Single-flight»): a view
 * not in flight is read once now, a view in flight gets the one shared tail.
 * `started` is the number of views read now.
 */
export function singleFlight(
  ctx: WriterContext,
  o: ObjectState,
  reads: readonly Read[],
  options: RevalidateOptions
): { started: number; done: Promise<void> } {
  // Явний виклик: вигляд у польоті отримує один хвіст — ще один прохід після
  // осідання з новою епохою старту; наступні виклики чекають той самий хвіст.
  // Дозвіл вигляду в польоті не використовується: хвіст питає шлюз сам (R15).
  const tails = reads
    .map(([s]) => s)
    .filter(inFlight)
    .map((s) => {
      // Хвіст, що вже чекає, бере суму викликів: `visibleOnly: false` перемагає,
      // `alsoViews` об'єднуються (інакше пізній виклик міг би загубитися).
      const pending = tailOptions.get(s)
      tailOptions.set(
        s,
        pending === undefined ? options : mergeOptions(pending, options)
      )
      if (s.targetState.rereadTail === undefined) {
        const tail = tailPass(ctx, o, s, options.why)
        s.targetState = slotChanged(s.targetState, { kind: "tail", tail })
      }
      return s.targetState.rereadTail!
    })
  const fresh = reads.filter(([s]) => !inFlight(s))
  return {
    started: fresh.length,
    done: Promise.all([revalidateViews(ctx, o, fresh), ...tails]).then(
      () => undefined
    ),
  }
}

type Eligibility = {
  visibleOnly: boolean
  minAgeMs?: number
  /**
   * The interval tick: the views whose own deadline ({@link dueOf}) comes within
   * this time. Not an age: the interval of a view may be longer than the usual.
   */
  aheadMs?: number
  /** Views the hydration brought: read although nobody is subscribed yet. */
  alsoViews?: ReadonlySet<Subset>
}

type RevalidateOptions = Eligibility & {
  /** The row of the inventory (Додаток Б) this system re-read comes from. */
  why: ReadWhy
}

/**
 * The session ran out of the discard limit (`docs/architecture/client-data.md` «Сховища, власність рядка й
 * версія», «Епоха версій»): every answer to
 * the view is discarded until a new session, so a read would only burn
 * requests without a pause.
 */
const unavailable = (s: Subset) =>
  s.status === "error" && s.error === EPOCH_UNAVAILABLE

/** The own load or a system re-read of the view is in flight. */
const inFlight = (s: Subset) => targetInFlight(s.targetState)

/**
 * Інтервал вигляду. Список у порядку через посилання чекає стільки звичайних,
 * скільки важких операторів коштує його перечитування: тоді база платить за
 * нього не більше одного на інтервал, хоч скільки сторінок прогорнуто.
 */
const intervalOf = (ctx: WriterContext, s: Subset): number =>
  ctx.limits.revalidateIntervalMs * rereadCost(s.form, s.window)

// Строк вигляду; дефект самотесту «без паузи» не бачить збоїв вигляду.
// Вимога чекає сторінки, що летить, — чекає й інтервал: його читання теж зняло б
// вимогу. Без вимоги сторінка інтервалу не тримає.
const dueOf = (
  ctx: WriterContext,
  s: Subset,
  ageMs: number = intervalOf(ctx, s)
) =>
  requirementHold(s) === "page-in-flight"
    ? Number.POSITIVE_INFINITY
    : viewDueAt(
        s.targetState,
        ctx.limits.revalidateIntervalMs,
        ageMs,
        ctx.defects.has("scheduler-no-pause")
      )

/** Whether the system may re-read the view at all, whoever asks for it. */
const isRereadable = (s: Subset): boolean =>
  s.alive && !s.purged && s.loaded && !waitsForPerson(s)

function eligible(ctx: WriterContext, s: Subset, options: Eligibility) {
  const ageMs =
    options.aheadMs === undefined
      ? options.minAgeMs
      : intervalOf(ctx, s) - options.aheadMs
  return (
    isRereadable(s) &&
    (!options.visibleOnly ||
      isVisible(s) ||
      options.alsoViews?.has(s) === true) &&
    // Відмітка свіжості й пауза після збою: строк вигляду (`client-data.md` «Стан цілі», «Строк вигляду»); вигляд без
    // відмітки строку не має — його читає звірка гідратації.
    (ageMs === undefined ||
      ctx.defects.has("min-age-ignored") ||
      (ctx.defects.has("min-age-ignored-sections") &&
        s.form.spec.kind === "section") ||
      (s.targetState.refreshedAt !== undefined &&
      ctx.defects.has("min-age-all-young")
        ? false
        : ctx.now() >= dueOf(ctx, s, ageMs))) &&
    (s.form.spec.kind !== "section" ||
      s.listeners.size > 0 ||
      options.alsoViews?.has(s) === true)
  )
}

/**
 * A view whose first load failed and stands idle (row 18): no row, so it is
 * not {@link eligible} for `revalidate` — its read is a load, not a re-read.
 * The failure pause (`viewDue`) is its only due time.
 */
const failedFirstLoad = (s: Subset) =>
  s.alive &&
  !s.purged &&
  !s.loaded &&
  s.status === "error" &&
  !waitsForPerson(s) &&
  s.targetState.failures > 0 &&
  s.targetState.flight === undefined

/**
 * The failed first loads whose pause ended: the tick loads them again
 * without a user action (row 18). The gate judges the read itself (M7).
 */
export function dueFirstLoads(
  ctx: WriterContext,
  object: ObjectName
): Subset[] {
  return [...ctx.registry.subsets()].filter((s) => {
    if (s.form.object.name !== object || !failedFirstLoad(s)) return false
    const at = viewDue(ctx, s)
    return at !== undefined && ctx.now() >= at
  })
}

/**
 * The earliest due time of the object's views the interval tick would read
 * (`docs/architecture/client-data.md` «Стан цілі»): visible, loaded, not in flight, not out of the discard
 * limit. A due time of «now» is a standing requirement, which the tick reads by
 * itself ({@link requirementDue}, R13); a later one is the filter `revalidate`
 * applies with `aheadMs`. So the timer never fires for a view the tick then skips.
 */
export function nextViewDue(
  ctx: WriterContext,
  object: ObjectName
): number | undefined {
  let due: number | undefined
  for (const s of subsetsOf(ctx, ctx.objectOf(object))) {
    const at = viewDue(ctx, s)
    if (at !== undefined && (due === undefined || at < due)) due = at
  }
  return due
}

/**
 * The due time of one view by the filter of {@link nextViewDue} (the tick
 * reads it then); `undefined` — the tick does not read it.
 */
export function viewDue(ctx: WriterContext, s: Subset): number | undefined {
  if (failedFirstLoad(s)) {
    // Рядок 18: перше завантаження, що збійнуло, повторює той самий строк
    // паузи збоїв, що й перечитування; межа відкинутих пауз не знімає.
    return isVisible(s) && !unavailable(s) ? dueOf(ctx, s) : undefined
  }
  if (
    !eligible(ctx, s, { visibleOnly: true }) ||
    (unavailable(s) && !ctx.defects.has("scheduler-reads-unavailable"))
  )
    return undefined
  // Клітинки — ще до суду польоту: вони не чекають кінця перечитування.
  if (catchesUp(ctx, s)) return ctx.now()
  if (inFlight(s)) return undefined
  // Вимога складу, якої ніхто не обіцяв прочитати, має строк «зараз».
  if (requirementPending(s)) return ctx.now()
  const at = dueOf(ctx, s)
  // Вигляд, що ще не читався чи чия вимога чекає сторінки, строку не має.
  return Number.isFinite(at) ? at : undefined
}

/**
 * The due time of a result view: visible, not in flight, not out of the
 * discard limit; a failure waits for its pause, with rows on the screen or
 * without. `ageMs` — as `minAgeMs` of `revalidate`.
 */
export function resultDue(
  ctx: WriterContext,
  s: ResultView,
  ageMs?: number
): number | undefined {
  if (
    !s.alive ||
    !targetVisible(s.targetState) ||
    targetInFlight(s.targetState) ||
    (s.status === "error" && s.error === EPOCH_UNAVAILABLE)
  )
    return undefined
  if (requirementPending(s)) return ctx.now()
  const at = viewDueAt(s.targetState, ctx.limits.revalidateIntervalMs, ageMs)
  return Number.isFinite(at) ? at : undefined
}

/** Whether the tick reads the composition requirement of the view now. */
export const requirementDue = (ctx: WriterContext, s: Subset): boolean =>
  requirementPending(s) && (viewDue(ctx, s) ?? Infinity) <= ctx.now()

/**
 * Test-only (`inspectCore().sync()`): the cause of the `revalidate` tail
 * waiting over the view, if any.
 */
export const tailCause = (s: Subset): ReadWhy | undefined =>
  tailOptions.get(s)?.why

/** The options of the tail waiting over a view: the sum of the calls that joined it. */
const tailOptions = new WeakMap<Subset, RevalidateOptions>()

function mergeOptions(
  a: RevalidateOptions,
  b: RevalidateOptions
): RevalidateOptions {
  const also = new Set([...(a.alsoViews ?? []), ...(b.alsoViews ?? [])])
  return {
    visibleOnly: a.visibleOnly && b.visibleOnly,
    // Хвіст, що зливає кілька викликів, лишає причину першого.
    why: a.why,
    ...(also.size === 0 ? {} : { alsoViews: also }),
  }
}

/**
 * Whether the interval tick reads a view of the object: the same filter
 * `revalidate` applies with `aheadMs`.
 */
export function hasDueViews(
  ctx: WriterContext,
  object: ObjectName,
  aheadMs?: number
): boolean {
  return subsetsOf(ctx, ctx.objectOf(object)).some(
    (s) =>
      eligible(
        ctx,
        s,
        aheadMs === undefined
          ? { visibleOnly: true }
          : { visibleOnly: true, aheadMs }
      ) &&
      !inFlight(s) &&
      !unavailable(s)
  )
}

/**
 * Вигляд читає: політ чи його черга. Перевірка шапки
 * в черзі (`queueCheck`) — продовження завантаження: вона може стартувати нове
 * читання вже після того, як осідання розбудило очікувачів, і той, хто
 * прокинувся між ними, пропустив би його (#312). Тому вона рахується польотом,
 * а сама будить очікувачів, коли нового читання не почала. Закриття й звільнення
 * гасять `alive` і будять очікувачів: окремої перевірки закриття цикл не має.
 */
export const isBusy = (s: Subset): boolean =>
  (inFlight(s) || s.checkQueued) && s.alive && !s.purged

/** Чекає, доки вигляд нічого не читає ({@link isBusy}). */
export async function whenIdle(s: Subset): Promise<void> {
  while (isBusy(s)) {
    await new Promise<void>((resolve) => {
      if (s.targetState.flight !== undefined || !inFlight(s))
        s.waiters.push(resolve)
      else
        s.targetState = slotChanged(s.targetState, {
          kind: "waiter",
          waiter: resolve,
        })
    })
  }
}

/**
 * The tail of an explicit `revalidate` over a view in flight: waits until the
 * load and the system re-reads of the view settle, then re-reads it once with
 * a new start epoch, composition kept.
 */
async function tailPass(
  ctx: WriterContext,
  o: ObjectState,
  s: Subset,
  why: ReadWhy
): Promise<void> {
  try {
    await whenIdle(s)
  } finally {
    s.targetState = slotChanged(s.targetState, {
      kind: "tail",
      tail: undefined,
    })
  }
  const options = tailOptions.get(s) ?? { visibleOnly: false, why }
  tailOptions.delete(s)
  // Позначка вигляду `EPOCH_UNAVAILABLE` — стан відмови цілі, не межа сесії:
  // за межею хвіст відмовляє шлюз (R15), а стан вигляду дав політ, що осів.
  if (ctx.defects.has("revalidate-no-tail")) return
  if (unavailable(s) || !eligible(ctx, s, options)) {
    // Хвіст був обіцянкою вимоги (`promisedFrom`) і знятий без читання та
    // без `commit`: план, складений при осіданні польоту, ще бачив обіцянку.
    // Це точка осідання, як пропущена відповідь: вимогу, яку тепер ніхто не
    // прочитає, читає те саме правило.
    ctx.readRequirement(s)
    return
  }
  // Хвіст — читання, яке поставив виклик `options.why`, під кодом R15; його
  // `closed` судить шлюз у мить старту.
  await revalidateViews(
    ctx,
    o,
    admitViews(ctx, [s], { ...options.why, site: "R15" })
  )
}

/**
 * The system re-read of one view over rows that only the hydration wrote, at
 * the moment it becomes visible (`client-data.md` «SSR-гідратація»). A section is read
 * only while mounted, like in `revalidate`.
 */
export async function revalidateHydrated(
  ctx: WriterContext,
  s: Subset,
  why: ReadWhy
): Promise<void> {
  const reads = admitViews(ctx, [s], why)
  if (reads.length === 0) return
  if (!isRereadable(s) || s.targetState.flight !== undefined) return
  if (s.form.spec.kind === "section" && s.listeners.size === 0) return
  await revalidateViews(ctx, s.form.object, reads)
}

/**
 * The re-read of every view that holds one of the hidden keys (by object),
 * as an owned row or an `include` target, invisible views included, once
 * however many hidden objects it holds: the
 * values return only with a read that started after the `hide`. A failed
 * read leaves them hidden. A view of another object that includes the
 * object is re-read as its own object's view. A tabular section holds the
 * header of its owner (row 22), so it is re-read here like any holder, unless
 * the check of the view already reads it for a requirement.
 */
export async function revalidateHolders(
  ctx: WriterContext,
  hidden: ReadonlyMap<ObjectName, ReadonlySet<Key>>,
  why: ReadWhy
): Promise<void> {
  const groups = new Map<ObjectState, Read[]>()
  for (const s of ctx.registry.subsets()) {
    if (!isRereadable(s)) continue
    // ТЧ, чию вимогу шапки вже читає перевірка вигляду (`check`), другим
    // читанням не перечитуємо (рядок 22: обмінів на `hide` стільки ж, як на `main`).
    if (s.form.spec.kind === "section" && ctx.registry.readsByCheck(s)) continue
    if (![...hidden].some(([object, keys]) => holdsKeys(s, object, keys)))
      continue
    // Закриття судить шлюз: відмовлений вигляд у прохід не йде.
    const read = admitViews(ctx, [s], why)
    if (read.length === 0) continue
    const group = groups.get(s.form.object) ?? []
    group.push(...read)
    groups.set(s.form.object, group)
  }
  await Promise.all(
    [...groups].map(([o, reads]) => revalidateViews(ctx, o, reads))
  )
}

/**
 * A view with the permit of the gate it is read under (sync kernel spec §5.3): no view of a
 * pass without one. The permit issues the flight in {@link revalidateViews},
 * synchronously after the decision; it is never kept.
 */
export type Read = readonly [Subset, Permit]

/** The gate's answer for each view; a view refused or deferred is left out. */
export function admitViews(
  ctx: Pick<WriterContext, "source">,
  views: readonly Subset[],
  why: ReadWhy
): Read[] {
  const { site, ...cause } = why
  const out: Read[] = []
  for (const s of views) {
    const admitted = ctx.source.admit(cause, viewTarget(s), site)
    if (isPermit(admitted)) out.push([s, admitted])
  }
  return out
}

const viewTarget = (s: Subset) =>
  ({ kind: "view", object: s.form.object.name, id: s.targetId }) as const

/**
 * Осідання одного вигляду системного перечитування: політ, відповідь і те, що
 * прохід віддає шляху. `verdict` — результат області запису (повтор і
 * відкинута відповідь), а не стан читання: його ухвалюють гачки в мить запису.
 */
interface RereadEntry extends SettleEntry {
  readonly s: Subset
  readonly number: number
  readonly read?: GatedRead
  /** Звіт запису кроку 5 для кроку 7. */
  readonly report?: WriteReport
  readonly verdict: { again?: ReadWhy; discarded: boolean }
}

/**
 * Повтор тим самим системним шляхом: рядок інвентаря — за кодом повтору, а
 * причина `retry` — з клітинки виду польоту.
 */
const repeatOf = (flight: Flight, site: "R16" | "R17" | "R18") =>
  rulesOf(flight).reasons.includes("retry")
    ? ({ reason: "retry", site } as const)
    : undefined

/**
 * One two-phase pass over `reads`; views dropped by a purge get another
 * pass. The views of one pass may come from different rows only in the
 * repeats below.
 */
export async function revalidateViews(
  ctx: WriterContext,
  o: ObjectState,
  reads: readonly Read[]
): Promise<void> {
  const targets = reads.map(([s]) => s)
  const { session } = ctx
  // `closed` кожного вигляду вже судив шлюз: прохід бере лише дозволені.
  if (targets.length === 0) return
  // Лише лічильник `rereadEpochs` (обіцянка вимозі): його запис мусить
  // передувати подіям спроби, а політ ще не видано — спроба дає йому номер.
  const promised = session.epochs.now()
  // Відмітки purge на старті: один знімок на прохід, кожен політ несе його.
  const purgeBarrier = new Map(ctx.purges)
  const attemptTarget = (s: Subset) =>
    ({ kind: "view", object: o.name, id: s.targetId }) as const
  const numbers = new Map<Subset, number>()
  for (const [s, { why }] of reads) {
    s.rereads++
    {
      const { site, ...cause } = why
      void site
      // Старт перечитування відкладеної перевірки шапки не споживає (як `main`).
      s.targetState = startFlight(s.targetState, {
        kind: "reread",
        epoch: promised,
        cause,
      })
    }
    numbers.set(s, ctx.attempts.start("reread", attemptTarget(s), why))
  }
  const token = session.token()
  const purgedSince = (name: ObjectName) =>
    (ctx.purges.get(name) ?? 0) !== (purgeBarrier.get(name) ?? 0)
  const isPurged = (s: Subset) =>
    purgedSince(o.name) ||
    s.form.include.some((step) => purgedSince(step.target))
  const isOutrun = (s: Subset, atStart: LoadsAtStart) =>
    atStart.gen !== s.targetState.gen || atStart.flight !== s.targetState.flight
  const answers = await Promise.all(
    reads.map(([s, permit]) => {
      const number = numbers.get(s)!
      const loadsAtStart = {
        gen: s.targetState.gen,
        flight: s.targetState.flight,
      }
      // Завантаження, що стартувало чи завершилось після старту, свіжіше за це
      // перечитування: воно вже оновило склад і цілі `include` (так само, як
      // purge відкидає відповіді).
      const flight = permit.flight({
        attempt: number,
        caller: s,
        kind: "reread",
        // Читання з кількох запитів судить його між ними: відповідь, яку прохід
        // нижче все одно відкине, решти запитів не шле.
        token: session.childToken(
          () =>
            s.alive && !s.purged && !isOutrun(s, loadsAtStart) && !isPurged(s)
        ),
        purgeBarrier,
        loadsAtStart,
      })
      return readAgain(ctx, s, flight).then(
        (read): RereadEntry => ({
          flight,
          s,
          number,
          read,
          verdict: { discarded: false },
          report: {},
        }),
        (error: unknown): RereadEntry => ({
          flight,
          s,
          number,
          failure: { error },
          verdict: { discarded: false },
        })
      )
    })
  )
  for (const s of targets) {
    s.targetState = slotChanged(s.targetState, {
      kind: "reread-ended",
      epoch: promised,
    })
  }
  const entryOf = new Map(answers.map((e) => [e.flight, e] as const))
  settlePass<RereadEntry, SettleDetail>(session, answers, {
    token,
    what: `revalidate ${o.name}`,
    // Закритий обмежувач — сесію закрито: писати нікуди.
    refused: (error) => error instanceof ReadLimiterClosed,
    failureDetail: failureOf,
    // Порядок `main`: спершу витіснені власним завантаженням, далі бар'єр
    // purge, потім збій.
    invalid: ({ s, flight }) => {
      if (!s.alive) return "evicted"
      if (s.purged) return "after-purge"
      if (isOutrun(s, required(flight.loadsAtStart, "its loads at start")))
        return "evicted"
      return undefined
    },
    // purge після старту: відповідь могла нести рядки й рядки ТЧ, яких на мить
    // purge у сховищі не було (рядок у сховищі ще в старому скоупі). Відкидаємо
    // й перечитуємо тим самим системним шляхом: склад і порядок змінює лише
    // сам purge (`client-data.md` «Стани рядка й правило стабільності», «Правило стабільності»), а не перечитування.
    barrier: (entry) => {
      const { s, flight } = entry
      if (!isPurged(s)) return false
      entry.verdict.again = repeatOf(flight, "R16")
      return true
    },
    gate: ({ read, flight }) =>
      session.acceptEpochs(
        required(read, "its answer").epochs,
        required(flight.epoch, "its start epoch")
      ) === "discard"
        ? "discard"
        : "apply",
    // Відкинута відповідь: перечитування з паузою, а після межі відкинутих
    // поспіль — `command.unavailable`. Вимога має епоху старту цього читання:
    // старше читання, що ще летить, її не доводить.
    discarded: ({ s, flight, verdict }) => {
      requireConfirmation(s, required(flight.epoch, "its start epoch"))
      if (session.versions.unavailable()) {
        failView(s, EPOCH_UNAVAILABLE, "view")
      } else verdict.discarded = true
    },
    apply: (e, scope) => required(e.read, "its answer").write(scope, e.report),
    applyFailed: (_e, error) => ctx.log({ kind: "listener-failed", error }),
    // Сторінку вікна скинув purge: прохід нічого не писав, тож повтор R17;
    // строк і доказ не рухаються, збої не скидаються, вимога не знімається.
    // Список у порядку через посилання, на який уже не дивляться, дочитає
    // вимога, коли його покажуть.
    dropped: (entry) => {
      const { s, flight } = entry
      if (!pageDropped.delete(s)) return false
      if (s.form.foreign.size > 0 && !isVisible(s))
        requireConfirmation(s, required(flight.epoch, "its start epoch"))
      else entry.verdict.again = repeatOf(flight, "R17")
      return true
    },
    settleTarget: (flight, outcome, _evidence, failure) => {
      const entry = entryOf.get(flight)!
      // Збій читання за вимогою лишає вимогу: старше читання, що ще летить,
      // зняло б паузу збоїв, а того, по що йшло це, не принесло б (сховане
      // значення). Збій інтервалу доказу не відбирає.
      if (outcome === "failed" && flight.reason === "requirement")
        requireConfirmation(entry.s, required(flight.epoch, "its start epoch"))
      // Повтор R18: вимога, що лишилась, бо прохід стартував раніше за e, і яку
      // ніхто інший не прочитає; на прихованій вкладці його відкладає шлюз.
      const again = settleTarget(entry.s, flight, outcome, failure, {
        ...(entry.report === undefined ? {} : { report: entry.report }),
        ...(outcome === "applied"
          ? { covered: ctx.registry.covered(entry.s) }
          : {}),
      })
      if (outcome === "applied" && again)
        entry.verdict.again = repeatOf(flight, "R18")
      // Мутація самотесту: збій повторюється без паузи й без кінця.
      if (outcome === "failed" && ctx.defects.has("failure-repeats-at-once"))
        entry.verdict.again = repeatOf(flight, "R16")
    },
    sweep: (scope) => ctx.ops.sweep(scope),
    // Вигляд, що дійшов до відповіді, перемальовується: ревізію рухає
    // область запису для кожного, хто пройшов кроки 1–2.
    finish: ({ s }) => {
      s.targetState = derivedInputChanged(s.targetState, "registry-flag")
    },
    settled: (e, outcome, detail) =>
      ctx.attempts.settle(
        e.number,
        "reread",
        attemptTarget(e.s),
        outcome,
        detail
      ),
  })
  // Прохід осів: хвіст явного `revalidate` може стартувати.
  for (const s of targets) {
    if (s.targetState.rereadEpochs.length === 0) {
      const waiters = s.targetState.rereadWaiters
      s.targetState = slotChanged(s.targetState, {
        kind: "waiter",
        waiter: undefined,
      })
      for (const resolve of waiters) resolve()
    }
  }
  const discarded = answers.filter((e) => e.verdict.discarded)
  // Цей прохід вичерпав межу (лічильник рухається після commit): повтору
  // не буде, відкинуті вигляди — `command.unavailable`. Наслідок осідання за
  // межею: «помилка чи пауза», не допуск.
  if (discarded.length > 0 && ctx.source.settledPastBound()) {
    session.commit(
      () => {
        for (const { s } of discarded) {
          if (!s.alive || s.purged) continue
          failView(s, EPOCH_UNAVAILABLE, "view")
          s.targetState = derivedInputChanged(s.targetState, "registry-flag")
        }
      },
      token,
      `revalidate ${o.name}`
    )
  } else if (
    discarded.length > 0 &&
    rulesOf(discarded[0]!.flight).discardedAnswer === "pause-then-deadline"
  ) {
    const pause =
      DISCARD_PAUSE_MS * 2 ** Math.max(0, session.versions.discards() - 1)
    // Не чекаємо паузи: `revalidate` завершується, а кінець паузи — строк
    // вигляду для такту (перепланування вже замовив flush цього осідання).
    // Паузу ставить лише останнє читання вигляду: інше, що летить, ще може
    // його підтвердити.
    for (const { s } of discarded)
      if (!inFlight(s))
        s.targetState = slotChanged(s.targetState, {
          kind: "paused",
          retryAt: ctx.now() + pause,
        })
  }
  // Дефект самотесту «системне перечитування через завантаження».
  if (ctx.defects.has("system-reread-via-load")) {
    for (const [s, { why }] of reads) {
      if (s.alive && !s.purged) ctx.registry.load(s, why)
    }
  }
  // Вигляд із власним завантаженням у польоті (П12: його перезапускає purge)
  // оновить те завантаження; решта — новий прохід з новою епохою старту.
  // Повтор (R16, R17, R18) питає шлюз у мить старту.
  await revalidateViews(
    ctx,
    o,
    answers
      .filter(
        ({ s, verdict }) =>
          verdict.again !== undefined &&
          isRereadable(s) &&
          s.targetState.flight === undefined
      )
      .flatMap(({ s, verdict }) => admitViews(ctx, [s], verdict.again!))
  )
}

/**
 * The re-read of one key after an own write (`docs/architecture/client-write.md` «Спроба й write-back»): by key through `readKeys` — the list form, or
 * the card form with lazy columns for a lazy-field edit — never a re-read of
 * the views that hold it. The answer passes the same epoch gate as
 * `Writer.apply` and is written with its start epoch only into slots with an
 * owner (`hidden` and tombstones hold); an absent key becomes `removed`.
 * `onCommit` runs once inside that `commit`; on a failure, a discarded answer
 * or after {@link REREAD_TIMEOUT_MS}, in a `commit` of its own — and so does
 * a re-read the gate refuses (`discard-bound` — `discarded`, any other
 * condition — `failed`), so its requester always settles. An answer
 * after the limit is still written. On a failure `unconfirmed` — the version
 * and epoch of an own write the store did not take — marks the key `stale`
 * (`client-write.md` «Спроба й write-back»).
 */
export async function rereadKey(
  ctx: WriterContext,
  object: ObjectName,
  key: Key,
  options: {
    readonly form: "list" | "card"
    readonly unconfirmed?: { readonly version: number; readonly epoch: string }
    readonly onCommit?: (outcome: RereadOutcome, scope: Scope) => void
  }
): Promise<void> {
  const { form, unconfirmed, onCommit } = options
  const { session } = ctx
  // Закриття судить шлюз (спека ядра §5.3) до будь-якого стану читання.
  const admitted = ctx.source.admit(
    { reason: "write-confirm" },
    { kind: "keys", object },
    "K4"
  )
  const o = ctx.objectOf(object)
  // Епоху старту дає політ, виданий нижче, до того як запитувач спрацює.
  const start: { epoch?: number } = {}
  const requester = (outcome: RereadOutcome, scope: Scope) => {
    if (outcome.kind !== "read" && unconfirmed !== undefined) {
      // Епоха позначки — старт польоту `write-confirm` (рядок 12 §5.14 спеки ядра).
      o.rows.markUnconfirmed(
        scope,
        key,
        unconfirmed.version,
        unconfirmed.epoch,
        // Відмова шлюзу польоту не дала: позначка, як раніше, — `next()`.
        start.epoch ?? session.epochs.next()
      )
      if (o.rows.get(key) !== undefined) ctx.rowViews.touch(o.name, key)
    }
    onCommit?.(outcome, scope)
  }
  // Відмова шлюзу — теж наслідок для запитувача (спека ядра §5.3): без нього
  // спроба запису, що чекає перечитування, не осіла б і тримала б ключ.
  // Вихід захисний і нині недосяжний: K4 (`write-confirm`) допускає
  // `stale-object` і `discard-bound` перевизначеннями `sync/admission.ts`
  // (пізня відмова, рядок 8 §5.14), відмовляє лише `closed`, а закриття
  // осідає спроби саме. Він тримає запитувача, коли таблиця зміниться.
  if (!isPermit(admitted)) {
    const refused: RereadOutcome =
      "refused" in admitted && admitted.refused === "discard-bound"
        ? { kind: "discarded" }
        : { kind: "failed" }
    session.commit(
      (scope) => requester(refused, scope),
      session.token(),
      `reread refused ${object}`
    )
    return
  }
  // Запитувач і строк — поля польоту: «покликано» спільне для строку
  // й осідання, тож пізня відповідь після строку проходить прохід без
  // запитувача.
  const limit = new AbortController()
  const flight = admitted.flight({
    kind: "keys",
    token: session.token(),
    requester,
    deadlineMs: REREAD_TIMEOUT_MS,
    done: { fired: false },
  })
  start.epoch = required(flight.epoch, "its start epoch")
  const reply = (outcome: RereadOutcome, scope: Scope) => {
    const done = required(flight.done, "its reply mark")
    if (done.fired) return
    done.fired = true
    limit.abort()
    required(flight.requester, "its requester")(outcome, scope)
  }
  // Межа часу (`client-write.md` «Допуск», політ `write-confirm`): мутація не чекає перечитування без кінця; це
  // окрема область запису. Очікування — сон сесії: закриття будить
  // його одразу й таймера не лишає.
  void session
    .sleep(required(flight.deadlineMs, "its deadline"), limit.signal)
    .then(() => {
      const token = required(flight.token, "its token")
      if (required(flight.done, "its reply mark").fired || !token.valid) return
      session.commit(
        (scope) => reply({ kind: "failed" }, scope),
        token,
        "reread timeout"
      )
    })
  const read = tracked(ctx.source, flight)
  let rows: readonly ServerRow[] | undefined
  try {
    rows = await readKeys(
      read.source,
      o.entry,
      [key],
      form === "card"
        ? { form: "card" }
        : { keysPerRequest: ctx.limits.keysPerRequest }
    )
  } catch {
    rows = undefined
  }
  // Рядок ключа з його власною епохою, як він прийшов: його лишає застосування
  // для запитувача (`read`).
  let answer: ServerRow | undefined
  settlePass<SettleEntry>(
    session,
    [
      {
        flight,
        ...(rows === undefined ? { failure: { error: undefined } } : {}),
      },
    ],
    {
      token: required(flight.token, "its token"),
      what: `reread ${o.name}`,
      // Токен ключа недійсний: області запису немає, журналу пізньої
      // відповіді теж (як на `main`).
      quiet: () => !required(flight.token, "its token").valid,
      // Шлюз відповіді — той самий, що в `Writer.apply`: епохи частин і
      // рядків; відкинута відповідь не пише нічого.
      gate: () => {
        const epochs = new Set<string | null>(read.epochs)
        for (const row of required(rows, "its answer"))
          epochs.add(row.versionEpoch ?? null)
        return session.acceptEpochs(
          epochs,
          required(flight.epoch, "its start epoch")
        ) === "discard"
          ? "discard"
          : "apply"
      },
      apply: (_entry, scope) => {
        const answered = required(rows, "its answer")
        const startEpoch = required(flight.epoch, "its start epoch")
        patchRows(ctx, scope, o, answered, startEpoch, null, form === "card")
        const found = answered.find(
          (r) => r.key.toLowerCase() === key.toLowerCase()
        )
        if (found === undefined && (o.rows.get(key)?.owners ?? 0) > 0)
          removeKeys(ctx, scope, o, [key], startEpoch)
        // У сховище цей рядок уже записав `patchRows` за правилом епох.
        answer =
          found !== undefined && answerStands(ctx, o, found, startEpoch)
            ? { ...found, versionEpoch: heldEpoch(found.versionEpoch) }
            : undefined
      },
      applyFailed: (_entry, error) =>
        ctx.log({ kind: "listener-failed", error }),
      // Наслідок запитувачу — з наслідку проходу, у тій самій області запису.
      finish: (_entry, outcome, scope) => {
        const replied = rereadOutcomeOf(outcome, answer)
        if (replied !== undefined) reply(replied, scope)
      },
      settled: (_entry, outcome) => {
        if (outcome === "closed") limit.abort()
      },
    }
  )
}

/**
 * The row a re-read by key answered may leave the store (spec write-verdict
 * §6.3 «Рядок журналу»): no mark stands over it, and the entry, if any, is
 * neither `removed` nor hidden after the write. Both are needed: a lower
 * version of a buried pair leaves a live entry, and a proof of absence over an
 * entry leaves only the slot. For a key with an owner and without one.
 */
function answerStands(
  ctx: WriterContext,
  o: ObjectState,
  row: ServerRow,
  readEpoch: number
): boolean {
  const at = {
    object: o.name,
    key: row.key,
    scope: scopeOf(o.entry, row.values),
  }
  if (ctx.session.verdict.judge("read", at, readEpoch).act !== "write")
    return false
  const e = o.rows.get(row.key)
  return (
    e === undefined || (e.removed === undefined && e.stale.hidden === undefined)
  )
}

/**
 * The pairs a rights snapshot replacement purges (`docs/architecture/client-data.md` «Сховища, власність
 * рядка й версія», «Втрата доступу»):
 * every pair (stored scope, object) of the store that `denies` gives — a
 * scope of a stored row, or of tabular section lines written with a known
 * owner scope. An object without a rights contract is not judged; the
 * journal values of a key without a stored row are not either.
 */
export function deniedPairs(
  ctx: WriterContext,
  denies: (object: ObjectName, scope: string | null) => boolean
): Array<{ object: ObjectName; scope: string | null }> {
  const pairs: Array<{ object: ObjectName; scope: string | null }> = []
  for (const o of ctx.objects.values()) {
    if (o.entry.rights === undefined) continue
    const scopes = new Set<string | null>()
    for (const key of o.rows.keys()) scopes.add(o.rows.get(key)!.scope)
    // Рядки ТЧ з невідомим скоупом власника прибирає будь-який purge пари
    // об'єкта (`SectionStore.purgeScope`).
    for (const owner of o.sections.owners()) {
      for (const section of o.entry.tabularSections) {
        const scope = o.sections.get(owner, section.name)?.scope
        if (scope !== undefined && scope !== "unknown") scopes.add(scope)
      }
    }
    for (const scope of scopes) {
      if (denies(o.name, scope)) pairs.push({ object: o.name, scope })
    }
  }
  return pairs
}

// Вигляд тримає рядки об'єкта: свої чи як ціль `include`.
const holds = (s: Subset, object: ObjectName) =>
  s.form.object.name === object ||
  s.form.include.some((step) => step.target === object)

/** Вигляд тримає один із ключів: своїм рядком чи ціллю `include`. */
export function holdsKeys(
  s: Subset,
  object: ObjectName,
  keys: Iterable<Key>
): boolean {
  const included = s.included.get(object)
  return [...keys].some(
    (k) =>
      (s.form.object.name === object && s.owned.has(k)) ||
      included?.has(k) === true
  )
}

/** The live views that may hold rows of the object: its own views and views whose `include` targets it. */
export function holdersOf(ctx: WriterContext, object: ObjectName): Subset[] {
  return [...ctx.registry.subsets()].filter(
    (s) => s.alive && !s.purged && holds(s, object)
  )
}

/**
 * Invalidates the loads in flight of the views that started before `before`,
 * of a shown view as well as the first one: the marks of an answer older than
 * the narrowing (`atEnd`, `truncated`, the composition) count rows of the old
 * rights, so the load runs again, as after a purge (П12). A load that started
 * later read under the new rights.
 */
export function invalidateLoads(views: Iterable<Subset>, before: number) {
  for (const s of views) {
    const state = s.targetState
    if (!s.alive || s.purged || state.flight === undefined) continue
    if ((state.flightEpoch ?? before) >= before) continue
    // Той самий предикат, що в `forget` (#465): політ, чия остання спроба вже
    // осіла (збійне перше завантаження), стоїть до свого `finally`, але рядків
    // не принесе — перезапуск був би зайвим читанням. Пауза повтору
    // відкинутого — ще той самий політ.
    if (!(state.answerPending || state.retryAt !== undefined)) continue
    // Наступне завантаження — `mount`, як після purge (спека ядра §5.3).
    s.targetState = startFlight(state, {
      kind: "load",
      cause: { reason: "mount" },
      supersede: true,
    })
  }
}
