import {
  buildRuntimeCatalog,
  canonicalize,
  canonicalSnapshot,
  IDENTITY_TRIGGERS,
  identityParts,
  loadSqlParser,
  modelFunctions,
  withoutLocations,
  type CompiledModel,
  type FolderContract,
  type Node,
  type PredefinedSeedContract,
  type PromotionRecord,
  type RuleCode,
  type SqlParser,
  type SqlUnit,
  registerKeyContracts,
  type RegisterKeyContract,
} from "simetra/compiler"
import {
  diffCatalogModels,
  judgeCatalogCompatibility,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_SCHEMAS,
  quoteIdent,
  sortLanguageOf,
  type CatalogModel,
  type PhysicalTable,
  type RuntimeCatalog,
  PLATFORM_VERSION,
} from "simetra/model"
import {
  PROVIDER_INSTALLABLE_EXTENSIONS,
  type DbConnection,
  type EngineAction,
  type EngineDiagnostic,
  type EngineObjectRef,
  type EnginePlan,
  type EngineScope,
  type Extracted,
  type SchemaEngine,
  type ShadowOptions,
} from "../engine"
import { dedupe } from "../engine/desired"
import {
  PLAN_FORMAT,
  stampPlan,
  type HostCompatibility,
  type PlanArtifact,
  type PromotionSection,
} from "./artifact"
import {
  backfillStepRefusals,
  backfillTargetKey,
  backfillTargets,
  backfillWriteTables,
  columnKey,
  planBackfills,
  triggerReplacements,
  readBackfillCounts,
  readBackfillCheckRefusals,
  withNotNullChecks,
  withShownTriggers,
  type BackfillInput,
  type BackfillTarget,
  withoutRowTextCasts,
} from "./backfill"
import { planDerivedColumns } from "./derived-columns"
import {
  appliedNumbering,
  autonumberedTables,
  legacyNumberingDrops,
  numberingSteps,
  rebuiltNumbering,
  type NumberingInput,
  type AppliedNumbering,
} from "./numbering-steps"
import {
  carrierBackfillSteps,
  createdByPlan,
  pendingCarrierCopies,
  type CreatedByPlan,
} from "./carrier-backfill"
import {
  predefinedSeedSteps,
  readSeedTargetRows,
  seedVerdict,
  type SeedVerdict,
} from "./predefined-seed"
import { deferredColumns, type DeferredTableColumn } from "./deferred"
import {
  deferredExposureDiagnostics,
  readDeferredDependents,
} from "./deferred-exposure"
import {
  groupNames,
  groupWrites,
  readGroup,
  rightsOutside,
  unrealizedMove,
  type GroupStart,
} from "./group-plan"
import {
  columnTakers,
  groupStepSettings,
  type GroupDescription,
} from "./group-move"
import { groupRows, type GroupRows } from "./group-rows"
import { judgeGroupRules } from "./group-rules"
import { removalItems } from "./group-rules-text"
import {
  groupSummary,
  readTableParts,
  unforcedTables,
  type GroupRules,
} from "./group-summary"
import {
  readDesiredRules,
  replayGroupRules,
  type ReplayInput,
  type RuleReplay,
  readEquivalenceObjects,
  type EquivalenceObject,
} from "./group-rules-replay"
import { DATA_SETTINGS, withLocalSettings } from "./settings"
import { desiredForApply, type ApplyDesired } from "./desired"
import { applyDiagnostic } from "./diagnostic"
import { driftGate, type DriftVerdict } from "./drift"
import { executePlan, type ExecutablePlan } from "./execute"
import {
  blindWarning,
  planFunctionChecks,
  readBlindFunctions,
  type PlpgsqlCheckMode,
} from "./function-checks"
import {
  compareFingerprints,
  FINGERPRINT_SECTIONS,
  FINGERPRINT_VERSION,
  readFingerprintWithRights,
  readOwners,
  readRights,
  type CatalogFingerprint,
  type FingerprintSection,
  type ObjectOwner,
  type ObjectRights,
} from "./fingerprint"
import { readInvalidObjects } from "./validity"
import { readShadowEnvironment } from "./shadow-environment"
import {
  footprintSubjects,
  footprintTables,
  planFootprint,
  planLocks,
  readLiveForeignKeys,
  readLockRights,
  type FootprintModels,
  type ImplicitLock,
  type TableLock,
} from "./locks"
import { foreignExecute, foreignExecuteDiagnostic } from "./foreign-execute"
import { adoptedTables } from "./harmless-drops"
import { checkOwnerAttributes } from "./owner-gate"
import { checkRoles } from "./platform-roles"
import {
  ApplyConnectionLost,
  ApplyDbError,
  type ApplyDatabase,
  type ApplyTransaction,
} from "./port"
import {
  accessChanges,
  addedColumns,
  adoptedReplacements,
  canonicalRenames,
  castGuardForms,
  classifyRemovals,
  dataFactRefusals,
  dataPlan,
  dataStepRefusals,
  dataTableStep,
  foreignSequenceRefusals,
  platformReplacements,
  propertyReproductions,
  updateOfNarrowings,
  preservationPlan,
  promotionPermissionItems,
  promotionTransition,
  readAccessDependents,
  readDataFacts,
  readTypePresence,
  preservationTypeRefusals,
  preservationTypeStepRefusals,
  readReservedNames,
  promotionDriftRefusal,
  renameIntent,
  withFreedColumns,
  stepConversions,
  unclassifiedRemovals,
  unrealizedRenames,
  valueElementColumns,
  withTempNames,
  withTriggers,
  type CanonicalRename,
  type PlannedDataTable,
  type PromotionInput,
  type TypePresence,
  type RenameIntent,
  type TransitionVerdict,
} from "./promotion"
import { kindLabelReuse, readLabelHolders } from "./kind-labels"
import { registerRefusals, withRegisterChecks } from "./register-keys"
import { readSessionSearchPath } from "./settings"
import { currentDatabaseLocaleRefusal } from "./postgres-cluster"
import { readServerFacts, serverVersionRefusal } from "./server"
import {
  appliedCatalog,
  planPlatformFunctions,
  readAppliedPromotions,
  readApplyState,
  readLedgerHead,
  type AppliedCatalog,
  type ApplyState,
  markerTables,
} from "./state"
import {
  classifySteps,
  comparePermissionItems,
  conditionalToPlain,
  foreignChanges,
  lintSteps,
  redefined,
  requiredPermissions,
  stepId,
  type PermissionItem,
  type PlanAction,
  type PlanStep,
} from "./steps"
import {
  noRightsFacts,
  objectRefs,
  readRightsSourceFacts,
  rightsCatalogEntries,
  fullAccessLossItems,
  rightsSourceDiagnostics,
  rightsSourceInput,
  type RightsOrphans,
} from "./rights-sources"
import { rightsDifference, widenedRights } from "./rights-widening"
import { planRowVersionSteps, rowVersionFirstTables } from "./row-version"
import { appliedStorageSource, storageTables } from "./storage-facts"
import { tableKey } from "./table-key"
import { typeChangeRefusals, typeGuards, type TypeChange } from "./type-guard"
import {
  readWriteFacts,
  readDescendants,
  writeFactRefusals,
  type DataOrigin,
} from "./write-facts"

export interface PlanDatabases {
  /** Ціль і тіні — лише читання. */
  reader: ApplyDatabase
  /** Лише жертовна копія. */
  scratch: ApplyDatabase
}

/**
 * Результат плану. `rightsOrphans` — повний перелік сиріт прав цілі
 * (`docs/architecture/rights-administration.md` «Розгортання: перевірки
 * плану»): з нього клієнт складає пакет очистки, і саме по нього приходить
 * повторним планом, коли застосовувати вже нічого. Відмова переліку не несе.
 */
export type PlanOutcome =
  | {
      status: "planned"
      artifact: PlanArtifact
      diagnostics: EngineDiagnostic[]
      rightsOrphans: RightsOrphans
      /** Відкладені колонки бажаного стану: їх називає вивід `plan`. */
      deferred: DeferredTableColumn[]
    }
  | {
      status: "unchanged"
      diagnostics: EngineDiagnostic[]
      rightsOrphans: RightsOrphans
      deferred: DeferredTableColumn[]
    }
  | { status: "refused"; diagnostics: EngineDiagnostic[] }

/**
 * `planHash` прогону-доказу: копію буде викинуто, тож marker копії не
 * посилається на жоден справжній артефакт.
 */
const PROOF_PLAN_HASH = "proof"

/** Скільки розбіжностей називає відмова точності копії. */
const MISMATCH_PATH_LIMIT = 20

const limited = (paths: readonly string[]): string =>
  paths
    .slice(0, MISMATCH_PATH_LIMIT)
    .concat(paths.length > MISMATCH_PATH_LIMIT ? ["…"] : [])
    .join(", ")

/** Копія не така, як ціль: чим звірено (`how`) і що розійшлося. */
const clonedUnlike = (how: string, detail: string): EngineDiagnostic =>
  applyDiagnostic("plan.clone-mismatch", "error", { how, detail })

/** Скільки об'єктів називає відмова власників; решту дає лише `count`. */
const OWNER_LIMIT = 20

/** Модель, відбиток і дієві права однієї бази, зняті під однією межею. */
interface Witness {
  extracted: Extracted
  fingerprint: CatalogFingerprint
  rights: ObjectRights
}

const refused = (diagnostics: EngineDiagnostic[]): PlanOutcome => ({
  status: "refused",
  diagnostics,
})

const hasError = (diagnostics: readonly EngineDiagnostic[]): boolean =>
  diagnostics.some((d) => d.severity === "error")

/**
 * Коди діагностик витягу, що в плані — попередження, а не відмова.
 * `engine.unrepresentable` каже, що модель каталогу — проєкція для зворотної
 * генерації — не несе властивість бази (опції identity, власник). У плані
 * модель — лише деталь дрейфу й `resultCatalog`: властивість бачить відбиток
 * (платформна спека §6.2), а збіжність перевіряє доказ. У `diff` і
 * `introspect` модель і є результатом, тож там код лишається помилкою.
 */
const PLAN_WARNINGS: ReadonlySet<RuleCode> = new Set<RuleCode>([
  "engine.unrepresentable",
])

const forPlan = (d: EngineDiagnostic): EngineDiagnostic =>
  PLAN_WARNINGS.has(d.code) ? { ...d, severity: "warning" } : d

const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

/**
 * Межа плану — межа моделі ∪ межа з marker (платформна спека §6.2): об'єкти
 * схеми, яку метадані покинули, стають кроками видалення з дозволом, а не
 * мовчазними сиротами поза межею.
 */
function planScope(
  model: EngineScope,
  marker: EngineScope | undefined
): EngineScope {
  return {
    schemas: [...new Set([...model.schemas, ...(marker?.schemas ?? [])])].sort(
      byCodeUnit
    ),
  }
}

const sameScope = (a: EngineScope, b: EngineScope): boolean =>
  JSON.stringify([...a.schemas].sort(byCodeUnit)) ===
  JSON.stringify([...b.schemas].sort(byCodeUnit))

/**
 * Секції, що розійшлися між різними базами: без `owner`, бо ролі сесії копії
 * й тіні можуть бути іншими. Обидва відбитки читає той самий код, тож
 * непорівнянна версія означала б дефект — тоді розбіжні всі секції.
 */
function differingAcross(
  expected: CatalogFingerprint,
  actual: CatalogFingerprint
): FingerprintSection[] {
  const comparison = compareFingerprints(expected, actual, { owner: false })
  return comparison.comparable
    ? comparison.differing
    : FINGERPRINT_SECTIONS.filter((s) => s !== "owner")
}

/**
 * Сторожі й зміни типу кроків одним розбором кожного: відмова побудувати
 * сторожа — окремо, зміни — для детектора залежних і приведень на базі.
 */
function guardedChanges(
  steps: readonly PlanStep[],
  source: CatalogModel,
  parse: SqlParser
): { refusals: EngineDiagnostic[]; changes: TypeChange[] } {
  const refusals: EngineDiagnostic[] = []
  const changes: TypeChange[] = []
  for (const step of steps) {
    const guarded = typeGuards(step, source, parse)
    if ("refusal" in guarded) refusals.push(guarded.refusal)
    else changes.push(...guarded.changes)
  }
  return { refusals, changes }
}

/**
 * Імена таблиці й колонки на цілі за іменами дій двигуна: план із
 * промоцією будує дії з копії після кроків наміру, а ціль ще в старих.
 */
interface TargetNames {
  table: (t: TableName) => TableName
  /** `table` — ім'я дії. */
  column: (table: TableName, column: string) => string
}

const onTarget = (names: TargetNames, t: BackfillTarget): BackfillTarget => {
  const named = {
    table: names.table(t.table),
    column: names.column(t.table, t.column),
  }
  const on = (column: string) => names.column(t.table, column)
  switch (t.count) {
    case "folderValues":
    case "itemEmpty":
      // `name` лишається: його читає вираз `CHECK`, а він — в іменах дій
      return {
        ...t,
        table: named.table,
        key: on(t.key),
        columns: t.columns.map((c) =>
          c.from === undefined ? c : { ...c, from: on(c.from) }
        ),
      }
    case "itemParent":
    case "folderLines":
      return {
        ...t,
        ...named,
        key: on(t.key),
        owner: {
          table: names.table(t.owner.table),
          key: names.column(t.owner.table, t.owner.key),
          ...(t.owner.folder === undefined
            ? {}
            : { folder: names.column(t.owner.table, t.owner.folder) }),
        },
      }
    case "itemNulls":
    case "folders":
      return {
        ...t,
        ...named,
        ...(t.folder === undefined ? {} : { folder: on(t.folder) }),
      }
    default:
      return { ...t, ...named }
  }
}

/**
 * Заповнення `NULL` перед `NOT NULL` на рівні дій двигуна, до класифікації
 * (платформна спека §6.6): цілі `backfillTargets`, їхні кількості на цілі
 * в rollback-транзакції читача (`readBackfillCounts`, у вихідних іменах
 * `onTarget`), далі `planBackfills`. Без цілей ціль не читається.
 */
async function backfillActions(p: {
  reader: ApplyDatabase
  target: DbConnection
  input: BackfillInput
  names: TargetNames
  /** Таблиці знімка marker цілі: походження похідних колонок. */
  applied: readonly PhysicalTable[] | undefined
}): Promise<
  | { ok: true; actions: PlanAction[] }
  | { ok: false; diagnostics: EngineDiagnostic[] }
> {
  // Пара DROP + CREATE тригера — один CREATE OR REPLACE ще до заповнень і
  // класифікації: id кроків, класи й слід рахуються від остаточного списку
  // Похідні колонки платформи (спека П2 §5, «Поля пошуку») — тут, бо цей
  // крок спільний для плану без промоції й з нею: зняття похідної колонки —
  // перед зміною типу її джерела, і воно не втрата даних
  const input = {
    ...p.input,
    actions: planDerivedColumns(
      triggerReplacements(p.input.actions, p.input.source, p.input.parse),
      {
        live: p.input.source,
        applied: p.applied,
        desired: p.input.physical.tables,
        names: p.names,
        parse: p.input.parse,
      }
    ),
  }
  const targets = backfillTargets(input)
  // Без цілей — однаково до `planBackfills`: крок, що знімає в груп default
  // нової колонки, буває і без підрахунку
  const read =
    targets.length === 0
      ? {
          counts: {
            rows: new Map<string, number>(),
            excluded: new Set<string>(),
            keys: new Map<string, readonly string[]>(),
          },
        }
      : await p.reader.transaction(p.target, "rollback", (tx) =>
          readBackfillCounts(
            tx,
            targets.map((t) => onTarget(p.names, t))
          )
        )
  if ("refusal" in read) return { ok: false, diagnostics: [read.refusal] }
  const { rows, excluded, keys } = read.counts
  const key = (t: BackfillTarget) => backfillTargetKey(onTarget(p.names, t))
  const planned = planBackfills({
    ...input,
    // Ціль без прочитаної кількості — дефект конвеєра: `planBackfills`
    // відкидає не ціле число
    rows: (t) => rows.get(key(t)) ?? Number.NaN,
    excluded: (t) => excluded.has(key(t)),
    keys: (t) => keys.get(key(t)) ?? [],
    onTarget: (t) => onTarget(p.names, t),
  })
  if (planned.refusals.length > 0)
    return { ok: false, diagnostics: planned.refusals }
  if (planned.probes.length > 0) {
    const checks = await p.reader.transaction(p.target, "rollback", (tx) =>
      readBackfillCheckRefusals(tx, planned.probes, p.names)
    )
    if (checks.length > 0) return { ok: false, diagnostics: checks }
  }
  return { ok: true, actions: planned.actions }
}

/**
 * Звірка передвизначених рядків з ціллю (Р-B2-8): рядки цілі — у
 * rollback-транзакції читача, у вихідних іменах (`names`); вердикт кожного
 * рядка вирішує, чи план його засіває. Відмова — до будь-якого кроку. Без
 * рядків засіву ціль не читається.
 */
async function seedChecks(p: {
  reader: ApplyDatabase
  target: DbConnection
  model: CompiledModel
  /** Модель живої цілі: таблиця чи колонка, якої немає, — «ще немає». */
  live: CatalogModel
  names: TargetNames
}): Promise<
  | {
      ok: true
      seeds: { seed: PredefinedSeedContract; verdict: SeedVerdict }[]
    }
  | { ok: false; diagnostics: EngineDiagnostic[] }
> {
  const contracts = p.model.contracts.predefinedSeeds
  if (contracts.length === 0) return { ok: true, seeds: [] }
  const rows = await p.reader.transaction(p.target, "rollback", (tx) =>
    readSeedTargetRows(tx, contracts, p.live, p.names)
  )
  const seeds = contracts.map((seed, i) => ({
    seed,
    verdict: seedVerdict(seed, rows[i]!),
  }))
  const diagnostics = seeds.flatMap(({ verdict }) =>
    verdict.status === "refused" ? [verdict.diagnostic] : []
  )
  return diagnostics.length > 0
    ? { ok: false, diagnostics }
    : { ok: true, seeds }
}

/**
 * Передумови кроків заповнення за остаточним списком кроків (спека
 * промоції §4): функції моделі default, які змінює крок плану, і спільні
 * факти запису з кроками даних промоції (`readWriteFacts`, у вихідних
 * іменах); далі показаний перелік тригерів (`withShownTriggers`) і поле
 * `notNull` кроків `SET NOT NULL` без заповнення (`withNotNullChecks`).
 */
async function backfillChecks(p: {
  reader: ApplyDatabase
  target: DbConnection
  steps: readonly PlanStep[]
  parse: SqlParser
  /** Модель живої цілі. */
  live: CatalogModel
  /** Модель бажаної тіні. */
  desired: CatalogModel
  folders: readonly FolderContract[]
  registers: readonly RegisterKeyContract[]
  names: TargetNames
  /** `RegisterTarget.judged`. */
  judged?: ReadonlySet<string>
}): Promise<
  | { ok: true; steps: PlanStep[] }
  | { ok: false; diagnostics: EngineDiagnostic[] }
> {
  const { steps, countable } = withRegisterChecks(
    withNotNullChecks(p.steps, p.parse, p.desired, p.folders),
    p.registers,
    {
      live: p.live,
      desired: p.desired,
      names: p.names,
      ...(p.judged === undefined ? {} : { judged: p.judged }),
    }
  )
  const registers = await registerRefusals(p.reader, p.target, countable)
  if (registers.length > 0) return { ok: false, diagnostics: registers }
  const tables = backfillWriteTables(steps).map((t) => {
    const table = { schema: t.before.schema, name: t.before.table }
    const live = p.names.table(table)
    return {
      ...t,
      before: { schema: live.schema, table: live.name },
      columns: t.columns.map((c) => ({
        ...c,
        source: p.names.column(table, c.column),
      })),
    }
  })
  if (tables.length === 0) return { ok: true, steps }
  const facts = await p.reader.transaction(p.target, "rollback", (tx) =>
    readWriteFacts(tx, tables)
  )
  const refusals = [
    ...backfillStepRefusals(steps, p.parse),
    ...writeFactRefusals(tables, facts, "backfill"),
  ]
  if (refusals.length > 0) return { ok: false, diagnostics: refusals }
  return {
    ok: true,
    steps: withShownTriggers(steps, {
      user: (t) => facts.triggers.get(tableKey(t.schema, t.name)) ?? [],
      live: p.live,
      desired: p.desired,
      parse: p.parse,
      liveName: p.names.table,
    }),
  }
}

/** Генератори, чиї тригери стоять і на таблицях провайдера. */
const PROVIDER_TRIGGER_GENERATORS: ReadonlySet<SqlUnit["generator"]> = new Set<
  SqlUnit["generator"]
>(["subscription", "platformLayer"])

/**
 * Згенерований тригер на таблиці провайдера, ім'я якого в цілі вже займає
 * чужий тригер (спека промоції §9.2). Двигун замінив
 * би його мовчки: таблиця провайдера поза межею застосунку, тож гейт дрейфу
 * чужого тригера не помічає. `introspect` описує його боргом, але виходу це
 * не дає: підписка з тим самим ім'ям — тоді дублікат одиниці
 * (`sql.unit-duplicate`), а тригер провізії свого імені не змінює. Тож вихід
 * — перейменувати чи зняти чужий тригер. «Чужий» — інше дерево розбору, ніж
 * у згенерованого, і немає в останньому застосованому стані: зміна нашого ж
 * тригера — звичайний крок. Порівнюються дерева, а не рядки: живий текст —
 * `pg_get_triggerdef`, без лапок і `;`, а умову над `varchar` він друкує з
 * `::text` над `old.c`/`new.c`, тож обидва дерева порівнюються без цього
 * приведення (`withoutRowTextCasts`). Функцію в ньому двигун завжди
 * кваліфікує схемою: витяг pg-delta ставить `search_path` у `pg_catalog`,
 * тож ім'я без схеми — інше дерево, а не та сама функція.
 *
 * Свідок бачить не всі тригери таблиці провайдера: тригер, функція якого у
 * схемі провайдера, базова політика вважає провайдерським і з межі виключає,
 * а засів тіні переносить його з цілі — тож згенерований `CREATE TRIGGER`
 * упав би в тіні загальною `engine.shadow-load-failed`. Тому зайнятість імені
 * судять ще й за каталогом цілі (`present`, ключі `providerTriggerKey`):
 * тригер поза межею не може бути нашим, бо наш стан знято під межею.
 */
export function providerTriggerConflicts(p: {
  desired: readonly SqlUnit[]
  live: CatalogModel
  applied: AppliedCatalog | undefined
  appSchemas: readonly string[]
  present: ReadonlySet<string>
  parse: SqlParser
}): EngineDiagnostic[] {
  const live = new Map(
    p.live.units
      .filter((u) => u.class === "trigger")
      .map((u) => [u.identity, u.sql])
  )
  const applied = new Set(p.applied?.catalog.units.map((u) => u.identity) ?? [])
  // Нечитна одиниця marker могла бути цим самим тригером: тотожність живого
  // SQL бажаному тоді не доводить, що тригер наш, — відмова (fail-closed)
  const complete = (p.applied?.unreadable.length ?? 0) === 0
  return providerTriggerUnits(p.desired, p.appSchemas)
    .filter((unit) => !applied.has(unit.identity))
    .flatMap((unit) => {
      const taken = applyDiagnostic("plan.provider-trigger-taken", "error", {
        trigger: unit.name,
        table: `${unit.table.schema}.${unit.table.name}`,
      })
      const sql = live.get(unit.identity)
      if (sql === undefined)
        return p.present.has(providerTriggerKey(unit.table, unit.name))
          ? [taken]
          : []
      if (!complete) return [taken]
      const parsed = p.parse(sql)
      const same =
        parsed.ok &&
        parsed.statements.length === 1 &&
        JSON.stringify(
          withoutRowTextCasts(
            withoutLocations(parsed.statements[0]!.stmt) as Node
          )
        ) === JSON.stringify(withoutRowTextCasts(unit.tree as Node))
      return same ? [] : [taken]
    })
}

/** Ключ тригера таблиці для `present` у `providerTriggerConflicts`. */
export function providerTriggerKey(
  table: { schema: string; name: string },
  trigger: string
): string {
  return JSON.stringify([table.schema, table.name, trigger])
}

/**
 * Згенеровані тригери на таблицях провайдера з таблицею з дерева оператора:
 * генератор завжди кваліфікує її схемою.
 */
function providerTriggerUnits(
  desired: readonly SqlUnit[],
  appSchemas: readonly string[]
): (SqlUnit & { table: { schema: string; name: string } })[] {
  return desired
    .filter(
      (unit) =>
        unit.class === "trigger" &&
        PROVIDER_TRIGGER_GENERATORS.has(unit.generator) &&
        !appSchemas.includes(unit.schema)
    )
    .map((unit) => {
      const tree = unit.tree as Node
      const relation =
        "CreateTrigStmt" in tree ? tree.CreateTrigStmt.relation : undefined
      if (relation?.relname === undefined)
        throw new Error(`internal: trigger unit without a table: ${unit.sql}`)
      return {
        ...unit,
        table: {
          schema: relation.schemaname ?? unit.schema,
          name: relation.relname,
        },
      }
    })
}

/**
 * Імена тригерів цілі на таблицях згенерованих тригерів провайдера — з
 * каталогу, а не зі свідка: свідок бачить лише межу.
 */
async function readProviderTriggers(
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<Set<string>> {
  if (tables.length === 0) return new Set()
  const rows = await tx.query<{ schema: string; table: string; name: string }>(
    `SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal
        AND (n.nspname, c.relname) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [tables.map((t) => t.schema), tables.map((t) => t.name)]
  )
  return new Set(
    rows.map((r) =>
      providerTriggerKey({ schema: r.schema, name: r.table }, r.name)
    )
  )
}

/**
 * Whether the desired state places provision triggers on the identity table
 * `table`: a platform-layer trigger unit on it. Only then does the plan need
 * the table and the `TRIGGER` grant on it.
 */
export function hasIdentityTriggers(
  units: readonly Pick<SqlUnit, "class" | "generator" | "identity">[],
  table: { schema: string; name: string }
): boolean {
  // Таблицю тригера читаємо з частин ідентичності: ім'я у верхньому регістрі
  // в ній у лапках, тож сирий префікс не знайшов би тригер
  return units.some((u) => {
    if (u.class !== "trigger" || u.generator !== "platformLayer") return false
    const [schema, name] = identityParts(u.identity)
    return schema === table.schema && name === table.name
  })
}

/**
 * Неоголошений тригер на таблиці провайдера, який план знімає як чужий
 * об'єкт (платформна спека §6.6, §6.9): дозвіл на послаблення його знищить,
 * хоча тригер міг бути інтеграцією споживача. Попередження першим називає
 * безпечний шлях — оголосити тригер дослівною одиницею.
 */
export function undeclaredProviderTriggers(
  actions: readonly Pick<EngineAction, "destroyed">[],
  foreign: ReadonlySet<string>
): EngineDiagnostic[] {
  const schemas = new Set(PROVIDER_SCHEMAS)
  return actions.flatMap((action, i) => {
    const step = stepId(i)
    if (!foreign.has(step)) return []
    return action.destroyed
      .filter((ref) => ref.kind === "trigger" && schemas.has(ref.schema))
      .map((ref) =>
        applyDiagnostic("plan.provider-trigger-undeclared", "warning", {
          trigger: ref.name,
          table: `${ref.schema}.${ref.table ?? ""}`,
          step,
        })
      )
  })
}

/**
 * Facts of the identity table for the connected role. Without the schema
 * both `usage` and `exists` are `false`. `triggers` names the existing
 * non-internal triggers of the table, for the plan report.
 */
export interface IdentityTableFacts {
  usage: boolean
  exists: boolean
  trigger: boolean
  triggers: string[]
}

/**
 * Refusal of a plan whose provision triggers cannot be placed. A missing table (or schema) comes first: the provider migration creates it, and only then can grants on it exist.
 * `table` is the display name of the identity table.
 */
export function identityTableRefusal(
  facts: IdentityTableFacts,
  table: string
): EngineDiagnostic | undefined {
  if (!facts.exists)
    return applyDiagnostic("plan.identity-table-missing", "error", {
      table,
      reason: "table",
    })
  return facts.usage && facts.trigger
    ? undefined
    : applyDiagnostic("plan.identity-table-missing", "error", {
        table,
        reason: "privilege",
      })
}

/**
 * Steps that remove a platform trigger (`IDENTITY_TRIGGERS`) from the
 * identity table `table` or change it in place — `plan.identity-trigger-locked`,
 * one per trigger (spec of provider profiles §4.2), with `reason`
 * `removed` or `disabled`. A changed definition reaches the plan as one
 * `CREATE OR REPLACE TRIGGER` step (`triggerReplacements`), which needs only
 * `TRIGGER`; a first creation and a changed provision function are neither.
 * `login` is the login role of the provider that owns the table: only it can
 * run such a step.
 */
export function identityTriggerLocks(
  steps: readonly Pick<
    PlanStep,
    "verb" | "produces" | "destroys" | "consumes" | "consumed" | "destroyed"
  >[],
  table: { schema: string; name: string },
  login: string
): EngineDiagnostic[] {
  const names = new Set(IDENTITY_TRIGGERS)
  const provision = (r: EngineObjectRef): boolean =>
    r.kind === "trigger" &&
    r.schema === table.schema &&
    r.table === table.name &&
    names.has(r.name)
  const removed = new Set(
    steps.flatMap((s) => s.destroyed.filter(provision).map((r) => r.name))
  )
  // Єдина зміна тригера на місці, яку дає двигун, — стан спрацювання
  // (`ALTER TABLE … ENABLE TRIGGER` над вимкненим живим тригером), а її, як і
  // зняття, може лише власник таблиці: без відмови тут застосування впало б
  // з голим 42501
  const disabled = new Set(
    steps.flatMap((s) => {
      const ref = redefined(s)
      return ref !== undefined && provision(ref) && !removed.has(ref.name)
        ? [ref.name]
        : []
    })
  )
  return [
    ...[...removed].map((trigger) => ({ trigger, reason: "removed" })),
    ...[...disabled].map((trigger) => ({ trigger, reason: "disabled" })),
  ]
    .sort((a, b) => byCodeUnit(a.trigger, b.trigger))
    .map(({ trigger, reason }) =>
      applyDiagnostic("plan.identity-trigger-locked", "error", {
        trigger,
        table: `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`,
        login,
        reason,
      })
    )
}

/**
 * `storage` додано чи прибрано в об'єкта з живою таблицею (Р9, Р12 ПГ-5):
 * план ставить чи знімає колонки сховища на наявній таблиці — не новій і не
 * знищуваній, бо тоді змінює її весь об'єкт. Додавання лишило б наявні рядки
 * без розміру й без запису вкладення, прибирання — осиротило б байти в
 * бакеті, які звірка бачить лише як невідомий префікс. Ознака — факт
 * `storage` у моделі: бажаній проти застосованої (marker), а не назва
 * колонки: звичайна колонка `file_size` слід сховища не дає.
 */
export function storageRefusals(
  steps: readonly Pick<PlanStep, "produced" | "destroyed">[],
  facts: { desired: ReadonlySet<string>; applied: ReadonlySet<string> }
): EngineDiagnostic[] {
  const refKey = (r: EngineObjectRef) => tableKey(r.schema, r.name)
  const created = new Set(
    steps.flatMap((s) =>
      s.produced.filter((r) => r.kind === "table").map(refKey)
    )
  )
  const dropped = new Set(
    steps.flatMap((s) =>
      s.destroyed.filter((r) => r.kind === "table").map(refKey)
    )
  )
  const found: EngineDiagnostic[] = []
  const note = (
    code: "plan.storage-added" | "plan.storage-removed",
    key: string
  ) => {
    const [schema, name] = JSON.parse(key) as [string, string]
    const table = `${quoteIdent(schema)}.${quoteIdent(name)}`
    found.push(applyDiagnostic(code, "error", { table }))
  }
  for (const key of facts.desired)
    if (!facts.applied.has(key) && !created.has(key))
      note("plan.storage-added", key)
  for (const key of facts.applied)
    if (!facts.desired.has(key) && !dropped.has(key))
      note("plan.storage-removed", key)
  return found.sort((a, b) =>
    byCodeUnit(String(a.params.table), String(b.params.table))
  )
}

/**
 * Відмова зняття чи ввімкнення тригерів провізії: це може лише власник таблиці
 * ідентичності, а роль застосування має на ній тільки `TRIGGER` (спека профілю
 * postgres §4.2).
 */
function lockedIdentityTriggers(
  steps: Parameters<typeof identityTriggerLocks>[0]
): EngineDiagnostic[] {
  const login = PROVIDER_LOGIN_ROLES[0]
  if (login === undefined)
    throw new Error("internal: the platform data has no provider login role")
  return identityTriggerLocks(steps, PROVIDER_IDENTITY_SOURCES.table, login)
}

/**
 * Факти таблиці ідентичності одним запитом лише до каталогу. Схема й таблиця
 * шукаються за іменами в `pg_namespace`/`pg_class`, а привілеї — за oid:
 * `has_schema_privilege` за іменем відсутньої схеми кидає `3F000`, а
 * `to_regclass` без `USAGE` на схему — `42501`, і кожна така помилка
 * зламала б усю читальну транзакцію плану замість відмови. Функції за oid
 * на відсутньому об'єкті дають `NULL`, тож `COALESCE` робить його `false`.
 * Каталог читається без `USAGE`, тож `exists` правдивий і без нього.
 * Таблицею вважається лише звичайна чи секціонована (`relkind` r, p): вид,
 * послідовність чи індекс з тим самим іменем — це відсутня таблиця.
 */
async function readIdentityTableFacts(
  tx: ApplyTransaction,
  table: { schema: string; name: string }
): Promise<IdentityTableFacts> {
  const [row] = await tx.query<{
    usage: boolean
    exists: boolean
    trigger: boolean
    triggers: string[]
  }>(
    [
      "SELECT COALESCE(pg_catalog.has_schema_privilege(current_user, n.oid, 'USAGE'), false) AS \"usage\",",
      '  c.oid IS NOT NULL AS "exists",',
      "  COALESCE(pg_catalog.has_table_privilege(current_user, c.oid, 'TRIGGER'), false) AS \"trigger\",",
      "  COALESCE((SELECT pg_catalog.array_agg(t.tgname::text ORDER BY t.tgname)",
      "    FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal),",
      "    '{}'::text[]) AS \"triggers\"",
      "FROM (SELECT $1::text AS nspname, $2::text AS relname) k",
      "LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = k.nspname",
      "LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = k.relname",
      "  AND c.relkind IN ('r', 'p')",
    ].join("\n"),
    [table.schema, table.name]
  )
  if (row === undefined) throw new Error("identity table facts returned no row")
  return {
    usage: row.usage,
    exists: row.exists,
    trigger: row.trigger,
    triggers: row.triggers,
  }
}

/**
 * Конвеєр плану (платформна спека §6.2 п.2–4, §6.6):
 * стан застосування, гейт дрейфу, план від живої цілі до бажаного стану,
 * класи, лінт і дозволи, доказ на жертовній копії тим самим раннером і
 * детермінований артефакт. Дрейф планування не зупиняє: він іде в артефакт
 * пунктом дозволу (платформна спека §6.2). Ціль і тіні лише читаються (`reader`), пише
 * тільки прогін-доказ у копію (`scratch`).
 *
 * `promotions` — записи промоції з `plans/`; порожній масив передається
 * явно: перехід виявляється з ідентичності, а записи з ним лише звіряються
 * (спека промоції §7.1). План із промоцією будує `planPromotion`.
 *
 * `group` — опис групи (спека промоції §7.2). Внутрішній вхід: жоден інструмент
 * його не передає, доки опис не дає `promote`.
 */
export async function buildPlan(
  engine: SchemaEngine,
  dbs: PlanDatabases,
  model: CompiledModel,
  o: ShadowOptions,
  promotions: readonly PromotionInput[],
  group?: GroupDescription
): Promise<PlanOutcome> {
  const witness = async (
    db: DbConnection,
    scope: EngineScope
  ): Promise<Witness> => {
    const [extracted, read] = await Promise.all([
      engine.extract(db, scope),
      dbs.reader.transaction(db, "rollback", (tx) =>
        readFingerprintWithRights(tx, scope)
      ),
    ])
    return { extracted, ...read }
  }

  // 1–2. Стан застосування цілі й бажаний стан; пошкоджений стан лагодять
  // вручну, а не дозволом
  // Факти сервера й голова ledger — тією самою транзакцією READ ONLY, що й
  // стан: доказ копії репетиції (спека промоції §8) звіряє з ними базу
  // того самого моменту, що й ланцюжок. Сервер, старіший за мінімум
  // платформи, — відмова до версійно залежних читань (`readServerFacts` на
  // Postgres 16 упав би сирим `42703`)
  const identityTable = PROVIDER_IDENTITY_SOURCES.table
  const read = await dbs.reader.transaction(
    o.target,
    "rollback",
    async (tx) => {
      const unsupported = await serverVersionRefusal(tx)
      if (unsupported !== undefined) return { ok: false as const, unsupported }
      // Роль без BYPASSRLS читала б стан крізь захист рядків — відмова
      // до будь-якого читання стану й до платформних ролей
      const ownerGate = await checkOwnerAttributes(tx)
      if (ownerGate !== undefined)
        return { ok: false as const, unsupported: ownerGate }
      const localeGate = await currentDatabaseLocaleRefusal(
        tx,
        sortLanguageOf(model.project)
      )
      if (localeGate !== undefined)
        return { ok: false as const, unsupported: localeGate }
      // Тригерам провізії потрібні таблиця ідентичності й `TRIGGER`
      // на неї — відмова з порадою до будь-якого кроку, а не сира помилка
      // тіні чи застосування. Лише коли бажаний стан ці тригери має
      if (hasIdentityTriggers(model.sqlUnits, identityTable)) {
        const identityGate = identityTableRefusal(
          await readIdentityTableFacts(tx, identityTable),
          `${quoteIdent(identityTable.schema)}.${quoteIdent(identityTable.name)}`
        )
        if (identityGate !== undefined)
          return { ok: false as const, unsupported: identityGate }
      }
      const state = await readApplyState(tx)
      return {
        ok: true as const,
        state,
        // Ledger невідомої форми не читається: про неї відмова стану
        labelHolders:
          state.status === "applied" ? await readLabelHolders(tx, model) : [],
        identity: {
          server: await readServerFacts(tx),
          ledgerHead: await readLedgerHead(tx),
        },
      }
    }
  )
  if (!read.ok) return refused([read.unsupported])
  const { state, identity } = read
  if (state.status === "corrupt") return refused([state.diagnostic])
  // Після стану: відкладені колонки цілі знає лише її marker
  let deferred = deferredColumns(state, model, undefined)
  let desired = await desiredForApply(model, deferred)
  // Наявний об'єкт, що вперше стає каталогом прав, — відмова на кожному плані,
  // а не лише в переході промоції (`docs/architecture/rights-administration.md`
  // «Розгортання: перевірки плану»)
  const entries = rightsCatalogEntries(
    model,
    state.status === "applied" ? state.marker.snapshot : undefined
  )
  if (entries.length > 0) return refused(entries)
  const reused = kindLabelReuse(model, read.labelHolders)
  if (reused.length > 0) return refused(reused)
  // Каталог рантайму, який план запише в marker: бік «після» звіту хостів і
  // умова «нічого застосовувати»
  const runtimeCatalog = buildRuntimeCatalog(model)
  const hosts = hostCompatibility(state, runtimeCatalog)
  // Факт `storage` бажаної моделі й застосованого стану (marker)
  const storage = {
    desired: storageTables(model),
    applied:
      state.status === "applied"
        ? storageTables(appliedStorageSource(state.marker.snapshot))
        : new Set<string>(),
  }
  const markerScope =
    state.status === "applied" ? state.marker.scope : undefined
  const scope = planScope(desired.scope, markerScope)

  // 2а. Власники цілі — до будь-якого витягу: об'єкт ролі, членом якої роль
  // сесії не є, план не зніме й не змінить, а двигун на такій цілі навіть
  // витяг не будує. Тож це відмова з порадою ще до гейта. Раніше за перепис, бо
  // чужий власник об'єкта межі сам стає його суб'єктом, і порада була б не про
  // ту ваду; запит читає лише каталог, SQL теки не виконує
  const membership = await checkOwnerMembership(
    dbs.reader,
    o.target,
    scope,
    "plan.owner-mismatch"
  )
  if (membership.refusal !== undefined) return refused([membership.refusal])
  const targetOwners = membership.owners

  // 2б. Перепис `EXECUTE` (спека `2026-12-25-sql-origin-design.md` §5.1) — до
  // першого запиту, що обчислює SQL теки чи запису промоції на цілі: відкат не
  // скасовує дій функції поза транзакцією
  const reachable = await dbs.reader.transaction(o.target, "rollback", (tx) =>
    foreignExecute(tx, scope.schemas)
  )
  const foreignGate = foreignExecuteDiagnostic(reachable, "error")
  if (foreignGate !== undefined) return refused([foreignGate])

  // 2в. Ролі, яким бажаний SQL дає гранти (платформні й зовнішні), — на цілі
  // до будь-якої тіні й до гілки промоції (спека designer
  // §3.2): тінь без ролі впала б сирою помилкою гранту, а план промоції будує свої тіні
  const parse = await loadSqlParser()
  const roles = await checkRoles(
    dbs.reader,
    o.target,
    desired.sql,
    model.policyFunctions,
    parse
  )
  if (roles.refusal !== undefined) return refused(roles.refusal)

  // 2г. Середовище тіней і копій — функції тригерів провайдера поза межею:
  // засів двигуна переносить такі тригери, тож без функцій впала б кожна
  // тінь, і в гілці промоції теж
  const seeds = await dbs.reader.transaction(o.target, "rollback", (tx) =>
    readShadowEnvironment(tx, scope)
  )
  if (!seeds.ok) return refused(seeds.diagnostics)
  o = { ...o, environment: seeds.statements }

  // 2ґ. Прийняті джерела прав (`docs/architecture/rights-administration.md`
  // «Розгортання: перевірки плану»): доступ ролі застосування до
  // таблиць-джерел і ключі ролей у їхніх даних — однією читальною транзакцією
  // до витягу й тіні і до розгалуження промоції, тож перевірка діє в обох
  // гілках
  const sourceInput = rightsSourceInput(
    model.contracts,
    model.physical,
    model.project.naming.attributeCase,
    objectRefs(model.objects),
    state.status === "applied" ? state.marker.snapshot : undefined
  )
  const rightsFacts =
    sourceInput.tables.length === 0
      ? { owners: [], unknownKeys: [], ...noRightsFacts() }
      : await dbs.reader.transaction(o.target, "rollback", (tx) =>
          readRightsSourceFacts(tx, sourceInput)
        )
  const sources = rightsSourceDiagnostics(rightsFacts)
  if (sources.refusal !== undefined) return refused([sources.refusal])
  const rightsOrphans = rightsFacts.orphans
  const fullAccessLoss = await fullAccessLossItems(rightsFacts)

  // 2д. Свідок цілі під межею плану. Чужий тригер з іменем згенерованого на
  // таблиці провайдера — до гейта й кроків: дрейф його не бачить (таблиця
  // поза межею застосунку), а крок двигуна замінив би його мовчки (спека
  // промоції §9.2)
  const live = await witness(o.target, scope)
  // Останній застосований стан: що з об'єктів цілі створила платформа.
  // Ідентичності одиниць marker перевиведено з їхнього `sql` один раз — його
  // читають і виняток тригерів провайдера, і гейт дрейфу, і решта плану
  const appliedState =
    state.status === "applied"
      ? appliedCatalog(state.marker.catalog, parse)
      : undefined
  const applied = appliedState?.catalog
  const present = await dbs.reader.transaction(o.target, "rollback", (tx) =>
    readProviderTriggers(
      tx,
      providerTriggerUnits(model.sqlUnits, scope.schemas).map((u) => u.table)
    )
  )
  const taken = providerTriggerConflicts({
    desired: model.sqlUnits,
    live: live.extracted.model,
    applied: appliedState,
    appSchemas: scope.schemas,
    present,
    parse,
  })
  if (taken.length > 0) return refused(taken)

  // 3. Гейт дрейфу порівнює ціль, зняту під межею з marker: інакше зміна
  // межі виглядала б дрейфом. Коли межі збігаються, свідок той самий, що й
  // джерело плану; першому застосуванню свідок гейта не потрібен
  const gateWitness =
    markerScope === undefined || sameScope(markerScope, scope)
      ? live
      : await witness(o.target, markerScope)
  const verdict = driftGate(state, appliedState, {
    model: gateWitness.extracted.model,
    fingerprint: gateWitness.fingerprint,
    engine: engine.identity,
  })
  if (!verdict.ok) return refused(verdict.diagnostics)
  const { drift, fromHash } = verdict

  // 3′. Перехід групи (спека промоції §7.2) — з живої цілі, після гейта: він
  // спирається на те, що таблиці групи такі, якими їх знає marker. Бажаний стан
  // відтоді тримає й колонки, які група відкладає
  const started =
    group === undefined
      ? undefined
      : await startGroup({
          group,
          reader: dbs.reader,
          target: o.target,
          state,
          verdict,
          applied,
          model,
          live: live.extracted.model,
          scope,
          role: targetOwners.session,
          parse,
        })
  if (started?.ok === false)
    return refused(
      dedupe([
        ...verdict.diagnostics,
        ...sources.warnings,
        ...started.diagnostics,
      ])
    )
  const move = started?.move
  if (move !== undefined) {
    deferred = deferredColumns(state, model, move)
    desired = await desiredForApply(model, deferred)
  }

  // 3а. Перехід промоції — з ідентичності marker і бажаної моделі; записи
  // звіряються з ним за таблицею рішень (спека промоції §7.1)
  const appliedHashes = await dbs.reader.transaction(
    o.target,
    "rollback",
    (tx) => readAppliedPromotions(tx)
  )
  const transition = await promotionTransition({
    state,
    // Об'єкти групи переходять за її описом, а не за записом
    model: {
      ...model,
      objects: model.objects.filter(
        (x) => move?.tables.some((t) => t.id === x.id) !== true
      ),
    },
    records: promotions,
    appliedHashes,
    liveTables: new Set(
      live.extracted.model.tables.map((t) => tableKey(t.schema, t.name))
    ),
  })
  if (transition.status === "refused")
    return refused(
      dedupe([
        ...verdict.diagnostics,
        ...sources.warnings,
        ...transition.diagnostics,
      ])
    )
  if (transition.status === "promotion") {
    if (move !== undefined)
      throw new Error("a plan carries a group or a promotion record, not both")
    // Вердикт несе той самий об'єкт запису, що прийшов на вхід
    const input = promotions.find((p) => p.record === transition.record)
    if (input === undefined)
      throw new Error(
        "the promotion verdict names a record that was not passed"
      )
    // Попереджень гейта дрейфу тут немає: їхня порада — дозвіл `drift`, а
    // промоції він не відкриває
    const drifted = promotionDriftRefusal({
      verdict,
      tables: input.record.tables.map((t) => ({
        schema: t.schema,
        name: t.from,
      })),
      applied: appliedState?.catalog,
      live: gateWitness.extracted.model,
      parse,
      file: input.file,
    })
    if (drifted !== undefined)
      return refused(
        dedupe([...sources.warnings, ...transition.diagnostics, drifted])
      )
    return planPromotion({
      engine,
      dbs,
      model,
      o,
      witness,
      scope,
      live,
      desired,
      deferred: deferred.columns,
      fromHash,
      identity,
      targetOwners,
      rightsOrphans,
      fullAccessLoss,
      storage,
      promotion: transition,
      epochExists: state.status === "applied" && state.rowVersionEpoch,
      applied,
      appliedTables:
        state.status === "applied" ? markerTables(state.marker) : undefined,
      appliedNumbering:
        state.status === "applied"
          ? appliedNumbering(state.marker.snapshot)
          : undefined,
      file: input.file,
      hostCompatibility: hosts,
      diagnostics: dedupe([
        ...verdict.diagnostics,
        ...sources.warnings,
        ...transition.diagnostics,
        ...desired.diagnostics,
      ]),
    })
  }

  // 4–5. План «ціль → бажана тінь» і модель та відбиток тіні під межею плану.
  // Тінь живе лише в колбеку, тож усе з неї знімається тут
  const shadow = await engine.withDesiredShadow(
    o,
    desired.sql,
    scope,
    async (db, enginePlan) => ({
      enginePlan,
      ...(await dbs.reader.transaction(db, "rollback", async (tx) => ({
        owners: await readOwners(tx, scope),
        desiredInvalid: await readInvalidObjects(tx, scope),
        dependents: await readDeferredDependents(tx, deferred.columns),
        // Бік бажаного стану для суду старих правил групи
        ...(move === undefined
          ? {}
          : {
              desiredRules: await readDesiredRules(tx, move),
              desiredParts: await withLocalSettings(tx, DATA_SETTINGS, () =>
                readTableParts(
                  tx,
                  move.tables.map((t) => ({ schema: t.schema, name: t.to }))
                )
              ),
            }),
      }))),
      ...(await witness(db, scope)),
    })
  )
  if (shadow.status === "shadow-failed")
    return refused(
      dedupe([
        ...verdict.diagnostics,
        ...sources.warnings,
        ...transition.diagnostics,
        ...desired.diagnostics,
        ...shadow.diagnostics,
      ])
    )
  const target = shadow.value
  let diagnostics = dedupe([
    ...verdict.diagnostics,
    ...sources.warnings,
    ...transition.diagnostics,
    ...desired.diagnostics,
    ...shadow.diagnostics,
    ...live.extracted.diagnostics.map(forPlan),
    ...target.extracted.diagnostics.map(forPlan),
  ])
  // Помилка межі чи двигуна означає, що план бачить не все: «порожньо» чи
  // кроки тоді можуть приховати втрати
  if (hasError(diagnostics)) return refused(diagnostics)

  // До виходу «нічого застосовувати»: відкрите читання старого значення діє
  // далі й тоді, коли кроків немає
  diagnostics = dedupe([
    ...diagnostics,
    ...(await deferredExposureDiagnostics({
      model,
      deferred: deferred.columns,
      rights: target.rights,
      dependents: target.dependents,
      parse,
    })),
  ])
  if (hasError(diagnostics)) return refused(diagnostics)

  // Власник — керована властивість (платформна спека §6.7): об'єкти тримає
  // роль, що застосовує. Двигун підміну власника не сходить, а прийняти її
  // базою означало б узаконити чужого власника, що обходить RLS. Доки кроку
  // відновлення власника немає, це відмова з порадою
  const names = groupNames(move)
  const mismatched = ownerMismatches(
    targetOwners,
    ownersInOldNames(target.owners, names.tablesNewToOld)
  )
  if (mismatched.length > 0)
    return refused([
      ...diagnostics,
      ownersDiagnostic("plan.owner-mismatch", mismatched),
    ])
  // Вихідний стан кроків двигуна: копія цілі після кроків групи, а без групи —
  // сама ціль (спека промоції §7.2)
  const groupSteps = started?.steps ?? []
  const takers =
    started === undefined
      ? undefined
      : columnTakers(started.move, live.extracted.model.tables, parse)
  const source =
    started === undefined
      ? {
          ok: true as const,
          rules: undefined,
          model: live.extracted.model,
          enginePlan: target.enginePlan,
          diagnostics: [] as EngineDiagnostic[],
        }
      : await afterGroup({
          engine,
          scratch: dbs.scratch,
          o,
          scope,
          live: live.extracted,
          steps: groupSteps,
          desired: target.extracted.catalog,
          replay: {
            move: started.move,
            rules: started.rules,
            columns: started.columns,
            takers: given(takers, "column takers"),
            desired: target.extracted.model,
            parse,
          },
        })
  diagnostics = dedupe([...diagnostics, ...source.diagnostics])
  if (!source.ok) return refused(diagnostics)
  // 5а. Суд старих правил групи (спека промоції §8.1): крок 2 знімає їх без
  // дозволу за id, тож єдине, що питає згоди, — цей перелік
  const findings =
    started === undefined
      ? undefined
      : judgeGroupRules({
          move: started.move,
          rules: started.rules,
          columns: started.columns,
          takers: given(takers, "column takers"),
          replay: given(source.rules, "replayed rules"),
          source: live.extracted.model,
          scope,
          desired: target.extracted.model,
          desiredRules: given(target.desiredRules, "desired rules"),
          physical: model.physical,
          attributeCase: model.project.naming.attributeCase,
          parse,
        })
  const offset = groupSteps.length
  const { actions } = source.enginePlan

  // 6. Нічого застосовувати лише тоді, коли немає ні кроків, ні нового
  // знімка, ні дрейфу. Дрейф без кроків (зміна версій) — план із нулем кроків:
  // інакше дрейф не було б як прийняти, і кожен наступний план бачив би його
  // Без рядка епохи план не порожній: його пише крок `versions`. Інший
  // застосований каталог рантайму (оновлення платформи без зміни SQL і
  // моделі, marker без каталогу) — теж план без кроків, що переписує стан:
  // інакше нові хости не стартували б ніколи
  // (`docs/architecture/metadata-pipeline.md` «Каталог рантайму»)
  if (
    move === undefined &&
    actions.length === 0 &&
    fromHash === model.hash &&
    drift === null &&
    state.status === "applied" &&
    state.rowVersionEpoch &&
    canonicalize(state.marker.runtimeCatalog) === canonicalize(runtimeCatalog)
  )
    return {
      status: "unchanged",
      diagnostics,
      rightsOrphans,
      deferred: deferred.columns,
    }

  // 7. Класи — від моделі вихідного стану плану (`source`): з
  // порожньою моделлю кожна зміна типу стала б `destructive`
  const unparsable = unparsableSteps(actions, parse, offset)
  if (unparsable.length > 0) return refused([...diagnostics, ...unparsable])
  // 7′. Заповнення `NULL` перед `NOT NULL` (платформна спека §6.6) — на
  // рівні дій, до класифікації: id, сторожі й позиційні правила рахуються
  // від остаточного списку
  const filled = await backfillActions({
    reader: dbs.reader,
    target: o.target,
    input: {
      actions,
      parse,
      source: source.model,
      desired: target.extracted.model,
      physical: model.physical,
      objects: model.objects,
      folders: model.folders,
      registers: registerKeyContracts(model),
      ...(move === undefined ? {} : { promotion: groupWrites(move) }),
    },
    names,
    applied:
      state.status === "applied" ? markerTables(state.marker) : undefined,
  })
  if (!filled.ok) return refused([...diagnostics, ...filled.diagnostics])
  const engineActions = filled.actions
  // Зняття об'єкта, якого немає в останньому застосованому стані, — з
  // дозволом, і однойменна заміна теж (§6.6)
  const foreign = foreignChanges(
    engineActions,
    applied,
    source.model,
    offset,
    names.original
  )
  const classified = classifySteps(engineActions, source.model, parse, offset, {
    foreign,
    ...(started === undefined || findings === undefined
      ? {}
      : {
          judged: {
            ...findings.judged,
            sequences: started.sequences,
            unforced: unforcedTables(
              started.move,
              live.extracted.model.tables,
              target.extracted.model.tables
            ),
          },
        }),
    conditionalToPlain: conditionalToPlain(
      engineActions,
      applied,
      offset,
      names.original
    ),
    ...(applied === undefined
      ? {}
      : {
          own: {
            applied,
            desired: target.extracted.model,
            original: names.original,
            adopted: adoptedTables(model),
          },
        }),
  })
  const unrealized = move === undefined ? [] : unrealizedMove(classified, move)
  if (unrealized.length > 0) return refused([...diagnostics, ...unrealized])
  const undeclared = undeclaredProviderTriggers(engineActions, foreign)
  // Зняти тригер провізії з чужої таблиці може лише її власник: відмова з
  // порадою до будь-якого кроку, а не падіння застосування
  const locked = [
    ...lockedIdentityTriggers(classified),
    ...storageRefusals(classified, storage),
  ]
  if (locked.length > 0) return refused([...diagnostics, ...locked])
  // Зміна типу, якій сторожа не побудувати, — відмова, а не крок без
  // перевірки: інакше дозвіл на `destructive` знову означав би «обріж мовчки»
  const guarded = guardedChanges(classified, source.model, parse)
  const lint = [
    ...lintSteps([...groupSteps, ...classified], parse),
    ...guarded.refusals,
  ]
  if (lint.length > 0) return refused([...diagnostics, ...lint])
  const checked = await backfillChecks({
    reader: dbs.reader,
    target: o.target,
    steps: classified,
    parse,
    live: live.extracted.model,
    desired: target.extracted.model,
    folders: model.folders,
    registers: registerKeyContracts(model),
    names,
    ...(move === undefined ? {} : { judged: groupWrites(move).tables }),
  })
  if (!checked.ok) return refused([...diagnostics, ...checked.diagnostics])
  const planSteps = [...groupSteps, ...checked.steps]
  // 7′′. Звірка засіву з ціллю (Р-B2-8) — на плані, до будь-якого кроку
  const seeded = await seedChecks({
    reader: dbs.reader,
    target: o.target,
    model,
    live: live.extracted.model,
    names,
  })
  if (!seeded.ok) return refused([...diagnostics, ...seeded.diagnostics])
  // 7а′. Кроки нумерації (`docs/architecture/numbering.md` «План застосування»)
  // — після кроків двигуна й до копій носіїв, `versions` і засіву: засів
  // вставляє рядки й бере номери, тож реєстр і лічильник мусять бути готові до
  // нього. Знімок marker
  // читається лише для порівняння контрактів
  const numbered: NumberingInput = {
    model,
    applied:
      state.status === "applied"
        ? appliedNumbering(state.marker.snapshot)
        : undefined,
    promoted: new Set(move?.tables.map((t) => t.id)),
    legacyDropped: legacyNumberingDrops(
      model,
      source.model,
      target.extracted.model
    ),
  }
  const numbering = numberingSteps({ ...numbered, offset: planSteps.length })
  const withNumbering = [...planSteps, ...numbering]
  // 7а. Кроки даних нових копій носіїв (`docs/architecture/rights.md` «Копії
  // носіїв», спека промоції §7.2) — після кроків двигуна, що створюють
  // колонки-копії: копію звіряємо зі знімком marker, а не з живою колонкою
  const withCarriers = [
    ...withNumbering,
    ...carrierBackfillSteps(
      model.physical,
      pendingCarrierCopies(
        model.physical,
        state.status === "applied"
          ? { tables: markerTables(state.marker) }
          : undefined,
        createdByPlan(engineActions),
        names.table
      ),
      autonumberedTables(model),
      withNumbering.length
    ),
  ]
  // 7б. Блок `versions` — після кроків двигуна й копій: id наскрізні
  const withVersions = [
    ...withCarriers,
    ...planRowVersionSteps({
      live: live.extracted.model,
      epochExists: state.status === "applied" && state.rowVersionEpoch,
      model,
      desired: target.extracted.model,
      engineSteps: planSteps,
      parse,
      offset: withCarriers.length,
      liveName: names.table,
    }),
  ]
  // 7б′. Кроки засіву (Р-B2-7) — після DDL і блоку `versions`
  const steps = [
    ...withVersions,
    ...predefinedSeedSteps(seeded.seeds, withVersions.length),
  ]
  // Розширення прав — різниця дієвих прав цілі й бажаної тіні, до доказу
  // (платформна спека §6.6)
  const permissionItems = [
    ...fullAccessLoss,
    ...widenedRights(rightsOutside(live.rights, move), target.rights),
    ...removalItems(findings?.lost ?? []),
  ].sort(comparePermissionItems)
  const permissions = requiredPermissions({
    steps,
    drift,
    permissionItems,
  })
  // Слід кроків — те саме правило, що й для плану з промоцією (спека промоції §7.2); без
  // промоції імена вихідного стану й кроків збігаються
  const {
    locks,
    implicitLocks,
    foreignKeys,
    lockWarnings,
    revalidationSearchPath,
    blindFunctions,
    plpgsqlCheck,
    checkDiagnostics,
  } = await lockPlan(dbs.reader, o.target, {
    scope,
    role: targetOwners.session,
    steps,
    parse,
    promotion: move !== undefined,
    platformFunctions: planPlatformFunctions(model),
    data: [],
    models: {
      source: source.model,
      desired: target.extracted.model,
      typeChanges: guarded.changes,
      newToOld: names.tablesNewToOld,
      columnsNewToOld: names.columnsNewToOld,
    },
  })
  // Перехід без `plpgsql_check` — відмова до доказу (спека промоції §7.2)
  if (hasError(checkDiagnostics))
    return refused([...diagnostics, ...checkDiagnostics])
  const { preamble } = source.enginePlan
  // 7в. Звірка рядків групи (спека промоції §8.2): лише запити, рядків план не
  // читає
  const rowChecks =
    move === undefined
      ? null
      : groupRows({
          move,
          live: live.extracted.model,
          desired: target.extracted.model,
          model,
          renumbered: new Set(
            rebuiltNumbering(numbered).map((e) => e.contract.objectId)
          ),
          takers: takers!,
          parse,
        })

  const ruled: GroupRules | null =
    started === undefined || findings === undefined
      ? null
      : {
          lost: findings.lost,
          summary: groupSummary({
            move: started.move,
            findings,
            live: {
              rules: started.rules,
              parts: started.parts,
              sequences: started.sequences,
              rights: live.rights,
              tables: live.extracted.model.tables,
            },
            desired: {
              rules: given(target.desiredRules, "desired rules").rules,
              parts: given(target.desiredParts, "desired table parts"),
              rights: target.rights,
              tables: target.extracted.model.tables,
            },
          }),
        }

  // 8–10. Доказ на копії. План доказу несе той самий дрейф, тож дозволи
  // `requiredPermissions` йому відповідають
  const proof = await prove(engine, dbs, o, witness, {
    scope,
    live,
    desired: target,
    model,
    typeChanges: guarded.changes,
    plan: {
      fromHash,
      toHash: model.hash,
      scope,
      engine: engine.identity,
      steps,
      requiredPermissions: permissions,
      permissionItems,
      drift,
      role: targetOwners.session,
      ...identity,
      locks,
      implicitLocks,
      foreignKeys,
      preamble,
      revalidationSearchPath,
      plpgsqlCheck,
      platformFunctions: planPlatformFunctions(model),
      desiredInvalid: target.desiredInvalid,
      promotion: null,
      group: move ?? null,
      groupRows: rowChecks,
      targetFingerprint: live.fingerprint,
      desiredFingerprint: target.fingerprint,
      // Модель бажаної тіні лише для marker копії, яку буде викинуто;
      // справжній `resultCatalog` — модель копії після прогону
      resultCatalog: target.extracted.model,
    },
  })
  if (!proof.ok) return refused(dedupe([...diagnostics, ...proof.diagnostics]))

  // 11. Артефакт: межа плану, дрейф вердикта й дозволи з дрейфом першим
  const artifact = await stampPlan({
    format: PLAN_FORMAT,
    platformVersion: PLATFORM_VERSION,
    engine: engine.identity,
    fingerprintVersion: FINGERPRINT_VERSION,
    fromHash,
    toHash: model.hash,
    scope,
    targetFingerprint: live.fingerprint,
    desiredFingerprint: target.fingerprint,
    steps,
    requiredPermissions: permissions,
    permissionItems,
    drift,
    role: targetOwners.session,
    ...identity,
    locks,
    implicitLocks,
    foreignKeys,
    preamble,
    revalidationSearchPath,
    plpgsqlCheck,
    platformFunctions: planPlatformFunctions(model),
    desiredInvalid: target.desiredInvalid,
    promotion: null,
    group: move ?? null,
    groupRows: rowChecks,
    groupRules: ruled,
    hostCompatibility: hosts,
    resultCatalog: proof.resultCatalog,
  })
  return {
    status: "planned",
    artifact,
    rightsOrphans,
    deferred: deferred.columns,
    diagnostics: dedupe([
      ...diagnostics,
      ...undeclared,
      ...lockWarnings,
      ...checkDiagnostics,
      ...blindWarning(blindFunctions),
      ...proof.diagnostics,
      applyDiagnostic("plan.schema-only-proof", "warning"),
    ]),
  }
}

/**
 * Факт, без якого суд правил групи мовчки дав би порожній перелік: його
 * відсутність — зламаний конвеєр, а не «правил немає».
 */
function given<T>(value: T | undefined, what: string): T {
  if (value === undefined)
    throw new Error(`the rules of the group cannot be judged without ${what}`)
  return value
}

/** Група потребує застосованого стану: ідентичність «до» знає лише marker. */
async function startGroup(p: {
  group: GroupDescription
  reader: ApplyDatabase
  target: DbConnection
  state: Exclude<ApplyState, { status: "corrupt" }>
  verdict: Extract<DriftVerdict, { ok: true }>
  applied: CatalogModel | undefined
  model: CompiledModel
  live: CatalogModel
  scope: EngineScope
  role: string
  parse: SqlParser
}): Promise<GroupStart> {
  const { state, applied, model, ...rest } = p
  if (state.status === "fresh" || applied === undefined)
    throw new Error("a group needs the applied state of the target")
  return readGroup({
    ...rest,
    applied,
    before: { tables: markerTables(state.marker) },
    after: model.physical,
  })
}

/**
 * Копія цілі після кроків групи — вихідний стан звичайного плану (спека
 * промоції §7.2): двигун бачить з обох боків однакові назви й перейменувань не
 * вгадує. Опції плану — від живої цілі: застосовують його до неї.
 */
async function afterGroup(p: {
  engine: SchemaEngine
  scratch: ApplyDatabase
  o: ShadowOptions
  scope: EngineScope
  live: Extracted
  steps: readonly PlanStep[]
  desired: Extracted["catalog"]
  replay: ReplayInput
}): Promise<
  | {
      ok: true
      /** Форма старих правил групи на нових типах. */
      rules: RuleReplay[]
      model: CatalogModel
      enginePlan: EnginePlan
      diagnostics: EngineDiagnostic[]
    }
  | { ok: false; diagnostics: EngineDiagnostic[] }
> {
  const { engine, scratch, scope, live } = p
  try {
    const cloned = await engine.withTargetClone(
      p.o,
      live,
      scope,
      async (clone) => {
        const rules = await rulesOnClone(scratch, clone, p.replay)
        await runOnClone(scratch, clone, p.steps)
        const moved = await engine.extract(clone, scope)
        return {
          rules,
          moved,
          enginePlan: engine.plan(moved.catalog, p.desired, scope, {
            optionsFrom: live.catalog,
          }),
        }
      }
    )
    if (cloned.status === "shadow-failed")
      return { ok: false, diagnostics: cloned.diagnostics }
    const { rules, moved, enginePlan } = cloned.value
    const diagnostics = [
      ...cloned.diagnostics,
      ...moved.diagnostics.map(forPlan),
      ...enginePlan.diagnostics,
    ]
    return hasError(diagnostics)
      ? { ok: false, diagnostics }
      : { ok: true, rules, model: moved.model, enginePlan, diagnostics }
  } catch (error) {
    if (error instanceof IntentStepFailed)
      return { ok: false, diagnostics: [error.diagnostic] }
    if (error instanceof ApplyConnectionLost)
      return { ok: false, diagnostics: [cloneLost()] }
    throw error
  }
}

/** Що конвеєр плану вже зібрав до гілки промоції. */
interface PromotionContext {
  engine: SchemaEngine
  dbs: PlanDatabases
  model: CompiledModel
  o: ShadowOptions
  witness: (db: DbConnection, scope: EngineScope) => Promise<Witness>
  scope: EngineScope
  live: Witness
  desired: ApplyDesired
  /** Відкладені колонки, які `desired` уже містить. */
  deferred: DeferredTableColumn[]
  fromHash: string | null
  /** Факти сервера й голова ledger цілі, прочитані разом зі станом. */
  identity: Pick<PlanArtifact, "server" | "ledgerHead">
  targetOwners: { session: string; owners: ObjectOwner[] }
  /** Сироти прав цілі, прочитані до розгалуження промоції. */
  rightsOrphans: RightsOrphans
  /** Скоупи, які план лишає без `fullAccess` (`fullAccessLossItems`). */
  fullAccessLoss: readonly PermissionItem[]
  /** Таблиці об'єктів зі `storage`: бажана модель і застосований стан. */
  storage: { desired: ReadonlySet<string>; applied: ReadonlySet<string> }
  promotion: Extract<TransitionVerdict, { status: "promotion" }>
  /** Чи є рядок епохи версій цілі: без нього епоху пише крок `versions`. */
  epochExists: boolean
  /** Каталог marker цілі: виняток «заміна» — лише для його об'єктів. */
  applied: CatalogModel | undefined
  /** Таблиці знімка marker цілі (старі імена): походження похідних колонок. */
  appliedTables: readonly PhysicalTable[] | undefined
  /** Нумерація знімка marker цілі: з нею порівнюються бажані контракти. */
  appliedNumbering: AppliedNumbering | undefined
  /** Файл запису в `plans/`: його називають відмови виявлення. */
  file: string
  /** Звіт сумісності хостів, порахований до розгалуження промоції. */
  hostCompatibility: HostCompatibility
  /** Діагностики гейта, переходу й бажаного стану. */
  diagnostics: EngineDiagnostic[]
}

/**
 * Звіт сумісності хостів (ADR-0159): хост — каталог marker «до», застосований —
 * каталог моделі «після». Порядок гілок важить: суддя назвав би відсутній
 * каталог несумісним (`format`), а це не доказ, лише його відсутність. Каталог
 * «до», якого суддя не розбирає, — його відповідь.
 */
function hostCompatibility(
  state: Exclude<ApplyState, { status: "corrupt" }>,
  applied: RuntimeCatalog
): HostCompatibility {
  if (state.status === "fresh") return { status: "not-judged", reason: "fresh" }
  if (state.marker.runtimeCatalog === null)
    return { status: "not-judged", reason: "catalog-not-recorded" }
  return judgeCatalogCompatibility(state.marker.runtimeCatalog, applied)
}

/** Таблиця, як її бачить ціль чи копія. */
interface TableName {
  schema: string
  name: string
}

/**
 * План із промоцією (спека промоції §7.2, §8). Ціль ще має старі
 * імена, тож план будується з першої копії після кроків наміру
 * (перейменування таблиць і колонок, далі канонічні імена), а не з живої
 * цілі: двигун з `renames: "off"` перетворив би перейменування на DROP +
 * CREATE. Порядок на першій копії: намір → канонічні імена → витяг →
 * план двигуна з опціями живої цілі → класи й сторожі → детектор залежних і
 * приведення. Далі — класи видалень, доступ, блокування й збереження, доказ
 * усього плану на другій, свіжій копії й артефакт із секцією `promotion`.
 * Читання цілі — лише транзакції `READ ONLY` порту (`reader`).
 */
async function planPromotion(c: PromotionContext): Promise<PlanOutcome> {
  const { engine, dbs, o, scope, live, promotion } = c
  const { record } = promotion
  const oldTables = record.tables.map((t): TableName => ({
    schema: t.schema,
    name: t.from,
  }))
  const newTables = record.tables.map((t): TableName => ({
    schema: t.schema,
    name: t.to,
  }))

  // Послідовність поза схемою таблиці й нащадки таблиць одиниці
  // (спека промоції §8) — на живій цілі, до тіні й копій: обидва — відмова з
  // порадою, і жодна копія тут нічого не уточнить
  const blocked = await dbs.reader.transaction(
    o.target,
    "rollback",
    async (tx) => [
      ...(await foreignSequenceRefusals(tx, { record, file: c.file })),
      ...(await descendantRefusals(tx, oldTables, { record, file: c.file })),
    ]
  )
  if (blocked.length > 0) return refused(dedupe([...c.diagnostics, ...blocked]))

  // Бажана тінь: модель, відбиток, власники й об'єкти еквівалентності таблиць
  // одиниці в нових іменах. План «ціль → тінь» порту тут не потрібен: план
  // будується з копії після наміру
  const shadow = await engine.withDesiredShadow(
    o,
    c.desired.sql,
    scope,
    async (db) => ({
      ...(await dbs.reader.transaction(db, "rollback", async (tx) => ({
        owners: await readOwners(tx, scope),
        desiredInvalid: await readInvalidObjects(tx, scope),
        equivalence: await readEquivalenceObjects(tx, newTables),
      }))),
      ...(await c.witness(db, scope)),
    })
  )
  if (shadow.status === "shadow-failed")
    return refused(dedupe([...c.diagnostics, ...shadow.diagnostics]))
  const target = shadow.value
  const diagnostics = dedupe([
    ...c.diagnostics,
    ...shadow.diagnostics,
    ...live.extracted.diagnostics.map(forPlan),
    ...target.extracted.diagnostics.map(forPlan),
  ])
  if (hasError(diagnostics)) return refused(diagnostics)

  // Власники тіні — у нових іменах, цілі — ще в старих: без перекладу
  // перейменовані таблиці випали б із порівняння (спека промоції §7.2)
  const intent = withFreedColumns(
    renameIntent(record, c.model.physical),
    record,
    c.model.physical,
    live.extracted.model
  )
  const mismatched = ownerMismatches(
    c.targetOwners,
    ownersInOldNames(target.owners, intent.tablesNewToOld)
  )
  if (mismatched.length > 0)
    return refused([
      ...diagnostics,
      ownersDiagnostic("plan.owner-mismatch", mismatched),
    ])

  const parse = await loadSqlParser()

  // Секція кроків даних (спека промоції §4): звірка запису й межі
  // кроку — чисто, одразу після наміру. Факти цілі — окремою транзакцією
  // READ ONLY до копії: тип, якого на цілі немає, інакше впав би сирим
  // `42704` на `ADD COLUMN` наміру вже на копії
  const origin: DataOrigin = { objectId: record.objectId, file: c.file }
  const data = dataPlan({
    record,
    file: c.file,
    source: { tables: promotion.source },
    desired: c.model,
    parse,
  })
  if ("refusal" in data)
    return refused(dedupe([...diagnostics, ...data.refusal]))
  // Кроки даних (фаза 10) йдуть до кроків двигуна: на таблиці з живою
  // механікою без послідовності версій тригер упав би
  const noSequence = rowVersionFirstTables(
    live.extracted.model,
    data.tables.map((t) => ({ schema: t.before.schema, name: t.before.table }))
  )
  if (noSequence.length > 0)
    return refused(
      dedupe([
        ...diagnostics,
        applyDiagnostic("plan.row-version-first", "error", {
          tables: noSequence.join(", "),
        }),
      ])
    )
  // Нові типи замірів збереження — тією самою транзакцією: замір «до»
  // приводить до них до будь-якого кроку (спека промоції §4)
  const read =
    data.tables.length === 0 && record.typeChanges.length === 0
      ? { facts: undefined, types: new Map<string, TypePresence>() }
      : await dbs.reader.transaction(o.target, "rollback", async (tx) => ({
          facts:
            data.tables.length === 0
              ? undefined
              : await readDataFacts(tx, data.tables, parse, data.sources),
          types: await readTypePresence(
            tx,
            record.typeChanges.map((t) => t.to),
            parse
          ),
        }))
  const { facts } = read
  const factRefusals = [
    ...(facts === undefined
      ? []
      : dataFactRefusals(
          data.tables,
          facts,
          c.targetOwners.session,
          origin,
          modelFunctions(c.model).immutable
        )),
    ...preservationTypeRefusals(record, read.types),
  ]
  if (factRefusals.length > 0)
    return refused(dedupe([...diagnostics, ...factRefusals]))

  // Заповнення `NULL` (платформна спека §6.6): дії двигуна названо в
  // іменах копії після наміру, а ціль ще в старих — підрахунок і факти
  // перекладають імена назад. Таблиці одиниці й колонки кроків даних —
  // у нових іменах, як і дії
  const columnsOld = columnsNewToOld(intent.columns)
  const names: TargetNames = {
    table: (t) => {
      const old = intent.tablesNewToOld.get(tableKey(t.schema, t.name))
      if (old === undefined) return t
      const [schema, name] = JSON.parse(old) as [string, string]
      return { schema, name }
    },
    column: (t, column) =>
      columnsOld.get(JSON.stringify([t.schema, t.name, column])) ?? column,
  }
  const backfills = (
    actions: readonly EngineAction[],
    source: CatalogModel
  ): ReturnType<typeof backfillActions> =>
    backfillActions({
      reader: dbs.reader,
      target: o.target,
      input: {
        actions,
        parse,
        source,
        desired: target.extracted.model,
        physical: c.model.physical,
        objects: c.model.objects,
        folders: c.model.folders,
        registers: registerKeyContracts(c.model),
        promotion: {
          tables: new Set(newTables.map((t) => tableKey(t.schema, t.name))),
          dataColumns: new Set(
            data.tables.flatMap((t) =>
              t.columns.map((col) =>
                columnKey(t.after.schema, t.after.table, col.column)
              )
            )
          ),
        },
      },
      names,
      applied: c.appliedTables,
    })

  const cloned = await engine.withTargetClone(
    o,
    live.extracted,
    scope,
    (clone) =>
      analyseOnClone({
        engine,
        scratch: dbs.scratch,
        clone,
        scope,
        live: live.rights,
        record,
        intent,
        oldTables,
        newTables,
        shadowEquivalence: target.equivalence,
        desired: target.extracted.catalog,
        optionsFrom: live.extracted.catalog,
        data: data.tables,
        origin,
        parse,
        applied: c.applied,
        backfills,
      })
  )
  if (cloned.status === "shadow-failed")
    return refused(dedupe([...diagnostics, ...cloned.diagnostics]))
  const analysis = cloned.value
  const withClone = dedupe([
    ...diagnostics,
    ...cloned.diagnostics,
    ...analysis.diagnostics,
  ])
  if (!analysis.ok || hasError(withClone)) return refused(withClone)
  // Той самий гейт тригерів провізії, що й у плані без промоції
  const locked = [
    ...lockedIdentityTriggers(analysis.steps),
    ...storageRefusals(analysis.steps, c.storage),
  ]
  if (locked.length > 0) return refused([...withClone, ...locked])
  const { model: cloneModel } = analysis
  // Класи видалень і нереалізовані перейменування — копія після наміру
  // проти бажаної тіні (спека промоції §7.2, §8). Раніше за
  // лічбу рядків: її відмова радить правити дані, а це марно, коли самої
  // промоції план не підтримує
  const removals = classifyRemovals({
    record,
    intent: analysis.intent,
    clone: cloneModel,
    desired: target.extracted.model,
    parse,
    applied: c.appliedTables,
  })
  // Клас `platform` — лише за наявного механізму-заміни
  // (спека промоції §8, §9.2): колонки `Ref` на перерахування — з бажаної моделі через реєстр
  const unclassified = [
    ...unrealizedRenames(analysis.steps, analysis.intent, record),
    ...unclassifiedRemovals(removals),
    ...platformReplacements({
      record,
      cloneEquivalence: analysis.equivalence,
      shadowEquivalence: target.equivalence,
      desired: target.extracted.model,
      // Прийняті гранти й політики — з копії після наміру (спека промоції
      // §8): у ній таблиці вже в нових іменах, як у тіні
      clone: cloneModel,
      valueElementColumns: valueElementColumns(c.model),
      physical: c.model.physical,
      attributeCase: c.model.project.naming.attributeCase,
      parse,
    }),
    // Клас `property` — лише за еквівалентного відтворення в тіні
    // (спека промоції §8): запис, метадані після `promote` чи ручна правка класу не доводять
    ...propertyReproductions({
      record,
      cloneEquivalence: analysis.equivalence,
      shadowEquivalence: target.equivalence,
      parse,
    }),
  ]
  if (unclassified.length > 0) return refused([...withClone, ...unclassified])
  const checked = await backfillChecks({
    reader: dbs.reader,
    target: o.target,
    steps: analysis.steps,
    parse,
    live: live.extracted.model,
    desired: target.extracted.model,
    folders: c.model.folders,
    registers: registerKeyContracts(c.model),
    names,
  })
  if (!checked.ok) return refused([...withClone, ...checked.diagnostics])
  const planSteps = checked.steps
  // Звірка засіву з ціллю (Р-B2-8): ціль — у старих іменах
  const seeded = await seedChecks({
    reader: dbs.reader,
    target: o.target,
    model: c.model,
    live: live.extracted.model,
    names,
  })
  if (!seeded.ok) return refused([...withClone, ...seeded.diagnostics])

  // Типи й функції моделі кроків даних і нові типи замірів, які створює,
  // змінює чи знищує крок плану, — лише за кроками двигуна (спека
  // промоції §4): обчислення й замір «до» йдуть до них
  const stepRefusals = [
    ...dataStepRefusals(analysis.data, planSteps, parse, origin),
    ...preservationTypeStepRefusals(record, planSteps, parse),
  ]
  if (stepRefusals.length > 0) return refused([...withClone, ...stepRefusals])
  const dataSection = withTriggers(
    analysis.data,
    facts ?? { triggers: new Map() }
  )

  // Заміна `UPDATE OF` підпискою з `whenChanged` звужує тригер до справжньої
  // зміни значення (спека промоції §8): план можливий, але автор має це
  // побачити
  const narrowings = updateOfNarrowings({
    record,
    clone: cloneModel,
    desired: target.extracted.model,
    physical: c.model.physical,
    attributeCase: c.model.project.naming.attributeCase,
    parse,
  })

  // Кроки нумерації (нумерація «План застосування») — у нових іменах, після двигуна; промотований
  // об'єкт перебудовується безумовно: його таблиця вже має рядки
  const numbering = numberingSteps({
    model: c.model,
    applied: c.appliedNumbering,
    promoted: new Set([record.objectId]),
    legacyDropped: legacyNumberingDrops(
      c.model,
      cloneModel,
      target.extracted.model
    ),
    offset: planSteps.length,
  })
  const withNumbering = [...planSteps, ...numbering]

  // Кроки даних нових копій носіїв (`docs/architecture/rights.md` «Копії
  // носіїв») — після наміру й двигуна, у нових іменах: знімок marker — у
  // старих, тож промотовану таблицю в ньому шукаємо за старим; прийнята колонка
  // з ім'ям копії копією не була
  const withCarriers = [
    ...withNumbering,
    ...carrierBackfillSteps(
      c.model.physical,
      pendingCarrierCopies(
        c.model.physical,
        { tables: promotion.source },
        analysis.created,
        (table) => {
          const old = intent.tablesNewToOld.get(
            tableKey(table.schema, table.name)
          )
          if (old === undefined) return table
          const [schema, name] = JSON.parse(old) as [string, string]
          return { schema, name }
        }
      ),
      autonumberedTables(c.model),
      withNumbering.length
    ),
  ]

  const withVersions = [
    ...withCarriers,
    ...planRowVersionSteps({
      live: live.extracted.model,
      epochExists: c.epochExists,
      model: c.model,
      desired: target.extracted.model,
      engineSteps: planSteps,
      parse,
      offset: withCarriers.length,
      // Таблиця на цілі — у старому імені
      liveName: (table) => {
        const old = intent.tablesNewToOld.get(
          tableKey(table.schema, table.name)
        )
        if (old === undefined) return table
        const [schema, name] = JSON.parse(old) as [string, string]
        return { schema, name }
      },
    }),
  ]
  // Кроки засіву (Р-B2-7) — після DDL і блоку `versions`, у нових іменах
  const steps = [
    ...withVersions,
    ...predefinedSeedSteps(seeded.seeds, withVersions.length),
  ]

  // Залежні доступу (спека промоції §8) — з живої цілі, у старих іменах, транзакцією
  // READ ONLY
  const dependents = await dbs.reader.transaction(o.target, "rollback", (tx) =>
    readAccessDependents(
      tx,
      record.tables.map((t) => ({
        schema: t.schema,
        name: t.from,
        forcedToEnabled: record.rowLevelSecurity.some(
          (r) =>
            r.schema === t.schema && r.table === t.from && r.from === "forced"
        ),
      }))
    )
  )
  const access = accessChanges({
    record,
    intent: analysis.intent,
    clone: cloneModel,
    desired: target.extracted.model,
    dependents,
    parse,
  })
  // `delete:*` — лише з виведених фактів, запис для них не читається
  const permissionItems = promotionPermissionItems(
    access,
    promotion.facts.deleteSemantics,
    removals,
    dataSection,
    [
      ...c.fullAccessLoss,
      // Права «до» — копія після наміру: до нього її звірено з ціллю, а намір
      // лише перейменовує й додає колонки (платформна спека §6.6)
      ...widenedRights(analysis.rights, target.rights),
    ]
  )
  // Слід кроків двигуна — від копії після наміру, у нових іменах, і
  // перекладається в старі (спека промоції §7.2)
  const {
    locks,
    implicitLocks,
    foreignKeys,
    lockWarnings,
    revalidationSearchPath,
    blindFunctions,
    plpgsqlCheck,
    checkDiagnostics,
  } = await lockPlan(dbs.reader, o.target, {
    scope,
    role: c.targetOwners.session,
    steps,
    parse,
    promotion: true,
    platformFunctions: planPlatformFunctions(c.model),
    data: dataSection,
    models: {
      source: cloneModel,
      desired: target.extracted.model,
      typeChanges: analysis.changes,
      newToOld: analysis.intent.tablesNewToOld,
      columnsNewToOld: columnsNewToOld(analysis.intent.columns),
    },
  })
  // Промоція без `plpgsql_check` — відмова до доказу (спека промоції §7.2)
  if (hasError(checkDiagnostics))
    return refused([...withClone, ...checkDiagnostics])
  const typeChangeSteps = new Map(
    analysis.changes.map((t) => [
      JSON.stringify([t.schema, t.table, t.column]),
      t.step,
    ])
  )
  const section: PromotionSection = {
    recordHash: promotion.recordHash,
    record,
    preservation: preservationPlan(
      record,
      analysis.intent,
      { tables: promotion.source },
      typeChangeSteps,
      dataSection
    ),
    columns: analysis.intent.columns,
    canonicalNames: analysis.canonicalNames,
    // Лише показ: дозволи й класи кроків від нього не залежать
    conversions: [
      ...stepConversions(steps, record, analysis.intent, parse),
    ].map(([step, cls]) => ({ step, class: cls })),
    data: dataSection,
  }
  const permissions = requiredPermissions({
    steps,
    drift: null,
    permissionItems,
  })

  // Доказ усього плану на другій, свіжій копії. Залежні й приведення змін
  // типу вже перевірено на першій копії після наміру: на цій таблиці ще
  // мають старі імена, і детектор їх би не знайшов
  const proof = await prove(engine, dbs, o, c.witness, {
    scope,
    live,
    desired: target,
    model: c.model,
    typeChanges: [],
    plan: {
      fromHash: c.fromHash,
      toHash: c.model.hash,
      scope,
      engine: engine.identity,
      steps,
      requiredPermissions: permissions,
      permissionItems,
      drift: null,
      role: c.targetOwners.session,
      ...c.identity,
      locks,
      implicitLocks,
      foreignKeys,
      preamble: analysis.preamble,
      revalidationSearchPath,
      plpgsqlCheck,
      platformFunctions: planPlatformFunctions(c.model),
      desiredInvalid: target.desiredInvalid,
      promotion: section,
      group: null,
      groupRows: null,
      targetFingerprint: live.fingerprint,
      desiredFingerprint: target.fingerprint,
      resultCatalog: target.extracted.model,
    },
  })
  if (!proof.ok) return refused(dedupe([...withClone, ...proof.diagnostics]))

  const artifact = await stampPlan({
    format: PLAN_FORMAT,
    platformVersion: PLATFORM_VERSION,
    engine: engine.identity,
    fingerprintVersion: FINGERPRINT_VERSION,
    fromHash: c.fromHash,
    toHash: c.model.hash,
    scope,
    targetFingerprint: live.fingerprint,
    desiredFingerprint: target.fingerprint,
    steps,
    requiredPermissions: permissions,
    permissionItems,
    drift: null,
    role: c.targetOwners.session,
    ...c.identity,
    locks,
    implicitLocks,
    foreignKeys,
    preamble: analysis.preamble,
    revalidationSearchPath,
    plpgsqlCheck,
    platformFunctions: planPlatformFunctions(c.model),
    desiredInvalid: target.desiredInvalid,
    promotion: section,
    group: null,
    groupRows: null,
    groupRules: null,
    hostCompatibility: c.hostCompatibility,
    resultCatalog: proof.resultCatalog,
  })
  return {
    status: "planned",
    artifact,
    rightsOrphans: c.rightsOrphans,
    deferred: c.deferred,
    diagnostics: dedupe([
      ...withClone,
      ...lockWarnings,
      ...narrowings,
      ...checkDiagnostics,
      ...blindWarning(blindFunctions),
      ...proof.diagnostics,
      applyDiagnostic("plan.schema-only-proof", "warning"),
    ]),
  }
}

/**
 * Таблиця одиниці з нащадками чи партиціонована (спека промоції §8): нащадок
 * додає рядки, які читання таблиці виду без `ONLY` повертає, а відбиток
 * нащадка поза межею не бачить. Відмова не залежить від кроків даних.
 */
async function descendantRefusals(
  tx: ApplyTransaction,
  tables: readonly TableName[],
  { record, file }: PromotionInput
): Promise<EngineDiagnostic[]> {
  const found = await readDescendants(tx, tables)
  return tables.flatMap((t) => {
    const children = found.get(tableKey(t.schema, t.name))
    return children === undefined
      ? []
      : [
          applyDiagnostic("plan.promotion-unsupported", "error", {
            objectId: record.objectId,
            file,
            reason: "descendants",
            table: `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`,
            children: children.join(", "),
          }),
        ]
  })
}

type CloneAnalysis =
  | {
      ok: true
      /** Кроки наміру, далі кроки двигуна, нумерація наскрізна. */
      steps: PlanStep[]
      /** Модель копії після наміру: вихідний стан кроків двигуна. */
      model: CatalogModel
      /**
       * Права цілі під новими іменами: копія після наміру без колонок, які він
       * додав, — на цілі їх немає.
       */
      rights: ObjectRights
      /** Таблиці й колонки, які створюють кроки двигуна (`createdByPlan`). */
      created: CreatedByPlan
      /** Намір разом із тимчасовими іменами канонічних перейменувань. */
      intent: RenameIntent
      /**
       * Об'єкти еквівалентності копії після наміру, до канонічних імен: імена
       * обмежень та індексів — ще початкові (гейт класу `platform`).
       */
      equivalence: EquivalenceObject[]
      canonicalNames: CanonicalRename[]
      changes: TypeChange[]
      preamble: EnginePlan["preamble"]
      /** Секція кроків даних із формою сторожа приведення, вибраною на копії. */
      data: PlannedDataTable[]
      diagnostics: EngineDiagnostic[]
    }
  | { ok: false; diagnostics: EngineDiagnostic[] }

/** Крок наміру впав на копії: ціль не така, як каже запис. */
class IntentStepFailed extends Error {
  constructor(readonly diagnostic: EngineDiagnostic) {
    super(diagnostic.message)
    this.name = "IntentStepFailed"
  }
}

/** Обрив з'єднання з копією переходу: план не побудовано, а ціль не чіпано. */
const cloneLost = (): EngineDiagnostic =>
  applyDiagnostic("engine.clone-failed", "error", {
    detail:
      "the connection to the copy was lost while planning the promotion, so the plan could not be built; nothing was written to the database",
  })

/**
 * Повтор старих правил групи. Визначення, яке не стало, — його відповідь; збій
 * самого повтору лишив би правила без доказу, тож план відмовляє.
 */
async function rulesOnClone(
  scratch: ApplyDatabase,
  clone: DbConnection,
  replay: ReplayInput
): Promise<RuleReplay[]> {
  try {
    return await replayGroupRules(scratch, clone, replay)
  } catch (error) {
    if (!(error instanceof ApplyDbError)) throw error
    throw new IntentStepFailed(
      applyDiagnostic("apply.step-failed", "error", {
        step: "old rules of the group",
        sqlstate: error.sqlstate ?? "unknown",
        error: error.message,
      })
    )
  }
}

/** Кроки наміру чи групи на копії однією транзакцією з `COMMIT`. */
async function runOnClone(
  scratch: ApplyDatabase,
  clone: DbConnection,
  steps: readonly PlanStep[]
): Promise<void> {
  if (steps.length === 0) return
  await scratch.transaction(clone, "commit", async (tx) => {
    for (const step of steps) {
      try {
        await withLocalSettings(tx, groupStepSettings(step), () =>
          tx.query(step.sql)
        )
      } catch (error) {
        if (!(error instanceof ApplyDbError)) throw error
        throw new IntentStepFailed(
          applyDiagnostic("apply.step-failed", "error", {
            step: step.id,
            sqlstate: error.sqlstate ?? "unknown",
            error: error.message,
          })
        )
      }
    }
  })
}

/**
 * Права копії після наміру без колонок, які додав сам намір (`ADD COLUMN`
 * незмаплених цілей кроків даних): для цілі вони нові, як і колонки кроків
 * двигуна, тож їхні права розширенням не є.
 */
function withoutAddedColumns(
  rights: ObjectRights,
  record: PromotionRecord
): ObjectRights {
  const added = new Set(
    record.tables.flatMap((t) =>
      addedColumns(record, t.schema, t.from).map(
        (column) =>
          `${quoteIdent(t.schema)}.${quoteIdent(t.to)}.${quoteIdent(column)}`
      )
    )
  )
  return {
    ...rights,
    objects: rights.objects.filter(
      (o) => o.kind !== "column" || !added.has(o.ident)
    ),
  }
}

/**
 * Посилання дії двигуна (нові імена наміру промоції) в іменах цілі до
 * наміру: таблиця — за `tablesNewToOld`, об'єкт, відведений вбік, — за
 * `tempNames`. Індекс адресується без таблиці, тож його ім'я лишається.
 */
function beforeIntent(
  intent: RenameIntent,
  ref: EngineObjectRef
): EngineObjectRef {
  if (ref.table === undefined) return ref
  const old = intent.tablesNewToOld.get(tableKey(ref.schema, ref.table))
  return {
    ...ref,
    table: old === undefined ? ref.table : (JSON.parse(old) as string[])[1]!,
    name:
      intent.tempNames.get(JSON.stringify([ref.schema, ref.table, ref.name])) ??
      ref.name,
  }
}

/**
 * Перша копія (спека промоції §7.2): кроки наміру й канонічні імена
 * виконуються на ній, план двигуна знімається з неї після них, а класи,
 * сторожі, залежні й приведення змін типу питають саме її — там уже нові
 * імена й старі типи. Опції плану — від живої цілі: план застосовують до неї.
 */
async function analyseOnClone(p: {
  engine: SchemaEngine
  scratch: ApplyDatabase
  clone: DbConnection
  scope: EngineScope
  /** Дієві права цілі: копія до наміру мусить мати ті самі. */
  live: ObjectRights
  record: PromotionRecord
  intent: RenameIntent
  /** Таблиці одиниці в старих іменах: їхні колонки й обмеження займає намір. */
  oldTables: readonly TableName[]
  newTables: readonly TableName[]
  shadowEquivalence: readonly EquivalenceObject[]
  desired: Extracted["catalog"]
  optionsFrom: Extracted["catalog"]
  /** Кроки даних без форми сторожа: її вибирає проба на цій копії. */
  data: readonly PlannedDataTable[]
  origin: DataOrigin
  parse: SqlParser
  /** Каталог marker цілі: виняток «заміна» — лише для його об'єктів. */
  applied: CatalogModel | undefined
  /**
   * Заповнення `NULL` перед `NOT NULL` за діями двигуна й моделлю копії
   * після наміру — вихідним станом дій (`backfillActions`).
   */
  backfills: (
    actions: readonly EngineAction[],
    source: CatalogModel
  ) => ReturnType<typeof backfillActions>
}): Promise<CloneAnalysis> {
  const { engine, scratch, clone, scope, parse } = p
  const rightsOf = (): Promise<ObjectRights> =>
    scratch.transaction(clone, "rollback", (tx) => readRights(tx, scope))
  try {
    // Тимчасові імена наміру вже зайняті — відмова плану, а не сирий
    // `42701`/`42P07` кроку наміру на копії
    const taken = await scratch.transaction(clone, "rollback", (tx) =>
      readReservedNames(tx, {
        schemas: [...new Set(p.oldTables.map((t) => t.schema))],
        tables: p.oldTables,
      })
    )
    if (taken.length > 0)
      return {
        ok: false,
        diagnostics: [
          applyDiagnostic("plan.temp-name-taken", "error", {
            names: taken.join(", "),
          }),
        ],
      }
    // Права копії стають правами цілі «до», тож мусять їм дорівнювати: ширша
    // копія сховала б розширення, бо право, якого ціль не дає, було б наявним
    const unlike = rightsDifference(p.live, await rightsOf())
    if (unlike.length > 0)
      return {
        ok: false,
        diagnostics: [clonedUnlike("rights", limited(unlike))],
      }
    // Форма сторожа приведення кроків даних (спека промоції §7.2) —
    // до кроків наміру: вираз написано в старих іменах
    const forms =
      p.data.length === 0
        ? { tables: [] }
        : await scratch.transaction(clone, "rollback", (tx) =>
            castGuardForms(tx, p.data, p.origin)
          )
    if ("refusal" in forms) return { ok: false, diagnostics: forms.refusal }
    const renames = p.intent.steps.map((s, i) => ({ ...s, id: stepId(i) }))
    await runOnClone(scratch, clone, renames)
    const equivalence = await scratch.transaction(clone, "rollback", (tx) =>
      readEquivalenceObjects(tx, p.newTables)
    )
    const canonical = canonicalRenames(
      equivalence,
      p.shadowEquivalence,
      p.intent.tablesNewToOld,
      parse
    )
    const names = canonical.steps.map((s, i) => ({
      ...s,
      id: stepId(renames.length + i),
    }))
    await runOnClone(scratch, clone, names)
    const rights = withoutAddedColumns(await rightsOf(), p.record)

    const extracted = await engine.extract(clone, scope)
    const enginePlan = engine.plan(extracted.catalog, p.desired, scope, {
      optionsFrom: p.optionsFrom,
    })
    const diagnostics = [
      ...extracted.diagnostics.map(forPlan),
      ...enginePlan.diagnostics,
    ]
    if (hasError(diagnostics)) return { ok: false, diagnostics }

    const offset = renames.length + names.length
    const unparsable = unparsableSteps(enginePlan.actions, parse, offset)
    if (unparsable.length > 0)
      return { ok: false, diagnostics: [...diagnostics, ...unparsable] }
    // Заповнення — до класифікації: id, сторожі, `noReplacement` і
    // позиційний виняток «заміна» рахуються від остаточного списку
    const filled = await p.backfills(enginePlan.actions, extracted.model)
    if (!filled.ok)
      return { ok: false, diagnostics: [...diagnostics, ...filled.diagnostics] }
    const { actions } = filled
    // Виняток «заміна» не діє для прийнятого об'єкта таблиці одиниці
    // (спека промоції §8): рахується з дій до класифікатора, бо він — його вхід
    const unitTables = new Set(
      p.newTables.map((t) => tableKey(t.schema, t.name))
    )
    // Перейменований за множиною міток `CHECK` двигун знімає під канонічним
    // іменем, а marker і запис знають його під прийнятим
    const intent = withTempNames(
      p.intent,
      new Map([...canonical.tempNames, ...canonical.relabelled])
    )
    const engineSteps = classifySteps(actions, extracted.model, parse, offset, {
      noReplacement: adoptedReplacements(
        actions,
        extracted.model,
        unitTables,
        offset,
        { equivalence: p.shadowEquivalence, parse }
      ),
      // Дії — у нових іменах наміру, marker — у старих
      foreign: foreignChanges(
        actions,
        p.applied,
        extracted.model,
        offset,
        (ref) => beforeIntent(intent, ref)
      ),
      conditionalToPlain: conditionalToPlain(
        actions,
        p.applied,
        offset,
        (ref) => beforeIntent(intent, ref)
      ),
    })
    const steps = [...renames, ...names, ...engineSteps]
    const guarded = guardedChanges(engineSteps, extracted.model, parse)
    const lint = [...lintSteps(steps, parse), ...guarded.refusals]
    if (lint.length > 0)
      return { ok: false, diagnostics: [...diagnostics, ...lint] }
    const blocked =
      guarded.changes.length === 0
        ? []
        : await scratch.transaction(clone, "rollback", (tx) =>
            typeChangeRefusals(tx, guarded.changes, steps)
          )
    if (blocked.length > 0)
      return { ok: false, diagnostics: [...diagnostics, ...blocked] }
    return {
      ok: true,
      steps,
      model: extracted.model,
      rights,
      created: createdByPlan(actions),
      intent,
      equivalence,
      canonicalNames: canonical.renames,
      changes: guarded.changes,
      preamble: enginePlan.preamble,
      data: forms.tables,
      diagnostics,
    }
  } catch (error) {
    if (error instanceof IntentStepFailed)
      return { ok: false, diagnostics: [error.diagnostic] }
    // Копія жертовна: обрив з'єднання з нею — недоведеність, а не стан цілі
    if (error instanceof ApplyConnectionLost)
      return { ok: false, diagnostics: [cloneLost()] }
    throw error
  }
}

/**
 * Власники тіні в старих іменах перейменованих таблиць. Перепис називає
 * таблицю `relation <схема>.<ім'я>` у формі `regclass`, яку дає й
 * `quoteIdent`; залежні об'єкти (індекси, послідовності колонок) `readOwners`
 * уже пропустив.
 */
function ownersInOldNames(
  shadow: { session: string; owners: readonly ObjectOwner[] },
  newToOld: ReadonlyMap<string, string>
): { session: string; owners: ObjectOwner[] } {
  const relation = (key: string): string => {
    const [schema, name] = JSON.parse(key) as [string, string]
    return `relation ${quoteIdent(schema)}.${quoteIdent(name)}`
  }
  const renamed = new Map(
    [...newToOld].map(([to, from]) => [relation(to), relation(from)])
  )
  return {
    session: shadow.session,
    owners: shadow.owners.map((o) => ({
      ...o,
      object: renamed.get(o.object) ?? o.object,
    })),
  }
}

/**
 * Старе ім'я кожної колонки, яку намір перейменував, за її новим іменем:
 * ланцюжок перейменувань у порядку кроків (обмін іде через тимчасове ім'я).
 */
function columnsNewToOld(
  columns: RenameIntent["columns"]
): Map<string, string> {
  const original = new Map<string, string>()
  for (const c of columns) {
    const from = JSON.stringify([c.table.schema, c.table.name, c.from])
    const first = original.get(from) ?? c.from
    original.delete(from)
    original.set(JSON.stringify([c.table.schema, c.table.name, c.to]), first)
  }
  return original
}

/**
 * Блокування плану за слідом кроків (спека промоції §7.2, «З'єднання й
 * блокування»): слід кожного кроку з провайдерськими
 * замками, право ролі на явний
 * `LOCK` кожної його таблиці на живій цілі (READ ONLY) і замки з неявними
 * замками. `ACCESS EXCLUSIVE` на таблиці поза межею двигуна — попередження:
 * її читання блоковані на всю транзакцію.
 *
 * Тією самою транзакцією READ ONLY — те, що ціль дає ревалідації тіл
 * (спека промоції §7.2): шлях пошуку сесії, під яким раннер перевіряє
 * тіла, і функції, яких перевірка не бачить, для попередження у виводі плану.
 */
async function lockPlan(
  reader: ApplyDatabase,
  target: DbConnection,
  o: {
    scope: EngineScope
    role: string
    steps: readonly PlanStep[]
    parse: SqlParser
    /** План несе промоцію: без `plpgsql_check` — відмова, а не попередження. */
    promotion: boolean
    /** `planPlatformFunctions` бажаної моделі. */
    platformFunctions: readonly string[]
    /**
     * Таблиці кроків даних: обчислення й запис займають таблицю запису в
     * старому імені `SHARE ROW EXCLUSIVE`, окремим
     * слідом з першим `d<N>` таблиці.
     */
    data: readonly Pick<PlannedDataTable, "before" | "columns">[]
    models: Omit<FootprintModels, "live">
  }
): Promise<{
  locks: TableLock[]
  implicitLocks: ImplicitLock[]
  foreignKeys: PlanArtifact["foreignKeys"]
  lockWarnings: EngineDiagnostic[]
  revalidationSearchPath: string
  blindFunctions: string[]
  plpgsqlCheck: PlpgsqlCheckMode
  /** Попередження чи відмова `plan.plpgsql-check-unavailable`. */
  checkDiagnostics: EngineDiagnostic[]
}> {
  const { scope, steps } = o
  // FK живої цілі — до сліду: таблиця поза межею двигуна, що посилається на
  // колонку зі зміною типу, моделям каталогу невидима. Права — тією самою транзакцією READ ONLY
  const {
    footprint,
    rights,
    foreignKeys,
    revalidationSearchPath,
    blindFunctions,
    checks,
  } = await reader.transaction(target, "rollback", async (tx) => {
    // Таблиці й FK — в артефакт (спека промоції §7.2): раннер звіряє їх
    // тим самим читанням перед блокуваннями
    const subjects = footprintSubjects(steps, o.models)
    const live = await readLiveForeignKeys(tx, subjects)
    const footprint = [
      ...o.data.map((t) => ({
        step: dataTableStep(t),
        tables: [
          {
            schema: t.before.schema,
            name: t.before.table,
            mode: "shareRowExclusive" as const,
          },
        ],
      })),
      ...planFootprint(steps, { ...o.models, live }),
    ]
    const checks = await planFunctionChecks(tx, {
      promotion: o.promotion,
      installable: PROVIDER_INSTALLABLE_EXTENSIONS,
    })
    return {
      footprint,
      foreignKeys: { subjects, live },
      rights: await readLockRights(tx, footprintTables(footprint)),
      revalidationSearchPath: await readSessionSearchPath(tx),
      checks,
      blindFunctions: await readBlindFunctions(
        tx,
        checks.mode === "unavailable" ? "unavailable" : "available",
        o.platformFunctions
      ),
    }
  })
  const { locks, implicitLocks } = planLocks({ footprint, rights })
  // Крок попередження — перший, чий слід бере на таблиці ACCESS EXCLUSIVE
  const exclusiveStep = (l: TableLock): string =>
    footprint.find((f) =>
      f.tables.some(
        (t) =>
          t.mode === "accessExclusive" &&
          t.schema === l.schema &&
          t.name === l.name
      )
    )?.step ?? ""
  const foreign = [...locks, ...implicitLocks]
    .filter(
      (l) => l.mode === "accessExclusive" && !scope.schemas.includes(l.schema)
    )
    .sort(
      (a, b) => byCodeUnit(a.schema, b.schema) || byCodeUnit(a.name, b.name)
    )
  const lockWarnings = foreign.map((l) =>
    applyDiagnostic("plan.foreign-exclusive-lock", "warning", {
      table: `${quoteIdent(l.schema)}.${quoteIdent(l.name)}`,
      step: exclusiveStep(l),
    })
  )
  return {
    locks,
    implicitLocks,
    foreignKeys,
    lockWarnings,
    revalidationSearchPath,
    blindFunctions,
    plpgsqlCheck: checks.mode,
    checkDiagnostics: checks.diagnostics,
  }
}

/** Відмови перепису власників: план і звірка (`diff`) — одна порада, різні коди. */
export type OwnerRefusalCode = "plan.owner-mismatch" | "engine.owner-not-member"

const ownersDiagnostic = (
  code: OwnerRefusalCode,
  objects: readonly string[]
): EngineDiagnostic =>
  applyDiagnostic(code, "error", {
    count: objects.length,
    objects: objects
      .slice(0, OWNER_LIMIT)
      .concat(objects.length > OWNER_LIMIT ? ["…"] : [])
      .join(", "),
  })

/**
 * Передперевірка власників межі на цілі — до будь-якого витягу. Двигун не
 * будує витягу цілі, де роль сесії не є членом ролі-власника об'єкта
 * (відмова «capability»), тож і план, і звірка (`diff`) питають це наперед і
 * відмовляють з порадою, а не падають. Членство рахується з успадкуванням
 * (`readOwners`): член без нього об'єкт не змінить і не зніме. Межа — та, що читає двигун
 * (`readOwners`). `owners` — повний перепис цілі для подальшого порівняння.
 */
export async function checkOwnerMembership(
  reader: ApplyDatabase,
  target: DbConnection,
  scope: EngineScope,
  code: OwnerRefusalCode
): Promise<{
  owners: { session: string; owners: ObjectOwner[] }
  refusal?: EngineDiagnostic
}> {
  const owners = await reader.transaction(target, "rollback", (tx) =>
    readOwners(tx, scope)
  )
  const strangers = owners.owners
    .filter((owner) => !owner.member)
    .map(
      (owner) =>
        `${owner.object} (owner ${owner.owner}, whose privileges ${owners.session} does not have)`
    )
  return strangers.length > 0
    ? { owners, refusal: ownersDiagnostic(code, strangers) }
    : { owners }
}

/**
 * Перепис власників об'єктів, що є і в цілі, і в тіні. Та сама проєкція, що
 * в двигуна: власник, рівний ролі сесії своєї бази, — типовий. Тож об'єкт
 * тіні, яким володіє її роль сесії, в цілі має належати ролі сесії цілі, і
 * різні ролі адміністрування тіні й застосування хибної відмови не дають.
 * Об'єкт пресету провайдера, яким у тіні володіє інша роль (`public` —
 * `pg_database_owner`), порівнюється за іменем ролі. Об'єкт лише цілі план
 * зніме чи змінить: йому досить, щоб роль сесії була членом ролі-власника,
 * а це перевірено ще до витягу (крок 2а). Залежні об'єкти (індекс, рядковий
 * тип, послідовність колонки) `readOwners` уже пропустив: їхній власник іде
 * за господарем.
 */
function ownerMismatches(
  target: { session: string; owners: readonly ObjectOwner[] },
  shadow: { session: string; owners: readonly ObjectOwner[] }
): string[] {
  const expected = new Map(
    shadow.owners.map((o) => [
      o.object,
      o.owner === shadow.session ? target.session : o.owner,
    ])
  )
  return target.owners.flatMap((o) => {
    const owner = expected.get(o.object)
    return owner === undefined || owner === o.owner
      ? []
      : [`${o.object} (owner ${o.owner}, expected ${owner})`]
  })
}

/**
 * SQL двигуна, якого не читає парсер, — дефект адаптера: `classifySteps` і
 * `lintSteps` кинули б на ньому виняток. Перевіряється наперед, щоб план
 * відмовив діагностикою з id кроку (`stepId` зі зсувом на кроки наміру, як
 * у `classifySteps`).
 */
function unparsableSteps(
  actions: readonly EngineAction[],
  parse: SqlParser,
  offset = 0
): EngineDiagnostic[] {
  return actions.flatMap((action, index) => {
    const result = parse(action.sql)
    return result.ok
      ? []
      : [
          applyDiagnostic("plan.unparsable-step", "error", {
            step: stepId(offset + index),
            message: result.message,
          }),
        ]
  })
}

type ProofResult =
  | { ok: true; resultCatalog: CatalogModel; diagnostics: EngineDiagnostic[] }
  | { ok: false; diagnostics: EngineDiagnostic[] }

/**
 * Доказ (платформна спека §6.2). Копія поточного стану цілі, перевірена трьома
 * незалежними способами; той самий раннер у режимі `proof`; далі план
 * «копія → бажана тінь» порожній і відбиток копії = бажаний без `owner`.
 * Копія без даних доводить збіжність схеми, а не сумісність із даними.
 */
async function prove(
  engine: SchemaEngine,
  dbs: PlanDatabases,
  o: ShadowOptions,
  witness: (db: DbConnection, scope: EngineScope) => Promise<Witness>,
  p: {
    scope: EngineScope
    live: Witness
    desired: Witness
    model: CompiledModel
    /** Зміни типу колонок плану: їхні відмови видно лише на базі. */
    typeChanges: readonly TypeChange[]
    plan: ExecutablePlan
  }
): Promise<ProofResult> {
  const outcome = await engine.withTargetClone(
    o,
    p.live.extracted,
    p.scope,
    async (clone): Promise<ProofResult> => {
      const copy = await witness(clone, p.scope)
      const mismatch = cloneMismatch(engine, p.scope, p.live, copy)
      if (mismatch.length > 0) return { ok: false, diagnostics: mismatch }

      // Залежні від колонок зі зміною типу й приведення сторожів — на копії
      // до прогону: прогін упав би на першому сирим збоєм кроку. Плану без
      // зміни типу зайва транзакція на копії ні до чого
      const blocked =
        p.typeChanges.length === 0
          ? []
          : await typeChangeProof(dbs.scratch, clone, p.typeChanges, p.plan)
      if (blocked.length > 0) return { ok: false, diagnostics: blocked }
      // Негодящий запит звірки мусить упасти на плані, а не на робочій базі
      const rows =
        p.plan.groupRows === null
          ? []
          : await rowCheckProof(
              dbs.scratch,
              clone,
              p.plan.groupRows,
              p.plan.steps
            )
      if (rows.length > 0) return { ok: false, diagnostics: rows }

      const run = await executePlan(dbs.scratch, clone, p.plan, {
        mode: "proof",
        planHash: PROOF_PLAN_HASH,
        allow: p.plan.requiredPermissions,
        snapshot: canonicalSnapshot(p.model),
        runtimeCatalog: buildRuntimeCatalog(p.model),
      })
      if (run.status !== "committed")
        return { ok: false, diagnostics: run.diagnostics.map(asProofRefusal) }

      const after = await witness(clone, p.scope)
      const afterPlan = engine.plan(
        after.extracted.catalog,
        p.desired.extracted.catalog,
        p.scope
      )
      const remaining = afterPlan.actions
      // Помилка плану двигуна (зокрема невідома преамбула) означає, що порожній
      // чи ні план не можна вважати доказом
      const planErrors = errorsOf(afterPlan)
      if (planErrors.length > 0) return { ok: false, diagnostics: planErrors }
      if (remaining.length > 0)
        return {
          ok: false,
          diagnostics: [
            applyDiagnostic("plan.proof-not-empty", "error", {
              count: remaining.length,
              first: remaining[0]!.sql,
            }),
          ],
        }
      const sections = differingAcross(p.desired.fingerprint, after.fingerprint)
      if (sections.length > 0)
        return {
          ok: false,
          diagnostics: [
            applyDiagnostic("plan.fingerprint-disagrees", "error", {
              sections: sections.join(", "),
            }),
          ],
        }
      // Модель копії після прогону, а не бажаної тіні: порядок колонок цілі
      // інший, а marker має описувати саме ціль після застосування
      // Попередження прогону — звірка сліду замків — ідуть у діагностику плану
      return {
        ok: true,
        resultCatalog: after.extracted.model,
        diagnostics: run.diagnostics,
      }
    }
  )
  if (outcome.status === "shadow-failed")
    return { ok: false, diagnostics: outcome.diagnostics }
  const diagnostics = [...outcome.diagnostics, ...outcome.value.diagnostics]
  return outcome.value.ok && !hasError(diagnostics)
    ? { ...outcome.value, diagnostics }
    : { ok: false, diagnostics }
}

/**
 * Відмови змін типу на копії. Обрив з'єднання тут — така сама недоведеність,
 * як обрив прогону-доказу (див. `asProofRefusal`): копія жертовна, ціль ніхто
 * не чіпав.
 */
async function typeChangeProof(
  scratch: ApplyDatabase,
  clone: DbConnection,
  changes: readonly TypeChange[],
  plan: ExecutablePlan
): Promise<EngineDiagnostic[]> {
  try {
    return await scratch.transaction(clone, "rollback", (tx) =>
      typeChangeRefusals(tx, changes, plan.steps)
    )
  } catch (error) {
    if (!(error instanceof ApplyConnectionLost)) throw error
    return [
      applyDiagnostic("engine.clone-failed", "error", {
        detail:
          "the connection to the copy was lost while checking the column type changes, so the plan could not be proved; nothing was written to the database",
      }),
    ]
  }
}

/** Кожен запит звірки рядків групи — на копії, яка ще має старі назви. */
async function rowCheckProof(
  scratch: ApplyDatabase,
  clone: DbConnection,
  rows: GroupRows,
  steps: readonly PlanStep[]
): Promise<EngineDiagnostic[]> {
  try {
    await scratch.transaction(clone, "rollback", async (tx) => {
      const run = async (
        step: string,
        data: PlanStep["data"],
        sql: string
      ): Promise<void> => {
        try {
          await withLocalSettings(tx, groupStepSettings({ data }), () =>
            tx.query(sql)
          )
        } catch (error) {
          if (!(error instanceof ApplyDbError)) throw error
          throw new IntentStepFailed(
            applyDiagnostic("apply.step-failed", "error", {
              step,
              sqlstate: error.sqlstate ?? "unknown",
              error: error.message,
            })
          )
        }
      }
      // Обчислення по одному рядку займає ті самі назви тимчасових таблиць
      await tx.query("SAVEPOINT simetra_by_row")
      for (const sql of rows.byRow) await run("group rows", "compute", sql)
      await tx.query("ROLLBACK TO SAVEPOINT simetra_by_row")
      for (const s of steps)
        if (s.data === "compute") await run(s.id, s.data, s.sql)
      for (const c of rows.checks)
        // Запит людини йде під налаштуваннями, які `plan` показує поруч
        for (const [data, sql] of [
          [c.data, c.sql],
          ["compute", c.rest],
        ] as const)
          if (sql !== null)
            await run(
              `row check ${c.kind} of ${c.table.schema}.${c.table.name} (${c.columns.join(", ")})`,
              data,
              sql
            )
    })
    return []
  } catch (error) {
    if (error instanceof IntentStepFailed) return [error.diagnostic]
    if (error instanceof ApplyConnectionLost) return [cloneLost()]
    throw error
  }
}

/** Помилки самого плану двигуна: попередження вже звучать у результаті порту. */
function errorsOf(plan: EnginePlan): EngineDiagnostic[] {
  return plan.diagnostics.filter((d) => d.severity === "error")
}

/**
 * Перевірка раннера перед `COMMIT` у режимі `proof` — це і є крок 10
 * доказу: відбиток копії після кроків проти бажаного без `owner`. Відмова
 * доказу називається кодом доказу, а не кодом застосування: на цілі ще
 * нічого не застосовувалось.
 *
 * Обрив з'єднання з копією так само не стосується цілі: текст раннера («під
 * час застосування», «шукайте в ledger») послав би того, хто планує,
 * перевіряти базу, якої ніхто не чіпав. Копія жертовна, тож її результат
 * не цікавий — план просто не доведено. `engine.clone-failed` — про копію,
 * і його підказка вже називає режим з'єднання тіні як можливу причину.
 */
function asProofRefusal(d: EngineDiagnostic): EngineDiagnostic {
  switch (d.code) {
    case "apply.verify-failed":
      return applyDiagnostic("plan.fingerprint-disagrees", "error", {
        sections: d.params.sections ?? "",
      })
    case "apply.connection-lost":
      return applyDiagnostic("engine.clone-failed", "error", {
        detail:
          "the connection to the copy was lost during the proof run, so the plan could not be proved; nothing was written to the database",
      })
    default:
      return d
  }
}

/**
 * Точність копії трьома незалежними способами (платформна спека §6.2): план двигуна
 * «копія → ціль» порожній, моделі каталогу рівні, відбиток копії = відбиток
 * цілі без `owner`. Кожен спосіб сліпий до свого: двигун — до того, чого не
 * планує, модель — до того, чого не несе, відбиток — до того, що поза межею.
 */
function cloneMismatch(
  engine: SchemaEngine,
  scope: EngineScope,
  live: Witness,
  copy: Witness
): EngineDiagnostic[] {
  const out: EngineDiagnostic[] = []
  const copyToLive = engine.plan(
    copy.extracted.catalog,
    live.extracted.catalog,
    scope
  )
  const actions = copyToLive.actions
  // Плану з помилкою довіряти не можна: порожні дії тоді нічого не доводять
  out.push(...errorsOf(copyToLive))
  if (actions.length > 0)
    out.push(
      clonedUnlike(
        "plan",
        `${actions.length} engine action(s), the first is \`${actions[0]!.sql}\``
      )
    )
  // Порядок колонок — точно: копія мусить відтворювати ціль, і marker бере
  // модель саме з копії
  const differences = diffCatalogModels(
    live.extracted.model,
    copy.extracted.model,
    { columnOrder: true }
  )
  if (differences.length > 0)
    out.push(clonedUnlike("model", limited(differences.map((d) => d.path))))
  const sections = differingAcross(live.fingerprint, copy.fingerprint)
  if (sections.length > 0)
    out.push(clonedUnlike("fingerprint", sections.join(", ")))
  return out
}
