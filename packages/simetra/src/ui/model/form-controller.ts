import {
  isUnknownValue,
  mutationStatus,
  onMutationStatus,
  rowNewerThanBase,
  type CardReader,
  type Mutation,
  type MutationStatus,
  type PerformPayload,
  type WritableAnswer,
} from "simetra/data"
import type {
  CatalogEntry,
  CatalogEntrySection,
  CommandError,
} from "simetra/model"
import { valueShow } from "./basis"
import {
  draftBase,
  draftValues,
  entryOf,
  freshDraft,
  hasEdits,
  reduceDraft,
  type CardWriteError,
  type Draft,
  type DraftBase,
  type DraftEvent,
  type DraftLine,
  type DraftSection,
  type LineEdit,
  type LinesBySection,
} from "./draft"
import {
  ownAttempt,
  draftView,
  mutationState,
  type DraftFacts,
  type DraftView,
} from "./draft-view"
import { atRisk, type ExitRisk } from "./exit"
import {
  fillRunner,
  fillView,
  type FillRunner,
  type FormFill,
} from "./form-fill"
import {
  handlerRunner,
  type FormCodePorts,
  type FormHost,
  type HandlerRunner,
} from "./form-handler"
import { checkSections, lineEdit, sentLines } from "./line-changes"
import {
  compareLines,
  linesUntouched,
  losesUnknown,
  linesInOrder,
  type Line,
  type LinesComparison,
} from "./lines"
import { newRecord, type NewRecordPorts } from "./new-record"
import {
  recordFacts,
  type MarkingColumns,
  type PostingColumns,
  type RecordFacts,
} from "./posting"

type Snapshot = ReturnType<FormReader["getSnapshot"]>

/** What a form reads: a `cardReader` of `simetra/data` for the same row. */
export type FormReader = Pick<CardReader, "getSnapshot" | "subscribe" | "now">

/** The base of a save: pass both on, a number is comparable only within its epoch. */
export interface FormBase {
  readonly expectedVersion: number
  readonly versionEpoch?: string
}

// Інтерфейс, а не псевдонім: псевдонім TypeScript прийняв би за словник
// значень, і хост, що віддає вміст у `create` чи `update` писаря, мовчки
// загубив би рядки.
/**
 * What a form writes: the payload of `perform`. `tabularSections` holds only
 * the sections to write, each whole; without any it is absent, because a new
 * root refuses even an empty object.
 */
export interface FormContent extends Omit<PerformPayload, "mark"> {
  readonly values: Readonly<Record<string, unknown>>
}

/**
 * How a form writes its row: one call is one attempt, and nothing else of the
 * writer is needed. `update` is `perform` of a data writer with the action
 * `update` over the row of `base`: pass `content` on as its payload unchanged,
 * because it carries the lines too.
 */
export interface FormWriter {
  update(content: FormContent, base: FormBase): Mutation
  /**
   * Only for an object with posting: `perform` of a data writer with the
   * actions `post` and `unpost` over the row of `base`. `content` is saved and
   * posted in one transaction; `undefined` — nothing is
   * edited, the row is posted as it is. Without the group the form offers
   * neither action.
   */
  readonly posting?: PostingColumns & {
    post(content: FormContent | undefined, base: FormBase): Mutation
    unpost(base: FormBase): Mutation
  }
  /**
   * Only for an object with the deletion mark. `set` is `perform` of a data
   * writer with the action `markDeletion` over the row of `base`; without it
   * the form neither marks nor unmarks.
   */
  readonly marking?: MarkingColumns & {
    set?(mark: boolean, base: FormBase): Mutation
  }
}

/** What an attempt of a form does. */
export type FormAction = "save" | "post" | "unpost" | "mark" | "unmark"

/**
 * The row after an action, when the row alone tells that it took place;
 * `undefined` — it does not. A new action needs its row here.
 */
const DONE: Readonly<Record<FormAction, Partial<RecordFacts> | undefined>> = {
  save: undefined,
  post: { posted: true },
  unpost: { posted: false },
  mark: { marked: true },
  unmark: { marked: false },
}

/**
 * Why no line of the tabular sections may be edited now, the first reason of
 * this order: `root` — a new root of a scope takes no lines; `filling` — a new
 * record waits for its first values, and its header takes no input either;
 * `saving` — an
 * attempt left, and the lines the server has after it are not read yet: the
 * server may have changed any of them; `unread` — the lines of the shown version
 * are not read whole; `ahead` — the edits began over an older version than the
 * shown one, so a save gives `conflict`: only a cancel opens the lines. The last
 * two never close a section the draft holds already. The texts are
 * `lines.<reason>` of the platform messages.
 */
export type LinesBlock = "root" | "filling" | "saving" | "unread" | "ahead"

/**
 * Whether an input was taken. `"fixed"` — a new record will not take this field
 * from the form: the scope is chosen when the form opens, an attribute that
 * only a create may write is closed once the create has left, and in a line
 * neither its key nor an attribute no write takes can be entered. A
 * {@link LinesBlock} — the call changes lines, which is not allowed now:
 * nothing of the call was applied, and every change of it has this answer.
 * `"filling"` also answers a change of the header of a new record.
 */
export type FormAnswer = WritableAnswer | "fixed" | LinesBlock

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

/** One entered value of a header field: it has `field` and never `section`. */
export interface FormFieldChange {
  readonly field: string
  readonly section?: undefined
  readonly value: unknown
  /** The codec refusal of the input, if any; the value is then the raw text. */
  readonly error?: CommandError
}

/**
 * One change of the lines of a tabular section: it has `section` and never
 * `field`, which tells it from a {@link FormFieldChange}. A line is named by
 * its key.
 * `add` appends a line, and the form gives its key: it is the last line of the
 * section in the next state. The line starts with the `defaultValue` of its
 * attributes, as the header of a new record does, and `values` go over them:
 * also `null`, while `undefined` is a value not given. The form keeps its own
 * copy of `values`. With the line key or an attribute no write takes in
 * `values` the answer is `"fixed"`, and no line is added.
 */
export type FormLineChange = {
  readonly section: string
  readonly field?: undefined
} & (
  | Exclude<LineEdit, { readonly type: "add" }>
  | {
      readonly type: "add"
      /** What the line starts with, by attribute name. */
      readonly values?: Line
    }
)

/** One change of a form: a header field, or the lines of a section. */
export type FormChange = FormFieldChange | FormLineChange

/** The server side of a section in `conflict`, see {@link FormSection.server}. */
export type ServerLines =
  /** Not read in the shown version yet: whether the lines differ is not known. */
  | { readonly read: false }
  | {
      readonly read: true
      readonly lines: readonly DraftLine[]
      /**
       * Every difference, also in an attribute the form does not show: name
       * the line, the attribute and both values. `serverUnknown` in it is a
       * value this version of the application does not know, not an empty one:
       * only a reload of the page shows it.
       */
      readonly differences: LinesComparison
    }

/** One tabular section of a form. */
export interface FormSection {
  /** The lines in the shown order: entered, just sent, or of the server. */
  readonly lines: readonly DraftLine[]
  /** The draft holds the section: leaving the form would lose its lines. */
  readonly edited: boolean
  /** Why the lines cannot be edited now; `undefined` — they can. */
  readonly blocked: LinesBlock | undefined
  /** The codec refusals of the input, by line key and attribute. */
  readonly lineErrors: DraftSection["errors"]
  /**
   * The refusal of the server about this section. Show it above the section,
   * not at a cell: the number of a line in its `path` is the order the server
   * saw, which a hook may have changed. A reason with a line of this section is
   * not here: take it from `reasons` of {@link FormState}.
   */
  readonly error: CardWriteError | undefined
  /**
   * `conflict`, for a section the draft holds: the server lines beside the
   * entered {@link lines}. In a document found after a lost answer these are
   * the sections that differ among those the draft held, also emptied, or an
   * attempt carried. A section nobody touched has none: its {@link lines} are
   * the server ones.
   */
  readonly server: ServerLines | undefined
  /**
   * `conflict`: someone else changed the lines too, so the user has to choose a
   * side for the whole section before {@link FormState.transfer}. `undefined` —
   * nothing to choose: the server lines are not read yet, or nobody else
   * touched them.
   */
  readonly choice: LinesChoice | undefined
}

/** Whose lines of a section stay after the transfer. */
export type LinesSide = "mine" | "server"

/** The choice between the entered and the server lines of one section. */
export interface LinesChoice {
  /** There is no default. A newer server version drops the choice, and so does an edit of the lines after `"server"`. */
  readonly chosen: LinesSide | undefined
  /**
   * `"mine"` is not available: saving the entered lines would lose a value this
   * version of the application does not know. Only a reload of the page helps;
   * `"server"` stays available.
   */
  readonly mineBlocked: boolean
  /**
   * Chooses for the version this state shows; writes nothing. With `"mine"` the
   * lines of `differences.serverOnly` go away on save: say how many.
   */
  choose(side: LinesSide): boolean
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
  | "reasons"
  | "reasonsTotal"
  | "reasonsCut"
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
   * The tabular sections of the object by name; empty while the values are
   * hidden or purged.
   */
  readonly sections: Readonly<Record<string, FormSection>>
  /**
   * `conflict`: the sections that keep {@link transfer} away until the user
   * chooses a side ({@link FormSection.choice}) or their server lines are read.
   * Say so (`lines.transferBlocked` of the platform messages). A section nobody
   * else changed is never among them.
   */
  readonly transferBlockedBy: ReadonlySet<string>
  /**
   * Records the changes as one transition and answers each by its place:
   * `"ok"`, or why it was not taken (the others stay, unless a
   * {@link LinesBlock} refused the whole call). An older state is no
   * reason: what the user typed is never dropped silently. The base is the row
   * version of this state, so a newer server row gives `conflict` on save, not
   * an overwrite. A state that showed no row takes no new field: nobody saw the
   * value the edit replaces.
   *
   * A completed edit runs the form code of the object (`defineObjectForm`), in
   * the same transition, and asks its `filling` event for the values that need
   * the server. Pass `commit: true` when the input is
   * final at once: a choice, a checkbox, a reference. For typing leave it out
   * and call {@link FormController.commit} when the person leaves the field or
   * presses Enter. Forgotten, the edit stays open and its dependent values stay
   * old until the next change in another place, a change of the set of lines,
   * or a save.
   */
  change(
    changes: readonly FormChange[],
    commit?: boolean
  ): readonly FormAnswer[]
  /**
   * The last call of the form code failed: none of its writes stayed, the edits
   * of the person did. Say that the dependent values may be old; saving is not
   * blocked and does not take the warning away. Until the next successful call,
   * a cancel or a dropped draft.
   */
  readonly handlerFailed: boolean
  /** The values the server fills in (`filling` of the object), see {@link FormFill}. */
  readonly fill: FormFill
  /**
   * «Cancel» and «Discard all my changes»: drops every edit and takes the refusal
   * out of the journal.
   */
  readonly cancel: (() => boolean) | undefined
  /**
   * «Transfer my changes»: `conflict` only. The shown server row becomes the
   * base of the edits; nothing is written, {@link FormController.save} does
   * it. The fields of {@link notTransferable} do not go along: say so before
   * the user presses it, and show {@link leftOut} after. Not available until the server value of every edited field is read in
   * this version. Show both values of each field of `edited`: the server one
   * is in `shown.values`, the entered one in `values`. Never while
   * {@link transferBlockedBy} names a section: a save over the new base would
   * drop the lines of someone else.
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
  /**
   * «Read again»: the read after an attempt did not succeed. `checking` — of
   * the row or its lines; `existing` — of the lines, which stay locked
   * (`saving`) until they are read. Offer it at any stage that has it.
   */
  readonly reread: (() => boolean) | undefined
  /** What the own attempt in flight or its refusal is about. */
  readonly action: FormAction | undefined
  /** That attempt carried what the user entered. */
  readonly carried: boolean
  /**
   * The server row is posted. `undefined` — the object has no posting, or no
   * row is shown. Never ahead of the server: an own attempt does not change it.
   */
  readonly posted: boolean | undefined
  /** The document is marked for deletion, which keeps {@link post} away: say so. */
  readonly postBlocked: "deletion-marked" | undefined
  /**
   * «Post»: with edits, and for a new record, it saves and posts them in one
   * transaction, so what is posted is always what the user sees. A posted
   * document has none: `save` posts it again.
   */
  readonly post: (() => boolean) | undefined
  /** «Undo posting»; only without edits. */
  readonly unpost: (() => boolean) | undefined
  /**
   * The server row is marked for deletion, by the rule of {@link posted}.
   * `undefined` — the object has no deletion mark, or no row is shown.
   */
  readonly marked: boolean | undefined
  /**
   * «Mark for deletion»; only without edits. It also undoes the posting of a
   * posted document and the publication of a record: ask the user first.
   */
  readonly mark: (() => boolean) | undefined
  /** «Remove the deletion mark»; only without edits. */
  readonly unmark: (() => boolean) | undefined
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
   * edits stay until the write succeeds. While the server fills values in, the
   * save is taken and leaves with the answer, unless something drops it
   * ({@link FormFill.waits}).
   */
  save(): boolean
  /**
   * Completes the edit the person has open: call it when they leave a field or
   * press Enter. The form code of the object runs when the value differs from
   * the one the edit began with; a value the codec refused stays open. For an
   * object with the `filling` event it also sends the request. It does nothing
   * only when the object has neither. A forgotten call loses no input, see
   * {@link FormState.change}.
   */
  commit(): void
  /** The form code has loaded: runs it for the edits completed meanwhile. */
  handlerReady(): void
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
    changes: readonly FormChange[],
    commit?: boolean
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
  /** The lines the write left are not read yet. */
  readonly unread: UnreadLines | undefined
}

/** An attempt succeeded, and the lines after it are not read yet. */
interface UnreadLines {
  /** What the attempt sent: only shown, no edit any more. */
  readonly sent: LinesBySection
  /**
   * The version the write replaced: only lines of a newer one were read after
   * it. `undefined` — whatever is complete was read after the attempt.
   */
  readonly over?: DraftBase
}

/** The last attempt of the form, by reference: its state belongs to the data core. */
interface OwnAttempt {
  readonly mutation: Mutation
  readonly action: FormAction
  /** It carried what the user entered. */
  readonly carries: boolean
  /** The lines the server counted by, see `DraftFacts.ownLines`. */
  readonly lines: LinesBySection
}

/**
 * What an attempt writes; `undefined` — nothing is edited. An emptied section
 * goes as an empty array: a section left out keeps its lines on the server.
 */
function contentOf(
  draft: Draft,
  sections: readonly CatalogEntrySection[]
): FormContent | undefined {
  if (!hasEdits(draft)) return undefined
  const held = sections.flatMap((section) => {
    const lines = entryOf(draft.sections, section.name)?.lines
    return lines === undefined
      ? []
      : [[section.name, sentLines(section, lines)] as const]
  })
  return {
    values: draftValues(draft),
    ...(held.length === 0 ? {} : { tabularSections: Object.fromEntries(held) }),
  }
}

const valuesOf = (lines: readonly DraftLine[]): readonly Line[] =>
  lines.map(({ values }) => values)

/** Neither base is newer: an edit made while the attempt flew stands over what it sent. */
const sameBase = (a: DraftBase | undefined, b: DraftBase): boolean =>
  a === undefined || (!rowNewerThanBase(a, b) && !rowNewerThanBase(b, a))

/** Whether every tabular section is read in the shown version of the row. */
export const linesRead = (
  sections: readonly CatalogEntrySection[],
  { tabularSections }: Snapshot
): boolean =>
  sections.every(
    ({ name }) => entryOf(tabularSections, name)?.complete === true
  )

/** The lines a draft holds, by section. */
export const draftLines = (draft: Draft): LinesBySection =>
  Object.fromEntries(
    Object.entries(draft.sections).map(([name, { lines }]) => [name, lines])
  )

export const isFieldChanges = (
  changes: readonly FormChange[]
): changes is readonly FormFieldChange[] =>
  changes.every(({ section }) => section === undefined)

/** The form of an existing row; `seed` — the edits it starts with. */
export function existingForm(
  ports: {
    readonly entry: CatalogEntry
    readonly reader: FormReader & Partial<Pick<CardReader, "reread">>
    readonly writer: FormWriter
    /** The runner of the form code; a new record passes on its own one. */
    readonly runner?: HandlerRunner | undefined
    readonly fill?: FillRunner | undefined
  },
  seed: FormSeed = {
    draft: freshDraft(0),
    clash: false,
    fixed: new Set(),
    unread: undefined,
  }
): ExistingForm {
  const { entry, reader, writer, runner, fill } = ports
  const { fixed } = seed
  const sections = entry.tabularSections
  let { draft, clash, unread } = seed
  /** The chosen sides, for the server version they were chosen over. */
  let choices:
    | {
        readonly at: DraftBase
        readonly sides: Readonly<Record<string, LinesSide>>
      }
    | undefined
  let leftOut: readonly LeftOut[] = []
  // Лише посилання на власну спробу: її стан і дії дає журнал ядра.
  let own: OwnAttempt | undefined
  const listeners = new Set<() => void>()

  const statusNow = () => own && mutationStatus(own.mutation)
  const factsOf = (
    snapshot: Snapshot,
    status: MutationStatus | undefined
  ): DraftFacts => ({
    row: snapshot.row,
    purged: snapshot.status === "purged",
    editable: snapshot.editable,
    own: status,
    ownLines: own?.lines,
    clash,
    entry,
  })

  let last:
    | {
        readonly draft: Draft
        readonly clash: boolean
        readonly leftOut: readonly LeftOut[]
        readonly unread: UnreadLines | undefined
        readonly choices: typeof choices
        readonly snapshot: Snapshot
        readonly status: MutationStatus | undefined
        readonly handlerFailed: boolean
        readonly filling: FormFill
        readonly state: FormState
      }
    | undefined
  function getState(): FormState {
    const snapshot = reader.getSnapshot()
    const status = statusNow()
    const handlerFailed = runner?.failed ?? false
    const filling = fillView(fill)
    if (
      last === undefined ||
      last.filling !== filling ||
      last.draft !== draft ||
      last.clash !== clash ||
      last.leftOut !== leftOut ||
      last.unread !== unread ||
      last.choices !== choices ||
      last.snapshot !== snapshot ||
      last.status !== status ||
      // Після відкату чернетка та сама: без цього збою не видно.
      last.handlerFailed !== handlerFailed
    )
      last = {
        draft,
        clash,
        leftOut,
        unread,
        choices,
        snapshot,
        status,
        handlerFailed,
        filling,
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
      const result = run()
      // Останнім: запит несе чернетку, якою її лишив перехід.
      if (depth === 1) fill?.pump()
      return result
    } finally {
      depth--
      emit()
      if (depth === 0) runner?.report()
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
    choices = undefined
    runner?.clear()
    hold(undefined)
  }

  let release: (() => void) | undefined
  let unwatch: (() => void) | undefined
  function watch() {
    unwatch?.()
    unwatch =
      own === undefined || release === undefined
        ? undefined
        : onMutationStatus(own.mutation, () => {
            settleUnknown()
            emit()
          })
  }
  function hold(attempt: OwnAttempt | undefined) {
    own = attempt
    watch()
  }
  // Значення чернетки належать рядку, якого людина вже не бачить: скидання — до
  // сповіщення, а не після нього, бо слухач може застати вже знову живий рядок.
  function dropPurged() {
    const { state } = valueShow(factsOf(reader.getSnapshot(), undefined))
    if (state !== "purged") return
    if (unread !== undefined && Object.keys(unread.sent).length > 0)
      unread = { ...unread, sent: {} }
    runner?.clear()
    if (own !== undefined || hasEdits(draft) || leftOut.length > 0) drop()
  }

  /*
   * Наслідок спроби без правок невідомий: судить рядок, який ядро перечитало
   * після неї. Став таким, якого просили, — успіх: губити тут нічого. З правками
   * такого судження немає: `posted` не доводить, що записано саме введене.
   */
  function settleUnknown() {
    const done = own === undefined || own.carries ? undefined : DONE[own.action]
    if (done === undefined) return
    const status = statusNow()
    if (status?.state !== "unknown") return
    const { row } = valueShow(factsOf(reader.getSnapshot(), undefined))
    const facts = recordFacts(row?.values, writer)
    if (done.posted !== undefined && done.posted !== facts.posted) return
    if (done.marked !== undefined && done.marked !== facts.marked) return
    // Зняття відмови сповіщає слухачів: спробу відпускаємо раніше.
    hold(undefined)
    status.dismiss()
  }

  /*
   * Рядки після власного запису: доки їх не прочитано, правка затерла б мовчки
   * те, що змінив `beforeWrite`, навіть у ТЧ, якої спроба не несла.
   */
  const readAfterWrite = (snapshot: Snapshot) => {
    const { over } = unread ?? {}
    const seen = draftBase(snapshot.version, snapshot.versionEpoch)
    return over === undefined
      ? true
      : seen !== undefined && rowNewerThanBase(seen, over)
  }
  function lookAtLines() {
    if (unread === undefined) return
    const snapshot = reader.getSnapshot()
    if (
      valueShow(factsOf(snapshot, undefined)).row !== undefined &&
      linesRead(sections, snapshot) &&
      readAfterWrite(snapshot)
    )
      unread = undefined
  }
  /** Черга обробника могла чекати саме цих рядків. */
  function runWaiting() {
    // Усередині переходу її виконає він сам, над уже повною чернеткою.
    if (runner !== undefined && depth === 0)
      transition(() => runner.drain(hostNow()))
  }

  /** The shown lines: entered, just sent, or of the server. */
  const linesOf = (
    section: CatalogEntrySection,
    snapshot: Snapshot
  ): readonly DraftLine[] => {
    const { name } = section
    const sent = linesComplete(name, snapshot)
      ? undefined
      : entryOf(unread?.sent ?? {}, name)
    return (
      entryOf(draft.sections, name)?.lines ??
      sent ??
      linesInOrder(section, entryOf(snapshot.tabularSections, name)?.lines)
    )
  }

  /** The draft as the form code sees it; its writes stand over the row of `seen`. */
  function hostOf(
    seen: DraftBase | undefined,
    unseenAnswer: WritableAnswer = "stale-row"
  ): FormHost {
    const rowNow = () => valueShow(factsOf(reader.getSnapshot(), undefined)).row
    const linesReady = () => {
      const snapshot = reader.getSnapshot()
      return sections.every(({ name }) => {
        // `ahead` мине лише зі скасуванням, тож чекати його — не кликати.
        const blocked = linesBlock(name, snapshot)
        return blocked !== "saving" && blocked !== "unread"
      })
    }
    return {
      key: reader.getSnapshot().row?.key,
      shown: rowNow() !== undefined,
      linesReady,
      ready: () => linesReady() && mutationState(statusNow()) !== "saving",
      takes: ({ update }) => update,
      takesLines: (name) => {
        const now = reader.getSnapshot()
        return (
          linesBlock(name, now) === undefined &&
          (entryOf(draft.sections, name) !== undefined || now.writable === "ok")
        )
      },
      replace: (name, lines, errors) => {
        const section = sections.find((one) => one.name === name)!
        dropServerSide(name)
        apply({
          type: "lines",
          section: name,
          edit: { type: "replace", lines, errors },
          lines: linesOf(section, reader.getSnapshot()),
          base: clash ? undefined : seen,
        })
      },
      filled: (kept) => runner?.filled(hostNow(), kept),
      perform: (action) => {
        const state = getState()
        if (action === "save" ? state.canSave : state.post !== undefined)
          send(action, seen)
      },
      draft: () => draft,
      header: () => ({ ...rowNow()?.values, ...draftValues(draft) }),
      lines: (name) =>
        linesOf(
          sections.find((section) => section.name === name)!,
          reader.getSnapshot()
        ),
      write: (change) => {
        if (change.section !== undefined)
          return (
            linesBlock(change.section, reader.getSnapshot()) ??
            enterLine(seen, change, unseenAnswer)
          )
        // Поле, яке пише лише створення, людині закриває екран, а коду — ніхто:
        // запис відмовив би цілій чернетці.
        const attribute = entry.attributes.find((a) => a.name === change.field)
        return attribute?.update === false
          ? "fixed"
          : enterField(seen, change, unseenAnswer)
      },
      checkpoint: () => {
        const before = { draft, choices }
        return () => ({ draft, choices } = before)
      },
    }
  }
  /** Поза станом форми: значення читають із показаного зараз рядка. */
  const hostNow = () => {
    const { version, versionEpoch } = reader.getSnapshot()
    return hostOf(draftBase(version, versionEpoch))
  }

  /*
   * Масив, побудований не з рядків показаної версії, видалив би те, чого людина
   * не бачила. ТЧ, яку чернетка вже тримає, судить `conflict` збереження.
   */
  function linesBlock(
    name: string,
    { tabularSections, version, versionEpoch }: Snapshot
  ): LinesBlock | undefined {
    if (unread !== undefined || mutationState(statusNow()) === "saving")
      return "saving"
    if (entryOf(draft.sections, name) !== undefined) return undefined
    if (entryOf(tabularSections, name)?.complete !== true) return "unread"
    const seen = draftBase(version, versionEpoch)
    return seen === undefined || sameBase(draft.base, seen)
      ? undefined
      : "ahead"
  }

  function sectionOf(
    section: CatalogEntrySection,
    view: DraftView,
    snapshot: Snapshot
  ): Omit<FormSection, "choice"> & {
    readonly choice: Omit<LinesChoice, "choose"> | undefined
  } {
    const { name } = section
    const held = entryOf(view.sections, name)
    const server = entryOf(snapshot.tabularSections, name)
    const stored = linesInOrder(section, server?.lines)
    const complete = linesComplete(name, snapshot)
    const differences =
      held === undefined || view.state !== "conflict" || !complete
        ? undefined
        : compareLines(section, valuesOf(held.lines), valuesOf(stored))
    return {
      lines: linesOf(section, snapshot),
      edited: held !== undefined,
      blocked: linesBlock(name, snapshot),
      lineErrors: held?.errors ?? {},
      error: entryOf(view.sectionErrors, name),
      server:
        held === undefined || view.state !== "conflict"
          ? undefined
          : differences === undefined
            ? { read: false }
            : { read: true, lines: stored, differences },
      choice:
        held === undefined || differences === undefined
          ? undefined
          : choiceOf(section, held, stored, differences, snapshot),
    }
  }

  const linesComplete = (name: string, snapshot: Snapshot) =>
    entryOf(snapshot.tabularSections, name)?.complete === true &&
    readAfterWrite(snapshot)

  /** The choice of the section, when someone else changed its lines too. */
  function choiceOf(
    section: CatalogEntrySection,
    { began }: DraftSection,
    stored: readonly DraftLine[],
    differences: LinesComparison,
    { version, versionEpoch }: Snapshot
  ): Omit<LinesChoice, "choose"> | undefined {
    if (
      differences.equal ||
      (began !== undefined &&
        linesUntouched(section, valuesOf(began), valuesOf(stored)))
    )
      return undefined
    const mineBlocked = losesUnknown(section, differences)
    // Вибір належить показаній версії: у новішій могли з'явитись чужі рядки,
    // яких людина не бачила.
    const seen = draftBase(version, versionEpoch)
    const chosen =
      choices !== undefined && seen !== undefined && sameBase(choices.at, seen)
        ? entryOf(choices.sides, section.name)
        : undefined
    return {
      mineBlocked,
      chosen: chosen === "mine" && mineBlocked ? undefined : chosen,
    }
  }

  function stateOf(
    snapshot: Snapshot,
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
    const serverUnknown = new Set(
      [...view.edited].filter(
        (field) =>
          view.serverRead &&
          shown !== undefined &&
          isUnknownValue(shown.values, field)
      )
    )
    const shownSections =
      shown === undefined
        ? []
        : sections.map((section) => {
            const { choice, ...rest } = sectionOf(section, view, snapshot)
            return {
              section,
              shown: {
                ...rest,
                choice:
                  choice === undefined
                    ? undefined
                    : {
                        ...choice,
                        choose: (side: LinesSide) =>
                          choose(section.name, side, choice.mineBlocked),
                      },
              } satisfies FormSection,
            }
          })
    const choose = (name: string, side: LinesSide, mineBlocked: boolean) =>
      (side === "server" || !mineBlocked) &&
      seen !== undefined &&
      consent(() => {
        const before =
          choices !== undefined && sameBase(choices.at, seen)
            ? choices.sides
            : {}
        choices = { at: seen, sides: { ...before, [name]: side } }
        return true
      })()
    const held = shownSections.filter(({ shown }) => shown.edited)
    // Без вибору нова база мовчки затерла б чужі рядки.
    const undecided =
      view.state !== "conflict"
        ? []
        : held.filter(
            ({ shown: { server, choice } }) =>
              server?.read !== true ||
              (choice !== undefined && choice.chosen === undefined)
          )
    const transfer =
      view.serverRead &&
      undecided.length === 0 &&
      serverUnknown.size === 0 &&
      (view.edited.size > 0 || held.length > 0) &&
      seen !== undefined &&
      (held.length === 0 || snapshot.writable === "ok") &&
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
            apply({
              type: "rebase",
              base: seen,
              drop: fixed,
              lines: Object.fromEntries(
                held.map(({ section, shown: { server, choice } }) => [
                  section.name,
                  choice?.chosen === "server" || server?.read !== true
                    ? undefined
                    : server.lines,
                ])
              ),
            })
            choices = undefined
            hold(undefined)
            runner?.rebase(hostOf(seen))
            return true
          }
        : undefined
    const { dismiss, retry } = actions
    const { posted, marked } = recordFacts(shown?.values, writer)
    const posts = posted !== undefined
    const marks = writer.marking?.set !== undefined
    // Дія без правок іде від показаної версії, з правками — від бази чернетки.
    const free =
      !hasEdits(draft) &&
      (view.state === "idle" || view.state === "failed") &&
      snapshot.editable &&
      seen !== undefined

    const state: FormState = Object.freeze({
      stage: "existing",
      created: true,
      key: snapshot.row?.key,
      state: view.state,
      unsent: view.unsent,
      base: view.base,
      shown,
      values: view.values,
      sections: Object.fromEntries(
        shownSections.map(({ section, shown }) => [section.name, shown])
      ),
      transferBlockedBy: new Set(undecided.map(({ section }) => section.name)),
      edited: view.edited,
      fieldErrors: view.fieldErrors,
      ...(view.error === undefined ? {} : { error: view.error }),
      reasons: view.reasons,
      reasonsTotal: view.reasonsTotal,
      reasonsCut: view.reasonsCut,
      canSave: view.canSave,
      storeAhead: view.storeAhead,
      serverRead: view.serverRead,
      change: (changes: readonly FormChange[], commit?: boolean) =>
        enter(seen, changes, commit, unseen(snapshot.writable)),
      handlerFailed: runner?.failed ?? false,
      fill: fillView(fill),
      cancel: view.canCancel ? consent(cancel) : undefined,
      transfer: transfer && consent(transfer),
      dismiss: dismiss && consent(dismiss),
      retry:
        // Власну дію повторює її ж кнопка.
        view.canRetry && status === undefined && retry !== undefined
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
      reread:
        reader.reread !== undefined &&
        unread !== undefined &&
        view.state !== "purged" &&
        snapshot.status !== "loading" &&
        snapshot.status !== "refreshing"
          ? consent(() => {
              void reader.reread?.()
              return true
            })
          : undefined,
      action: ownAttempt(status) && own?.action,
      carried: ownAttempt(status) !== undefined && own?.carries === true,
      posted,
      postBlocked: posts && !posted && marked ? "deletion-marked" : undefined,
      post:
        posts && !posted && !marked && (free || view.canSave)
          ? consent(() => {
              runner?.complete(hostOf(seen))
              fill?.pump()
              // Запис обробника міг не пройти кодек: судить уже новий стан.
              return (
                getState().post !== undefined &&
                (fill?.keep("post") || send("post", seen))
              )
            })
          : undefined,
      unpost:
        posts && posted && free
          ? consent(() => send("unpost", seen))
          : undefined,
      marked,
      mark:
        marked === false && marks && free
          ? consent(() => send("mark", seen))
          : undefined,
      unmark:
        marked === true && marks && free
          ? consent(() => send("unmark", seen))
          : undefined,
    })
    return state
  }

  function enter(
    seen: DraftBase | undefined,
    changes: readonly FormChange[],
    commit = false,
    unseenAnswer: WritableAnswer = "stale-row"
  ): readonly FormAnswer[] {
    checkSections(entry, changes)
    return transition(() => {
      const before = reader.getSnapshot()
      const { state: show } = valueShow(factsOf(before, undefined))
      for (const { section } of changes) {
        const blocked =
          section === undefined ? undefined : linesBlock(section, before)
        // Невидимому рядку відповідає ядро: чому, скаже кожна зміна.
        if (blocked === "saving" || (blocked && show === "shown"))
          return changes.map(() => blocked)
      }
      const enterOne = (one: FormChange) =>
        one.section === undefined
          ? enterField(seen, one, unseenAnswer)
          : enterLine(seen, one, unseenAnswer)
      return runner === undefined
        ? changes.map(enterOne)
        : runner.change(hostOf(seen, unseenAnswer), changes, commit, enterOne)
    })
  }

  function enterField(
    seen: DraftBase | undefined,
    { field, value, error }: FormFieldChange,
    unseenAnswer: WritableAnswer
  ): FormAnswer {
    const now = reader.getSnapshot()
    const held = Object.hasOwn(draft.fields, field)
    const { state: show, row } = valueShow(factsOf(now, undefined))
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
      shown: entryOf(row?.values ?? {}, field),
      ...(error === undefined ? {} : { error }),
      // Базу розбіжності дає лише згода людини, а не чергова правка.
      base: clash ? undefined : seen,
    })
    return "ok"
  }

  // «Серверна» — згода втратити рядки, якими вони були: набране після неї
  // перенесення прибрало б мовчки. «Мої» набране лишають.
  function dropServerSide(section: string) {
    if (choices?.sides[section] !== "server") return
    choices = {
      ...choices,
      sides: Object.fromEntries(
        Object.entries(choices.sides).filter(([name]) => name !== section)
      ),
    }
  }

  function enterLine(
    seen: DraftBase | undefined,
    change: FormLineChange,
    unseenAnswer: WritableAnswer
  ): FormAnswer {
    const now = reader.getSnapshot()
    if (valueShow(factsOf(now, undefined)).state !== "shown")
      return unseen(now.writable)
    const section = sections.find(({ name }) => name === change.section)!
    const held = entryOf(draft.sections, section.name)
    if (held === undefined) {
      if (now.writable !== "ok") return now.writable
      if (seen === undefined) return unseenAnswer
      // Кадр відстав від сховища: рядки, над якими іде правка, людина не бачила.
      const stored = draftBase(now.version, now.versionEpoch)
      if (stored === undefined || !sameBase(seen, stored)) return "stale-row"
    }
    const lines =
      held?.lines ??
      linesInOrder(section, entryOf(now.tabularSections, section.name)?.lines)
    const edit = lineEdit(section, change, lines)
    if (typeof edit === "string") return edit
    dropServerSide(section.name)
    apply({
      type: "lines",
      section: section.name,
      edit,
      lines,
      base: clash ? undefined : seen,
    })
    return "ok"
  }

  /*
   * Нове поле, показане старішим станом, над чернеткою з новішою базою: база
   * мусить стати старшою, інакше чужу зміну цього поля, якої людина не бачила,
   * збереження мовчки затерло б. Судити базу за рядком сховища не можна: рядок
   * міг підняти власний запис, відповідь якого ще летить. Рядок лише каже, що
   * показана пара вже не поточна: між епохами «новіша» не має напряму.
   */
  function keepSeen(seen: ReturnType<typeof draftBase>, { row }: Snapshot) {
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

  /*
   * Номер рядка у відмові рахує сервер: за посланими рядками, а неназвану ТЧ —
   * за збереженими. Їх форма знає, лише коли показує саме ту версію, над якою
   * йде запис; інакше ТЧ тут немає, і причина рядка стає причиною всієї ТЧ.
   */
  function countedLines(base: DraftBase): LinesBySection {
    const snapshot = reader.getSnapshot()
    const seen = draftBase(snapshot.version, snapshot.versionEpoch)
    const stored = seen !== undefined && sameBase(seen, base)
    return {
      ...Object.fromEntries(
        sections
          .filter(({ name }) => stored && linesComplete(name, snapshot))
          .map((section) => [
            section.name,
            linesInOrder(
              section,
              entryOf(snapshot.tabularSections, section.name)?.lines
            ),
          ])
      ),
      ...draftLines(draft),
    }
  }

  /** The attempt of every action: what it carries, its refusal and success are one. */
  function send(action: FormAction, seen?: DraftBase): boolean {
    const content = contentOf(draft, sections)
    const lines = draftLines(draft)
    const base = content === undefined ? seen : draft.base
    if (base === undefined) return false
    const counted = countedLines(base)
    leftOut = []
    const refused = statusNow()
    hold(undefined)
    // Покриття ядра знімає лише відмову, усі поля якої несе нова спроба, тож
    // свою контролер знімає сам. Долю іншої відмови невідомо або вирішено.
    if (refused?.state === "failed" && refused.error.fate === "not_applied")
      refused.cancel()
    const { version: expectedVersion, ...epoch } = base
    apply({ type: "sent" })
    const { generation, sent } = draft
    const mutation = run(action, content, { expectedVersion, ...epoch })
    const attempt = {
      mutation,
      action,
      carries: content !== undefined,
      lines: counted,
    }
    hold(attempt)
    void mutation.settled.then((result) => {
      // Відмову з її діями показує журнал; успіх — бухгалтерія чернетки.
      if (!result.ok) {
        if (own === attempt)
          transition(() => {
            apply({ type: "refused" })
            settleUnknown()
            runner?.drain(hostNow())
          })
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
          base: sameBase(draft.base, base)
            ? draftBase(result.writtenVersions.at(-1), result.versionEpoch)
            : undefined,
        })
        if (own === attempt) hold(undefined)
        if (draft.generation === generation) runner?.saved(sent)
        // Після втрати доступу чернетка вже інша: послане показувати не можна.
        unread = {
          sent:
            draft.generation === generation
              ? { ...unread?.sent, ...lines }
              : {},
          over: base,
        }
        lookAtLines()
        runner?.drain(hostNow())
      })
    })
    return true
  }

  function run(
    action: FormAction,
    content: FormContent | undefined,
    base: FormBase
  ): Mutation {
    const { posting, marking } = writer
    if (action === "save") return writer.update(content ?? { values: {} }, base)
    if (action === "mark" || action === "unmark") {
      if (marking?.set === undefined)
        throw new Error("form: no marking in the ports")
      return marking.set(action === "mark", base)
    }
    if (posting === undefined) throw new Error("form: no posting in the ports")
    return action === "post"
      ? posting.post(content, base)
      : posting.unpost(base)
  }

  fill?.attach({
    host: hostNow,
    active: () => listeners.size > 0,
    transition,
  })
  lookAtLines()
  return {
    getState,
    enter,
    subscribe(listener) {
      const entry = () => listener()
      if (listeners.size === 0) {
        release = reader.subscribe(() => {
          dropPurged()
          lookAtLines()
          settleUnknown()
          runWaiting()
          if (depth === 0) fill?.pump()
          emit()
        })
        dropPurged()
        lookAtLines()
        runWaiting()
        settleUnknown()
        watch()
      }
      const first = listeners.size === 0
      listeners.add(entry)
      if (first) {
        fill?.pump()
        heard = getState()
      }
      return () => {
        if (!listeners.delete(entry) || listeners.size > 0) return
        release?.()
        release = undefined
        fill?.pause()
        watch()
      }
    },
    save() {
      return transition(() => {
        runner?.complete(hostNow())
        fill?.pump()
        return getState().canSave && (fill?.keep("save") || send("save"))
      })
    },
    commit() {
      if (runner !== undefined) transition(() => runner.complete(hostNow()))
    },
    handlerReady() {
      if (runner !== undefined) transition(() => runner.drain(hostNow()))
    },
    atRisk() {
      const status = statusNow()
      const now = { ...reader.now(), own: status }
      const { editable } = reader.getSnapshot()
      return atRisk({
        ...now,
        draft: draftView(draft, { ...now, entry, editable }),
        carries: own?.carries ?? true,
      })
    },
  }
}

/**
 * A controller of an existing row with no edits, over its `reader`: a
 * `cardReader` with every tabular section of `entry`, because the lines of one
 * it leaves out stay blocked.
 */
export function createFormController(
  ports: FormCodePorts & {
    /** The object, as the client catalog describes it. */
    readonly entry: CatalogEntry
    readonly reader: FormReader
    readonly writer: FormWriter
  }
): FormController
/** A controller of a new record, see {@link NewRecordPorts}. */
export function createFormController(ports: NewRecordPorts): FormController
// Дві сигнатури, а не об'єднання: порти запису різняться кількістю аргументів,
// і викликач інакше мусив би сам писати їхні типи.
export function createFormController(
  ports:
    | (FormCodePorts & {
        readonly entry: CatalogEntry
        readonly reader: FormReader
        readonly writer: FormWriter
      })
    | NewRecordPorts
): FormController {
  if ("target" in ports) return newRecord(ports)
  const { entry, reader, writer } = ports
  const fill = fillRunner(entry, ports, false)
  const runner = handlerRunner(entry, ports, fill)
  return existingForm({ entry, reader, writer, runner, fill })
}
