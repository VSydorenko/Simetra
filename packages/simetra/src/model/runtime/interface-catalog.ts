import { z } from "zod"
import { STANDARD_ACTIONS } from "../kinds/actions"
import { elementIdSchema } from "../schemas/element-id"
import { FORM_ARRANGEMENTS } from "../schemas/form"
import {
  codeNameSchema,
  elementNameSchema,
  iconNameSchema,
  objectNameSchema,
  shortcutSchema,
} from "../schemas/identity"
import { localizedStringSchema } from "../schemas/localized-string"
import { COMMAND_PLACEMENTS, OPEN_MODES } from "../schemas/presentation"
import {
  LOGICAL_TYPES,
  jsonScalarOrListSchema,
  jsonScalarRecordSchema,
  jsonScalarSchema,
} from "../schemas/value-type"
import { catalogOperationFactsSchema } from "./catalog"
import { FILTER_OPERATORS, conditionTreeSchema } from "./read"

// Розділ іде кожному браузеру без фільтра за правами, тож схема — білий
// перелік: власні строгі об'єкти, зі схем метамоделі — лише листи (id, назва,
// скаляр, перелік слів, ім'я коду). Схема об'єкта метамоделі тут не
// вживається: її нове поле саме потрапило б до клієнта. Типових значень
// (`.default`) немає: усе пише компілятор.

/** Лист умови: логічне ім'я реквізиту, а не id — його читає обчислювач умови. */
const conditionLeafSchema = z.strictObject({
  attribute: elementNameSchema,
  op: z.enum(FILTER_OPERATORS),
  value: jsonScalarOrListSchema.optional(),
})
const conditionSchema = conditionTreeSchema(conditionLeafSchema)

/** The data-only condition of the interface section: `visibleWhen` and the filter of a list variant. */
export type CatalogCondition = z.infer<typeof conditionSchema>

const elementShape = {
  visibleWhen: conditionSchema.optional(),
  /**
   * The user's form layer cannot hide or move the element; `visibleWhen` still works. The compiler also sets it on the
   * `field` of a required attribute that a person must fill in.
   */
  pinned: z.boolean().optional(),
  movable: z.boolean(),
}

const fieldSchema = z.strictObject({
  type: z.literal("field"),
  /** The id of the header attribute; it is also the address of the element. */
  attribute: elementIdSchema,
  /** Відкритий запис: параметри редактора скопійовано з оголошення. */
  editor: jsonScalarRecordSchema.optional(),
  /** The card shows the value without an input; form code still writes it. */
  readOnly: z.boolean().optional(),
  ...elementShape,
})

const columnSchema = z.strictObject({
  type: z.literal("column"),
  attribute: elementIdSchema,
  /** As in a `field`. */
  readOnly: z.boolean().optional(),
  ...elementShape,
})

const tableSchema = z.strictObject({
  type: z.literal("table"),
  /** The id of the tabular section; it is also the address of the element. */
  section: elementIdSchema,
  children: z.array(columnSchema),
  ...elementShape,
})

const relatedListSchema = z.strictObject({
  type: z.literal("relatedList"),
  id: elementIdSchema,
  /** The object whose rows the list shows and its reference attribute. */
  object: z.guid(),
  attribute: elementIdSchema,
  ...elementShape,
})

const reportElementSchema = z.strictObject({
  type: z.literal("report"),
  id: z.guid(),
  title: localizedStringSchema.optional(),
  /** The id of the report and of its field that names the record of the card. */
  report: z.guid(),
  field: z.guid(),
  /** The variant it opens with; absent — the first one. */
  variant: z.guid().optional(),
  ...elementShape,
})

/** A report on the card of a record. */
export type CatalogReportElement = z.infer<typeof reportElementSchema>

const slotSchema = z.strictObject({
  type: z.literal("slot"),
  id: z.guid(),
  key: codeNameSchema,
  ...elementShape,
})

const componentElementSchema = z.strictObject({
  type: z.literal("component"),
  id: z.guid(),
  /** The id of the interface component (`components`). */
  component: z.guid(),
  /** Відкритий запис: значення параметрів скопійовано з оголошення. */
  params: jsonScalarRecordSchema.optional(),
  ...elementShape,
})

const textSchema = z.strictObject({
  type: z.literal("text"),
  id: z.guid(),
  text: localizedStringSchema,
  ...elementShape,
})

const leafElementSchema = z.discriminatedUnion("type", [
  fieldSchema,
  relatedListSchema,
  reportElementSchema,
  componentElementSchema,
  textSchema,
])

/** A form element that a slot contribution carries: it has no children. */
export type CatalogFormLeafElement = z.infer<typeof leafElementSchema>

// Рекурсивні елементи: поля дає схема без дітей, тип дописує лише `children`,
// тож переліку полів удруге немає.
const groupShape = {
  type: z.literal("group"),
  id: z.guid(),
  title: localizedStringSchema.optional(),
  collapsible: z.boolean().optional(),
  ...elementShape,
}
const tabShape = {
  type: z.literal("tab"),
  id: z.guid(),
  title: localizedStringSchema,
  ...elementShape,
}
const tabsShape = {
  type: z.literal("tabs"),
  id: z.guid(),
  ...elementShape,
}
type Shape<S extends z.core.$ZodLooseShape> = z.infer<z.ZodObject<S>>

interface FormGroup extends Shape<typeof groupShape> {
  children: CatalogFormElement[]
}
interface FormTab extends Shape<typeof tabShape> {
  children: CatalogFormElement[]
}
interface FormTabs extends Shape<typeof tabsShape> {
  children: FormTab[]
}

/** A form element of the interface section, addressed by ids of the model. */
export type CatalogFormElement =
  | CatalogFormLeafElement
  | z.infer<typeof tableSchema>
  | z.infer<typeof slotSchema>
  | FormGroup
  | FormTabs

const childrenSchema: z.ZodType<CatalogFormElement[]> = z.lazy(() =>
  z.array(elementSchema)
)

const elementSchema = z.discriminatedUnion("type", [
  leafElementSchema,
  tableSchema,
  slotSchema,
  z.strictObject({ ...groupShape, children: childrenSchema }),
  z.strictObject({
    ...tabsShape,
    children: z.array(
      z.strictObject({ ...tabShape, children: childrenSchema })
    ),
  }),
])

const formSchema = z.strictObject({
  arrangement: z.enum(FORM_ARRANGEMENTS),
  threshold: z.int().min(1),
  customizable: z.boolean(),
  elements: z.array(elementSchema),
})

/** The form of an object: the declared one or the default form. */
export type CatalogForm = z.infer<typeof formSchema>

const contributionSchema = z.strictObject({
  slot: codeNameSchema,
  element: leafElementSchema,
})

const listShape = {
  columns: z.array(elementIdSchema).optional(),
  sort: z
    .array(
      z.strictObject({
        attribute: elementIdSchema,
        direction: z.enum(["asc", "desc"]),
      })
    )
    .optional(),
  groupBy: elementIdSchema.optional(),
}

const listSchema = z.strictObject({
  ...listShape,
  filterFields: z.array(elementIdSchema).optional(),
  views: z.array(codeNameSchema).optional(),
  variants: z
    .array(
      z.strictObject({
        id: z.guid(),
        title: localizedStringSchema,
        ...listShape,
        filter: conditionSchema.optional(),
        view: codeNameSchema.optional(),
      })
    )
    .optional(),
})

/** The declared list of an object. */
export type CatalogList = z.infer<typeof listSchema>

const appearanceShape = {
  placement: z.enum(COMMAND_PLACEMENTS).optional(),
  title: localizedStringSchema.optional(),
  icon: iconNameSchema.optional(),
  shortcut: shortcutSchema.optional(),
  confirm: localizedStringSchema.optional(),
}

const standardCommandSchema = z.strictObject({
  /** `standardCommandId` of the object. */
  id: elementIdSchema,
  operation: catalogOperationFactsSchema.keyof(),
  /** Лише в дії з двома напрямами: `true` ставить позначку. */
  mark: z.boolean().optional(),
  /** A hint for the interface; the server judges. */
  right: z.enum(STANDARD_ACTIONS),
  /** The application removed the command. */
  // Ознака, а не причина: причина — текст для розробника.
  removed: z.literal(true).optional(),
  ...appearanceShape,
})

const actionCommandSchema = z.strictObject({
  id: z.guid(),
  /** The id of the custom action; its right is the right of the command. */
  action: z.guid(),
  ...appearanceShape,
})

const handlerCommandSchema = z.strictObject({
  id: z.guid(),
  handler: codeNameSchema,
  /** The id of a custom action or the word of a standard one. */
  requires: z.union([z.enum(STANDARD_ACTIONS), z.guid()]).optional(),
  writes: z.boolean().optional(),
  ...appearanceShape,
})

const commandSchema = z.union([
  standardCommandSchema,
  actionCommandSchema,
  handlerCommandSchema,
])

/** A standard command with the declaration that moves or removes it applied. */
export type CatalogStandardCommand = z.infer<typeof standardCommandSchema>
/** A command that runs a custom action. */
export type CatalogActionCommand = z.infer<typeof actionCommandSchema>
/** A command that runs a client handler. */
export type CatalogHandlerCommand = z.infer<typeof handlerCommandSchema>
/** An interface command of an object. */
export type CatalogObjectCommand = z.infer<typeof commandSchema>

const relatedListPairSchema = z.strictObject({
  /** The object whose rows the list shows. */
  object: z.guid(),
  /** The attribute of that object that references this one. */
  attribute: elementIdSchema,
})

/** A related list: the referencing object and its reference attribute. */
export type CatalogRelatedList = z.infer<typeof relatedListPairSchema>

const interfaceObjectSchema = z.strictObject({
  id: z.guid(),
  /** The declared icon of the object, else the icon of its kind. */
  icon: iconNameSchema,
  /** The name of one record; absent: the title of the object stands for it. */
  singularTitle: localizedStringSchema.optional(),
  form: formSchema,
  contributions: z.array(contributionSchema).optional(),
  list: listSchema.optional(),
  commands: z.array(commandSchema),
  openMode: z.enum(OPEN_MODES).optional(),
  /** The form code writes dependent values when a person has finished an edit. */
  changeHandler: z.literal(true).optional(),
  /**
   * The element catalog: what a person may add to the form. The components
   * offered to the user carry the mark themselves (`components`).
   */
  elements: z.strictObject({
    attributes: z.array(elementIdSchema),
    relatedLists: z.array(relatedListPairSchema),
  }),
})

/** The presentation of one catalog object. */
export type CatalogInterfaceObject = z.infer<typeof interfaceObjectSchema>

const interfaceComponentSchema = z.strictObject({
  id: z.guid(),
  /** The name the code registry knows the component by. */
  name: objectNameSchema,
  title: localizedStringSchema.optional(),
  offerToUser: z.boolean().optional(),
  parameters: z.array(
    z.strictObject({
      name: elementNameSchema,
      type: z.enum(LOGICAL_TYPES),
      maxLength: z.int().min(1).optional(),
      precision: z.int().min(1).optional(),
      scale: z.int().min(0).optional(),
      /** The id of the target object of a `Ref`. */
      ref: z.guid().optional(),
      required: z.boolean(),
      defaultValue: jsonScalarSchema.optional(),
    })
  ),
  readQueries: z.array(
    z.strictObject({ object: z.guid(), keyAttribute: elementIdSchema })
  ),
})

/** An interface component: its parameters and read queries, without code. */
export type CatalogInterfaceComponent = z.infer<typeof interfaceComponentSchema>

const subsystemSchema = z.strictObject({
  id: z.guid(),
  name: objectNameSchema,
  title: localizedStringSchema.optional(),
  icon: iconNameSchema.optional(),
  items: z.array(
    z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("object"), object: z.guid() }),
      z.strictObject({
        type: z.literal("command"),
        object: z.guid(),
        command: elementIdSchema,
      }),
      z.strictObject({ type: z.literal("page"), page: codeNameSchema }),
      z.strictObject({ type: z.literal("subsystem"), subsystem: z.guid() }),
    ])
  ),
})

/** A subsystem with its items in display order. */
export type CatalogSubsystem = z.infer<typeof subsystemSchema>

/**
 * The `interface` section of the client catalog: forms, lists, commands,
 * interface components and subsystems
 * (`docs/architecture/client-data.md` «Клієнтський каталог»). Every user gets
 * it without a rights filter, so it holds no secret and no physical name; the
 * titles of objects, tabular sections and attributes are in the catalog
 * entries.
 */
export const interfaceCatalogSchema = z.strictObject({
  /** One record per catalog object, in the catalog order. */
  objects: z.array(interfaceObjectSchema),
  components: z.array(interfaceComponentSchema),
  subsystems: z.array(subsystemSchema),
})

export type InterfaceCatalog = z.infer<typeof interfaceCatalogSchema>
