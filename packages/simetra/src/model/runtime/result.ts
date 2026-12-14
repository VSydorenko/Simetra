import { z } from "zod"
import type { MetadataRef } from "../schemas/metadata-ref"
import type { Reconciliation } from "./envelope"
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

/** Whether a result row is the row of `issueInvitation`, not a catalog row. */
export const isInvitationIssue = (row: unknown): row is InvitationIssue =>
  invitationIssueSchema.safeParse(row).success

/** The outcome of a command. */
export interface CommandResult {
  /**
   * One row per input operation, in input order: a catalog row, the
   * `InvitationIssue` of an `issueInvitation` (told apart by
   * `isInvitationIssue` for the operation's position), or `null` for an
   * operation without a row visible to its actor (`isRowlessOperation`).
   */
  rows: (Record<string, unknown> | null)[]
  /** Every phase, `ctx.run` included, in the order the core was called. */
  changes: Change[]
  /**
   * How the server judged each operation, by position: `fields` or `version`
   * for an `update`, `null` for any other action (P4 spec §6.4).
   */
  reconciliation: (Reconciliation | null)[]
  /**
   * The row version epoch, read in the command transaction after its writes
   * (P4-B spec §7.2, §7.4): versions compare only within one epoch. A
   * command without an epoch rolls back as `command.internal`.
   */
  epoch: string
}
