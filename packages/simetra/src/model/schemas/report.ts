import { z } from "zod"
import type { ExprForm } from "../posting"
import { REPORT_COMPUTED_OF_MAX } from "../runtime/report-computed"
import {
  REPORT_PATH_MAX,
  REPORT_QUICK_SETTINGS,
  REPORT_SCALE_MAX,
  refineJoinedFilters,
  reportBodyShape,
  reportFiltersSchema,
  reportLookShape,
  reportNamingByName,
} from "../runtime/report"
import {
  elementNameSchema,
  metadataIdSchema,
  physicalNameSchema,
} from "./identity"
import { localizedStringSchema } from "./localized-string"
import { metadataRefSchema } from "./metadata-ref"
import { objectHeaderShape } from "./object-header"
import { refineValueType, valueTypeShape } from "./value-type"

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

// Лише поле й показник: інших елементів збережений варіант людини не замінює.
const replacesShape = {
  replaces: z.array(metadataIdSchema).min(1).optional().meta({
    description:
      "Ids of the removed elements whose place this one takes: a saved variant that names one of them moves here.",
  }),
}

export const reportSourceSchema = z.strictObject({
  ...elementShape,
  object: metadataRefSchema.meta({
    description: "Register the report reads.",
  }),
})

// Масив — вимір і реквізити далі за посиланнями. Довжину судить правило, а не
// форма, щоб відмова мала свій код.
const fromSchema = z
  .union([elementNameSchema, z.array(elementNameSchema).min(1)])
  .superRefine((from, ctx) => {
    if (
      Array.isArray(from) &&
      (from.length < 2 || from.length > REPORT_PATH_MAX)
    ) {
      ctx.addIssue({
        code: "custom",
        message: `a path is a dimension and attributes after it, 2 to ${REPORT_PATH_MAX} names together`,
        params: { rule: "report.path-length" },
      })
    }
  })

// Шлях веде до об'єкта, а не до реквізиту: останнє ім'я шляху — саме поле.
const computedOfSchema = z.array(elementNameSchema).superRefine((of, ctx) => {
  if (of.length < 1 || of.length > REPORT_COMPUTED_OF_MAX) {
    ctx.addIssue({
      code: "custom",
      message: `a path to an object is a dimension and references after it, 1 to ${REPORT_COMPUTED_OF_MAX} names together`,
      params: { rule: "report.path-length" },
    })
  }
})

// Масиву й посилання на кілька видів форма не має: за масивом не групують, а
// код вертає одне значення на об'єкт. Решту судить компілятор.
const computedTypeSchema = z
  .strictObject(
    z
      .object(valueTypeShape)
      .omit({ array: true, allowedTypes: true, crossScope: true }).shape
  )
  .superRefine(refineValueType)

export const reportFieldSchema = z
  .strictObject({
    ...elementShape,
    ...captionShape,
    ...replacesShape,
    from: z
      .record(elementNameSchema, fromSchema)
      .optional()
      .meta({
        description: `For each source (by name): the dimension or the scope carrier the field takes, or a path of 2 to ${REPORT_PATH_MAX} names through references, [<dimension>, <attribute of its target>, …]. Exclusive with computed.`,
      }),
    computed: z
      .strictObject({
        of: computedOfSchema.meta({
          description: `The object the value belongs to: a dimension of the source and references after it, 1 to ${REPORT_COMPUTED_OF_MAX} names, [<dimension>, <reference of its target>, …].`,
        }),
        type: computedTypeSchema.meta({
          description:
            "Type of the value: one a report can group by, so no array, no reference to several kinds and no text without a length. A Ref to an enumeration gives the person a list to choose from.",
        }),
      })
      .optional()
      .meta({
        description:
          "The value comes from the code of the application: the function of the same name in fields of defineReportModule, in the module file beside the report. Exclusive with from.",
      }),
  })
  .superRefine(({ from, computed }, ctx) => {
    if ((from === undefined) === (computed === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "a field has either from or computed",
        params: { rule: "report.field-value" },
      })
    }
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
  ...replacesShape,
  source: elementNameSchema.meta({ description: "Name of the source." }),
  resource: elementNameSchema.meta({ description: "Resource of the source." }),
  value: z.string().min(1).meta({
    description:
      "Value of the resource: opening, receipt, expense or closing of a balance register, turnover of a turnover register.",
  }),
  onlyBy: z.array(elementNameSchema).optional().meta({
    description:
      "Fields without which the measure has no meaning: a level that lacks one shows no value. A field that a path goes on from stands for it: a product for its unit.",
  }),
})

export const reportDerivedMeasureSchema = z.strictObject({
  ...elementShape,
  ...captionShape,
  ...replacesShape,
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

const naming = reportNamingByName(elementNameSchema)
const look = reportLookShape(naming)

export const reportVariantSchema = z
  .strictObject({
    ...elementShape,
    ...captionShape,
    ...reportBodyShape(naming, {
      filters: reportFiltersSchema(naming),
      own: {
        part: { title: captionShape.title, format: look.format.optional() },
        node: { format: look.format.optional() },
      },
    }),
    screen: look.screen.optional(),
    view: look.view.partial().optional().meta({
      description:
        "Look of the sheet: palette of the levels (blue), layout of the groups of rows (steps), place of the grand total (bottom).",
    }),
    format: look.format.optional(),
  })
  .superRefine((variant, ctx) => {
    refineJoinedFilters(variant, ctx)
    const { screen, filters } = variant
    // Початкове значення поля на екрані — відбір з одним листом: з двох екран
    // не знав би, котрий міняти. Запит повтору не боїться.
    const seen = new Set<string>()
    filters?.forEach(({ where }, i) => {
      if (!("attribute" in where)) return
      const { attribute } = where
      if (seen.has(attribute) && screen?.includes(attribute)) {
        ctx.addIssue({
          code: "custom",
          path: ["filters", i, "where", "attribute"],
          message: `two filters on "${attribute}" of the quick settings`,
          params: {
            rule: "report.duplicate",
            name: attribute,
            parent: "screen",
          },
        })
      }
      seen.add(attribute)
    })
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
  quickSettings: z.enum(REPORT_QUICK_SETTINGS).optional().meta({
    description:
      "Where the quick settings stand: a panel at the side (default) or a strip above the sheet.",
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
