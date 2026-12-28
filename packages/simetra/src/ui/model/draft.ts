import {
  rowNewerThanBase,
  type Mutation,
  type MutationResult,
  type MutationStatus,
  type RowMutation,
  type RowView,
} from "simetra/data"
import type { CommandError } from "simetra/model"
import { valueShow, type ShowFacts, type ShownRow } from "./basis"
import type { Line } from "./lines"
import {
  refusalPlaces,
  refusalReasons,
  type RefusalPlace,
  type RefusalTarget,
} from "./refusal-places"

/**
 * The state of a card draft (P4-D spec §5.2, `docs/architecture/page-hosts.md` «Чернетка картки»): `saving` while
 * the own mutation waits or is in flight, `failed` / `conflict` / `unknown`
 * from its status in the journal (`useMutation`). Without an own mutation a
 * draft with edits is `idle`, and one without edits (a remounted card) shows
 * the row's mutation. `purged` after the view was purged or the row became
 * `removed` (the draft is dropped), `hidden` while the values are hidden by
 * rights (the draft is kept, nothing is shown).
 */
export type CardDraftState =
  "idle" | "saving" | "failed" | "conflict" | "unknown" | "purged" | "hidden"

/**
 * A refusal of a write: of the server or the transport, or before the
 * transport (`data.journal-full`, a closed runtime, `data.mutation-erased`).
 */
export type CardWriteError = Extract<MutationResult, { ok: false }>["error"]

/** One edited field: its value, the revision of its last edit, the codec refusal of the input. */
export interface DraftField {
  readonly value: unknown
  readonly revision: number
  /** The revision that last made the value another: the same value entered again is an edit, not a change. */
  readonly changed: number
  readonly error?: CommandError
}

/**
 * One line of an edited tabular section, named by its key. A `SectionLine` of
 * a card fits as it is; an entered line is not one, because its values are not
 * frozen server values.
 */
export interface DraftLine {
  readonly key: string
  readonly values: Line
}

/** Lines by section name. */
export type LinesBySection = Readonly<Record<string, readonly DraftLine[]>>

/** When the lines of an edited section last became other ones. */
export interface LineChanges {
  /** Any change: of a value, of the set of lines or of their order. */
  readonly any: number
  /** By line key and attribute; a cell that is not here was not changed. */
  readonly cells: Readonly<Record<string, Readonly<Record<string, number>>>>
}

/**
 * One edited tabular section: a single value of the draft with a single
 * revision. An empty array is an edit too: the user removed every line.
 */
export interface DraftSection {
  /** Every line in the shown order. */
  readonly lines: readonly DraftLine[]
  /** The revision of the last edit of any of its lines or of their order. */
  readonly revision: number
  readonly changed: LineChanges
  /** The codec refusals by line key and attribute; a line without one is absent. */
  readonly errors: Readonly<
    Record<string, Readonly<Record<string, CommandError>>>
  >
  /**
   * The server lines the edit began from: against them the transfer tells
   * whether someone else changed the section. `undefined` — not known: the
   * document was found after a lost answer, or an attempt has replaced them.
   */
  readonly began: readonly DraftLine[] | undefined
}

/** One edit of the lines of a section; a line is named by its key, never by its place. */
export type LineEdit =
  | {
      readonly type: "cell"
      readonly rowId: string
      readonly attribute: string
      readonly value: unknown
      /** The codec refusal of the input, if any. */
      readonly error?: CommandError
    }
  /** A new last line; the caller gives its key. */
  | { readonly type: "add"; readonly line: DraftLine }
  | { readonly type: "remove"; readonly rowId: string }
  /** A new order: a line it does not name stays, after the named ones. */
  | { readonly type: "order"; readonly rowIds: readonly string[] }
  /** The whole section anew, as the answer of the server fills it. */
  | ({ readonly type: "replace" } & Pick<DraftSection, "lines" | "errors">)

/**
 * The base of a draft: a confirmed row version with the row version epoch it
 * belongs to; no epoch — the row has none. A number is comparable only within
 * its epoch, so the two are kept, moved and sent together.
 */
export interface DraftBase {
  readonly version: number
  readonly versionEpoch?: string
}

/** The whole state of a draft: immutable, the only place its edits live. */
export interface Draft {
  readonly fields: Readonly<Record<string, DraftField>>
  /**
   * The edited tabular sections. Apart from {@link fields}: a section may have
   * the name of a field.
   */
  readonly sections: Readonly<Record<string, DraftSection>>
  /** The confirmed version the draft is based on; `undefined` without edits. */
  readonly base: DraftBase | undefined
  /** The revision counter: every edit is a new revision. */
  readonly revision: number
  /** The revision the last attempt was sent with. */
  readonly sent: number
  /**
   * The revision the draft had when the refusal of the last attempt came;
   * `undefined` — none came yet. An edit made before it did not answer it.
   */
  readonly refused: number | undefined
  /** The generation of the draft: an answer to an attempt of an older one is ignored. */
  readonly generation: number
}

/** A transition of a {@link Draft}. */
export type DraftEvent =
  | {
      readonly type: "edit"
      readonly field: string
      readonly value: unknown
      /**
       * The value the user sees: what the edit is made over while the draft
       * does not hold the field yet. `undefined` — not known: the edit is then
       * a change, whatever it enters.
       */
      readonly shown?: unknown
      /** The codec refusal of the input, if any. */
      readonly error?: CommandError
      /** The confirmed row version the user sees: the base of a new draft. */
      readonly base: DraftBase | undefined
    }
  | {
      readonly type: "lines"
      readonly section: string
      readonly edit: LineEdit
      /**
       * The lines the user sees: what the edit is made over while the draft
       * does not hold the section yet; not read once it does.
       */
      readonly lines: readonly DraftLine[]
      /** As in `edit`. */
      readonly base: DraftBase | undefined
    }
  /** Holds a section as edited whatever the server has: the user has to see that they differ. */
  | ({ readonly type: "section"; readonly section: string } & Pick<
      DraftSection,
      "lines" | "errors"
    >)
  /** An attempt leaves with every edit made so far. */
  | { readonly type: "sent" }
  /** The last attempt was refused, and the user can see it from now on. */
  | { readonly type: "refused" }
  /** An attempt succeeded: {@link Draft.generation} and {@link Draft.sent} as they were when it left. */
  | {
      readonly type: "confirmed"
      readonly generation: number
      readonly sent: number
      /** The version the own write left, when known: from its result, not from a row. */
      readonly base: DraftBase | undefined
    }
  /** «Transfer my changes»: the user accepted the shown server row as the new base. */
  | {
      readonly type: "rebase"
      readonly base: DraftBase
      /** The fields nothing can write any more: the user saw their difference. */
      readonly drop?: ReadonlySet<string>
      /**
       * What becomes of the held sections: the server lines the kept one stands
       * over from now on; `undefined` — the user took the server lines, the
       * section is dropped. A section not named stays as it is.
       */
      readonly lines?: Readonly<
        Record<string, readonly DraftLine[] | undefined>
      >
    }
  /** Drops every edit and starts a new generation. */
  | { readonly type: "reset" }

const pairOf = (
  version: number,
  versionEpoch: string | undefined
): DraftBase => ({
  version,
  ...(versionEpoch === undefined ? {} : { versionEpoch }),
})

/** The pair as a whole: without a number an epoch is no base. */
export const draftBase = (
  version: number | undefined,
  versionEpoch: string | undefined
): DraftBase | undefined =>
  version === undefined ? undefined : pairOf(version, versionEpoch)

/** An empty draft of `generation`. */
export const freshDraft = (generation: number): Draft => ({
  fields: {},
  sections: {},
  base: undefined,
  revision: 0,
  sent: 0,
  refused: undefined,
  generation,
})

interface Revised {
  readonly revision: number
}

/** Правки, зроблені після ревізії `revision`: одне правило для полів і ТЧ. */
const editedAfter = <T extends Revised>(
  edits: Readonly<Record<string, T>>,
  revision: number
): Record<string, T> =>
  Object.fromEntries(
    Object.entries(edits).filter(([, edit]) => edit.revision > revision)
  )

/** The draft holds an edit of a field or of a section made after `revision`; by default — any. */
export const hasEdits = (
  { fields, sections }: Pick<Draft, "fields" | "sections">,
  revision = 0
): boolean =>
  [...Object.values(fields), ...Object.values(sections)].some(
    (edit) => edit.revision > revision
  )

/** База є лише в чернетки з правками. */
const withBase = (draft: Draft, base: DraftBase | undefined): Draft => ({
  ...draft,
  base: hasEdits(draft) ? base : undefined,
})

// Лише власне поле: ім'я ТЧ чи реквізиту може збігтися з полем прототипу.
export const entryOf = <T>(map: Readonly<Record<string, T>>, name: string) =>
  Object.hasOwn(map, name) ? map[name] : undefined

const without = <T>(
  map: Readonly<Record<string, T>>,
  name: string
): Record<string, T> =>
  Object.fromEntries(Object.entries(map).filter(([key]) => key !== name))

type LinesOf = Pick<DraftSection, "lines" | "errors">

/** ТЧ після правки; той самий об'єкт, коли правка нічого не міняє. */
function editLines(section: LinesOf, edit: LineEdit): LinesOf {
  const { lines, errors } = section
  const has = (key: string) => lines.some((line) => line.key === key)
  switch (edit.type) {
    case "cell": {
      const { rowId, attribute, value, error } = edit
      // Рядок уже видалено: правка з запізненням його не повертає.
      if (!has(rowId)) return section
      const ofLine = {
        ...without(entryOf(errors, rowId) ?? {}, attribute),
        ...(error === undefined ? {} : { [attribute]: error }),
      }
      const others = without(errors, rowId)
      return {
        lines: lines.map((line) =>
          line.key === rowId
            ? { key: rowId, values: { ...line.values, [attribute]: value } }
            : line
        ),
        errors:
          Object.keys(ofLine).length === 0
            ? others
            : { ...others, [rowId]: ofLine },
      }
    }
    case "add": {
      const { key, values } = edit.line
      // Повтор того самого додавання не сміє стерти вже введене в рядок.
      if (has(key)) return section
      return { lines: [...lines, { key, values: { ...values } }], errors }
    }
    case "remove": {
      const { rowId } = edit
      if (!has(rowId)) return section
      return {
        lines: lines.filter((line) => line.key !== rowId),
        errors: without(errors, rowId),
      }
    }
    case "replace":
      return { lines: edit.lines, errors: edit.errors }
    case "order": {
      const place = new Map<string, number>()
      for (const rowId of edit.rowIds)
        if (!place.has(rowId)) place.set(rowId, place.size)
      // Сортування, а не збирання за списком: рядка воно не загубить, хоч що
      // названо, а неназвані лишає після названих у їхньому порядку.
      const placeOf = ({ key }: DraftLine) => place.get(key) ?? place.size
      const ordered = [...lines].sort((a, b) => placeOf(a) - placeOf(b))
      return ordered.every((line, i) => line === lines[i])
        ? section
        : { lines: ordered, errors }
    }
  }
}

interface Entered {
  readonly value: unknown
  readonly error?: CommandError | undefined
}

/** Одне значення й один вирок кодека. */
// Тотожність, а не рівність за типом реквізиту: `fill` відсіює рівне ще до
// чернетки, а незачеплені клітинки лишає тими самими.
const sameEntry = (a: Entered, b: Entered): boolean =>
  Object.is(a.value, b.value) &&
  (a.error === undefined) === (b.error === undefined)

/**
 * The changes after the lines `before` became `after`. A line that left takes
 * its cells along; a new one has none, because no refusal is about it.
 */
function changedLines(
  before: LinesOf,
  after: LinesOf,
  { any, cells }: LineChanges,
  revision: number
): LineChanges {
  const were = new Map(before.lines.map((line) => [line.key, line]))
  let changed =
    before.lines.length !== after.lines.length ||
    after.lines.some(({ key }, i) => key !== before.lines[i]!.key)
  const next = after.lines.flatMap((line) => {
    const { key, values } = line
    const was = were.get(key)
    const kept = entryOf(cells, key)
    if (was === undefined) return []
    const errors = entryOf(after.errors, key)
    const hadErrors = entryOf(before.errors, key)
    const names =
      was === line && errors === hadErrors
        ? []
        : [
            ...new Set(
              [values, was.values, errors ?? {}, hadErrors ?? {}].flatMap(
                Object.keys
              )
            ),
          ].filter((name) => {
            const cellOf = (from: Line, refused: typeof errors) => ({
              // Рядок без ключа реквізиту порожній, а `undefined` у ньому —
              // значення, якого каталог не знає.
              value: Object.hasOwn(from, name) ? from[name] : null,
              error: entryOf(refused ?? {}, name),
            })
            return !sameEntry(
              cellOf(values, errors),
              cellOf(was.values, hadErrors)
            )
          })
    if (names.length === 0) return kept === undefined ? [] : [[key, kept]]
    changed = true
    return [
      [
        key,
        {
          ...kept,
          ...Object.fromEntries(names.map((name) => [name, revision])),
        },
      ],
    ]
  })
  return {
    any: changed ? revision : any,
    cells: Object.fromEntries(next) as LineChanges["cells"],
  }
}

/** The draft after `event`; the same object when the event changes nothing. */
export function reduceDraft(draft: Draft, event: DraftEvent): Draft {
  switch (event.type) {
    case "edit": {
      const revision = draft.revision + 1
      const { field, value, error } = event
      const before = entryOf(draft.fields, field) ?? {
        value: event.shown,
        changed: 0,
      }
      return {
        ...draft,
        // База — версія, яку користувач бачив на початку чернетки (#227).
        base: draft.base ?? event.base,
        revision,
        fields: {
          ...draft.fields,
          [field]: {
            value,
            revision,
            changed: sameEntry(before, { value, error })
              ? before.changed
              : revision,
            ...(error === undefined ? {} : { error }),
          },
        },
      }
    }
    case "lines": {
      const held = entryOf(draft.sections, event.section)
      // Показані рядки — основа лише першої правки: далі ТЧ живе в чернетці, і
      // рядки старішого стану затерли б уведене.
      const before: LinesOf = held ?? { lines: event.lines, errors: {} }
      const after = editLines(before, event.edit)
      if (after === before) return draft
      const revision = draft.revision + 1
      return {
        ...draft,
        base: draft.base ?? event.base,
        revision,
        sections: {
          ...draft.sections,
          [event.section]: {
            ...after,
            revision,
            changed: changedLines(
              before,
              after,
              held?.changed ?? { any: 0, cells: {} },
              revision
            ),
            began: held === undefined ? event.lines : held.began,
          },
        },
      }
    }
    case "section": {
      const revision = draft.revision + 1
      const { section, lines, errors } = event
      return {
        ...draft,
        revision,
        sections: {
          ...draft.sections,
          [section]: {
            lines,
            errors,
            revision,
            changed: { any: revision, cells: {} },
            began: undefined,
          },
        },
      }
    }
    case "sent":
      return { ...draft, sent: draft.revision, refused: undefined }
    case "refused":
      return { ...draft, refused: draft.revision }
    case "confirmed": {
      if (event.generation !== draft.generation) return draft
      // Успіх ревізії A: усе, змінене після A, лишається над новою базою.
      return withBase(
        {
          ...draft,
          fields: editedAfter(draft.fields, event.sent),
          // Рядки, з яких почалась правка, замінив власний запис.
          sections: Object.fromEntries(
            Object.entries(editedAfter(draft.sections, event.sent)).map(
              ([name, section]) => [name, { ...section, began: undefined }]
            )
          ),
        },
        event.base ?? draft.base
      )
    }
    case "rebase": {
      const { base, drop, lines = {} } = event
      const fields = Object.fromEntries(
        Object.entries(draft.fields).filter(
          ([name]) => drop?.has(name) !== true
        )
      )
      const sections = Object.fromEntries(
        Object.entries(draft.sections).flatMap(([name, section]) => {
          if (!Object.hasOwn(lines, name)) return [[name, section]]
          const began = lines[name]
          return began === undefined ? [] : [[name, { ...section, began }]]
        })
      )
      return withBase({ ...draft, fields, sections }, base)
    }
    case "reset":
      return freshDraft(draft.generation + 1)
  }
}

/** The header values an attempt sends: every edited field. */
export function draftValues(draft: Draft): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(draft.fields).map(([name, field]) => [name, field.value])
  )
}

/** The mutation a draft shows: its own one, or the row's mutation. */
export type ShownMutation = MutationStatus | RowMutation

/*
 * Чия відмова на екрані (Р-475а-3): власна спроба; без спроби й без правок —
 * мутація рядка, бо інакше його відмова лишилась би без дій і тримала б місце
 * в журналі; правки без спроби чужої відмови не показують. Відмова, з якою
 * користувач уже щось зробив деінде (`settled`), — уже не спроба.
 */
function shownMutation(
  own: MutationStatus | undefined,
  row: RowView | undefined,
  edits: boolean
): ShownMutation | undefined {
  const attempt = own?.state === "settled" && !own.result.ok ? undefined : own
  if (attempt !== undefined || edits) return attempt
  return row !== undefined && row.state !== "removed" && "mutation" in row
    ? row.mutation
    : undefined
}

/** What a draft is shown over. */
export interface DraftFacts extends ShowFacts {
  /** The row may be edited now. */
  readonly editable: boolean
  /** The status of the draft's own mutation, while it holds one. */
  readonly own: MutationStatus | undefined
  /**
   * The lines the server counted the numbers of {@link own} by. A section that
   * is not here is not known: a reason of its line is about the whole section.
   */
  readonly ownLines?: LinesBySection | undefined
  /**
   * The edits differ from a row that may or may not come from this draft: a
   * `conflict` no mutation of the journal stands for. Such a draft has no base
   * until the user accepts the row.
   */
  readonly clash?: boolean
  /** The object of the row: what a refusal of the server may name. */
  readonly entry: RefusalTarget
}

/** The actions the core gives on the mutation a draft shows; no values of the row. */
export interface DraftActions {
  readonly retry: (() => Mutation | undefined) | undefined
  /** `true` — it took effect; `false` — the mutation is not in the shown state any more. */
  readonly cancel: (() => boolean) | undefined
  readonly dismiss: (() => boolean) | undefined
}

const NO_ACTIONS: DraftActions = {
  retry: undefined,
  cancel: undefined,
  dismiss: undefined,
}

/** What a card may show and do now, by its draft and {@link DraftFacts}. */
export interface DraftView {
  readonly state: CardDraftState
  /**
   * The draft holds edits that no own write in flight carries: made after it
   * left, or without one. Known while the row is `hidden` too.
   */
  readonly unsent: boolean
  /**
   * The confirmed version the draft is based on, with its epoch: those of the
   * row when the draft started. `expectedVersion` and `versionEpoch` of a
   * save; the pair moves only with an own success or «Transfer my changes», never with
   * a newer store version. `undefined` without {@link shown}; the draft keeps
   * its base for the write.
   */
  readonly base: DraftBase | undefined
  /**
   * The row the card may show now; `undefined` while there is none, or while
   * it is `hidden`, `removed` or the view is `purged`. The only answer to
   * «may a value reach the DOM»: {@link values}, {@link fieldErrors} and
   * {@link error} are empty without it, and a host renders the header, the
   * tabular sections and the hints from it alone.
   */
  readonly shown: ShownRow | undefined
  /** What the header fields show: the draft over {@link shown}. */
  readonly values: Readonly<Record<string, unknown>>
  /** The fields the draft holds. */
  readonly edited: ReadonlySet<string>
  /**
   * The edited tabular sections, with the codec refusals of their cells; empty
   * without {@link shown}, and the draft keeps them. A section that is not here
   * is not edited: show its server lines.
   */
  readonly sections: Readonly<Record<string, DraftSection>>
  /**
   * Refusals per field: a T0 codec refusal of the input, or the refusal of the
   * server about it; of several reasons the first open one of the field.
   */
  readonly fieldErrors: Readonly<Record<string, CommandError>>
  /**
   * The refusals of the server about a tabular section, by its name; of the
   * {@link reasons} only the first open one about the whole section.
   */
  readonly sectionErrors: Readonly<Record<string, CardWriteError>>
  /**
   * The refusal of the last save, when it has one; none once the field or the
   * section it is about was edited after the refusal came. With reasons it is
   * the whole refusal while any of {@link reasons} is open.
   */
  readonly error?: CardWriteError
  /**
   * The open reasons of the last refused write (`command.rejected`), also when
   * there is one, in the order they came. A reason closes when the value of its
   * place changes after the refusal came, whoever changes it, and stays closed
   * when the old value returns; a removed line takes its reasons along. A reason
   * without a place stays until the next write. Reasons do not block a save.
   * The same reason is the same object from state to state.
   */
  readonly reasons: readonly OpenReason[]
  /** How many reasons the refusal came with; `0` — none. */
  readonly reasonsTotal: number
  /** There were more reasons than a refusal carries: say that not all are shown. */
  readonly reasonsCut: boolean
  /**
   * «Save» is allowed now.
   */
  readonly canSave: boolean
  /**
   * The shown row is newer than {@link base} (a higher version, or another
   * version epoch whatever the number) outside `conflict` and `saving`
   * (there an own write may have raised the version): a host warns that a
   * save will give `conflict`. The base does not move.
   */
  readonly storeAhead: boolean
  /**
   * `conflict`: the re-read of the server row has landed (the shown row is
   * newer than {@link base}, as for {@link storeAhead}), so the shown server
   * value is the current one; always for a draft without edits, which has no
   * base to wait for.
   */
  readonly serverRead: boolean
  /**
   * `failed` without edits: the core gives a `retry` of the mutation of the
   * row, which this draft did not send. It sends the old values and needs no
   * write guard. With edits there is none: «Save» sends the current values,
   * and the core takes out the refusal they cover.
   */
  readonly canRetry: boolean
  /**
   * «Cancel» and «Discard all my changes» are allowed now: there are edits or a
   * refusal, and no write is in flight or of unknown fate.
   */
  readonly canCancel: boolean
  /** The core actions behind «Retry», «Cancel» and «Dismiss». */
  readonly actions: DraftActions
}

/*
 * Стан чернетки за станом мутації: успіх — `saving`, доки чернетка не скинула
 * збережених полів (тоді посилання зникає); відмова поза журналом (`refused`,
 * `dropped`) — `failed`.
 */
export function mutationState(
  status: ShownMutation | undefined
): CardDraftState {
  if (status === undefined) return "idle"
  switch (status.state) {
    case "queued":
    case "pending":
      return "saving"
    case "settled":
      return status.result.ok ? "saving" : "idle"
    case "refused":
    case "dropped":
      return "failed"
    default:
      return status.state
  }
}

function mutationActions(mutation: ShownMutation | undefined): DraftActions {
  if (mutation === undefined) return NO_ACTIONS
  return {
    retry: "retry" in mutation ? mutation.retry : undefined,
    cancel: "cancel" in mutation ? mutation.cancel : undefined,
    dismiss: "dismiss" in mutation ? mutation.dismiss : undefined,
  }
}

/**
 * The place of a reason in the form. A line is named by its key, so an edit of
 * the lines does not make it another line. Without `rowId` the reason is about
 * the whole section, also when the refusal named a line this form cannot find;
 * `field` is then the column it named. The line may be gone from the screen
 * when someone else removed it.
 */
export type ReasonPlace =
  | { readonly field: string; readonly section?: undefined }
  | {
      readonly section: string
      readonly rowId?: string
      readonly field?: string
    }

/** One reason a write was refused, while nobody answered it. */
export interface OpenReason {
  /** The number of the reason in `problems` of the refusal: its identity. */
  readonly index: number
  /** The refusal with this reason alone, as `refusalReasons` gives it. */
  readonly refusal: CardWriteError
  /** Absent — the reason is about the whole object. */
  readonly place?: ReasonPlace
}

function reasonPlace(
  place: RefusalPlace,
  lines: LinesBySection | undefined
): ReasonPlace {
  if (place.section === undefined) return place
  const { section, line, field } = place
  const rowId =
    line === undefined ? undefined : entryOf(lines ?? {}, section)?.[line]?.key
  return {
    section,
    ...(rowId === undefined ? {} : { rowId }),
    ...(field === undefined ? {} : { field }),
  }
}

const NO_REASONS: readonly OpenReason[] = []

/** За відмовою й рядками її спроби (без них — за об'єктом форми). */
const knownReasons = new WeakMap<
  object,
  WeakMap<object, readonly OpenReason[]>
>()

/** Every reason of `failure` with its place; none for a refusal of another kind. */
function reasonsOf(
  failure: CardWriteError | undefined,
  entry: RefusalTarget,
  lines: LinesBySection | undefined
): readonly OpenReason[] {
  if (
    failure?.code !== "command.rejected" ||
    !("problems" in failure) ||
    (failure.fate ?? "not_applied") !== "not_applied"
  )
    return NO_REASONS
  const { problems = [] } = failure
  if (problems.length === 0) return NO_REASONS
  // Той самий об'єкт між станами: інакше кожна правка перемалювала б усі рядки.
  const known = knownReasons.get(failure) ?? new WeakMap()
  knownReasons.set(failure, known)
  const before = known.get(lines ?? entry)
  if (before !== undefined) return before
  const all = refusalReasons(failure).map((refusal): OpenReason => {
    const [place] = refusalPlaces(refusal, entry)
    return {
      index: problems.indexOf(refusal.problems![0]!),
      refusal,
      ...(place === undefined ? {} : { place: reasonPlace(place, lines) }),
    }
  })
  known.set(lines ?? entry, all)
  return all
}

/** Чи не змінилось місце причини після приходу відмови. */
function isOpen(draft: Draft, { place }: OpenReason): boolean {
  if (place === undefined) return true
  // Набране, доки запис летів, на відмову не відповідає.
  const { refused = Infinity } = draft
  if (place.section === undefined)
    return (entryOf(draft.fields, place.field)?.changed ?? 0) <= refused
  const { section, rowId, field } = place
  const held = entryOf(draft.sections, section)
  if (held === undefined) return true
  const { any, cells } = held.changed
  if (rowId === undefined) return any <= refused
  if (!held.lines.some(({ key }) => key === rowId)) return false
  const ofLine = entryOf(cells, rowId) ?? {}
  return field === undefined
    ? Object.values(ofLine).every((revision) => revision <= refused)
    : (entryOf(ofLine, field) ?? 0) <= refused
}

/** What a draft says about its values. */
interface DraftProblems extends Required<
  Pick<
    DraftView,
    "fieldErrors" | "sectionErrors" | "reasons" | "reasonsTotal" | "reasonsCut"
  >
> {
  readonly error: CardWriteError | undefined
  /** An entered value of a field or of a line the codec refused: nothing can be sent. */
  readonly codec: boolean
}

/**
 * What to say about the values of `draft` after the refusal `failure`; `lines` —
 * see {@link DraftFacts.ownLines}.
 */
export function problemsOf(
  draft: Draft,
  failure: CardWriteError | undefined,
  entry: RefusalTarget,
  lines?: LinesBySection
): DraftProblems {
  const codecErrors: Record<string, CommandError> = {}
  for (const [name, { error }] of Object.entries(draft.fields))
    if (error !== undefined) codecErrors[name] = error
  const codec =
    Object.keys(codecErrors).length > 0 ||
    Object.values(draft.sections).some(
      ({ errors }) => Object.keys(errors).length > 0
    )
  const { refused } = draft
  const none = {
    fieldErrors: codecErrors,
    sectionErrors: {},
    codec,
    reasons: NO_REASONS,
    reasonsTotal: 0,
    reasonsCut: false,
  }
  const came = reasonsOf(failure, entry, lines)
  if (came.length > 0) {
    const reasons = came.filter((reason) => isOpen(draft, reason))
    // Навпаки: перша причина місця лягає останньою й лишається.
    const last = [...reasons].reverse()
    return {
      codec,
      reasons,
      reasonsTotal: came.length,
      reasonsCut:
        failure !== undefined &&
        "problemsTruncated" in failure &&
        failure.problemsTruncated === true,
      fieldErrors: {
        ...Object.fromEntries(
          last.flatMap(({ place, refusal }) =>
            place === undefined || place.section !== undefined
              ? []
              : [[place.field, refusal as CommandError]]
          )
        ),
        ...codecErrors,
      },
      sectionErrors: Object.fromEntries(
        last.flatMap(({ place, refusal }) =>
          place?.section === undefined || place.rowId !== undefined
            ? []
            : [[place.section, refusal]]
        )
      ),
      error: reasons.length === 0 ? undefined : failure,
    }
  }
  // Про кілька місць разом каже картка, а не котресь із них.
  const [place, second] = refusalPlaces(failure, entry)
  if (failure === undefined || place === undefined || second !== undefined)
    return { ...none, error: failure }
  if (place.section !== undefined) {
    const { section } = place
    const { revision = 0 } = entryOf(draft.sections, section) ?? {}
    return refused !== undefined && revision > refused
      ? { ...none, error: undefined }
      : { ...none, sectionErrors: { [section]: failure }, error: failure }
  }
  const { field } = place
  // Знімає проблему лише правка після приходу відмови: набране, доки запис
  // летів, на неї не відповідає, і без показу людина не знала б причини.
  if (refused !== undefined && (draft.fields[field]?.revision ?? 0) > refused)
    return { ...none, error: undefined }
  return {
    ...none,
    fieldErrors: { [field]: failure as CommandError, ...codecErrors },
    error: failure,
  }
}

/** The view of `draft` over `facts`; every value it gives comes through {@link DraftView.shown}. */
export function draftView(draft: Draft, facts: DraftFacts): DraftView {
  const { row, editable, own } = facts
  const edits = hasEdits(draft)
  const mutation = shownMutation(own, row, edits)
  const attempt = facts.clash === true ? "conflict" : mutationState(mutation)
  const actions = mutationActions(mutation)
  // Єдина перевірка показу: сховане правами не потрапляє в DOM навіть
  // значенням чернетки, тож усе, що показує картка, виводиться звідси.
  const show = valueShow(facts)
  const purged = show.state === "purged"
  const shown = show.row

  const failure: CardWriteError | undefined =
    mutation !== undefined && "error" in mutation ? mutation.error : undefined
  // Рядки знає лише власна спроба: мутація рядка могла піти деінде.
  const problems = problemsOf(
    draft,
    failure,
    facts.entry,
    mutation === own ? facts.ownLines : undefined
  )
  const state: CardDraftState = show.state === "shown" ? attempt : show.state

  const edited = new Set(purged ? [] : Object.keys(draft.fields))
  const { base } = draft
  // Правки несе лише власна спроба в дорозі й лише до посланої ревізії:
  // чужий запис рядка й спроба, що осіла відмовою, їх не несуть.
  const carried = mutationState(own) === "saving" ? draft.sent : 0
  const unsent = !purged && hasEdits(draft, carried)
  // Охорона кожного нового запису чернетки. `editable` уже несе `removed`,
  // `hidden`, застарілий рядок і несумісний клієнт; кодек лишається фактом
  // самої чернетки.
  const canWrite = editable && !problems.codec
  const canSave =
    edits &&
    (state === "idle" || state === "failed") &&
    canWrite &&
    base !== undefined
  const newer =
    shown !== undefined && base !== undefined && rowNewerThanBase(shown, base)
  // `conflict` настає раніше за перечитування (оверлей T4 спершу віддає стан):
  // доти сховище тримає базовий рядок, і перенесення взяло б стару базу.
  // Без правок бази немає (відмову дала мутація рядка), тож і чекати нічого.
  const serverRead =
    state === "conflict" && shown !== undefined && (base === undefined || newer)

  return {
    state,
    unsent,
    base: shown === undefined ? undefined : base,
    shown,
    values:
      shown === undefined ? {} : { ...shown.values, ...draftValues(draft) },
    edited,
    sections: shown === undefined ? {} : draft.sections,
    fieldErrors: shown === undefined ? {} : problems.fieldErrors,
    sectionErrors: shown === undefined ? {} : problems.sectionErrors,
    ...(shown === undefined || problems.error === undefined
      ? {}
      : { error: problems.error }),
    reasons: shown === undefined ? NO_REASONS : problems.reasons,
    reasonsTotal: shown === undefined ? 0 : problems.reasonsTotal,
    reasonsCut: shown !== undefined && problems.reasonsCut,
    canSave,
    // У `saving` версію міг підняти власний запис; `conflict` каже це сам.
    storeAhead: newer && state !== "conflict" && state !== "saving",
    serverRead,
    canRetry: state === "failed" && !edits && actions.retry !== undefined,
    // Наслідок `unknown` невідомий: скидання викинуло б правки, яких на
    // сервері може не бути. Судить спроба, а не `state`: на `hidden` вона та сама.
    canCancel:
      !purged &&
      attempt !== "saving" &&
      attempt !== "unknown" &&
      (edits || attempt !== "idle"),
    actions,
  }
}
