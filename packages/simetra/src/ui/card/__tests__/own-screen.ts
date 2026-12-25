import { cardReader, writerOf, type DataRuntime } from "simetra/data"
import type { CatalogEntry } from "simetra/model"
import {
  createFormController,
  type FormController,
  type FormState,
} from "simetra/ui/model"

/*
 * Екран застосунку без картки й без React: бере лише публічні входи
 * `simetra/data` і `simetra/ui/model`. Імпорт сюди внутрішнього модуля означав
 * би, що власному екранові публічного входу бракує.
 */
export function openOwnNewScreen(
  runtime: DataRuntime,
  entry: CatalogEntry,
  scope: string
) {
  const writer = writerOf(runtime)
  const object = `${entry.kind}.${entry.name}`
  return screenOf(
    createFormController({
      target: { new: true, entry, scope },
      open: (id) =>
        cardReader(runtime, {
          object,
          id,
          tabularSections: entry.tabularSections.map(({ name }) => name),
        }),
      writer: {
        create: (key, content) =>
          writer.perform(
            object,
            "create",
            { new: true, ...(key === undefined ? {} : { key }) },
            content
          ),
        update: (key, values, base) => writer.update(object, key, values, base),
        defaults: () => writer.defaults(object),
      },
    })
  )
}

/** Екран наявного рядка. */
export function openOwnScreen(
  runtime: DataRuntime,
  object: string,
  id: string
) {
  const writer = writerOf(runtime)
  return screenOf(
    createFormController({
      reader: cardReader(runtime, { object, id }),
      writer: {
        update: (values, base) => writer.update(object, id, values, base),
      },
    })
  )
}

function screenOf(form: FormController) {
  // Кадр екрана: дії й введення належать стану, який він показав.
  let frame: FormState = form.getState()
  const close = form.subscribe(() => (frame = form.getState()))
  frame = form.getState()
  return { frame: () => frame, save: form.save, close }
}
