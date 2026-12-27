// Base types
export {
  NUMBER_INTEGER_LENGTH,
  NUMBER_MAX_LENGTH,
  NUMBER_PERIODICITIES,
  NUMBER_TYPES,
  NUMBERING_DEFAULTS,
  numberingSettingsSchema,
  numeratorSchema,
  type NumberPeriodicity,
  type NumberType,
  type NumberingSettings,
  type NumberingSettingsInput,
  type Numerator,
} from "./numerator"
export { localizedStringSchema, type LocalizedString } from "./localized-string"
export {
  METADATA_KINDS,
  metadataKindSchema,
  type MetadataKind,
} from "./metadata-kind"
export { metadataRefSchema, type MetadataRef } from "./metadata-ref"
export {
  attributeSchema,
  catalogAttributeSchema,
  choiceConditions,
  documentAttributeSchema,
  effectiveMaxBytes,
  type Attribute,
  type CatalogAttribute,
  type ChoiceCondition,
  type DocumentAttribute,
} from "./attribute"
export {
  PLATFORM_SCHEMA,
  PLATFORM_STATE_TABLES,
  appSchemaNameSchema,
} from "./pg-schema"
export { tabularSectionSchema, type TabularSection } from "./tabular-section"
export {
  DEFAULT_SAVE_MODE,
  SAVE_MODES,
  saveModeSchema,
  type SaveMode,
} from "./save-mode"
export {
  OBJECT_EVENTS,
  objectEventSchema,
  objectEventsSchema,
  type ObjectEvent,
  type ObjectEventName,
} from "./object-events"
export {
  DEFAULT_SEARCH_MODE,
  SEARCH_MODES,
  searchSchema,
  type Search,
  type SearchMode,
} from "./search"
export {
  compositeIndexesSchema,
  type CompositeIndexes,
} from "./composite-index"
export {
  objectHeaderShape,
  standardAttributeOverridesSchema,
} from "./object-header"
export {
  metadataIdSchema,
  objectNameSchema,
  elementNameSchema,
  physicalNameSchema,
  MAX_PHYSICAL_NAME_BYTES,
  ATTRIBUTE_CASES,
  matchesAttributeCase,
  toSnakeCase,
  logicalObjectName,
  logicalElementName,
  CODE_NAME_MAX,
  codeNameSchema,
  iconNameSchema,
  type MetadataId,
  type AttributeCase,
} from "./identity"
export {
  ELEMENT_ID_SEPARATOR,
  elementIdSchema,
  parseStandardElementId,
  relatedListId,
  isStandardCommandId,
  standardCommandId,
  standardElementId,
} from "./element-id"
export {
  LOGICAL_TYPES,
  NUMERIC_TYPES,
  UUID_TEXT,
  valueTypeShape,
  refineValueType,
  isScalarDefault,
  defaultMayRepeat,
  defaultViolatesValueChecks,
  violatedBound,
  sumDecimals,
  type NumberBound,
  isDate,
  isDateTime,
  normalDateTime,
  isWithinType,
  scalarValueRule,
  takesScalarLiteral,
  jsonScalarSchema,
  jsonScalarRecordSchema,
  jsonScalarOrListSchema,
  type DefaultValue,
  type JsonScalar,
  type JsonScalarOrList,
  type LogicalType,
  type ValueType,
} from "./value-type"
export { SCHEMA_RULES, type SchemaRule } from "./rules"
export {
  FORM_ARRANGEMENTS,
  FORM_DEPTH_MAX,
  FORM_ELEMENT_TYPES,
  FORM_ELEMENTS_MAX,
  FORM_NESTING,
  FORM_ROOT_CHILDREN,
  FORM_THRESHOLD_DEFAULT,
  formSchema,
  type Form,
  type FormElement,
  type FormElementType,
} from "./form"
export {
  FORM_LAYER_OPERATIONS_MAX,
  FORM_LAYER_STRING_MAX,
  FORM_LAYER_VALUES_MAX,
  FORM_LAYER_VERSION,
  formLayerSchema,
  type FormLayer,
  type FormLayerOperation,
} from "./form-layer"
export { visibleWhenSchema, type VisibleWhen } from "./visible-when"
export {
  COMMAND_PLACEMENTS,
  OPEN_MODES,
  interfaceCommandSchema,
  listDeclarationSchema,
  presentationSchema,
  slotContributionSchema,
  type InterfaceCommand,
  type ListDeclaration,
  type OpenMode,
  type Presentation,
  type SlotContribution,
} from "./presentation"
export { STORAGE_MAX_BYTES, storageSchema, type Storage } from "./storage"

// Metadata types
export {
  DEFAULT_MAIN_PRESENTATION,
  catalogSchema,
  type Catalog,
} from "./catalog"
export { documentSchema, type Document, type MovementDecl } from "./document"
export {
  enumerationSchema,
  enumValueSchema,
  type Enumeration,
  type EnumValue,
} from "./enumeration"
export {
  informationRegisterSchema,
  type InformationRegister,
} from "./information-register"
export {
  accumulationRegisterSchema,
  resourceSchema,
  type AccumulationRegister,
  type AccumulationResource,
} from "./accumulation-register"
export { constantSchema, type Constant } from "./constant"
export {
  accessDimensionSchema,
  accessMappingSchema,
  accessSchema,
  assignedOnSchema,
  assignmentSourceSchema,
  containerBindingSchema,
  customActionSchema,
  customActionsSchema,
  extentSchema,
  grantEntryForm,
  grantEntrySchema,
  membershipSourceSchema,
  objectSelectorSchema,
  ownershipSchema,
  rightsCarrierSchema,
  rightsSetSchema,
  roleAssignedOnSchema,
  roleSchema,
  setGrantEntrySchema,
  sourceConditionSchema,
  type AccessDimension,
  type AccessMapping,
  type AssignedOn,
  type AssignmentSource,
  type CustomAction,
  type Extent,
  type GrantEntry,
  type MembershipSource,
  type ObjectSelector,
  type RightsCarrier,
  type SourceCondition,
  type RightsSet,
  type Role,
  type RoleAssignedOn,
  type SetGrantEntry,
} from "./rights"
export {
  customTableSchema,
  customTableColumnSchema,
  type CustomTable,
  type CustomTableColumn,
  type Deferrable,
  type PgQualifiedName,
  type RowLevelSecurity,
} from "./custom-table"
export {
  MEMBERSHIP_SET_FUNCTION,
  NO_SCOPE,
  scopeKindSchema,
  type ScopeKind,
} from "./scope"
export {
  PUBLIC_READ_PURPOSES,
  PUBLIC_READ_ROLES,
  parsePublicRead,
  publicReadConditionalSchema,
  publicReadSchema,
  type PublicRead,
  type PublicReadRole,
} from "./public-read"
export { pgEnumSchema, type PgEnum } from "./pg-enum"
export {
  DELETE_EVENTS,
  SUBSCRIPTION_EVENTS,
  eventSubscriptionSchema,
  type EventSubscription,
  type SubscriptionEvent,
} from "./event-subscription"
export {
  interfaceComponentParameterSchema,
  interfaceComponentReadQuerySchema,
  interfaceComponentSchema,
  type InterfaceComponent,
  type InterfaceComponentParameter,
} from "./interface-component"
export {
  subsystemItemSchema,
  subsystemSchema,
  type Subsystem,
  type SubsystemItem,
} from "./subsystem"
export {
  REPORT_FORMULA_FORMS,
  reportAggregateMeasureSchema,
  reportDerivedMeasureSchema,
  reportFieldSchema,
  reportMeasureSchema,
  reportSchema,
  reportSourceSchema,
  reportVariantSchema,
  type Report,
  type ReportAggregateMeasure,
  type ReportDerivedMeasure,
  type ReportField,
  type ReportMeasure,
  type ReportSource,
  type ReportVariant,
} from "./report"

// Debt ratchet of verbatim SQL
export { SQL_DEBT_FILE, sqlDebtSchema, type SqlDebt } from "./sql-debt"

// Declarations of SQL functions
export {
  FUNCTIONS_FILE_SUFFIX,
  SQL_FUNCTION_CALLERS,
  sqlFunctionDeclarationSchema,
  sqlFunctionsFileSchema,
  type SqlFunctionCaller,
  type SqlFunctionDeclaration,
  type SqlFunctionsFile,
} from "./sql-functions"

// Project
export {
  BUILT_IN_LIST_VIEW,
  projectSchema,
  sortLanguageOf,
  COMMAND_SETTING,
  NUMBER_PREFIX_SETTING,
  DOCUMENT_DAY_SETTING,
  TOUCHED_KEYS_SETTING,
  RIGHTS_MAINTENANCE_SETTING,
  LOGIN_ROLE_PARENTS,
  PLATFORM_ROLES_NOT_PURPOSES,
  LOGIN_ROLE_SETTINGS,
  LOGIN_ROLE_REQUEST_PURPOSES,
  loginRoleParentNames,
  PLATFORM_LOGIN_ROLES,
  PLATFORM_ROLES,
  PLATFORM_SETTING_PREFIX,
  PROTECTED_SESSION_SETTINGS,
  HEAD_READABLE_SETTINGS,
  PINNED_SESSION_SETTINGS,
  PROVIDER_API_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  PROVIDER_EVENT_SOURCES,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_SCHEMAS,
  PROVIDER_EXPRESSION_FUNCTIONS,
  PROVIDER_FUNCTIONS,
  SESSION_CLAIMS_SETTING,
  SUPABASE_NAMES,
  type ApiRolePurpose,
  type CommandContext,
  type GrantPurpose,
  type IdentityNameSource,
  type IdentitySource,
  type PlatformLoginPurpose,
  type PlatformRolePurpose,
  type ProviderApiRoles,
  type ProviderEventSource,
  type Project,
  type RequestRolePurpose,
} from "./project"
