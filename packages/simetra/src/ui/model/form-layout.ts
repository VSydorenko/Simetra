import {
  isStandardField,
  type CatalogEntry,
  type CatalogForm,
  type CatalogFormElement,
  type CatalogRelatedList,
  type LocalizedString,
} from "simetra/model"

/** What the card draws, in order; every name is a logical one. */
export type FormNode =
  | {
      /** Fields that stand together; one element of the screen. */
      readonly type: "fields"
      /**
       * The place of the first of them in the form, hidden fields counted: a
       * field that appears later neither moves nor renames the others.
       */
      readonly id: string
      readonly names: readonly string[]
    }
  | {
      readonly type: "group"
      readonly id: string
      readonly title?: LocalizedString
      readonly nodes: readonly FormNode[]
    }
  | {
      readonly type: "table"
      readonly section: string
      /** The columns the form names; absent — every column of the section. */
      readonly columns?: readonly string[]
    }
  | {
      readonly type: "text"
      readonly id: string
      readonly text: LocalizedString
    }
  | RelatedListNode

/** The rows of another object whose reference names the record of the card. */
export interface RelatedListNode extends Readonly<CatalogRelatedList> {
  readonly type: "relatedList"
  readonly id: string
}

/**
 * A tab of the card. `section` — the tab has the title of this section, `list` —
 * that of the object of this list; `among` — another tab lists the same object,
 * so the title names the reference too.
 */
export interface FormTab {
  readonly id: string
  readonly name:
    | { readonly title: LocalizedString }
    | { readonly section: string }
    | { readonly list: RelatedListNode; readonly among: boolean }
  readonly nodes: readonly FormNode[]
}

export interface FormLayout {
  /** What stands on the card itself, or on its first tab when there are tabs. */
  readonly main: readonly FormNode[]
  readonly tabs: readonly FormTab[]
}

/** What of an object its form is built from. */
export type FormSource = Pick<CatalogEntry, "attributes" | "tabularSections">

type Table = Extract<CatalogFormElement, { type: "table" }>
type RelatedList = Extract<CatalogFormElement, { type: "relatedList" }>

const isList = (element: CatalogFormElement): element is RelatedList =>
  element.type === "relatedList"

/**
 * Whether the card has a view for the element. Nothing depends on the record:
 * a new one and a saved one have the same sections.
 */
function isDrawn(element: CatalogFormElement): boolean {
  switch (element.type) {
    case "slot":
    case "component":
      return false
    case "group":
      return element.children.some(isDrawn)
    case "tabs":
      return element.children.some((tab) => tab.children.some(isDrawn))
    default:
      return true
  }
}

/** The fields of the header the form names, however deep, in its order. */
const fieldIds = (elements: readonly CatalogFormElement[]): string[] =>
  elements.flatMap((element) => {
    switch (element.type) {
      case "field":
        return [element.attribute]
      case "group":
        return fieldIds(element.children)
      case "tabs":
        return element.children.flatMap(({ children }) => fieldIds(children))
      default:
        return []
    }
  })

/** A section of the form (interface model spec §5.3 «Розміщення форми»). */
// Пов'язаний список — вкладка за будь-якого розміщення, тож про решту розділів
// він нічого не каже: типова форма кладе його сама.
const isSection = (element: CatalogFormElement): boolean =>
  element.type !== "field" &&
  !isList(element) &&
  !(
    element.type === "group" &&
    element.children
      .filter((child) => isDrawn(child) && !isList(child))
      .every(({ type }) => type === "field")
  )

/**
 * The form of an object as the card draws it: what stands on the card and what
 * on its tabs. `shows` — the fields of the header this card has, `lists` — the
 * related lists it has; a group or a tab left empty is not there. A related list
 * is a tab of its own unless the form puts it on a declared one. Without a form (a catalog without the interface
 * section) — the fields and the tabular sections in catalog order. The form of a
 * `folder` is the standard fields among them, in one run: the attributes, the
 * sections and the texts the application declared are about an item.
 */
export function formLayout(
  { attributes, tabularSections }: FormSource,
  form: Pick<CatalogForm, "arrangement" | "threshold" | "elements"> | undefined,
  shows: (field: string) => boolean,
  lists: (list: CatalogRelatedList) => boolean,
  folder = false
): FormLayout {
  if (folder) {
    const names = (
      form === undefined
        ? attributes.map(({ id }) => id)
        : fieldIds(form.elements)
    ).flatMap((of) =>
      attributes
        .filter(
          (one) => one.id === of && isStandardField(one) && shows(one.name)
        )
        .map(({ name }) => name)
    )
    return { main: [{ type: "fields", id: "0", names }], tabs: [] }
  }
  const table = ({ section: id, children }: Table): FormNode[] => {
    const section = tabularSections.find((s) => s.id === id)
    if (section === undefined) return []
    const columns = children.flatMap(({ attribute }) =>
      section.attributes.filter((a) => a.id === attribute).map((a) => a.name)
    )
    return [
      {
        type: "table",
        section: section.name,
        ...(children.length === 0 ? {} : { columns }),
      },
    ]
  }
  const listOf = ({ id, object, attribute }: RelatedList): RelatedListNode[] =>
    lists({ object, attribute })
      ? [{ type: "relatedList", id, object, attribute }]
      : []
  const group = (
    id: string,
    children: readonly CatalogFormElement[],
    onTab: boolean,
    title?: LocalizedString
  ): FormNode[] => {
    const nodes = nodesOf(children, onTab)
    return nodes.length === 0
      ? []
      : [
          {
            type: "group",
            id,
            ...(title === undefined ? {} : { title }),
            nodes,
          },
        ]
  }
  // Межі смуги полів — з оголошення, до відсіву: поле, якого новий запис ще не
  // показує, інакше поділило б її після збереження, і набране в ній зникло б.
  /** `onTab` — on a declared tab: only there a related list has its place. */
  const nodesOf = (
    elements: readonly CatalogFormElement[],
    onTab: boolean
  ): FormNode[] => {
    const nodes: FormNode[] = []
    let run: { id: string; names: string[] } | undefined
    const close = () => {
      if (run !== undefined && run.names.length > 0)
        nodes.push({ type: "fields", ...run })
      run = undefined
    }
    const drawn = elements.filter(
      (element) => isDrawn(element) && (onTab || !isList(element))
    )
    drawn.forEach((element, index) => {
      if (element.type !== "field") {
        close()
        nodes.push(...sectionOf(element, onTab))
        return
      }
      run ??= { id: String(index), names: [] }
      run.names.push(
        ...attributes
          .filter(({ id, name }) => id === element.attribute && shows(name))
          .map(({ name }) => name)
      )
    })
    close()
    return nodes
  }
  const sectionOf = (
    element: Exclude<CatalogFormElement, { type: "field" }>,
    onTab: boolean
  ): FormNode[] => {
    switch (element.type) {
      case "group":
        return group(element.id, element.children, onTab, element.title)
      case "tabs":
        // Другої смуги вкладок усередині картки немає: розділи йдуть підряд.
        return element.children.flatMap((tab) =>
          group(tab.id, tab.children, onTab, tab.title)
        )
      case "table":
        return table(element)
      case "text":
        return [{ type: "text", id: element.id, text: element.text }]
      case "relatedList":
        return listOf(element)
      default:
        return []
    }
  }

  if (form === undefined)
    return {
      main: [
        {
          type: "fields",
          id: "0",
          names: attributes.map(({ name }) => name).filter(shows),
        },
        ...tabularSections.map(({ name }): FormNode => ({
          type: "table",
          section: name,
        })),
      ],
      tabs: [],
    }

  const { arrangement, threshold } = form
  const elements = form.elements.filter(isDrawn)
  const byTabs =
    arrangement === "auto"
      ? elements.filter(isSection).length > threshold
      : arrangement !== "stream"
  const main: CatalogFormElement[] = []
  const tabs: FormTab[] = []
  const listTabs = (element: CatalogFormElement): void => {
    if (isList(element))
      for (const list of listOf(element))
        tabs.push({ id: list.id, name: { list, among: false }, nodes: [list] })
    else if (element.type === "group") element.children.forEach(listTabs)
    else if (element.type === "tabs")
      for (const { children } of element.children) children.forEach(listTabs)
  }
  for (const element of elements) {
    // Вкладки назвав сам застосунок: розміщення вирішує лише про решту.
    if (element.type === "tabs") {
      for (const { id, title, children } of element.children) {
        const nodes = nodesOf(children, true)
        if (nodes.length > 0) tabs.push({ id, name: { title }, nodes })
      }
      continue
    }
    // Розділ без назви вкладкою не стає: її не було б як підписати.
    if (byTabs && isSection(element)) {
      if (element.type === "table") {
        const [first] = table(element)
        if (first?.type === "table")
          tabs.push({
            id: element.section,
            name: { section: first.section },
            nodes: [first],
          })
        continue
      }
      if (element.type === "group" && element.title !== undefined) {
        const nodes = nodesOf(element.children, false)
        if (nodes.length > 0)
          tabs.push({ id: element.id, name: { title: element.title }, nodes })
        listTabs(element)
        continue
      }
    }
    main.push(element)
    listTabs(element)
  }
  const objects = tabs.flatMap(({ name }) =>
    "list" in name ? [name.list.object] : []
  )
  return {
    main: nodesOf(main, false),
    tabs: tabs.map((tab) =>
      "list" in tab.name
        ? {
            ...tab,
            name: {
              ...tab.name,
              among:
                objects.indexOf(tab.name.list.object) !==
                objects.lastIndexOf(tab.name.list.object),
            },
          }
        : tab
    ),
  }
}
