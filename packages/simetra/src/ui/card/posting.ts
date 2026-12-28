import { createElement, Fragment, type ReactElement } from "react"
import type { DataWriter } from "simetra/data"
import type { CanAnswer } from "simetra/data/react"
import {
  RECORD_KEY_TAKEN,
  postAction,
  shortageKeyAttributes,
  standardAttribute,
  type CatalogEntry,
} from "simetra/model"
import {
  applicationReason,
  consequenceText,
  refusalPlaces,
  refusalReasons,
  resolveText,
  type FormState,
  type MessageKey,
  type NewRecordWriter,
} from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { RefView, type RowScope } from "../fields"
import { useTextOptions, useTexts } from "../messages"
import { useOperationRight } from "../operation-right"
import { RefusalText } from "../refusal"
import { markingPorts } from "./mark-deletion"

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
 * Why the document cannot be posted and why its fields are closed: what the
 * buttons and the fields do not say. The states stand at the name of the record.
 */
export function PostingNote(props: {
  draft: FormState
  rights: PostingRights
}): ReactElement | null {
  const { draft, rights } = props
  const { message } = useTexts()
  if (draft.postBlocked === "deletion-marked")
    return createElement(
      "span",
      { "data-hint": "post-blocked" },
      message("outcome.deletionMarked")
    )
  return draft.posted !== true || rights.closed === undefined
    ? null
    : createElement(
        "span",
        { "data-hint": "posted-closed" },
        message(rights.closed)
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

/** Текст відмови — платформний, а не застосунку: речення може стати замість нього. */
const isPlatformText = (
  said: ReturnType<typeof consequenceText>,
  options: ReturnType<typeof useTextOptions>
): boolean =>
  resolveText(said.key, options, said.params) ===
  resolveText(said.key, { locale: options.locale })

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
    // Причина словами застосунку теж лишається: вона каже, що робити.
    alone:
      applicationReason(error, options) === undefined &&
      said.key === "outcome.rejected" &&
      isPlatformText(said, options),
  }
}

/**
 * Which record stands in the way of the posting: the register and the fields of
 * its key by their titles, without values and without the document that holds the
 * key — the user may have no right to see it. `undefined` — another refusal, or
 * a register this client does not know.
 */
export function useRecordKeyTaken(
  error: FormState["error"]
): { detail: ReactElement; alone: boolean } | undefined {
  const { message, title } = useTexts()
  const options = useTextOptions()
  const { registerByRef } = useCatalogIndex()
  if (
    error === undefined ||
    !("reason" in error) ||
    error.reason !== RECORD_KEY_TAKEN ||
    !("object" in error) ||
    error.object === undefined
  )
    return undefined
  const { kind, name } = error.object
  const register = registerByRef.get(`${kind}.${name}`)
  if (register === undefined) return undefined
  const path = `catalog.${kind}.${name}`
  const said = consequenceText(error)
  return {
    detail: createElement(
      "span",
      { "data-record-key": `${kind}.${name}` },
      message("posting.recordKeyTaken"),
      `: ${(error.attributes ?? [])
        .map((field) =>
          title(
            `${path}.${field}`,
            register.movements?.columns.find((c) => c.name === field)?.title,
            field
          )
        )
        .join(", ")} (${title(path, register.title, name)}). `,
      message("posting.recordKeyTakenFix")
    ),
    // Доля `unknown` важливіша за причину: її текст лишається.
    alone: said.key === "outcome.constraint" && isPlatformText(said, options),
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

/**
 * The refusal as it is told where no field or section is named: «Fill in this
 * field» would say nothing there, so the text of the code stands instead.
 */
export const toldWithoutPlace = <
  E extends Parameters<typeof consequenceText>[0],
>(
  refusal: E
): E =>
  consequenceText(refusal).key !== "outcome.fillIn"
    ? refusal
    : refusal.code === "command.constraint"
      ? { ...refusal, kind: undefined }
      : { ...refusal, reason: undefined }

function Reason(props: {
  object: string
  entry: CatalogEntry
  refusal: NonNullable<FormState["error"]>
}): ReactElement {
  const { object, entry, refusal } = props
  const place = useRefusalPlace(object, entry, refusal)
  return createElement(
    "span",
    { "data-refusal-reason": "" },
    place === undefined ? null : `${place}: `,
    createElement(RefusalText, {
      error: place === undefined ? toldWithoutPlace(refusal) : refusal,
      object: entry,
    })
  )
}

/** The reasons of a refusal in words, each on its line after the name of its place. */
export const RefusalReasons = (props: {
  object: string
  entry: CatalogEntry
  refusal: NonNullable<FormState["error"]>
}): ReactElement =>
  createElement(
    Fragment,
    null,
    refusalReasons(props.refusal).map((refusal, index) =>
      createElement(
        Fragment,
        { key: index },
        index === 0 ? null : createElement("br"),
        createElement(Reason, { ...props, refusal })
      )
    )
  )
