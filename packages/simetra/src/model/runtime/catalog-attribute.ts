import { z } from "zod"
import { elementIdSchema } from "../schemas/element-id"
import { enumToneSchema } from "../schemas/enumeration"
import { localizedStringSchema } from "../schemas/localized-string"
import { metadataRefSchema } from "../schemas/metadata-ref"
import { EMPTY_VALUES, LOGICAL_TYPES } from "../schemas/value-type"

// Окремо від решти каталогу: опис реквізиту несе й поле звіту, а розділ звітів
// каталог імпортує сам.

/**
 * Base types a bound parameter is cast to. Без `character`: `$n::character`
 * — це `char(1)`, який мовчки обрізав би значення.
 */
export const CAST_TYPES = [
  "text",
  "uuid",
  "boolean",
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "real",
  "double precision",
  "date",
  "timestamp with time zone",
  "timestamp without time zone",
  "time without time zone",
  "interval",
  "character varying",
  "bytea",
  "json",
  "jsonb",
] as const

// Тип приведення потрапляє в SQL без лапок, тож форма закрита: базовий тип
// з переліку, можливо масив.
const CAST_TYPE = new RegExp(`^(?:${CAST_TYPES.join("|")})(?:\\[\\])?$`)

export const castTypeSchema = z.string().regex(CAST_TYPE)

/**
 * An attribute of the shared catalog part: what both the runtime catalog and
 * the client catalog know about it (`docs/architecture/client-data.md` «Клієнтський каталог»).
 */
export const catalogEntryAttributeSchema = z.strictObject({
  /**
   * The id of the model element behind the attribute: the UUID of a declared
   * attribute, or `standardElementId` of the object for a standard one.
   * Absent on a service attribute (`service`) and on a column of a standard
   * tabular section: the interface does not address them. A register measure
   * carries the id of its resource.
   */
  id: elementIdSchema.optional(),
  name: z.string(),
  /** Заголовок з метаданих, усі мови як є; без нього споживач показує `name`. */
  title: localizedStringSchema.optional(),
  column: z.string(),
  type: z.enum([...LOGICAL_TYPES, "Raw"]),
  array: z.literal(true).optional(),
  required: z.boolean(),
  /**
   * Колонка NOT NULL (факт фізики, не «обов'язкова при вставці»): `required`
   * цього не каже, бо колонка з DEFAULT не обов'язкова, але NULL не вміщає.
   * Є лише коли істина — тим самим ключем рядка, що й `generated`.
   */
  notNull: z.literal(true).optional(),
  /**
   * An attribute of a document that posting requires, in the header or in a
   * line: a draft may lack it, so `required` does not say it.
   */
  requiredOnPost: z.literal(true).optional(),
  /**
   * An attribute of a catalog with folders that an item requires and a folder
   * never has: a command that creates an item must give it, yet the column is
   * nullable, so `required` does not say it.
   */
  requiredForItem: z.literal(true).optional(),
  /**
   * An attribute of a catalog with folders that an item cannot keep empty, also
   * when it has a default: what `notNull` says of a column, which here is
   * nullable because a folder has no value.
   */
  notNullForItem: z.literal(true).optional(),
  /**
   * The bounds of a number, as the metadata declares them: an input tells the
   * person before the save. The barrier is the CHECK of the column. Only on
   * attributes of objects: a measure of a register has none.
   */
  positive: z.literal(true).optional(),
  nonNegative: z.literal(true).optional(),
  minValue: z.union([z.number(), z.string()]).optional(),
  maxValue: z.union([z.number(), z.string()]).optional(),
  /**
   * A numeric attribute of a tabular section whose sum the screen shows under
   * the lines. Only a mark for the screen: the server neither reads the mark
   * nor counts the sum.
   */
  total: z.literal(true).optional(),
  /** The system gives the value when the field is left empty: a number of a record. */
  autonumber: z.literal(true).optional(),
  /**
   * The date of a document: a command may omit it on create (now), or give a
   * calendar day `YYYY-MM-DD` instead of a moment, and the system chooses the
   * time within that day.
   */
  autotime: z.literal(true).optional(),
  maxLength: z.int().min(1).optional(),
  precision: z.int().min(1).optional(),
  scale: z.int().min(0).optional(),
  insert: z.boolean(),
  update: z.boolean(),
  generated: z.literal(true).optional(),
  /**
   * Значення змінюється без підвищення версії рядка: копія носія прав чи
   * генерована з неї колонка. Частковий маркер `known` несе його поточним.
   */
  copy: z.literal(true).optional(),
  /**
   * A service attribute, not one for a person: the scope carrier or a rights
   * copy (`copy`). The compiler decides; the interface only reads the mark.
   */
  service: z.literal(true).optional(),
  /**
   * A numeric code or number of a record: a person reads its digits as a name,
   * so they are shown without digit groups.
   */
  identifier: z.literal(true).optional(),
  /**
   * Значення `Ref` на перерахування: логічне ім'я, мітка бази й назва для
   * людини. Мітку бази інтерфейс не показує. `tone` — тон крапки біля назви.
   */
  enumValues: z
    .array(
      z.strictObject({
        name: z.string(),
        label: z.string(),
        title: localizedStringSchema.optional(),
        tone: enumToneSchema.optional(),
      })
    )
    .optional(),
  pair: z
    .strictObject({
      typeColumn: z.string(),
      targets: z.array(
        z.strictObject({ object: metadataRefSchema, label: z.string() })
      ),
    })
    .optional(),
  /**
   * Ціль одноцільового `Ref` на об'єкт: id об'єкта моделі й ім'я FK, за яким
   * читання приєднує ціль (`include`). Стандартне посилання шапки (власник,
   * батько, автор, учасник) — теж `Ref` із `ref`; без FK воно лишається `UUID`.
   * Перерахування, масив і пара FK не мають, тож і `ref` теж. `crossScope` — свідомо міжскоупове посилання:
   * вибір цілі не звужує її скоупом рядка; ключ є лише коли істина.
   */
  ref: z
    .strictObject({
      object: z.string(),
      constraint: z.string(),
      crossScope: z.literal(true).optional(),
    })
    .optional(),
  /**
   * The conditions of `choice` of a single Ref: a target is offered when its
   * `attribute` equals the own `from`; an empty own value sets no condition.
   * `header` — `from` of a tabular section attribute is in the header, not in
   * the row. Present only when there is a condition.
   */
  choice: z
    .array(
      z.strictObject({
        attribute: z.string(),
        from: z.string(),
        header: z.literal(true).optional(),
      })
    )
    .min(1)
    .optional(),
  /** Лише ефективно лінивий реквізит шапки: списочне читання його не віддає. */
  load: z.literal("lazy").optional(),
  /**
   * The effective byte limit of a command input value (`docs/architecture/server-command.md` «Межі входу»):
   * UTF-8 bytes of its JSON wire form; Text, Json, Bytes and arrays only.
   */
  maxBytes: z.int().positive().optional(),
  /**
   * Початкове значення з метаданих для форми створення: скаляр чи `empty`.
   * Заповнення `fill` (`now`, `today`, `newUuid`) тут немає: його рахує база
   * на вставці, клієнт не підміняє її годинник.
   */
  defaultValue: z
    .union([
      z.string(),
      z.number(),
      z.boolean(),
      z.strictObject({
        empty: z.literal(EMPTY_VALUES),
      }),
    ])
    .optional(),
})

/** A runtime attribute: the shared part plus the database types of T3. */
export const runtimeAttributeSchema = catalogEntryAttributeSchema.extend({
  /**
   * Опис з метаданих, усі мови як є. Лише в рантаймі — для каталогу
   * інструментів агента (`docs/architecture/metadata-pipeline.md` «Каталог
   * рантайму»); `title` — у спільній частині.
   */
  description: localizedStringSchema.optional(),
  /** Лише для `type` і декодування; у SQL не йде. */
  pgType: z.string(),
  castType: castTypeSchema,
  /**
   * Нормалізована колонка поля пошуку (спека П2 §5, «Поля пошуку»):
   * `startsWith` читає за нею індекс. До клієнта не переходить.
   */
  search: z.string().optional(),
  /**
   * A SQL handler assigns a column of the attribute before the row is stored, so
   * the server does not refuse an empty value of it on `create` and `update`:
   * the value the handler gives is known only to the database. Only for an
   * attribute whose empty value the database refuses (NOT NULL, a CHECK, the
   * kernel of posting): with no such guard (`blankIsEmpty`) the server judges
   * the input, or an empty value the handler leaves would be stored. Only in
   * the runtime catalog.
   */
  filledByHandler: z.literal(true).optional(),
  /**
   * The column has a default of the database that `defaultValue` does not carry
   * (`fill`: `now`, `today`, `newUuid`), so an attribute the input of `create`
   * does not name is not empty in the stored row. Only in the runtime catalog.
   */
  filledByDefault: z.literal(true).optional(),
  /**
   * A text of whitespace only is empty in this standard attribute: a setting of
   * the object asks for a value a person can read. No constraint of the
   * database holds it. Only in the runtime catalog: the form leaves the verdict
   * to the server.
   */
  blankIsEmpty: z.literal(true).optional(),
})

/** A base cast type; `castTypeSchema` also accepts its array form. */
export type BaseCastType = (typeof CAST_TYPES)[number]
export type CatalogEntryAttribute = z.infer<typeof catalogEntryAttributeSchema>
export type RuntimeAttribute = z.infer<typeof runtimeAttributeSchema>
