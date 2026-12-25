import {
  mutationStatus,
  onMutationStatus,
  rowNewerThanBase,
  type CardReader,
  type Mutation,
  type MutationStatus,
  type WritableAnswer,
} from "simetra/data"
import type { CommandError } from "simetra/model"
import { valueShow } from "./basis"
import {
  draftBase,
  draftValues,
  draftView,
  freshDraft,
  reduceDraft,
  type Draft,
  type DraftBase,
  type DraftEvent,
  type DraftFacts,
  type DraftView,
} from "./draft"
import { atRisk, type ExitRisk } from "./exit"
import { newRecord, type NewRecordPorts } from "./new-record"

/** What a form reads: a `cardReader` of `simetra/data` for the same row. */
export type FormReader = Pick<CardReader, "getSnapshot" | "subscribe" | "now">

/** The base of a save: pass both on, a number is comparable only within its epoch. */
export interface FormBase {
  readonly expectedVersion: number
  readonly versionEpoch?: string
}

/**
 * How a form writes its row: one call is one attempt, and nothing else of the
 * writer is needed. `update` passes its arguments to `update` of a data writer
 * as they are, without `baseValues`.
 */
export interface FormWriter {
  update(values: Readonly<Record<string, unknown>>, base: FormBase): Mutation
}

/**
 * Whether an input was taken. `"fixed"` — a new record will not take this field
 * from the form: the scope is chosen when the form opens, and an attribute that
 * only a create may write is closed once the create has left.
 */
export type FormAnswer = WritableAnswer | "fixed"

/**
 * What the form edits. `new` — a row that is not on the server, as far as is
 * known; `checking` — a create left the row there or may have, and the row is
 * not read yet: nothing can be saved; `existing` — the row is read; `final` —
 * the form saves nothing any more: the row was created but the user may not see
 * it, or its key is not known.
 */
export type FormStage = "new" | "checking" | "existing" | "final"

/** An entered value «Transfer my changes» could not take along. */
export interface LeftOut {
  readonly field: string
  /** What the user entered. */
  readonly value: unknown
  /** The server value at the moment of the consent. */
  readonly server: unknown
}

/** One entered value. */
export interface FormChange {
  readonly field: string
  readonly value: unknown
  /** The codec refusal of the input, if any; the value is then the raw text. */
  readonly error?: CommandError
}

/**
 * What a form shows and offers at one moment: immutable, the same object while
 * nothing changed. An action belongs to the state that offers it, because it
 * is a consent to what the user sees: `undefined` — not available now; called
 * on an older state it answers `false` and changes nothing. Input is the one
 * exception, see {@link change}.
 */
export interface FormState extends Pick<
  DraftView,
  | "state"
  | "unsent"
  | "base"
  | "shown"
  | "values"
  | "edited"
  | "fieldErrors"
  | "error"
  | "canSave"
  | "storeAhead"
  | "serverRead"
> {
  readonly stage: FormStage
  /**
   * The row is known to exist: a create that said so, or a row that was read.
   * `false` in `final` — nobody knows whether the create wrote it.
   */
  readonly created: boolean
  /** The key of the row, once the row is known to exist and its key is known. */
  readonly key: string | undefined
  /**
   * Records the changes as one transition and answers each by its place:
   * `"ok"`, or why it was not taken (the others stay). An older state is no
   * reason: what the user typed is never dropped silently. The base is the row
   * version of this state, so a newer server row gives `conflict` on save, not
   * an overwrite. A state that showed no row takes no new field: nobody saw the
   * value the edit replaces.
   */
  change(changes: readonly FormChange[]): readonly FormAnswer[]
  /**
   * «Cancel» and «Take server version»: drops every edit and takes the refusal
   * out of the journal.
   */
  readonly cancel: (() => boolean) | undefined
  /**
   * «Transfer my changes»: `conflict` only. The shown server row becomes the
   * base of the edits; nothing is written, {@link FormController.save} does
   * it. The fields of {@link notTransferable} do not go along: say so before
   * the user presses it, and show {@link leftOut} after. Not available until the server value of every edited field is read in
   * this version. Show both values of each field of `edited`: the server one
   * is in `shown.values`, the entered one in `values`.
   */
  readonly transfer: (() => boolean) | undefined
  /** Drops the shown refusal of unknown fate, or one outside the journal; the edits stay. */
  readonly dismiss: (() => boolean) | undefined
  /**
   * «Retry» of a mutation of the row this form did not send. A form with edits
   * has none: a save sends the current values.
   */
  readonly retry: (() => boolean) | undefined
  /**
   * The edited fields {@link transfer} leaves behind: only a create may write
   * them, and the row exists already.
   */
  readonly notTransferable: ReadonlySet<string>
  /**
   * The edited fields whose server value this version of the application does
   * not know, such as a new label of an enumeration; only while
   * {@link serverRead}. Say that instead of an empty value: {@link transfer} is
   * not available, only a reload of the page shows the value.
   */
  readonly serverUnknown: ReadonlySet<string>
  /**
   * What the last {@link transfer} left behind; kept until the next save, a
   * cancel or {@link acknowledge}, empty while the row is `hidden`.
   */
  readonly leftOut: readonly LeftOut[]
  /** «Got it»: drops {@link leftOut}. */
  readonly acknowledge: (() => boolean) | undefined
  /** «Read again»: `checking`, when the read of the row did not succeed. */
  readonly reread: (() => boolean) | undefined
}

/**
 * The form of one existing row without React: it holds the edits, their base
 * and the own attempt. The row, the rights and the state of the attempt are
 * facts of the data core; it keeps no copy of them.
 *
 * It reads the row while it has a subscriber and needs no disposal: the edits
 * outlive a gap between subscribers. Another runtime, object or key is another
 * controller, see `draftOwner`.
 */
export interface FormController {
  getState(): FormState
  /** Calls `listener` once per transition; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
  /**
   * Sends every edit made so far as one write; `false` — `canSave` is false
   * now. An own refusal known as not applied leaves the journal first. The
   * edits stay until the write succeeds.
   */
  save(): boolean
  /** What leaving the form would lose at the moment of the call. */
  atRisk(): ExitRisk
}

/** Why a state without a row takes no input; `"ok"` cannot be its answer. */
const unseen = (writable: WritableAnswer): WritableAnswer =>
  writable === "ok" ? "stale-row" : writable

/** The form of an existing row, as the form of a new record goes on with it. */
export interface ExistingForm extends FormController {
  /** Takes input of a state that showed the row of version `seen`. */
  enter(
    seen: DraftBase | undefined,
    changes: readonly FormChange[]
  ): readonly FormAnswer[]
}

/** What the form of an existing row starts with. */
export interface FormSeed {
  readonly draft: Draft
  /** The edits differ from the row, and no base says who is newer. */
  readonly clash: boolean
  /**
   * The fields no update may write: `change` refuses them, and an edit of one
   * is only shown as a difference, then dropped.
   */
  readonly fixed: ReadonlySet<string>
}

/** The form of an existing row; `seed` — the edits it starts with. */
export function existingForm(
  ports: { readonly reader: FormReader; readonly writer: FormWriter },
  seed: FormSeed = { draft: freshDraft(0), clash: false, fixed: new Set() }
): ExistingForm {
  const { reader, writer } = ports
  const { fixed } = seed
  let { draft, clash } = seed
  let leftOut: readonly LeftOut[] = []
  // Лише посилання на власну спробу: її стан і дії дає журнал ядра.
  let own: Mutation | undefined
  const listeners = new Set<() => void>()

  const statusNow = () => own && mutationStatus(own)
  const factsOf = (
    snapshot: ReturnType<FormReader["getSnapshot"]>,
    status: MutationStatus | undefined
  ): DraftFacts => ({
    row: snapshot.row,
    purged: snapshot.status === "purged",
    editable: snapshot.editable,
    own: status,
    clash,
  })

  let last:
    | {
        readonly draft: Draft
        readonly clash: boolean
        readonly leftOut: readonly LeftOut[]
        readonly snapshot: ReturnType<FormReader["getSnapshot"]>
        readonly status: MutationStatus | undefined
        readonly state: FormState
      }
    | undefined
  function getState(): FormState {
    const snapshot = reader.getSnapshot()
    const status = statusNow()
    if (
      last === undefined ||
      last.draft !== draft ||
      last.clash !== clash ||
      last.leftOut !== leftOut ||
      last.snapshot !== snapshot ||
      last.status !== status
    )
      last = {
        draft,
        clash,
        leftOut,
        snapshot,
        status,
        state: stateOf(snapshot, status),
      }
    return last.state
  }

  // Один перехід — одне сповіщення: дія ядра всередині переходу сповіщає
  // читача й журнал сама, і проміжного стану слухач бачити не повинен.
  let depth = 0
  let heard: FormState | undefined
  function transition<T>(run: () => T): T {
    depth++
    try {
      return run()
    } finally {
      depth--
      emit()
    }
  }
  function emit() {
    if (depth > 0 || listeners.size === 0) return
    const state = getState()
    if (state === heard) return
    heard = state
    for (const listener of [...listeners]) listener()
  }
  const apply = (event: DraftEvent) => {
    draft = reduceDraft(draft, event)
  }
  function drop() {
    apply({ type: "reset" })
    clash = false
    leftOut = []
    hold(undefined)
  }

  let release: (() => void) | undefined
  let unwatch: (() => void) | undefined
  function watch() {
    unwatch?.()
    unwatch =
      own === undefined || release === undefined
        ? undefined
        : onMutationStatus(own, emit)
  }
  function hold(mutation: Mutation | undefined) {
    own = mutation
    watch()
  }
  // Значення чернетки належать рядку, якого людина вже не бачить: скидання — до
  // сповіщення, а не після нього, бо слухач може застати вже знову живий рядок.
  function dropPurged() {
    const { state } = valueShow(factsOf(reader.getSnapshot(), undefined))
    if (state !== "purged") return
    if (
      own !== undefined ||
      Object.keys(draft.fields).length > 0 ||
      leftOut.length > 0
    )
      drop()
  }

  function stateOf(
    snapshot: ReturnType<FormReader["getSnapshot"]>,
    status: MutationStatus | undefined
  ): FormState {
    const view = draftView(draft, factsOf(snapshot, status))
    const { actions, shown } = view
    const seen = draftBase(snapshot.version, snapshot.versionEpoch)
    // Згода людини — з цим станом: новіший стан дію старого відхиляє.
    const consent = (run: () => boolean) => () =>
      getState() === state && transition(run)

    const cancel = () => {
      // Журнал каже, чи дія ще чинна. Ні — правки лишаються разом із відмовою.
      if (actions.cancel !== undefined && !actions.cancel()) return false
      drop()
      return true
    }
    const notTransferable = new Set(
      [...view.edited].filter((field) => fixed.has(field))
    )
    // Поле, якого рядок не несе, хоча ядро дає його писати: декодер викинув
    // значення, якого ця версія застосунку не знає.
    const serverUnknown = new Set(
      [...view.edited].filter(
        (field) =>
          view.serverRead &&
          shown !== undefined &&
          !Object.hasOwn(shown.values, field) &&
          snapshot.fieldWritable(field) === "ok"
      )
    )
    const transfer =
      view.serverRead &&
      serverUnknown.size === 0 &&
      view.edited.size > 0 &&
      seen !== undefined &&
      [...view.edited].every((field) => snapshot.fieldWritable(field) === "ok")
        ? () => {
            // Розбіжність без відмови в журналі знімати нічого.
            if (!clash && actions.cancel?.() !== true) return false
            clash = false
            leftOut = [...notTransferable].map((field) => ({
              field,
              value: view.values[field],
              server: shown?.values[field],
            }))
            apply({ type: "rebase", base: seen, drop: fixed })
            hold(undefined)
            return true
          }
        : undefined
    const { dismiss, retry } = actions

    const state: FormState = Object.freeze({
      stage: "existing",
      created: true,
      key: snapshot.row?.key,
      state: view.state,
      unsent: view.unsent,
      base: view.base,
      shown,
      values: view.values,
      edited: view.edited,
      fieldErrors: view.fieldErrors,
      ...(view.error === undefined ? {} : { error: view.error }),
      canSave: view.canSave,
      storeAhead: view.storeAhead,
      serverRead: view.serverRead,
      change: (changes: readonly FormChange[]) =>
        enter(seen, changes, unseen(snapshot.writable)),
      cancel: view.canCancel ? consent(cancel) : undefined,
      transfer: transfer && consent(transfer),
      dismiss: dismiss && consent(dismiss),
      retry:
        view.canRetry && retry !== undefined
          ? consent(() => retry() !== undefined)
          : undefined,
      notTransferable:
        shown === undefined ? new Set<string>() : notTransferable,
      serverUnknown,
      leftOut: shown === undefined ? [] : leftOut,
      acknowledge:
        shown === undefined || leftOut.length === 0
          ? undefined
          : consent(() => {
              leftOut = []
              return true
            }),
      reread: undefined,
    })
    return state
  }

  function enter(
    seen: DraftBase | undefined,
    changes: readonly FormChange[],
    unseenAnswer: WritableAnswer = "stale-row"
  ): readonly FormAnswer[] {
    return transition(() =>
      changes.map(({ field, value, error }) => {
        const now = reader.getSnapshot()
        const held = Object.hasOwn(draft.fields, field)
        const { state: show } = valueShow(factsOf(now, undefined))
        // Ядро судить рядок сховища, а не цей вигляд: закритому вигляду воно
        // може відповісти `ok`, хоча приймати правку нікуди.
        if (show !== "shown") return unseen(now.fieldWritable(field))
        if (fixed.has(field)) return "fixed"
        if (!held) {
          const answer = now.fieldWritable(field)
          if (answer !== "ok") return answer
          // Стан не показував рядка: значення, яке правка замінює, людина
          // не бачила, і бази в такої правки немає.
          if (seen === undefined) return unseenAnswer
          keepSeen(seen, now)
        }
        apply({
          type: "edit",
          field,
          value,
          ...(error === undefined ? {} : { error }),
          // Базу розбіжності дає лише згода людини, а не чергова правка.
          base: clash ? undefined : seen,
        })
        return "ok"
      })
    )
  }

  /*
   * Нове поле, показане старішим станом, над чернеткою з новішою базою: база
   * мусить стати старшою, інакше чужу зміну цього поля, якої людина не бачила,
   * збереження мовчки затерло б. Судити базу за рядком сховища не можна: рядок
   * міг підняти власний запис, відповідь якого ще летить. Рядок лише каже, що
   * показана пара вже не поточна: між епохами «новіша» не має напряму.
   */
  function keepSeen(
    seen: ReturnType<typeof draftBase>,
    { row }: ReturnType<FormReader["getSnapshot"]>
  ) {
    if (
      seen !== undefined &&
      draft.base !== undefined &&
      row !== undefined &&
      "version" in row &&
      rowNewerThanBase(row, seen) &&
      rowNewerThanBase(draft.base, seen)
    )
      apply({ type: "rebase", base: seen })
  }

  function send() {
    const { base } = draft
    if (base === undefined) return
    leftOut = []
    const refused = statusNow()
    hold(undefined)
    // Покриття ядра знімає лише відмову, усі поля якої несе нова спроба, тож
    // свою контролер знімає сам. Долю іншої відмови невідомо або вирішено.
    if (refused?.state === "failed" && refused.error.fate === "not_applied")
      refused.cancel()
    const { version: expectedVersion, ...epoch } = base
    apply({ type: "sent" })
    const { generation, sent, base: sentBase } = draft
    const mutation = writer.update(draftValues(draft), {
      expectedVersion,
      ...epoch,
    })
    hold(mutation)
    void mutation.settled.then((result) => {
      // Відмову з її діями показує журнал; успіх — бухгалтерія чернетки.
      if (!result.ok) {
        if (own === mutation) transition(() => apply({ type: "refused" }))
        return
      }
      transition(() => {
        // База — версія й епоха власного запису, а не показаного рядка: той міг
        // уже нести чужу зміну (#1150, #1176). Базу, яку під час запису
        // відсунула правка зі старого стану, власний успіх не підіймає.
        apply({
          type: "confirmed",
          generation,
          sent,
          base:
            draft.base === sentBase
              ? draftBase(result.writtenVersions.at(-1), result.versionEpoch)
              : undefined,
        })
        if (own === mutation) hold(undefined)
      })
    })
  }

  return {
    getState,
    enter,
    subscribe(listener) {
      const entry = () => listener()
      if (listeners.size === 0) {
        release = reader.subscribe(() => {
          dropPurged()
          emit()
        })
        dropPurged()
        watch()
        heard = getState()
      }
      listeners.add(entry)
      return () => {
        if (!listeners.delete(entry) || listeners.size > 0) return
        release?.()
        release = undefined
        watch()
      }
    },
    save() {
      if (!getState().canSave) return false
      transition(send)
      return true
    },
    atRisk() {
      const own = statusNow()
      const now = { ...reader.now(), own }
      const { editable } = reader.getSnapshot()
      return atRisk({ ...now, draft: draftView(draft, { ...now, editable }) })
    },
  }
}

/** A controller of an existing row with no edits, over its `reader`. */
export function createFormController(ports: {
  readonly reader: FormReader
  readonly writer: FormWriter
}): FormController
/** A controller of a new record, see {@link NewRecordPorts}. */
export function createFormController(ports: NewRecordPorts): FormController
// Дві сигнатури, а не об'єднання: порти запису різняться кількістю аргументів,
// і викликач інакше мусив би сам писати їхні типи.
export function createFormController(
  ports:
    | { readonly reader: FormReader; readonly writer: FormWriter }
    | NewRecordPorts
): FormController {
  return "target" in ports ? newRecord(ports) : existingForm(ports)
}
