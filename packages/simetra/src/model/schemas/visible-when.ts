import { z } from "zod"
import {
  FILTER_DEPTH_MAX,
  FILTER_NODES_MAX,
  FILTER_OPERATORS,
  conditionTreeSchema,
  conditionValueProblem,
  filterWithinLimits,
  type ConditionTree,
} from "../runtime/read"
import { elementNameSchema } from "./identity"
import { jsonScalarOrListSchema } from "./value-type"

// Лист — підмножина листа фільтра читання: значення лише скаляр JSON (чи
// масив скалярів для `in`), без пар. Правила оператора й арності — ті самі
// функції, що й у фільтрі читання; `null` лише через `isNull`.
const leafSchema = z
  .strictObject({
    attribute: elementNameSchema,
    op: z.enum(FILTER_OPERATORS),
    value: jsonScalarOrListSchema.optional(),
  })
  .superRefine((condition, ctx) => {
    const { op, value } = condition
    const hasNull =
      value === null || (Array.isArray(value) && value.includes(null))
    const message =
      conditionValueProblem(op, value) ??
      (hasNull ? "null is written only with isNull" : undefined) ??
      (Array.isArray(value) && op !== "in"
        ? `${op} takes one scalar, a list is only for in`
        : undefined)
    if (message !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message,
        params: { rule: "condition.value-invalid" },
      })
    }
  })

export type VisibleWhen = ConditionTree<z.infer<typeof leafSchema>>

const treeSchema = conditionTreeSchema(leafSchema)

/**
 * Умова видимості елемента форми: те саме дерево `and`/`or`/`not` і ті самі
 * межі, що й фільтр читання, але лист — лише дані. Без обгортки `filterSchema`:
 * вона переобгортає issue в `custom` і ховала б невідомий ключ від
 * `file.unknown-key`.
 */
export const visibleWhenSchema: z.ZodType<VisibleWhen> = z.preprocess(
  (value, ctx) => {
    if (!filterWithinLimits(value)) {
      ctx.addIssue({
        code: "custom",
        message: `condition exceeds ${FILTER_DEPTH_MAX} levels or ${FILTER_NODES_MAX} nodes`,
        params: { rule: "condition.limits" },
      })
    }
    return value
  },
  treeSchema
)
