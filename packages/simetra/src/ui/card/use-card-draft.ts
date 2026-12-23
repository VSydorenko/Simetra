import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  mutationStatus,
  useMutation,
  useWriter,
  type Mutation,
  type MutationResult,
  type UseRowResult,
  type WritableAnswer,
} from "simetra/data/react"
import type { CommandError } from "simetra/model"
import {
  atRisk,
  createDraftStore,
  type DraftFacts,
  type DraftView,
  type ExitRisk,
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
  /**
   * Records an edit; `error` is the codec refusal of the input, if any.
   * Returns `"ok"`, or the reason of `fieldWritable(field)` of `useRow` when
   * the edit was not taken: show it to the user, and let them edit the field
   * when `fieldWritable(field)` is `"ok"` again. A field the draft already
   * holds is always taken.
   */
  setValue(field: string, value: unknown, error?: CommandError): WritableAnswer
  /** Sends the edited attributes with `expectedVersion` = {@link base}. */
  save(): void
  /** `conflict`: a new save based on the current server row; only while {@link canOverwrite}. */
  overwrite(): void
  /** `failed`: the `retry` of the shown mutation; only while {@link canRetry}. */
  retry(): void
  /**
   * Drops the draft and cancels the shown mutation, one frame back to the
   * confirmed row; only while {@link canCancel}. A refusal of the row the
   * draft did not show stays with its actions.
   */
  cancel(): void
  /** `unknown`: drops the shown mutation (`dismiss`); the draft stays. */
  dismiss(): void
  /**
   * What leaving the card would lose at the moment of the call, not of the
   * last frame. The function is stable.
   */
  atRisk(): ExitRisk
}

/**
 * The draft of a card header (P4-D spec §5.2) over the draft module of
 * `simetra/ui/model`: the store holds the edits, the base and the revisions,
 * the module decides what is shown and allowed, the hook writes. A success of
 * revision A drops only the fields not edited after A and moves the base to
 * the version that write left; `conflict` and `failed` keep every edit.
 */
export function useCardDraft(input: UseCardDraftInput): CardDraft {
  const { object, id, card } = input
  const writer = useWriter()
  const [store] = useState(createDraftStore)
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getState,
    store.getState
  )
  // Лише посилання на власну мутацію (Е3): її стан і дії дає журнал ядра,
  // і відмова до журналу теж — власного стану спроби чернетка не тримає.
  const [mutation, setMutation] = useState<Mutation | undefined>(undefined)
  const own = useMutation(mutation)
  // Те саме посилання для дій: воно міняється одразу, а не з кадром.
  const held = useRef<Mutation | undefined>(undefined)
  const hold = useCallback((m: Mutation | undefined) => {
    held.current = m
    setMutation(m)
  }, [])
  const { row, editable } = card
  const purged = card.status === "purged"
  const view = useMemo(
    () => store.view({ row, purged, editable, own }),
    // Знімок — не аргумент: він каже, що вигляд сховища змінився.
    [store, snapshot, row, purged, editable, own]
  )
  const latest = useRef({ card, mutation, own })
  // У фазі коміту: незакомічений кадр не дає ні бази, ні дозволу правці.
  useLayoutEffect(() => {
    latest.current = { card, mutation, own }
  })

  // Дозвіл дії — за сховищем у мить виклику, а не за останнім кадром: правка
  // чи відмова кодека тієї самої події вже там. Рядок і стан спроби — кадру,
  // який бачить користувач; спробу, якої кадр ще не показав, дає журнал.
  const facts = useCallback((): DraftFacts => {
    const { card, mutation, own } = latest.current
    const m = held.current
    return {
      row: card.row,
      purged: card.status === "purged",
      editable: card.editable,
      own: m === undefined || m === mutation ? m && own : mutationStatus(m),
    }
  }, [])
  const now = useCallback(() => store.view(facts()), [store, facts])
  const riskNow = useCallback(() => {
    // Згоду людини судить кадр, який вона бачила (`facts`), а втрату —
    // теперішній стан ядра: запис чи закриття цієї ж події кадру ще не має.
    const { card } = latest.current
    const m = held.current
    const over: DraftFacts = {
      ...card.now(),
      editable: card.editable,
      own: m && mutationStatus(m),
    }
    return atRisk({ ...over, draft: store.view(over) })
  }, [store])

  const reset = useCallback(() => {
    store.reset()
    hold(undefined)
  }, [store, hold])

  // Скидання — ефектом, бо чернетка — зовнішнє сховище; показ до нього
  // охороняє `shown` вигляду, тож кадру зі старою чернеткою немає.
  const dropped = view.state === "purged"
  useEffect(() => {
    if (dropped) reset()
  }, [dropped, reset])

  const track = useCallback(
    (m: Mutation) => {
      const attempt = store.attempt()
      hold(m)
      void m.settled.then((result: MutationResult) => {
        // Відмову з її діями показує стан мутації з журналу; успіх ревізії —
        // бухгалтерія самої чернетки, після якої посилання вже не потрібне.
        if (!result.ok) return
        // База — версія власного запису, а не показаного рядка: перечитаний
        // рядок міг уже нести чужу зміну (#1150).
        store.confirmed(attempt, result.writtenVersions[0])
        if (held.current === m) hold(undefined)
      })
    },
    [store, hold]
  )

  const send = useCallback(() => {
    const write = store.sent()
    if (write === undefined) return
    const { values, expectedVersion } = write
    track(writer.update(object, id, values, { expectedVersion }))
  }, [store, writer, object, id, track])

  const setValue = useCallback(
    (field: string, value: unknown, error?: CommandError) =>
      store.edit({
        field,
        value,
        error,
        version: latest.current.card.version,
        writable: latest.current.card.fieldWritable(field),
      }),
    [store]
  )

  const save = useCallback(() => {
    if (now().canSave) send()
  }, [now, send])

  const overwrite = useCallback(() => {
    const { canOverwrite, shown } = now()
    if (!canOverwrite || shown === undefined) return
    // «Перезаписати» — свідома згода з поточним серверним рядком: він і є
    // новою базою.
    store.rebase(shown.version)
    send()
  }, [store, now, send])

  const retry = useCallback(() => {
    const { canRetry, actions } = now()
    if (!canRetry) return
    // Без власної спроби повторюється мутація рядка з журналу. Правок цієї
    // чернетки вона не несе: взята за власну, її успіх перевів би базу нової
    // правки через чужу зміну, а її `conflict` став би станом цієї правки.
    const ownAttempt = held.current !== undefined
    // Повтор несе старі значення, тож і послана ревізія лишається старою.
    const next = actions.retry?.()
    if (ownAttempt && next !== undefined) track(next)
  }, [now, track])

  const cancel = useCallback(() => {
    const { canCancel, actions } = now()
    if (!canCancel) return
    reset()
    actions.cancel?.()
  }, [now, reset])

  const dismiss = useCallback(() => now().actions.dismiss?.(), [now])

  return {
    ...view,
    setValue,
    save,
    overwrite,
    retry,
    cancel,
    dismiss,
    atRisk: riskNow,
  }
}
