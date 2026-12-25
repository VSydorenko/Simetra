import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import { createFormController, type FormState } from "simetra/ui/model"

/*
 * Екран застосунку без картки й без React: бере лише публічні входи
 * `simetra/data` і `simetra/ui/model`. Імпорт сюди внутрішнього модуля означав
 * би, що власному екранові публічного входу бракує.
 */
export function openOwnScreen(
  runtime: DataRuntime,
  object: string,
  id: string
) {
  const writer = writerOf(runtime)
  const form = createFormController({
    reader: cardReader(runtime, { object, id }),
    writer: {
      update: (values, base) => writer.update(object, id, values, base),
    },
  })
  // Кадр екрана: дії й введення належать стану, який він показав.
  let frame: FormState = form.getState()
  const close = form.subscribe(() => (frame = form.getState()))
  frame = form.getState()
  return { frame: () => frame, save: form.save, close }
}
