import type {
  CatalogCondition,
  CatalogEntry,
  CatalogForm,
  CatalogFormElement,
  CatalogFormLeafElement,
  CatalogInterfaceComponent,
  CatalogInterfaceObject,
  CatalogList,
  CatalogRelatedList,
  CatalogSubsystem,
  Form,
  FormElement,
  InterfaceCatalog,
  InterfaceComponent,
  ListDeclaration,
  Presentation,
  ReferenceRole,
  SlotContribution,
  Subsystem,
  VisibleWhen,
} from "simetra/model"
import type { CompiledModel, SourceObject } from "../compile"
import { objectEntity } from "../entity-fields"
import { present } from "../present"
import { objectCommands } from "./commands"
import { defaultForm, isFormField } from "./default-form"
import { relatedLists } from "./related-lists"

// Розділ бачить кожен, тож поля перелічено явно, а дерево форми й умови
// перебудовано вузол за вузлом: нове поле метаданих не потрапляє до клієнта,
// доки його не названо тут. Дослівно йдуть лише листи — назви, скаляри й
// відкриті записи `editor` і `params`.

/** Id цілі посилання об'єкта за місцем у його файлі й роллю. */
type Address = (pointer: string, role: ReferenceRole) => string

const addressKey = (objectId: string, pointer: string, role: ReferenceRole) =>
  `${objectId} ${role} ${pointer}`

function addressesOf(
  model: CompiledModel
): (object: Pick<SourceObject, "id" | "name">) => Address {
  const ids = new Map(
    model.references.map(({ from, role, to }) => [
      addressKey(from.objectId, from.pointer, role),
      to.id,
    ])
  )
  return (object) => (pointer, role) => {
    const id = ids.get(addressKey(object.id, pointer, role))
    // Невідоме ім'я вже звітувала стадія 2: тут це дефект компілятора, а
    // пропуск мовчки лишив би форму без елемента.
    if (id === undefined) {
      throw new Error(
        `internal: no ${role} reference at ${object.name}${pointer}`
      )
    }
    return id
  }
}

function conditionOf(tree: VisibleWhen): CatalogCondition {
  if ("and" in tree) return { and: tree.and.map(conditionOf) }
  if ("or" in tree) return { or: tree.or.map(conditionOf) }
  if ("not" in tree) return { not: conditionOf(tree.not) }
  return {
    attribute: tree.attribute,
    op: tree.op,
    ...present("value", tree.value),
  }
}

const commonOf = ({ visibleWhen, pinned, movable }: FormElement) => ({
  ...present("visibleWhen", visibleWhen && conditionOf(visibleWhen)),
  ...present("pinned", pinned),
  movable,
})

// `fix` призначає id кожному елементу, а стадія 2 відмовляє без нього.
function idOf(element: { id?: string }, pointer: string): string {
  if (element.id === undefined) throw new Error(`internal: no id at ${pointer}`)
  return element.id
}

function leafOf(
  element: SlotContribution["element"],
  pointer: string,
  address: Address
): CatalogFormLeafElement {
  switch (element.type) {
    case "field":
      return {
        type: "field",
        attribute: address(`${pointer}/attribute`, "presentation.field"),
        ...present("editor", element.editor),
        ...commonOf(element),
      }
    case "relatedList":
      return {
        type: "relatedList",
        id: idOf(element, pointer),
        object: address(`${pointer}/object`, "presentation.relatedObject"),
        attribute: address(
          `${pointer}/attribute`,
          "presentation.relatedAttribute"
        ),
        ...commonOf(element),
      }
    case "component":
      return {
        type: "component",
        id: idOf(element, pointer),
        component: address(`${pointer}/component`, "presentation.component"),
        ...present("params", element.params),
        ...commonOf(element),
      }
    case "text":
      return {
        type: "text",
        id: idOf(element, pointer),
        text: element.text,
        ...commonOf(element),
      }
  }
}

function elementsOf(
  elements: readonly FormElement[],
  base: string,
  address: Address
): CatalogFormElement[] {
  return elements.map((element, index): CatalogFormElement => {
    const pointer = `${base}/${index}`
    const children = `${pointer}/children`
    switch (element.type) {
      case "group":
        return {
          type: "group",
          id: idOf(element, pointer),
          ...present("collapsible", element.collapsible),
          children: elementsOf(element.children, children, address),
          ...commonOf(element),
        }
      case "tabs":
        return {
          type: "tabs",
          id: idOf(element, pointer),
          children: element.children.map((tab, i) => {
            if (tab.type !== "tab") throw misplaced(tab, children, i)
            const at = `${children}/${i}`
            return {
              type: "tab",
              id: idOf(tab, at),
              title: tab.title,
              children: elementsOf(tab.children, `${at}/children`, address),
              ...commonOf(tab),
            }
          }),
          ...commonOf(element),
        }
      case "table":
        return {
          type: "table",
          section: address(`${pointer}/section`, "presentation.table"),
          children: element.children.map((column, i) => {
            if (column.type !== "column") throw misplaced(column, children, i)
            return {
              type: "column",
              attribute: address(
                `${children}/${i}/attribute`,
                "presentation.column"
              ),
              ...commonOf(column),
            }
          }),
          ...commonOf(element),
        }
      case "slot":
        return {
          type: "slot",
          id: idOf(element, pointer),
          key: element.key,
          ...commonOf(element),
        }
      case "tab":
      case "column":
        throw misplaced(element, base, index)
      default:
        return leafOf(element, pointer, address)
    }
  })
}

// Тип `children` ширший за таблицю вкладеності, яку вже перевірила схема.
const misplaced = (element: FormElement, base: string, index: number) =>
  new Error(`internal: ${element.type} is misplaced at ${base}/${index}`)

const formOf = (form: Form, address: Address): CatalogForm => ({
  arrangement: form.arrangement,
  threshold: form.threshold,
  customizable: form.customizable,
  elements: elementsOf(form.elements, "/presentation/form/elements", address),
})

function listOf(list: ListDeclaration, address: Address): CatalogList {
  const base = "/presentation/list"
  const bodyOf = (
    body: Pick<ListDeclaration, "columns" | "sort" | "groupBy">,
    at: string
  ) => ({
    ...present(
      "columns",
      body.columns?.map((_, i) =>
        address(`${at}/columns/${i}`, "presentation.listColumn")
      )
    ),
    ...present(
      "sort",
      body.sort?.map(({ direction }, i) => ({
        attribute: address(`${at}/sort/${i}/attribute`, "presentation.sort"),
        direction,
      }))
    ),
    ...(body.groupBy === undefined
      ? {}
      : { groupBy: address(`${at}/groupBy`, "presentation.groupBy") }),
  })
  return {
    ...bodyOf(list, base),
    ...present(
      "filterFields",
      list.filterFields?.map((_, i) =>
        address(`${base}/filterFields/${i}`, "presentation.filterField")
      )
    ),
    ...present("views", list.views),
    ...present(
      "variants",
      list.variants?.map((variant, i) => {
        const at = `${base}/variants/${i}`
        return {
          id: idOf(variant, at),
          title: variant.title,
          ...bodyOf(variant, at),
          ...present("filter", variant.filter && conditionOf(variant.filter)),
          ...present("view", variant.view),
        }
      })
    ),
  }
}

function objectOf(
  model: CompiledModel,
  object: SourceObject,
  entry: CatalogEntry,
  lists: ReadonlyMap<string, readonly CatalogRelatedList[]>,
  address: Address
): CatalogInterfaceObject {
  const { form, contributions, list, openMode } =
    (object.data as { presentation?: Presentation }).presentation ?? {}
  const declared = objectEntity(model, object)!.elements
  return {
    id: entry.id,
    form:
      form === undefined ? defaultForm(entry, lists) : formOf(form, address),
    ...present(
      "contributions",
      contributions?.map(({ slot, element }, i) => ({
        slot,
        element: leafOf(
          element,
          `/presentation/contributions/${i}/element`,
          address
        ),
      }))
    ),
    ...present("list", list && listOf(list, address)),
    commands: objectCommands(object, entry, model.references),
    ...present("openMode", openMode),
    elements: {
      attributes: entry.attributes
        .filter(isFormField)
        .map(({ id }) => id)
        .filter((id) => declared.get(id)?.offerToUser !== false),
      relatedLists: [...(lists.get(entry.id) ?? [])],
    },
  }
}

function componentOf(
  { id, name, data }: SourceObject,
  address: Address
): CatalogInterfaceComponent {
  const { title, offerToUser, parameters, readQueries } =
    data as InterfaceComponent
  return {
    id,
    name,
    ...present("title", title),
    ...present("offerToUser", offerToUser),
    parameters: Object.entries(parameters ?? {}).map(([key, parameter]) => ({
      name: key,
      type: parameter.type,
      ...present("maxLength", parameter.length),
      ...present("precision", parameter.precision),
      ...present("scale", parameter.scale),
      ...(parameter.ref === undefined
        ? {}
        : { ref: address(`/parameters/${key}/ref`, "component.parameterRef") }),
      required: parameter.required,
      ...present("defaultValue", parameter.defaultValue),
    })),
    readQueries: (readQueries ?? []).map((_, i) => ({
      object: address(`/readQueries/${i}/object`, "component.readQuery"),
      keyAttribute: address(
        `/readQueries/${i}/keyAttribute`,
        "component.keyAttribute"
      ),
    })),
  }
}

function subsystemOf(
  { id, name, data }: SourceObject,
  address: Address
): CatalogSubsystem {
  const { title, icon, items } = data as Subsystem
  return {
    id,
    name,
    ...present("title", title),
    ...present("icon", icon),
    items: (items ?? []).map((item, i) => {
      const object = () => address(`/items/${i}/object`, "subsystem.object")
      switch (item.type) {
        case "object":
          return { type: "object", object: object() }
        case "command":
          return { type: "command", object: object(), command: item.command }
        case "page":
          return { type: "page", page: item.page }
        case "subsystem":
          return {
            type: "subsystem",
            subsystem: address(`/items/${i}/subsystem`, "subsystem.nested"),
          }
      }
    }),
  }
}

/**
 * Розділ `interface` клієнтського каталогу
 * (`docs/architecture/client-data.md` «Клієнтський каталог») для записів
 * `entries`. Без записів розділу немає; з першим записом він є завжди:
 * типову форму будує лише компілятор.
 */
export function interfaceSection(
  model: CompiledModel,
  entries: readonly CatalogEntry[]
): InterfaceCatalog | undefined {
  if (entries.length === 0) return undefined
  const objects = new Map(model.objects.map((o) => [o.id, o]))
  const lists = relatedLists(model, entries)
  const addressOf = addressesOf(model)
  const ofKind = (kind: SourceObject["kind"]) =>
    model.objects.filter((o) => o.kind === kind)
  return {
    objects: entries.map((entry) => {
      const object = objects.get(entry.id)
      if (object === undefined) {
        throw new Error(`internal: catalog object ${entry.name} has no source`)
      }
      return objectOf(model, object, entry, lists, addressOf(object))
    }),
    components: ofKind("InterfaceComponent").map((o) =>
      componentOf(o, addressOf(o))
    ),
    subsystems: ofKind("Subsystem").map((o) => subsystemOf(o, addressOf(o))),
  }
}
