import { createElement, Fragment, type ReactElement } from "react"
import type { DataWriter } from "simetra/data"
import type { CanAnswer } from "simetra/data/react"
import {
  postAction,
  shortageKeyAttributes,
  standardAttribute,
  type CatalogEntry,
} from "simetra/model"
import {
  consequenceText,
  refusalPlaces,
  resolveText,
  type FormState,
  type MessageKey,
  type NewRecordWriter,
} from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { RefView, type RowScope } from "../fields"
import { useTextOptions, useTexts } from "../messages"
import { useOperationRight } from "../operation-right"
import { flagsOf } from "../record-flags"
import { markingPorts, markOf } from "./mark-deletion"

const POSTED = postAction.transition!.column

/** The object has the action «Post». */
export const canBePosted = (entry: CatalogEntry): boolean =>
  entry.operationFacts?.post !== undefined

/** The rights of a change of a posted document (ADR-0216), in the order they are asked. */
const CHANGE_RIGHTS = [
  ["update", "posting.closedUpdate"],
  ["unpost", "posting.closedUnpost"],
  ["post", "posting.closedPost"],
] as const satisfies readonly (readonly [string, MessageKey])[]

/** What the rights of the user say about the posting of one document. */
export interface PostingRights {
  readonly post: CanAnswer
  readonly unpost: CanAnswer
  /** Why the fields of the document are closed while it is posted. */
  readonly closed: MessageKey | undefined
}

/** The rights in the scope of the row; only for an object with posting. */
export function usePostingRights(
  entry: CatalogEntry,
  rowScope: RowScope | null | undefined
): PostingRights {
  const scope = rowScope?.value
  const answers = {
    update: useOperationRight(entry, "update", scope),
    unpost: useOperationRight(entry, "unpost", scope),
    post: useOperationRight(entry, "post", scope),
  }
  // Відмова важить більше за очікування: чекати вже нічого.
  const denied = CHANGE_RIGHTS.find(([right]) => answers[right] === "denied")
  const waits = Object.values(answers).includes("awaiting-snapshot")
  return {
    post: answers.post,
    unpost: answers.unpost,
    closed: denied?.[1] ?? (waits ? "state.checkingRights" : undefined),
  }
}

/**
 * The names of the standard attributes of the posting in this project. By the
 * id, not by the name: the naming style of the project changes the name.
 */
export function postingColumns(entry: CatalogEntry) {
  const named = (logicalName: string) => standardAttribute(entry, logicalName)
  const { header } = postAction.effects
  return {
    posted: named(POSTED)?.name ?? POSTED,
    /** The moment of the posting, when the object has a column for it. */
    at: (Array.isArray(header) ? header : [])
      .map(named)
      .find((attribute) => attribute?.type === "DateTime"),
  }
}

/**
 * How both cards write a saved row, and a new document posts itself: the one
 * place that hands the content of a form over to `perform`, lines included.
 */
export function postingPorts(
  writer: Pick<DataWriter, "perform">,
  entry: CatalogEntry
): Pick<NewRecordWriter, "update" | "posting" | "marking"> {
  const object = `${entry.kind}.${entry.name}`
  return {
    update: (key, content, base) =>
      writer.perform(object, "update", { key, ...base }, content),
    ...markingPorts(writer, entry),
    ...(canBePosted(entry)
      ? {
          posting: {
            ...postingColumns(entry),
            create: (key, content) =>
              writer.perform(object, "post", { new: true, key }, content),
            post: (key, content, base) =>
              writer.perform(object, "post", { key, ...base }, content),
            unpost: (key, base) =>
              writer.perform(object, "unpost", { key, ...base }),
          },
        }
      : {}),
  }
}

/**
 * The state of the record in words, for any object: marked for deletion,
 * published, an invalid user. A marked document says in the same line why it
 * cannot be posted: its button is disabled. `posting` — the line «Posted» with
 * its moment stands beside, so the word is not repeated.
 */
export function StateNote(props: {
  entry: CatalogEntry
  draft: FormState
  posting: boolean
}): ReactElement | null {
  const { entry, draft, posting } = props
  const { message } = useTexts()
  const shown = draft.shown?.values
  const mark = markOf(entry)
  const { posted } = postingColumns(entry)
  return createElement(
    Fragment,
    null,
    mark !== undefined && shown?.[mark.name] === true
      ? createElement(
          "span",
          { "data-hint": "deletion-marked" },
          message(
            draft.postBlocked === "deletion-marked"
              ? "outcome.deletionMarked"
              : "state.deletionMarked"
          )
        )
      : null,
    flagsOf(entry)
      .filter(({ name }) => shown?.[name] === true)
      .filter(({ name }) => !(posting && name === posted))
      .map(({ name, word }) =>
        createElement("span", { key: name, "data-flag": name }, message(word))
      )
  )
}

/** «Posted» with the moment, why the fields are closed and why «Post» is. */
export function PostingNote(props: {
  entry: CatalogEntry
  draft: FormState
  rights: PostingRights
}): ReactElement | null {
  const { entry, draft, rights } = props
  const { message } = useTexts()
  if (draft.posted !== true) return null
  const { at } = postingColumns(entry)
  const moment = at && draft.shown?.values[at.name]
  return createElement(
    Fragment,
    null,
    createElement(
      "span",
      { "data-hint": "posted" },
      message("posting.posted"),
      at === undefined || moment === undefined || moment === null
        ? null
        : createElement(
            Fragment,
            null,
            " ",
            createElement(RefView, { attribute: at, value: moment })
          )
    ),
    rights.closed === undefined
      ? null
      : createElement(
          "span",
          { "data-hint": "posted-closed" },
          message(rights.closed)
        )
  )
}

/** Why a refusal of a phase around the write left the document as it was. */
export function refusalLead(
  error: FormState["error"],
  draft: FormState
): MessageKey | undefined {
  if (
    error === undefined ||
    !("operation" in error) ||
    error.fate !== "not_applied"
  )
    return undefined
  // Позначка вмісту не несе: скасування проведення відмовило всій дії.
  if (draft.action === "mark" && error.operation === "unpost")
    return "posting.notMarked"
  if (!draft.carried) return undefined
  if (error.operation === "post") return "posting.notReposted"
  return error.operation === "unpost" ? "posting.notReopened" : undefined
}

/**
 * What is missing, then where: every dimension of the shortage, the register
 * and the resource by their titles, in one sentence. The refusal carries no
 * numbers (ADR-0154), and a shortage this client does not know is not in it at
 * all. `alone` — the sentence says more than the platform's text of the
 * refusal, so it stands instead of it; a text of the application stays.
 */
export function useShortage(
  error: FormState["error"],
  rowScope: RowScope | null | undefined
): { detail: ReactElement; alone: boolean } | undefined {
  const { message, title } = useTexts()
  const options = useTextOptions()
  const { registerByRef } = useCatalogIndex()
  const shortage =
    error !== undefined && "shortage" in error ? error.shortage : undefined
  if (error === undefined || shortage === undefined) return undefined
  const { register: ref, resource, key } = shortage
  const register = registerByRef.get(`${ref.kind}.${ref.name}`)
  if (register === undefined) return undefined
  const path = `catalog.${ref.kind}.${ref.name}`
  const field = register.fields.find(({ name }) => name === resource)
  const said = consequenceText(error)
  const detail = createElement(
    "span",
    { "data-shortage": `${ref.kind}.${ref.name}` },
    message("posting.shortage"),
    ...(shortageKeyAttributes(register) ?? []).map((attribute, index) =>
      createElement(
        "span",
        { key: attribute.name, "data-shortage-key": attribute.name },
        `${index === 0 ? ":" : ","} ${title(`${path}.${attribute.name}`, attribute.title, attribute.name)} — `,
        createElement(RefView, {
          attribute,
          value: key[attribute.name],
          rowScope,
        })
      )
    ),
    ` (${title(path, register.title, ref.name)}, ${title(
      `${path}.${resource}`,
      field?.title,
      resource
    )}).`
  )
  return {
    detail,
    // Доля `unknown` чи `applied` важливіша за нестачу: її текст лишається.
    alone:
      said.key === "outcome.rejected" &&
      resolveText(said.key, options, said.params) ===
        resolveText(said.key, { locale: options.locale }),
  }
}

/**
 * Whether what the user enters is closed because the document is posted: one
 * rule for the fields of the header and for the lines. A change without one of
 * the three rights will be refused, so the card says it before the input; what
 * is entered already (`held`) stays in its editor.
 */
export const closedByPosting = (
  { posted }: Pick<FormState, "posted">,
  rights: PostingRights | undefined,
  held: boolean
): boolean => posted === true && rights?.closed !== undefined && !held

/**
 * The places a refusal names, in words: a field of the header, or the section,
 * the line and the field of it. `undefined` — it names none the user knows.
 */
export function useRefusalPlace(
  object: string,
  entry: CatalogEntry,
  error: FormState["error"]
): string | undefined {
  const { message, title } = useTexts()
  const words = refusalPlaces(error, entry).flatMap((place) => {
    const section = entry.tabularSections.find((s) => s.name === place.section)
    const path =
      section === undefined
        ? `catalog.${object}`
        : `catalog.${object}.${section.name}`
    const attribute = (section ?? entry).attributes.find(
      (a) => a.name === place.field
    )
    const field =
      attribute === undefined
        ? []
        : [title(`${path}.${attribute.name}`, attribute.title, attribute.name)]
    if (section === undefined) return field
    return [
      [
        title(path, section.title, section.name),
        // Номер рядка в шляху — від нуля, людина лічить від одного.
        ...(place.line === undefined
          ? []
          : [`${message("lines.line")} ${place.line + 1}`]),
        ...field,
      ].join(", "),
    ]
  })
  return words.length === 0 ? undefined : words.join("; ")
}
