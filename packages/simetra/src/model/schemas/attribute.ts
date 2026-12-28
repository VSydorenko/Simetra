import { z } from "zod"
import { localizedStringSchema } from "./localized-string"
import type { SchemaRule } from "./rules"
import {
  elementNameSchema,
  metadataIdSchema,
  physicalNameSchema,
} from "./identity"
import {
  NUMERIC_TYPES,
  defaultValueSchema,
  refineUnique,
  refineUniqueWithin,
  refineValueChecks,
  refineValueType,
  refuseRichText,
  valueTypeShape,
} from "./value-type"

/**
 * Поле значення: реквізит, вимір чи ресурс регістра. Унікальність імен у
 * масиві й стиль написання імені перевіряють пізніші стадії — схема лише
 * описує форму.
 */
const fieldShape = {
  id: metadataIdSchema.optional(),
  name: elementNameSchema,
  physicalName: physicalNameSchema.optional(),
  title: localizedStringSchema.optional().meta({
    description: "Human-readable title of the attribute.",
  }),
  description: localizedStringSchema.optional().meta({
    description: "Description of the attribute.",
  }),
  ...valueTypeShape,
  required: z
    .boolean()
    .default(false)
    .meta({ description: "Whether a value is mandatory (NOT NULL)." }),
  indexed: z
    .boolean()
    .default(false)
    .meta({ description: "Whether the attribute is indexed." }),
  unique: z
    .union([z.boolean(), z.literal("ignoreCase")])
    .default(false)
    .meta({
      description:
        'Whether values must be unique; "ignoreCase" compares a scalar String or Text value case-insensitively.',
    }),
  defaultValue: defaultValueSchema
    .optional()
    .meta({ description: "Default value of the attribute." }),
  nonNegative: z.literal(true).optional().meta({
    description:
      "Value must be zero or greater (CHECK); scalar Integer, SmallInt, BigInt or Numeric; excludes positive.",
  }),
  positive: z.literal(true).optional().meta({
    description:
      "Value must be greater than zero (CHECK); scalar Integer, SmallInt, BigInt or Numeric; excludes nonNegative.",
  }),
  minValue: z.union([z.number(), z.string()]).optional().meta({
    description:
      "Lower bound of the value (CHECK): a number or a decimal-fraction string within the type's range; numeric types only.",
  }),
  maxValue: z.union([z.number(), z.string()]).optional().meta({
    description:
      "Upper bound of the value (CHECK): a number or a decimal-fraction string within the type's range; must not be below minValue; numeric types only.",
  }),
  pattern: z.string().min(1).optional().meta({
    description:
      "Regular expression the value must match (CHECK); valid for both JavaScript (u flag) and Postgres, so no named groups, \\p{...}, \\k<...>, \\b, \\B, \\x, \\u{...} or (?flags) groups; scalar String or Text only.",
  }),
  minLength: z.number().int().positive().optional().meta({
    description:
      "Minimum number of characters (CHECK); scalar String or Text only.",
  }),
}

/** Реквізит: поле значення, яке може бути персональним. */
const attributeShape = {
  ...fieldShape,
  personalData: z.literal(true).optional().meta({
    description:
      "Marks the attribute as personal data: anonymization sets its columns to NULL, so it cannot be required.",
  }),
  load: z.enum(["eager", "lazy"]).optional().meta({
    description:
      'Whether list reads omit the attribute ("lazy"; a card read returns it); default lazy for Bytes and RichText of the header, eager otherwise. Not allowed on a polymorphic Ref, a tabular section attribute, a register attribute or a rights carrier.',
  }),
  maxBytes: z.int().positive().optional().meta({
    description:
      "Most UTF-8 bytes of the JSON wire value a command may write; Text, Json, RichText, Bytes or an array only (the whole array counts). Default 1 MiB for Json, RichText and Bytes, 64 KiB for Text and arrays. Not allowed on an attribute of a register that posting writes.",
  }),
  choice: z
    .record(elementNameSchema, elementNameSchema)
    .refine((pairs) => Object.keys(pairs).length > 0, {
      message: "choice needs at least one pair; remove an empty choice",
    })
    .optional()
    .meta({
      description:
        "Narrows the choice of a single Ref: { attribute of the target: own attribute }, only targets where the two are equal are offered. The own attribute of a tabular section attribute is one of the same row, otherwise one of the header; an empty own value sets no condition. Both attributes are single Refs to the same object. Not allowed on a register attribute.",
    }),
}

/** One condition of `choice`: the target attribute equals the own one. */
export interface ChoiceCondition {
  /** Logical name of the attribute of the target object. */
  attribute: string
  /** Logical name of the own attribute that gives the value. */
  from: string
  /** `from` of a tabular section attribute is in the header, not in the row. */
  header?: true
}

/**
 * The conditions of `choice` with the place of each own attribute. `row` —
 * names of the attributes declared in the tabular section; omit it for a
 * header attribute. A name in both places is the one of the row.
 */
// Єдине місце правила «рядок перед шапкою»: його читають індекс посилань,
// перевірки й каталог. Лише оголошені імена рядка: стандартний `parent` рядка
// затулив би `parent` шапки.
export function choiceConditions(
  choice: Readonly<Record<string, string>> | undefined,
  row?: ReadonlySet<string>
): ChoiceCondition[] {
  return Object.entries(choice ?? {}).map(([attribute, from]) => ({
    attribute,
    from,
    ...(row === undefined || row.has(from) ? {} : { header: true as const }),
  }))
}

/**
 * `filledByCode` (спека UI-1 §5.1) мають реквізити шапки й табличної частини:
 * поле чи колонку форма вимагає для обох. Типові значення не записуються в
 * розібраний реквізит, щоб не зсунути знімки наявних об'єктів. Регістр і
 * прийнята таблиця ключа не мають — строга схема його відкидає.
 */
const filledByCodeShape = {
  filledByCode: z.boolean().optional().meta({
    description:
      "Whether a command, a hook or the form code fills a required attribute (default false); true lifts the demand to have a field in the form, or a column in the table of its tabular section.",
  }),
}

/**
 * Ознаки подання реквізиту шапки (спека UI-1 §5.1): лише у видів з фактом
 * `presentation`. `offerToUser` реквізит ТЧ не має: каталог елементів форми
 * пропонує лише реквізити шапки.
 */
export const presentationFlagsShape = {
  offerToUser: z.boolean().optional().meta({
    description:
      "Whether the attribute is offered in the element catalog of the form (default true); false also removes the related list of a reference attribute.",
  }),
  ...filledByCodeShape,
}

/**
 * Типові `maxBytes` (`docs/architecture/server-command.md` «Межі входу»): `Json`, `RichText` і `Bytes` несуть документи й
 * файли, `Text` і масиви — довгий текст; більше — лише явним `maxBytes`, щоб
 * важке значення не проходило мовчки крізь бюджет відповіді.
 */
const MAX_BYTES_DEFAULTS = {
  Json: 1024 * 1024,
  Bytes: 1024 * 1024,
  RichText: 1024 * 1024,
  Text: 64 * 1024,
} as const
const ARRAY_MAX_BYTES = 64 * 1024

/**
 * The effective `maxBytes` of a value type: the explicit one or the default
 * of its type; `undefined` for a type without a byte limit.
 */
export function effectiveMaxBytes(value: {
  type: string
  array?: boolean
  maxBytes?: number
}): number | undefined {
  if (value.maxBytes !== undefined) return value.maxBytes
  if (value.array === true) return ARRAY_MAX_BYTES
  return Object.hasOwn(MAX_BYTES_DEFAULTS, value.type)
    ? MAX_BYTES_DEFAULTS[value.type as keyof typeof MAX_BYTES_DEFAULTS]
    : undefined
}

/**
 * `maxBytes` — лише там, де значення росте без межі типу: `String` має
 * `length`, решта скалярів — сталий розмір, тож межа в байтах їм нічого б
 * не дала й лише ввела б в оману.
 */
function refineMaxBytes(
  value: { type: string; array?: boolean; maxBytes?: number },
  ctx: z.RefinementCtx
): void {
  if (value.maxBytes === undefined) return
  if (value.array === true || Object.hasOwn(MAX_BYTES_DEFAULTS, value.type)) {
    return
  }
  ctx.addIssue({
    code: "custom",
    message: "maxBytes applies only to Text, Json, RichText, Bytes or an array",
    path: ["maxBytes"],
    params: { rule: "type.max-bytes-type" satisfies SchemaRule },
  })
}

/**
 * Знеособлення ставить колонку в `NULL`, тож обов'язковий персональний
 * реквізит зробив би його неможливим — відхиляємо на схемі.
 */
function refinePersonalData(
  value: { personalData?: true; required: boolean },
  ctx: z.RefinementCtx
): void {
  if (value.personalData === true && value.required) {
    ctx.addIssue({
      code: "custom",
      message: "A personalData attribute cannot be required",
      path: ["personalData"],
      params: { rule: "attribute.personal-data-required" satisfies SchemaRule },
    })
  }
}

/**
 * Поліморфна пара лінивою не буває: фасад звіряє обидві колонки пари
 * разом, а списочний рядок без однієї з них — напівпосилання.
 */
function refineLoad(
  value: { load?: "eager" | "lazy"; allowedTypes?: unknown },
  ctx: z.RefinementCtx
): void {
  if (value.load === "lazy" && value.allowedTypes !== undefined) {
    ctx.addIssue({
      code: "custom",
      message: "A polymorphic Ref cannot be lazy",
      path: ["load"],
      params: { rule: "attribute.lazy-not-allowed" satisfies SchemaRule },
    })
  }
}

/**
 * Умова порівнює ключі одного об'єкта, а перелік вибору має лише одиночне
 * посилання. Вид цілі й обидва реквізити пари судить стадія 4: схема бачить
 * один файл.
 */
function refineChoice(
  value: { choice?: unknown; type: string; ref?: unknown; array?: boolean },
  ctx: z.RefinementCtx
): void {
  if (value.choice === undefined) return
  if (value.type === "Ref" && value.ref !== undefined && value.array !== true) {
    return
  }
  ctx.addIssue({
    code: "custom",
    message: "choice applies only to a single Ref",
    path: ["choice"],
    params: { rule: "choice.attribute-type" satisfies SchemaRule },
  })
}

const plainAttribute = z.strictObject(attributeShape)

/**
 * Перевірки, спільні для кожної схеми реквізиту: одна функція, щоб правило,
 * додане одному місцю реквізиту, не минуло решти.
 */
function refineAttribute(
  value: z.infer<typeof plainAttribute>,
  ctx: z.RefinementCtx
): void {
  refineValueType(value, ctx)
  refineUnique(value, ctx)
  refineValueChecks(value, ctx)
  refinePersonalData(value, ctx)
  refineLoad(value, ctx)
  refineMaxBytes(value, ctx)
  refineChoice(value, ctx)
}

export const attributeSchema = plainAttribute.superRefine(refineAttribute)

/**
 * Реквізит табличної частини: лише в рядків є що підсумувати на екрані. Окрема
 * схема, щоб строга форма реквізиту шапки й регістра відкинула `total` сама.
 */
export const sectionAttributeSchema = z
  .strictObject({
    ...attributeShape,
    ...filledByCodeShape,
    total: z.literal(true).optional().meta({
      description:
        "Shows the sum of the column under the lines of the tabular section; scalar Integer, SmallInt, BigInt or Numeric.",
    }),
  })
  .superRefine((value, ctx) => {
    refineAttribute(value, ctx)
    if (
      value.total === undefined ||
      (value.array !== true && NUMERIC_TYPES.includes(value.type))
    ) {
      return
    }
    ctx.addIssue({
      code: "custom",
      message:
        "total applies only to a scalar Integer, SmallInt, BigInt or Numeric",
      path: ["total"],
      params: { rule: "attribute.total-type" satisfies SchemaRule },
    })
  })

/**
 * Власний реквізит довідника: лише тут має сенс `uniqueWithin` (власник і
 * батько — стандартні реквізити довідника). Місце за налаштуваннями довідника
 * (є власники, є ієрархія) перевіряє стадія 4.
 */
export const catalogAttributeSchema = z
  .strictObject({
    ...attributeShape,
    ...presentationFlagsShape,
    uniqueWithin: z.enum(["owner", "parent"]).optional().meta({
      description:
        "Narrows uniqueness to the owner or the parent of the object (needs unique; own attributes of an object whose kind has that standard attribute).",
    }),
  })
  .superRefine((value, ctx) => {
    refineAttribute(value, ctx)
    refineUniqueWithin(value, ctx)
  })

/**
 * Реквізит шапки документа: форма реквізиту з ознаками подання. Окрема схема,
 * бо `attributeSchema` обслуговує й регістри.
 */
export const documentAttributeSchema = z
  .strictObject({ ...attributeShape, ...presentationFlagsShape })
  .superRefine(refineAttribute)

/**
 * Вимір регістра чи ресурс регістра відомостей: форма реквізиту без
 * `personalData`. Персональне в розрізі обліку — посилання на довідник, і
 * знеособлюється рядок довідника, а не ключ чи значення запису регістра;
 * строга схема відкидає поле як невідомий ключ.
 */
export const registerFieldSchema = z
  .strictObject(fieldShape)
  .superRefine((value, ctx) => {
    refineValueType(value, ctx)
    refineUnique(value, ctx)
    refineValueChecks(value, ctx)
    refuseRichText(value, ctx)
  })

export type Attribute = z.infer<typeof attributeSchema>
export type DocumentAttribute = z.infer<typeof documentAttributeSchema>
export type CatalogAttribute = z.infer<typeof catalogAttributeSchema>

/**
 * `maxBytes` обмежує вхід команди, а рядки регістра накопичення й підлеглого
 * регістра відомостей пише лише проведення: поле нічого б не робило, а
 * споживач чекав би ефекту.
 */
export function refuseMaxBytes(
  attributes: readonly { maxBytes?: number | undefined }[],
  ctx: z.RefinementCtx,
  path: readonly string[] = []
): void {
  attributes.forEach((attribute, index) => {
    if (attribute.maxBytes === undefined) return
    ctx.addIssue({
      code: "custom",
      message:
        "An attribute of a register that posting writes cannot set maxBytes: no command input carries its value",
      path: [...path, index, "maxBytes"],
      params: { rule: "attribute.max-bytes-not-allowed" satisfies SchemaRule },
    })
  })
}

/**
 * Реквізити регістра не задають `load` і `choice`, бо ті нічого б не робили, а
 * споживач чекав би ефекту: рядок регістра завжди читається повністю, а картки,
 * де значення вибирають, у регістра немає. Чи дозволено `maxBytes`, залежить від
 * того, хто пише регістр ({@link refuseMaxBytes}).
 */
export const registerAttributesSchema = z
  .array(attributeSchema)
  .superRefine((attributes, ctx) => {
    attributes.forEach((attribute, index) => {
      refuseRichText(attribute, ctx, [index, "type"])
      if (attribute.load !== undefined) {
        ctx.addIssue({
          code: "custom",
          message:
            "A register attribute cannot set load: a register row is always read whole",
          path: [index, "load"],
          params: { rule: "attribute.load-not-allowed" satisfies SchemaRule },
        })
      }
      if (attribute.choice !== undefined) {
        ctx.addIssue({
          code: "custom",
          message:
            "A register attribute cannot set choice: no form chooses its value",
          path: [index, "choice"],
          params: { rule: "attribute.choice-not-allowed" satisfies SchemaRule },
        })
      }
    })
  })
