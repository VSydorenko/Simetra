import type {
  Mutation,
  MutationResult,
  MutationStatus,
  RowMutation,
  RowView,
} from "simetra/data"
import type { CommandError } from "simetra/model"

/**
 * The state of a card draft (P4-D spec §5.2, `docs/architecture/page-hosts.md` «Чернетка картки»): `saving` while
 * the own mutation waits or is in flight, `failed` / `conflict` / `unknown`
 * from its status in the journal (`useMutation`) — or, while the draft holds
 * no mutation (a remounted card), from the row's mutation — `purged` after the view was purged or the row became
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

/** The whole state of a draft: immutable, the only place its edits live. */
export interface Draft {
  readonly fields: Readonly<Record<string, DraftField>>
  /** The confirmed version the draft is based on; `undefined` without edits. */
  readonly base: number | undefined
  /** The revision counter: every edit is a new revision. */
  readonly revision: number
  /** The revision the last attempt was sent with; a `retry` of it takes the same. */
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
      readonly version: number | undefined
    }
  /** An attempt leaves with every edit made so far. */
  | { readonly type: "sent" }
  /** An attempt succeeded: {@link Draft.generation} and {@link Draft.sent} as they were when it left. */
  | {
      readonly type: "confirmed"
      readonly generation: number
      readonly sent: number
      /** The version of the confirmed row, when the answer carried it. */
      readonly version: number | undefined
    }
  /** «Overwrite»: the user accepted the shown server row as the new base. */
  | { readonly type: "rebase"; readonly version: number }
  /** Drops every edit and starts a new generation. */
  | { readonly type: "reset" }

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
        base: draft.base ?? event.version,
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
        base: kept.length === 0 ? undefined : (event.version ?? draft.base),
      }
    }
    case "rebase":
      return { ...draft, base: event.version }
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
  /** The codec refusal of the input, if any. */
  readonly error?: CommandError
}

/** What an attempt of a draft writes. */
export interface DraftWrite {
  /** Every edited field. */
  readonly values: Readonly<Record<string, unknown>>
  readonly expectedVersion: number
}

/** A mark of a sent attempt for {@link DraftStore.confirmed}: which edits it carries. */
export type DraftAttempt = Pick<Draft, "generation" | "sent">

/** Holds the edits of one draft; a transition is applied at once: the next call sees it. */
export interface DraftStore {
  /** An opaque snapshot, stable between transitions; read the draft through {@link view}. */
  getState(): object
  /** Calls `listener` after a change; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
  /** What a host may show and do now, over `facts`. */
  view(facts: DraftFacts): DraftView
  /** Records an edit. */
  edit(edit: DraftEdit): void
  /** An attempt leaves with every edit made so far; `undefined` — the draft has no base, nothing leaves. */
  sent(): DraftWrite | undefined
  /** The mark of the last attempt; a `retry` of the core carries the same edits, so it takes the same mark. */
  attempt(): DraftAttempt
  /**
   * An attempt succeeded: drops the edits it carried. `version` is the one of
   * the confirmed row, when the answer carried it.
   */
  confirmed(attempt: DraftAttempt, version: number | undefined): void
  /** «Overwrite»: the user accepted the shown server row as the new base. */
  rebase(version: number): void
  /** Drops every edit; an answer to an older attempt is ignored from now on. */
  reset(): void
}

/** A store with an empty draft. */
export function createDraftStore(): DraftStore {
  let draft = freshDraft(0)
  const listeners = new Set<() => void>()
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
    edit: (edit) => apply({ type: "edit", ...edit }),
    sent() {
      const { base } = draft
      if (base === undefined) return undefined
      apply({ type: "sent" })
      return { values: draftValues(draft), expectedVersion: base }
    },
    attempt: () => ({ generation: draft.generation, sent: draft.sent }),
    confirmed: ({ generation, sent }, version) =>
      apply({ type: "confirmed", generation, sent, version }),
    rebase: (version) => apply({ type: "rebase", version }),
    reset: () => apply({ type: "reset" }),
  }
}

/** The mutation a draft shows: its own one, or the row's mutation. */
export type ShownMutation = MutationStatus | RowMutation

/**
 * The mutation whose refusal and actions a draft shows. Without an own one (a
 * remounted card) it is the row's mutation from the same journal: a `hidden`
 * row carries it too.
 */
export function shownMutation(
  own: MutationStatus | undefined,
  row: RowView | undefined
): ShownMutation | undefined {
  // Інакше відмова лишилась би на рядку без дій і тримала б місце в журналі.
  return (
    own ??
    (row !== undefined && row.state !== "removed" && "mutation" in row
      ? row.mutation
      : undefined)
  )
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
  readonly cancel: (() => void) | undefined
  readonly dismiss: (() => void) | undefined
}

const NO_ACTIONS: DraftActions = {
  retry: undefined,
  cancel: undefined,
  dismiss: undefined,
}

/** What a card may show and do now, by its draft and {@link DraftFacts}. */
export interface DraftView {
  readonly state: CardDraftState
  /** The draft holds edits; a host blocks navigation meanwhile. */
  readonly dirty: boolean
  /**
   * The confirmed version the draft is based on: the row version when the
   * draft started. `expectedVersion` of a save; it moves only with an own
   * success or «Overwrite», never with a newer store version. `undefined`
   * without {@link shown}; the draft keeps its base for the write.
   */
  readonly base: number | undefined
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
   * `conflict`: the re-read of the server row has landed (its version is
   * above {@link base}), so the shown server value is the current one;
   * always for a refusal the draft took from the row's mutation (no own
   * mutation, e.g. a remounted card).
   */
  readonly serverRead: boolean
  /** «Overwrite» is allowed now. */
  readonly canOverwrite: boolean
  /**
   * `failed`: the shown mutation offers «Retry» — the core gave it `retry`,
   * or the refusal left it outside the journal (`refused`, `dropped`).
   * Without it a host shows no «Retry».
   */
  readonly offersRetry: boolean
  /**
   * «Retry» is allowed now: {@link offersRetry}; a new save after `refused`
   * or `dropped` also takes the write guard of «Save» (an editable card and
   * no codec refusal), as it sends the current edits. The mutation's own
   * `retry` sends the old values and needs nothing more.
   */
  readonly canRetry: boolean
  /** The core actions behind «Retry», «Cancel» and «Dismiss». */
  readonly actions: DraftActions
}

/*
 * Стан чернетки за станом мутації: успіх — `saving`, доки чернетка не скинула
 * збережених полів (тоді посилання зникає); відмова, з якою користувач уже
 * щось зробив деінде, — `idle`; відмова поза журналом (`refused`, `dropped`) —
 * `failed`.
 */
function mutationState(status: ShownMutation | undefined): CardDraftState {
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

/*
 * Чи пропонує мутація «Повторити»: лише за її формою в T4, без коду помилки
 * (ADR-0138, ЗП-1). Власний `retry` — відповідь ядра; відмова поза журналом
 * мутації для повтору не має, тож чернетка шле нову.
 */
function mutationOffersRetry(status: ShownMutation | undefined): boolean {
  if (status === undefined) return false
  if ("retry" in status) return status.retry !== undefined
  return status.state === "refused" || status.state === "dropped"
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
  const mutation = shownMutation(own, row)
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
  else state = mutationState(mutation)

  const edited = new Set(purged ? [] : Object.keys(draft.fields))
  const dirty = edited.size > 0
  const { base } = draft
  // Охорона кожного нового запису чернетки. `editable` уже несе `removed`,
  // `hidden`, застарілий рядок і несумісний клієнт; кодек лишається фактом
  // самої чернетки.
  const canWrite = editable && Object.keys(codecErrors).length === 0
  const canSave =
    dirty &&
    (state === "idle" || state === "failed") &&
    canWrite &&
    base !== undefined
  // `conflict` настає раніше за перечитування (оверлей T4 спершу віддає стан):
  // доти сховище тримає базовий рядок, і «Перезаписати» взяло б стару базу.
  // Відмова з `row.mutation` (власної мутації немає — картку перемонтовано)
  // не прив'язана до бази чернетки: її перечитування вже минуло чи осяде
  // невдовзі, а «Перезаписати» над старою базою дістане чесний `conflict`.
  const fromRow = own === undefined && mutation !== undefined
  const serverRead =
    state === "conflict" &&
    shown !== undefined &&
    (fromRow || (base !== undefined && shown.version > base))
  const offersRetry = state === "failed" && mutationOffersRetry(mutation)
  // ЗП-1: `retry` мутації шле старі значення, і чи можна його, відповідає лише
  // ядро; нова спроба після `refused` / `dropped` — новий запис поточних правок,
  // тож бере ту саму охорону, що й «Зберегти».
  const resends = mutation !== undefined && "retry" in mutation

  return {
    state,
    dirty,
    base: shown === undefined ? undefined : base,
    shown,
    values:
      shown === undefined ? {} : { ...shown.values, ...draftValues(draft) },
    edited,
    fieldErrors: shown === undefined ? {} : { ...serverErrors, ...codecErrors },
    ...(shown === undefined || failure === undefined ? {} : { error: failure }),
    canSave,
    serverRead,
    // «Перезаписати» шле правки чернетки: без них перезаписувати нічого.
    canOverwrite: serverRead && canWrite && dirty,
    offersRetry,
    canRetry: offersRetry && (resends || canWrite),
    actions: mutationActions(mutation),
  }
}
