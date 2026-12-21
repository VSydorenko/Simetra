import { key } from "./core-support"

/*
 * Ключі, рядки ТЧ, поля й значення моделі журналу (спека #810 §5.8): спільні для
 * раннера, генераторів кроків і суддів.
 */

/** The card and section key: the confirmed row and its confirming re-read. */
export const K1 = key(1)
/** A key held only by a list: its lazy `notes` shows once a card-form read stored it. */
export const K2 = key(2)
/** A key no view holds until the model mounts its card: no row, no `server`. */
export const K3 = key(3)
export const KEYS = [K1, K2, K3] as const
export const L1 = key(901)
export const L2 = key(902)
export const LINES = [L1, L2] as const
/** The small journal limit (`CoreLimits.journalMax`): В13, В14 reach it. */
export const JOURNAL_MAX = 3
/*
 * Поля моделі. `status` (Ref-перелік) не взято: рядок засіву його не має, тож
 * запис з базою осідає `failed` без `run` (JSDoc `UpdateOptions.baseValues`), а
 * чужий запис фейка пише його без перекладу в мітку збереження.
 */
export const FIELDS = ["title", "notes"] as const
export type Field = (typeof FIELDS)[number]
export const LINE_FIELDS = ["qty", "comment"] as const
export type LineField = (typeof LINE_FIELDS)[number]
/** The values the model and the foreign writer give: collisions are the point (А1). */
export const VALUES: Readonly<Record<Field, readonly unknown[]>> = {
  title: ["a", "b", "c"],
  notes: ["x", "y", "z"],
}
export const LINE_VALUES: Readonly<Record<LineField, readonly unknown[]>> = {
  qty: [1, 2, 3],
  comment: ["p", "q", "r"],
}
