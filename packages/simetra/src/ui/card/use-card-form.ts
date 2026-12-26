import { useState, useSyncExternalStore } from "react"
import type { CardInput } from "simetra/data"
import { useCardReader, useWriter } from "simetra/data/react"
import {
  createFormController,
  type FormController,
  type FormState,
  type PostingColumns,
} from "simetra/ui/model"

export interface CardForm {
  /**
   * The state of this frame. Its actions belong to it: bind a handler to the
   * state the user sees, never to {@link form}`.getState()`. Show the answer of
   * `change` when it is not `"ok"`: the input was not taken.
   */
  readonly state: FormState
  /** `save` and `atRisk`: both judge the moment of the call. */
  readonly form: FormController
}

/**
 * The form controller of one row in React: the ports over the runtime of the
 * provider and a subscription, no rule of its own. The controller lives as long
 * as the mounted component, so the owner of the draft (`draftOwner`) must be
 * the `key` of that component. `input` is that of the `useRow` beside it, whole:
 * another `include` is a second view, read twice, and without the tabular
 * sections the form would not hear that the row may be written again. `posting` —
 * the columns of an object with the action «Post».
 */
export function useCardForm(
  input: CardInput,
  posting?: PostingColumns
): CardForm {
  const { object, id } = input
  const reader = useCardReader(input)
  const writer = useWriter()
  // `useState`, а не `useMemo`: скинутий кеш стер би введене. Порти першого
  // кадру чинні весь час життя: інший рантайм чи рядок — інший екземпляр.
  const [form] = useState(() =>
    createFormController({
      reader,
      writer: {
        update: (values, base) => writer.update(object, id, values, base),
        ...(posting !== undefined
          ? {
              posting: {
                ...posting,
                post: (values, base) =>
                  writer.perform(
                    object,
                    "post",
                    { key: id, ...base },
                    values && { values }
                  ),
                unpost: (base) =>
                  writer.perform(object, "unpost", { key: id, ...base }),
              },
            }
          : {}),
      },
    })
  )
  const state = useSyncExternalStore(
    form.subscribe,
    form.getState,
    form.getState
  )
  return { state, form }
}
