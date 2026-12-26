import {
  createElement,
  useContext,
  useLayoutEffect,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react"
import { useCardReaders } from "simetra/data/react"
import type { DocumentKind } from "simetra/model"
import { readCard } from "./actions"
import {
  NOT_READ,
  chosenActions,
  chosenDocuments,
  listReader,
  shownChoice,
  type ChosenActions,
  type ChosenState,
} from "./chosen-document-rules"
import { STALE_CLIENT, openedDocument, type DocumentFields } from "./documents"
import {
  BodySchemasContext,
  useDocumentFields,
  useDocumentRows,
  useSettingsDocument,
  useSettingsDocumentActions,
} from "./settings-documents"

/** The one choice of a kind the person has for the target. */
export type ChosenDocumentChoice<K extends DocumentKind> =
  | {
      /** The application keeps no personal documents: offer no choice. */
      readonly available: false
      readonly current: Extract<ChosenState, { state: "none" }>
    }
  | ({
      readonly available: true
      /** The object of the documents, for the question of rights. */
      readonly object: string
      readonly current: ChosenState<K>
    } & ChosenActions<K>)

export interface ChosenDocumentProps<K extends DocumentKind> {
  kind: K
  /** The id of the object or the report the choice belongs to. */
  target: string
  /**
   * Whether the choice is read again every time it is shown. A page that opens
   * with it from the first frame does not ask for that: the core reads every
   * view of the page again in one request after the hydration.
   */
  anew: boolean
  children(choice: ChosenDocumentChoice<K>): ReactNode
}

const UNAVAILABLE = {
  available: false,
  current: { state: "none" },
} as const

/**
 * Reads, sets and clears the one choice of `kind` for the target. Not public:
 * `DefaultVariant` and the columns of a list are built on it.
 */
// Компонент із функцією-рендером: `useRows` не має форми «не читати».
export function ChosenDocument<K extends DocumentKind>(
  props: ChosenDocumentProps<K>
): ReactNode {
  const fields = useDocumentFields()
  return fields === undefined
    ? props.children(UNAVAILABLE)
    : // Інша ціль — інший вибір: дія, що чекає, не має писати в нову.
      createElement(Chosen<K>, { key: props.target, ...props, fields })
}

function Chosen<K extends DocumentKind>({
  fields,
  kind,
  target,
  anew,
  children,
}: ChosenDocumentProps<K> & { fields: DocumentFields }): ReactElement {
  const view = useDocumentRows(fields, kind, target, anew)
  const items = useMemo(
    () => chosenDocuments(view.rows, fields, kind, target),
    [view.rows, fields, kind, target]
  )
  const id = items[0]?.id ?? null
  const opened = useSettingsDocument({ kind, id })
  const current = useMemo(
    () => shownChoice(view, id === null ? undefined : { id, opened }),
    [view, id, opened]
  )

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
      chosenActions({
        kind,
        target,
        actions,
        async list() {
          const read = await reader.reread()
          if (read === undefined || read.status === "purged")
            return { error: NOT_READ }
          if (read.isStale) return { error: STALE_CLIENT }
          if (read.status === "error") return { error: read.error ?? NOT_READ }
          return {
            items: chosenDocuments(read.rows, fields, kind, target),
            atEnd: read.atEnd === true,
          }
        },
        async open(key) {
          const { read, card } = await readCard(open, {
            object: fields.object,
            id: key,
          })
          return read && card !== undefined
            ? openedDocument(card, fields, kind, schemas, () => {})
            : {
                state: "failed",
                error: card?.error ?? NOT_READ,
                retry: undefined,
              }
        },
      }),
    [kind, target, actions, reader, fields, open, schemas]
  )
  return children({
    available: true,
    object: fields.object,
    current,
    ...choice,
  }) as ReactElement
}
