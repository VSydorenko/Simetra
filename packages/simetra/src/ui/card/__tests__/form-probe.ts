import type { CommandError } from "simetra/model"
import type { ExitRisk, FormState } from "simetra/ui/model"
import type { CardInput, WritableAnswer } from "simetra/data"
import { useCardForm } from "../use-card-form"

/** The state of one frame with the calls a screen makes from it. */
export interface FormProbe extends FormState {
  setValue(field: string, value: unknown, error?: CommandError): WritableAnswer
  save(): boolean
  atRisk(): ExitRisk
  /** «Перенести мої зміни», а за ним «Зберегти». */
  transferAndSave(): boolean
}

/** The form of a card without the card: what a test calls between frames. */
export function useFormProbe(input: CardInput): FormProbe {
  const { state, form } = useCardForm(input)
  return {
    ...state,
    setValue: (field, value, error) =>
      state.change([
        { field, value, ...(error === undefined ? {} : { error }) },
      ])[0]!,
    save: form.save,
    atRisk: form.atRisk,
    transferAndSave: () => state.transfer?.() === true && form.save(),
  }
}
