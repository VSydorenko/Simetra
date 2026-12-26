import { z } from "zod"
import { localizedStringSchema } from "./localized-string"
import {
  metadataIdSchema,
  objectNameSchema,
  physicalNameSchema,
} from "./identity"
import { objectHeaderShape } from "./object-header"
import type { SchemaRule } from "./rules"
import { NO_SCOPE } from "./scope"

/**
 * What the value means to a person. The word names the meaning, never a color:
 * the theme gives the color.
 */
export const enumToneSchema = z.enum([
  "success",
  "warning",
  "danger",
  "info",
  "neutral",
])

export const enumValueSchema = z
  .strictObject({
    id: metadataIdSchema.optional(),
    name: objectNameSchema.meta({
      description: "Logical name of the enumeration value.",
    }),
    /** Фізична мітка значення в БД. */
    physicalName: physicalNameSchema.optional(),
    title: localizedStringSchema.optional().meta({
      description: "Human-readable title of the value.",
    }),
    tone: enumToneSchema.optional().meta({
      description:
        "Meaning of the value for a person: screens show a dot of this tone before the title. Without it there is no dot.",
    }),
  })
  .meta({ description: "One value of an enumeration." })

export type EnumValue = z.infer<typeof enumValueSchema>

/** Перелік. Порядок значень — порядок масиву, окремого поля порядку немає. */
export const enumerationSchema = z
  .strictObject({
    ...objectHeaderShape,
    kind: z
      .literal("Enumeration")
      .meta({ description: "Metadata kind; always Enumeration." }),

    values: z.array(enumValueSchema).default([]).meta({
      description: "Enumeration values; array order is the value order.",
    }),
  })
  .superRefine((value, ctx) => {
    // Значення переліку не мають рядків даних, тож належати скоупу нічому;
    // поле лишено лише для явного `none`.
    if (value.scope !== undefined && value.scope !== NO_SCOPE) {
      ctx.addIssue({
        code: "custom",
        message: `Enumeration scope can only be "${NO_SCOPE}"`,
        path: ["scope"],
        params: { rule: "scope.not-allowed" satisfies SchemaRule },
      })
    }
  })

export type Enumeration = z.infer<typeof enumerationSchema>
