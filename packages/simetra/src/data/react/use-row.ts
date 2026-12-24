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
export type UseRowInput = CardInput

/** The facts of the card in this frame, and its actions. */
export interface UseRowResult extends CardSnapshot, CardActions {}

/** One card: the header row and the requested tabular sections. */
export function useRow(input: UseRowInput): UseRowResult {
  const source = useCoreSource()
  const { core } = source
  const reason = core === undefined ? source.reason : undefined
  const { object, id, tabularSections } = input
  const store = useMemo(
    // Хендли ядра мемоізовані за формою, тож повторне створення сховища
    // (StrictMode, відкинутий `useMemo`) нового вигляду й запиту не дає.
    () => cardStore(core, reason, { object, id, tabularSections }),
    // Вхід — за значенням: масив ТЧ на кожному кадрі новий.
    [core, reason, JSON.stringify([object, id, tabularSections ?? []])]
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
