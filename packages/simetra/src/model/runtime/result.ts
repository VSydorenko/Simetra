import { z } from "zod"
import type { MetadataRef } from "../schemas/metadata-ref"
import type { ObjectOperation } from "./operation"

/** One row changed by a command. */
export interface Change {
  object: MetadataRef
  /** Id of the scope kind label from the runtime catalog. */
  scopeKind?: string
  /** Present only for a scoped object. */
  scope?: string
  id: string
  version: number
  operation: ObjectOperation
}

/**
 * The result row of `issueInvitation` (invitations spec §4): a variant of the
 * operation's row, not a catalog row. The secret is shown here once and
 * nowhere else; `expiresAt` is the end of the invitation as the database
 * returned it.
 */
// Секрет — base64url 32 байтів без доповнення (43 символи): форма сама
// відхиляє рядок, що не є секретом, а не лише порожній. Та сама схема — у
// логічному результаті й на дроті: реквізитів каталогу рядок не має.
export const invitationIssueSchema = z.strictObject({
  secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: z.string().min(1),
})

export type InvitationIssue = z.infer<typeof invitationIssueSchema>

/** The kinds of a principal key (principal keys spec §5.3). */
export const PRINCIPAL_KEY_KINDS = ["entry", "permanent"] as const

/**
 * The result row of `issuePrincipalKey` (principal keys spec §5.3): the key
 * is shown here once and nowhere else — a permanent key when a principal
 * issues it to itself, an entry key otherwise.
 */
// Ключ — `smk_` і base64url 32 байтів без доповнення: форма відхиляє рядок,
// що не є ключем, як і секрет запрошення.
export const principalKeyIssueSchema = z.strictObject({
  keyId: z.guid(),
  key: z.string().regex(/^smk_[A-Za-z0-9_-]{43}$/),
  kind: z.enum(PRINCIPAL_KEY_KINDS),
  expiresAt: z.string().min(1),
})

export type PrincipalKeyIssue = z.infer<typeof principalKeyIssueSchema>

/**
 * The issue rows by action (principal keys spec §5.3): the closed set of
 * result rows that are not catalog rows. Every other operation returns a
 * catalog row or none.
 */
// Одне джерело для `wireRunResultFor`, обробника даних і бюджету відповіді:
// нова видача — рядок тут, а не ще одна гілка за ім'ям дії.
export const ISSUE_ROW_SCHEMAS = {
  issueInvitation: invitationIssueSchema,
  issuePrincipalKey: principalKeyIssueSchema,
} as const satisfies Partial<Record<ObjectOperation, z.ZodType>>

/** The schema of the issue row of an action; `undefined` — it has none. */
export const issueRowSchemaOf = (action: string): z.ZodType | undefined =>
  Object.hasOwn(ISSUE_ROW_SCHEMAS, action)
    ? ISSUE_ROW_SCHEMAS[action as keyof typeof ISSUE_ROW_SCHEMAS]
    : undefined

/** Whether a row has the shape of any issue row. */
export const isIssueRow = (row: unknown): boolean =>
  Object.values(ISSUE_ROW_SCHEMAS).some(
    (schema) => schema.safeParse(row).success
  )

/**
 * The schema of one element of a run result over the schema of its row: the
 * source of {@link RunOperationResult} and of the wire form.
 */
// Тип процесу й схема дроту — з однієї форми: поле, додане лише в одне з
// місць, інакше дійшло б до клієнта неперевіреним.
export const runOperationResultSchema = <Row extends z.ZodType>(row: Row) =>
  z.strictObject({
    /**
     * A catalog row, the issue row of an issue operation
     * (`ISSUE_ROW_SCHEMAS`, told apart by the operation's position), or `null`
     * for an operation without a row visible to its actor
     * (`isRowlessOperation`).
     *
     * In the process (`run`, `ctx.run`) a catalog row also has the tabular
     * sections the operation wrote, under `tabularSections`; over the wire it
     * has none. An `update` that posted the document again answers the header
     * after the posting. When a tabular section the operation named is absent
     * from that answer, a hook changed the row after the save: read the row
     * again, and never send a full array built from the old lines, because it
     * would overwrite the change of the hook.
     */
    row: row.nullable(),
    /**
     * The version the row had before the operation: the version under the lock
     * of its first phase, so a foreign change between the client's read and an
     * `update` by fields shows here. In a batch it is the version the earlier
     * operation of the same row left; reopening a posted document or
     * unposting it for a deletion mark does not change it. `null` for an action without a version before it
     * (`ACTIONS_WITHOUT_PREVIOUS_VERSION`). It is only in the result: not in
     * `changes`, signals or hook arguments.
     */
    previousVersion: z.int().nullable(),
    /**
     * The version the own phase of the operation left on the row, taken before
     * `onWrite` and the posting events. For an `update` that posted the
     * document again it is the version the posting left: taken after `onWrite`,
     * whose changes of the same row it includes, and before the event
     * `posting`. A hook that writes the same row later does not change it. The next command that sends it gets
     * `command.conflict` when it is judged by version; an `update` judged by
     * fields gets it only when the hook changed those fields. The value of the
     * hook stays either way. `null` for an action that leaves no row with a
     * version (`ACTIONS_WITHOUT_WRITTEN_VERSION`). Like `previousVersion`, it
     * is only in the result.
     */
    writtenVersion: z.int().nullable(),
  })

/** The result of one operation of a command: its row and both its versions. */
export type RunOperationResult<Row = Record<string, unknown>> = z.infer<
  ReturnType<typeof runOperationResultSchema<z.ZodType<Row>>>
>

/** The outcome of a command. */
export interface CommandResult {
  /** One element per input operation, in input order. */
  operations: RunOperationResult[]
  /** Every phase, `ctx.run` included, in the order the core was called. */
  changes: Change[]
  /**
   * The row version epoch, read in the command transaction after its writes
   * (`docs/architecture/client-write.md` «Версія рядка»): versions compare only within one epoch. A
   * command without an epoch rolls back as `command.internal`.
   */
  epoch: string
}
