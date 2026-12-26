import {
  createElement,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactElement,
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

/** The filter, the search and the order of a related list while its tab is closed. */
export interface RelatedListState {
  search: ListSearch
  onSearch(this: void, change: (latest: ListSearch) => ListSearch): void
}

/**
 * The rows whose reference names the record of the card: the list of their
 * object, with «Create» in a window over the card, so what is entered in the
 * card stays. Rendered on the open tab only: a closed one reads nothing.
 */
export function RelatedList(
  props: RelatedListState & {
    node: RelatedListNode
    /** The object and the key of the record of the card. */
    object: string
    id: string
    rowScope: RowScope | null | undefined
    /** Nothing else stands on the tab, so its name is the title. */
    alone: boolean
  }
): ReactElement | null {
  const { node, object, id, rowScope, alone, search, onSearch } = props
  const target = useCatalogIndex().byId.get(node.object)!
  const link = target.attributes.find((one) => one.id === node.attribute)!
  const condition = useMemo(
    () => linkCondition(link, object, id),
    [link, object, id]
  )
  const selected = useSelectedScope()
  const kind = rowScope?.kind
  const value = rowScope?.value
  const scope = useMemo(
    () =>
      kind === undefined || value === undefined
        ? selected
        : scopeInCard(selected, { kind, value }),
    [selected, kind, value]
  )
  const below = useContext(WindowsBelow)
  const root = useRef<HTMLDivElement | null>(null)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<string>()
  const createdNow = useRef<string | undefined>(undefined)
  // Скоуп рядка ще невідомий: під вибраним список показав би чужі рядки.
  if (rowScope === undefined) return null
  const name = `${target.kind}.${target.name}`
  return createElement(
    SelectedScopeProvider,
    { value: scope },
    createElement(
      "div",
      {
        ref: root,
        "data-related": node.id,
        className: "simetra-card__related",
      },
      createElement(PartList, {
        object: name,
        where: condition,
        search,
        onSearch(change) {
          // Про створене сказано під тим відбором, під яким його створили.
          setCreated(undefined)
          onSearch(change)
        },
        // Реквізит, якого створення не пише, лишив би новий запис без цього.
        create: link.insert
          ? {
              onCreate() {
                createdNow.current = undefined
                setCreating(true)
              },
            }
          : null,
        part: { titled: !alone, created },
      })
    ),
    !creating
      ? null
      : createElement(
          WindowsBelow.Provider,
          { value: below + 1 },
          createElement(NewCardWindow, {
            object: name,
            initial: valuesOf([condition]),
            onCreated(key) {
              createdNow.current = key
              setCreated(key)
              setCreating(false)
            },
            onClose: () => setCreating(false),
            finalFocus() {
              const within = (selector: string) => [
                ...(root.current?.querySelectorAll<HTMLElement>(selector) ??
                  []),
              ]
              const row = within("[data-row-key]")
                .find((slot) => slot.dataset.rowKey === createdNow.current)
                ?.querySelector<HTMLElement>('[role="row"]')
              // Вікно дає фокус без прокрутки, а список тримає на місці той
              // рядок, що був першим: новий над ним лишився б поза екраном.
              if (row)
                requestAnimationFrame(() =>
                  row.scrollIntoView({ block: "nearest" })
                )
              return row ?? within('[data-action="create"]')[0] ?? null
            },
          })
        )
  )
}
