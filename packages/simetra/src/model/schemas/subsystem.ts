import { z } from "zod"
import { codeNameSchema, iconNameSchema, metadataIdSchema } from "./identity"
import { metadataRefSchema } from "./metadata-ref"
import { objectHeaderShape } from "./object-header"

/**
 * Елемент підсистеми — за дискримінатором `type`: об'єкт, команда інтерфейсу
 * об'єкта (за її `id`), сторінка за іменем коду або вкладена підсистема.
 */
export const subsystemItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("object"),
    object: metadataRefSchema.meta({ description: "Object shown." }),
  }),
  z.strictObject({
    type: z.literal("command"),
    object: metadataRefSchema.meta({
      description: "Object that declares the command.",
    }),
    command: metadataIdSchema.meta({
      description: "Id of the interface command of the object.",
    }),
  }),
  z.strictObject({
    type: z.literal("page"),
    page: codeNameSchema.meta({
      description: "Page (a name of project.interface.pages).",
    }),
  }),
  z.strictObject({
    type: z.literal("subsystem"),
    subsystem: metadataRefSchema.meta({
      description: "Nested subsystem (an object of kind Subsystem).",
    }),
  }),
])

/** Підсистема — вид без сховища (спека UI-1 §5.1): назва, іконка, елементи. */
export const subsystemSchema = z.strictObject({
  ...z
    .object(objectHeaderShape)
    .omit({ schema: true, scope: true, physicalName: true }).shape,
  kind: z
    .literal("Subsystem")
    .meta({ description: "Metadata kind; always Subsystem." }),
  icon: iconNameSchema.optional(),
  items: z.array(subsystemItemSchema).optional().meta({
    description: "Items of the subsystem, in display order.",
  }),
})

export type Subsystem = z.infer<typeof subsystemSchema>
export type SubsystemItem = z.infer<typeof subsystemItemSchema>
