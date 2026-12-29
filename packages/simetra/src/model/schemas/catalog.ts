import { z } from "zod"
import { publicReadSchema } from "./public-read"
import {
  accessSchema,
  customActionsSchema,
  ownershipSchema,
  containerBindingSchema,
} from "./rights"
import { localizedStringSchema } from "./localized-string"
import { catalogAttributeSchema } from "./attribute"
import { compositeIndexesSchema } from "./composite-index"
import { tabularSectionSchema } from "./tabular-section"
import {
  elementNameSchema,
  metadataIdSchema,
  objectNameSchema,
  physicalNameSchema,
} from "./identity"
import { metadataRefSchema } from "./metadata-ref"
import { storageSchema } from "./storage"
import { presentationSchema } from "./presentation"
import { basedOnSchema, objectEventsSchema } from "./object-events"
import { saveModeSchema } from "./save-mode"
import { searchSchema } from "./search"
import { numberingSettingsSchema } from "./numerator"
import type { SchemaRule } from "./rules"
import {
  objectHeaderShape,
  standardAttributeOverridesSchema,
} from "./object-header"

/** Default `mainPresentation` of a catalog: the standard attribute that represents an item. */
export const DEFAULT_MAIN_PRESENTATION = "Description"

/** The system roles of a catalog. */
export const catalogRoleNameSchema = z.enum([
  "users",
  "rightsRoles",
  "roleAssignments",
  "languages",
  "personalVariants",
])

/** The system role of a catalog. */
export type CatalogRoleName = z.infer<typeof catalogRoleNameSchema>

/** Довідник. */
export const catalogSchema = z
  .strictObject({
    ...objectHeaderShape,
    kind: z
      .literal("Catalog")
      .meta({ description: "Metadata kind; always Catalog." }),
    // Мітка виду — дискримінатор поліморфних пар і ідентифікатор об'єкта в
    // контракті прав; призначається раз, тож перейменування її не змінює.
    kindLabel: physicalNameSchema.optional().meta({
      description:
        "Physical kind label of the object. Assigned once at creation and never changed, so a rename keeps it.",
    }),

    // Роль, а не ім'я, позначає системний довідник: платформний шар (провізія,
    // поточний користувач, авторство) знаходить «Користувачів» за нею, а
    // функції прав — «Ролі» й «Призначення ролей» свого рівня, тож
    // перейменування довідника їх не ламає.
    role: catalogRoleNameSchema.optional().meta({
      description:
        "System role of the catalog: users marks the users catalog that the platform layer provisions and references (at most one per project, unscoped); rightsRoles and roleAssignments mark the custom roles and role assignments catalogs of a rights level, the level being the catalog's own scope (at most one per role and level); languages marks the catalog of data languages (unscoped, at most one per project, a code of the form language[-Script][-REGION]); personalVariants marks the catalog of personal interface documents (unscoped, no code, rows are visible to their author only; only header keys, kindLabel, role, scope none and standardAttributeOverrides are allowed).",
    }),

    numerator: metadataRefSchema.optional().meta({
      description: "Shared numerator of the code; excludes numbering.",
    }),
    numbering: z
      .union([numberingSettingsSchema, z.literal(false)])
      .optional()
      .meta({
        description: "Own numerator settings of the code; false means no code.",
      }),
    descriptionLength: z.number().int().nonnegative().default(150).meta({
      description:
        "Length of the description attribute; 0 means the catalog has no description.",
    }),
    // Без `.default(true)`: типове залежить від ролі й `storage`, і явне `true`
    // там мусить відрізнятися від пропущеного. Ефективне рахує реєстр видів.
    descriptionRequired: z.boolean().optional().meta({
      description:
        "Whether a command must give a non-blank description. Default: true, unless another field of the role of the catalog already names the record: the file name (storage), the user (membership), the subject and the role (roleAssignments). Set false when code composes the description: a beforeWrite hook (check the result in fillCheck) or a SQL handler (refuse an empty result in the handler, it runs after fillCheck). No effect with descriptionLength 0. The rule is of commands, not of the database: a row written by direct SQL may have an empty description.",
    }),
    hierarchyType: z
      .enum(["None", "FoldersAndItems", "ItemsOnly"])
      .default("None")
      .meta({
        description:
          "Hierarchy mode: none, folders and items, or items nested under items.",
      }),
    owners: z.array(metadataRefSchema).default([]).meta({
      description: "Objects that own items of this catalog (subordination).",
    }),
    mainPresentation: z
      .enum(["Code", "Description"])
      .default(DEFAULT_MAIN_PRESENTATION)
      .meta({
        description:
          "Which standard attribute represents an item in lists and references. In a catalog with storage Description has no effect: a row is named by its file name, also when it has a description.",
      }),
    predefinedItems: z
      .array(
        z.strictObject({
          // Як у attributeSchema: обов'язковість id і physicalName дає стадія 2.
          id: metadataIdSchema.optional(),
          name: objectNameSchema.meta({
            description: "Logical name of the predefined item.",
          }),
          // Мітка — значення `predefined_name` рядка; як мітка значення
          // перерахування, призначається раз і не змінюється при перейменуванні.
          physicalName: physicalNameSchema.optional().meta({
            description:
              "Physical label of the item stored in predefined_name. Assigned once at creation and never changed, so a rename keeps it.",
          }),
          description: localizedStringSchema.optional().meta({
            description: "Description of the predefined item.",
          }),
        })
      )
      .default([])
      .meta({
        description:
          "Items that exist in every deployment and are referenced by name.",
      }),

    // Авторство посилається на «Користувачі», тож без довідника з роллю users
    // компілятор його відхиляє (`users.catalog-missing`).
    trackAuthor: z.boolean().default(false).meta({
      description:
        "Adds the standard createdBy and updatedBy attributes referencing the users catalog; requires a catalog with role users.",
    }),

    // Учасник тенанта — довідник застосунку з власними реквізитами, а не
    // таблиця платформи (спека користувачів §8): прапорець лише називає
    // реквізит-посилання на «Користувачі», решту виводить компілятор.
    membership: z
      .strictObject({
        user: elementNameSchema.meta({
          description:
            "Logical name of the scalar Ref attribute to the users catalog; nullable for an invited member without an account.",
        }),
      })
      .optional()
      .meta({
        description:
          "Marks a scoped catalog as the membership of its scope kind: one member per user and scope value, a generated member lookup and an optional generated scope set function.",
      }),

    publicRead: publicReadSchema,
    customActions: customActionsSchema,
    events: objectEventsSchema,
    basedOn: basedOnSchema,
    access: accessSchema.optional(),
    ownership: ownershipSchema.optional().meta({
      description:
        "Owners of a row: users or members the own extent of a grant opens the row to.",
    }),
    containerBinding: containerBindingSchema.optional().meta({
      description:
        "Attribute that binds a row to its rights container (the catalog flagged rightsContainer) or to an object that is itself bound: a chain of bindings.",
    }),
    rightsContainer: z.boolean().optional().meta({
      description:
        "Marks the catalog as a rights container: objects bind to its rows with containerBinding, and a grant on the container covers them.",
    }),

    storage: storageSchema.optional(),

    standardAttributeOverrides: standardAttributeOverridesSchema,

    attributes: z
      .array(catalogAttributeSchema)
      .default([])
      .meta({ description: "Custom attributes of the catalog." }),
    tabularSections: z
      .array(tabularSectionSchema)
      .default([])
      .meta({ description: "Tabular sections of the catalog." }),
    indexes: compositeIndexesSchema.meta({
      description: "Composite indexes over the catalog attributes.",
    }),
    search: searchSchema.optional(),
    saveMode: saveModeSchema.optional(),
    presentation: presentationSchema.optional(),
  })
  .superRefine((catalog, ctx) => {
    if (catalog.numerator !== undefined && catalog.numbering !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "A catalog sets either numerator or numbering, not both",
        path: ["numbering"],
        params: { rule: "numbering.exclusive" satisfies SchemaRule },
      })
    }
    // Група має лише стандартні реквізити, а роль і членство вимагають
    // значень, яких група не має: обов'язкових колонок ролі й користувача.
    if (catalog.hierarchyType === "FoldersAndItems") {
      for (const name of ["role", "membership"] as const) {
        if (catalog[name] === undefined) continue
        ctx.addIssue({
          code: "custom",
          message: `A catalog with folders cannot set ${name}`,
          // Поле-конфлікт у шляху: діагностика бере його як `field`.
          path: [name],
          params: { rule: "catalog.folders-incompatible" satisfies SchemaRule },
        })
      }
    }
    if (catalog.storage === undefined) return
    // Файл — рядок довідника, який пише лише тригер вкладення; роль, членство,
    // контейнер прав, предвизначені елементи й група ієрархії мають власну
    // механіку запису. Корінь виду скоупу тут не видно (вид — у проєкті):
    // його відхиляє стадія цілісності компілятора тим самим кодом.
    const conflicts = [
      catalog.role !== undefined && "role",
      catalog.membership !== undefined && "membership",
      catalog.rightsContainer === true && "rightsContainer",
      // `storage_headroom` судить право без рядка (`rowFreeGrants`), а він
      // пропускає гранти за контейнером: файл під контейнерним грантом
      // отримав би відмову вже після завантаження байтів
      catalog.containerBinding !== undefined && "containerBinding",
      catalog.predefinedItems.length > 0 && "predefinedItems",
      catalog.hierarchyType === "FoldersAndItems" && "hierarchyType",
      // Файл створює завантаження, а не форма: заповнювати нічого.
      catalog.basedOn !== undefined && "basedOn",
    ].filter((name): name is string => name !== false)
    for (const name of conflicts) {
      ctx.addIssue({
        code: "custom",
        message: `A catalog with storage cannot set ${name}`,
        // Поле-конфлікт у шляху: діагностика бере його як `field`.
        path: [name],
        params: { rule: "storage.incompatible" satisfies SchemaRule },
      })
    }
  })

export type Catalog = z.infer<typeof catalogSchema>
