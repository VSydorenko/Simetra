/**
 * Error of the account write core and the account import. `code` is a stable
 * `accounts.*` identifier to branch on; the message is for humans and never
 * carries an email or a text of the input row; the import names a row by its
 * line number and id.
 */
export class AccountsError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "AccountsError"
    this.code = code
  }
}
