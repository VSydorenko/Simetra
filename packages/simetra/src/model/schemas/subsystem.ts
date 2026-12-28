import { z } from "zod"
import { elementIdSchema } from "./element-id"
import { codeNameSchema, iconNameSchema } from "./identity"
import { metadataRefSchema } from "./metadata-ref"
import { objectHeaderShape } from "./object-header"

/**
 * Елемент підсистеми — за дискримінатором `type`: об'єкт (зокрема
 * звіт чи регістр), команда інтерфейсу
 * об'єкта (за її id: UUID чи синтетичний), сторінка за іменем коду або вкладена підсистема.
 */
export const subsystemItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("object"),
    object: metadataRefSchema.meta({
      description:
        "Object shown: a catalog, a document, a report or a register. An information register that documents write is not in the client catalog, so it is refused.",
    }),
  }),
  z.strictObject({
    type: z.literal("command"),
    object: metadataRefSchema.meta({
      description: "Object that declares the command.",
    }),
    command: elementIdSchema.meta({
      description:
        "Id of the interface command of the object: the UUID of a declared command, or <objectUUID>#command:<action> (with :mark or :unmark for an action that goes both ways) for a standard command.",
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
  ...z.object(objectHeaderShape).omit({
    schema: true,
    scope: true,
    physicalName: true,
    // Опис цих видів не читає ніхто: розділ каталогу й кодоген його не беруть.
    description: true,
  }).shape,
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
