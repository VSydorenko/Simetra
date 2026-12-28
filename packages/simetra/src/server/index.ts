import type { AgentRuntime } from "./agent/core"
import type { CommandRuntime } from "./runtime"

export {
  callContextOf,
  contextFieldsOf,
  createCommandRuntime,
  readRoleOf,
  sessionKind,
  type AcceptedInvitation,
  type CommandRuntime,
  type CommandRunOptions,
  type CommandRuntimeOptions,
  type PrincipalEnrollment,
  type PrincipalKeyRecord,
  type ReadPartOutcome,
  type ReadPartsOptions,
  type ReadPartsResult,
  type ReportRequest,
  type Workspace,
} from "./runtime"
export { type FillAnswer, type FillInput } from "./fill"
export { createDataHandler } from "./data-handler"
export { isWriteEnvelope, refusedBeforeCall } from "./write-fate"
export { commandFailureToWire } from "./wire-failure"
export { defaultSink } from "./default-sink"
export {
  diagnosticActorOf,
  diagnosticEventBase,
  emitDiagnostic,
} from "./call-scope"
export {
  type AttachFileInput,
  type CheckUploadInput,
  type UploadLimits,
} from "./files"
export {
  checkRequestOrigin,
  isCanonicalOrigin,
  requestOriginOf,
  type RequestOrigin,
} from "./origin"
export {
  fromPgPool,
  type CommandDatabase,
  type DatabaseClient,
  type PgPoolLike,
} from "./port"
export {
  fromS3Client,
  FileStoreError,
  INSTANCE_MARKER_KEY,
  type FileStore,
  type S3ClientLike,
} from "./file-store"
export {
  fileStorageConfig,
  FileStorageConfigError,
  s3ClientOptions,
  type FileStorageConfig,
  type S3ClientOptions,
} from "./file-storage-config"
export {
  RECONCILE_GRACE_MS,
  type ReconcileLogEntry,
  type ReconcileOptions,
  type ReconcileRefusal,
  type ReconcileReport,
} from "./reconcile"
export {
  AgentUnknownObject,
  AgentWriteRefused,
  agentWriteRefusal,
  createAgentCore,
  OPERATION_VERBS,
  toJson,
  type AgentAttributeDescription,
  type AgentCatalogSummary,
  type AgentColumnDescription,
  type AgentCore,
  type AgentCoreOptions,
  type AgentCorePermissions,
  type AgentObjectAttribute,
  type AgentObjectDescription,
  type AgentObjectSummary,
  type AgentRegisterDescription,
  type AgentRegisterField,
  type AgentRegisterSource,
  type AgentRegisterSummary,
  type AgentRegisterWrite,
  AGENT_ERROR_CODES,
  AGENT_OUTCOMES,
  agentError,
  agentResultToMcp,
  type AgentErrorCode,
  type AgentMcpResult,
  type AgentOutcome,
  type AgentTool,
  type AgentToolAnnotations,
  type AgentToolError,
  type AgentToolResult,
  type AgentToolState,
  type AgentToolSuccess,
  type AgentVerb,
} from "./agent"
export {
  createAgentToolCatalog,
  type AgentToolCatalog,
  type AgentToolCatalogOptions,
} from "./agent-catalog"
// `CommandRuntime` задовольняє структурну межу каталогу: розбіжність
// сигнатур зламає перевірку типів тут, а не в адаптері.
// Лише на рівні типів, без рантайм-інструкції: якщо `CommandRuntime` перестане
// бути `AgentRuntime`, обмеження параметра не пройде перевірку типів.
type CommandRuntimeIsAgentRuntime<T extends AgentRuntime> = T
// Ім'я ніде не вживається: сенс аліаса — лише обмеження параметра вище
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type CommandRuntimeBoundary = CommandRuntimeIsAgentRuntime<CommandRuntime>
