import type { CommandError } from "simetra/model"

/**
 * What stays of a refusal once the values of its mutation are erased, or once
 * the mutation left the journal: its code, reason and fate, and what it was
 * done to. Everything else may hold a value of the row or a text of the
 * application (object lifecycle spec §5.4).
 */
// Перелік того, що лишається, а не того, що зникає: нове поле відмови не
// переживе стирання мовчки.
export function bareRefusal<E extends CommandError>(error: E): E {
  const { code, reason, fate, object, operation } = error
  return {
    code,
    ...(reason === undefined ? {} : { reason }),
    ...(fate === undefined ? {} : { fate }),
    ...(object === undefined ? {} : { object }),
    ...(operation === undefined ? {} : { operation }),
  } as E
}
