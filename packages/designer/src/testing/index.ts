import { TestingError } from "./errors"

// Вхід — лише для розробки й тестів: у production-збірці він має впасти
// одразу під час імпорту, а не під час першого виклику функції. Перевірка
// стоїть першою, до будь-якого іншого коду входу.
if (process.env.NODE_ENV === "production") {
  throw new TestingError(
    "testing.production",
    "@simetrajs/designer/testing is for development and tests only and must not be imported in production."
  )
}

export { TestingError } from "./errors"
export {
  assertDevelopmentDatabase,
  assertLocalHost,
  type DevelopmentClient,
} from "./development"
export type {
  TestingAuth,
  TestingAuthContext,
  TestingAuthCookieAttributes,
  TestingAuthFactory,
} from "./auth-pool"
export {
  createTestSession,
  createTestUser,
  type TestSession,
  type TestSessionCookie,
  type TestUser,
} from "./identity"
export { createTestMailbox, type TestMail, type TestMailbox } from "./mailbox"
export { addMember } from "./member"
export {
  createTestRuntime,
  type TestRuntime,
  type TestUserRuntime,
} from "./runtime"
export {
  createRunDatabase,
  prepareRunTemplate,
  type RunDatabase,
  type RunDatabaseUrls,
  type RunTemplate,
  type TestingLogins,
} from "./run-database"
export { startSignalStand, type SignalStand } from "./signal-stand"
export { VIEW_SELECTORS } from "./view-selectors"
