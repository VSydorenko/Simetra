import {
  createElement,
  Fragment,
  useId,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react"
import {
  reportName,
  type CatalogEntry,
  type CatalogFormElement,
  type LocalizedString,
} from "simetra/model"
import {
  formLayout,
  isRelated,
  type FormLayout,
  type FormNode,
  type RelatedElement,
  type RelatedListNode,
  type RelatedNode,
} from "simetra/ui/model"
import { useCatalogIndex, useReportById } from "../catalog"
import { useTexts } from "../messages"
import { Tabs, type TabItem } from "../primitives/tabs"

/** The tab of what the form keeps on the card itself. */
export const MAIN_TAB = "main"
/** The tab of the platform with the movements of a document. */
export const MOVEMENTS_TAB = "movements"

/** A related element of the form and the tab it stands on when the card has it. */
export interface PlacedRelated {
  readonly tab: string
  readonly element: RelatedElement
}

/** Every related list and report of the form, wherever it stands. */
export function relatedElements(
  elements: readonly CatalogFormElement[]
): readonly PlacedRelated[] {
  const inside = (
    list: readonly CatalogFormElement[],
    tab?: string
  ): PlacedRelated[] =>
    list.flatMap((element) => {
      if (isRelated(element)) return [{ tab: tab ?? element.id, element }]
      switch (element.type) {
        case "group":
          return inside(element.children, tab)
        case "tabs":
          return element.children.flatMap(({ children }) =>
            inside(children, tab)
          )
        default:
          return []
      }
    })
  return elements.flatMap((element) =>
    // Оголошена вкладка — лише та, що в корені: решту картка малює розділами.
    element.type === "tabs"
      ? element.children.flatMap(({ id, children }) => inside(children, id))
      : inside([element])
  )
}

/** The form of an object as this card draws it. */
export function useFormLayout(
  entry: CatalogEntry,
  /** The names of the header fields this card has. */
  fields: readonly { readonly name: string }[],
  /** Whether this card has the related element; stable between frames. */
  has: (element: RelatedElement) => boolean,
  folder: boolean
): FormLayout {
  const { presentationById } = useCatalogIndex()
  const form = presentationById.get(entry.id)?.form
  return useMemo(() => {
    const shown = new Set(fields.map(({ name }) => name))
    return formLayout(entry, form, (name) => shown.has(name), has, folder)
  }, [entry, form, fields, has, folder])
}

/** Where the form puts a field of the header or a tabular section. */
export interface FormPlace {
  readonly type: "field" | "section"
  readonly name: string
  readonly tab: string
  /** The form shows the field without an editor. */
  readonly readOnly?: boolean
  /** Of a section: how the form shows its table. */
  readonly table?: Extract<FormNode, { type: "table" }>
}

/** Every field and section the card shows, in the order a person reads them. */
export function placesOf({ main, tabs }: FormLayout): readonly FormPlace[] {
  const inside = (tab: string, nodes: readonly FormNode[]): FormPlace[] =>
    nodes.flatMap((node): FormPlace[] => {
      switch (node.type) {
        case "fields":
          return node.names.map((name) => ({
            ...{ type: "field", name, tab },
            readOnly: node.readOnly?.includes(name) === true,
          }))
        case "table":
          return [{ type: "section", name: node.section, tab, table: node }]
        case "group":
          return inside(tab, node.nodes)
        // Полів у них немає: відмові там не стати.
        case "text":
        case "relatedList":
        case "report":
          return []
      }
    })
  return [
    ...inside(MAIN_TAB, main),
    ...tabs.flatMap(({ id, nodes }) => inside(id, nodes)),
  ]
}

/** The first tab this card has; `undefined` — it has nothing to show. */
export const firstTab = ({ main, tabs }: FormLayout): string | undefined =>
  main.length > 0 ? MAIN_TAB : tabs[0]?.id

interface Drawing {
  /** The words of an element of the form, by its id. */
  text(this: void, id: string, text: LocalizedString): string
  /** The field with its key; the name is one of `fields` of the layout. */
  field(this: void, name: string): ReactElement
  /**
   * The table of a section with its key; `alone` — the tab says its title
   * already.
   */
  table(
    this: void,
    node: Extract<FormNode, { type: "table" }>,
    alone: boolean
  ): ReactElement | null
  /**
   * The related list or report with its key, on the open tab only; `alone` —
   * nothing else stands on the tab.
   */
  related(this: void, node: RelatedNode, alone: boolean): ReactElement
}

function Group(props: {
  title: string | undefined
  children?: ReactNode
}): ReactElement {
  const headingId = useId()
  const { title } = props
  return createElement(
    "div",
    {
      className: "simetra-card__group",
      ...(title === undefined
        ? {}
        : { role: "group", "aria-labelledby": headingId }),
    },
    title === undefined
      ? null
      : createElement(
          "h2",
          { id: headingId, className: "simetra-card__section-title" },
          title
        ),
    props.children
  )
}

/** The nodes one after another. */
function Nodes(props: {
  nodes: readonly FormNode[]
  drawing: Drawing
  /** The tab is the one on the screen. */
  open: boolean
  alone?: boolean
}): ReactElement {
  const { nodes, drawing, open, alone = false } = props
  const parts = nodes.map((node) => {
    switch (node.type) {
      case "fields":
        return createElement(
          "div",
          { key: `fields:${node.id}`, className: "simetra-card__fields" },
          node.names.map(drawing.field)
        )
      case "table":
        return drawing.table(node, alone)
      case "text":
        return createElement(
          "p",
          { key: node.id, className: "simetra-card__text" },
          drawing.text(node.id, node.text)
        )
      case "group":
        return createElement(
          Group,
          {
            key: node.id,
            title: node.title && drawing.text(node.id, node.title),
          },
          createElement(Nodes, { nodes: node.nodes, drawing, open })
        )
      case "relatedList":
      case "report":
        // Закрита вкладка нічого не читає.
        return open ? drawing.related(node, alone) : null
    }
  })
  return createElement(Fragment, null, parts)
}

/**
 * The form of the card: what stands on the card itself and, under a strip, the
 * tabs of the form and the movements. A closed tab stays in the DOM with what
 * its fields hold.
 */
export function FormBody(
  props: Omit<Drawing, "text"> & {
    object: string
    entry: CatalogEntry
    layout: FormLayout
    /** The movements of a document, for a card that has them. */
    movements: ReactElement | null
    open: string
    /** Why a tab needs the person, by its id. */
    marks: ReadonlyMap<string, string>
    /** How many reasons of a refusal wait on a tab, by its id. */
    notes: ReadonlyMap<string, string>
    onOpen(this: void, tab: string): void
  }
): ReactElement {
  const { object, entry, layout, movements, marks, notes, onOpen } = props
  const { byId, registerById } = useCatalogIndex()
  const { message, title } = useTexts()
  const text: Drawing["text"] = (id, own) =>
    title(`catalog.${object}.${id}`, own, "")
  const { field, table, related } = props
  const drawing: Drawing = { text, field, table, related }
  const reportById = useReportById()
  const sectionTitle = (name: string) =>
    title(
      `catalog.${object}.${name}`,
      entry.tabularSections.find((s) => s.name === name)?.title,
      name
    )
  const listTitle = (list: RelatedListNode, among: boolean): string => {
    const target = registerById.get(list.object) ?? byId.get(list.object)!
    const { kind, name, title: own } = target
    const attributes = "fields" in target ? target.fields : target.attributes
    const path = `catalog.${kind}.${name}`
    const said = title(path, own, name)
    const by = attributes.find(({ id }) => id === list.attribute)
    return among && by !== undefined
      ? `${said}: ${title(`${path}.${by.name}`, by.title, by.name)}`
      : said
  }
  const reportTitle = (id: string): string => {
    const { name, title: own } = reportById(id)!
    return title(`catalog.${reportName({ name })}`, own, name)
  }
  const nameOf = ({ id, name }: FormLayout["tabs"][number]): string =>
    "title" in name
      ? text(id, name.title)
      : "section" in name
        ? sectionTitle(name.section)
        : "report" in name
          ? reportTitle(name.report)
          : listTitle(name.list, name.among)
  // Назва таблиці зайва, лише коли вкладка каже її саме, а списку — коли він на
  // вкладці один.
  const saysTitle = (tab: FormLayout["tabs"][number]): boolean => {
    const [first, ...rest] = tab.nodes
    return (
      rest.length === 0 &&
      (first?.type === "relatedList" ||
        first?.type === "report" ||
        (first?.type === "table" &&
          nameOf(tab) === sectionTitle(first.section)))
    )
  }
  const ids = [
    ...(layout.main.length === 0 ? [] : [MAIN_TAB]),
    ...layout.tabs.map(({ id }) => id),
    ...(movements === null ? [] : [MOVEMENTS_TAB]),
  ]
  const open = ids.includes(props.open) ? props.open : ids[0]
  const items: TabItem[] = [
    ...(layout.main.length === 0
      ? []
      : [
          {
            id: MAIN_TAB,
            title: message("card.main"),
            content: createElement(Nodes, {
              nodes: layout.main,
              drawing,
              open: open === MAIN_TAB,
            }),
          },
        ]),
    ...layout.tabs.map((tab) => ({
      id: tab.id,
      title: nameOf(tab),
      content: createElement(Nodes, {
        nodes: tab.nodes,
        drawing,
        open: open === tab.id,
        alone: saysTitle(tab),
      }),
    })),
    ...(movements === null
      ? []
      : [
          {
            id: MOVEMENTS_TAB,
            title: message("movements.title"),
            whileOpen: true,
            content: movements,
          },
        ]),
  ]
  return createElement(Tabs, {
    label: message("card.tabs"),
    value: props.open,
    onChange: onOpen,
    // Відкрита вкладка причину показує сама.
    items: items.map((item) =>
      item.id === open
        ? item
        : { ...item, mark: marks.get(item.id), note: notes.get(item.id) }
    ),
  })
}
