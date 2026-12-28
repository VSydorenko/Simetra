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
import { useCanEach, type CanAnswer } from "simetra/data/react"
import { reportName, type CatalogEntry } from "simetra/model"
import type {
  RelatedElement,
  RelatedListNode,
  RelatedNode,
} from "simetra/ui/model"
import { useCatalogIndex, useReportById } from "../catalog"
import type { RowScope } from "../fields"
import { linkCondition, valuesOf } from "../fields/ref-search"
import { WindowsBelow } from "../fields/ref-windows"
import { PART_ROWS_EMPTY } from "../list/geometry"
import { PartList } from "../list/list-host"
import { useNavigation } from "../navigation"
import { Skeleton } from "../primitives/skeleton"
import type {
  RegisterRecord,
  RegisterRecordPlace,
} from "../register/open-record"
import { RecordWindow } from "../register/record-window"
import type { RecordRows } from "../register/records"
import type { RegisterSearch } from "../register/register-address"
import { PartRegister } from "../register/register-host"
import {
  SelectedScopeProvider,
  registerScope,
  selectedScopeOf,
  useSelectedScope,
  type SelectedScope,
} from "../selected-scope"
import { CardReport } from "./card-report"
import { relatedElements } from "./form-body"
import { NewCardWindow } from "./new-card-window"

/** The selected scope inside a card: that of its row stands over the choice. */
const scopeInCard = (
  selected: SelectedScope,
  rowScope: RowScope | null | undefined
): SelectedScope =>
  rowScope ? { ...selected, [rowScope.kind]: rowScope.value } : selected

/**
 * Which related lists and reports of its form the card has: the lists whose rows
 * the user may read and the reports they may use. One subscription, however many
 * of them there are. A new record has none: nothing can refer to it yet. One on
 * the open tab is there while its rights are being read, though it reads nothing:
 * the card remembered the tab, and another one in its place would be gone a
 * moment later.
 */
export function useRelatedElements(
  entry: CatalogEntry,
  rowScope: RowScope | null | undefined,
  creating: boolean,
  /** The open tab. */
  open: string
): {
  has(this: void, element: RelatedElement): boolean
  /** The rights to the element are not known yet. */
  waits(this: void, element: Pick<RelatedElement, "id">): boolean
} {
  const catalog = useCatalogIndex()
  const { byId, registerById, presentationById } = catalog
  const reportById = useReportById()
  const form = presentationById.get(entry.id)?.form
  const selected = useSelectedScope()
  const placed = useMemo(
    () =>
      creating || form === undefined ? [] : relatedElements(form.elements),
    [creating, form]
  )
  // Провайдер скоупу стоїть нижче, над самою вкладкою, тож тут скоуп — явно.
  const scope = scopeInCard(selected, rowScope)
  const targets = [
    ...new Set(placed.map(({ element }) => targetOf(element))),
  ].flatMap((id) => {
    const target = byId.get(id)
    if (target !== undefined)
      return {
        id,
        object: `${target.kind}.${target.name}`,
        scope: selectedScopeOf(target, scope),
      }
    const register = registerById.get(id)
    if (register !== undefined)
      return {
        id,
        object: `${register.kind}.${register.name}`,
        scope: registerScope(register, catalog, scope)?.value,
      }
    const report = reportById(id)
    // Звіт охоплює всі доступні скоупи, тож права питають без вибраного.
    return report === undefined
      ? []
      : { id, object: reportName(report), action: "use" }
  })
  const asked = useCanEach("read", targets)
  // Рядок картки ще не прочитано: у вибраному скоупі відповідь була б про інше.
  const answers =
    rowScope === undefined
      ? asked.map((): CanAnswer => "awaiting-snapshot")
      : asked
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
  const unknown = targets
    .filter(
      ({ id }, n) => answers[n] === "awaiting-snapshot" && !now.includes(id)
    )
    .map(({ id }) => id)
    .join()
  return useMemo(() => {
    const waiting = new Set(
      placed
        .filter(
          ({ tab, element }) =>
            tab === open && unknown.split(",").includes(targetOf(element))
        )
        .map(({ element }) => element.id)
    )
    return {
      has: (element) =>
        now.includes(targetOf(element)) || waiting.has(element.id),
      waits: ({ id }) => waiting.has(id),
    }
  }, [now, unknown, placed, open])
}

/** The object or the register of a related list, or the report, whose right decides. */
const targetOf = (element: RelatedElement): string =>
  element.type === "relatedList" ? element.object : element.report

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
  /** The filter, the search and the order; of a register, the date too. */
  readonly search: RegisterSearch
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
 * The related lists and reports of one card: `draw` draws one on its open tab,
 * `window` is
 * the form of a new record over the card. The window stands apart from the tab:
 * a right read anew may take the tab away, but not what is entered.
 */
export function useRelatedTabs(
  record: Omit<RecordOfCard, "id"> & { id: string | undefined },
  card: RefObject<HTMLElement | null>,
  waits: (element: Pick<RelatedElement, "id">) => boolean
): {
  draw(this: void, node: RelatedNode, alone: boolean): ReactElement
  window: ReactElement | null
} {
  const { registerById } = useCatalogIndex()
  const isRegister = ({ object }: RelatedListNode) => registerById.has(object)
  const [memory, setMemory] = useState<Readonly<Record<string, ListMemory>>>({})
  const [adding, setAdding] = useState<RelatedListNode>()
  const [shown, setShown] = useState<OpenRecord>()
  const rows = useRef<RecordRows | null>(null)
  const { leave } = useNavigation()
  const placeOf = (node: RelatedListNode): RegisterRecordPlace => ({
    opened: shown?.node.id === node.id ? shown.record : undefined,
    onOpen(record) {
      const open = () => setShown({ node, record })
      if (shown === undefined) open()
      else leave(open)
    },
    onClose: () => setShown((now) => (now === shown ? undefined : now)),
  })
  const update = (
    { id }: RelatedListNode,
    change: (last: ListMemory) => ListMemory
  ) => setMemory((all) => ({ ...all, [id]: change(all[id] ?? NOTHING) }))
  // Списки має лише збережений запис.
  const saved = { ...record, id: record.id! }
  return {
    draw: (node, alone) =>
      waits(node)
        ? createElement(
            "div",
            {
              key: node.id,
              "data-loading": "related",
              className: "simetra-card__loading",
            },
            createElement(Skeleton, { lines: PART_ROWS_EMPTY })
          )
        : node.type === "report"
          ? createElement(CardReport, {
              // Інший запис — інший екземпляр: набране в попередньому не лишається.
              key: `${node.id} ${saved.id}`,
              ...{ node, alone, id: saved.id, object: saved.object },
            })
          : createElement(isRegister(node) ? RelatedRegister : RelatedList, {
              key: node.id,
              ...saved,
              ...{ node, alone, memory: memory[node.id] ?? NOTHING },
              ...{ place: placeOf(node), rows },
              // Про створене сказано під тим відбором, під яким його створили.
              onSearch: (change) =>
                update(node, ({ search }) => ({ search: change(search) })),
              onCreate() {
                update(node, ({ search }) => ({ search }))
                setAdding(node)
              },
            }),
    window:
      adding !== undefined
        ? createElement(NewRelated, {
            ...saved,
            ...{ node: adding, card },
            onCreated(created) {
              update(adding, ({ search }) => ({ search, created }))
              setAdding(undefined)
            },
            onClose: () => setAdding(undefined),
          })
        : shown !== undefined
          ? createElement(RelatedRecord, {
              ...saved,
              ...{ node: shown.node, record: shown.record, card, rows },
              place: placeOf(shown.node),
            })
          : null,
  }
}

interface RelatedListProps extends RecordOfCard {
  node: RelatedListNode
  /** Nothing else stands on the tab, so its name is the title. */
  alone: boolean
  memory: ListMemory
  onSearch(change: (latest: RegisterSearch) => RegisterSearch): void
  onCreate(): void
  /** Of a register: its open record and what the window tells the rows. */
  place: RegisterRecordPlace
  rows: RefObject<RecordRows | null>
}

/** The record of a register open over the card, and its tab. */
interface OpenRecord {
  readonly node: RelatedListNode
  readonly record: RegisterRecord
}

/** The register of a related list and the condition that it names the record. */
function useDimension(node: RelatedListNode, { object, id }: RecordOfCard) {
  const register = useCatalogIndex().registerById.get(node.object)!
  const dimension = register.fields.find((one) => one.id === node.attribute)!
  const pinned = useMemo(
    () => linkCondition(dimension, object, id),
    [dimension, object, id]
  )
  return { name: `${register.kind}.${register.name}`, pinned }
}

/**
 * The form of a record of a register over the card, as {@link NewRelated}: a
 * modal window apart from the tab, so neither another tab nor a card read anew
 * takes away what is entered. The dimension of the card is shown, not entered.
 */
function RelatedRecord(
  props: RecordOfCard &
    OpenRecord & {
      place: RegisterRecordPlace
      rows: RefObject<RecordRows | null>
      card: RefObject<HTMLElement | null>
    }
): ReactElement {
  const { node, record, place, rows, card, rowScope } = props
  const { name, pinned } = useDimension(node, props)
  const below = useContext(WindowsBelow)
  return createElement(
    CardScope,
    { rowScope },
    createElement(
      WindowsBelow.Provider,
      { value: below + 1 },
      createElement(RecordWindow, {
        ...{ register: name, record, view: "window" },
        pinned: { [pinned.attribute]: pinned.value },
        onOpen: (next) => (rows.current?.onOpen ?? place.onOpen)(next),
        onWritten: (key) => rows.current?.onWritten(key),
        onDeleted: (key) => rows.current?.onDeleted(key),
        onClose: place.onClose,
        finalFocus: () => rows.current?.finalFocus() ?? card.current,
      })
    )
  )
}

/**
 * The records or the movements of a register whose dimension names the record
 * of the card. Rendered on the open tab only, as {@link RelatedList}.
 */
function RelatedRegister(props: RelatedListProps): ReactElement {
  const { node, rowScope, alone, memory, onSearch, place, rows } = props
  const { name, pinned } = useDimension(node, props)
  return createElement(
    CardScope,
    { rowScope },
    createElement(
      "div",
      { "data-related": node.id, className: "simetra-card__related" },
      createElement(PartRegister, {
        ...{ register: name, search: memory.search, onSearch, record: place },
        part: { pinned, titled: !alone, window: rows },
      })
    )
  )
}

/**
 * The rows whose reference names the record of the card: the list of their
 * object. Rendered on the open tab only: a closed one reads nothing.
 */
function RelatedList(props: RelatedListProps): ReactElement {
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
