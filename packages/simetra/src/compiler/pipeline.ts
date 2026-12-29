import {
  METADATA_KINDS,
  PROVIDER_IDENTITY_SOURCES,
  type MetadataKind,
  type PhysicalSnapshot,
  type Project,
} from "simetra/model"
import type {
  CompileResult,
  CompiledModel,
  CompiledScopeKind,
  SourceObject,
} from "./compile"
import {
  compareStrings,
  diagnostic,
  isRepairError,
  sortDiagnostics,
  type Diagnostic,
} from "./diagnostics"
import { modelHash } from "./canonical"
import {
  accessContracts,
  buildAccessUnits,
  readBoundaries,
} from "./access-units"
import {
  buildContracts,
  registerContracts,
  derivedFunctions,
  eventSubscriptionContracts,
  membershipContracts,
  numberingContracts,
  usersContractOf,
  mainTableOf,
  type RightsContract,
} from "./contracts"
import {
  buildFunctionExecuteUnits,
  executeEntries,
  executePurposes,
  checkExecuteTypeReferences,
  type FunctionExecuteSources,
  generatedGrantConflicts,
} from "./function-execute"
import {
  adoptedReferenceTargets,
  buildAdoptedReferenceUnits,
  checkAdoptedReferences,
} from "./adopted-references"
import { buildAdoptedUnits, checkAdoptedAccess } from "./adopted-layer"
import { buildPresentation } from "./presentation"
import { interfaceDiagnostics } from "./interface/checks"
import { reportDiagnostics } from "./reports/checks"
import { rowBudgetDiagnostics } from "./row-budget"
import { buildRuntimeCatalog } from "./runtime-catalog"
import {
  PROJECT_FILE,
  readFiles,
  type FilesStageResult,
  type ParsedObject,
} from "./stages/files"
import { checkIdentity } from "./stages/identity"
import { effectiveNumberings } from "./numerators"
import { checkDeclaredExpressions, checkIntegrity } from "./stages/integrity"
import {
  accessDimensionContracts,
  rightsContracts,
  rightsProjection,
  roleContracts,
  sourceContracts,
} from "./rights/contracts"
import {
  buildRightsUnits,
  hasActorSnapshot,
  hasRightsFunctions,
  hasVisibleUsers,
} from "./rights/functions"
import { buildClientSnapshotUnits } from "./rights/client-snapshot"
import { buildRequireUnits } from "./rights/require-units"
import { buildExplainUnits } from "./rights/explain-units"
import { buildRightsGuardUnits } from "./rights/guard-units"
import { snapshotExemptWriters } from "./rights/snapshot-exempt-writers"
import { snapshotSources } from "./rights/snapshot-sources"
import { scopeKindUnreadWarnings } from "./rights/scope-kind-warnings"
import {
  invitationIssuerDimensionWarnings,
  invitationKinds,
  platformActionTargets,
  standardActionsOf,
} from "./rights/invitations"
import { selfSignUpWarnings } from "./rights/self-sign-up-warning"
import {
  rootCreatedByCommand,
  missingRoleGrants,
  rootCreatorAdminWarnings,
  rootCreatorUnreachableWarnings,
} from "./rights/role-checks"
import {
  rightsCatalogContracts,
  rightsCatalogTables,
} from "./rights/system-catalogs"
import { checkLinks } from "./stages/links"
import {
  buildModel,
  enumTypeOf,
  folderColumnOf,
  kindLabelOf,
  rowTypesOf,
} from "./stages/model"
import { ownerGraphOf } from "./stages/owner-closure"
import {
  buildMovementFunctions,
  movementWrapperName,
} from "./movement-functions"
import { buildAuthorUnits } from "./author-units"
import { checkBasedOn, checkObjectEvents } from "./event-declarations"
import { catalogCommandContracts } from "./catalog-command/contracts"
import { checkModuleOwners, checkReportModules } from "./object-modules"
import { buildAdmitUnits } from "./catalog-command/admit"
import { buildMarkTargetsUnits } from "./catalog-command/mark-targets"
import { buildCatalogCommandUnits } from "./catalog-command/units"
import { buildSignalUnits } from "./signal/units"
import { buildStorageUnits } from "./platform/storage"
import { buildRightsSignalUnits } from "./rights/signal-triggers"
import { folderContracts } from "./folders"
import { buildHierarchyUnits } from "./hierarchy-units"
import { buildBodyFormatUnits } from "./body-format-units"
import { buildDocumentMomentUnits } from "./document-moment-units"
import { buildLanguageStateUnits } from "./language-state-units"
import { buildNumberingUnits } from "./numbering-units"
import { buildMovementFunctionUnits, buildPostingUnits } from "./posting-units"
import {
  buildRegisterWriteUnits,
  registerWriteContracts,
} from "./register-write-units"
import { buildTotalsUnits } from "./totals-units"
import { buildVirtualTableUnits } from "./virtual-table-units"
import { buildMechanicsUnits } from "./mechanics-units"
import { buildKeyUnits } from "./key-units"
import { buildCarrierUnits } from "./rights/carrier-units"
import { buildRebindUnits } from "./rights/rebind-units"
import { buildCommandUnits } from "./rights/command-units"
import { buildEffectsUnits } from "./rights/effects-units"
import { buildInvitationUnits } from "./rights/invitation-units"
import {
  buildSubscriptionUnits,
  subscriptionTriggerConflicts,
} from "./subscription-units"
import { buildMembershipFunctions, membershipsOf } from "./membership-functions"
import { buildPlatformUnits, hasPinReader } from "./platform/units"
import {
  checkSqlModules,
  closedModuleOwners,
  platformFormSources,
  staticFormSources,
} from "./sql/closed-forms"
import { creationOrder } from "./sql/dependencies"
import { checkDeclaredGuards, declaredFunctionStates } from "./sql/guard-of"
import { checkDebt, debtPredicate } from "./sql/debt"
import {
  checkDeclaredChecks,
  checkDeclarations,
  declaredFunctions,
} from "./sql/declarations"
import {
  checkFunctionBodies,
  checkPlatformCalls,
  modelViews,
} from "./sql/function-body"
import { executeRoles } from "./sql/execute-grants"
import { checkFunctionSettingsShell } from "./sql/function-settings-shell"
import {
  checkExpressionCalls,
  expressionScope,
  type ExpressionScope,
} from "./sql/expression-calls"
import { checkKindTableVerbatim } from "./sql/kind-table-verbatim"
import { providerCalls } from "./sql/command-context"
import { kindTables } from "./sql/kind-tables"
import { loadSqlParser, type SqlParser } from "./sql/parse"
import { copyColumns } from "./copy-columns"
import { buildExternalSessionUnits } from "./external-session-units"
import { buildSchemaUsageUnits } from "./schema-usage"
import { loadPlpgsqlParser } from "./sql/plpgsql"
import { checkDeclaredForms } from "./sql/declared-forms"
import { PLATFORM_READ_FUNCTIONS } from "./platform/names"
import { qualifiedName } from "./sql/identity"
import { callSites } from "./sql/call-sites"
import { checkFunctionCallers } from "./sql/function-callers"
import { checkGeneratedAttributes } from "./sql/generated-calls"
import { policyFunctions, type PolicyFunctions } from "./sql/policy-functions"
import { assertPinnedSearchPath } from "./sql/pinned-search-path"
import { embedRowRules } from "./sql/row-rule"
import { withoutPlatformSchema } from "./sql/reserved-schema"
import {
  namespaceConflicts,
  readSqlUnits,
  unitDuplicates,
  type SqlSource,
  type SqlUnit,
  type UnitGenerator,
  type VerbatimUnit,
} from "./sql/units"

// Внутрішній модуль: з `simetra/compiler` не експортується, публічні двері —
// лише `compile()`.
export { readFiles }

/**
 * Кваліфіковані імена згенерованих функцій членства, яким може довіряти
 * перевірка функції значень виміру (стадія 5). Стадії 4 і 5 ідуть підряд до
 * гейта помилок, тож довідник, на членство якого стадія 4 вже поскаржилась,
 * сюди не входить: зламане членство не легалізує виклик своєї функції.
 */
function validMembershipFunctions(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  project: Project,
  integrity: readonly Diagnostic[]
): ReadonlySet<string> {
  const broken = new Set(
    integrity
      .filter(
        (d) =>
          d.code.startsWith("membership.") ||
          d.pointer.startsWith("/membership")
      )
      .map((d) => d.file)
  )
  const valid = objects.filter((object) => !broken.has(object.file))
  return new Set(
    membershipsOf(valid, physical, project).flatMap((m) =>
      [m.myMember, m.setFunction].flatMap((fn) =>
        fn === undefined ? [] : [qualifiedName(fn.schema, fn.name)]
      )
    )
  )
}

/**
 * Стадії 2–5 і вихід над результатом стадії 1. Шов між `readFiles` і
 * `runStages` — межа «розібрані дані → їхні читачі»: ратчет «поле без
 * споживача» стоїть саме тут і бачить, які поля схем хтось прочитав.
 */
export async function runStages(
  stage1: FilesStageResult,
  options: { repair?: true } = {}
): Promise<CompileResult> {
  // Гейт стадій: у режимі `repair` помилки класу ремонту його не закривають
  // (спека декларацій функцій §5.1) — модель будується, а `ok` лишається
  // `false` за `hasErrors`.
  const blocks = (diagnostics: readonly Diagnostic[]) =>
    diagnostics.some(
      (d) =>
        d.severity === "error" && !(options.repair === true && isRepairError(d))
    )
  const [parse, plpgsql] = await Promise.all([
    loadSqlParser(),
    loadPlpgsqlParser(),
  ])
  const {
    stage2,
    numberings,
    upstream,
    stage3,
    sql,
    declared,
    derived,
    calls,
    policies,
  } = sqlStage(stage1, parse)
  // id є в кожного об'єкта, лише коли стадія 2 чиста; її помилки закривають
  // шлях до вкладення правил і далі, тож порожнє id сюди не доходить.
  const idByFile = new Map(stage1.objects.map((o) => [o.file, o.id ?? ""]))
  const ownerId = (ownerFile: string) => idByFile.get(ownerFile) ?? ""
  const folderByFile = new Map(
    stage1.objects.map((o) => [o.file, folderColumnOf(o)])
  )
  // Правило рядка модуля виду — CHECK таблиці у знімку, а не одиниця: його
  // вкладено до стадії 4, тож цілісність, залежності, рендер і хеш бачать одну
  // правду про таблицю. Правило поза модулем виду вже назване нижче.
  const owners = closedModuleOwners(stage1.objects)
  const embedded =
    stage3 === undefined
      ? undefined
      : embedRowRules(
          stage3.physical,
          sql.rowRules.filter(
            (r) => r.ownerFile !== undefined && owners.has(r.ownerFile)
          ),
          (ownerFile) => idByFile.get(ownerFile),
          (ownerFile) => folderByFile.get(ownerFile)
        )
  // Таблиці видів — зі знімка стадії 3. Без неї компіляцію вже зупиняють
  // помилки вище за течією, тож порожній знімок лише для судження запису
  // сесії боргу (`docs/architecture/application-sql.md` «`search_path` і
  // динамічний текст»): ратчет на ньому не судиться.
  const kinds = kindTables(stage1.objects, stage3?.physical.tables ?? [])
  // Ратчет боргу судить лише повні одиниці: без стадії 3 ідентичності
  // функцій (типи рядків) неповні, і `sql.debt-grows` на вже зламаній
  // компіляції був би шумом.
  const debt =
    stage1.sqlDebt === undefined || stage3 === undefined
      ? { grows: [], stale: [] }
      : checkDebt(
          sql.units,
          stage1.objects,
          stage1.project,
          kinds,
          stage1.sqlDebt,
          !sql.diagnostics.some((d) => d.code === "sql.parse"),
          parse,
          plpgsql,
          declared,
          calls,
          policies
        )
  // Вирази прийнятих таблиць цієї стадії не мають, тож для них поза переліком
  // лише згенеровані функції, що читають.
  const expressions = (reading: boolean): ExpressionScope | undefined =>
    derived === undefined || stage1.project === undefined
      ? undefined
      : expressionScope(
          sql.units,
          new Set(
            derived
              .filter(
                (f) => !reading || f.reads === true || f.membership === true
              )
              .map((f) => `${f.schema}.${f.name}`)
          )
        )
  const unitExpressions = expressions(false)
  // Функції, `EXECUTE` яких виводить платформа: одні джерела для перевірки
  // підпису раннього блоку й для генератора грантів.
  const executeSources: FunctionExecuteSources = {
    forms: platformFormSources(stage1.objects, stage1.project, policies),
    declared,
    units: sql.units,
    moduleOwners: owners,
  }
  // Модуль виду 1С звужено до закритих форм: вид власника одиниці — з її
  // `ownerFile`, тож перевірка не чекає моделі стадії 3.
  // Борг — рівно те, що рахує ратчет: одне правило для м'якших суджень боргу.
  const isDebt = debtPredicate(
    stage1.objects,
    stage1.project,
    kinds,
    parse,
    plpgsql,
    modelViews(sql.units),
    sql.units,
    declared,
    calls,
    policies
  )
  const sites =
    stage1.project === undefined
      ? []
      : callSites({
          units: sql.units,
          objects: stage1.objects,
          project: stage1.project,
          parse,
          plpgsql,
        })
  const early = [
    ...upstream,
    ...sql.diagnostics,
    // Форма виразів і типів прийнятих таблиць — перед суддями, які їх читають:
    // нерозібраний текст ті пропускають, бо тут уже є помилка.
    ...(stage1.project === undefined
      ? []
      : checkDeclaredForms(stage1.objects, stage1.project, parse)),
    ...checkSqlModules(
      stage1.objects,
      sql.units,
      sql.rowRules,
      isDebt,
      parse,
      plpgsql,
      declared,
      calls,
      policies
    ),
    // Функція, яку кличе дослівна політика, поза формою функції політики —
    // помилка класу ремонту (спека декларацій функцій §5.8): її розпізнано
    // одразу після розбору `.sql`, тож вона стоїть поруч із ратчетом боргу.
    ...policies.diagnostics,
    // Оболонку судимих функцій задає лише `CREATE`
    // (`docs/architecture/application-sql.md` «`search_path` і динамічний
    // текст»): набір судимих відомий до стадії 3, тож помилка стоїть поруч із
    // формами модулів.
    ...checkFunctionSettingsShell(
      stage1.objects,
      stage1.project,
      sql.units,
      parse,
      plpgsql,
      declared,
      calls.models,
      policies
    ),
    // Резолв декларацій функцій (спека декларацій функцій §5.1) потребує лише
    // одиниць і метаданих, тож стоїть у ранньому блоці: нерезолвлена
    // декларація не має доходити до генератора `EXECUTE`.
    ...checkDeclarations(
      stage1.functionsFiles,
      sql.units,
      stage1.objects,
      stage1.project,
      new Set(
        sql.diagnostics.filter((d) => d.code === "sql.parse").map((d) => d.file)
      ),
      policies
    ),
    // Аргумент `%type` функції з виведеним `EXECUTE` (#300) — помилка до
    // генератора `EXECUTE`: інакше функція лишилася б з `EXECUTE` від `PUBLIC`.
    ...checkExecuteTypeReferences(executeSources),
    ...debt.grows,
    // Дослівна політика чи тригер на таблиці виду і тіло функції, що її
    // пише, — помилка раннього блоку поруч із ратчетом боргу (Правило 1,
    // `docs/architecture/application-sql.md` «Шляхи запису»): стадія 5 за нею
    // не запускається, а знімок таблиць уже є — стадія 3 будує його до розбору
    // `.sql`.
    ...(stage3 === undefined
      ? []
      : checkKindTableVerbatim(
          stage1.objects,
          stage3.physical.tables,
          sql.units,
          parse,
          plpgsql
        )),
    // Прийнята таблиця без RLS, яку дістає сесія: межа агента на ній не діє.
    // Привілеї — факти тих самих дослівних грантів, що й у правил вище.
    ...(stage3 === undefined
      ? []
      : checkAdoptedAccess(
          stage3.physical.tables,
          kinds,
          stage1.objects,
          sql.units,
          parse
        )),
    // Дозвільний перелік операторів тіла і виклики функцій платформи
    // (`docs/architecture/application-sql.md` «Дозволені оператори тіла»,
    // «Виклики функцій платформи») знімка не потребують: стадія 5 після них
    // судить лише прочитані тіла.
    ...checkFunctionBodies(
      stage1.objects,
      stage1.project,
      sql.units,
      parse,
      plpgsql,
      calls,
      policies
    ),
    ...checkPlatformCalls(sql.units, parse, plpgsql, declared),
    // Функцію закритої схеми кличуть лише дослівні політики й функції тієї
    // самої схеми, функцію множини скоупу чи значень виміру — лише платформа
    // (спека декларацій функцій §5.8): поруч із відмовою функції політики,
    // щоб автор бачив усі одразу.
    ...(stage1.project === undefined
      ? []
      : checkFunctionCallers({
          units: sql.units,
          project: stage1.project,
          policies,
          sites,
        })),
    // Виклики подань і політик — дозвільний перелік виразів
    // (`docs/architecture/application-sql.md` «Виклики функцій платформи»).
    ...(unitExpressions === undefined
      ? []
      : checkExpressionCalls(sql.units, unitExpressions, parse)),
    ...(embedded?.diagnostics ?? []),
  ]
  if (
    blocks(early) ||
    stage1.project === undefined ||
    stage3 === undefined ||
    embedded === undefined
  ) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([...early, ...debt.stale]),
    }
  }
  const physical = embedded.physical

  const integrity = [
    ...checkIntegrity(
      stage1.objects,
      stage2.references,
      { ...stage3, physical },
      stage1.project,
      sql.units,
      numberings,
      stage1.functionsFiles,
      stage1.formFiles
    ),
    ...checkObjectEvents(
      stage1.objects,
      stage1.moduleFiles,
      physical.tables,
      stage1.project.naming.attributeCase
    ),
    ...checkReportModules(stage1.objects, stage1.moduleFiles),
    ...checkBasedOn(stage1.objects),
    ...checkDeclaredExpressions(
      stage1.objects,
      stage1.project,
      expressions(true)!,
      parse
    ),
  ]
  const links = checkLinks(
    stage1.objects,
    stage2.references,
    stage1.project,
    physical,
    sql.units,
    parse,
    plpgsql,
    validMembershipFunctions(
      stage1.objects,
      physical,
      stage1.project,
      integrity
    ),
    rightsCatalogTables(stage1.objects, physical),
    declared,
    policies
  )
  const staged = sortDiagnostics([
    ...early,
    ...debt.stale,
    ...integrity,
    ...links.diagnostics,
  ])
  if (blocks(staged)) return { ok: !hasErrors(staged), diagnostics: staged }

  const rights = rightsContracts(
    stage1.objects,
    stage2.references,
    physical,
    stage1.project,
    stage3.bindings
  )
  const roles = roleContracts(stage1.objects, stage2.references)
  // Рівень ролі й вимоги дій видно лише на контрактах прав, а ті будуються
  // лише на моделі без помилок — тож ці помилки йдуть після гейта стадій 4–5,
  // як конфлікти тригерів нижче.
  const projection = rightsProjection(
    stage1.objects,
    stage2.references,
    rights,
    roles,
    stage1.project
  )
  const projected = [
    ...projection.diagnostics,
    ...missingRoleGrants(
      { roles, rightsProjection: projection.rows },
      stage1.objects
    ),
  ]
  if (projected.length > 0) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([...staged, ...projected]),
    }
  }
  // Вид скоупу, об'єктів якого не читає жодна роль
  // (`docs/architecture/rights.md` «Політики читання»), творця кореня без
  // адміністрування прав рівня (`docs/architecture/rights-administration.md`
  // «Модель виду: творець чи оператор») і видавця запрошень з `update` лише
  // через вимір-функцію (спека запрошень §8) видно лише на проєкції ролей — тож
  // попередження йдуть після неї й не зупиняють компіляції.
  let diagnostics = sortDiagnostics([
    ...staged,
    ...scopeKindUnreadWarnings(
      { rights, roles, rightsProjection: projection.rows },
      stage1.project
    ),
    ...rootCreatorAdminWarnings(
      { rights, roles, rightsProjection: projection.rows },
      stage1.objects,
      stage1.project.scopeKinds
    ),
    ...rootCreatorUnreachableWarnings(
      roles,
      stage1.objects,
      stage2.references,
      stage1.project.scopeKinds
    ),
    ...invitationIssuerDimensionWarnings(
      { roles, rightsProjection: projection.rows },
      stage1.objects,
      stage2.references,
      stage1.project
    ),
  ])
  // Довідники прав потрібні і контрактам, і генератору прав серед SQL-одиниць:
  // обчислюються до одиниць, тож `buildContracts` їх лише приймає.
  const rightsCatalogs = rightsCatalogContracts(
    stage1.objects,
    stage2.references,
    physical
  )
  const accessDimensions = accessDimensionContracts(
    stage1.objects,
    stage2.references,
    physical,
    stage1.project
  )
  const sources = sourceContracts(
    stage1.objects,
    stage2.references,
    physical,
    stage1.project
  )

  const scopeKindIdByFile = new Map<string, string>()
  const rootIdByPointer = new Map<string, string>()
  for (const { role, from, to } of stage2.references) {
    if (role === "object.scope") scopeKindIdByFile.set(from.file, to.id)
    if (role === "scopeKind.root") rootIdByPointer.set(from.pointer, to.id)
  }
  const { defaultSchema } = stage1.project
  const memberships = membershipsOf(stage1.objects, physical, stage1.project)
  // Факт «вид має творця кореня» — один для генераторів ядра, ефектів і
  // каталогу рантайму. Корінь, якого не створює команда, факту не дає
  // (попередження `rights.root-creator-unreachable`): інакше ядро кликало б
  // функцію гранту, якої немає, а маркер ставився б на вставці без гранту.
  // Довідник членства й «Призначення ролей» такого виду гарантують
  // діагностики `rights.root-creator-*`, тож їх
  // відсутність тут — дефект компілятора, а не моделі.
  const rootCreatorOf = (
    kindId: string,
    rootId: string | undefined
  ): Pick<CompiledScopeKind, "rootCreator"> => {
    const creator = roles.find(
      (r) =>
        r.rootCreator &&
        r.assignedOn.level === "scope" &&
        r.assignedOn.scopeKindId === kindId
    )
    if (
      creator === undefined ||
      rootId === undefined ||
      !rootCreatedByCommand(rootId, stage1.objects)
    )
      return {}
    const membership = memberships.find((m) => m.scopeKind.id === kindId)
      ?.object.id
    const assignments = rightsCatalogs.find(
      (c) => c.level.level === "scope" && c.level.scopeKindId === kindId
    )?.assignments.objectId
    if (membership === undefined || assignments === undefined) {
      throw new Error(
        `internal: scope kind ${kindId} has a root creator without membership or assignments`
      )
    }
    return {
      rootCreator: { role: creator.roleId, membership, assignments },
    }
  }
  // Один факт «вид із запрошеннями» для гранту й ядра видалення, підписок і
  // генераторів видачі (спека запрошень §1).
  const expiresInHours = stage1.project.invitations?.expiresInHours
  const invitationKindsFound = invitationKinds(
    stage1.objects,
    stage2.references,
    stage1.project
  )
  // Платформні дії моделі й контрактів прав — одне рішення (запрошення й
  // провізія службових користувачів, спека М9 §5.2).
  const platformTargets = platformActionTargets(
    stage1.objects,
    stage2.references,
    stage1.project
  )
  const invitationOf = (
    kindId: string
  ): Pick<CompiledScopeKind, "invitations"> => {
    const found = invitationKindsFound.find((k) => k.scopeKindId === kindId)
    return found === undefined || expiresInHours === undefined
      ? {}
      : {
          invitations: {
            membership: found.membership,
            assignments: found.assignments,
            expiresInHours,
          },
        }
  }
  // Вид із провізією службових користувачів на рівні скоупу (спека М9 §5.2):
  // той самий факт, що дає дію довіднику членства.
  const principalsOf = (
    kindId: string
  ): Pick<CompiledScopeKind, "principals"> => {
    const found = platformTargets.principals.kinds.find(
      (k) => k.scopeKindId === kindId
    )
    return found === undefined
      ? {}
      : {
          principals: {
            membership: found.membership,
            assignments: found.assignments,
          },
        }
  }
  const scopeKinds = stage1.project.scopeKinds
    .map((kind, index): CompiledScopeKind => ({
      id: kind.id ?? "",
      name: kind.name,
      physicalName: kind.physicalName ?? "",
      root:
        "object" in kind.root
          ? {
              objectId:
                rootIdByPointer.get(`/scopeKinds/${index}/root/object`) ?? "",
            }
          : { external: kind.root.external },
      // `membership` — функція, згенерована з довідника членства виду;
      // стадія 5 гарантує, що він є.
      setFunction:
        typeof kind.setFunction === "string"
          ? must(
              memberships.find((m) => m.scopeKind.id === kind.id)?.setFunction
            )
          : {
              schema: kind.setFunction.schema ?? defaultSchema,
              name: kind.setFunction.name,
            },
      onRootDelete: kind.onRootDelete,
      ...rootCreatorOf(
        kind.id ?? "",
        "object" in kind.root
          ? rootIdByPointer.get(`/scopeKinds/${index}/root/object`)
          : undefined
      ),
      ...invitationOf(kind.id ?? ""),
      ...principalsOf(kind.id ?? ""),
    }))
    .sort((a, b) => compareStrings(a.name, b.name))
  // Один контракт «Користувачів» і для шару платформи, і для функцій прав, і
  // для меж доступу: без нього всі мовчать (`docs/architecture/rights.md`
  // «Суть»).
  const users = usersContractOf(stage1.objects, physical)
  // Дослівні функції множини видів скоупу — факт актора `scopeSets`
  // (`docs/architecture/rights.md` «Політики читання»): ті самі функції, що
  // названі в `setFunction` метаданих, з видом. `EXECUTE` на них — лише
  // власнику.
  const scopeSetFunctions = scopeKinds
    .filter((kind) =>
      stage1.project!.scopeKinds.some(
        (declared) =>
          declared.id === kind.id && typeof declared.setFunction !== "string"
      )
    )
    .map((kind) => ({ scopeKindId: kind.id, fn: kind.setFunction }))
    .sort((a, b) => compareStrings(a.scopeKindId, b.scopeKindId))
  // Знімок актора (`docs/architecture/rights-administration.md` «Знімок прав
  // актора»): з ним публічні функції фактів, функції членства й межа тенанта
  // дослівної функції множини читають факти транзакції на її початок.
  const actorSnapshot = hasActorSnapshot({
    rightsCatalogs,
    roles,
    users,
    membershipSources: sources.membershipSources,
  })
  const access = accessContracts(
    stage1.objects,
    physical,
    scopeKinds,
    scopeKindIdByFile,
    rights,
    users,
    stage1.project.naming.attributeCase,
    new Set(scopeSetFunctions.map((set) => set.scopeKindId)),
    new Set(
      hasRightsFunctions({
        roles,
        users,
        membershipSources: sources.membershipSources,
      })
        ? scopeSetFunctions.map((set) => set.scopeKindId)
        : []
    )
  )

  const projectModule = stage1.project.name
  const objects = stage1.objects
    .map(({ id, kind, name, file, data }): SourceObject => {
      const scopeKindId = scopeKindIdByFile.get(file)
      return {
        id: id ?? "",
        kind,
        name,
        file,
        module: projectModule,
        data,
        ...(scopeKindId !== undefined ? { scopeKindId } : {}),
      }
    })
    .sort(
      (a, b) =>
        METADATA_KINDS.indexOf(a.kind) - METADATA_KINDS.indexOf(b.kind) ||
        compareStrings(a.name, b.name)
    )

  const wrappers = buildMovementFunctions(
    stage1.objects,
    stage2.references,
    physical,
    stage1.project,
    parse
  )
  const module = projectModule
  const eventSubscriptions = eventSubscriptionContracts(
    stage1.objects,
    physical,
    stage1.project,
    links.adoptedReaders
  )
  const membership = membershipContracts(
    stage1.objects,
    physical,
    stage1.project
  )
  // Мітка виду й UUID кастомної дії для `check` декларації є лише на
  // контрактах прав, а чи читає дія рядок через межу «Користувачів» — на
  // контрактах доступу й членства, тож суддя стоїть після їх побудови, до
  // одиниць. Хибна `check` — не клас ремонту, тож зупиняє і в режимі `repair`.
  const visibleUsers = hasVisibleUsers({
    roles,
    users,
    membership,
    membershipSources: sources.membershipSources,
  })
  const checkForms = checkDeclaredChecks(
    declared,
    sql.units,
    stage1.objects,
    rights,
    new Set(
      access.flatMap((contract) =>
        contract.rights !== undefined &&
        readBoundaries(contract, visibleUsers).includes("users")
          ? [contract.rights.objectId]
          : []
      )
    ),
    new Set(
      rights.flatMap(({ objectId }) => {
        const main = mainTableOf(physical, objectId)
        const key = main?.primaryKey?.columns
        return key?.length === 1 &&
          main?.columns.find((c) => c.name === key[0])?.type === "uuid"
          ? [objectId]
          : []
      })
    )
  )
  if (checkForms.length > 0) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([...diagnostics, ...checkForms]),
    }
  }
  // Запобіжник виклику судиться лише для декларацій, що пройшли `check-form`
  // (ранній `return` вище): контракт об'єкта й ціль тоді гарантовано є. Це
  // клас ремонту: у режимі `repair` модель будується далі.
  const guards = checkDeclaredGuards(
    declared,
    sql.units,
    stage1.objects,
    rights,
    plpgsql,
    parse
  )
  if (blocks(guards)) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([...diagnostics, ...guards]),
    }
  }
  diagnostics = sortDiagnostics([...diagnostics, ...guards])
  // Один об'єкт контрактів для функцій прав і для пояснення видимості: поле,
  // додане лише в одне місце, дало б двом генераторам різні контракти.
  const rightsInputs = {
    rights,
    roles,
    rightsProjection: projection.rows,
    rightsCatalogs,
    accessDimensions,
    membership,
    membershipSources: sources.membershipSources,
    assignmentSources: sources.assignmentSources,
    users,
    scopeSetFunctions,
    pinReader: hasPinReader(stage1.project),
  }
  const kindLabels = new Map(
    stage1.objects.flatMap((object) => {
      const label = kindLabelOf(object)
      return object.id === undefined || label === undefined
        ? []
        : [[object.id, label] as const]
    })
  )
  // Одні контракти регістрів для підсумків і віртуальних таблиць: обидва
  // генератори читають ту саму спільну проєкцію рухів.
  const registerUnitsInput = {
    registers: registerContracts(
      stage1.objects,
      physical,
      stage1.project.naming.attributeCase,
      stage1.project.timezone
    ),
    access,
    physical,
    attributeCase: stage1.project.naming.attributeCase,
    module,
    parse,
  }
  const baseUnits = [
    ...sql.units.map((unit) => verbatimUnit(unit, ownerId, module)),
    ...wrappers,
    ...buildMembershipFunctions(
      stage1.objects,
      physical,
      stage1.project,
      parse,
      actorSnapshot,
      scopeSetFunctions
    ),
    ...buildPlatformUnits(
      {
        objects: stage1.objects,
        physical,
        contracts: {
          users,
          membershipSources: sources.membershipSources,
        },
        project: stage1.project,
      },
      parse,
      // Ключ провайдера ідентичності — тимчасово пресет бази: окрема вісь
      // провайдера ідентичності з'явиться з другим таким провайдером.
      PROVIDER_IDENTITY_SOURCES
    ),
    ...buildAccessUnits(
      access,
      {
        rights,
        accessDimensions,
        roles,
        users,
        membership,
        membershipSources: sources.membershipSources,
      },
      physical,
      module,
      parse
    ),
    ...buildAdoptedUnits(physical.tables, kinds, module, parse),
    ...buildFunctionExecuteUnits(executeSources, module, parse),
    ...buildExternalSessionUnits(sql.units, module, parse),
    ...buildMechanicsUnits(
      physical,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    // Незмінність ключа — для кожного проєкту, незалежно від прав
    // (`docs/architecture/rights-administration.md` «Ролі, дельти й рядки
    // членства»).
    ...buildKeyUnits(
      physical,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildAuthorUnits(
      physical,
      { roles, users, membershipSources: sources.membershipSources },
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildHierarchyUnits(
      physical,
      stage1.objects,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildLanguageStateUnits(
      physical,
      stage1.objects,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildBodyFormatUnits(
      physical,
      stage1.objects,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    // Підсумки регістрів накопичення (`docs/architecture/registers.md` «Тригер
    // підсумків») — незалежно від прав: інваріант «підсумки = сума рухів» діє в
    // кожному проєкті.
    ...buildTotalsUnits(registerUnitsInput),
    // Віртуальні таблиці регістрів (регістри «Віртуальні таблиці»).
    ...buildVirtualTableUnits(registerUnitsInput),
    ...buildSubscriptionUnits(
      eventSubscriptions,
      physical,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildCarrierUnits(
      physical,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildRebindUnits({
      contracts: {
        rights,
        roles,
        users,
        membershipSources: sources.membershipSources,
      },
      bindings: stage3.bindings,
      physical,
      module,
      parse,
    }),
    ...buildRightsUnits(
      rightsInputs,
      physical,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildExplainUnits(
      { ...rightsInputs, access, kindLabels },
      physical,
      module,
      parse
    ),
    ...buildCommandUnits(
      { rights, roles, users, membershipSources: sources.membershipSources },
      module,
      parse
    ),
    ...buildEffectsUnits(
      {
        rights,
        roles,
        users,
        membership,
        membershipSources: sources.membershipSources,
        rightsCatalogs,
      },
      scopeKinds,
      physical,
      stage1.project.naming.attributeCase,
      module,
      parse
    ),
    ...buildInvitationUnits(
      {
        membership,
        rights,
        roles,
        users,
        membershipSources: sources.membershipSources,
      },
      scopeKinds,
      module,
      parse
    ),
  ]
  // Джерела знімка актора — аналізом тіл живих варіантів над усіма
  // згенерованими й дослівними одиницями
  // (`docs/architecture/rights-administration.md` «Знімок прав актора»):
  // запобіжники ставлять тригер знімка на кожне джерело, тож рахуються раз до
  // них.
  const guardContracts = {
    rights,
    roles,
    users,
    membership,
    membershipSources: sources.membershipSources,
    assignmentSources: sources.assignmentSources,
    rightsCatalogs,
    accessDimensions,
    scopeSetFunctions,
  }
  // Під функціями прав, а не лише під знімком актора: та сама множина дає
  // таблиці фактів тригерам сигналу прав (`docs/architecture/realtime.md`
  // «Сигнали прав»).
  const rightsFunctions = hasRightsFunctions({
    roles,
    users,
    membershipSources: sources.membershipSources,
  })
  // Незмінність проведеного — для кожного проєкту: правило діє для будь-якого
  // автора запису; `command_current` є лише з функціями прав.
  baseUnits.push(
    ...buildPostingUnits(
      physical,
      stage1.objects,
      stage1.project.naming.attributeCase,
      rightsFunctions,
      module,
      parse
    )
  )
  const rightsLabels = new Map(rights.map((r) => [r.objectId, r.kindLabel]))
  // Нумерація — для кожного проєкту (імпорт і мігратор пишуть без команд);
  // `command_current` для префікса є лише з функціями прав.
  baseUnits.push(
    ...buildNumberingUnits(
      {
        physical,
        contracts: numberingContracts(
          stage1.objects,
          physical,
          stage1.project.naming.attributeCase,
          numberings
        ),
        objects: stage1.objects,
        kindLabels: rightsLabels,
        rightsFunctions,
        timezone: stage1.project.timezone,
      },
      module,
      parse
    )
  )
  // Момент документа — теж для кожного проєкту; назвати день може лише команда.
  baseUnits.push(
    ...buildDocumentMomentUnits(
      {
        physical,
        objects: stage1.objects,
        references: stage2.references,
        kindLabels: rightsLabels,
        rightsFunctions,
        timezone: stage1.project.timezone,
      },
      module,
      parse
    )
  )
  const snapshot = rightsFunctions
    ? snapshotSources({
        contracts: guardContracts,
        physical,
        objects: stage1.objects,
        generated: baseUnits.filter((unit) => unit.generator !== undefined),
        verbatim: sql.units,
        attributeCase: stage1.project.naming.attributeCase,
        parse,
        plpgsql,
      })
    : { sources: [], exempt: [], unknown: [] }
  const snapshotProblems = [
    ...snapshot.unknown.map((entry) =>
      diagnostic(
        "rights.snapshot-source-unknown",
        sql.units.find((unit) => unit.identity === entry.via)?.file ??
          PROJECT_FILE,
        "",
        { ...entry }
      )
    ),
    // Винятки знімка стереже лише знімок актора: без нього запис у
    // виняток фактів транзакції не зсуває.
    ...(actorSnapshot
      ? snapshotExemptWriters(snapshot, sql.units, parse, plpgsql)
      : []),
  ]
  if (snapshotProblems.length > 0) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([...diagnostics, ...snapshotProblems]),
    }
  }
  baseUnits.push(
    ...buildRightsGuardUnits(
      guardContracts,
      physical,
      stage1.objects,
      stage1.project.naming.attributeCase,
      module,
      parse,
      snapshot,
      scopeKinds
    )
  )
  const ownerGraph = ownerGraphOf(stage1.objects, stage1.project.defaultSchema)
  // Ядро команд довідника — над рештою одиниць: функції, які кличе його
  // тіло (функції прав, множин, джерел копій), — ребра `requires`, а
  // обробники `beforeWrite` вирішують замок ієрархії
  // (`docs/architecture/write-core.md` «Ієрархія»). Контракти ядра — рівно той
  // набір, з якого генерується SQL: без функцій прав ядра немає, тож і каталог
  // рантайму не обіцяє жодної команди.
  const folders = folderContracts(
    stage1.objects,
    physical,
    stage3.elementChecks,
    stage1.project.naming.attributeCase
  )
  const catalogCommands = rightsFunctions
    ? catalogCommandContracts({
        folders,
        access,
        rights,
        physical,
        objects: stage1.objects,
        attributeCase: stage1.project.naming.attributeCase,
        owners: ownerGraph,
        scopeRootIds: new Set(
          scopeKinds.flatMap((k) =>
            "objectId" in k.root ? [k.root.objectId] : []
          )
        ),
        subscriptions: eventSubscriptions,
        units: baseUnits,
        parse,
        plpgsql,
      })
    : []
  const registerWrites = rightsFunctions
    ? registerWriteContracts({
        access,
        registers: registerUnitsInput.registers,
        rights,
        physical,
        objects: stage1.objects,
        attributeCase: stage1.project.naming.attributeCase,
      })
    : []
  const adoptedReferences = adoptedReferenceTargets([
    ...catalogCommands,
    ...registerWrites,
  ])
  diagnostics = sortDiagnostics([
    ...diagnostics,
    ...checkAdoptedReferences(
      adoptedReferences,
      sql.units,
      (id) => stage1.objects.find((o) => o.id === id)?.file ?? ""
    ),
  ])
  // Оракул каналу, відправка сигналу й політика `INSERT` outbox — за тією самою
  // умовою, що ядро: сигнали шле лише воно (реалтайм «Ядро команди»). Першими:
  // ядро об'єкта кличе `simetra.signal`, а ядро запису регістра й функції
  // рухів — `simetra.signal_invalidate` (регістри «Сигнал»), і ребро `requires`
  // бере її одиницю: збудовані після них, вони лишили б функції рухів без ребра.
  const signalUnits = buildSignalUnits({
    contracts: {
      access,
      registers: registerUnitsInput.registers,
      rights,
      roles,
      users,
      membership,
      membershipSources: sources.membershipSources,
    },
    registerWrites,
    physical,
    module,
    units: baseUnits,
    parse,
    plpgsql,
  })
  // Функції рухів оболонки проведення — до ядер: ядра `post`/`unpost` кличуть
  // їх, і ребро `requires` бере їхню одиницю з `baseUnits`. Ті самі контракти
  // ядер, тож функції є рівно там, де є ядра.
  baseUnits.push(
    ...buildMovementFunctionUnits({
      catalogCommands,
      rights,
      access,
      registers: registerUnitsInput.registers,
      objects: stage1.objects,
      movementQueries: wrappers,
      physical,
      attributeCase: stage1.project.naming.attributeCase,
      timezone: stage1.project.timezone,
      module,
      units: [...baseUnits, ...signalUnits],
      parse,
      plpgsql,
    })
  )
  // Сховище файлів: функції, тригери вкладення, незмінності й обліку на
  // таблицях видів зі `storage` (спека профілю postgres §8). Гілки права —
  // ті самі будівники, що й політики, тож лише коли є функції прав.
  const storageUnits = buildStorageUnits({
    objects: stage1.objects,
    contracts: {
      access,
      rights,
      roles,
      users,
      membership,
      membershipSources: sources.membershipSources,
    },
    physical,
    module,
    units: baseUnits,
    parse,
    plpgsql,
  })
  // Тригери сигналу прав — на кожну таблицю фактів з аналізу джерел (спека
  // реалтайм «Сигнали прав»); кличуть функції сигналів прав генератора
  // `signal`.
  const rightsSignals = rightsFunctions
    ? buildRightsSignalUnits({
        contracts: {
          rightsCatalogs,
          membership,
          membershipSources: sources.membershipSources,
          users,
          accessDimensions,
          rights,
        },
        physical,
        objects: stage1.objects,
        sources: snapshot,
        attributeCase: stage1.project.naming.attributeCase,
        module,
        parse,
      })
    : { units: [], exempt: [], unknown: [] }
  if (rightsSignals.unknown.length > 0) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([
        ...diagnostics,
        ...rightsSignals.unknown.map((entry) =>
          diagnostic("rights.signal-source-unknown", PROJECT_FILE, "", {
            table: `${entry.table.schema}.${entry.table.name}`,
            facts: entry.facts.join(", "),
          })
        ),
      ]),
    }
  }
  // Знімок прав клієнта — читає лише публічні функції фактів: їхні одиниці
  // (функції прав, множини) — в `baseUnits`, ребра `requires` бере з тіла.
  const clientSnapshotUnits = buildClientSnapshotUnits({
    contracts: {
      access,
      rights,
      roles,
      users,
      membershipSources: sources.membershipSources,
    },
    physical,
    module,
    units: baseUnits,
    parse,
    plpgsql,
  })
  const modelUnits = [
    ...baseUnits,
    ...buildCatalogCommandUnits({
      catalogCommands,
      contracts: {
        rights,
        access,
        registers: registerUnitsInput.registers,
        roles,
        users,
        membershipSources: sources.membershipSources,
        membership,
        rightsCatalogs,
        assignmentSources: sources.assignmentSources,
        accessDimensions,
      },
      scopeKinds,
      physical,
      attributeCase: stage1.project.naming.attributeCase,
      module,
      ...(stage1.project.principals === undefined
        ? {}
        : { principals: stage1.project.principals }),
      pinReader: hasPinReader(stage1.project),
      units: [...baseUnits, ...signalUnits],
      parse,
      plpgsql,
    }),
    ...buildRegisterWriteUnits({
      writes: registerWrites,
      rights,
      timezone: stage1.project.timezone,
      module,
      physical,
      units: [...baseUnits, ...signalUnits],
      parse,
      plpgsql,
    }),
    // Допуск — теж лише разом з ядрами: каталог рантайму несе його в записі
    // об'єкта, який має контракт ядра.
    ...buildAdmitUnits({
      catalogCommands,
      contracts: {
        access,
        rights,
        roles,
        users,
        membership,
        membershipSources: sources.membershipSources,
      },
      physical,
      pinReader: hasPinReader(stage1.project),
      module,
      units: baseUnits,
      parse,
      plpgsql,
    }),
    // Перелік цілей позначки — лише разом з ядрами: advisory-замки й рядок
    // кореня для нього бере `<t>_mark_deletion`.
    ...buildMarkTargetsUnits({
      catalogCommands,
      owners: ownerGraph,
      contracts: {
        access,
        rights,
        roles,
        users,
        membership,
        membershipSources: sources.membershipSources,
      },
      physical,
      attributeCase: stage1.project.naming.attributeCase,
      module,
      units: baseUnits,
      parse,
      plpgsql,
    }),
    ...signalUnits,
    ...storageUnits,
    ...rightsSignals.units,
    ...clientSnapshotUnits,
    // Функції запобіжника виклику: гілки — з декларацій, що пройшли
    // `check-form`; ребра `requires` — до функцій прав і множин `baseUnits`.
    ...buildRequireUnits({
      declared,
      objects: stage1.objects,
      contracts: {
        access,
        rights,
        roles,
        users,
        membership,
        membershipSources: sources.membershipSources,
      },
      physical,
      module,
      units: baseUnits,
      parse,
      plpgsql,
    }),
    ...buildAdoptedReferenceUnits(adoptedReferences, baseUnits, module, parse),
  ]
  // `USAGE` на схеми застосунку — над усіма згенерованими грантами, бо схему
  // відкривають і таблиці, і функції (платформна спека §6.7)
  const sqlUnits = [
    ...modelUnits,
    ...buildSchemaUsageUnits(
      modelUnits,
      // Схема функції політики закрита: інакше суддя її відхилив би.
      new Set(policies.functions.map((f) => f.function.schema)),
      module,
      parse
    ),
  ].sort((a, b) => compareStrings(a.identity, b.identity))
  assertPinnedSearchPath(sqlUnits)
  const nameById = new Map(stage1.objects.map((o) => [o.id ?? "", o.name]))
  const name = (id: string | undefined) => nameById.get(id ?? "") ?? ""
  // Згенерована одиниця файлу не має: збіг із нею називає її походження.
  const describeGenerated: Record<UnitGenerator, (unit: SqlUnit) => string> = {
    movementQuery: (unit) =>
      `the movement query of ${name(unit.documentId)} into ${name(unit.registerId)}`,
    membership: (unit) => `the membership SQL of ${name(unit.ownerObjectId)}`,
    // Без «Користувачів» функція поточного користувача — спільна, без власника.
    platformLayer: (unit) =>
      unit.ownerObjectId === undefined
        ? "the platform layer"
        : `the platform layer of ${name(unit.ownerObjectId)}`,
    access: (unit) => `the access SQL of ${name(unit.ownerObjectId)}`,
    functionExecute: (unit) => `the EXECUTE grant of ${unit.name}`,
    // Функція механіки й її гранти спільні для всіх таблиць — власника немає.
    mechanics: (unit) =>
      unit.ownerObjectId === undefined
        ? "the row mechanics of the platform"
        : `the row mechanics of ${name(unit.ownerObjectId)}`,
    // Функція незмінності ключа й її гранти спільні — власника немає.
    key: (unit) =>
      unit.ownerObjectId === undefined
        ? "the key immutability of the platform"
        : `the key immutability of ${name(unit.ownerObjectId)}`,
    subscription: (unit) =>
      `the event subscription ${name(unit.ownerObjectId)}`,
    // Функції прав спільні для всіх об'єктів — власника немає.
    rights: (unit) => `the rights function ${unit.name}`,
    rightsGuards: (unit) => `the rights guard of ${name(unit.ownerObjectId)}`,
    // Функції запобіжника виклику спільні для всіх об'єктів — власника немає.
    rightsRequire: (unit) => `the call guard function ${unit.name}`,
    // Пояснення видимості спільне для всіх об'єктів — власника немає.
    rightsExplain: (unit) => `the rights explain function ${unit.name}`,
    carriers: (unit) => `the carrier copies of ${name(unit.ownerObjectId)}`,
    // Функції контексту команди спільні для всіх об'єктів — власника немає.
    command: (unit) => `the command context function ${unit.name}`,
    effects: (unit) =>
      `the action effects check of ${name(unit.ownerObjectId)}`,
    // Запис і прийняття запрошення — по одній функції на проєкт, без власника.
    catalogCommand: (unit) =>
      unit.ownerObjectId === undefined
        ? `the invitation function ${unit.name}`
        : `the command core of ${name(unit.ownerObjectId)}`,
    adoptedReference: (unit) =>
      `the reference check grant on ${name(unit.ownerObjectId)}`,
    // Грант схеми спільний для всіх її об'єктів — власника немає.
    schemaUsage: (unit) => `the USAGE grant on schema ${unit.name}`,
    // Outbox сигналів — у кожному проєкті, власника немає.
    signalOutbox: () => "the signal outbox of the platform",
    // Функції сховища спільні, тригери — на таблиці об'єкта зі `storage`.
    storage: (unit) =>
      unit.ownerObjectId === undefined
        ? `the file storage object ${unit.name}`
        : `the file storage of ${name(unit.ownerObjectId)}`,
    // Оракул каналу й правило форми сигналу спільні — власника немає.
    signal: (unit) => `the signal authorization ${unit.name}`,
    rightsSignal: (unit) =>
      `the rights signal trigger of ${name(unit.ownerObjectId)}`,
    // Знімок прав клієнта спільний — власника немає.
    rightsClientSnapshot: (unit) => `the rights client snapshot ${unit.name}`,
    invitations: (unit) =>
      `the invitation existence trigger of ${name(unit.ownerObjectId)}`,
    numbering: (unit) => `the numbering of ${name(unit.ownerObjectId)}`,
    totals: (unit) => `the totals of ${name(unit.ownerObjectId)}`,
    posting: (unit) => `the posted-state guard of ${name(unit.ownerObjectId)}`,
    virtualTables: (unit) =>
      `the virtual tables of ${name(unit.ownerObjectId)}`,
  }
  const fileById = new Map(stage1.objects.map((o) => [o.id ?? "", o.file]))
  const triggerConflicts = subscriptionTriggerConflicts(
    sqlUnits,
    (id) => fileById.get(id ?? "") ?? "",
    (unit) => describeGenerated[must(unit.generator)](unit)
  )
  // Дослівний грант на об'єкт платформи вже названо своєю помилкою: як
  // тотожна копія згенерованого він не звітується вдруге дублікатом.
  const grants = generatedGrantConflicts(sqlUnits, declared, parse)
  const collisions = namespaceConflicts(
    physical,
    sqlUnits.filter((unit) => !grants.flagged.has(unit)),
    (unit) => describeGenerated[must(unit.generator)](unit)
  )
  // Підписи згенерованих функцій відомі лише тут, тож запис `x.f`, що їх
  // кличе, судиться після генерації; прямий виклик — у стадіях 4 і 5.
  const attributes = checkGeneratedAttributes(
    sites,
    sqlUnits,
    new Set(
      [
        ...PLATFORM_READ_FUNCTIONS,
        ...(derived ?? []).filter(
          (f) => f.reads === true || f.membership === true
        ),
      ].map((f) => qualifiedName(f.schema, f.name))
    )
  )
  // Без функцій прав каталог рантайму порожній для всіх об'єктів: хоста такий
  // проєкт ще не має, тож і губити нічого.
  const modules = rightsFunctions
    ? checkModuleOwners(
        stage1.objects,
        stage1.moduleFiles,
        new Set(catalogCommands.map((c) => c.objectId))
      )
    : []
  if (
    triggerConflicts.length > 0 ||
    grants.diagnostics.length > 0 ||
    collisions.length > 0 ||
    attributes.length > 0 ||
    modules.length > 0
  ) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([
        ...diagnostics,
        ...triggerConflicts,
        ...grants.diagnostics,
        ...collisions,
        ...attributes,
        ...modules,
      ]),
    }
  }
  const ordered = creationOrder(
    physical,
    sqlUnits,
    parse,
    // Згенерована одиниця файлу не має: цикл через неї названо в об'єкті-власнику.
    (unit) => unit.file ?? fileById.get(unit.ownerObjectId ?? "") ?? ""
  )
  if (ordered.diagnostics.length > 0) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([...diagnostics, ...ordered.diagnostics]),
    }
  }
  const model: Omit<CompiledModel, "hash"> = {
    project: stage1.project,
    objects,
    modules: [{ name: stage1.project.name }],
    actions: objects
      .map((o) => ({
        objectId: o.id,
        actions: standardActionsOf(o, platformTargets).map((a) => a.name),
      }))
      .sort((a, b) => compareStrings(a.objectId, b.objectId)),
    scopeKinds,
    references: stage2.references,
    moduleFiles: stage1.moduleFiles
      .map(({ file, ownerFile }) => ({
        file,
        ownerObjectId: ownerId(ownerFile),
      }))
      .sort((a, b) => compareStrings(a.file, b.file)),
    physical,
    sqlUnits,
    catalogCommands,
    registerWrites,
    folders,
    numberings,
    checkColumns: [...stage3.checkColumns, ...embedded.checkColumns],
    copyColumns: new Map(
      physical.tables.flatMap((table) => {
        const columns = copyColumns(table, parse)
        return columns.size === 0
          ? []
          : [[`${table.schema}.${table.name}`, columns] as const]
      })
    ),
    policyFunctions: policies.functions
      .map((f) => ({
        ...f.function,
        roles: executeRoles(f.purposes, f.externalRoles),
      }))
      .sort(
        (a, b) =>
          compareStrings(a.schema, b.schema) || compareStrings(a.name, b.name)
      ),
    creationOrder: ordered.order,
    contracts: buildContracts(
      stage1.objects,
      physical,
      stage1.project.naming.attributeCase,
      sqlUnits,
      stage1.project.timezone,
      stage3.elementChecks,
      stage1.project,
      access,
      eventSubscriptions,
      rights,
      accessDimensions,
      sources,
      roles,
      projection.rows,
      rightsCatalogs,
      numberings
    ),
    presentation: buildPresentation(
      stage1.objects,
      stage1.project.naming.attributeCase,
      stage1.project.defaultLocale
    ),
  }
  const compiled = { ...model, hash: await modelHash(model) }
  // Бюджет рядка рахується за формою передачі, а перелік стандартних команд —
  // за фактами операцій; і те, й те дає лише каталог рантайму — проєкція
  // готової моделі, тож ці правила йдуть останніми.
  const runtime = buildRuntimeCatalog(compiled)
  const budget = [
    ...rowBudgetDiagnostics(runtime, objects),
    ...interfaceDiagnostics(compiled, runtime),
    ...reportDiagnostics(compiled, runtime),
  ]
  if (blocks(budget)) {
    return {
      ok: false,
      diagnostics: sortDiagnostics([...diagnostics, ...budget]),
    }
  }
  // `ok` рахується над усіма діагностиками: помилки класу ремонту, що пізніші
  // за гейт стадій (`checkDeclaredGuards`), не закривали його в `repair`.
  // Самореєстрація відкриває межу «дійсного користувача» Інтернету (Р-D5-9):
  // потрібен контракт доступу, тож попередження — після його побудови, на шляху
  // до результату без раннього `return`.
  const final = sortDiagnostics([
    ...diagnostics,
    ...budget,
    ...selfSignUpWarnings(
      { access, rights, roles, rightsProjection: projection.rows },
      stage1.objects,
      stage1.project,
      stage2.references
    ),
  ])
  return {
    ok: !hasErrors(final),
    diagnostics: final,
    model: compiled,
    functionExecute: executeEntries(executeSources),
    declaredFunctions: declaredFunctionStates(
      declared,
      executePurposes(executeSources),
      sql.units,
      stage1.objects,
      rights,
      plpgsql,
      parse
    ),
  }
}

/**
 * Контракти прав лише з метаданих, без SQL-стадій: зворотна генерація
 * розв'язує за ними мітку виду й дію запобіжника. `undefined` — метадані
 * не доходять до моделі (помилка стадій 1–3) чи контракти не будуються.
 */
export function metadataRights(files: ReadonlyMap<string, string>):
  | {
      objects: readonly { id: string; kind: MetadataKind; name: string }[]
      rights: RightsContract[]
    }
  | undefined {
  const stage1 = readFiles(files)
  const stage2 = checkIdentity(
    stage1.objects,
    stage1.brokenNames,
    stage1.project,
    stage1.functionsFiles
  )
  if (
    stage1.project === undefined ||
    hasErrors([...stage1.diagnostics, ...stage2.diagnostics])
  )
    return undefined
  try {
    const stage3 = buildModel(
      stage1.objects,
      stage1.project,
      stage2.references,
      effectiveNumberings(stage1.objects, stage2.references)
    )
    const rights = rightsContracts(
      stage1.objects,
      stage2.references,
      stage3.physical,
      stage1.project,
      stage3.bindings
    )
    return {
      objects: stage1.objects.flatMap((o) =>
        o.id === undefined ? [] : [{ id: o.id, kind: o.kind, name: o.name }]
      ),
      rights,
    }
  } catch {
    // Цикл вимог чи невідома дія: їх називає стадія 4 повної компіляції
    return undefined
  }
}

/**
 * Стадії 2–3 і розбір `.sql`: одиниці потребують типів рядків моделі
 * (ідентичність аргументів), тож це один крок. Окремо від `runStages` — бо
 * перелік боргу (`fix`, `introspect`) рахується над тими самими одиницями,
 * що бачить ратчет, без решти стадій.
 */
export function sqlStage(stage1: FilesStageResult, parse: SqlParser) {
  const stage2 = checkIdentity(
    stage1.objects,
    stage1.brokenNames,
    stage1.project,
    stage1.functionsFiles
  )
  const upstream = [...stage1.diagnostics, ...stage2.diagnostics]
  // Ефективні нумератори розв'язує стадія 2 (посилання за id): тип колонки
  // номера читають стадія моделі й усі пізніші читачі стандартних колонок.
  const numberings = effectiveNumberings(stage1.objects, stage2.references)
  // Стадії 3–4 спираються на резолвлені посилання й наявні id та
  // physicalName, тож на зламаній моделі не запускаються. Стадія 3 бігає до
  // розбору `.sql`: типи рядків таблиць потрібні ідентичності аргументів.
  // Помилка класу ремонту стадії 2 (`customTable.index-derived-column`)
  // модель не ламає: стадія 3 її будує, а чи віддати модель далі, вирішує
  // гейт стадій режиму `repair`.
  const stage3 =
    stage1.project === undefined ||
    hasErrors(upstream.filter((d) => !isRepairError(d)))
      ? undefined
      : buildModel(
          stage1.objects,
          stage1.project,
          stage2.references,
          numberings
        )
  // Некваліфіковані імена `.sql` беруть схему проєкту, тож без валідного
  // проєкту одиниць немає: його помилку вже названо.
  const sql =
    stage1.project === undefined
      ? { units: [], rowRules: [], diagnostics: [] }
      : readAppSql(stage1, stage1.project.defaultSchema, parse, [
          ...enumTypes(stage1, stage1.project.defaultSchema),
          ...(stage3 === undefined ? [] : rowTypesOf(stage3.physical)),
        ])
  // Декларації резолвляться над тими самими одиницями, тож ратчет боргу
  // (`fix`, `introspect`) і стадії бачать одне й те саме виключення.
  const declared =
    stage1.project === undefined
      ? []
      : declaredFunctions(
          stage1.functionsFiles,
          sql.units,
          stage1.project.defaultSchema
        )
  // Згенеровані функції схем застосунку відомі лише зі знімка. Подання й
  // політики їх не судять дозвільним переліком виразів
  // (`docs/architecture/application-sql.md` «Виклики функцій платформи»): ті,
  // що пишуть, судить `sql.platform-function-call` стадії 5; кваліфікований
  // виклик у тілі їх теж не судить як текст SQL. Одні дані для ратчета боргу й
  // стадій, тож `fix` і `introspect` бачать те саме, що компілятор.
  const derived =
    stage3 === undefined || stage1.project === undefined
      ? undefined
      : derivedFunctions(
          stage1.objects,
          stage2.references,
          stage3.physical,
          movementWrapperName,
          stage1.project.scopeKinds,
          stage1.project.naming.attributeCase
        )
  const calls = providerCalls(
    sql.units,
    new Set((derived ?? []).map((f) => `${f.schema}.${f.name}`))
  )
  // Функції політик боргу (спека декларацій функцій §5.8) — одразу після
  // розбору `.sql`: їх читають ратчет боргу, джерело форм платформи й
  // генератор `EXECUTE`, тож `fix`, `introspect` і стадії бачать одну форму.
  // Таблиця T — зі знімка стадії 3; без неї компіляцію вже зупиняють помилки
  // вище за течією, і функцій політик немає.
  const policies: PolicyFunctions =
    stage3 === undefined || stage1.project === undefined
      ? {
          functions: [],
          diagnostics: [],
          refused: [],
          candidates: [],
          closedSchemas: new Set(),
        }
      : policyFunctions({
          units: sql.units,
          tables: stage3.physical.tables,
          forms: staticFormSources(stage1.objects, stage1.project),
          kindTables: kindTables(stage1.objects, stage3.physical.tables),
          declared,
          parse,
        })
  return {
    stage2,
    numberings,
    upstream,
    stage3,
    sql,
    declared,
    derived,
    calls,
    policies,
  }
}

/**
 * `.sql` застосунку: мова одиниць (`readSqlUnits`, спільна зі зворотним
 * читанням двигуна) і правило файлів метаданих — схема платформи зайнята.
 */
function readAppSql(
  stage1: FilesStageResult,
  defaultSchema: string,
  parse: SqlParser,
  known: readonly { schema: string; name: string }[]
) {
  const sources = sqlSources(stage1, defaultSchema)
  const read = readSqlUnits(sources, parse, known)
  const kept = withoutPlatformSchema(read, sources)
  return {
    units: kept.units,
    rowRules: kept.rowRules,
    diagnostics: [
      ...read.diagnostics,
      ...kept.diagnostics,
      ...unitDuplicates(kept.units),
    ],
  }
}

/**
 * `.sql` до розбору: спільний файл бере схему з теки, файл об'єкта — схему
 * самого об'єкта (поле заголовка) або схему проєкту.
 */
function sqlSources(
  stage1: FilesStageResult,
  defaultSchema: string
): SqlSource[] {
  const objectSchema = new Map(
    stage1.objects.map((o) => [
      o.file,
      (o.data as { schema?: string }).schema ?? defaultSchema,
    ])
  )
  return stage1.sqlFiles.map(({ file, text, ownerFile, schema }) => ({
    file,
    text,
    schema:
      schema ??
      (ownerFile === undefined ? undefined : objectSchema.get(ownerFile)) ??
      defaultSchema,
    ...(ownerFile === undefined ? {} : { ownerFile }),
  }))
}

/**
 * Енам-типи знімка для резолву некваліфікованих типів аргументів: стадія 3
 * ще не бігла, тож схема й ім'я — тим самим правилом, що в неї.
 */
function enumTypes(
  stage1: FilesStageResult,
  defaultSchema: string
): { schema: string; name: string }[] {
  return stage1.objects.flatMap((object) => {
    const type = enumTypeOf(object, defaultSchema)
    return type === undefined ? [] : [type]
  })
}

function verbatimUnit(
  unit: VerbatimUnit,
  ownerId: (ownerFile: string) => string,
  module: string
): SqlUnit {
  return {
    class: unit.class,
    identity: unit.identity,
    schema: unit.schema,
    name: unit.name,
    file: unit.file,
    line: unit.line,
    ...(unit.ownerFile === undefined
      ? {}
      : { ownerObjectId: ownerId(unit.ownerFile) }),
    module,
    sql: unit.sql,
    tree: unit.tree,
  }
}

/** Модель без помилок гарантує наявність; відсутність — дефект компілятора. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("internal: missing value")
  return value
}

function hasErrors(diagnostics: readonly Diagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === "error")
}
