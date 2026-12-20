import { z } from "zod"
import { elementIdSchema } from "./element-id"
import { metadataIdSchema } from "./identity"
import type { SchemaRule } from "./rules"
import { jsonScalarSchema, type JsonScalar } from "./value-type"

/** Номер версії формату шару налаштувань форми (спека UI-1 §5.1). */
export const FORM_LAYER_VERSION = 1

// Межі тіла: шар — окремий документ, який пише користувач і читає сервер, тож
// їх перевіряє схема до розбору операцій. Константи беруть UI-3 і UI-8.
export const FORM_LAYER_OPERATIONS_MAX = 200
export const FORM_LAYER_VALUES_MAX = 50
export const FORM_LAYER_STRING_MAX = 1000

const ruleLimits = "formLayer.limits" satisfies SchemaRule

const valuesSchema = z.record(z.string(), jsonScalarSchema)

// Адреса: `into` відсутній — корінь форми, `after` відсутній — перша позиція.
const placement = {
  into: elementIdSchema.optional(),
  after: elementIdSchema.optional(),
}

const addBase = {
  op: z.literal("add"),
  id: metadataIdSchema,
  ...placement,
  values: valuesSchema.optional(),
}

/** Операція шару; тип незнайомої операції строга схема відхиляє. */
export type FormLayerOperation =
  | { op: "hide"; element: string }
  | { op: "move"; element: string; into?: string; after?: string }
  | { op: "collapse"; element: string; value: boolean }
  | { op: "settings"; element: string; values: Record<string, JsonScalar> }
  | ({
      op: "add"
      id: string
      into?: string
      after?: string
      values?: Record<string, JsonScalar>
    } & (
      | { attribute: string }
      | { relatedList: { object: string; attribute: string } }
      | { component: string }
    ))

export type FormLayer = {
  version: typeof FORM_LAYER_VERSION
  operations: FormLayerOperation[]
}

// Джерело `add` — взаємовиключні ключі, як `ref`/`allowedTypes`.
const addSchemas = [
  z.strictObject({ ...addBase, attribute: elementIdSchema }),
  z.strictObject({
    ...addBase,
    relatedList: z.strictObject({
      object: metadataIdSchema,
      attribute: elementIdSchema,
    }),
  }),
  z.strictObject({ ...addBase, component: metadataIdSchema }),
] as const

// Дискримінатор `op` у `discriminatedUnion` має бути в кожного варіанта, а
// `add` має три варіанти джерела — тож вони йдуть окремими гілками об'єднання.
const operationSchema = z.union([
  z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("hide"), element: elementIdSchema }),
    z.strictObject({
      op: z.literal("move"),
      element: elementIdSchema,
      ...placement,
    }),
    z.strictObject({
      op: z.literal("collapse"),
      element: elementIdSchema,
      value: z.boolean(),
    }),
    z.strictObject({
      op: z.literal("settings"),
      element: elementIdSchema,
      values: valuesSchema,
    }),
  ]),
  ...addSchemas,
])

/**
 * Межі до розбору: зупинка на першому перевищенні, щоб недовірене тіло не
 * змушувало Zod обходити мільйон операцій чи рядків.
 */
function layerWithinLimits(operations: unknown): boolean {
  if (!Array.isArray(operations)) return true
  if (operations.length > FORM_LAYER_OPERATIONS_MAX) return false
  const walk = (value: unknown, depth: number): boolean => {
    if (typeof value === "string") return value.length <= FORM_LAYER_STRING_MAX
    if (typeof value !== "object" || value === null || depth > 4) return true
    const entries = Object.entries(value)
    // Ключі `values` — єдине місце, де їх кількість не задана схемою.
    if (depth >= 2 && entries.length > FORM_LAYER_VALUES_MAX) return false
    return entries.every(
      ([key, item]) =>
        key.length <= FORM_LAYER_STRING_MAX && walk(item, depth + 1)
    )
  }
  return operations.every((operation) => walk(operation, 1))
}

const bodySchema = z.strictObject({
  version: z.literal(FORM_LAYER_VERSION),
  operations: z.array(operationSchema),
})

/**
 * Шар налаштувань форми: версія формату й перелік операцій `hide`, `move`,
 * `collapse`, `settings`, `add`. Окремий документ, не файл метаданих.
 */
// Межі — у `preprocess` без переобгортання issue: інакше `custom` ховав би
// невідомий ключ від `file.unknown-key`.
export const formLayerSchema: z.ZodType<FormLayer, unknown> = z.preprocess(
  (value, ctx) => {
    const operations =
      typeof value === "object" && value !== null
        ? (value as { operations?: unknown }).operations
        : undefined
    if (!layerWithinLimits(operations)) {
      ctx.addIssue({
        code: "custom",
        path: ["operations"],
        message: `form layer exceeds ${FORM_LAYER_OPERATIONS_MAX} operations, ${FORM_LAYER_VALUES_MAX} keys in values or ${FORM_LAYER_STRING_MAX} characters in a string`,
        params: { rule: ruleLimits },
      })
    }
    return value
  },
  bodySchema
)
