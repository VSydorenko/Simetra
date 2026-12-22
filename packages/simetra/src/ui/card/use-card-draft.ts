import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  useMutation,
  useWriter,
  type Mutation,
  type MutationResult,
  type UseRowResult,
} from "simetra/data/react"
import type { CommandError } from "simetra/model"
import {
  createDraftStore,
  draftValues,
  draftView,
  shownMutation,
  type DraftView,
  type ShownMutation,
} from "simetra/ui/model"

export type { CardDraftState, CardWriteError, ShownRow } from "simetra/ui/model"

export interface UseCardDraftInput {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key. */
  id: string
  /** The card read by `useRow` for the same object and key. */
  card: UseRowResult
}

/** The draft of one card header (`docs/architecture/page-hosts.md` «Чернетка картки»). */
export interface CardDraft extends DraftView {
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

/**
 * The draft of a card header (P4-D spec §5.2) over the draft module of
 * `simetra/ui/model`: the store holds the edits, the base and the revisions,
 * the module decides what is shown and allowed, the hook writes. A success of
 * revision A drops only the fields not edited after A and moves the base to
 * the version of the result; `conflict` and `failed` keep every edit.
 */
export function useCardDraft(input: UseCardDraftInput): CardDraft {
  const { object, id, card } = input
  const writer = useWriter()
  const [store] = useState(createDraftStore)
  const draft = useSyncExternalStore(
    store.subscribe,
    store.getState,
    store.getState
  )
  // Лише посилання на власну мутацію (Е3): її стан і дії дає журнал ядра,
  // і відмова до журналу теж — власного стану спроби чернетка не тримає.
  const [mutation, setMutation] = useState<Mutation | undefined>(undefined)
  const own = useMutation(mutation)
  const { row, editable } = card
  const purged = card.status === "purged"
  const view = useMemo(
    () => draftView(draft, { row, purged, editable, own }),
    [draft, row, purged, editable, own]
  )
  // Останній кадр: що в ньому дозволено і яку мутацію показано. Значення,
  // базу й ревізії дії беруть зі сховища, тож правка тієї самої події вже там.
  const latest = useRef({ card, view, held: shownMutation(own, row) })
  latest.current = { card, view, held: shownMutation(own, row) }

  const reset = useCallback(() => {
    store.dispatch({ type: "reset" })
    setMutation(undefined)
  }, [store])

  // Скидання — ефектом, бо чернетка — зовнішнє сховище; показ до нього
  // охороняє `shown` вигляду, тож кадру зі старою чернеткою немає.
  const dropped = view.state === "purged"
  useEffect(() => {
    if (dropped) reset()
  }, [dropped, reset])

  const track = useCallback(
    (m: Mutation) => {
      const { generation, sent } = store.getState()
      setMutation(m)
      void m.settled.then((result: MutationResult) => {
        // Відмову з її діями показує стан мутації з журналу; успіх ревізії —
        // бухгалтерія самої чернетки, після якої посилання вже не потрібне.
        if (!result.ok) return
        store.dispatch({
          type: "confirmed",
          generation,
          sent,
          version: result.rows[0]?.version,
        })
        setMutation((held) => (held === m ? undefined : held))
      })
    },
    [store]
  )

  const send = useCallback(() => {
    const { base } = store.getState()
    if (base === undefined) return
    store.dispatch({ type: "sent" })
    track(
      writer.update(object, id, draftValues(store.getState()), {
        expectedVersion: base,
      })
    )
  }, [store, writer, object, id, track])

  const setValue = useCallback(
    (field: string, value: unknown, error?: CommandError) =>
      store.dispatch({
        type: "edit",
        field,
        value,
        error,
        version: latest.current.card.version,
      }),
    [store]
  )

  const save = useCallback(() => {
    if (latest.current.view.canSave) send()
  }, [send])

  const overwrite = useCallback(() => {
    const { canOverwrite, shown } = latest.current.view
    if (!canOverwrite || shown === undefined) return
    // «Перезаписати» — свідома згода з поточним серверним рядком: він і є
    // новою базою.
    store.dispatch({ type: "rebase", version: shown.version })
    send()
  }, [store, send])

  const retry = useCallback(() => {
    const { view: shownView, held } = latest.current
    if (!shownView.canRetry) return
    const retried =
      held !== undefined && "retry" in held ? held.retry : undefined
    if (retried !== undefined) {
      // Повтор несе старі значення, тож і послана ревізія лишається старою.
      const next = retried()
      if (next !== undefined) track(next)
      return
    }
    // Сюди веде лише мутація поза журналом (`refused`, `dropped`): `canRetry`
    // уже відсіяв `failed` без `retry`. Повтор — нова спроба з тією самою базою.
    send()
  }, [track, send])

  const cancel = useCallback(() => {
    const held: ShownMutation | undefined = latest.current.held
    const cancelled =
      held !== undefined && "cancel" in held ? held.cancel : undefined
    reset()
    cancelled?.()
  }, [reset])

  const dismiss = useCallback(() => {
    const { held } = latest.current
    if (held !== undefined && "dismiss" in held) held.dismiss()
  }, [])

  return {
    ...view,
    setValue,
    save,
    overwrite,
    retry,
    cancel,
    dismiss,
  }
}
