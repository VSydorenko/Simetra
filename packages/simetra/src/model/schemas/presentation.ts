import { z } from "zod"
import { STANDARD_ACTIONS, TWO_WAY_ACTIONS } from "../kinds/actions"
import { formLeafElementSchema, formSchema } from "./form"
import {
  codeNameSchema,
  elementNameSchema,
  iconNameSchema,
  shortcutSchema,
  metadataIdSchema,
} from "./identity"
import { localizedStringSchema } from "./localized-string"
import type { SchemaRule } from "./rules"
import { visibleWhenSchema } from "./visible-when"

/** Місця команди інтерфейсу (спека UI-1 §5.1). */
export const COMMAND_PLACEMENTS = ["bar", "menu", "row", "bulk"] as const

/** Режими відкриття запису об'єкта. */
export const OPEN_MODES = ["panel", "window", "page"] as const
export type OpenMode = (typeof OPEN_MODES)[number]

const ruleTarget = "interfaceCommand.target" satisfies SchemaRule
const ruleMark = "interfaceCommand.mark" satisfies SchemaRule
const ruleStandardId = "interfaceCommand.standard-id" satisfies SchemaRule

const sortSchema = z.strictObject({
  attribute: elementNameSchema,
  direction: z.enum(["asc", "desc"]),
})

// Спільне тіло списку й стандартного варіанта: усе — логічні імена реквізитів
// шапки; їх звіряє стадія 2.
const listShape = {
  columns: z.array(elementNameSchema).optional().meta({
    description: "Header attributes shown as list columns, in order.",
  }),
  sort: z.array(sortSchema).optional().meta({
    description: "Default sort of the list: attributes with a direction.",
  }),
  groupBy: elementNameSchema.optional().meta({
    description: "Header attribute the list is grouped by.",
  }),
}

const listVariantSchema = z.strictObject({
  id: metadataIdSchema.optional(),
  title: localizedStringSchema,
  ...listShape,
  filter: visibleWhenSchema.optional().meta({
    description:
      "Filter of the variant: the same data-only condition tree as visibleWhen.",
  }),
  view: codeNameSchema.optional().meta({
    description:
      "List view of the variant (a name of project.interface.listViews).",
  }),
})

/** Оголошення списку: колонки, поля фільтра, сортування, групування, види й варіанти. */
export const listDeclarationSchema = z.strictObject({
  ...listShape,
  filterFields: z.array(elementNameSchema).optional().meta({
    description:
      "Header attributes offered as filter fields; by default derived from the search declaration and the attribute types.",
  }),
  views: z.array(codeNameSchema).optional().meta({
    description:
      "Allowed list views (names of project.interface.listViews); the table view is always allowed and is not declared.",
  }),
  variants: z.array(listVariantSchema).optional().meta({
    description: "Standard list variants shipped with the object.",
  }),
})
export type ListDeclaration = z.infer<typeof listDeclarationSchema>

/**
 * Команда інтерфейсу. Ціль — взаємовиключні ключі `action`, `handler`,
 * `standard`, як `ref`/`allowedTypes`: одна строга схема, щоб невідомий ключ
 * (зокрема власні права команди: `roles`, `allow`) лишався `file.unknown-key`.
 */
export const interfaceCommandSchema = z
  .strictObject({
    id: metadataIdSchema.optional(),
    action: elementNameSchema.optional().meta({
      description:
        "Target: a name from customActions; the command's right is the right of this action. A standard action of the kind is named by standard.",
    }),
    handler: codeNameSchema.optional().meta({
      description:
        "Target: a client handler (a name of project.interface.handlers).",
    }),
    requires: elementNameSchema.optional().meta({
      description: "Action a handler command requires; with handler only.",
    }),
    writes: z.boolean().optional().meta({
      description:
        "Whether a handler command writes data (default false); with handler only.",
    }),
    standard: z.enum(STANDARD_ACTIONS).optional().meta({
      description:
        "Target: a standard command of the kind that this declaration moves or removes. Such an entry has no id: the command's id is derived from the object and the action.",
    }),
    mark: z.boolean().optional().meta({
      description:
        "Direction of a standard command whose action goes both ways: true sets the mark, false clears it; required exactly for such an action.",
    }),
    removed: z.strictObject({ reason: localizedStringSchema }).optional().meta({
      description:
        "Removes the standard command; the reason says why (a standard command only).",
    }),
    placement: z.enum(COMMAND_PLACEMENTS).optional().meta({
      description:
        "Where the command is shown: bar, menu, row or bulk (required unless the command is removed).",
    }),
    title: localizedStringSchema.optional(),
    icon: iconNameSchema.optional(),
    shortcut: shortcutSchema.optional(),
    confirm: localizedStringSchema.optional().meta({
      description: "Confirmation question shown before the command runs.",
    }),
  })
  .superRefine((command, ctx) => {
    const targets = [command.action, command.handler, command.standard].filter(
      (target) => target !== undefined
    )
    const issue = (message: string, path: string[]) =>
      ctx.addIssue({
        code: "custom",
        message,
        path,
        params: { rule: ruleTarget },
      })
    if (targets.length !== 1) {
      issue("A command names exactly one of action, handler and standard", [])
      return
    }
    const standard = command.standard
    if (command.handler === undefined) {
      for (const key of ["requires", "writes"] as const) {
        if (command[key] !== undefined) {
          issue(`${key} goes only with handler`, [key])
        }
      }
    }
    if (standard === undefined) {
      for (const key of ["mark", "removed"] as const) {
        if (command[key] !== undefined) {
          issue(`${key} goes only with standard`, [key])
        }
      }
      for (const key of ["placement", "title"] as const) {
        if (command[key] === undefined) {
          issue(`${key} is required`, [key])
        }
      }
      return
    }
    // Адреса стандартної команди завжди синтетична (ADR-0174): власний id
    // розірвав би пункт підсистеми, щойно команду перенесуть декларацією.
    if (command.id !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "A standard command takes no id",
        path: ["id"],
        params: { rule: ruleStandardId },
      })
    }
    if (command.removed !== undefined) {
      for (const key of [
        "placement",
        "title",
        "icon",
        "shortcut",
        "confirm",
      ] as const) {
        if (command[key] !== undefined) {
          issue(`${key} does not go with removed`, [key])
        }
      }
    }
    const twoWay = TWO_WAY_ACTIONS.has(standard)
    if (twoWay !== (command.mark !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: twoWay
          ? `${standard} goes both ways and needs mark`
          : `${standard} has one direction and takes no mark`,
        path: ["mark"],
        params: {
          rule: ruleMark,
          action: standard,
          expected: twoWay ? "required" : "not-allowed",
        },
      })
    }
  })
export type InterfaceCommand = z.infer<typeof interfaceCommandSchema>

/** Внесок у слот: ключ слота й безрекурсивний елемент форми. */
export const slotContributionSchema = z.strictObject({
  slot: codeNameSchema.meta({ description: "Key of the slot to fill." }),
  element: formLeafElementSchema,
})
export type SlotContribution = z.infer<typeof slotContributionSchema>

/**
 * Подання об'єкта (спека UI-1 §5.1). Поле є лише у видів з фактом реєстру
 * `presentation`: схема не приймає того, чого платформа не читає.
 */
export const presentationSchema = z
  .strictObject({
    icon: iconNameSchema.optional().meta({
      description:
        "Icon of the object in the application frame; without it the icon of the kind is used.",
    }),
    singularTitle: localizedStringSchema.optional().meta({
      description:
        "Name of one record of the object; without it the title of the object is used.",
    }),
    form: formSchema.optional(),
    list: listDeclarationSchema.optional(),
    commands: z.array(interfaceCommandSchema).optional(),
    openMode: z.enum(OPEN_MODES).optional().meta({
      description: "How a record opens: panel, window or page.",
    }),
    contributions: z.array(slotContributionSchema).optional(),
    changeHandler: z.literal(true).optional().meta({
      description:
        "The form code of the object (<Name>.form.ts beside the metadata file) writes dependent values when a person has finished an edit; requires saveMode explicit.",
    }),
  })
  .meta({ description: "Presentation of the object: form, list, commands." })
export type Presentation = z.infer<typeof presentationSchema>
