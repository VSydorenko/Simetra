import { useState, useSyncExternalStore } from "react"
import type { CardInput } from "simetra/data"
import { useWriter, type CardReaders } from "simetra/data/react"
import {
  encodeAttributeValue,
  dayInZone,
  type CatalogEntry,
  type FillSource,
} from "simetra/model"
import { createFormController } from "simetra/ui/model"
import { useTimeZone } from "../catalog"
import { folderValues, isFolder } from "../folder"
import { useFormCodePorts } from "./form-code"
import { postingPorts } from "./posting"
import type { CardForm } from "./use-card-form"

export type InitialValues = Readonly<Record<string, unknown>>

/**
 * What of the values a caller gives a new record may stand in its form: those a
 * create writes and the server takes. The rest is left out, because the user
 * neither entered it nor could always see it to correct.
 */
function writable(entry: CatalogEntry, values: InitialValues): InitialValues {
  const attributes = new Map(entry.attributes.map((a) => [a.name, a]))
  return Object.fromEntries(
    Object.entries(values).filter(([name, value]) => {
      const attribute = attributes.get(name)
      return (
        attribute?.insert === true &&
        !(
          "error" in
          encodeAttributeValue(attribute, value, name, "attribute", {
            maxBytes: true,
            day: true,
          })
        )
      )
    })
  )
}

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
  /** Values beside the defaults, not entered by the user; read once, as the form opens. */
  readonly initial?: InitialValues | undefined
  /**
   * The day `YYYY-MM-DD` an `autotime` date opens with, read once; without it —
   * the day of the project zone now.
   */
  readonly today?: string | undefined
  /** The record the server fills this one from; read once. */
  readonly source?: FillSource | undefined
  /** What the card of the row reads: that of the `useRow` beside it. */
  readonly query: Omit<CardInput, "object" | "id">
  readonly open: NonNullable<CardReaders["open"]>
}): CardForm {
  const { object, entry, scope, initial, today, source, query, open } = input
  const writer = useWriter()
  const timezone = useTimeZone()
  const formCode = useFormCodePorts(object, scope, source)
  const [form] = useState(() =>
    createFormController({
      target: {
        new: true,
        entry,
        timezone,
        ...(scope === undefined ? {} : { scope }),
      },
      open: (id) => open({ object, id, ...query }),
      writer: {
        ...postingPorts(writer, entry),
        create: (key, content) =>
          writer.perform(
            object,
            "create",
            { new: true, ...(key === undefined ? {} : { key }) },
            content
          ),
        // Під чернеткою, а не в ній: правкою людини ці значення не стають.
        defaults() {
          const given = writable(entry, initial ?? {})
          // Лише день: час поставить сервер, коли писатиме.
          const day = today ?? dayInZone(new Date().toISOString(), timezone)
          const dated = entry.attributes.filter((a) => a.autotime === true)
          const usual = {
            ...writer.defaults(object),
            ...writable(
              entry,
              Object.fromEntries(dated.map((a) => [a.name, day]))
            ),
          }
          return {
            ...(isFolder(entry, given) ? folderValues(entry, usual) : usual),
            ...given,
          }
        },
      },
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
