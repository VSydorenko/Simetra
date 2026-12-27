import {
  DEFAULT_SEARCH_MODE,
  type Search,
  type SearchMode,
} from "../schemas/search"
import { DEFAULT_SAVE_MODE, type SaveMode } from "../schemas/save-mode"
import type { CustomTable } from "../schemas/custom-table"
import type { MetadataKind } from "../schemas/metadata-kind"
import { accumulationRegisterKind } from "./accumulation-register"
import { catalogKind } from "./catalog"
import { constantKind } from "./constant"
import {
  customTableKind,
  isUuidColumn,
  singleUuidKeyColumn,
} from "./custom-table"
import { documentKind } from "./document"
import { enumerationKind } from "./enumeration"
import { eventSubscriptionKind } from "./event-subscription"
import { interfaceComponentKind } from "./interface-component"
import { informationRegisterKind } from "./information-register"
import { numeratorKind } from "./numerator"
import { pgEnumKind } from "./pg-enum"
import { reportKind } from "./report"
import { rightsSetKind } from "./rights-set"
import { roleKind } from "./role"
import type { KindDefinition } from "./standard"
import { subsystemKind } from "./subsystem"

export { isUuidColumn, singleUuidKeyColumn }
export {
  conditionLeaves,
  formElements,
  presentationDuplicateElements,
} from "./presentation"
export {
  RIGHTS_COLUMNS,
  RIGHTS_DELTA_SECTION,
  USER_PLATFORM_COLUMNS,
  USER_KINDS,
  SERVICE_USER_KINDS,
  type UserKind,
  type ServiceUserKind,
  filePlatformColumns,
  predefinedNameColumn,
  userPlatformColumns,
} from "./catalog"

export {
  PLATFORM_ACTIONS,
  acceptInvitationAction,
  provisionPrincipalMemberAction,
  provisionPrincipalUsersAction,
  STANDARD_ACTIONS,
  TWO_WAY_ACTIONS,
  actionRequires,
  markDeletionAction,
  postAction,
  closeRequires,
  transitionWrittenColumns,
  type ActionEffects,
  type Dml,
  type KindAction,
  type RightsExtentForm,
  type StandardAction,
} from "./actions"

export {
  authorColumns,
  deletionMarkColumn,
  keyColumn,
  lineNumberColumn,
  monthColumn,
  movementTypeColumn,
  periodColumn,
  postedColumns,
  publicationCarriers,
  recorderColumns,
  recorderMomentColumn,
  publishedColumn,
  serviceDateColumns,
  singletonColumn,
  standardLogicalName,
  tabularParentColumn,
  TURNOVER_PERIODICITIES,
  versionColumn,
  type FoundElementReference,
  type FoundFormula,
  type FoundProjectReference,
  type FoundReference,
  type IdentifiedElement,
  type KindDefinition,
  type EffectiveNumbering,
  type NumberingAssignment,
  type ReferenceRole,
  type RegisterKeySpec,
  type RightsSystemCatalog,
  type RoleBodyFormat,
  type RoleLanguageState,
  type StandardColumnDef,
  type StandardTabularSectionDef,
  type SubscriptionSpec,
  type TurnoverPeriodicity,
  type VirtualTableKind,
  type WritePattern,
} from "./standard"

/**
 * Єдине місце знань про вид (спека П2 §8.1): кожне розгалуження за видом
 * читає цей запис, а новий вид — це новий запис плюс тести. Порядок ключів —
 * порядок METADATA_KINDS.
 */
export const KIND_REGISTRY: Readonly<Record<MetadataKind, KindDefinition>> = {
  Catalog: catalogKind,
  Document: documentKind,
  Enumeration: enumerationKind,
  InformationRegister: informationRegisterKind,
  AccumulationRegister: accumulationRegisterKind,
  Constant: constantKind,
  CustomTable: customTableKind,
  PgEnum: pgEnumKind,
  EventSubscription: eventSubscriptionKind,
  RightsSet: rightsSetKind,
  Role: roleKind,
  Numerator: numeratorKind,
  InterfaceComponent: interfaceComponentKind,
  Subsystem: subsystemKind,
  Report: reportKind,
}

const KINDS_BY_DIR = new Map(
  Object.values(KIND_REGISTRY).map((def) => [def.dir, def])
)

/** Вид за текою `metadata/<тека>/`: тека задає очікуваний вид файлу. */
export function kindByDir(dir: string): KindDefinition | undefined {
  return KINDS_BY_DIR.get(dir)
}

/** Дія виду, що пише рухи: документ, який проводиться. */
const POST_ACTION = "post"

/**
 * Чи вид проводиться (пише рухи в регістри). Факт реєстру, що його читають і
 * перевірка реєстратора, і розбір `.sql`, тож назви дії ніхто не дублює.
 */
export function postsMovements(kind: MetadataKind, obj: unknown): boolean {
  return KIND_REGISTRY[kind]
    .actions(obj)
    .some((action) => action.name === POST_ACTION)
}

/**
 * Чи очікується в об'єкта мітка виду: вид її має (факт реєстру), а прийнята
 * таблиця — лише з єдиним uuid-ключем, бо без нього на неї не посилається
 * жодна `Ref`-пара й мітці нема що розрізняти.
 */
export function expectsKindLabel(kind: MetadataKind, data: unknown): boolean {
  const def = KIND_REGISTRY[kind]
  if (def.kindLabel !== true) return false
  if (!def.declared) return true
  const table = data as Partial<CustomTable>
  return (
    Array.isArray(table.columns) &&
    singleUuidKeyColumn(table as CustomTable) !== undefined
  )
}

/** Effective search of an object: the fields to search by and the mode. */
export interface EffectiveSearch {
  fields: readonly string[]
  mode: SearchMode
}

/**
 * Effective search fields of an object, the single source for the compiler
 * and the client catalog. Declared `fields` win; otherwise the object's main
 * attribute and the ones beside it from the registry. `undefined` — the kind has no search
 * or the object has no search fields at all.
 */
export function effectiveSearch(
  kind: MetadataKind,
  obj: { search?: Search | undefined }
): EffectiveSearch | undefined {
  const def = KIND_REGISTRY[kind]
  if (def.search === undefined || def.searchDisabled?.(obj) === true) {
    return undefined
  }
  const main = def.mainAttribute?.(obj)
  const fields = obj.search?.fields ?? [
    ...new Set([
      ...(main === undefined ? [] : [main]),
      ...(def.searchBeside?.(obj) ?? []),
    ]),
  ]
  if (fields.length === 0) return undefined
  return { fields, mode: obj.search?.mode ?? DEFAULT_SEARCH_MODE }
}

/**
 * Effective save mode of an object, the single source for the compiler and the
 * client catalog: the object's own `saveMode`, else the kind's default from the
 * registry, else `explicit`.
 */
export function effectiveSaveMode(
  kind: MetadataKind,
  obj: { saveMode?: SaveMode | undefined }
): SaveMode {
  return obj.saveMode ?? KIND_REGISTRY[kind].saveMode ?? DEFAULT_SAVE_MODE
}
