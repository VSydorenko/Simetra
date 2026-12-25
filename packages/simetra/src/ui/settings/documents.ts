import type { CardSnapshot, DataError, RowView } from "simetra/data"
import {
  encodeAttributeValue,
  judgeDocumentBody,
  sameFieldValue,
  standardElementId,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type CommandError,
  type DocumentBody,
  type DocumentBodySchemas,
  type DocumentKind,
  type Filter,
  type OrderBy,
} from "simetra/model"

/*
 * Правила порту особистих документів без React (спека налаштувань інтерфейсу
 * §5.7): де документи лежать, які рядки належать переліку, що показує
 * відкритий документ і як судиться тіло. Стану тут немає.
 */

/** Де застосунок тримає особисті документи: об'єкт і його реквізити. */
export interface DocumentFields {
  readonly object: string
  readonly name: CatalogEntryAttribute
  readonly kind: string
  readonly target: string
  readonly body: CatalogEntryAttribute
  readonly mark: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** `undefined` — the application has no object for personal documents. */
export function documentFields(
  catalog: CatalogIndex
): DocumentFields | undefined {
  const entry = [...catalog.byId.values()].find(
    (e) => e.role === "personalVariants"
  )
  if (entry === undefined) return undefined
  // За id, а не за іменем: ім'я реквізиту залежить від стилю проєкту.
  const standard = (logicalName: string) => {
    const id = standardElementId(entry.id, { logicalName })
    const attribute = entry.attributes.find((a) => a.id === id)
    if (attribute === undefined)
      throw new Error(
        `The object of personal documents has no standard attribute "${logicalName}" in the client catalog. ` +
          "The compiler derives every attribute of this object from its role. " +
          "Generate the client catalog again with the installed version of simetra. (ui.settings-attribute-missing)"
      )
    return attribute
  }
  return {
    object: `${entry.kind}.${entry.name}`,
    name: standard("description"),
    kind: standard("documentKind").name,
    target: standard("target").name,
    body: standard("body"),
    mark: standard("deletionMark").name,
    createdAt: standard("createdAt").name,
    updatedAt: standard("updatedAt").name,
  }
}

/** A row version with its epoch: a number alone is comparable to nothing. */
export interface VersionPair {
  readonly version: number
  readonly versionEpoch?: string
}

/**
 * The state of a document an action is based on. Take it from the document or
 * the list as it is, keep it together with what the person sees, and give it to
 * the action; the action answers with the next one.
 */
export interface SettingsDocumentBase extends VersionPair {
  /** Whether the person saw the body: without it the body cannot be saved. */
  readonly bodySeen: boolean
}

/** The base handed out together with a body: the only one `save` takes. */
export interface SettingsBodyBase extends SettingsDocumentBase {
  readonly bodySeen: true
}

type ValueRow = Exclude<RowView, { state: "removed" | "hidden" }>

export const versionPairOf = (row: VersionPair): VersionPair => ({
  version: row.version,
  ...(row.versionEpoch === undefined ? {} : { versionEpoch: row.versionEpoch }),
})

/** What the list of the documents of one kind and target reads. */
export function documentsQuery(
  fields: DocumentFields,
  kind: string,
  target: string
): { readonly where: Filter; readonly orderBy: OrderBy } {
  return {
    where: {
      and: [
        { attribute: fields.kind, op: "eq", value: kind },
        { attribute: fields.target, op: "eq", value: target },
        { attribute: fields.mark, op: "eq", value: false },
      ],
    },
    orderBy: [{ attribute: fields.updatedAt, direction: "desc" }],
  }
}

/** Whether the row is a document of this kind and target that is not deleted. */
export function isDocumentOf(
  row: RowView,
  fields: DocumentFields,
  kind: string,
  target: string
): row is ValueRow {
  return (
    row.state !== "removed" &&
    row.state !== "hidden" &&
    row.values[fields.kind] === kind &&
    row.values[fields.target] === target &&
    row.values[fields.mark] !== true
  )
}

/** One document of a list, without its body. */
export interface DocumentItem {
  readonly id: string
  readonly name: string
  readonly base: SettingsDocumentBase
}

/** The documents among the rows of the view. */
// Складу вигляду порт не довіряє: рядок із власною нерозв'язаною відмовою
// ядро лишає на місці, хоч фільтр його вже не приймає.
export function documentItems(
  rows: readonly RowView[],
  fields: DocumentFields,
  kind: string,
  target: string
): readonly DocumentItem[] {
  return rows.flatMap((row) =>
    isDocumentOf(row, fields, kind, target)
      ? [
          {
            id: row.key,
            name: nameOf(row, fields),
            base: { ...versionPairOf(row), bodySeen: false },
          },
        ]
      : []
  )
}

export const nameOf = (row: ValueRow, fields: DocumentFields): string => {
  const name = row.values[fields.name.name]
  return typeof name === "string" ? name : ""
}

/** The error of a read or of an action, as `RefusalText` takes it. */
export type SettingsError = CommandError | DataError

/** Ця збірка вже не сумісна із сервером: читати й писати нічого. */
export const STALE_CLIENT: CommandError = { code: "command.stale-client" }

/**
 * An opened document, one form per `state`:
 *
 * - `reading` — the body is not read yet, or an older one is being read again
 *   (also after an own action): keep the edits of the person in your own state;
 * - `ready` — the name, the body (read only, frozen) and the base of both;
 * - `unreadable` — the body cannot be shown: `format-unknown` — a newer version
 *   of the application wrote it, reloading the page helps; `damaged` — it does
 *   not. Such a document can be renamed and deleted, never saved over;
 * - `absent` — there is no such document for this person, or it was deleted;
 * - `failed` — the read failed; without `retry` only reloading the page helps.
 */
export type SettingsDocument<K extends DocumentKind = DocumentKind> =
  | { readonly state: "reading" }
  | {
      readonly state: "ready"
      readonly name: string
      readonly body: DocumentBody<K>
      readonly base: SettingsBodyBase
    }
  | {
      readonly state: "unreadable"
      readonly name: string
      readonly reason: "format-unknown" | "damaged"
      readonly base: SettingsDocumentBase
    }
  | { readonly state: "absent" }
  | {
      readonly state: "failed"
      readonly error: SettingsError
      readonly retry: (() => void) | undefined
    }

const READING = { state: "reading" } as const
const ABSENT = { state: "absent" } as const

/**
 * Whether the body the card holds was read with the version it shows.
 * `needs-refresh` — саме так: ядро відповідає ним лише після перевірки, що
 * поле прочитане й не старе.
 */
export function bodyIsRead(
  card: Pick<CardSnapshot, "fieldWritable">,
  fields: DocumentFields
): boolean {
  const answer = card.fieldWritable(fields.body.name)
  return answer === "ok" || answer === "needs-refresh"
}

/** What the card of a document shows. */
export function openedDocument<K extends DocumentKind>(
  card: Pick<CardSnapshot, "row" | "status" | "error" | "fieldWritable">,
  fields: DocumentFields,
  kind: K,
  schemas: DocumentBodySchemas,
  retry: () => void
): SettingsDocument<K> {
  const { row, status } = card
  if (status === "purged") return ABSENT
  if (row?.state === "removed") return ABSENT
  if (row === undefined && status === "ready") return ABSENT
  if (row !== undefined && row.state !== "hidden") {
    if (row.values[fields.mark] === true) return ABSENT
    if (bodyIsRead(card, fields)) {
      const body = row.values[fields.body.name]
      const name = nameOf(row, fields)
      const pair = versionPairOf(row)
      const verdict = judgeDocumentBody(body, schemas)
      if (verdict.ok && (body as { kind: unknown }).kind === kind)
        return {
          state: "ready",
          name,
          body: body as DocumentBody<K>,
          base: { ...pair, bodySeen: true },
        }
      return {
        state: "unreadable",
        name,
        reason:
          !verdict.ok && verdict.reason === "format-unknown"
            ? "format-unknown"
            : "damaged",
        base: { ...pair, bodySeen: false },
      }
    }
  }
  if (status === "error" && card.error !== undefined)
    return { state: "failed", error: card.error, retry }
  // Без рядка ця відповідь означає лише «ядра ще немає».
  if (
    row !== undefined &&
    card.fieldWritable(fields.body.name) === "stale-client"
  )
    return { state: "failed", error: STALE_CLIENT, retry: undefined }
  return READING
}

/**
 * Judges a body before it is sent: the same codec, size limit and schemas, in
 * the same order, as the server, so the refusal is the same. `body` of the
 * answer is a copy the caller cannot change any more.
 */
export function judgeBody(
  attribute: CatalogEntryAttribute,
  body: unknown,
  schemas: DocumentBodySchemas
): { readonly body: unknown } | { readonly error: CommandError } {
  const encoded = encodeAttributeValue(
    attribute,
    body,
    attribute.name,
    "attribute",
    { maxBytes: true }
  )
  if ("error" in encoded)
    return { error: { ...encoded.error, fate: "not_applied" } }
  const verdict = judgeDocumentBody(encoded.value, schemas)
  if (verdict.ok) return { body: encoded.value }
  return {
    error: {
      code: "command.invalid",
      path: attribute.name,
      pathKind: "attribute",
      reason: verdict.reason,
      // Порожнє місце — саме тіло не об'єкт: шлях `path` уже все сказав.
      ...(verdict.detail === "" ? {} : { detail: verdict.detail }),
      fate: "not_applied",
    },
  }
}

/**
 * What the row under the key of a create means when an attempt of unknown fate
 * may have written it: `same` — it is the document as it was sent; the fields
 * to update — it is an earlier attempt, and the later input wins; `taken` — it
 * is another or a deleted document, or somebody has written it since.
 */
export function foundDocument(
  row: RowView,
  fields: DocumentFields,
  sent: {
    readonly kind: string
    readonly target: string
    readonly values: Readonly<Record<string, unknown>>
  }
): "same" | "taken" | Readonly<Record<string, unknown>> {
  if (!isDocumentOf(row, fields, sent.kind, sent.target)) return "taken"
  const changed = [fields.name, fields.body].filter(
    (field) =>
      !sameFieldValue(field, row.values[field.name], sent.values[field.name])
  )
  if (changed.length === 0) return "same"
  // Рядок, якого після створення хтось торкався, — уже не лише наша спроба:
  // оновлення поверх нього стерло б чужий запис.
  if (row.values[fields.createdAt] !== row.values[fields.updatedAt])
    return "taken"
  return Object.fromEntries(
    changed.map(({ name }) => [name, sent.values[name]])
  )
}
