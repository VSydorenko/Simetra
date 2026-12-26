import { useState, useSyncExternalStore } from "react"
import type { CardInput } from "simetra/data"
import { useWriter, type CardReaders } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { createFormController, type NewRecordPorts } from "simetra/ui/model"
import { canBePosted, postingColumns } from "./posting"
import type { CardForm } from "./use-card-form"

/**
 * The form of a new record in React: the ports over the runtime of the provider
 * and a subscription. As with `useCardForm`, the owner of the draft must be the
 * `key` of the component: another scope or runtime is another record.
 */
export function useNewCardForm(input: {
  readonly object: string
  readonly entry: CatalogEntry
  /** The scope the record is created in; none for an object without one. */
  readonly scope: string | undefined
  /** What the card of the row reads: that of the `useRow` beside it. */
  readonly query: Omit<CardInput, "object" | "id">
  readonly open: NonNullable<CardReaders["open"]>
}): CardForm {
  const { object, entry, scope, query, open } = input
  const writer = useWriter()
  const posting: NewRecordPorts["writer"]["posting"] = canBePosted(entry)
    ? {
        ...postingColumns(entry),
        create: (key, content) =>
          writer.perform(object, "post", { new: true, key }, content),
        post: (key, values, base) =>
          writer.perform(
            object,
            "post",
            { key, ...base },
            values && { values }
          ),
        unpost: (key, base) =>
          writer.perform(object, "unpost", { key, ...base }),
      }
    : undefined
  const [form] = useState(() =>
    createFormController({
      target: { new: true, entry, ...(scope === undefined ? {} : { scope }) },
      open: (id) => open({ object, id, ...query }),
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
        ...(posting === undefined ? {} : { posting }),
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
