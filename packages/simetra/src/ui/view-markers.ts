import type { RowView } from "simetra/data/react"

/**
 * Маркери стану подання (спека «Споживач поза монорепо» §5.5): документований
 * контракт DOM для тестів застосунку, атрибути є й у production-збірці. Тест
 * чекає `[data-view-state="ready"][data-writes="idle"]` замість таймера.
 */

/** Значення `data-view-state`: стан вибірки (`docs/architecture/client-data.md` «Стани рядка й правило стабільності»), решта станів — `ready`. */
export type ViewState = "loading" | "refreshing" | "ready"

/** Значення `data-writes`. */
export type WritesState = "pending" | "idle"

/**
 * `loading` — даних ще немає; `refreshing` — дані є, перечитуються; усе
 * інше (`ready`, `error`, `purged`) — `ready`: подання вже не чекає даних, а
 * причину відмови показує власний слот.
 */
export function viewStateOf(
  status: "loading" | "ready" | "refreshing" | "error" | "purged"
): ViewState {
  return status === "loading" || status === "refreshing" ? status : "ready"
}

/** `pending`, коли хоч один рядок області чекає запису: стан `pending` чи `unknown`. */
export function writesOf(
  rows: Iterable<{ readonly state: RowView["state"] }>
): WritesState {
  for (const row of rows)
    if (row.state === "pending" || row.state === "unknown") return "pending"
  return "idle"
}

/** Атрибути області `[data-region="list"]` і `[data-region="card"]`. */
export function viewMarkers(
  status: Parameters<typeof viewStateOf>[0],
  rows: Iterable<{ readonly state: RowView["state"] }>
): { "data-view-state": ViewState; "data-writes": WritesState } {
  return {
    "data-view-state": viewStateOf(status),
    "data-writes": writesOf(rows),
  }
}
