import type {
  CatalogEntry,
  CatalogForm,
  CatalogFormElement,
  LocalizedString,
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

/** A tab of the card. `section` — the tab has the title of this section. */
export interface FormTab {
  readonly id: string
  readonly name:
    | { readonly title: LocalizedString; readonly section?: undefined }
    | { readonly section: string }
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

/**
 * Whether the card has a view for the element. Nothing depends on the record:
 * a new one and a saved one have the same sections.
 */
// Незбудований тип розділом не рахуємо: типова форма кладе пов'язані списки
// сама, і картка дістала б вкладки через те, чого людина не бачить.
function isDrawn(element: CatalogFormElement): boolean {
  switch (element.type) {
    case "relatedList":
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

/** A section of the form (interface model spec §5.3 «Розміщення форми»). */
const isSection = (element: CatalogFormElement): boolean =>
  element.type !== "field" &&
  !(
    element.type === "group" &&
    element.children.filter(isDrawn).every(({ type }) => type === "field")
  )

/**
 * The form of an object as the card draws it: what stands on the card and what
 * on its tabs. `shows` — the fields of the header this card has; a group or a
 * tab left empty is not there. Without a form (a catalog without the interface
 * section) — the fields and the tabular sections in catalog order.
 */
export function formLayout(
  { attributes, tabularSections }: FormSource,
  form: Pick<CatalogForm, "arrangement" | "threshold" | "elements"> | undefined,
  shows: (field: string) => boolean
): FormLayout {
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
  const group = (
    id: string,
    children: readonly CatalogFormElement[],
    title?: LocalizedString
  ): FormNode[] => {
    const nodes = nodesOf(children)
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
  const nodesOf = (elements: readonly CatalogFormElement[]): FormNode[] => {
    const nodes: FormNode[] = []
    let run: { id: string; names: string[] } | undefined
    const close = () => {
      if (run !== undefined && run.names.length > 0)
        nodes.push({ type: "fields", ...run })
      run = undefined
    }
    elements.filter(isDrawn).forEach((element, index) => {
      if (element.type !== "field") {
        close()
        nodes.push(...sectionOf(element))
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
    element: Exclude<CatalogFormElement, { type: "field" }>
  ): FormNode[] => {
    switch (element.type) {
      case "group":
        return group(element.id, element.children, element.title)
      case "tabs":
        // Другої смуги вкладок усередині картки немає: розділи йдуть підряд.
        return element.children.flatMap((tab) =>
          group(tab.id, tab.children, tab.title)
        )
      case "table":
        return table(element)
      case "text":
        return [{ type: "text", id: element.id, text: element.text }]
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
  for (const element of elements) {
    // Вкладки назвав сам застосунок: розміщення вирішує лише про решту.
    if (element.type === "tabs") {
      for (const { id, title, children } of element.children) {
        const nodes = nodesOf(children)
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
        const nodes = nodesOf(element.children)
        if (nodes.length > 0)
          tabs.push({ id: element.id, name: { title: element.title }, nodes })
        continue
      }
    }
    main.push(element)
  }
  return { main: nodesOf(main), tabs }
}
