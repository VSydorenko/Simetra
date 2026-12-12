/**
 * Error thrown by the `@simetrajs/designer/testing` entry. `code` is a stable
 * `testing.*` identifier to branch on; the message is for humans.
 */
export class TestingError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "TestingError"
    this.code = code
  }
}
