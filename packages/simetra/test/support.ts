// Єдина точка, через яку тести @simetrajs/designer беруть фікстури `simetra`
// — лише реекспорти, без логіки. Тека `test/` не
// входить в `exports` пакета, тож виробничий код designer її не імпортує —
// це тримає лінт-зона `packages/designer/eslint.zones.js`.
export {
  readReferenceDomain,
  REFERENCE_METADATA,
} from "../src/compiler/__tests__/fixtures/reference-domain"
export * from "../src/compiler/__tests__/helpers"
export * from "../src/model/runtime/__tests__/rich-text-cases"
export * from "../src/model/runtime/__tests__/emptiness-cases"
export {
  STARTER_KIT_SAMPLE,
  UNKNOWN_NODE_SAMPLE,
} from "../src/model/runtime/__tests__/rich-text-sample"
export * from "../src/compiler/__tests__/fixtures/mark-propagation"
export * from "../src/compiler/__tests__/fixtures/promotion"
export {
  ATTACHMENTS_TABLE,
  CHECKLIST_TABLE,
  COMMENT_FILE,
  COMMENT_TABLE,
  ORG_ADMIN_ID,
  ORG_CAPPED_ID,
  ORG_SCOPE_KIND,
  PROJECT_FILE,
  ORG_KIND_ID,
  PROJECT_TICKET_WRITER_ID,
  adminRoles,
  cappedRoles,
  commandCoreLayer,
  containerChain,
  GAUGE_FILE,
  gaugeCasLayer,
  gaugeRichTextLayer,
  gaugeLineCheckLayer,
  GAUGE_LOG_FILE,
  GAUGE_LOG_TABLE,
  GAUGE_TABLE,
  GAUGE_WRITER_ID,
  GLOBAL_ADMIN_ID,
  GLOBAL_FOUNDER_ID,
  INVITATIONS,
  LANGUAGES_FILE,
  LANGUAGES_TABLE,
  languagesLayer,
  MEMBER_CREATOR_ID,
  MEMBER_FILE,
  MEMBER_FOCUS,
  MEMBER_REGIONS,
  memberScopedReferences,
  MEMBER_EDITOR_ID,
  MEMBER_TITLE,
  memberCreator,
  RIGHTS_ADMIN_ID,
  rightsAdminReadingMembers,
  runtimeValuesLayer,
  readQueryLayer,
  REPLY_FILE,
  REPLY_NOTE_FILE,
  REPLY_NOTE_TABLE,
  REPLY_TABLE,
  noteCopyLayer,
  policyDomain,
  requiredMemberAttribute,
  ROLE_FILE,
  ticketMoveToHandler,
  ticketParentHandler,
  ticketNoticeHandler,
  ticketTree,
  withSql,
  type HandlerFixture,
  promotableTaskNote,
  refAttribute,
  TASK_FILE,
  TASK_NOTE_ADOPTED_TABLE,
  PROJECT_READER_ID,
  TASK_VIEWER_ID,
  taskNoteMapping,
  TICKET_CHECKLIST_TABLE,
  TICKET_OWN_WRITER_ID,
  TICKET_READER_ID,
  TICKET_REGION_WRITER_ID,
  TICKET_TABLE,
  TICKET_TARGETS_READER_ID,
  TICKET_WRITER_ID,
  TENANT_AUDITOR_ID,
  TENANT_OPERATOR_ID,
  TENANT_OWNER_ID,
  TENANT_READER_ID,
  tenantOperator,
  tenantSelfService,
  writableRegister,
  wideBigintLayer,
  wideBigintNames,
  writeRoles,
  type Layer,
} from "../src/compiler/__tests__/fixtures/rights"
export * from "../src/schema/__tests__/fixtures/e1-fixtures"
export { SNAPSHOT_TABLES } from "../src/compiler/rights/actor-snapshot"
export {
  fakeDatabase,
  type Answer,
  type Script,
} from "../src/server/__tests__/fake-database"
export { planNodes } from "./db/explain-plan"
export { authLoginRole, signUp } from "./db/auth"
export {
  invitationSecret,
  leaksSecret,
  type InvitationSecret,
} from "./db/invitation-secret"
export { insertOrphan, profileLayer } from "./db/rights-seed"
export * from "./db/connection"
export * from "./db/outside-column.support"
export { devSecret, LOGIN_SECRETS_FILE, testStack } from "./db/profile"
export { createRunBucket, deleteRunBucket } from "./db/external"
export { s3Of } from "./db/s3"
export * from "./db/postgres-cluster"
export * from "./db/fingerprint"
export { readCatalog, type CatalogShape, type CatalogTable } from "./db/catalog"
export { migrateBetterAuth } from "./db/better-auth"
export { prepareStackIdentity } from "./db/better-auth-cli"
