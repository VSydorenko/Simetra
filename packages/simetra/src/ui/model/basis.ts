import type { RowView } from "simetra/data"

/*
 * Основа чернетки: однакове для режимів збереження `explicit` і `autosave`
 * (спека життєвого циклу §5.9). Мить і форма запису в кожного режиму свої, тож
 * тут їх немає (ADR-0169). Вхід сторожа виходу — `ExitFacts` поруч, в `exit.ts`.
 */

/** A row that carries values: `removed` and `hidden` have none. */
export type ShownRow = Exclude<RowView, { state: "removed" | "hidden" }>

/** What the read of a card says about showing its values. */
export interface ShowFacts {
  /** The row as the view shows it; `undefined` until it is read. */
  readonly row: RowView | undefined
  /** The view of the row was purged. */
  readonly purged: boolean
}

/**
 * Whether values of a record may be shown: `purged` — never again, the edits
 * are dropped; `hidden` — not now, the edits are kept; `shown` — over `row`,
 * `undefined` until it is read.
 */
export type ValueShow =
  | { readonly state: "purged" | "hidden"; readonly row?: undefined }
  | { readonly state: "shown"; readonly row: ShownRow | undefined }

/** The only answer to «may a value reach the DOM», for a value of the row and of an edit alike. */
export function valueShow({ row, purged }: ShowFacts): ValueShow {
  if (purged || row?.state === "removed") return { state: "purged" }
  if (row?.state === "hidden") return { state: "hidden" }
  return { state: "shown", row }
}

/**
 * Whether an edit of a field is taken. Only its start asks for the permission:
 * the base of an open edit is as old as its value, so its next value is always
 * taken.
 */
export const takesEdit = (open: boolean, editable: boolean): boolean =>
  open || editable

/** The edit of one field, from its start to its finish. */
export interface FieldEdit<Base> {
  /** What the user saw when the edit started; it never moves while the edit is open. */
  readonly base: Base
  readonly value: unknown
}

/** An event of a {@link FieldEdit}. */
export type FieldEditEvent<Base> =
  | {
      /** `start` — the field took the focus; `value` — the user entered a value. */
      readonly type: "start" | "value"
      /** For `start` the shown value, for `value` the entered one. */
      readonly value: unknown
      /** What the user sees before this event: the base of a new edit. */
      readonly base: Base
      /** The field may be edited now; an open edit does not ask. */
      readonly editable: boolean
    }
  /** The edit is over: its value was handed over or dropped. */
  | { readonly type: "finish" }

/** The edit after `event`; `undefined` — there is none. */
export function fieldEdit<Base>(
  edit: FieldEdit<Base> | undefined,
  event: FieldEditEvent<Base>
): FieldEdit<Base> | undefined {
  if (event.type === "finish") return undefined
  if (!takesEdit(edit !== undefined, event.editable)) return undefined
  // Повторний фокус не бере ні нової бази, ні показаного значення: інакше
  // введене порівнювали б із самим собою, і правка мовчки зникла б.
  if (edit !== undefined && event.type === "start") return edit
  return {
    base: edit === undefined ? event.base : edit.base,
    value: event.value,
  }
}

// Номер рантайму: WeakMap не тримає рантайму після його заміни, а лічильник
// модуля не дає двом рантаймам одного номера.
const runtimeNumbers = new WeakMap<object, number>()
let lastRuntimeNumber = 0

/**
 * The owner of a draft as a stable key: the runtime, the object and the row
 * key. Another owner is another draft, so give it to the component that holds
 * the draft as its React `key`. `runtime` is compared by identity: pass the
 * runtime or its only writer, the same one every time.
 */
export function draftOwner(
  runtime: object,
  object: string,
  id: string
): string {
  let n = runtimeNumbers.get(runtime)
  if (n === undefined) {
    n = ++lastRuntimeNumber
    runtimeNumbers.set(runtime, n)
  }
  return JSON.stringify([n, object, id])
}
