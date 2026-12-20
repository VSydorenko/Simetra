import { z } from "zod"
import { elementIdSchema } from "./element-id"
import { metadataIdSchema } from "./identity"
import type { SchemaRule } from "./rules"
import { jsonScalarRecordSchema, type JsonScalar } from "./value-type"

/** Номер версії формату шару налаштувань форми (спека UI-1 §5.1). */
export const FORM_LAYER_VERSION = 1

// Межі тіла: шар — окремий документ, який пише користувач і читає сервер, тож
// їх перевіряє схема до розбору операцій. Константи беруть UI-3 і UI-8.
export const FORM_LAYER_OPERATIONS_MAX = 200
export const FORM_LAYER_VALUES_MAX = 50
export const FORM_LAYER_STRING_MAX = 1000

const ruleLimits = "formLayer.limits" satisfies SchemaRule
const ruleAddSource = "formLayer.add-source" satisfies SchemaRule

// Адреса: `into` відсутній — корінь форми, `after` відсутній — перша позиція.
const placement = {
  into: elementIdSchema.optional(),
  after: elementIdSchema.optional(),
}

const addBase = {
  op: z.literal("add"),
  id: metadataIdSchema,
  ...placement,
  values: jsonScalarRecordSchema.optional(),
}

/** Операція шару; тип незнайомої операції строга схема відхиляє. */
export type FormLayerOperation =
  | { op: "hide"; element: string }
  | { op: "move"; element: string; into?: string; after?: string }
  | { op: "collapse"; element: string; value: boolean }
  | { op: "settings"; element: string; values: Record<string, JsonScalar> }
  | {
      op: "add"
      id: string
      into?: string
      after?: string
      values?: Record<string, JsonScalar>
      // Рівно один з трьох ключів джерела (правило `formLayer.add-source`).
      attribute?: string
      relatedList?: { object: string; attribute: string }
      component?: string
    }

export type FormLayer = {
  version: typeof FORM_LAYER_VERSION
  operations: FormLayerOperation[]
}

// Джерело `add` — взаємовиключні ключі, як `ref`/`allowedTypes`. Один варіант
// дискримінатора з необов'язковими ключами й правилом «рівно один»: так помилка
// в будь-якій операції лишається точною (шлях і код), а не `invalid_union`.
const addSchema = z
  .strictObject({
    ...addBase,
    attribute: elementIdSchema.optional(),
    relatedList: z
      .strictObject({
        object: metadataIdSchema,
        attribute: elementIdSchema,
      })
      .optional(),
    component: metadataIdSchema.optional(),
  })
  .superRefine((operation, ctx) => {
    const given = [
      operation.attribute,
      operation.relatedList,
      operation.component,
    ].filter((source) => source !== undefined).length
    if (given !== 1) {
      ctx.addIssue({
        code: "custom",
        message: `add names ${given} sources instead of exactly one of attribute, relatedList, component`,
        params: { rule: ruleAddSource },
      })
    }
  })

const operationSchema = z.discriminatedUnion("op", [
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
    values: jsonScalarRecordSchema,
  }),
  addSchema,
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
    // Ключі `values` — єдине місце, де їх кількість не задана схемою; її
    // звіряємо до читання значень, щоб зайвий ключ не коштував обходу.
    if (depth >= 2 && Object.keys(value).length > FORM_LAYER_VALUES_MAX) {
      return false
    }
    return Object.entries(value).every(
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
