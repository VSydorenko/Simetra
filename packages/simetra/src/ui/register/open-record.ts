import { useState } from "react"

/**
 * The value of a key attribute: a plain JSON one, a reference to one of several
 * objects as its type and key. A `bigint` goes as its decimal text.
 */
export type RegisterKeyValue =
  | string
  | number
  | boolean
  | null
  | { readonly type: string; readonly id: string }

/**
 * A record of a register to open in its form. `key` — a stored one: every
 * dimension and the period by the logical name, the scope when the row has it.
 * `initial` — a new one and the dimensions it starts with.
 */
export type RegisterRecord =
  | { readonly key: Readonly<Record<string, RegisterKeyValue>> }
  | { readonly initial: Readonly<Record<string, RegisterKeyValue>> }

/** Where the open record of a register stands. */
export interface RegisterRecordPlace {
  /** The record open in its form; `undefined` — none. */
  readonly opened: RegisterRecord | undefined
  /** Opens the record, in the place of the one already open. */
  onOpen(this: void, record: RegisterRecord): void
  /** Closes the form at once: ask about unsaved values before. */
  onClose(this: void): void
}

/** The place `given` by the route, else one the host keeps itself. */
export function useOpenRecord(
  register: string,
  given: RegisterRecordPlace | undefined
): RegisterRecordPlace {
  // Разом із регістром: ключ одного регістра в іншому назвав би чужий запис.
  const [own, setOwn] = useState<{ register: string; opened: RegisterRecord }>()
  return (
    given ?? {
      opened: own?.register === register ? own.opened : undefined,
      onOpen: (opened) => setOwn({ register, opened }),
      onClose: () => setOwn(undefined),
    }
  )
}
