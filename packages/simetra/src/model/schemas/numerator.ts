import { z } from "zod"
import { objectHeaderShape } from "./object-header"
import type { SchemaRule } from "./rules"

/** Числовий номер вміщається в `bigint` лічильника: не більше 18 цифр. */
export const NUMBER_MAX_LENGTH = 18

/** Число з довжиною до цього значення — колонка `integer`, далі — `bigint`. */
export const NUMBER_INTEGER_LENGTH = 9

export const NUMBER_TYPES = ["String", "Number"] as const
export const NUMBER_PERIODICITIES = [
  "None",
  "Year",
  "Quarter",
  "Month",
  "Day",
] as const

export type NumberType = (typeof NUMBER_TYPES)[number]
export type NumberPeriodicity = (typeof NUMBER_PERIODICITIES)[number]

/** Розв'язані налаштування нумератора — те, що читають тип колонки й контракт. */
export interface NumberingSettings {
  type: NumberType
  length: number
  periodicity: NumberPeriodicity
  unique: boolean
  autonumber: boolean
}

/**
 * Типові значення неявного власного нумератора кожного виду
 * (`docs/architecture/numbering.md` «Нумератор і призначення»).
 */
export const NUMBERING_DEFAULTS = {
  Document: {
    type: "String",
    length: 11,
    periodicity: "Year",
    unique: true,
    autonumber: true,
  },
  Catalog: {
    type: "String",
    length: 9,
    periodicity: "None",
    unique: true,
    autonumber: true,
  },
  Numerator: {
    type: "String",
    length: 11,
    periodicity: "Year",
    unique: true,
    autonumber: true,
  },
} as const satisfies Record<string, NumberingSettings>

const numberTypeSchema = z.enum(NUMBER_TYPES).meta({
  description: "Value type of the number.",
})
const numberLengthSchema = z
  .number()
  .int()
  .positive()
  .meta({
    description: `Length of the string or digits; at most ${NUMBER_MAX_LENGTH} for Number.`,
  })
const numberPeriodicitySchema = z.enum(NUMBER_PERIODICITIES).meta({
  description: "Period after which numbering restarts.",
})
const uniqueSchema = z.boolean().meta({
  description: "Whether the number is unique in the numerator.",
})
const autonumberSchema = z.boolean().meta({
  description: "Whether an empty number is assigned automatically.",
})

/**
 * Число, що не вміщається в `bigint` лічильника, відхиляє схема: правило
 * спільне для власних налаштувань і виду `Numerator`.
 */
function checkNumberLength(
  value: { numberType?: NumberType; numberLength?: number },
  ctx: z.RefinementCtx
): void {
  if (
    value.numberType === "Number" &&
    value.numberLength !== undefined &&
    value.numberLength > NUMBER_MAX_LENGTH
  ) {
    ctx.addIssue({
      code: "custom",
      message: `A Number numberLength is at most ${NUMBER_MAX_LENGTH}`,
      path: ["numberLength"],
      params: { rule: "numbering.number-length" satisfies SchemaRule },
    })
  }
}

/**
 * Налаштування неявного власного нумератора об'єкта. Без значень за
 * замовчуванням у схемі: типові значення залежать від виду об'єкта й живуть у
 * факті `numbering` реєстру видів.
 */
export const numberingSettingsSchema = z
  .strictObject({
    numberType: numberTypeSchema.optional(),
    numberLength: numberLengthSchema.optional(),
    numberPeriodicity: numberPeriodicitySchema.optional(),
    unique: uniqueSchema.optional(),
    autonumber: autonumberSchema.optional(),
  })
  .superRefine(checkNumberLength)
  .meta({
    description:
      "Own numerator settings; absent values take the kind defaults.",
  })

export type NumberingSettingsInput = z.infer<typeof numberingSettingsSchema>

/** Нумератор: спільне налаштування нумерації для кількох документів чи довідників. */
export const numeratorSchema = z
  .strictObject({
    ...z.object(objectHeaderShape).omit({
      schema: true,
      scope: true,
      physicalName: true,
      title: true,
      description: true,
    }).shape,
    kind: z
      .literal("Numerator")
      .meta({ description: "Metadata kind; always Numerator." }),
    numberType: numberTypeSchema.default(NUMBERING_DEFAULTS.Numerator.type),
    numberLength: numberLengthSchema.default(
      NUMBERING_DEFAULTS.Numerator.length
    ),
    numberPeriodicity: numberPeriodicitySchema.default(
      NUMBERING_DEFAULTS.Numerator.periodicity
    ),
    unique: uniqueSchema.default(NUMBERING_DEFAULTS.Numerator.unique),
    autonumber: autonumberSchema.default(
      NUMBERING_DEFAULTS.Numerator.autonumber
    ),
  })
  .superRefine(checkNumberLength)

export type Numerator = z.infer<typeof numeratorSchema>
