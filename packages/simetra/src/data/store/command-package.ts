import {
  STANDARD_ACTIONS,
  markDeletionAction,
  type MetadataRef,
  type Operation,
  type StandardAction,
} from "simetra/model"
import { DataError, ident, what } from "../errors"
import { isVersionEpoch } from "./epoch"
import type { Values } from "./types"

// Приватний для модуля символ бренду: пакет команди може зробити лише
// `commandPackage` нижче. Виконавець пакета в диспетчері бере лише
// `CommandPackage`, тож `perform` не має власного шляху до журналу й
// транспорту (`client-write.md` «Пакет команди», «Правило форми»).
declare const packageBrand: unique symbol

/**
 * The operations one user command sends (`docs/architecture/client-write.md` «Пакет команди»): one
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
  append: { refuses: "not-performable" },
  write: { refuses: "not-performable" },
  publish: { refuses: "not-performable" },
  unpublish: { refuses: "not-performable" },
  acceptInvitation: { refuses: "not-performable" },
  provisionPrincipal: { refuses: "not-performable" },
  use: { refuses: "not-performable" },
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
  | {
      readonly key: string
      readonly expectedVersion: number
      readonly versionEpoch?: string
    }
  | {
      readonly new: true
      readonly key?: string
      readonly creatorMember?: Values
    }

/** The payload fields the package reads (the rest is ignored). */
export interface CommandPayload {
  readonly values?: Values
  readonly tabularSections?: unknown
  readonly mark?: unknown
}

/**
 * What the caller knows about the target row at the call; read only for
 * `markDeletion`, to decide the local `noop` (`client-write.md` «Пакет команди»).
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

/**
 * Looks an action name up in {@link WRITER_ACTIONS}; throws a `DataError`
 * (`data.perform-*`) for a name the writer does not perform.
 */
export function performableAction(name: string): PerformableAction {
  const standard = STANDARD_ACTIONS.find((a) => a === name)
  if (standard === undefined)
    throw new DataError(
      "data.perform-unknown-action",
      what`perform got an action name that is not a standard action`
    )
  const row: ActionRow = WRITER_ACTIONS[standard]
  if ("performs" in row) return standard as PerformableAction
  if (row.refuses === "delete-pending")
    throw new DataError(
      "data.perform-delete-pending",
      what`perform got the action delete, which the writer does not perform yet`
    )
  throw new DataError(
    "data.perform-not-performable",
    what`perform got the action ${ident(standard)}, which the writer does not perform`
  )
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
    throw new DataError(
      "data.perform-mark-required",
      what`perform of markDeletion has no boolean mark in the payload`
    )
  return mark
}

/**
 * The checks of one call, made once for the whole call (also for an empty
 * selection): the form of the target (a selection only for a row action, each
 * element a row), the payload (an object or `undefined`), the direction of
 * the mark and the unsupported `tabularSections`. Throws a `DataError` (`data.perform-<case>`).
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
    throw new DataError(
      "data.perform-payload-invalid",
      what`perform of ${ident(action)} got a payload that is not an object`
    )
  const payload = (rawPayload ?? {}) as CommandPayload
  const wanted = WRITER_ACTIONS[action].performs
  const fits = Array.isArray(target)
    ? wanted === "row" && target.every(isRow)
    : wanted === "new"
      ? typeof target === "object" && target !== null && "new" in target
      : isRow(target)
  if (!fits)
    throw new DataError(
      "data.perform-target-mismatch",
      what`perform of ${ident(action)} does not take this target`
    )
  if (action === "markDeletion") markOf(payload)
  else refuseTabular(action, payload)
}

/**
 * Builds the package of a command, validating the action against its target
 * and payload ({@link checkCall}). Throws a `DataError` (`data.perform-<case>`)
 * for a caller error and `data.version-required` for a bad
 * `expectedVersion` or `versionEpoch`, before the `noop` decision, so the answer does not depend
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
        ...(target.key === undefined ? {} : { id: target.key }),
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
      what`${ident(action)} on ${ident(object.kind)}.${ident(object.name)} has no valid expectedVersion`
    )
  // Тут, а не лише в методі журналу: пізніша ціль вибору не сміє відмовити,
  // коли раніші вже пішли.
  if (target.versionEpoch !== undefined && !isVersionEpoch(target.versionEpoch))
    throw new DataError(
      "data.version-required",
      what`${ident(action)} on ${ident(object.kind)}.${ident(object.name)} got a versionEpoch that is not a row version epoch`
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
  // Локальний `noop`: рядок підтверджено, позначка вже дорівнює
  // `mark`, і в ключа немає власної мутації — інакше тихо губився б намір
  // користувача (запис черги чи спроба ключа ще можуть змінити позначку).
  if (facts?.confirmed && facts.mark === mark && !facts.ownMutation)
    return seal([])
  return seal([
    { action: "markDeletion", object, id: key, expectedVersion, mark },
  ])
}

function refuseTabular(
  action: PerformableAction,
  payload: CommandPayload
): void {
  if (payload.tabularSections !== undefined)
    throw new DataError(
      "data.perform-tabular-sections-pending",
      what`perform of ${ident(action)} got tabularSections in the payload`
    )
}

const seal = (operations: Operation[]): CommandPackage =>
  Object.freeze(operations) as unknown as CommandPackage
