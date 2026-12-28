import { z } from "zod"
import { publicReadSchema } from "./public-read"
import { accessSchema, customActionsSchema } from "./rights"
import {
  refuseMaxBytes,
  registerAttributesSchema,
  registerFieldSchema,
} from "./attribute"
import { physicalNameSchema } from "./identity"
import { metadataRefSchema } from "./metadata-ref"
import {
  objectHeaderShape,
  standardAttributeOverridesSchema,
} from "./object-header"

/**
 * Періодичність регістра відомостей. `Recorder` — без обрізання: момент
 * документа, а записи одного моменту розрізняє й упорядковує сам документ.
 */
export const registerPeriodicitySchema = z.enum([
  "NonPeriodic",
  "Recorder",
  "Second",
  "Day",
  "Month",
  "Quarter",
  "Year",
])

/** Регістр відомостей. */
export const informationRegisterSchema = z
  .strictObject({
    ...objectHeaderShape,
    kind: z.literal("InformationRegister").meta({
      description: "Metadata kind; always InformationRegister.",
    }),

    // Мітка виду — дискримінатор поліморфних пар і ідентифікатор об'єкта в
    // контракті прав; призначається раз, тож перейменування її не змінює.
    kindLabel: physicalNameSchema.optional().meta({
      description:
        "Physical kind label of the object. Assigned once at creation and never changed, so a rename keeps it.",
    }),

    periodicity: registerPeriodicitySchema.default("NonPeriodic").meta({
      description:
        "Period granularity of the register records. Recorder keeps the moment of the document and one record per document; only for writeMode RecorderSubordinate.",
    }),
    writeMode: z
      .enum(["Independent", "RecorderSubordinate"])
      .default("Independent")
      .meta({
        description:
          "Whether records are written independently or by a recorder document.",
      }),
    recorderTypes: z.array(metadataRefSchema).default([]).meta({
      description: "Document kinds allowed to write records of this register.",
    }),

    publicRead: publicReadSchema,
    customActions: customActionsSchema,
    access: accessSchema.optional(),

    standardAttributeOverrides: standardAttributeOverridesSchema,

    // Ролі полів
    dimensions: z
      .array(registerFieldSchema)
      .default([])
      .meta({ description: "Dimensions: the key fields of a record." }),
    resources: z
      .array(registerFieldSchema)
      .default([])
      .meta({ description: "Resources: the value fields of a record." }),
    attributes: registerAttributesSchema
      .default([])
      .meta({ description: "Attributes: extra information of a record." }),
  })
  .superRefine((register, ctx) => {
    // Записи незалежного регістра несе операція `write`.
    if (register.writeMode === "RecorderSubordinate")
      refuseMaxBytes(register.attributes, ctx, ["attributes"])
  })

export type InformationRegister = z.infer<typeof informationRegisterSchema>
