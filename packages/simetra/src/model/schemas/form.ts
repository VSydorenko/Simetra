import { z } from "zod"
import {
  codeNameSchema,
  elementNameSchema,
  metadataIdSchema,
  objectNameSchema,
} from "./identity"
import { localizedStringSchema } from "./localized-string"
import { metadataRefSchema } from "./metadata-ref"
import type { SchemaRule } from "./rules"
import { jsonScalarSchema, type JsonScalar } from "./value-type"
import { visibleWhenSchema, type VisibleWhen } from "./visible-when"
import type { MetadataRef } from "./metadata-ref"
import type { LocalizedString } from "./localized-string"

/** Типи елементів форми (спека UI-1 §5.1). */
export const FORM_ELEMENT_TYPES = [
  "group",
  "tabs",
  "tab",
  "field",
  "table",
  "column",
  "relatedList",
  "slot",
  "component",
  "text",
] as const
export type FormElementType = (typeof FORM_ELEMENT_TYPES)[number]

const CONTENT_TYPES = [
  "group",
  "tabs",
  "field",
  "table",
  "relatedList",
  "slot",
  "component",
  "text",
] as const satisfies readonly FormElementType[]

/**
 * Таблиця вкладеності «батько → дозволені діти» — єдине джерело: з неї
 * будуються схеми, її ж читає розв'язувач форми. `group` і `tab` беруть усе,
 * крім `tab` (лише в `tabs`) і `column` (лише в `table`); решта дітей не має.
 */
export const FORM_NESTING = {
  group: CONTENT_TYPES,
  tabs: ["tab"],
  tab: CONTENT_TYPES,
  table: ["column"],
  field: [],
  column: [],
  relatedList: [],
  slot: [],
  component: [],
  text: [],
} as const satisfies Record<FormElementType, readonly FormElementType[]>

/** Корінь форми вкладає так само, як `group`. */
export const FORM_ROOT_CHILDREN: readonly FormElementType[] = CONTENT_TYPES

/** Межі форми: перевіряються до рекурсивного розбору (як межі фільтра). */
export const FORM_DEPTH_MAX = 8
export const FORM_ELEMENTS_MAX = 200

export const FORM_ARRANGEMENTS = ["auto", "stream", "tabs", "column"] as const
export const FORM_THRESHOLD_DEFAULT = 4

type ElementProps = {
  visibleWhen?: VisibleWhen
  pinned?: boolean
  movable: boolean
}

export type FormElement =
  | (ElementProps & {
      type: "group"
      id?: string
      collapsible?: boolean
      children: FormElement[]
    })
  | (ElementProps & { type: "tabs"; id?: string; children: FormElement[] })
  | (ElementProps & {
      type: "tab"
      id?: string
      title: LocalizedString
      children: FormElement[]
    })
  | (ElementProps & {
      type: "field"
      attribute: string
      editor?: Record<string, JsonScalar>
    })
  | (ElementProps & { type: "table"; section: string; children: FormElement[] })
  | (ElementProps & { type: "column"; attribute: string })
  | (ElementProps & {
      type: "relatedList"
      id?: string
      object: MetadataRef
      attribute: string
    })
  | (ElementProps & { type: "slot"; id?: string; key: string })
  | (ElementProps & {
      type: "component"
      id?: string
      component: string
      params?: Record<string, JsonScalar>
    })
  | (ElementProps & { type: "text"; id?: string; text: LocalizedString })

export type Form = {
  arrangement: (typeof FORM_ARRANGEMENTS)[number]
  threshold: number
  customizable: boolean
  elements: FormElement[]
}

const ruleNesting = "form.nesting" satisfies SchemaRule
const ruleLimits = "form.limits" satisfies SchemaRule

const valuesSchema = z.record(z.string(), jsonScalarSchema)

/**
 * Поля елемента форми, чий зміст — вільний запис скалярів, а не структура
 * метаданих: ключі `kind`/`name` там — звичайні дані, не посилання. Схеми
 * елементів беруть ключі звідси, а канонічний знімок (T1) — за ними розпізнає
 * позиції, де об'єкт `{ kind, name }` не посилання (Р-UI1-14).
 */
export const FORM_VALUE_RECORD_KEYS = {
  field: "editor",
  component: "params",
} as const

const commonProps = {
  visibleWhen: visibleWhenSchema.optional(),
  pinned: z.boolean().optional(),
  movable: z.boolean().default(true),
}
const optionalId = { id: metadataIdSchema.optional() }

// Тіло кожного типу; `children` — геттер, бо тип посилається на себе й на
// батьків через таблицю.
const elementSchemas = {
  group: z.strictObject({
    type: z.literal("group"),
    ...optionalId,
    collapsible: z.boolean().optional(),
    ...commonProps,
    get children() {
      return childrenSchema("group")
    },
  }),
  tabs: z.strictObject({
    type: z.literal("tabs"),
    ...optionalId,
    ...commonProps,
    get children() {
      return childrenSchema("tabs")
    },
  }),
  tab: z.strictObject({
    type: z.literal("tab"),
    ...optionalId,
    title: localizedStringSchema,
    ...commonProps,
    get children() {
      return childrenSchema("tab")
    },
  }),
  field: z.strictObject({
    type: z.literal("field"),
    attribute: elementNameSchema,
    [FORM_VALUE_RECORD_KEYS.field]: valuesSchema.optional(),
    ...commonProps,
  }),
  table: z.strictObject({
    type: z.literal("table"),
    section: elementNameSchema,
    ...commonProps,
    get children() {
      return childrenSchema("table")
    },
  }),
  column: z.strictObject({
    type: z.literal("column"),
    attribute: elementNameSchema,
    ...commonProps,
  }),
  relatedList: z.strictObject({
    type: z.literal("relatedList"),
    ...optionalId,
    object: metadataRefSchema,
    attribute: elementNameSchema,
    ...commonProps,
  }),
  slot: z.strictObject({
    type: z.literal("slot"),
    ...optionalId,
    key: codeNameSchema,
    ...commonProps,
  }),
  component: z.strictObject({
    type: z.literal("component"),
    ...optionalId,
    component: objectNameSchema,
    [FORM_VALUE_RECORD_KEYS.component]: valuesSchema.optional(),
    ...commonProps,
  }),
  text: z.strictObject({
    type: z.literal("text"),
    ...optionalId,
    text: localizedStringSchema,
    ...commonProps,
  }),
}

// Вихід кожної схеми й її член `FormElement` взаємно присвоювані: розбіжність
// поля (тип, необов'язковість) ламає tsc, а не лишається за приведенням.
type SchemaMatchesType = {
  [T in FormElementType]: [z.output<(typeof elementSchemas)[T]>] extends [
    Extract<FormElement, { type: T }>,
  ]
    ? [Extract<FormElement, { type: T }>] extends [
        z.output<(typeof elementSchemas)[T]>,
      ]
      ? true
      : never
    : never
}
const schemaMatchesType: SchemaMatchesType = {
  group: true,
  tabs: true,
  tab: true,
  field: true,
  table: true,
  column: true,
  relatedList: true,
  slot: true,
  component: true,
  text: true,
}
void schemaMatchesType

/**
 * Елемент без дітей, що годиться як внесок у слот: безрекурсивний, тож межі
 * глибини й кількості форми його не обходять.
 */
export const formLeafElementSchema = z.discriminatedUnion("type", [
  elementSchemas.field,
  elementSchemas.relatedList,
  elementSchemas.component,
  elementSchemas.text,
])

/**
 * Діти одного батька: дискримінований союз за `type` лише з дозволених типів.
 * Дискримінатор лишає невідомий ключ строгій гілці (`file.unknown-key` з
 * вказівником на ключ). Недозволений тип ловить передперевірка — з назвою
 * батька й переліком дозволених, бо текст Zod їх не називає.
 */
const childrenCache = new Map<string, z.ZodType<FormElement[]>>()
function childrenSchema(
  parent: FormElementType | "root"
): z.ZodType<FormElement[]> {
  const cached = childrenCache.get(parent)
  if (cached !== undefined) return cached
  const allowed: readonly FormElementType[] =
    parent === "root" ? FORM_ROOT_CHILDREN : FORM_NESTING[parent]
  const options: z.core.$ZodTypeDiscriminable[] = allowed.map(
    (type) => elementSchemas[type]
  )
  const union = z.discriminatedUnion(
    "type",
    options as [z.core.$ZodTypeDiscriminable, ...z.core.$ZodTypeDiscriminable[]]
  )
  const schema = z.preprocess(
    (value, ctx) => {
      if (!Array.isArray(value)) return value
      value.forEach((child: unknown, index) => {
        const type =
          typeof child === "object" && child !== null
            ? (child as { type?: unknown }).type
            : undefined
        // Без рядкового `type` перевірка мовчить: відсутній дискримінатор
        // називає сам союз.
        if (
          typeof type === "string" &&
          !(allowed as readonly string[]).includes(type)
        ) {
          ctx.addIssue({
            code: "custom",
            path: [index, "type"],
            message: `${type} is not allowed inside ${parent}`,
            params: {
              rule: ruleNesting,
              parent,
              child: type,
              expected: allowed.join(", ") || "nothing",
            },
          })
        }
      })
      return value
    },
    z.array(union as z.ZodType<FormElement>)
  )
  childrenCache.set(parent, schema)
  return schema
}

/**
 * Глибина й кількість елементів — до рекурсивного розбору, зупинка на першому
 * перевищенні: недовірений файл не змушує Zod іти вглиб.
 */
function formWithinLimits(elements: unknown): boolean {
  let nodes = 0
  const walk = (list: unknown, depth: number): boolean => {
    if (!Array.isArray(list)) return true
    if (depth > FORM_DEPTH_MAX) return list.length === 0
    for (const child of list) {
      if (++nodes > FORM_ELEMENTS_MAX) return false
      const children =
        typeof child === "object" && child !== null
          ? (child as { children?: unknown }).children
          : undefined
      if (!walk(children, depth + 1)) return false
    }
    return true
  }
  return walk(elements, 1)
}

const formBodySchema = z.strictObject({
  arrangement: z.enum(FORM_ARRANGEMENTS).default("auto"),
  threshold: z.number().int().min(1).default(FORM_THRESHOLD_DEFAULT),
  customizable: z.boolean().default(true),
  elements: childrenSchema("root"),
})

/**
 * Форма об'єкта: властивості (`arrangement`, `threshold`, `customizable`) і
 * дерево елементів за таблицею вкладеності.
 */
export const formSchema: z.ZodType<Form, unknown> = z.preprocess(
  (value, ctx) => {
    const elements =
      typeof value === "object" && value !== null
        ? (value as { elements?: unknown }).elements
        : undefined
    if (!formWithinLimits(elements)) {
      ctx.addIssue({
        code: "custom",
        path: ["elements"],
        message: `form exceeds ${FORM_DEPTH_MAX} levels or ${FORM_ELEMENTS_MAX} elements`,
        params: { rule: ruleLimits },
      })
    }
    return value
  },
  formBodySchema
)
