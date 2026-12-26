import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { CatalogEntry, CatalogInterfaceObject } from "simetra/model"
import type { FieldColumn } from "../fields"
import type { ChosenDocumentChoice } from "../settings/chosen-document"
import type { SettingsError } from "../settings/documents"
import { chosenColumns, usualColumns } from "./list-columns"

/** Why the choice cannot be changed now, and what a person can do about it. */
export type ChoiceProblem =
  | { readonly kind: "damaged"; readonly reset: () => void }
  | { readonly kind: "format-unknown" }
  | {
      readonly kind: "not-read"
      readonly error: SettingsError
      readonly retry: (() => void) | undefined
    }
  | {
      readonly kind: "not-saved"
      readonly error: SettingsError
      readonly retry: () => void
    }

export interface ListChoice {
  /** The columns to show; `undefined` — the choice is still being read. */
  readonly columns: readonly FieldColumn[] | undefined
  readonly problem: ChoiceProblem | undefined
  /** What changes the choice; `undefined` — nothing keeps it now. */
  readonly edit:
    | {
        /** Shows the columns at once; {@link save} writes them. */
        show(columns: readonly FieldColumn[]): void
        /** Writes what was shown since the last write; nothing — does nothing. */
        save(): void
        /** Returns the usual columns at once: the choice is taken out. */
        reset(): void
      }
    | undefined
}

/**
 * The columns of a list by the choice of the person. What the person has just
 * chosen stays on the screen whatever happens to the write.
 */
export function useListChoice(
  entry: CatalogEntry,
  presentation: CatalogInterfaceObject | undefined,
  choice: ChosenDocumentChoice<"listVariant">
): ListChoice {
  // Перечитування не скидає показаного: доки воно йде, діє прочитане раніше.
  const [settled, setSettled] = useState(choice.current)
  if (choice.current.state !== "reading" && choice.current !== settled)
    setSettled(choice.current)
  const current = choice.current.state === "reading" ? settled : choice.current

  /** Вибір цього екрана: id колонок; `null` — типові; `undefined` — як у базі. */
  const [own, setOwn] = useState<readonly string[] | null>()
  const [failed, setFailed] = useState<{
    error: SettingsError
    retry: () => void
  }>()
  const stored = current.state === "ready" ? current.body.columns : undefined
  const ids = own === undefined ? stored : (own ?? undefined)
  const columns = useMemo(
    () =>
      own === undefined && current.state === "reading"
        ? undefined
        : ids === undefined
          ? usualColumns(entry, presentation)
          : chosenColumns(entry, presentation, ids).shown,
    [entry, presentation, own, current.state, ids]
  )

  const { available } = choice
  const set = available ? choice.set : undefined
  const clear = available ? choice.clear : undefined
  /** Показане, але ще не записане. */
  const unsaved = useRef<readonly string[] | undefined>(undefined)
  /** Номер останньої дії: збій старішої вже нічого не каже й не вертає. */
  const turn = useRef(0)
  const seen = useMemo(
    () =>
      current.state === "ready"
        ? { id: current.id, base: current.base }
        : current.state === "none" && current.reason === undefined
          ? null
          : undefined,
    [current]
  )
  const save = useCallback(() => {
    const columns = unsaved.current
    if (columns === undefined || set === undefined) return
    const mine = ++turn.current
    unsaved.current = undefined
    setFailed(undefined)
    void set(
      { kind: "listVariant", format: 1, columns: [...columns] },
      seen
    ).then((done) => {
      if (done.ok || mine !== turn.current) return
      unsaved.current = columns
      setFailed({ error: done.error, retry: () => latest.current() })
    })
  }, [set, seen])
  const latest = useRef(save)
  useEffect(() => {
    latest.current = save
  }, [save])

  const reset = useCallback(() => {
    if (clear === undefined) return
    const mine = ++turn.current
    unsaved.current = undefined
    setOwn(null)
    setFailed(undefined)
    void clear(seen).then((done) => {
      if (!done.ok && mine === turn.current)
        setFailed({ error: done.error, retry: () => resetLatest.current() })
    })
  }, [clear, seen])
  const resetLatest = useRef(reset)
  useEffect(() => {
    resetLatest.current = reset
  }, [reset])

  const show = useCallback(
    (next: readonly FieldColumn[]) => {
      const shown = next.flatMap(({ attribute }) => attribute.id ?? [])
      // Колонку, якої ця збірка не знає, зберігаємо: її може знати новіша.
      const { unknown } = chosenColumns(entry, presentation, stored ?? [])
      turn.current++
      unsaved.current = [...shown, ...unknown]
      setOwn(unsaved.current)
    },
    [entry, presentation, stored]
  )

  const problem = ((): ChoiceProblem | undefined => {
    if (failed !== undefined) return { kind: "not-saved", ...failed }
    if (own !== undefined) return undefined
    if (current.state === "failed")
      return {
        kind: "not-read",
        error: current.error,
        retry: current.retry,
      }
    if (current.state !== "none" || !("reason" in current)) return undefined
    return current.reason === "damaged"
      ? { kind: "damaged", reset }
      : current.reason === "format-unknown"
        ? { kind: "format-unknown" }
        : undefined
  })()

  const closed =
    columns === undefined ||
    (problem !== undefined && problem.kind !== "not-saved")
  return {
    columns,
    problem,
    edit: available && !closed ? { show, save, reset } : undefined,
  }
}
