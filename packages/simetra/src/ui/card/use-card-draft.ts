import { useForm, useSelector } from "@tanstack/react-form"
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"
import {
  useMutation,
  useWriter,
  type Mutation,
  type MutationResult,
  type MutationStatus,
  type RowMutation,
  type RowView,
  type UseRowResult,
} from "simetra/data/react"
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

type Values = Readonly<Record<string, unknown>>

/** A row that carries values: `removed` and `hidden` have none. */
export type ShownRow = Exclude<RowView, { state: "removed" | "hidden" }>

/**
 * A refusal of a write: of the server or the transport, or before the
 * transport (`data.journal-full`, a closed runtime, `data.mutation-erased`).
 */
export type CardWriteError = Extract<MutationResult, { ok: false }>["error"]

export interface UseCardDraftInput {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key. */
  id: string
  /** The card read by `useRow` for the same object and key. */
  card: UseRowResult
}

/** The draft of one card header (`docs/architecture/page-hosts.md` «Чернетка картки»). */
export interface CardDraft {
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
  readonly values: Values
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
  /** Records an edit; `error` is the codec refusal of the input, if any. */
  setValue(field: string, value: unknown, error?: CommandError): void
  /** Sends the edited attributes with `expectedVersion` = {@link base}. */
  save(): void
  /** `conflict`: a new save based on the current server row; only while {@link canOverwrite}. */
  overwrite(): void
  /**
   * `failed`: the mutation's `retry`, or a new save with the same base when
   * the refusal left the mutation outside the journal (`refused`,
   * `dropped`); only while {@link canRetry}.
   */
  retry(): void
  /** Drops the draft and cancels the own mutation; one frame back to the confirmed row. */
  cancel(): void
  /** `unknown`: drops the shown own mutation (`dismiss`); the draft stays. */
  dismiss(): void
}

const EMPTY: Values = Object.freeze({})
const NO_ERRORS: Readonly<Record<string, CommandError>> = Object.freeze({})

/** Бухгалтерія чернетки, що не є значеннями: значення тримає TanStack Form. */
interface DraftMeta {
  base: number | undefined
  /** Лічильник ревізій: кожна правка — нова ревізія. */
  revision: number
  /** Ревізія останньої правки кожного поля чернетки. */
  revisions: Map<string, number>
  /** Ревізія, з якою пішла остання спроба: її бере й `retry`. */
  sent: number
  /** Покоління чернетки: відповідь спроби старшого покоління ігнорується. */
  generation: number
}

/*
 * Охорона нового запису чернетки: її беруть `save`, `overwrite` і нова спроба
 * `retry` після `refused` / `dropped`, а не лише кнопки. `editable` хука вже
 * несе `removed`, `hidden`, застарілий рядок і несумісний клієнт; кодек
 * лишається фактом самої чернетки. `retry` мутації журналу її не бере (ЗП-1):
 * що повторити, вирішує ядро.
 */
function draftWritable(
  card: UseRowResult,
  codecErrors: Readonly<Record<string, CommandError>>
): boolean {
  return card.editable && Object.keys(codecErrors).length === 0
}

/** Що дозволено в останньому кадрі: функції хука читають це, а не замикання. */
interface Allowed {
  save: boolean
  overwrite: boolean
  retry: boolean
}

/** The own mutation the draft shows: its status, or the row's mutation. */
type ShownMutation = MutationStatus | RowMutation

/**
 * The draft state by the status of its own mutation: a success is `saving`
 * until the draft has dropped the saved fields (the reference then goes);
 * a refusal the user acted on elsewhere is `idle`; a refusal outside the
 * journal (`refused`, `dropped`) is `failed`.
 */
function draftState(status: ShownMutation | undefined): CardDraftState {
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

/**
 * Whether the shown mutation offers «Retry»: by its T4 shape only, no error
 * code (ADR-0138, ЗП-1). Its own `retry` is the core's answer; a refusal
 * outside the journal has no mutation to repeat, so the draft sends anew.
 */
function offersRetry(status: ShownMutation | undefined): boolean {
  if (status === undefined) return false
  if ("retry" in status) return status.retry !== undefined
  return status.state === "refused" || status.state === "dropped"
}

const freshMeta = (generation: number): DraftMeta => ({
  base: undefined,
  revision: 0,
  revisions: new Map(),
  sent: 0,
  generation,
})

/**
 * The draft of a card header over TanStack Form (P4-D spec §5.2): the form
 * holds the edited values, the hook keeps the draft base and a revision per
 * field. A success of revision A drops only the fields not edited after A
 * and moves the base to the version of the result; `conflict` and `failed`
 * keep every edit.
 */
export function useCardDraft(input: UseCardDraftInput): CardDraft {
  const { object, id, card } = input
  const writer = useWriter()
  const form = useForm({ defaultValues: EMPTY as Record<string, unknown> })
  const draft = useSelector(form.store, (s) => s.values)
  const meta = useRef<DraftMeta>(freshMeta(0))
  // База живе в `meta` (її читають асинхронні продовження), а кадр із новою
  // базою без зміни значень дає цей лічильник.
  const [, rendered] = useReducer((n: number) => n + 1, 0)
  const [codecErrors, setCodecErrors] =
    useState<Readonly<Record<string, CommandError>>>(NO_ERRORS)
  // Лише посилання на власну мутацію (Е3): її стан і дії дає журнал ядра,
  // і відмова до журналу теж — власного стану спроби чернетка не тримає.
  const [mutation, setMutation] = useState<Mutation | undefined>(undefined)
  const row = card.row
  // Без власного посилання (картку перемонтовано) — відмова мутації рядка з
  // того самого журналу (`row.mutation`, Е3): інакше вона лишилась би на
  // рядку без дій і тримала б місце в журналі. Схований рядок її теж несе.
  const status: ShownMutation | undefined =
    useMutation(mutation) ??
    (row !== undefined && row.state !== "removed" && "mutation" in row
      ? row.mutation
      : undefined)
  const latest = useRef(card)
  latest.current = card
  const lastShown = useRef<ShownRow | undefined>(undefined)
  const own = useRef<ShownMutation | undefined>(status)
  own.current = status
  const allowed = useRef<Allowed>({
    save: false,
    overwrite: false,
    retry: false,
  })

  const purged = card.status === "purged" || row?.state === "removed"
  const hidden = row?.state === "hidden"
  // Єдина перевірка показу: сховане правами не потрапляє в DOM навіть
  // значенням чернетки, тож усе, що показує картка, виводиться звідси.
  const shown: ShownRow | undefined = purged || hidden ? undefined : row
  lastShown.current = shown

  const reset = useCallback(() => {
    meta.current = freshMeta(meta.current.generation + 1)
    form.reset(EMPTY as Record<string, unknown>)
    setCodecErrors(NO_ERRORS)
    setMutation(undefined)
    rendered()
  }, [form])

  // Скидання — ефектом, бо форма — зовнішнє сховище; показ до нього
  // охороняє `shown` вище, тож кадру зі старою чернеткою немає.
  useEffect(() => {
    if (purged) reset()
  }, [purged, reset])

  const track = useCallback(
    (m: Mutation, sent: number) => {
      const generation = meta.current.generation
      setMutation(m)
      void m.settled.then((result: MutationResult) => {
        const current = meta.current
        if (current.generation !== generation) return
        // Відмову з її діями показує стан мутації з журналу; успіх ревізії —
        // бухгалтерія самої чернетки, після якої посилання вже не потрібне.
        if (result.ok) {
          // Успіх ревізії A: поля, змінені після A, лишаються над новою базою.
          for (const [field, revision] of [...current.revisions]) {
            if (revision > sent) continue
            current.revisions.delete(field)
            form.deleteField(field)
          }
          current.base =
            current.revisions.size === 0
              ? undefined
              : (result.rows[0]?.version ?? current.base)
          setMutation((held) => (held === m ? undefined : held))
          rendered()
        }
      })
    },
    [form]
  )

  const send = useCallback(
    (expectedVersion: number) => {
      const current = meta.current
      current.sent = current.revision
      const values = { ...form.state.values }
      track(
        writer.update(object, id, values, { expectedVersion }),
        current.sent
      )
    },
    [form, writer, object, id, track]
  )

  const setValue = useCallback(
    (field: string, value: unknown, error?: CommandError) => {
      const current = meta.current
      // База — версія, яку користувач бачив на початку чернетки (#227).
      if (current.base === undefined) current.base = latest.current.version
      current.revisions.set(field, ++current.revision)
      form.setFieldValue(field, () => value)
      setCodecErrors((prev) => {
        if (error === undefined && !(field in prev)) return prev
        const next = { ...prev }
        if (error === undefined) delete next[field]
        else next[field] = error
        return next
      })
    },
    [form]
  )

  const save = useCallback(() => {
    const base = meta.current.base
    if (allowed.current.save && base !== undefined) send(base)
  }, [send])

  const overwrite = useCallback(() => {
    const shownRow = lastShown.current
    if (!allowed.current.overwrite || shownRow === undefined) return
    // «Перезаписати» — свідома згода з поточним серверним рядком: він і є
    // новою базою.
    meta.current.base = shownRow.version
    rendered()
    send(shownRow.version)
  }, [send])

  const retry = useCallback(() => {
    if (!allowed.current.retry) return
    const held = own.current
    const retried =
      held !== undefined && "retry" in held ? held.retry : undefined
    if (retried !== undefined) {
      const next = retried()
      if (next !== undefined) track(next, meta.current.sent)
      return
    }
    // Сюди веде лише мутація поза журналом (`refused`, `dropped`): `canRetry`
    // уже відсіяв `failed` без `retry`. Повтор — нова спроба з тією самою базою.
    const base = meta.current.base
    if (base !== undefined) send(base)
  }, [track, send])

  const cancel = useCallback(() => {
    const held = own.current
    const cancelled =
      held !== undefined && "cancel" in held ? held.cancel : undefined
    reset()
    cancelled?.()
  }, [reset])

  const dismiss = useCallback(() => {
    const held = own.current
    if (held !== undefined && "dismiss" in held) held.dismiss()
  }, [])

  const edited = useMemo(() => new Set(Object.keys(draft)), [draft])
  const failure: CardWriteError | undefined =
    shown !== undefined && status !== undefined && "error" in status
      ? status.error
      : undefined
  const fieldErrors = useMemo(() => {
    if (shown === undefined) return NO_ERRORS
    // Лише шлях реквізиту: структурний шлях може збігатися з іменем поля.
    const server =
      failure?.code === "command.invalid" && failure.pathKind === "attribute"
        ? { [failure.path]: failure }
        : undefined
    return server === undefined ? codecErrors : { ...server, ...codecErrors }
  }, [shown, failure, codecErrors])

  let state: CardDraftState
  if (purged) state = "purged"
  else if (hidden) state = "hidden"
  else state = draftState(status)

  const values = useMemo<Values>(
    () => (shown === undefined ? EMPTY : { ...shown.values, ...draft }),
    [shown, draft]
  )
  const dirty = !purged && edited.size > 0
  const base = meta.current.base
  const canWrite = draftWritable(card, codecErrors)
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
  const fromRow = mutation === undefined && status !== undefined
  const serverRead =
    state === "conflict" &&
    shown !== undefined &&
    (fromRow || (base !== undefined && shown.version > base))
  // «Перезаписати» шле правки чернетки: без них перезаписувати нічого.
  const canOverwrite = serverRead && canWrite && dirty
  const retryOffered = state === "failed" && offersRetry(status)
  // ЗП-1: `retry` мутації шле старі значення, і чи можна його, відповідає лише
  // ядро; нова спроба після `refused` / `dropped` — новий запис поточних правок,
  // тож бере ту саму охорону, що й «Зберегти».
  const resends = status !== undefined && "retry" in status
  const canRetry = retryOffered && (resends || canWrite)
  allowed.current = { save: canSave, overwrite: canOverwrite, retry: canRetry }

  return {
    state,
    dirty,
    base: shown === undefined ? undefined : base,
    shown,
    values,
    edited: purged ? new Set() : edited,
    fieldErrors,
    ...(failure === undefined ? {} : { error: failure }),
    canSave,
    serverRead,
    canOverwrite,
    offersRetry: retryOffered,
    canRetry,
    setValue,
    save,
    overwrite,
    retry,
    cancel,
    dismiss,
  }
}
