export {
  foreignSequenceRefusals,
  markerTables,
  promotionTransition,
  type PromotionInput,
  type TransitionVerdict,
} from "./transition"
export {
  addedColumns,
  isTableOf,
  ordered,
  renameIntent,
  temporaryNames,
  withFreedColumns,
  withTempNames,
  type RenameIntent,
} from "./intent"
export {
  castProbeQuery,
  preservationPlan,
  preservationQuery,
  preservationTypeRefusals,
  preservationTypeStepRefusals,
} from "./preservation"
export {
  canonicalRenames,
  readEquivalenceObjects,
  type EquivalenceObject,
} from "./equivalence"
export {
  adoptedReplacements,
  classifyRemovals,
  stepConversions,
  unclassifiedRemovals,
  unrealizedObjects,
  unrealizedRenames,
  type Removal,
  type RemovalCover,
} from "./removals"
export {
  accessChanges,
  promotionPermissionItems,
  readAccessDependents,
  type AccessChange,
} from "./access"
export { groupDriftRefusal, promotionDriftRefusal } from "./target-drift"
export { readReservedNames } from "./reserved-names"
export {
  platformReplacements,
  propertyReproductions,
  updateOfNarrowings,
  valueElementColumns,
  withoutRowTextCasts,
  type ColumnName,
} from "./replacements"
export {
  castGuardForms,
  DATA_TRIGGER_MODES,
  dataComputeSql,
  dataCountSql,
  dataFactRefusals,
  dataGuardSql,
  dataPlan,
  dataStepRefusals,
  dataTableStep,
  dataWriteSql,
  functionChangeRefusals,
  readDataFacts,
  readDescendants,
  readWriteSession,
  readTypePresence,
  readUserTriggers,
  readWriteFacts,
  triggerSql,
  typeIdentity,
  withTriggers,
  writeFactRefusals,
  type DataFacts,
  type DataOrigin,
  type DataStepKind,
  type DataTable,
  type DataWriter,
  type GuardForm,
  type PlannedDataTable,
  type TypePresence,
  type WriteFacts,
  type WriteTable,
} from "./data"
export type { CanonicalRename } from "./equivalence"
