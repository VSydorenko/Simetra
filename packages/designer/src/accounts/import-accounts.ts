// Імпорт облікових записів (спека маршруту на postgres §5.3): розбір файлу
// окремо від запису, передперевірка «усе або нічого» до першого запису, далі
// по рядку через спільне ядро `writeAccount` — одна транзакція на рядок.
import { INVALIDATE_TRIGGER, PROVISION_TRIGGER } from "simetra/compiler"
import {
  COMMAND_CORE_ERRORS,
  PROVIDER_IDENTITY_SOURCES,
  quoteIdent,
  sqlstateOf,
} from "simetra/model"
import { z } from "zod"
import { isAcceptedAccountId } from "./account-id"
import { AccountsError } from "./errors"
import { type AccountWriteContext, writeAccount } from "./write-account"

const FIELDS = [
  "id",
  "email",
  "name",
  "emailVerified",
  "createdAt",
  "deleted",
] as const

/** Schema of one row of the accounts file; closed, no other field passes. */
const ImportedAccountSchema = z.strictObject({
  // Один вигляд id від входу: звірки дублікатів, зайнятості й ядро запису
  // порівнюють рядки, а `z.uuid()` пропускає верхній регістр
  id: z.uuid().transform((id) => id.toLowerCase()),
  email: z.string().min(1),
  name: z.string().nullable(),
  emailVerified: z.boolean(),
  createdAt: z.iso.datetime({ offset: true }).nullable(),
  deleted: z.boolean(),
})

/** One row of the accounts file (a JSON Lines object). */
export type ImportedAccount = z.infer<typeof ImportedAccountSchema>

/** What {@link importAccounts} did, by account `id`; no emails. */
export interface AccountImportReport {
  /** Rows written as new accounts. */
  readonly written: string[]
  /** Rows whose account already existed with the same email; untouched. */
  readonly present: string[]
  /** Rows of `deleted: true`: no account, the Users row is invalid. */
  readonly deleted: string[]
  /** Written with `emailVerified: false`: no social sign-in for them. */
  readonly unverified: string[]
}

// Таблиця користувачів Better Auth — з опису профілю, не рядком у запитах
const USER_TABLE = PROVIDER_IDENTITY_SOURCES.table
const USER_RELATION = `${quoteIdent(USER_TABLE.schema)}.${quoteIdent(USER_TABLE.name)}`

/** Структурний тип пулу `pg`: `better-auth` не залежність імпорту. */
interface QueryPool {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Record<string, unknown>[] }>
}

/** The part of the application's Better Auth instance the import reads. */
export interface AccountImportAuth {
  readonly options: { readonly database?: unknown }
  readonly $context: Promise<AccountWriteContext>
}

/** Field names of a failed row, without any value or parser text. */
function fieldNames(error: z.ZodError): string[] {
  const names = new Set<string>()
  let unknown = false
  for (const issue of error.issues) {
    const head = issue.path[0]
    if (
      typeof head === "string" &&
      (FIELDS as readonly string[]).includes(head)
    )
      names.add(head)
    else unknown = true
  }
  return [...names, ...(unknown ? ["(unknown field)"] : [])]
}

function invalidRow(
  line: number,
  error: z.ZodError | undefined
): AccountsError {
  const where =
    error === undefined ? "" : ` Fields: ${fieldNames(error).join(", ")}.`
  return new AccountsError(
    "accounts.file-invalid",
    `Refused: line ${line} of the accounts file is not a JSON object with exactly the fields ${FIELDS.join(", ")} (id a UUID, email not empty, createdAt ISO 8601 or null).${where} Fix that line and run again. Nothing changed.`
  )
}

function parseRow(value: unknown, line: number): ImportedAccount {
  const r = ImportedAccountSchema.safeParse(value)
  if (!r.success) throw invalidRow(line, r.error)
  return r.data
}

/**
 * Parses a JSON Lines accounts file: one object per line, the closed schema
 * {@link ImportedAccount}; a single final newline is allowed, any other empty
 * line is refused. Throws `accounts.file-invalid` naming the line number and
 * field names only, never the text of the line or a parser message.
 */
export function parseAccountsFile(text: string): ImportedAccount[] {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()
  return lines.map((raw, index) => {
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      // Без `cause`: текст розбору несе байти рядка
      throw invalidRow(index + 1, undefined)
    }
    return parseRow(value, index + 1)
  })
}

function poolOf(auth: AccountImportAuth): QueryPool {
  const db = auth.options.database as Partial<QueryPool> | undefined
  if (typeof db?.query !== "function")
    throw new AccountsError(
      "accounts.auth-pool",
      "Refused: the Better Auth instance must be built with a `pg` pool as `database`. Build the instance as the application does (`database: pool`) and run again. Nothing changed."
    )
  return db as QueryPool
}

/** Whether `error` or a cause of it is the provision refusal for an invalid user. */
function isUserInvalid(error: unknown): boolean {
  for (let e = error, i = 0; e !== undefined && e !== null && i < 8; i++) {
    if (sqlstateOf(e) === COMMAND_CORE_ERRORS.userInvalid.errcode) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}

/**
 * Imports accounts without passwords. Before any write it checks every row
 * (all or nothing): `accounts.id-not-accepted`, `accounts.duplicate`,
 * `accounts.provisioning-missing`, `accounts.email-taken`,
 * `accounts.id-taken`. Then each row is its own transaction: `deleted` rows
 * leave no account and an invalid Users row, existing accounts with the same
 * email are `present`, others are written (the platform trigger provisions
 * identity and Users). A non-deleted row whose Users row is invalid refuses
 * with `accounts.user-invalid`; rerunning the same file completes an
 * interrupted import. Messages carry line numbers and ids, never emails.
 */
export async function importAccounts(input: {
  auth: AccountImportAuth
  accounts: readonly ImportedAccount[]
}): Promise<AccountImportReport> {
  const pool = poolOf(input.auth)
  const rows = input.accounts.map((a, i) => parseRow(a, i + 1))

  const seenIds = new Map<string, number>()
  const seenEmails = new Map<string, number>()
  rows.forEach((row, i) => {
    const line = i + 1
    if (!isAcceptedAccountId(row.id))
      throw new AccountsError(
        "accounts.id-not-accepted",
        `Refused: line ${line} has an \`id\` that is not a UUID of version 1 to 5 with an RFC 9562 variant, so Better Auth would replace it and data keys would lose their reference. Use such a UUID in that line. Nothing changed.`
      )
    const email = row.email.toLowerCase()
    const first = seenIds.get(row.id) ?? seenEmails.get(email)
    if (first !== undefined)
      throw new AccountsError(
        "accounts.duplicate",
        `Refused: line ${line} repeats the \`id\` or the email (any letter case) of line ${first}; each account may appear once. Remove one of the two lines. Nothing changed.`
      )
    seenIds.set(row.id, line)
    seenEmails.set(email, line)
  })

  const triggers = await pool.query(
    `SELECT tgname FROM pg_trigger
      WHERE tgrelid = $1::regclass
        AND tgname = ANY($2::text[]) AND NOT tgisinternal
        AND tgenabled IN ('O', 'A')`,
    [USER_RELATION, [PROVISION_TRIGGER, INVALIDATE_TRIGGER]]
  )
  const enabled = new Set(triggers.rows.map((r) => String(r.tgname)))
  const missing = [PROVISION_TRIGGER, INVALIDATE_TRIGGER].filter(
    (name) => !enabled.has(name)
  )
  if (missing.length > 0)
    throw new AccountsError(
      "accounts.provisioning-missing",
      `Refused: ${USER_RELATION} has no enabled platform trigger ${missing.map((n) => `\`${n}\``).join(", ")}, so imported accounts would get no identity and no Users row, or a \`deleted\` row would leave its Users row valid. The import needs the platform triggers, which exist only together with the "Users" catalog. Run \`simetra plan\` and \`simetra apply\` with metadata that has this catalog, then run the import again. Nothing changed.`
    )

  const existing = await pool.query(
    `SELECT id::text AS id, lower(email) AS email FROM ${USER_RELATION}
      WHERE id::text = ANY($1::text[]) OR lower(email) = ANY($2::text[])`,
    [[...seenIds.keys()], [...seenEmails.keys()]]
  )
  const byId = new Map<string, string>()
  const byEmail = new Map<string, string>()
  for (const r of existing.rows) {
    byId.set(String(r.id).toLowerCase(), String(r.email))
    byEmail.set(String(r.email), String(r.id).toLowerCase())
  }
  const present = new Set<string>()
  rows.forEach((row, i) => {
    const line = i + 1
    const email = row.email.toLowerCase()
    const id = row.id.toLowerCase()
    const idEmail = byId.get(id)
    const emailId = byEmail.get(email)
    if (emailId !== undefined && emailId !== id)
      throw new AccountsError(
        "accounts.email-taken",
        `Refused: the email of line ${line} (id ${row.id}) already belongs to an account with another \`id\`, and a second account would break the data keys of one of them. Fix the \`id\` or the email in that line, or remove the other account. Nothing changed.`
      )
    if (idEmail !== undefined && idEmail !== email)
      throw new AccountsError(
        "accounts.id-taken",
        `Refused: the \`id\` of line ${line} (${row.id}) already belongs to an account with another email, so it would be a different person under the same data keys. Fix the \`id\` or the email in that line. Nothing changed.`
      )
    if (idEmail !== undefined) present.add(row.id)
  })

  let ctx: AccountWriteContext | undefined
  const report: AccountImportReport = {
    written: [],
    present: [],
    deleted: [],
    unverified: [],
  }
  for (const [i, row] of rows.entries()) {
    if (!row.deleted && present.has(row.id)) {
      report.present.push(row.id)
      continue
    }
    try {
      ctx ??= await input.auth.$context
      await writeAccount(ctx, {
        id: row.id,
        email: row.email,
        name: row.name ?? "",
        emailVerified: row.emailVerified,
        ...(row.createdAt === null
          ? {}
          : { createdAt: new Date(row.createdAt) }),
        deleted: row.deleted,
      })
    } catch (error) {
      if (!isUserInvalid(error)) throw error
      // Для рядка `deleted` відмова провізії — уже досягнутий кінцевий стан
      if (row.deleted) {
        report.deleted.push(row.id)
        continue
      }
      throw new AccountsError(
        "accounts.user-invalid",
        `Refused: line ${i + 1} (id ${row.id}) is a user the Users table marks invalid, and the platform does not bind a new identity to an invalid user. Clear \`invalid\` by saving the Users row, then run the same file again; rows before this line are already written. This line changed nothing.`
      )
    }
    if (row.deleted) report.deleted.push(row.id)
    else {
      report.written.push(row.id)
      if (!row.emailVerified) report.unverified.push(row.id)
    }
  }
  return report
}
