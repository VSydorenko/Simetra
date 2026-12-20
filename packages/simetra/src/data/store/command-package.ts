import {
  STANDARD_ACTIONS,
  markDeletionAction,
  type MetadataRef,
  type Operation,
  type StandardAction,
} from "simetra/model"
import { DataError } from "../errors"
import type { Values } from "./types"

// Приватний для модуля символ бренду: пакет команди може зробити лише
// `commandPackage` нижче. Виконавець пакета в диспетчері бере лише
// `CommandPackage`, тож `perform` не має власного шляху до журналу й
// транспорту (Р-811-8).
declare const packageBrand: unique symbol

/**
 * The operations one user command sends (P4-B spec §7.1 «Пакет команди»): one
 * operation now, an empty package for a local `noop`. Only {@link commandPackage}
 * makes one.
 */
export type CommandPackage = readonly Operation[] & {
  readonly [packageBrand]: true
}

/** What runs a {@link CommandPackage}: the one entry to the journal for `perform`. */
export type PackageExecutor<R> = (pkg: CommandPackage) => R

/** How the table of writer actions handles one word of the vocabulary. */
export type ActionRow =
  | { readonly performs: "row" | "new" }
  | {
      readonly refuses: "not-performable" | "delete-pending"
    }

/**
 * The closed table of writer actions. `satisfies Record<StandardAction, …>`
 * turns a new word of `STANDARD_ACTIONS` into a `tsc` error here, so it never
 * gets a silent default.
 */
export const WRITER_ACTIONS = {
  read: { refuses: "not-performable" },
  administerRights: { refuses: "not-performable" },
  create: { performs: "new" },
  update: { performs: "row" },
  markDeletion: { performs: "row" },
  delete: { refuses: "delete-pending" },
  post: { refuses: "not-performable" },
  unpost: { refuses: "not-performable" },
  write: { refuses: "not-performable" },
  publish: { refuses: "not-performable" },
  unpublish: { refuses: "not-performable" },
  acceptInvitation: { refuses: "not-performable" },
  provisionPrincipal: { refuses: "not-performable" },
} as const satisfies Record<StandardAction, ActionRow>

/** An action the writer performs. */
export type PerformableAction = {
  [A in StandardAction]: (typeof WRITER_ACTIONS)[A] extends {
    performs: unknown
  }
    ? A
    : never
}[StandardAction]

/** The target of a command: an existing row or a new one. */
export type CommandTarget =
  | { readonly key: string; readonly expectedVersion: number }
  | { readonly new: true; readonly creatorMember?: Values }

/** The payload fields the package reads (the rest is ignored, Р-811-5). */
export interface CommandPayload {
  readonly values?: Values
  readonly tabularSections?: unknown
  readonly mark?: unknown
}

/**
 * What the caller knows about the target row at the call; read only for
 * `markDeletion`, to decide the local `noop` (Р-811-7).
 */
export interface TargetFacts {
  /** `rowConfirmed(entry, currentEpoch)`. */
  readonly confirmed: boolean
  /** The value of the mark column in the confirmed row. */
  readonly mark: unknown
  /** `overlay.mutationOf(...) !== undefined || overlay.keyBusy(...)`. */
  readonly ownMutation: boolean
}

/**
 * The logical name of the mark column, read from the kind registry, never
 * written as a literal.
 */
export const MARK_COLUMN: string = (() => {
  const column = markDeletionAction.transition?.column
  if (column === undefined)
    throw new Error("markDeletionAction has no transition column")
  return column
})()

const VOCABULARY = new Set<string>(STANDARD_ACTIONS)

const refuse = (code: string, text: string): never => {
  throw new TypeError(`${text} (${code})`)
}

/**
 * Looks an action name up in {@link WRITER_ACTIONS}; throws a `TypeError` for
 * a name the writer does not perform.
 */
export function performableAction(name: string): PerformableAction {
  if (!VOCABULARY.has(name))
    return refuse(
      "data.perform-unknown-action",
      `perform: "${name}" is not a standard action. A writer performs only ` +
        `${performable().join(", ")}; custom actions arrive with #816. ` +
        `Pass one of ${performable().join(", ")}`
    )
  const row: ActionRow = WRITER_ACTIONS[name as StandardAction]
  if ("performs" in row) return name as PerformableAction
  if (row.refuses === "delete-pending")
    return refuse(
      "data.perform-delete-pending",
      `perform: "delete" is not available yet. The writer performs delete ` +
        `after #208; use a mark with perform("markDeletion") until then`
    )
  return refuse(
    "data.perform-not-performable",
    `perform: the writer does not perform "${name}". It performs only ` +
      `${performable().join(", ")}; ${notPerformableFix(name)}`
  )
}

// Виправлення називає, що робити споживачу, а не внутрішню віху: для `post`
// і `unpost` записувача проведення ще немає, решта — не команди записувача.
function notPerformableFix(name: string): string {
  if (name === "post" || name === "unpost")
    return `"${name}" is run by a posting writer that does not exist yet; post the document on the server or through another entry if you have one, otherwise wait for it`
  if (name === "read")
    return `"read" is not a command: read rows through a view (core.view), not perform`
  return `"${name}" is not a command of the writer and has no writer entry; the writer never performs it`
}

function performable(): string[] {
  return STANDARD_ACTIONS.filter((a) => "performs" in WRITER_ACTIONS[a])
}

const isNew = (
  target: CommandTarget
): target is Extract<CommandTarget, { new: true }> => "new" in target

const isRow = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  !("new" in value) &&
  typeof (value as { key?: unknown }).key === "string"

const markOf = (payload: CommandPayload): boolean => {
  const mark = payload.mark
  if (typeof mark !== "boolean")
    return refuse(
      "data.perform-mark-required",
      `perform: "markDeletion" needs the direction of the mark. Pass ` +
        `payload { mark: true } to mark or { mark: false } to unmark`
    )
  return mark
}

/**
 * The checks of one call, made once for the whole call (also for an empty
 * selection): the form of the target (a selection only for a row action, each
 * element a row), the payload (an object or `undefined`), the direction of
 * the mark and the unsupported `tabularSections`. Throws a `TypeError` (`data.perform-<case>`).
 */
export function checkCall(
  action: PerformableAction,
  target: unknown,
  rawPayload?: unknown
): void {
  // `null`, рядок чи масив не ловить типовий параметр: без цієї перевірки
  // далі впав би нативний TypeError без коду.
  if (
    rawPayload !== undefined &&
    (typeof rawPayload !== "object" ||
      rawPayload === null ||
      Array.isArray(rawPayload))
  )
    refuse(
      "data.perform-payload-invalid",
      `perform: "${action}" got a payload that is not an object. The payload ` +
        `is an object or undefined; pass { values } or { mark } (or omit it)`
    )
  const payload = (rawPayload ?? {}) as CommandPayload
  const wanted = WRITER_ACTIONS[action].performs
  const fits = Array.isArray(target)
    ? wanted === "row" && target.every(isRow)
    : wanted === "new"
      ? typeof target === "object" && target !== null && "new" in target
      : isRow(target)
  if (!fits)
    refuse(
      "data.perform-target-mismatch",
      `perform: "${action}" does not take this target. ${
        wanted === "new"
          ? `"create" takes only { new: true }`
          : `"${action}" takes only a row { key, expectedVersion } or a selection of rows`
      }; pass the target of that form`
    )
  if (action === "markDeletion") markOf(payload)
  else refuseTabular(action, payload)
}

/**
 * Builds the package of a command, validating the action against its target
 * and payload ({@link checkCall}). Throws a `TypeError` (`data.perform-<case>`)
 * for a caller error and `DataError` `data.version-required` for a bad
 * `expectedVersion`, before the `noop` decision, so the answer does not depend
 * on the row.
 */
export function commandPackage(input: {
  readonly action: PerformableAction
  readonly object: MetadataRef
  readonly target: CommandTarget
  readonly payload?: CommandPayload
  readonly facts?: TargetFacts
}): CommandPackage {
  const { action, object, target } = input
  const payload = input.payload ?? {}
  checkCall(action, target, payload)
  if (isNew(target))
    return seal([
      {
        action: "create",
        object,
        values: payload.values ?? {},
        ...(target.creatorMember === undefined
          ? {}
          : { creatorMember: target.creatorMember }),
      },
    ])
  const { key, expectedVersion } = target
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    throw new DataError(
      "data.version-required",
      `${action} on ${object.kind}.${object.name} has no valid expectedVersion`
    )
  if (action === "update")
    return seal([
      {
        action: "update",
        object,
        id: key,
        expectedVersion,
        values: payload.values ?? {},
      },
    ])
  const mark = markOf(payload)
  const facts = input.facts
  // Локальний `noop` (Р-811-7): рядок підтверджено, позначка вже дорівнює
  // `mark`, і в ключа немає власної мутації — інакше тихо губився б намір
  // користувача (запис черги чи спроба ключа ще можуть змінити позначку).
  if (facts?.confirmed && facts.mark === mark && !facts.ownMutation)
    return seal([])
  return seal([
    { action: "markDeletion", object, id: key, expectedVersion, mark },
  ])
}

function refuseTabular(action: string, payload: CommandPayload): void {
  if (payload.tabularSections !== undefined)
    refuse(
      "data.perform-tabular-sections-pending",
      `perform: "${action}" does not take tabularSections yet. Tabular ` +
        `sections are written as a full array after #806; until then send ` +
        `line deltas with addLine, updateLine and removeLine`
    )
}

const seal = (operations: Operation[]): CommandPackage =>
  Object.freeze(operations) as unknown as CommandPackage
