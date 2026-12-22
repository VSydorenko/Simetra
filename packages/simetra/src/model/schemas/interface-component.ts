import { z } from "zod"
import { elementNameSchema } from "./identity"
import { metadataRefSchema } from "./metadata-ref"
import { objectHeaderShape } from "./object-header"
import { jsonScalarSchema, refineValueType, valueTypeShape } from "./value-type"

/**
 * Параметр компонента (спека UI-1 §5.1): тип із профілю T0 — скалярні типи й
 * одиночний `Ref`. Масив, поліморфна пара й міжскоуповий `Ref` не входять до
 * форми, тож строга схема відкидає їх як невідомий ключ. Типове значення —
 * лише скаляр JSON (Б2, ADR-0174: новий код не спирається на
 * `defaultValueSchema`, тож виразів заповнення бази тут немає); його тип
 * перевіряє той самий `refineValueType`, що й `defaultValue` реквізиту, а
 * `null` — «без значення», тож типу не перевіряє.
 */
export const interfaceComponentParameterSchema = z
  .strictObject({
    ...z
      .object(valueTypeShape)
      .omit({ array: true, allowedTypes: true, crossScope: true }).shape,
    required: z.boolean().default(false).meta({
      description: "Whether the element that uses the component must pass it.",
    }),
    defaultValue: jsonScalarSchema.optional().meta({
      description:
        "Default value of the parameter: a JSON scalar of the parameter type, or null.",
    }),
  })
  .superRefine(({ defaultValue, ...value }, ctx) =>
    refineValueType(
      defaultValue === null ? value : { ...value, defaultValue },
      ctx
    )
  )

/**
 * Запит читання компонента: `keyAttribute` — реквізит-посилання об'єкта, у
 * який хост підставляє ключ поточного запису.
 */
export const interfaceComponentReadQuerySchema = z.strictObject({
  object: metadataRefSchema.meta({ description: "Object the query reads." }),
  keyAttribute: elementNameSchema.meta({
    description:
      "Logical name of the reference attribute of the object that receives the key of the current record.",
  }),
})

/**
 * Компонент інтерфейсу — вид без сховища (спека UI-1 §5.1): таблиці, PG-схеми,
 * скоупу й фізичного імені немає.
 */
export const interfaceComponentSchema = z.strictObject({
  ...z.object(objectHeaderShape).omit({
    schema: true,
    scope: true,
    physicalName: true,
    // Опис цих видів не читає ніхто: розділ каталогу й кодоген його не беруть.
    description: true,
  }).shape,
  kind: z
    .literal("InterfaceComponent")
    .meta({ description: "Metadata kind; always InterfaceComponent." }),
  offerToUser: z.boolean().optional().meta({
    description:
      "Whether the component is a widget of the element catalog of the form (default false).",
  }),
  parameters: z
    .record(elementNameSchema, interfaceComponentParameterSchema)
    .optional()
    .meta({
      description: "Parameters of the component, keyed by parameter name.",
    }),
  readQueries: z.array(interfaceComponentReadQuerySchema).optional().meta({
    description:
      "Read queries of the component, each with a place for the key of the current record.",
  }),
})

export type InterfaceComponent = z.infer<typeof interfaceComponentSchema>
export type InterfaceComponentParameter = z.infer<
  typeof interfaceComponentParameterSchema
>
