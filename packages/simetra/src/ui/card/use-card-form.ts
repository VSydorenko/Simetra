import { useState, useSyncExternalStore } from "react"
import { useCardReader, useWriter } from "simetra/data/react"
import {
  createFormController,
  type FormController,
  type FormState,
} from "simetra/ui/model"

export interface CardFormInput {
  /** Logical object name `"<kind>.<name>"`. */
  readonly object: string
  /** The row key. */
  readonly id: string
}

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
 * the `key` of that component.
 */
export function useCardForm({ object, id }: CardFormInput): CardForm {
  const reader = useCardReader({ object, id })
  const writer = useWriter()
  // `useState`, а не `useMemo`: скинутий кеш стер би введене. Порти першого
  // кадру чинні весь час життя: інший рантайм чи рядок — інший екземпляр.
  const [form] = useState(() =>
    createFormController({
      reader,
      writer: {
        update: (values, base) => writer.update(object, id, values, base),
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
