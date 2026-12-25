import {
  createElement,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react"
import { useCardReaders } from "simetra/data/react"
import { readCard } from "./actions"
import {
  DEFAULT_KIND,
  NOT_READ,
  defaultDocuments,
  defaultVariantActions,
  listReader,
  shownDefault,
  type DefaultVariantAnswer,
  type DefaultVariantState,
} from "./default-variant-rules"
import { STALE_CLIENT, openedDocument, type DocumentFields } from "./documents"
import {
  BodySchemasContext,
  useDocumentFields,
  useDocumentRows,
  useSettingsDocument,
  useSettingsDocumentActions,
} from "./settings-documents"

/** Which variant opens by default for the target, and the choice of it. */
export type DefaultVariantChoice =
  | {
      /** The application keeps no personal documents: offer no choice. */
      readonly available: false
      readonly current: { readonly state: "none" }
    }
  | {
      readonly available: true
      /**
       * - `reading` — not read yet, also for a moment after an own `set`;
       * - `ready` — `variant` is the id given to `set`; the variant itself may
       *   be gone by now: when its document is `absent`, open the standard one;
       * - `none` — nothing is chosen, open the standard variant; with a
       *   `reason` (see `SettingsDocument`) there is a choice nobody can read;
       * - `failed` — the read failed; without `retry` only reloading helps.
       */
      readonly current: DefaultVariantState
      /** Makes the variant the default one of the person for the target. */
      set(variant: string): Promise<DefaultVariantAnswer>
      /**
       * Leaves the target without a default variant. After a refusal the
       * default variant is the one it was, except with `error.fate`
       * `"unknown"`: then it may be cleared already. Show the error and offer a
       * repeat.
       */
      clear(): Promise<DefaultVariantAnswer>
    }

export interface DefaultVariantProps {
  /** The id of the object or the report the variants belong to. */
  target: string
  /** Draws what depends on the default variant. */
  children(choice: DefaultVariantChoice): ReactNode
}

const UNAVAILABLE = {
  available: false,
  current: { state: "none" },
} as const satisfies DefaultVariantChoice

/**
 * The default variant of the person for one target: reads it, sets it and
 * clears it. Take `current` once to open the screen, and then only to show
 * which variant is the default one: it goes through `reading` after an own
 * `set`. Keep the component at the level of the screen, not of a menu that
 * closes on a click: `set` and `clear` read the list before they write, and one
 * whose component is gone before that reading ends with a refusal. Gone later,
 * it may still write and resolve with `ok`. They go one at a time, in the
 * order of the calls; the promise resolves with the refusal too. A choice made
 * in another tab comes with the next reading. Needs `CatalogProvider` and
 * `DataRuntimeProvider`.
 *
 * ```tsx
 * function DefaultToggle(props: { report: string; variant: string }) {
 *   const [error, setError] = useState<CommandError | DataError>()
 *   return (
 *     <DefaultVariant target={props.report}>
 *       {(choice) => {
 *         if (!choice.available) return null
 *         const { current } = choice
 *         if (current.state === "failed")
 *           return (
 *             <>
 *               <RefusalText error={current.error} />
 *               {current.retry && <Button onClick={current.retry}>Retry</Button>}
 *             </>
 *           )
 *         const isDefault =
 *           current.state === "ready" && current.variant === props.variant
 *         const toggle = async () => {
 *           const done = await (isDefault
 *             ? choice.clear()
 *             : choice.set(props.variant))
 *           setError(done.ok ? undefined : done.error)
 *         }
 *         return (
 *           <>
 *             <Button disabled={current.state === "reading"} onClick={toggle}>
 *               {isDefault ? "Do not open by default" : "Open by default"}
 *             </Button>
 *             {error && <RefusalText error={error} />}
 *           </>
 *         )
 *       }}
 *     </DefaultVariant>
 *   )
 * }
 * ```
 */
export function DefaultVariant(props: DefaultVariantProps): ReactNode {
  const fields = useDocumentFields()
  return fields === undefined
    ? props.children(UNAVAILABLE)
    : // Інша ціль — інший вибір: дія, що чекає, не має писати в нову.
      createElement(Chosen, { key: props.target, ...props, fields })
}

function Chosen({
  fields,
  target,
  children,
}: DefaultVariantProps & { fields: DocumentFields }): ReactElement {
  const view = useDocumentRows(fields, DEFAULT_KIND, target)
  const items = useMemo(
    () => defaultDocuments(view.rows, fields, target),
    [view.rows, fields, target]
  )
  const id = items[0]?.id ?? null
  const opened = useSettingsDocument({ kind: DEFAULT_KIND, id })
  const current = shownDefault(view, id === null ? undefined : opened)

  const { open } = useCardReaders()
  // Новий рантайм — інша людина: перелік, на який чекала дія, їй не належить.
  const reader = useMemo(() => listReader(), [open])
  // Ефект розмітки: між кадром і звичайним ефектом дія взяла б за нове читання
  // кадр, старіший за неї.
  useLayoutEffect(() => reader.show(view), [reader, view])
  useLayoutEffect(() => () => reader.show(undefined), [reader])

  const schemas = useContext(BodySchemasContext)
  // Об'єкт є, тож дії є.
  const actions = useSettingsDocumentActions()!
  const choice = useMemo(
    () =>
      defaultVariantActions({
        target,
        actions,
        async list() {
          const read = await reader.reread()
          if (read === undefined || read.status === "purged")
            return { error: NOT_READ }
          if (read.isStale) return { error: STALE_CLIENT }
          if (read.status === "error") return { error: read.error ?? NOT_READ }
          return {
            items: defaultDocuments(read.rows, fields, target),
            atEnd: read.atEnd === true,
          }
        },
        async open(key) {
          const { read, card } = await readCard(open, {
            object: fields.object,
            id: key,
          })
          return read && card !== undefined
            ? openedDocument(card, fields, DEFAULT_KIND, schemas, () => {})
            : {
                state: "failed",
                error: card?.error ?? NOT_READ,
                retry: undefined,
              }
        },
      }),
    [target, actions, reader, fields, open, schemas]
  )
  return children({ available: true, current, ...choice }) as ReactElement
}
