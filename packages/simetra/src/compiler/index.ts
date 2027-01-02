export {
  COMPILER_RULES,
  diagnostic,
  isRepairError,
  sortDiagnostics,
  valueAt,
  type CompilerRule,
  type Diagnostic,
  type DiagnosticParams,
  type Position,
  type Range,
  type RuleCode,
  type Severity,
} from "./diagnostics"
export {
  MESSAGES,
  renderMessage,
  type MessageEntry,
  type OutOfScopeReason,
} from "./messages"
export {
  compile,
  currentDebt,
  formPolicies,
  type CompileOptions,
  type CompileResult,
  type CompiledModel,
  type CompiledPolicyFunction,
  type CompiledScopeKind,
  type SourceObject,
} from "./compile"
export { OBJECT_CODE_SUFFIXES } from "./companion-files"
export { accessPolicyNames, withColumnReads } from "./access-units"
export { adoptedLayer } from "./adopted-layer"
export { adoptedReferenceGrant } from "./adopted-references"
export { readProjectFile } from "./stages/files"
export { metadataRights } from "./pipeline"
export type { ResolvedReference } from "./stages/identity"
export type { CreationNode } from "./sql/dependencies"
export {
  grantRoles,
  hasFixedBody,
  isMovementQuery,
  platformFunctionSignatures,
  readSqlUnits,
  withoutLocations,
  FUNCTION_CLASSES,
  type SqlSource,
  type SqlUnit,
  type VerbatimUnit,
} from "./sql/units"
export {
  catalogSignatureKey,
  functionKey,
  identityKey,
  identityParts,
  keyIdentity,
  qualifiedName,
  splitIdentity,
  unitIdentity,
  unquoteIdent,
} from "./sql/identity"
export {
  byteOffsets,
  loadSqlParser,
  relationNameText,
  type SqlParser,
} from "./sql/parse"
export { IDENTITIES_TABLE } from "./platform/identities"
export {
  IDENTITY_TRIGGERS,
  INVALIDATE_TRIGGER,
  platformSchemaGrants,
  PROVISION_TRIGGER,
} from "./platform/units"
export {
  platformInstall,
  grantAtoms,
  type PlatformInstall,
} from "./platform/install"
export {
  platformRecogniser,
  type PlatformRecogniser,
  type PlatformReference,
  type RecognisedUnit,
} from "./platform/recogniser"
export { callersOfRole, executeGrants } from "./sql/execute-grants"
export { isExternalRole } from "./sql/external-roles"
export type { PolicyFunction } from "./sql/policy-functions"
export {
  PUBLIC,
  defaultPrivilegeFacts,
  grantFacts,
  granteeNames,
  type GrantFact,
} from "./sql/grant-facts"
export { guardArgsOf, type GuardArgs } from "./sql/guard-of"
export {
  AUTHOR_FUNCTION,
  authorTriggerName,
  authorUpdateTriggerName,
} from "./author-units"
export { dollarTag } from "./movement-functions"
export { folderLinesNames, hierarchyNames } from "./hierarchy-units"
export { languageStateNames } from "./language-state-units"
export {
  NUMBER_ASSIGN_FUNCTION,
  numberingArgsFit,
  numberingKindOf,
  emptyNumberSql,
  numberedTables,
  registrySourceOf,
  renderNumberingTrigger,
  triggerArgs,
  type NumberingTable,
} from "./numbering-units"
export {
  NUMBERS_TABLE,
  REGISTRY_LIST,
  numberExhausts,
  numeratorSeed,
  registryDelete,
  registryInsert,
  registrySelect,
} from "./numbering-sql"
export { NUMBERS, NUMBER_COUNTERS } from "./platform/numbering-tables"
export {
  SHARED_TRIGGER_FUNCTIONS,
  platformTriggers,
  renderModelIndependentLayer,
  renderSharedTriggerFunctions,
  type PlatformTrigger,
  type PlatformTriggerFamily,
} from "./platform-triggers"
export {
  GENERATOR_FATE,
  PLATFORM_FAMILY_FATE,
  type AdoptionFate,
  type AdoptionLayer,
  type FamilyFate,
} from "./adoption-fate"
export { KEY_FUNCTION, keyColumnOf, keyTriggerNames } from "./key-units"
export {
  MECHANICS_FUNCTION,
  ROW_VERSION_COLUMN,
  ROW_VERSION_SEQUENCE,
  ROW_VERSION_SETTING,
  authorTableColumns,
  contentChangeCondition,
  mechanicsTables,
  mechanicsTriggerName,
  mechanicsUpdateTriggerName,
} from "./mechanics-units"
export {
  PLATFORM_BEFORE_ROW_LABELS,
  platformBeforeTriggerName,
  type PlatformBeforeRowLabel,
} from "./before-trigger-names"
export {
  carrierBackfillStatements,
  carrierFunctionNames,
  carrierTriggerNames,
  type CarrierBackfillStatement,
} from "./rights/carrier-units"
export {
  effectsFunctionName,
  effectsTriggerNames,
} from "./rights/effects-names"
export {
  grantTargetKeys,
  ownsTarget,
  platformGrantTargets,
} from "./function-execute"
export { callsNextval } from "./sql/expression-calls"
export { reparsedPrint } from "./sql/reparsed-print"
export { closedShellProblem, extensionSchema } from "./sql/closed-forms"
export { isSecurityDefiner, isTriggerFunction } from "./sql/definer-reads"
export {
  deferredExposure,
  type DeferredDependent,
  type DeferredExposure,
  type DeferredObject,
  type DeferredReader,
} from "./deferred-exposure"
export { FUNCTIONS_SCHEMA_FILE } from "./json-schema"
export { loadPlpgsqlParser, type PlpgsqlParser } from "./sql/plpgsql"
export {
  statementTargets,
  triggerFunctionCalls,
  unitPlacement,
  unitSubjectKeys,
  unitTarget,
  unitTargets,
  type UnitSubjectKey,
  type UnitTarget,
} from "./sql/unit-target"
// Вузли дерева розбору, яке віддає `SqlParser`: споживач розбору (адаптер
// двигуна в designer) бере їх звідси, а не тримає другий пін libpg-query
export type {
  Constraint,
  IndexElem,
  IndexStmt,
  Node,
  RangeVar,
} from "libpg-query"
export { mainTableOf, qualified } from "./contracts"
export {
  folderCheckName,
  kindKeyColumns,
  requiredCheckNames,
  sqlLiteral,
  type KindKey,
} from "./stages/model"
export { SECRET_HASH_TABLES } from "./rights/admin-tables"
export { roleTableJoin, sourceConditions } from "./rights/functions"
export { rightsDomainRows } from "./rights/functions"
export { rightsGuardNames } from "./rights/guard-names"
export {
  holderRows,
  type HolderPolicy,
  type HolderSlice,
} from "./rights/holders"
export { isServiceUserSql } from "./rights/service-users"
export {
  findStandardColumn,
  findStyleFreeColumn,
  isStandard,
  standardColumn,
  styleFreeColumn,
} from "./standard-column"
export { rightsLevelOf } from "./rights/system-catalogs"
export type {
  AssignmentSourceContract,
  Contracts,
  MembershipSourceContract,
  PostingContract,
  PredefinedSeedContract,
  QualifiedName,
  RightsLevelKey,
  RegisterContract,
  ResourceMeasure,
  VirtualTableColumn,
  VirtualTableContract,
} from "./contracts"
export type { FolderContract } from "./folders"
export { registerKeyContracts, type RegisterKeyContract } from "./register-keys"
export type { Presentation, PresentationBlock } from "./presentation"
export { emitEntityTypes } from "./codegen"
export { emitInterfaceNames } from "./interface/names"
export { emitObjectForms } from "./interface/object-forms"
export { emitObjectModules } from "./object-modules"
export {
  entityFields,
  type ElementSource,
  type EntityContext,
  type EntityField,
} from "./entity-fields"
export { buildRuntimeCatalog, kernelHashOf } from "./runtime-catalog"
export { buildClientCatalog } from "./client-catalog"
export { memberCheckFunctionName } from "./catalog-command/contracts"
export {
  canonicalSnapshot,
  canonicalize,
  serializeCanonical,
  sha256Hex,
} from "./canonical"
export {
  addElement,
  addElementInput,
  applyChanges,
  changesBetween,
  completeFiles,
  containerTarget,
  conversionClass,
  createObject,
  createObjectInput,
  declareFunction,
  declareFunctionInput,
  deleteElement,
  deleteInput,
  DATA_STEP_KINDS,
  derivePromotionFacts,
  elementTarget,
  fillCalls,
  fixFiles,
  modelFunctions,
  NOW_FUNCTIONS,
  PROMOTION_RECORD_FORMAT,
  promoteInput,
  promoteObject,
  promotionFileName,
  promotionMapping,
  promotionRecordHash,
  promotionRecordSchema,
  recordedFillKind,
  sqlDebtText,
  renameElement,
  renameInput,
  resolveTarget,
  uniqueDifferences,
  type AddElementInput,
  type CompletionOptions,
  type ContainerTarget,
  type ConversionClass,
  type CreateObjectInput,
  type DeclareFunctionInput,
  type DeleteInput,
  type DerivedFacts,
  type ElementTarget,
  type FieldDifference,
  type FileChange,
  type IdSource,
  type ModelFunctions,
  type OperationResult,
  type PromoteInput,
  type PromoteResult,
  type PromotionFacts,
  type PromotionMapping,
  type PromotionObject,
  type PromotionRecord,
  type RenameInput,
  type ResolvedTarget,
  type SchemaPathResolver,
  type UniqueShape,
} from "./operations"
export {
  explainFunction,
  explainObject,
  type Explanation,
  type FunctionExplanation,
} from "./explain"
