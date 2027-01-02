import {
  COMMAND_CORE_ERRORS,
  COMMAND_ERROR_CODES,
  FILL_REQUIRED,
  FILL_REQUIRED_ON_POST,
  LIMIT_REASONS,
  POSTING_IN_PROGRESS,
  RECORD_KEY_TAKEN,
  REPORT_COMPUTED_FAILED,
  REPORT_COMPUTED_FIELDS_MAX,
  REPORT_COMPUTED_OBJECTS_MAX,
  SOURCE_PARAMETER_UNKNOWN,
  REOPEN_WITHOUT_POST,
  LIST_VALUES_MAX,
  READ_BATCH_FOREIGN_MAX,
  READ_BATCH_VALUES_MAX,
  READ_FOREIGN_FIELDS_MAX,
  READ_LIMITS,
  RETRYABLE_CODES,
  type CommandError,
  type CommandFailure,
  type RetryableCode,
  type WriteFate,
} from "simetra/model"
import { toJson } from "./json"

/** The catalog's own error codes, next to the `CommandError` codes of T0. */
export const CATALOG_ERROR_CODES = [
  "catalog.invalid-input",
  "catalog.unknown-tool",
  "catalog.unknown-object",
  "catalog.rights-write-refused",
  "catalog.result-too-large",
] as const

/** The closed set of codes an agent tool result may carry. */
export const AGENT_ERROR_CODES = [
  ...COMMAND_ERROR_CODES,
  ...CATALOG_ERROR_CODES,
] as const

export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[number]

/**
 * The next step for an agent: `retry` — nothing was written and the same call
 * may work later; `ask_user` — a human has to decide or fix something;
 * `fix_input` — change the call and send it again; `verify` — the write stands
 * or may stand (`fate` `applied` or `unknown`): read the objects back before
 * any repeat; `refresh` — the catalog is out of date: call `describe` again.
 */
export type AgentOutcome =
  "retry" | "ask_user" | "fix_input" | "verify" | "refresh"

// Рядки без повтору й без оновлення каталогу: повторювані коди й
// `stale-client` сюди не входять — їх дає таблиця T0 нижче. `outcomeOf` не
// викликає `isRetryable` T0, але на записі збігається з ним: виробники помилок
// запису завжди ставлять `fate`, тож `retry` лишається лише для `not_applied`
// з повторюваним кодом — тим самим правилом, що й `retry` мутації T4.
const OUTCOMES_BY_CODE: Readonly<
  Record<
    Exclude<AgentErrorCode, RetryableCode | "command.stale-client">,
    "ask_user" | "fix_input"
  >
> = {
  "command.forbidden": "ask_user",
  "command.conflict": "fix_input",
  "command.invalid": "fix_input",
  "command.constraint": "fix_input",
  "command.context": "fix_input",
  "command.unauthenticated": "ask_user",
  "command.rejected": "fix_input",
  "command.nested": "fix_input",
  "command.depth": "fix_input",
  "command.model-mismatch": "ask_user",
  "command.read-role-missing": "ask_user",
  "command.privileged-login": "ask_user",
  "command.internal": "ask_user",
  "invitation.invalid": "ask_user",
  "invitation.already-member": "ask_user",
  "invitation.not-pending": "ask_user",
  "principal.not-pending": "ask_user",
  "principal.not-machine": "ask_user",
  "principal.key-limit": "ask_user",
  "principal.own-session-key": "ask_user",
  "principal.invalid-key": "ask_user",
  "catalog.invalid-input": "fix_input",
  "catalog.unknown-tool": "fix_input",
  "catalog.unknown-object": "fix_input",
  "catalog.rights-write-refused": "ask_user",
  "catalog.result-too-large": "fix_input",
}

// Повне відображення за кодом: новий код не компілюється без рядка, тож
// агент ніколи не отримає помилку без наступного кроку. `retry` — рівно коди
// таблиці повторюваних кодів T0.
/** The outcome of every error code when nothing was written (`fate` `not_applied`, or a read). */
export const AGENT_OUTCOMES: Readonly<Record<AgentErrorCode, AgentOutcome>> = {
  ...OUTCOMES_BY_CODE,
  ...(Object.fromEntries(
    RETRYABLE_CODES.map((code) => [code, "retry"])
  ) as Record<RetryableCode, "retry">),
  "command.stale-client": "refresh",
}

const HINTS: Readonly<Record<AgentErrorCode, string>> = {
  "command.forbidden":
    "The current user may not do this. Ask the user to get the permission or to choose another action.",
  "command.conflict":
    "The row changed since it was read. Read it again and resend with its current version. " +
    "When `error.object` is not the object of your call, the code of the application changed that object: repeat your call as it is, and if it is refused again, tell the user.",
  "command.invalid":
    "The input is invalid. Check the field named in the error against describe and resend.",
  "command.constraint":
    "A database constraint refused the change. Change the value named in the error and resend.",
  "command.context":
    "The command is not allowed in this context. Check the object and the scope in the input.",
  "command.unauthenticated":
    "There is no signed-in user. Ask the user to sign in again.",
  "command.rejected":
    "A rule of the application refused the change. Read the error detail and change the input.",
  "command.nested":
    "A nested command was refused. Simplify the batch and resend.",
  "command.depth":
    "The command nests too deeply. Split the work into smaller batches.",
  "command.retry-exhausted":
    "The change kept conflicting with concurrent work. Retry the call later.",
  "command.model-mismatch":
    "The database and the application model are not compatible. Ask the user to apply the metadata or to redeploy the application.",
  "command.read-role-missing":
    "The database role for reading is missing. Ask the user to set up the database roles.",
  "command.privileged-login":
    "The server connects with a role that is too privileged. Ask the user to fix the connection.",
  "command.unavailable": "The service is not available now. Retry later.",
  "command.timeout": "The call took too long. Retry, or narrow the request.",
  "command.busy": "The service is busy. Retry in a moment.",
  "command.stale-client":
    "The catalog is out of date. Call describe again, then retry.",
  "command.internal":
    "An internal error occurred. Ask the user to check the server log.",
  "invitation.invalid":
    "The invitation is not valid. Ask the user to request a new one.",
  "invitation.already-member":
    "The user is already a member. Ask the user to continue in the application.",
  "invitation.rate-limited": "Too many failed attempts. Retry later.",
  "invitation.not-pending":
    "The member already has a user or is marked for deletion, so no invitation can be issued. Ask the user to choose another member.",
  "principal.not-pending":
    "The member already has a user or is marked for deletion, so no service user can be provisioned. Ask the user to choose another member.",
  "principal.not-machine":
    "The user is not a valid machine principal, so it has no keys. Ask the user to choose another user.",
  "principal.key-limit":
    "The principal already has the most live permanent keys. Ask the user to revoke one first.",
  "principal.own-session-key":
    "A session may not revoke its own key. Ask the user to revoke it from another session.",
  "principal.invalid-key": "The key is not valid. Ask the user for a new key.",
  "catalog.invalid-input":
    "The input does not match the tool schema. Fix the field named in path and resend.",
  "catalog.unknown-tool": "There is no such tool. Use one of the listed tools.",
  "catalog.unknown-object":
    "There is no such object, register or report. Call describe without arguments to list them; name a register under `register` and a report under `report`, not `object`.",
  "catalog.rights-write-refused":
    "This tool may not change rights. Ask the user to change them in the application.",
  "catalog.result-too-large":
    "The result is too large for one answer. Narrow the request: fewer fields, tabular sections or a smaller limit; for groups, a narrower `where` or fewer `groupBy` attributes; for a report, a shorter period, a filter or fewer groups.",
}

/**
 * Hints of a refusal the code alone does not explain; the first row whose
 * `where` fields all match the error wins, otherwise the hint of the code.
 */
const EXACT_HINTS: readonly {
  where: Pick<CommandError, "code" | "reason" | "operation">
  hint: string
}[] = [
  {
    // Права користувача тут ні до чого: «попросіть дозвіл» послало б агента не
    // туди
    where: {
      code: "command.forbidden",
      reason: COMMAND_CORE_ERRORS.forbidden.handlerReadsAdopted,
    },
    hint:
      "An event handler of the changed object, or of an object the change reaches (the error names it when it is known), reads an adopted table (CustomTable). " +
      "An agent session does not see adopted tables, so it may not change such an object (handler-reads-adopted). " +
      "Do not retry: ask the user to make this change in the application, or to have the developer move the adopted table to a kind.",
  },
  {
    where: { code: "command.invalid", reason: SOURCE_PARAMETER_UNKNOWN },
    hint: 'This virtual table of this register does not take the parameter named in path (register.source-parameter); describe lists the ones it takes. A slice is bounded by a document only in a register with periodicity "Recorder": elsewhere remove recorder and inclusive and bound the slice by the moment `at`.',
  },
  {
    where: { code: "command.invalid", reason: LIMIT_REASONS.tooManyGroups },
    hint: `The answer would have too many rows (too-many-groups); it is refused whole, never cut. A read with groupBy gives up to ${READ_LIMITS.groups} groups. Narrow the call: a shorter period, a stricter filter, or fewer grouping fields; in a report a filter by a field, because one by a measure works after this limit. In a report \`path\` names what is too large: \`rows\` or \`cols\` of a part — remove a field there, or take a longer \`step\`; the part itself — the rows by columns of the parts up to it give too many cells: remove measures or a group.`,
  },
  {
    where: { code: "command.invalid", reason: LIMIT_REASONS.fieldPath },
    hint: "The path at the place named in `path` leads to no field (field-path). It is names joined by `.`, like `client.country`: each attribute belongs to the object the name before it refers to, every name but the last refers to one object, and the last is not lazy and can be compared for equality. In `orderBy` and `where` the last does not refer to several kinds: build the path again with describe of each object on the way, or use an attribute of the read object itself. In `values` the last may refer to several kinds, but a path is required: build it the same way, and read an attribute of the object itself in a list or a card. `isHidden` applies only to a field through references: remove it from a condition on an attribute of the object itself.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.foreignFieldsTooMany,
    },
    hint: `One read orders and filters by up to ${READ_FOREIGN_FIELDS_MAX} different fields through references (foreign-fields-too-many); the one at the place named in \`path\` is over the limit. Remove it, or read in two calls.`,
  },
  {
    where: { code: "command.invalid", reason: LIMIT_REASONS.listValuesTooMany },
    hint: `One read by keys takes \`values\` of weight up to ${LIST_VALUES_MAX} (list-values-too-many): a field weighs one, and a reference to several kinds as many as its kinds. Send the field at the place named in \`path\` and those after it in another read with the same \`keys\`.`,
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.foreignReadsTooMany,
    },
    hint: `One request takes up to ${READ_BATCH_FOREIGN_MAX} reads that order or filter by a field through references, and ${READ_BATCH_VALUES_MAX} read of \`values\` by \`keys\` (foreign-reads-too-many). \`path\` is \`values\` for the second, and the place of the field for the first. Send this read in a call of its own.`,
  },
  {
    where: {
      code: "command.timeout",
      reason: LIMIT_REASONS.narrowFilter,
    },
    hint: "The read orders or filters by a field through references, and it did not fit the time of one read (narrow-filter): such a read joins every row under the condition. Do not send the same call again. Add a stricter condition on attributes of the object itself, or order by one of them.",
  },
  {
    where: { code: "command.invalid", reason: LIMIT_REASONS.reportPath },
    hint: "The path to a field at the place named in `path` leads to no field (report-path). It is `<id of a dimension>/<attribute id>/…`: each attribute belongs to the object the name before it refers to, every name but the last refers to one kind of object, and the last can be grouped by and refers to nothing outside the catalog. Build it again: `roots` of describe with this `report` gives the first `id`, describe with the `object` that its `ref` names gives the next one.",
  },
  {
    where: { code: "command.invalid", reason: LIMIT_REASONS.reportSameField },
    hint: "The place named in `path` repeats a field that already stands there under another name (report-same-field): the path of a declared field is that field, and a branch, a part across `rows` and `cols`, or an `order` takes a field once. Remove one of the two.",
  },
  {
    where: { code: "command.invalid", reason: LIMIT_REASONS.reportPairField },
    hint: "The field at the place named in `path` cannot stand in one row with others (report-pair-field): `period` has no other field in its row, and `recorder` stands only first, as `field`, with the others in its `with`. Move `period` to a field of its own, above in the tree or in the `rows` of this one; write `recorder` as `field` and the field that was there in `with`.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportComputedFields,
    },
    hint: `The report names too many different fields that the code of the application computes (report-computed-fields): a report takes at most ${REPORT_COMPUTED_FIELDS_MAX}, all parts, filters and orders together. Remove the field at the place named in \`path\`, or put there one the report already names.`,
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportComputedHost,
    },
    hint: "The code of the application computes the field at the place named in `path`, and this host does not run that code (report-computed-host). Remove the field from the settings, or ask the user to open the report in the application.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportComputedObjects,
    },
    hint: `The code of the application computes the field at the place named in \`path\` for at most ${REPORT_COMPUTED_OBJECTS_MAX} records, and the report has more (report-computed-objects). In \`filters\` of the report or of the part filter by the object the field belongs to or by its attributes, or remove the field. A filter by the field itself, one of a field in the tree or a shorter period does not lower this number.`,
  },
  {
    where: { code: "command.internal", reason: REPORT_COMPUTED_FAILED },
    hint: "The code of the application failed to compute the field at the place named in `path` (report-computed-failed). The settings are right: remove the field to get the report without it, and tell the user that the developer must correct its function.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportRecorderUnavailable,
    },
    hint: "This report cannot name the document (report-recorder-unavailable): a kind of document that writes its register is outside the catalog of the application. Remove the member named in path and send the call again.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportRecorderBalance,
    },
    hint: "The report cannot give a balance for this filter by `recorder` (report-recorder-balance). A balance is taken at the moment of one document, the same for the whole part: name it by `eq` of one document, not under `or` or `not`, in `filters` of the report or of the part and never in those of a field, or remove the opening and closing measures and those computed from them.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportBlocksBalance,
    },
    hint: "The report cannot give a balance by periods of rows across several branches of columns (report-blocks-balance): a row of a period is there where something moved, and each branch has its own movements. Keep one branch in `cols` of the part named in path, or remove the opening and closing measures and those computed from them from `measures`, `order` and `filters`, or move the field `period` to `cols`.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportColumnsMeasure,
    },
    hint: "A field of `cols` is filtered or ordered by a measure (report-columns-measure): a column has a number of its own in every row, so there is no one number to judge it by. Remove the member of `filters` or `order` named in path, or name a field in it, or move this field to `rows`.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportFilterMixed,
    },
    hint: "One filter names both fields and measures (report-filter-mixed): a filter by fields holds before the numbers are counted, one by measures after. Split the member of `filters` named in path into two, one with the conditions on fields and one with those on measures: the members are joined by `and`. An `or` between a field and a measure is not possible: form two reports.",
  },
  {
    where: {
      code: "command.invalid",
      reason: LIMIT_REASONS.reportCrossings,
    },
    hint: "The report has too many branches (report-crossings): in every part each branch of `rows` is read with each branch of `cols`, and all parts together have a limit of such pairs. Remove a field that stands beside others, a branch of `cols` or a part, or form two reports.",
  },
  {
    where: {
      code: "command.invalid",
      reason: COMMAND_CORE_ERRORS.folderFixed.message,
    },
    hint: "Nothing was saved: a record of this catalog is a folder or an item from its creation, and `isFolder` may be set only in create. Send the update without it. To replace an item by a folder, create a new folder.",
  },
  {
    where: {
      code: "command.invalid",
      reason: COMMAND_CORE_ERRORS.folderParent.message,
    },
    hint: "Nothing was saved: only a folder can be the parent in this catalog, and the given parent is an item. Read the catalog with the filter `isFolder` = true, take the key of a folder and resend, or send null for the top level.",
  },
  {
    where: {
      code: "command.invalid",
      reason: COMMAND_CORE_ERRORS.folderLines.message,
    },
    hint: "Nothing was saved: a folder has no lines in a tabular section. Resend without the section named in path, or write the lines to an item.",
  },
  {
    where: {
      code: "command.invalid",
      reason: COMMAND_CORE_ERRORS.folderAttribute.message,
    },
    hint: "Nothing was saved: a folder has only the standard attributes, and the attribute named in path belongs to items. Resend without it. If the input did not give it, the code of the application did: ask the user to have the developer skip folders there.",
  },
  {
    where: {
      code: "command.rejected",
      reason: COMMAND_CORE_ERRORS.choiceMismatch.message,
    },
    hint:
      "Nothing was saved: the reference named in `error.problems` does not match the `choice` of its attribute (choice.mismatch). " +
      "`choice` pairs an attribute of the target with an attribute of this object, and the two must be equal. " +
      "Send a target that matches, or change the paired attribute, or send null for the reference.",
  },
  {
    where: { code: "command.rejected", reason: FILL_REQUIRED },
    hint:
      "Nothing was saved: a required attribute is empty (fill.required). " +
      "An object is saved only with every required attribute filled; a text of spaces counts as empty. " +
      "Give each attribute named in `error.problems` a value.",
  },
  {
    where: { code: "command.rejected", reason: FILL_REQUIRED_ON_POST },
    hint:
      "Nothing was saved or posted: an attribute that posting requires is empty (fill.required-on-post). " +
      "A document may be saved without it, but not posted. " +
      "Give each attribute named in `error.problems` a value. If the value is not known yet, save the document without posting it; send [unpost, update] when it is posted already.",
  },
  {
    where: { code: "command.constraint", reason: RECORD_KEY_TAKEN },
    hint:
      "Nothing was saved, because the document could not be posted: the register named in `object` already has a record with the same values of `attributes`, written by another movement (register.record-key-taken). " +
      "A register keeps one record per key. " +
      "Change in the document the values that give these fields (often its date or the attribute behind a dimension) and resend, or unpost the document that wrote the other record.",
  },
  // `operation: "write"` має лише запис регістра: поради над об'єктами — за
  // кодом. Без `operationIndex` записував не агент, а код застосунку.
  {
    where: { code: "command.conflict", operation: "write" },
    hint:
      "Nothing was saved: the records of the register named in `object` are not the ones `expected` states. " +
      "Read them again by the attributes of `filter` (a period by a range: the stored value is its start) and send the write with the new `expected` ([] when there are none); keep the changes another user made unless your task replaces them. " +
      "For `replace` read every record under `filter`: go on from `continuation.offset` after a `truncated` page, and with `offset` after a page of `limit` rows. An incomplete `expected` is refused every time. " +
      "`error.operationIndex` is the position of the write in your batch. When it is absent, the code of the application wrote the register: repeat your call as it is, and if it is refused again, tell the user.",
  },
  {
    where: {
      code: "command.forbidden",
      reason: COMMAND_CORE_ERRORS.forbidden.skipped,
      operation: "write",
    },
    hint:
      "Nothing was saved: the user may write to the register named in `object`, but the database left out one of the records (skipped). " +
      "Another user has just replaced it, or a rule of the application drops it. " +
      "Read the records again and send the write once more with the new `expected`; if it is refused again, ask the user. " +
      "When `error.operationIndex` is absent, the code of the application wrote the register: repeat your call as it is.",
  },
  {
    where: { code: "command.rejected", operation: "post" },
    hint: "Nothing was saved, because the document could not be posted: a rule of the application refused, its reason is in the error. Fix the input it names and resend. To save a posted document without posting it, send [unpost, update] in one call.",
  },
  {
    where: { code: "command.forbidden", operation: "post" },
    hint: "Nothing was saved: the right `post` on this document is missing. Posting a document needs it, and an update of a posted document posts it again, so that update needs update, unpost and post. Ask the user to get the permission.",
  },
  {
    where: { code: "command.forbidden", operation: "unpost" },
    hint: "Nothing was saved: the right `unpost` on this document is missing. Unposting a document needs it, marking a posted document for deletion needs it too, and an update of a posted document needs update, unpost and post. Ask the user to get the permission.",
  },
  {
    where: { code: "command.invalid", reason: REOPEN_WITHOUT_POST },
    hint: "Nothing was saved: an update of a posted document posts it again, so no unpost or markDeletion of it may follow in the same call. Send [unpost, update], or [unpost, update, markDeletion] to mark it.",
  },
  {
    where: { code: "command.invalid", reason: POSTING_IN_PROGRESS },
    hint: "Nothing was saved: application code tried to update a document from its own posting event, and no change of the input fixes that. Ask the user to have the code change the row in beforeWrite, or write the movements by the movement query of the document.",
  },
]

/**
 * What to do with the list of a refusal: correct every place at once, so the
 * agent does not learn them one call at a time. Empty without a list.
 */
const problemsHint = ({
  problems,
  problemsTruncated,
}: Pick<CommandError, "problems" | "problemsTruncated"> = {}): string =>
  problems === undefined
    ? ""
    : " `error.problems` lists " +
      (problemsTruncated === true
        ? "the first of the reasons, there are more"
        : "the reasons found") +
      ": correct every one of them together and send the call once more; the same call will be refused again." +
      (problems.some(({ path }) => path !== undefined)
        ? " `path` is an attribute, a tabular section or a cell of it; the number of a row counts from zero in the rows you sent, or in the stored ones when you sent none."
        : "") +
      (problems.some(({ message }) => message !== undefined)
        ? " `message` is the text of the application: tell it to the user in their language."
        : "")

/**
 * The hint of a report past the time of a read. The code alone advises to retry,
 * and a report that is too long would be too long again.
 */
export const REPORT_TIMEOUT_HINT =
  "The report took all the time of one read (command.timeout): every branch of `rows` across every branch of `cols` reads the register again, in every part. Do not send the same call again. Narrow it: a shorter period, a filter by a field, or remove a part, a branch of `cols` or a field that stands beside others in `rows`."

/** The hint of an error whose write did not happen, or of a read. */
const hintOf = (code: AgentErrorCode, error: CommandError | undefined) =>
  (EXACT_HINTS.find(
    ({ where }) =>
      where.code === code &&
      (where.reason === undefined || where.reason === error?.reason) &&
      (where.operation === undefined || where.operation === error?.operation)
  )?.hint ?? HINTS[code]) + problemsHint(error)

// Підказки `verify` (спека журналу §5.3): що сталося, правило, точний крок і
// код для оператора. `requestId` у тексті підказки не вигадуємо: його агент
// бере з відповіді виклику.
const READ_BACK =
  "Read the affected objects by key (for a server-generated id, by distinguishing fields; records of a register have no id: by the attributes of their key)"

const unknownHint = (code: string): string =>
  "The write may or may not have been saved: the connection was lost while the database was confirming it. " +
  "A blind retry may duplicate it. " +
  READ_BACK +
  " and repeat only what is missing. " +
  `If it stays unclear, give the user the code ${code} and the requestId of this call for the operator.`

const appliedHint = (code: string): string =>
  "The write is saved, but its result could not be returned. " +
  "Do not repeat the call: a repeat would write it again. " +
  READ_BACK +
  " to see them. " +
  `If something looks wrong, give the user the code ${code} and the requestId of this call for the operator.`

/**
 * The next step of an error: a write that stands or may stand (`applied`,
 * `unknown`) is always `verify`, whatever the code; a `command.timeout` of the
 * reason `narrow-filter` is `fix_input`, because the same read would not fit
 * the time again; otherwise the outcome of the code, where `retry` is a code of
 * the T0 table of retryable codes.
 *
 * On a write the producers guarantee `fate`, so a write error gets `retry`
 * exactly when T0 `isRetryable` holds; a read error has no `fate` and takes
 * the outcome of its code, the reason above aside. The guarantee is held by the describes "every
 * write-tool error carries fate" in `server/__tests__/agent-tools.test.ts`
 * and "every write-tool error carries fate through callCatalog" in
 * `shell/mcp/__tests__/entry.test.ts`.
 */
export function outcomeOf(
  code: AgentErrorCode,
  fate: WriteFate | undefined,
  reason?: string
): AgentOutcome {
  // `verify` старший за `refresh` і `retry`: повтор після запису, що стоїть,
  // дав би дубль, а не оновлений виклик.
  if (fate === "applied" || fate === "unknown") return "verify"
  // `retry` суперечив би підказці «не шли той самий виклик».
  return code === "command.timeout" && reason === LIMIT_REASONS.narrowFilter
    ? "fix_input"
    : AGENT_OUTCOMES[code]
}

/** An error result of a tool: always with `hint` and `outcome`. */
export interface AgentToolError {
  code: AgentErrorCode
  message: string
  hint: string
  outcome: AgentOutcome
  /**
   * The fate of a write (`write` and `remove`): `applied` — the write stands;
   * `not_applied` — nothing was written; `unknown` — it may or may not stand.
   * The error of a read-only tool has none.
   */
  fate?: WriteFate
  /** Logical path of the offending input (`catalog.invalid-input`). */
  path?: string
  /** The runtime's error in its JSON form (`toJson`: bigint as a decimal string; `command.*` codes). */
  error?: CommandError
  /** The id of the call, for the operator; set by the MCP entry. */
  requestId?: string
}

/** An error result with the `hint` and `outcome` of its code and fate. */
export function agentError(
  code: AgentErrorCode,
  message: string,
  extra: { path?: string; error?: CommandError; fate?: WriteFate } = {}
): AgentToolError {
  const { fate } = extra
  return {
    code,
    message,
    hint:
      fate === "applied"
        ? appliedHint(code)
        : fate === "unknown"
          ? unknownHint(code)
          : hintOf(code, extra.error),
    outcome: outcomeOf(code, fate, extra.error?.reason),
    ...(fate === undefined ? {} : { fate }),
    ...(extra.path === undefined ? {} : { path: extra.path }),
    ...(extra.error === undefined ? {} : { error: extra.error }),
  }
}

/**
 * The error result of a runtime failure; its `CommandError` arrives in its
 * JSON form (`toJson`: bigint as a decimal string). `fate` — the fate of a
 * write or remove; the failure of a read-only tool has none.
 */
export function failureError(
  failure: CommandFailure,
  fate: WriteFate | undefined
): AgentToolError {
  const e = failure.error
  const where = [
    e.object === undefined ? undefined : `${e.object.kind}.${e.object.name}`,
    // Повний перелік місць — у `error.problems`.
    e.path ?? e.problems?.[0]?.path,
  ].filter((part) => part !== undefined)
  const message = [
    e.code,
    e.reason === undefined ? undefined : `(${e.reason})`,
    where.length === 0 ? undefined : `at ${where.join(" ")}`,
    e.detail === undefined ? undefined : `: ${e.detail}`,
  ]
    .filter((part) => part !== undefined)
    .join(" ")
  // `shortage` несе значення ключа за типом колонки, зокрема `bigint`: та сама
  // конверсія, що в рядках успіху, інакше `renderResult` кинув би.
  return agentError(e.code, message, {
    error: toJson(e) as CommandError,
    ...(fate === undefined ? {} : { fate }),
  })
}
