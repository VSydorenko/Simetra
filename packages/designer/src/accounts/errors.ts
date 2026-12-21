/**
 * Error of the account write core and the account import. `code` is a stable
 * `accounts.*` identifier to branch on; the message is for humans and never
 * carries an email, an id or a text of the input row.
 */
export class AccountsError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "AccountsError"
    this.code = code
  }
}
