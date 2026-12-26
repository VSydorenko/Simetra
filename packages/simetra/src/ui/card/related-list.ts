import {
  createElement,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { useCanEach } from "simetra/data/react"
import type { CatalogEntry, CatalogRelatedList } from "simetra/model"
import type { RelatedListNode } from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import type { RowScope } from "../fields"
import { linkCondition, valuesOf } from "../fields/ref-search"
import { WindowsBelow } from "../fields/ref-windows"
import type { ListSearch } from "../list/list-address"
import { PartList } from "../list/list-host"
import {
  SelectedScopeProvider,
  selectedScopeOf,
  useSelectedScope,
  type SelectedScope,
} from "../selected-scope"
import { relatedObjects } from "./form-body"
import { NewCardWindow } from "./new-card-window"

/** The selected scope inside a card: that of its row stands over the choice. */
const scopeInCard = (
  selected: SelectedScope,
  rowScope: RowScope | null | undefined
): SelectedScope =>
  rowScope ? { ...selected, [rowScope.kind]: rowScope.value } : selected

/**
 * Which related lists of its form the card has: those whose rows the user may
 * read. One subscription, however many of them there are. A new record has none:
 * nothing can refer to it yet.
 */
export function useRelatedLists(
  entry: CatalogEntry,
  rowScope: RowScope | null | undefined,
  creating: boolean
): (list: CatalogRelatedList) => boolean {
  const { byId, presentationById } = useCatalogIndex()
  const form = presentationById.get(entry.id)?.form
  const selected = useSelectedScope()
  const targets = useMemo(
    () =>
      creating || form === undefined
        ? []
        : relatedObjects(form.elements).flatMap((id) => byId.get(id) ?? []),
    [creating, form, byId]
  )
  // Провайдер скоупу стоїть нижче, над самою вкладкою, тож тут скоуп — явно.
  const scope = scopeInCard(selected, rowScope)
  const answers = useCanEach(
    "read",
    targets.map((target) => ({
      object: `${target.kind}.${target.name}`,
      scope: selectedScopeOf(target, scope),
    }))
  )
  const [shown, setShown] = useState<readonly string[]>([])
  // Доки права перечитуються, показана вкладка лишається, а ще не показана
  // чекає: вона могла б виявитися забороненою.
  const next = targets.flatMap(({ id }, n) =>
    answers[n] === "awaiting-snapshot"
      ? shown.filter((one) => one === id)
      : answers[n] === "denied"
        ? []
        : [id]
  )
  const same = next.join() === shown.join()
  if (!same) setShown(next)
  const now = same ? shown : next
  return useMemo(
    () =>
      ({ object }) =>
        now.includes(object),
    [now]
  )
}

/** The scope of the row of the card for everything inside. */
function CardScope(props: {
  rowScope: RowScope | null | undefined
  children?: ReactNode
}): ReactElement {
  const selected = useSelectedScope()
  const kind = props.rowScope?.kind
  const value = props.rowScope?.value
  const scope = useMemo(
    () =>
      kind === undefined || value === undefined
        ? selected
        : scopeInCard(selected, { kind, value }),
    [selected, kind, value]
  )
  return createElement(SelectedScopeProvider, { value: scope }, props.children)
}

/** What of a related list outlives its tab: the card holds it. */
interface ListMemory {
  /** The filter, the search and the order. */
  readonly search: ListSearch
  /** The key of the record created last, until another filter or creation. */
  readonly created?: string | undefined
}

const NOTHING: ListMemory = { search: {} }

interface RecordOfCard {
  object: string
  id: string
  rowScope: RowScope | null | undefined
}

/** The reference of a list and the condition that it names the record. */
function useLink(node: RelatedListNode, { object, id }: RecordOfCard) {
  const target = useCatalogIndex().byId.get(node.object)!
  const link = target.attributes.find((one) => one.id === node.attribute)!
  const condition = useMemo(
    () => linkCondition(link, object, id),
    [link, object, id]
  )
  return { name: `${target.kind}.${target.name}`, link, condition }
}

/**
 * The related lists of one card: `list` draws one on its open tab, `window` is
 * the form of a new record over the card. The window stands apart from the tab:
 * a right read anew may take the tab away, but not what is entered.
 */
export function useRelatedTabs(
  record: Omit<RecordOfCard, "id"> & { id: string | undefined },
  card: RefObject<HTMLElement | null>
): {
  list(this: void, node: RelatedListNode, alone: boolean): ReactElement
  window: ReactElement | null
} {
  const [memory, setMemory] = useState<Readonly<Record<string, ListMemory>>>({})
  const [adding, setAdding] = useState<RelatedListNode>()
  const update = (
    { id }: RelatedListNode,
    change: (last: ListMemory) => ListMemory
  ) => setMemory((all) => ({ ...all, [id]: change(all[id] ?? NOTHING) }))
  // Списки має лише збережений запис.
  const saved = { ...record, id: record.id! }
  return {
    list: (node, alone) =>
      createElement(RelatedList, {
        key: node.id,
        ...saved,
        ...{ node, alone, memory: memory[node.id] ?? NOTHING },
        // Про створене сказано під тим відбором, під яким його створили.
        onSearch: (change) =>
          update(node, ({ search }) => ({ search: change(search) })),
        onCreate() {
          update(node, ({ search }) => ({ search }))
          setAdding(node)
        },
      }),
    window:
      adding === undefined
        ? null
        : createElement(NewRelated, {
            ...saved,
            ...{ node: adding, card },
            onCreated(created) {
              update(adding, ({ search }) => ({ search, created }))
              setAdding(undefined)
            },
            onClose: () => setAdding(undefined),
          }),
  }
}

/**
 * The rows whose reference names the record of the card: the list of their
 * object. Rendered on the open tab only: a closed one reads nothing.
 */
function RelatedList(
  props: RecordOfCard & {
    node: RelatedListNode
    /** Nothing else stands on the tab, so its name is the title. */
    alone: boolean
    memory: ListMemory
    onSearch(change: (latest: ListSearch) => ListSearch): void
    onCreate(): void
  }
): ReactElement {
  const { node, rowScope, alone, memory, onSearch, onCreate } = props
  const { name, link, condition } = useLink(node, props)
  return createElement(
    CardScope,
    { rowScope },
    createElement(
      "div",
      { "data-related": node.id, className: "simetra-card__related" },
      createElement(PartList, {
        object: name,
        where: condition,
        search: memory.search,
        onSearch: (change) => onSearch(change),
        // Реквізит, якого створення не пише, лишив би новий запис без цього.
        create: link.insert ? { onCreate } : null,
        part: { titled: !alone, created: memory.created },
      })
    )
  )
}

/** The form of a new record that names the record of the card. */
function NewRelated(
  props: RecordOfCard & {
    node: RelatedListNode
    card: RefObject<HTMLElement | null>
    onCreated(key: string): void
    onClose(): void
  }
): ReactElement {
  const { node, card, rowScope, onCreated, onClose } = props
  const { name, condition } = useLink(node, props)
  const below = useContext(WindowsBelow)
  const created = useRef<string | undefined>(undefined)
  return createElement(
    CardScope,
    { rowScope },
    createElement(
      WindowsBelow.Provider,
      { value: below + 1 },
      createElement(NewCardWindow, {
        object: name,
        initial: valuesOf([condition]),
        onCreated(key) {
          created.current = key
          onCreated(key)
        },
        onClose,
        finalFocus() {
          const list = [
            ...(card.current?.querySelectorAll<HTMLElement>("[data-related]") ??
              []),
          ].find((one) => one.dataset.related === node.id)
          const row = [
            ...(list?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []),
          ]
            .find((slot) => slot.dataset.rowKey === created.current)
            ?.querySelector<HTMLElement>('[role="row"]')
          // Вікно дає фокус без прокрутки, а список тримає на місці той рядок,
          // що був першим: новий над ним лишився б поза екраном.
          if (row)
            requestAnimationFrame(() =>
              row.scrollIntoView({ block: "nearest" })
            )
          return (
            row ??
            list?.querySelector<HTMLElement>('[data-action="create"]') ??
            card.current
          )
        },
      })
    )
  )
}
