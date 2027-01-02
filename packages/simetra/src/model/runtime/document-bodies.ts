import { z } from "zod"
import { CONDITION_KINDS } from "./condition-kinds"
import { REPORT_FIELD_CHARS, REPORT_TITLE_MAX } from "./report"
import { reportVariantBodySchema } from "./report-variant"

/**
 * Реєстр схем тіла особистого документа: «вид документа → версія формату →
 * строга схема». Він у T0, бо сервер судить ним тіло на записі, а клієнт —
 * читає; новий вид таблиці не міняє, тож переліку видів у базі немає.
 */

const defaultVariantBodySchema = z.strictObject({
  kind: z.literal("defaultVariant"),
  format: z.literal(1),
  /** Id варіанта людини чи розробника, який типовий для цілі. */
  variant: z.string().min(1),
})

/** Body of a default variant document: which variant opens for the target. */
export type DefaultVariantBody = z.infer<typeof defaultVariantBodySchema>

/** Скільки колонок тримає один вибір: межа від хибного запису, а не від людини. */
const COLUMNS_MAX = 200

/** Скільки табличних частин тримає вибір картки: межа така сама. */
const SECTIONS_MAX = 200

/** The narrowest column a person may set, px. */
export const COLUMN_WIDTH_MIN = 60

/** The widest column a person may set, px. */
export const COLUMN_WIDTH_MAX = 2000

/**
 * Id реквізиту чи табличної частини. Рядок, а не UUID: стандартний елемент має
 * складений id. Чи є такий у каталозі, судить читач: його може знати новіша
 * збірка.
 */
const elementKeySchema = z.string().min(1).max(200)

/** Колонка — ще й шлях за посиланнями: id його кроків через `/`. */
const columnKeySchema = z.string().min(1).max(REPORT_FIELD_CHARS)

/** Id у порядку показу. */
const orderOf = (key: z.ZodString) =>
  z
    .array(key)
    .max(COLUMNS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "A column is named once.",
    })

const columnsOf = (key: z.ZodString) => orderOf(key).min(1)

/** Щось за id колонки; порожнього не пишуть. */
const byColumn = <T extends z.ZodType>(
  key: z.ZodString,
  value: T,
  what: string
) =>
  z.record(key, value).refine(
    (named) => {
      const count = Object.keys(named).length
      return count > 0 && count <= COLUMNS_MAX
    },
    { message: `${what} name from 1 to ${COLUMNS_MAX} columns.` }
  )

const widthsOf = (key: z.ZodString) =>
  byColumn(
    key,
    z.number().int().min(COLUMN_WIDTH_MIN).max(COLUMN_WIDTH_MAX),
    "Widths"
  )

/** Вигляд таблиці. `false` — людина вимкнула, немає поля — не чіпала. */
const lookSchema = z
  .strictObject({
    stripes: z.boolean().optional(),
    lines: z.boolean().optional(),
    pinned: z.boolean().optional(),
    dense: z.boolean().optional(),
  })
  .refine((look) => Object.keys(look).length > 0, {
    message: "A look names what is turned on or off.",
  })

/** Вибір людини для однієї таблиці; поля незалежні, кожне може бути саме. */
const tableChoiceSchema = z.strictObject({
  columns: columnsOf(columnKeySchema).optional(),
  widths: widthsOf(columnKeySchema).optional(),
  look: lookSchema.optional(),
})

/**
 * What a person chose for one table: the ids of the shown columns in their
 * order, the width in px by the id of a column, and the look. A missing field —
 * the person has not changed it.
 */
export type TableChoice = z.infer<typeof tableChoiceSchema>

/**
 * Назва, яку людина дала полю. Суддя лише відмовляє, а не виправляє: тіло
 * лишається таким, яке надіслано.
 */
const fieldTitleSchema = z
  .string()
  .min(1)
  .max(REPORT_TITLE_MAX)
  .refine(
    (title) => title === title.trim() && !/[\n\r\u2028\u2029]/.test(title),
    {
      message: "A title is one line without spaces at its ends.",
    }
  )

/**
 * Поля відбору над списком. Порожній `fields` — теж вибір: людина прибрала
 * всі. Вид, якого реквізит уже не має, тіла не псує: про це судить читач.
 */
const screenSchema = z
  .strictObject({
    fields: orderOf(columnKeySchema).optional(),
    kinds: byColumn(
      columnKeySchema,
      z.enum(CONDITION_KINDS),
      "Kinds"
    ).optional(),
    titles: byColumn(columnKeySchema, fieldTitleSchema, "Titles").optional(),
  })
  .refine(
    ({ fields, kinds, titles }) =>
      fields !== undefined || kinds !== undefined || titles !== undefined,
    { message: "The fields over a list name their order, kinds or titles." }
  )

/**
 * What a person chose for the filter fields over a list: the ids of the shown
 * ones in their order, an empty list — none; the kind of condition and the title
 * by the id of a field. A missing part — the person has not changed it.
 */
export type ScreenChoice = z.infer<typeof screenSchema>

/**
 * Той самий вибір до появи вигляду й шляхів. Незмінний і лише читається: такі
 * тіла вже лежать у базі.
 */
const tableChoiceSchemaBefore = z.strictObject({
  columns: columnsOf(elementKeySchema).optional(),
  widths: widthsOf(elementKeySchema).optional(),
})

// Порожній вибір — це його відсутність: документ знімають, а не пишуть порожнім.
const choosesSomething = [
  ({ columns, widths, look }: TableChoice) =>
    columns !== undefined || widths !== undefined || look !== undefined,
  { message: "A choice names columns, widths or a look." },
] as const

/** Лише читається: пишемо формат 4. */
const listVariantBodySchema1 = z.strictObject({
  kind: z.literal("listVariant"),
  format: z.literal(1),
  columns: columnsOf(elementKeySchema),
})

/** Лише читається: пишемо формат 4. */
const listVariantBodySchema2 = z
  .strictObject({
    kind: z.literal("listVariant"),
    format: z.literal(2),
    ...tableChoiceSchemaBefore.shape,
  })
  .refine(...choosesSomething)

/** Лише читається: пишемо формат 4. */
const listVariantBodySchema3 = z
  .strictObject({
    kind: z.literal("listVariant"),
    format: z.literal(3),
    ...tableChoiceSchema.shape,
  })
  .refine(...choosesSomething)

const listVariantBodySchema4 = z
  .strictObject({
    kind: z.literal("listVariant"),
    format: z.literal(4),
    ...tableChoiceSchema.shape,
    screen: screenSchema.optional(),
  })
  .refine(
    (choice) => choice.screen !== undefined || choosesSomething[0](choice),
    {
      message:
        "A choice names columns, widths, a look or the fields over the list.",
    }
  )

const sectionsOf = <T extends z.ZodType>(choice: T) =>
  z.record(elementKeySchema, choice).refine(
    (sections) => {
      const count = Object.keys(sections).length
      return count > 0 && count <= SECTIONS_MAX
    },
    { message: `A choice names from 1 to ${SECTIONS_MAX} tabular sections.` }
  )

/** Лише читається: пишемо формат 2. */
const cardVariantBodySchema1 = z.strictObject({
  kind: z.literal("cardVariant"),
  format: z.literal(1),
  sections: sectionsOf(tableChoiceSchemaBefore.refine(...choosesSomething)),
})

/**
 * Вибір для таблиць картки за id табличної частини. Один документ на картку:
 * відкрита картка читає його раз, скільки б таблиць не мала.
 */
const cardVariantBodySchema2 = z.strictObject({
  kind: z.literal("cardVariant"),
  format: z.literal(2),
  sections: sectionsOf(tableChoiceSchema.refine(...choosesSomething)),
})

/** Body of a list variant document: what a person chose for a list. */
export type ListVariantBody = DocumentBody<"listVariant">

/** Strict body schemas by document kind, then by format version. */
export type DocumentBodySchemas = Readonly<
  Record<string, Readonly<Record<number, z.ZodType>>>
>

/** The body schemas of the platform. */
export const DOCUMENT_BODY_SCHEMAS = {
  cardVariant: { 1: cardVariantBodySchema1, 2: cardVariantBodySchema2 },
  defaultVariant: { 1: defaultVariantBodySchema },
  listVariant: {
    1: listVariantBodySchema1,
    2: listVariantBodySchema2,
    3: listVariantBodySchema3,
    4: listVariantBodySchema4,
  },
  reportVariant: { 1: reportVariantBodySchema },
} satisfies DocumentBodySchemas

/** A document kind the platform has a body schema for. */
export type DocumentKind = keyof typeof DOCUMENT_BODY_SCHEMAS

type AnyBody = {
  [I in DocumentKind]: z.infer<
    (typeof DOCUMENT_BODY_SCHEMAS)[I][keyof (typeof DOCUMENT_BODY_SCHEMAS)[I]]
  >
}[DocumentKind]

/** The body of a document of kind `K`, in any format the registry has. */
// `Extract`, а не доступ за ключем: тіло виду, ще не відомого правилам, і так
// мусить бути одним із тіл реєстру.
export type DocumentBody<K extends DocumentKind = DocumentKind> = Extract<
  AnyBody,
  { kind: K }
>

/** Why a document body is refused. */
export type DocumentBodyRefusal = "body-shape" | "format-unknown"

/**
 * The verdict on a document body. `detail` is the dot path inside the body,
 * empty when the body itself is not an object or names nothing it is for.
 */
export type DocumentBodyVerdict =
  { ok: true } | { ok: false; reason: DocumentBodyRefusal; detail: string }

const refuse = (
  reason: DocumentBodyRefusal,
  detail: string
): DocumentBodyVerdict => ({ ok: false, reason, detail })

/**
 * Judges a document body against the schema of its `kind` and `format`.
 * An unknown kind or field or type is `body-shape`; a known kind with a format
 * the registry does not have is `format-unknown`.
 */
export function judgeDocumentBody(
  body: unknown,
  registry: DocumentBodySchemas = DOCUMENT_BODY_SCHEMAS
): DocumentBodyVerdict {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return refuse("body-shape", "")
  }
  const { kind, format } = body as { kind?: unknown; format?: unknown }
  // `hasOwn`: вид приходить від клієнта, і `constructor` — не вид реєстру.
  if (typeof kind !== "string" || !Object.hasOwn(registry, kind)) {
    return refuse("body-shape", "kind")
  }
  if (typeof format !== "number" || !Number.isInteger(format) || format < 1) {
    return refuse("body-shape", "format")
  }
  const formats = registry[kind]!
  // Версію судимо раніше за поля: тіло новішої версії має чужі поля законно.
  if (!Object.hasOwn(formats, format)) {
    return refuse("format-unknown", "format")
  }
  const parsed = formats[format]!.safeParse(body)
  if (parsed.success) return { ok: true }
  const issue = parsed.error.issues[0]!
  // Зайвий ключ zod приписує об'єкту; шлях має назвати сам ключ.
  const path =
    issue.code === "unrecognized_keys"
      ? [...issue.path, issue.keys[0]!]
      : issue.path
  return refuse("body-shape", path.map(String).join("."))
}
