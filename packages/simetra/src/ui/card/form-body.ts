import {
  createElement,
  Fragment,
  useId,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react"
import type { CatalogEntry, LocalizedString } from "simetra/model"
import { formLayout, type FormLayout, type FormNode } from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import { Tabs, type TabItem } from "../primitives/tabs"

/** The tab of what the form keeps on the card itself. */
export const MAIN_TAB = "main"
/** The tab of the platform with the movements of a document. */
export const MOVEMENTS_TAB = "movements"

/** The form of an object as this card draws it. */
export function useFormLayout(
  entry: CatalogEntry,
  /** The names of the header fields this card has. */
  fields: readonly { readonly name: string }[]
): FormLayout {
  const { presentationById } = useCatalogIndex()
  const form = presentationById.get(entry.id)?.form
  return useMemo(() => {
    const shown = new Set(fields.map(({ name }) => name))
    return formLayout(entry, form, (name) => shown.has(name))
  }, [entry, form, fields])
}

/** Where the form puts a field of the header or a tabular section. */
export interface FormPlace {
  readonly type: "field" | "section"
  readonly name: string
  readonly tab: string
}

/** Every field and section the card shows, in the order a person reads them. */
export function placesOf({ main, tabs }: FormLayout): readonly FormPlace[] {
  const inside = (tab: string, nodes: readonly FormNode[]): FormPlace[] =>
    nodes.flatMap((node): FormPlace[] => {
      switch (node.type) {
        case "fields":
          return node.names.map((name) => ({ type: "field", name, tab }))
        case "table":
          return [{ type: "section", name: node.section, tab }]
        case "group":
          return inside(tab, node.nodes)
        case "text":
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
    section: string,
    columns: readonly string[] | undefined,
    alone: boolean
  ): ReactElement | null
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
  alone?: boolean
}): ReactElement {
  const { nodes, drawing, alone = false } = props
  const parts = nodes.map((node) => {
    switch (node.type) {
      case "fields":
        return createElement(
          "div",
          { key: `fields:${node.id}`, className: "simetra-card__fields" },
          node.names.map(drawing.field)
        )
      case "table":
        return drawing.table(node.section, node.columns, alone)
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
          createElement(Nodes, { nodes: node.nodes, drawing })
        )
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
    onOpen(this: void, tab: string): void
  }
): ReactElement {
  const { object, entry, layout, movements, open, marks, onOpen } = props
  const { message, title } = useTexts()
  const text: Drawing["text"] = (id, own) =>
    title(`catalog.${object}.${id}`, own, "")
  const drawing: Drawing = { text, field: props.field, table: props.table }
  const sectionTitle = (name: string) =>
    title(
      `catalog.${object}.${name}`,
      entry.tabularSections.find((s) => s.name === name)?.title,
      name
    )
  const nameOf = ({ id, name }: FormLayout["tabs"][number]): string =>
    name.section === undefined
      ? text(id, name.title)
      : sectionTitle(name.section)
  // Назва таблиці зайва, лише коли вкладка каже її саме.
  const saysTitle = (tab: FormLayout["tabs"][number]): boolean => {
    const [first, ...rest] = tab.nodes
    return (
      rest.length === 0 &&
      first?.type === "table" &&
      nameOf(tab) === sectionTitle(first.section)
    )
  }
  const items: TabItem[] = [
    ...(layout.main.length === 0
      ? []
      : [
          {
            id: MAIN_TAB,
            title: message("card.main"),
            content: createElement(Nodes, { nodes: layout.main, drawing }),
          },
        ]),
    ...layout.tabs.map((tab) => ({
      id: tab.id,
      title: nameOf(tab),
      content: createElement(Nodes, {
        nodes: tab.nodes,
        drawing,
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
  const active = items.some(({ id }) => id === open) ? open : items[0]?.id
  return createElement(Tabs, {
    label: message("card.tabs"),
    value: open,
    onChange: onOpen,
    // Відкрита вкладка причину показує сама.
    items: items.map((item) =>
      item.id === active ? item : { ...item, mark: marks.get(item.id) }
    ),
  })
}
