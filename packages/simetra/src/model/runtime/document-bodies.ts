import { z } from "zod"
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
const LIST_COLUMNS_MAX = 200

const listVariantBodySchema = z.strictObject({
  kind: z.literal("listVariant"),
  format: z.literal(1),
  /**
   * Id реквізитів у порядку показу. Рядок, а не UUID: стандартний реквізит має
   * складений id. Чи є такий у каталозі, судить читач: його може знати новіша
   * збірка.
   */
  columns: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(LIST_COLUMNS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "A column is named once.",
    }),
})

/** Body of a list variant document: the columns a person chose for a list. */
export type ListVariantBody = z.infer<typeof listVariantBodySchema>

/** Strict body schemas by document kind, then by format version. */
export type DocumentBodySchemas = Readonly<
  Record<string, Readonly<Record<number, z.ZodType>>>
>

/** The body schemas of the platform. */
export const DOCUMENT_BODY_SCHEMAS = {
  defaultVariant: { 1: defaultVariantBodySchema },
  listVariant: { 1: listVariantBodySchema },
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
 * empty when the body itself is not an object.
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
