import {
  rowNewerThanBase,
  type Mutation,
  type MutationResult,
  type MutationStatus,
  type RowMutation,
  type RowView,
  type WritableAnswer,
} from "simetra/data"
import type { CommandError } from "simetra/model"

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

/** A row that carries values: `removed` and `hidden` have none. */
export type ShownRow = Exclude<RowView, { state: "removed" | "hidden" }>

/**
 * A refusal of a write: of the server or the transport, or before the
 * transport (`data.journal-full`, a closed runtime, `data.mutation-erased`).
 */
export type CardWriteError = Extract<MutationResult, { ok: false }>["error"]

/** One edited field: its value, the revision of its last edit, the codec refusal of the input. */
export interface DraftField {
  readonly value: unknown
  readonly revision: number
  readonly error?: CommandError
}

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
  /** The confirmed version the draft is based on; `undefined` without edits. */
  readonly base: DraftBase | undefined
  /** The revision counter: every edit is a new revision. */
  readonly revision: number
  /** The revision the last attempt was sent with. */
  readonly sent: number
  /** The generation of the draft: an answer to an attempt of an older one is ignored. */
  readonly generation: number
}

/** A transition of a {@link Draft}. */
export type DraftEvent =
  | {
      readonly type: "edit"
      readonly field: string
      readonly value: unknown
      /** The codec refusal of the input, if any. */
      readonly error?: CommandError
      /** The confirmed row version the user sees: the base of a new draft. */
      readonly base: DraftBase | undefined
    }
  /** An attempt leaves with every edit made so far. */
  | { readonly type: "sent" }
  /** An attempt succeeded: {@link Draft.generation} and {@link Draft.sent} as they were when it left. */
  | {
      readonly type: "confirmed"
      readonly generation: number
      readonly sent: number
      /** The version the own write left, when known: from its result, not from a row. */
      readonly base: DraftBase | undefined
    }
  /** «Overwrite»: the user accepted the shown server row as the new base. */
  | { readonly type: "rebase"; readonly base: DraftBase }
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
const baseOf = (
  version: number | undefined,
  versionEpoch: string | undefined
): DraftBase | undefined =>
  version === undefined ? undefined : pairOf(version, versionEpoch)

const freshDraft = (generation: number): Draft => ({
  fields: {},
  base: undefined,
  revision: 0,
  sent: 0,
  generation,
})

/** The draft after `event`; the same object when the event changes nothing. */
export function reduceDraft(draft: Draft, event: DraftEvent): Draft {
  switch (event.type) {
    case "edit": {
      const revision = draft.revision + 1
      const { field, value, error } = event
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
            ...(error === undefined ? {} : { error }),
          },
        },
      }
    }
    case "sent":
      return { ...draft, sent: draft.revision }
    case "confirmed": {
      if (event.generation !== draft.generation) return draft
      // Успіх ревізії A: поля, змінені після A, лишаються над новою базою.
      const kept = Object.entries(draft.fields).filter(
        ([, field]) => field.revision > event.sent
      )
      return {
        ...draft,
        fields: Object.fromEntries(kept),
        base: kept.length === 0 ? undefined : (event.base ?? draft.base),
      }
    }
    case "rebase":
      return { ...draft, base: event.base }
    case "reset":
      return freshDraft(draft.generation + 1)
  }
}

/** The values an attempt sends: every edited field. */
export function draftValues(draft: Draft): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(draft.fields).map(([name, field]) => [name, field.value])
  )
}

/** An edit of one field. */
export interface DraftEdit {
  readonly field: string
  readonly value: unknown
  /** The confirmed row version the user sees: the base of a new draft. */
  readonly version: number | undefined
  /** The row version epoch of {@link version}: `useRow().versionEpoch`. */
  readonly versionEpoch: string | undefined
  /** The answer of the core for this field: `useRow().fieldWritable(field)`. */
  readonly writable: WritableAnswer
  /** The codec refusal of the input, if any. */
  readonly error?: CommandError
}

/** What an attempt of a draft writes. */
export interface DraftWrite {
  /** Every edited field. */
  readonly values: Readonly<Record<string, unknown>>
  /** The base of the draft: pass both, a number is comparable only within its epoch. */
  readonly expectedVersion: number
  /**
   * Pass it on to the writer: without it the core falls back to the epoch of
   * the stored row and may not see a foreign row of a new epoch, so the save
   * would overwrite it. Absent only when the base has no epoch.
   */
  readonly versionEpoch?: string
}

/** One attempt of a draft: what it writes and which edits it carries. */
export interface DraftAttempt {
  readonly write: DraftWrite
  /** An opaque mark for {@link DraftStore.confirmed}. */
  readonly mark: object
}

/** Holds the edits of one draft; a transition is applied at once: the next call sees it. */
export interface DraftStore {
  /** An opaque snapshot, stable between transitions; read the draft through {@link view}. */
  getState(): object
  /** Calls `listener` after a change; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
  /** What a host may show and do now, over `facts`. */
  view(facts: DraftFacts): DraftView
  /**
   * Records an edit and returns `"ok"`, or refuses it and returns the reason
   * of {@link DraftEdit.writable}: the user does not see the value of this
   * version, so a save over it could erase a newer value without `conflict`.
   * Show the reason and take the edit again when the core answers `"ok"`. A
   * field the draft already holds is always accepted: its base is as old as
   * its value.
   */
  edit(edit: DraftEdit): WritableAnswer
  /** An attempt leaves with every edit made so far; `undefined` — the draft has no base, nothing leaves. */
  sent(): DraftAttempt | undefined
  /**
   * An attempt succeeded: drops the edits it carried. `version` and
   * `versionEpoch` are the pair the write itself left: `writtenVersions` and
   * `versionEpoch` of its `MutationResult`, never those of a row, which may
   * already carry a change of another user. Without a `version` the base of
   * the remaining edits does not move. A mark of another store changes
   * nothing.
   */
  confirmed(
    mark: object,
    version: number | undefined,
    versionEpoch: string | undefined
  ): void
  /**
   * «Overwrite»: the user accepted the shown server row as the new base. Pass
   * both fields of the row; `versionEpoch: undefined` only when the row has
   * none.
   */
  rebase(row: {
    readonly version: number
    readonly versionEpoch: string | undefined
  }): void
  /** Drops every edit; an answer to an older attempt is ignored from now on. */
  reset(): void
}

/** A store with an empty draft. */
export function createDraftStore(): DraftStore {
  let draft = freshDraft(0)
  const listeners = new Set<() => void>()
  // Ревізії спроби — поза міткою: форма стану чернетки не контракт (Р-475а-2б).
  const attempts = new WeakMap<object, Pick<Draft, "generation" | "sent">>()
  const apply = (event: DraftEvent) => {
    const next = reduceDraft(draft, event)
    if (next === draft) return
    draft = next
    for (const listener of [...listeners]) listener()
  }
  return {
    getState: () => draft,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    view: (facts) => draftView(draft, facts),
    edit({ writable, version, versionEpoch, ...edit }) {
      // Виняток — лише саме поле (#1156): інше поле чернетки могло взяти базою
      // вже нову версію, значення якої для цього поля людина не бачила.
      if (writable !== "ok" && !Object.hasOwn(draft.fields, edit.field))
        return writable
      apply({ type: "edit", ...edit, base: baseOf(version, versionEpoch) })
      return "ok"
    },
    sent() {
      const { base } = draft
      if (base === undefined) return undefined
      apply({ type: "sent" })
      const { version: expectedVersion, ...epoch } = base
      const mark = Object.freeze({})
      attempts.set(mark, { generation: draft.generation, sent: draft.sent })
      return {
        write: { values: draftValues(draft), expectedVersion, ...epoch },
        mark,
      }
    },
    confirmed(mark, version, versionEpoch) {
      const carried = attempts.get(mark)
      if (carried !== undefined)
        apply({
          type: "confirmed",
          ...carried,
          base: baseOf(version, versionEpoch),
        })
    },
    rebase: ({ version, versionEpoch }) =>
      apply({ type: "rebase", base: pairOf(version, versionEpoch) }),
    reset: () => apply({ type: "reset" }),
  }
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
export interface DraftFacts {
  /** The row as the view shows it; `undefined` until it is read. */
  readonly row: RowView | undefined
  /** The view of the row was purged. */
  readonly purged: boolean
  /** The row may be edited now. */
  readonly editable: boolean
  /** The status of the draft's own mutation, while it holds one. */
  readonly own: MutationStatus | undefined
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
   * save; the pair moves only with an own success or «Overwrite», never with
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
   * Refusals per field: a T0 codec refusal of the input, or `command.invalid`
   * with a `path` from the server.
   */
  readonly fieldErrors: Readonly<Record<string, CommandError>>
  /** The refusal of the last save, when it has one. */
  readonly error?: CardWriteError
  /** «Save» is allowed now. */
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
  /** «Overwrite» is allowed now. */
  readonly canOverwrite: boolean
  /**
   * `failed` without edits: the core gives a `retry` of the mutation of the
   * row, which this draft did not send. It sends the old values and needs no
   * write guard. With edits there is none: «Save» sends the current values,
   * and the core takes out the refusal they cover.
   */
  readonly canRetry: boolean
  /**
   * «Cancel» and «Take server version» are allowed now: there are edits or a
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

/** The view of `draft` over `facts`; every value it gives comes through {@link DraftView.shown}. */
export function draftView(draft: Draft, facts: DraftFacts): DraftView {
  const { row, editable, own } = facts
  const edits = Object.keys(draft.fields).length > 0
  const mutation = shownMutation(own, row, edits)
  const attempt = mutationState(mutation)
  const actions = mutationActions(mutation)
  const purged = facts.purged || row?.state === "removed"
  const hidden = row?.state === "hidden"
  // Єдина перевірка показу: сховане правами не потрапляє в DOM навіть
  // значенням чернетки, тож усе, що показує картка, виводиться звідси.
  const shown: ShownRow | undefined = purged || hidden ? undefined : row

  const failure: CardWriteError | undefined =
    mutation !== undefined && "error" in mutation ? mutation.error : undefined
  const codecErrors: Record<string, CommandError> = {}
  for (const [name, { error }] of Object.entries(draft.fields))
    if (error !== undefined) codecErrors[name] = error
  // Лише шлях реквізиту: структурний шлях може збігатися з іменем поля.
  const serverErrors =
    failure?.code === "command.invalid" && failure.pathKind === "attribute"
      ? { [failure.path]: failure }
      : {}

  let state: CardDraftState
  if (purged) state = "purged"
  else if (hidden) state = "hidden"
  else state = attempt

  const edited = new Set(purged ? [] : Object.keys(draft.fields))
  const dirty = edited.size > 0
  const { base } = draft
  // Правки несе лише власна спроба в дорозі й лише до посланої ревізії:
  // чужий запис рядка й спроба, що осіла відмовою, їх не несуть.
  const carried = mutationState(own) === "saving" ? draft.sent : 0
  const unsent =
    !purged &&
    Object.values(draft.fields).some(({ revision }) => revision > carried)
  // Охорона кожного нового запису чернетки. `editable` уже несе `removed`,
  // `hidden`, застарілий рядок і несумісний клієнт; кодек лишається фактом
  // самої чернетки.
  const canWrite = editable && Object.keys(codecErrors).length === 0
  const canSave =
    dirty &&
    (state === "idle" || state === "failed") &&
    canWrite &&
    base !== undefined
  const newer =
    shown !== undefined && base !== undefined && rowNewerThanBase(shown, base)
  // `conflict` настає раніше за перечитування (оверлей T4 спершу віддає стан):
  // доти сховище тримає базовий рядок, і «Перезаписати» взяло б стару базу.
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
    fieldErrors: shown === undefined ? {} : { ...serverErrors, ...codecErrors },
    ...(shown === undefined || failure === undefined ? {} : { error: failure }),
    canSave,
    // У `saving` версію міг підняти власний запис; `conflict` каже це сам.
    storeAhead: newer && state !== "conflict" && state !== "saving",
    serverRead,
    // «Перезаписати» шле правки чернетки: без них перезаписувати нічого.
    canOverwrite: serverRead && canWrite && dirty,
    canRetry: state === "failed" && !dirty && actions.retry !== undefined,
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
