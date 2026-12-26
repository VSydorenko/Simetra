import { useState } from "react"
import {
  useRowsEach,
  type UseRowsInput,
  type UseRowsResult,
} from "simetra/data/react"

const NONE: { key: string; inputs: readonly UseRowsInput[] } = {
  key: "[]",
  inputs: [],
}

/**
 * The second wave of a search by a typed text: the reads that scan. One wave at
 * a time: the reads of a newer text wait until those before are answered.
 * `undefined` — the answer to `wanted` is not asked yet.
 */
// Читання, від якого людина пішла, база дочитує: без черги кожна пауза набору
// додавала б скан, і вони забрали б усі місця читань застосунку.
export function useScans(
  wanted: readonly UseRowsInput[]
): readonly UseRowsResult[] | undefined {
  const [held, setHeld] = useState(NONE)
  const results = useRowsEach(held.inputs)
  const key = JSON.stringify(wanted)
  if (held.key === key) return results
  if (!results.some(({ status }) => status === "loading"))
    setHeld({ key, inputs: wanted })
  return undefined
}

/** The matches of one object: the rows of the first read, then of the scan. */
export interface JoinedMatches {
  readonly rows: UseRowsResult["rows"]
  /** `error` — nothing is found, and a read has failed. */
  readonly status: "loading" | "ready" | "error"
  /** There are matches that were not read. */
  readonly isCut: boolean
}

/**
 * Whether the first read has given its rows: a later re-read of them, a failed
 * one too, takes neither them nor the scan away.
 */
export const isAnswered = ({ status, rows }: UseRowsResult): boolean =>
  status === "ready" ||
  status === "refreshing" ||
  (status === "error" && rows.length > 0)

/**
 * Joins the reads of one object. `scan`: `"needless"` — the first read gave
 * enough or there is nothing else to ask; `undefined` — not asked yet.
 */
export function joinMatches(
  first: UseRowsResult,
  scan: UseRowsResult | "needless" | undefined
): JoinedMatches {
  if (scan === "needless" || !isAnswered(first))
    return {
      rows: first.rows,
      status: isAnswered(first)
        ? "ready"
        : first.status === "error"
          ? "error"
          : "loading",
      // Перечитування не вдалося: чи це ще всі збіги, невідомо.
      isCut: first.atEnd === false || first.status === "error",
    }
  const keys = new Set(first.rows.map(({ key }) => key))
  const rows = [
    ...first.rows,
    ...(scan?.rows.filter(({ key }) => !keys.has(key)) ?? []),
  ]
  const isFailed = scan?.status === "error"
  return {
    rows,
    status: isFailed
      ? rows.length === 0
        ? "error"
        : "ready"
      : scan !== undefined && isAnswered(scan)
        ? "ready"
        : "loading",
    // Скан, що не вдався, збігів за початком не ховає: сказано, що це не всі.
    isCut: isFailed || first.status === "error" || scan?.atEnd === false,
  }
}
