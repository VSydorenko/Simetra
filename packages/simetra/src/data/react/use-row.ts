import { useMemo, useSyncExternalStore } from "react"
import {
  cardStore,
  type CardActions,
  type CardInput,
  type CardSnapshot,
} from "../card-reader"
import { useCoreSource } from "./provider"

export type { CardSection } from "../card-reader"

/** What {@link useRow} reads. */
export interface UseRowInput extends Omit<CardInput, "id"> {
  /**
   * The row key. `null` — there is no row to read: the hook holds no view and
   * sends no request, `row` is `undefined`, `tabularSections` is empty,
   * `writable` is `"stale-row"`, `editable` is `false` and `status` is `"ready"`
   * (never `"loading"`, with a live runtime or without one).
   */
  readonly id: string | null
}

/** The facts of the card in this frame, and its actions. */
export interface UseRowResult extends CardSnapshot, CardActions {}

/** One card: the header row and the requested tabular sections. */
export function useRow(input: UseRowInput): UseRowResult {
  const source = useCoreSource()
  const { core } = source
  const reason = core === undefined ? source.reason : undefined
  const { object, id, tabularSections, include } = input
  const store = useMemo(
    // Хендли ядра мемоізовані за формою, тож повторне створення сховища
    // (StrictMode, відкинутий `useMemo`) нового вигляду й запиту не дає.
    () => cardStore(core, reason, { object, id, tabularSections, include }),
    // Вхід — за значенням: масиви ТЧ і `include` на кожному кадрі нові.
    [
      core,
      reason,
      JSON.stringify([object, id, tabularSections ?? [], include ?? []]),
    ]
  )
  const card = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  )
  return useMemo(
    // `now` — сховища цього кадру: незакомічений кадр іншої картки відповіді не
    // підмінить.
    () => ({ ...card, now: store.now, refresh: store.refresh }),
    [card, store]
  )
}
