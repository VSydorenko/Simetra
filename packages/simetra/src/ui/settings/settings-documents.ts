import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react"
import {
  useCardReaders,
  useRow,
  useRows,
  useWriter,
  type UseRowsResult,
} from "simetra/data/react"
import {
  DOCUMENT_BODY_SCHEMAS,
  type DocumentBodySchemas,
  type DocumentKind,
} from "simetra/model"
import { useCatalogIndex } from "../catalog"
import {
  documentActions,
  readDocument,
  type SettingsDocumentActions,
} from "./actions"
import {
  STALE_CLIENT,
  documentFields,
  documentItems,
  documentsQuery,
  openedDocument,
  type DocumentFields,
  type DocumentItem,
  type SettingsDocument,
  type SettingsError,
} from "./documents"

/** Реєстр схем тіла; інший дає лише тест. Не публічний API. */
export const BodySchemasContext = createContext<DocumentBodySchemas>(
  DOCUMENT_BODY_SCHEMAS
)

export function useDocumentFields(): DocumentFields | undefined {
  const catalog = useCatalogIndex()
  return useMemo(() => documentFields(catalog), [catalog])
}

/**
 * The rows of one kind and target. `anew` — read again every time they are
 * shown; without it a list still held is shown as it is, and the core reads it
 * again on its own terms.
 */
export function useDocumentRows(
  fields: DocumentFields,
  kind: DocumentKind,
  target: string,
  anew: boolean
): UseRowsResult {
  const result = useRows({
    object: fields.object,
    ...documentsQuery(fields, kind, target),
    residency: "window",
  })
  // Вигляд, який ще утримано, монтування саме не перечитує, а сигналів об'єкт
  // не має. Перше читання вже в дорозі — друге поруч із ним зайве.
  useEffect(() => {
    if (anew && result.status !== "loading") result.refresh()
    // `refresh` новий на кожен знімок: залежність від нього читала б без кінця.
  }, [fields, kind, target, anew])
  return result
}

/** The documents of one kind and target, the latest changed first. */
export interface SettingsDocumentList {
  /** `false` — the application keeps no personal documents: offer no actions. */
  readonly available: boolean
  /** As `status` of `useRows`; `error` also when only a page reload helps. */
  readonly status: UseRowsResult["status"]
  readonly error?: SettingsError
  /** Without the bodies: `base` serves a rename and a deletion, not a save. */
  readonly documents: readonly DocumentItem[]
  /** `false` — there may be more documents: `loadMore` reads the next ones. */
  readonly atEnd: boolean
  loadMore(): void
  /** Reads the list again, also after an error. */
  refresh(): void
}

export interface SettingsDocumentsProps {
  kind: DocumentKind
  /** The id of the object or the report the documents belong to. */
  target: string
  /** Draws the list. */
  children(list: SettingsDocumentList): ReactNode
}

const noop = () => {}

const UNAVAILABLE: SettingsDocumentList = {
  available: false,
  status: "ready",
  documents: [],
  atEnd: true,
  loadMore: noop,
  refresh: noop,
}

/**
 * The person's own settings documents of one kind for one target: the list,
 * read anew every time it is shown. Changes made in another tab or on another
 * device come with the next reading, not by themselves. Needs `CatalogProvider`
 * and `DataRuntimeProvider`.
 *
 * ```tsx
 * function Variants({ report }: { report: string }) {
 *   const [id, setId] = useState<string | null>(null)
 *   const opened = useSettingsDocument({ kind: "defaultVariant", id })
 *   const actions = useSettingsDocumentActions()
 *   return (
 *     <SettingsDocuments kind="defaultVariant" target={report}>
 *       {(list) =>
 *         list.documents.map((item) => (
 *           <li key={item.id}>
 *             <button onClick={() => setId(item.id)}>{item.name}</button>
 *             <button onClick={() => actions?.remove(item)}>Delete</button>
 *           </li>
 *         ))
 *       }
 *     </SettingsDocuments>
 *   )
 * }
 * ```
 *
 * When the person starts to edit `opened`, copy `opened.body` and `opened.base`
 * together and pass that `base` to `actions.save`: `opened` itself moves on when
 * the document is read again.
 */
// Компонент, а не хук: `useRows` не має форми «не читати», а без об'єкта в
// каталозі запиту бути не може.
export function SettingsDocuments(props: SettingsDocumentsProps): ReactNode {
  const fields = useDocumentFields()
  return fields === undefined
    ? props.children(UNAVAILABLE)
    : createElement(Listed, { ...props, fields })
}

function Listed({
  fields,
  kind,
  target,
  children,
}: SettingsDocumentsProps & { fields: DocumentFields }): ReactElement {
  const result = useDocumentRows(fields, kind, target, true)
  const { status, error, isStale } = result
  return children({
    available: true,
    status: isStale ? "error" : status,
    ...(isStale
      ? { error: STALE_CLIENT }
      : error === undefined
        ? {}
        : { error }),
    documents: documentItems(result.rows, fields, kind, target),
    atEnd: result.atEnd === true,
    loadMore: result.loadAfter,
    refresh: result.refresh,
  }) as ReactElement
}

/**
 * One document of the person by its id, with its body; `null` — nothing is
 * opened: the state is `absent` and nothing is read.
 */
export function useSettingsDocument<K extends DocumentKind>(input: {
  readonly kind: K
  readonly id: string | null
}): SettingsDocument<K> {
  const { kind, id } = input
  const fields = useDocumentFields()
  const schemas = useContext(BodySchemasContext)
  const card = useRow({
    object: fields?.object ?? "",
    id: fields === undefined ? null : id,
  })
  return useMemo(
    () =>
      fields === undefined
        ? { state: "absent" }
        : openedDocument(card, fields, kind, schemas, card.refresh),
    [card, fields, kind, schemas]
  )
}

/**
 * Reads a document as the server has it now; `undefined` — the application keeps
 * none. Not public: a screen that shows a document takes `useSettingsDocument`.
 */
export function useDocumentReader<K extends DocumentKind>(
  kind: K
): ((id: string) => Promise<SettingsDocument<K>>) | undefined {
  const fields = useDocumentFields()
  const schemas = useContext(BodySchemasContext)
  const { open } = useCardReaders()
  return useMemo(
    () => fields && ((id) => readDocument(open, fields, kind, schemas, id)),
    [open, fields, kind, schemas]
  )
}

/**
 * The actions over the person's own settings documents; `undefined` — the
 * application keeps none. Call the hook once per screen and give the same
 * actions to its list and its editor: only actions of one instance wait for
 * each other.
 */
export function useSettingsDocumentActions():
  SettingsDocumentActions | undefined {
  const fields = useDocumentFields()
  const schemas = useContext(BodySchemasContext)
  const writer = useWriter()
  const { open } = useCardReaders()
  return useMemo(
    () => fields && documentActions({ fields, schemas, writer, open }),
    [fields, schemas, writer, open]
  )
}
