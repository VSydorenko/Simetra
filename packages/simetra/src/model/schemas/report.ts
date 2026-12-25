import { z } from "zod"
import type { ExprForm } from "../posting"
import { REPORT_SCALE_MAX, reportBodyShape } from "../runtime/report"
import {
  elementNameSchema,
  metadataIdSchema,
  physicalNameSchema,
} from "./identity"
import { localizedStringSchema } from "./localized-string"
import { metadataRefSchema } from "./metadata-ref"
import { objectHeaderShape } from "./object-header"

// Ідентичність елемента: на неї посилаються налаштування запиту й зліпок
// результату. Обов'язковість `id` дає стадія 2.
const elementShape = {
  id: metadataIdSchema.optional(),
  name: elementNameSchema.meta({
    description:
      "Name in camelCase, unique among sources, fields, measures and variants of the report.",
  }),
}

const captionShape = {
  title: localizedStringSchema.optional().meta({
    description: "Human-readable title.",
  }),
  description: localizedStringSchema.optional().meta({
    description: "Description.",
  }),
}

export const reportSourceSchema = z.strictObject({
  ...elementShape,
  object: metadataRefSchema.meta({
    description: "Register the report reads.",
  }),
})

// Масив — шлях до реквізиту цілі: форму прийнято, щоб відмова мала свій код.
const fromSchema = z
  .union([elementNameSchema, z.array(elementNameSchema).min(1)])
  .superRefine((from, ctx) => {
    if (Array.isArray(from)) {
      ctx.addIssue({
        code: "custom",
        message: "a field names a dimension itself, not a path through it",
        params: { rule: "report.path-length" },
      })
    }
  })

export const reportFieldSchema = z.strictObject({
  ...elementShape,
  ...captionShape,
  from: z.record(elementNameSchema, fromSchema).meta({
    description:
      "For each source (by name): the dimension or the scope carrier the field takes.",
  }),
})

/** Forms a formula of a report measure may use (spec of reports §5.2). */
export const REPORT_FORMULA_FORMS: ReadonlySet<ExprForm> = new Set([
  "name",
  "number",
  "arithmetic",
  "negation",
])

export const reportAggregateMeasureSchema = z.strictObject({
  ...elementShape,
  ...captionShape,
  source: elementNameSchema.meta({ description: "Name of the source." }),
  resource: elementNameSchema.meta({ description: "Resource of the source." }),
  value: z.string().min(1).meta({
    description:
      "Value of the resource: opening, receipt, expense or closing of a balance register, turnover of a turnover register.",
  }),
  onlyBy: z.array(elementNameSchema).optional().meta({
    description:
      "Fields without which the measure has no meaning: a level that lacks one shows no value.",
  }),
})

export const reportDerivedMeasureSchema = z.strictObject({
  ...elementShape,
  ...captionShape,
  formula: z.string().min(1).meta({
    description: "Arithmetic over the names of measures of this report.",
  }),
  // Частка в Postgres має щонайбільше 1 000 точних знаків, а кожна клітинка
  // несе їх усі: без межі відповідь росла б, а цифри в кінці були б хибні.
  scale: z
    .int()
    .nonnegative()
    .superRefine((scale, ctx) => {
      if (scale > REPORT_SCALE_MAX) {
        ctx.addIssue({
          code: "custom",
          message: `scale of a measure is at most ${REPORT_SCALE_MAX}`,
          params: { rule: "report.formula-scale" },
        })
      }
    })
    .optional()
    .meta({
      description: `Decimal places of the result, at most ${REPORT_SCALE_MAX}; required for a formula with a division or with a measure over a resource without a declared scale.`,
    }),
})

export const reportMeasureSchema = z.union(
  [reportAggregateMeasureSchema, reportDerivedMeasureSchema],
  {
    error:
      "A measure is an aggregate { name, source, resource, value, onlyBy? } or a derived { name, formula, scale? }, with optional id, title and description and no other keys.",
  }
)

export const reportVariantSchema = z.strictObject({
  ...elementShape,
  ...captionShape,
  ...reportBodyShape(elementNameSchema),
})

/** A report: a declaration without a table over register sources. */
export const reportSchema = z.strictObject({
  ...z.object(objectHeaderShape).omit({ schema: true, physicalName: true })
    .shape,
  kind: z
    .literal("Report")
    .meta({ description: "Metadata kind; always Report." }),
  kindLabel: physicalNameSchema.optional().meta({
    description:
      "Physical kind label of the object. Assigned once at creation and never changed, so a rename keeps it.",
  }),
  sources: z
    .array(reportSourceSchema)
    .superRefine((sources, ctx) => {
      if (sources.length !== 1) {
        ctx.addIssue({
          code: "custom",
          message: "a report has exactly one source",
          params: { rule: "report.source-count" },
        })
      }
    })
    .meta({ description: "Sources of the report; exactly one." }),
  fields: z.array(reportFieldSchema).meta({
    description: "Names the report groups and filters by.",
  }),
  measures: z.array(reportMeasureSchema).meta({
    description: "Numbers the report shows.",
  }),
  variants: z
    .array(reportVariantSchema)
    .superRefine((variants, ctx) => {
      if (variants.length === 0) {
        ctx.addIssue({
          code: "custom",
          message: "a report has at least one variant",
          params: { rule: "report.variant-empty" },
        })
      }
    })
    .meta({
      description: "Settings the developer offers; the first is the default.",
    }),
})

export type Report = z.infer<typeof reportSchema>
export type ReportSource = z.infer<typeof reportSourceSchema>
export type ReportField = z.infer<typeof reportFieldSchema>
export type ReportAggregateMeasure = z.infer<
  typeof reportAggregateMeasureSchema
>
export type ReportDerivedMeasure = z.infer<typeof reportDerivedMeasureSchema>
export type ReportMeasure = z.infer<typeof reportMeasureSchema>
export type ReportVariant = z.infer<typeof reportVariantSchema>
