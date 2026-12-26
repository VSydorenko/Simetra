import { createElement, Fragment, type ReactElement } from "react"
import { useCan, type CanAnswer } from "simetra/data/react"
import {
  markDeletionAction,
  postAction,
  shortageKeyAttributes,
  standardAttribute,
  type CatalogEntry,
  type CommandError,
} from "simetra/model"
import type { FormState, MessageKey } from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { RefView, type RowScope } from "../fields"
import { useTexts } from "../messages"

const POSTED = postAction.transition!.column
const MARKED = markDeletionAction.transition!.column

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
  object: string,
  rowScope: RowScope | null | undefined
): PostingRights {
  const options = rowScope ? { scope: rowScope.value } : {}
  const answers = {
    update: useCan("update", object, options),
    unpost: useCan("unpost", object, options),
    post: useCan("post", object, options),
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
    marked: named(MARKED)?.name,
    /** The moment of the posting, when the object has a column for it. */
    at: (Array.isArray(header) ? header : [])
      .map(named)
      .find((attribute) => attribute?.type === "DateTime"),
  }
}

/**
 * «Marked for deletion» of any object. A document says why it cannot be posted
 * in the same line: its button is disabled.
 */
export function MarkNote(props: {
  entry: CatalogEntry
  draft: FormState
}): ReactElement | null {
  const { entry, draft } = props
  const { message } = useTexts()
  const mark = standardAttribute(entry, MARKED)
  if (mark === undefined || draft.shown?.values[mark.name] !== true) return null
  return createElement(
    "span",
    { "data-hint": "deletion-marked" },
    message(
      draft.postBlocked === "deletion-marked"
        ? "outcome.deletionMarked"
        : "state.deletionMarked"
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
    error.fate !== "not_applied" ||
    !draft.carried
  )
    return undefined
  if (error.operation === "post") return "posting.notReposted"
  return error.operation === "unpost" ? "posting.notReopened" : undefined
}

/**
 * What is missing and where: the resource and the register by their titles and
 * every dimension of the shortage. The refusal carries no numbers (ADR-0154),
 * and a shortage this client does not know is not in it at all.
 */
export function ShortageDetail(props: {
  shortage: NonNullable<CommandError["shortage"]>
  rowScope: RowScope | null | undefined
}): ReactElement | null {
  const { register: ref, resource, key } = props.shortage
  const { message, title } = useTexts()
  const register = useCatalogIndex().registerByRef.get(
    `${ref.kind}.${ref.name}`
  )
  if (register === undefined) return null
  const path = `catalog.${ref.kind}.${ref.name}`
  const field = register.fields.find(({ name }) => name === resource)
  return createElement(
    "span",
    { "data-shortage": `${ref.kind}.${ref.name}` },
    ` ${message("posting.shortage")} ${title(
      `${path}.${resource}`,
      field?.title,
      resource
    )}, ${title(path, register.title, ref.name)}`,
    ...(shortageKeyAttributes(register) ?? []).map((attribute) =>
      createElement(
        "span",
        { key: attribute.name, "data-shortage-key": attribute.name },
        `; ${title(`${path}.${attribute.name}`, attribute.title, attribute.name)}: `,
        createElement(RefView, {
          attribute,
          value: key[attribute.name],
          rowScope: props.rowScope,
        })
      )
    )
  )
}

/**
 * The places a refused data rule or a refusal of the application names, in
 * words: a field of the header, or the section, the line and the field of it.
 * `undefined` — it names none.
 */
export function useRefusalPlace(
  object: string,
  entry: CatalogEntry,
  error: FormState["error"]
): string | undefined {
  const { message, title } = useTexts()
  if (
    error?.code !== "command.constraint" &&
    error?.code !== "command.rejected"
  )
    return undefined
  // Обмеження чужого об'єкта (рухи, підлеглі рядки) полів цієї картки не має.
  if (error.object && `${error.object.kind}.${error.object.name}` !== object)
    return undefined
  const paths =
    error.path !== undefined && error.pathKind === "attribute"
      ? [error.path]
      : (error.attributes ?? [])
  const named = new Set(entry.attributes.map((a) => a.name))
  const places = paths.flatMap((path) => {
    const parts = path.split(".")
    const section = entry.tabularSections.find((s) => s.name === parts[0])
    const name = parts.at(-1)!
    if (section !== undefined && parts.length === 1 && !named.has(name))
      return [title(`catalog.${object}.${name}`, section.title, name)]
    const inLine = parts.length > 1
    const attribute = (inLine ? section : entry)?.attributes.find(
      (a) => a.name === name
    )
    if (attribute === undefined) return []
    if (!inLine || section === undefined)
      return [title(`catalog.${object}.${name}`, attribute.title, name)]
    const table = `catalog.${object}.${section.name}`
    return [
      [
        title(table, section.title, section.name),
        // Номер рядка в шляху — від нуля, людина лічить від одного.
        ...(parts.length === 3
          ? [`${message("lines.line")} ${Number(parts[1]) + 1}`]
          : []),
        title(`${table}.${name}`, attribute.title, name),
      ].join(", "),
    ]
  })
  return places.length === 0 ? undefined : places.join("; ")
}
