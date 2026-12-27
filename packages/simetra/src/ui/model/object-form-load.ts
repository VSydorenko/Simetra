import type { ObjectForm, ObjectForms } from "./object-form"

/** The lazy import of the form code of one object, from `objectForms`. */
type ObjectFormLoader = ObjectForms[string]

type Handler = ObjectForm["change"]

/*
 * Поза React: код завантажує маршрут, а бере картка, і той самий код потрібен
 * кожній картці об'єкта. Ключ — сам завантажувач, бо він один на застосунок.
 */
const loaded = new WeakMap<ObjectFormLoader, Handler>()
const loading = new WeakMap<ObjectFormLoader, Promise<void>>()

/** The `change` of the form code; `undefined` until {@link loadObjectForm} is done. */
export const objectFormChange = (
  loader: ObjectFormLoader
): Handler | undefined => loaded.get(loader)

/**
 * Loads the form code of `object` (`"<Kind>.<Name>"`) once for all its forms.
 * A failure is not kept: the next call asks for the module again.
 */
export function loadObjectForm(
  object: string,
  loader: ObjectFormLoader
): Promise<void> {
  if (loaded.has(loader)) return Promise.resolve()
  const running = loading.get(loader)
  if (running !== undefined) return running
  const load = read(object, loader).finally(() => loading.delete(loader))
  loading.set(loader, load)
  return load
}

async function read(object: string, loader: ObjectFormLoader): Promise<void> {
  // Файл пише застосунок, а згенерований перелік тип стирає: JavaScript чи
  // приведення типу дали б тут будь-що.
  const module: { default?: Partial<ObjectForm> | null } = await loader()
  const form = module.default
  if (typeof form?.change !== "function")
    throw Object.assign(
      new TypeError(
        `The form code of "${object}" has no change in its default export. ` +
          "The form file of an object with presentation.changeHandler exports a form with change. " +
          "Write `export default defineObjectForm<…>({ change({ change, draft }) { … } })`, or remove presentation.changeHandler and the file. (ui.object-form-no-change)"
      ),
      { code: "ui.object-form-no-change" }
    )
  loaded.set(loader, (args) => (form as ObjectForm).change(args))
}
