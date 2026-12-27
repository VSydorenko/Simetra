import { useState, useSyncExternalStore } from "react"
import type { CardInput } from "simetra/data"
import { useCardReader, useWriter } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import {
  createFormController,
  rowWriter,
  type FormController,
  type FormState,
} from "simetra/ui/model"
import { useFormCodePorts } from "./form-code"
import { postingPorts } from "./posting"

export interface CardForm {
  /**
   * The state of this frame. Its actions belong to it: bind a handler to the
   * state the user sees, never to {@link form}`.getState()`. Show the answer of
   * `change` when it is not `"ok"`: the input was not taken.
   */
  readonly state: FormState
  /** `save`, `commit` and `atRisk`: each judges the moment of the call. */
  readonly form: FormController
}

/**
 * The form controller of one row in React: the ports over the runtime of the
 * provider and a subscription, no rule of its own. The controller lives as long
 * as the mounted component, so the owner of the draft (`draftOwner`) must be
 * the `key` of that component. `input` is that of the `useRow` beside it, whole:
 * another `include` is a second view, read twice, and without the tabular
 * sections the form would not hear that the row may be written again. `entry` is
 * the object of `input`.
 */
export function useCardForm(input: CardInput, entry: CatalogEntry): CardForm {
  const { id } = input
  const reader = useCardReader(input)
  const writer = useWriter()
  const formCode = useFormCodePorts(input.object)
  // `useState`, а не `useMemo`: скинутий кеш стер би введене. Порти першого
  // кадру чинні весь час життя: інший рантайм чи рядок — інший екземпляр.
  const [form] = useState(() =>
    createFormController({
      entry,
      reader,
      writer: rowWriter(postingPorts(writer, entry), id),
      ...formCode,
    })
  )
  const state = useSyncExternalStore(
    form.subscribe,
    form.getState,
    form.getState
  )
  return { state, form }
}
