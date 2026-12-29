import {
  DELETE_EVENTS,
  KIND_REGISTRY,
  PROVIDER_EVENT_SOURCES,
  choiceConditions,
  isUuidColumn,
  postsMovements,
  effectiveSaveMode,
  isSqlReservedWord,
  parseExpression,
  walkExpr,
  defaultMayRepeat,
  defaultViolatesValueChecks,
  standardElementId,
  standardLogicalName,
  isObjectOrigin,
  type Attribute,
  type AttributeCase,
  type Catalog,
  type CatalogAttribute,
  type CustomTable,
  type Expr,
  NO_SCOPE,
  PLATFORM_SCHEMA,
  type MetadataKind,
  type MetadataRef,
  type MovementDecl,
  type PhysicalTable,
  type Presentation,
  type Project,
  type ReferenceRole,
  type SaveMode,
  type ScopeKind,
  type StandardColumnDef,
  type ValueType,
} from "simetra/model"
import {
  compareStrings,
  diagnostic,
  toPointer,
  valueAt,
  type CompilerRule,
  type Diagnostic,
  type RuleCode,
} from "../diagnostics"
import { FORM_SUFFIX } from "../companion-files"
import {
  accepts,
  describeType,
  inferType,
  typeOfLogical,
  type InferredType,
  type OperandError,
  type PostingContext,
} from "../posting-types"
import {
  derivedFunctions,
  subscriptionSourceTables,
  type DerivedFunction,
} from "../contracts"
import { nonContentStandardNames } from "../mechanics-units"
import { carrierCopies } from "../rights/carrier-units"
import { movementWrapperName } from "../movement-functions"
import { standardOverrideNames, type PresentationFields } from "../presentation"
import { resolveSearch, type SearchFieldProblem } from "../search-fields"
import type { EffectiveNumberings } from "../numerators"
import { scopeKindOf } from "../rights/facts"
import { checkRights } from "../rights/checks"
import {
  invitationSetFunctions,
  invitationsUnused,
} from "../rights/invitations"
import { checkRoles } from "../rights/role-checks"
import { checkSystemCatalogs } from "../rights/system-catalogs"
import { isHierarchical, ownerGraphOf } from "./owner-closure"
import { PLATFORM_READ_FUNCTIONS } from "../platform/names"
import {
  expressionAttributeProblems,
  expressionCallDiagnostic,
  expressionCallProblem,
  modelSequenceDefault,
  type ExpressionScope,
} from "../sql/expression-calls"
import {
  CASCADING_FK_ACTIONS,
  declaredExpressions,
} from "../sql/custom-table-sql"
import { textCalls } from "../sql/dependencies"
import { qualifiedName } from "../sql/identity"
import type { SqlParser } from "../sql/parse"
import { pgNamespaceKeys, type VerbatimUnit } from "../sql/units"
import {
  PROJECT_FILE,
  objectKey,
  type FilesStageResult,
  type ParsedFunctionsFile,
  type ParsedObject,
} from "./files"
import { hasRootForeignKey, rootReferences } from "./scope-root"
import { registerTargetError, type ResolvedReference } from "./identity"
import {
  hasScopeKeyUnique,
  isDeclaredTable,
  keyColumnOf,
  kindKeyColumns,
  mainTableIn,
  membershipUserOf,
  type ModelStageResult,
} from "./model"
import {
  standardRefTargets,
  standardTargetRefs,
  usersCatalogOf,
} from "./standard-targets"

/** NAMEDATALEN Postgres мінус завершальний нуль: довше ім'я БД мовчки обріже. */
const MAX_IDENT_BYTES = 63

/**
 * Ролі, у яких посилання — значення `Ref` чи FK прийнятої таблиці: ціль
 * мусить бути видом, на який можна посилатися. Реєстратори й рухи
 * посилаються на регістри й документи за іншими правилами, власник довідника
 * — за `ownerKinds` реєстру, а колонка `CustomTable` — на `PgEnum` за власною
 * роллю.
 */
const REF_ROLES: ReadonlySet<ReferenceRole> = new Set<ReferenceRole>([
  "attribute.ref",
  "attribute.allowedType",
  "constant.ref",
  "constant.allowedType",
  "customTable.foreignKey",
  "component.parameterRef",
  "report.computedRef",
])

/**
 * Ролі посилань інтерфейсу з обмеженою ціллю (спека UI-1 §5.2,
 * «посилання»): вкладена підсистема — `Subsystem`, запит читання — об'єкт зі
 * сховищем, пов'язаний список — вид з фактом реєстру `presentation` або регістр,
 * елемент `report` — звіт, об'єкт пункту підсистеми — вид із `presentation`,
 * звіт або регістр: іншого меню відкрити не може. Чи є регістр у каталозі
 * клієнта, стадія не знає: це судить `interfaceDiagnostics` за готовим каталогом.
 * Елемент `component` називає компонент лише іменем, тож ціль завжди
 * `InterfaceComponent` і сюди не входить.
 */
const INTERFACE_TARGET_ROLES: Partial<
  Record<ReferenceRole, MetadataKind | "storage" | "related" | "menu">
> = {
  "subsystem.nested": "Subsystem",
  "subsystem.object": "menu",
  "component.readQuery": "storage",
  "presentation.relatedObject": "related",
  "presentation.report": "Report",
}

/** Ролі, чия ціль — регістр, у який документ пише рухи (спека §8.2). */
const REGISTER_TARGET_ROLES: ReadonlySet<ReferenceRole> =
  new Set<ReferenceRole>(["document.registerMovement", "posting.register"])

/** Ролі одиночного `Ref`, чий елемент може мати типове значення (спека §5). */
const DEFAULT_VALUE_ROLES: ReadonlySet<ReferenceRole> = new Set<ReferenceRole>([
  "attribute.ref",
  "constant.ref",
  "component.parameterRef",
])

/** Ролі резолвленого типового значення-перерахування (стадія 2). */
const ENUM_DEFAULT_ROLES: ReadonlySet<ReferenceRole> = new Set<ReferenceRole>([
  "attribute.enumDefault",
  "constant.enumDefault",
  "component.parameterEnumDefault",
])

/**
 * Стадія 4, частина П2 (спека §3, §4, §5, §8.2): придатність цілей
 * посилань і унікальність фізичних імен. Першим вважається те, що раніше за
 * шляхом файлу й за порядком у файлі; помилку отримує пізніше.
 */
export function checkIntegrity(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  model: ModelStageResult,
  project: Project,
  sqlUnits: readonly VerbatimUnit[],
  numberings: EffectiveNumberings,
  functionsFiles: readonly ParsedFunctionsFile[],
  formFiles: FilesStageResult["formFiles"]
): Diagnostic[] {
  const diagnostics: Diagnostic[] = []
  const style = project.naming.attributeCase
  const { scopeKinds } = project
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  const byKey = new Map(objects.map((o) => [objectKey(o.kind, o.name), o]))

  for (const reference of references) {
    const target = byId.get(reference.to.id)
    if (target === undefined) continue
    const code = referenceTargetError(reference, target, byId)
    if (code !== undefined) {
      diagnostics.push(
        diagnostic(code, reference.from.file, reference.from.pointer, {
          kind: target.kind,
          name: target.name,
          ...(code === "interface.target-kind" ? { role: reference.role } : {}),
        })
      )
    }
  }

  diagnostics.push(
    ...functionCollisions(
      derivedFunctions(
        objects,
        references,
        model.physical,
        movementWrapperName,
        scopeKinds,
        style
      ),
      sqlUnits
    )
  )

  // Таблиці й енам-типи ділять простір імен типів PG-схеми. Ключ — за
  // правилом ідентичності: `"a.b".c` і `a."b.c"` — різні таблиці.
  const relations = new Map<string, string>()
  for (const source of model.sources) {
    const key = qualifiedName(source.schema, source.name)
    const first = relations.get(key)
    if (first === undefined) {
      relations.set(key, source.file)
    } else {
      diagnostics.push(
        diagnostic("physical.table-duplicate", source.file, source.pointer, {
          name: key,
          firstFile: first,
        })
      )
    }

    // Колонка без власного pointer — платформна (напр. `month` похідної
    // таблиці): автор не називав її, тож зіткнення виправляється в елементі,
    // що першим зайняв ім'я, а не в `physicalName` усього об'єкта.
    const columns = new Map<string, string | undefined>()
    for (const column of source.columns) {
      const first = columns.get(column.name)
      const pointer = column.pointer ?? first ?? source.pointer
      if (columns.has(column.name)) {
        diagnostics.push(
          diagnostic("physical.column-duplicate", source.file, pointer, {
            name: column.name,
            table: key,
          })
        )
      } else {
        columns.set(column.name, column.pointer)
      }
      if (byteLength(column.name) > MAX_IDENT_BYTES) {
        diagnostics.push(
          diagnostic("physical.name-too-long", source.file, pointer, {
            name: column.name,
          })
        )
      }
    }
    for (const { name, pointer } of source.explicitNames) {
      if (byteLength(name) > MAX_IDENT_BYTES) {
        diagnostics.push(
          diagnostic("physical.name-too-long", source.file, pointer, { name })
        )
      }
    }
  }
  diagnostics.push(...relationNameCollisions(model))

  for (const object of objects) {
    if (isDeclaredTable(object)) {
      diagnostics.push(
        ...checkDeclaredTable(
          object,
          byKey,
          model.physical.tables,
          project.defaultSchema
        )
      )
    }
  }

  diagnostics.push(...checkOwnerClosure(objects, project.defaultSchema))
  diagnostics.push(...checkDefaultValues(references, byId))
  diagnostics.push(...checkStandardOverrides(objects, style, numberings))
  diagnostics.push(...checkUniqueWithinPlace(objects, numberings))
  diagnostics.push(...checkChoice(objects, byKey, project, numberings))
  diagnostics.push(...checkCompositeIndexes(objects, style, numberings))
  diagnostics.push(...checkSearchFields(objects, style, numberings))
  diagnostics.push(...checkSaveMode(objects))
  diagnostics.push(...checkFormModule(objects, formFiles))
  diagnostics.push(...checkScope(objects, references, scopeKinds, byId, byKey))
  diagnostics.push(...checkPosting(objects, references, byKey, numberings))
  diagnostics.push(...checkSubscriptions(objects, model, style))
  diagnostics.push(...checkUsersCatalogs(objects, model))
  diagnostics.push(
    ...checkLanguagesCatalogs(objects, project, model, numberings)
  )
  diagnostics.push(
    ...checkClosedCatalogs(
      objects,
      references,
      byId,
      byKey,
      model.physical.tables,
      project,
      functionsFiles
    )
  )
  diagnostics.push(...checkNumbering(objects, references, numberings))
  diagnostics.push(...checkAuthorTracking(objects))
  diagnostics.push(...checkMembership(objects, scopeKinds))
  diagnostics.push(...checkStorageRoot(objects, scopeKinds))
  const rights = { objects, references, model, scopeKinds, project, byId }
  diagnostics.push(...checkRights(rights))
  diagnostics.push(...checkRoles(rights))
  diagnostics.push(...checkSystemCatalogs(rights))
  diagnostics.push(...invitationsUnused(objects, references, project))
  diagnostics.push(...invitationSetFunctions(objects, references, project))

  for (const { file, pointer, name } of model.declaredNames) {
    if (isSqlReservedWord(name)) {
      diagnostics.push(
        diagnostic("physical.reserved-word", file, pointer, { name })
      )
    }
  }
  return diagnostics
}

/**
 * Підлеглі довідники (`docs/architecture/write-core.md` «Поширення позначки»): `owners` без циклів, і
 * все, на що поширюється позначка, можна позначити. Власника недопустимого
 * виду замикання не бачить — його вже названо `catalog.owner-kind`.
 */
function checkOwnerClosure(
  objects: readonly ParsedObject[],
  defaultSchema: string
): Diagnostic[] {
  const graph = ownerGraphOf(objects, defaultSchema)
  const found = graph.cycles.map(({ path, ownerIndex }) =>
    diagnostic("catalog.owner-cycle", path[0]!.file, `/owners/${ownerIndex}`, {
      cycle: path.map((o) => `"${o.name}"`).join(" → "),
    })
  )
  for (const object of objects) {
    const reason = unmarkableReason(object, graph.hasOwners(object))
    if (reason === undefined) continue
    found.push(
      diagnostic(
        "catalog.subordinate-unmarkable",
        object.file,
        graph.hasOwners(object) ? "/owners" : "/hierarchyType",
        { name: object.name, reason }
      )
    )
  }
  return found
}

/** Чому позначка не може поширитися на довідник; `undefined` — може. */
function unmarkableReason(
  object: ParsedObject,
  owned: boolean
): "rights" | "not-marked" | "no-operation" | undefined {
  const def = KIND_REGISTRY[object.kind]
  // Довідник прав відкликає доступ позначкою, тож йому заборонена й власна
  // ієрархія: зняття позначки з батька мовчки повернуло б доступ.
  if (def.rightsSystem?.(object.data) !== undefined) {
    return owned || isHierarchical(object) ? "rights" : undefined
  }
  if (!owned) return undefined
  if (def.notMarked?.(object.data) === true) return "not-marked"
  // Провізійованому рядку реєстр видів дію називає, але функції позначки
  // ядро команд не будує.
  const markable =
    def.provisioned?.(object.data) !== true &&
    def.actions(object.data).some((a) => a.name === "markDeletion")
  return markable ? undefined : "no-operation"
}

/**
 * Роль «користувачі» (спека користувачів §4, §5). Провізія вставляє рядок
 * лише з ключем і найменуванням, тож власна колонка «Користувачів» мусить
 * прийняти такий рядок — інакше помилка в тригері зірвала б реєстрацію (С3).
 * Перевірка статична, над оголошеннями реквізитів; правило рядка статично
 * не доводиться, тож у модулі «Користувачів» його немає взагалі.
 */
function checkUsersCatalogs(
  objects: readonly ParsedObject[],
  model: ModelStageResult
): Diagnostic[] {
  const found: Diagnostic[] = []
  for (const object of objects) {
    const data = object.data as Catalog
    if (data.role !== "users") continue
    const name = object.name
    if (data.scope !== undefined && data.scope !== NO_SCOPE) {
      found.push(
        diagnostic("users.scope-not-none", object.file, "/scope", { name })
      )
    }
    if (data.descriptionLength === 0) {
      found.push(
        diagnostic(
          "users.description-required",
          object.file,
          "/descriptionLength",
          {
            name,
          }
        )
      )
    }
    for (const hazard of rowInsertHazards(object, model)) {
      found.push(
        diagnostic("users.provision-unsafe", hazard.file, hazard.pointer, {
          name,
          reason: hazard.reason,
          element: hazard.element,
        })
      )
    }
  }
  return found
}

/**
 * Роль «мови» (Р-B2-2): невідповідність фактам ролі — відмова, а не тихе
 * перевизначення. Довідник ролі знаходить факт реєстру, не ім'я ролі.
 */
function checkLanguagesCatalogs(
  objects: readonly ParsedObject[],
  project: Project,
  model: ModelStageResult,
  numberings: EffectiveNumberings
): Diagnostic[] {
  const found: Diagnostic[] = []
  const catalogs = objects
    .filter((o) => KIND_REGISTRY[o.kind].languagesCatalog?.(o.data) === true)
    .sort((a, b) => compareStrings(a.file, b.file))
  const first = catalogs[0]
  const primary = project.primaryDataLanguage
  for (const object of catalogs) {
    const { name, file } = object
    const def = KIND_REGISTRY[object.kind]
    const data = object.data as Catalog
    if (
      def.requiredScope?.(object.data) === "none" &&
      data.scope !== undefined &&
      data.scope !== NO_SCOPE
    ) {
      found.push(
        diagnostic("languages.scope-not-none", file, "/scope", { name })
      )
    }
    const form = def.codeForm?.(object.data)
    const own = def.numbering?.(object.data)
    // Спільний нумератор довіднику з роллю — окрема помилка
    // (`numerator.role-shared`); форму коду звіряють лише з власним.
    if (form !== undefined && own?.form === "none") {
      // Без кода тригер стану мови не будується: одна відмова на весь `numbering`.
      found.push(
        diagnostic("languages.code-form", file, "/numbering", {
          name,
          field: "numbering",
          expected: "settings, not false",
        })
      )
    } else if (form !== undefined && own?.form !== "shared") {
      const actual = numberings.get(object.id ?? "")
      for (const [field, expected, current] of [
        ["numberType", form.numberType, actual?.type],
        ["numberLength", form.numberLength, actual?.length],
        ["autonumber", form.autonumber, actual?.autonumber],
        ["unique", form.unique, actual?.unique],
      ] as const) {
        if (current === expected) continue
        found.push(
          diagnostic("languages.code-form", file, `/numbering/${field}`, {
            name,
            field,
            expected: String(expected),
          })
        )
      }
    }
    if (data.descriptionLength === 0) {
      found.push(
        diagnostic(
          "languages.description-required",
          file,
          "/descriptionLength",
          { name }
        )
      )
    }
    if (def.publishedRead?.(object.data) !== undefined && data.publicRead) {
      found.push(
        diagnostic("languages.public-read", file, "/publicRead", { name })
      )
    }
    if (def.predefinedSeed?.(object.data) !== undefined) {
      for (const hazard of rowInsertHazards(object, model)) {
        found.push(
          diagnostic("languages.seed-unsafe", hazard.file, hazard.pointer, {
            name,
            reason: hazard.reason,
            element: hazard.element,
          })
        )
      }
    }
    if (data.predefinedItems.length > 0) {
      found.push(
        diagnostic("languages.predefined-items", file, "/predefinedItems", {
          name,
        })
      )
    }
  }
  if (first !== undefined && primary === undefined) {
    found.push(
      diagnostic("languages.primary-missing", first.file, "/role", {
        name: first.name,
      })
    )
  }
  if (first === undefined && primary !== undefined) {
    found.push(
      diagnostic(
        "languages.primary-without-catalog",
        PROJECT_FILE,
        "/primaryDataLanguage",
        { language: primary }
      )
    )
  }
  return found
}

/**
 * Ролі посилань, яким дозволено назвати довідник із закритим файлом: грант,
 * його прийняття в самореєстрації й пункт підсистеми лише називають об'єкт.
 * Перелік дозволеного, а не забороненого: нова роль посилання відмовлена, доки
 * її тут немає.
 */
const CLOSED_CATALOG_REFERENCES: ReadonlySet<ReferenceRole> =
  new Set<ReferenceRole>([
    "grant.object",
    "selfSignUp.accepted",
    "subsystem.object",
  ])

/**
 * Факти ролі довідника: з `oncePerProject` — щонайбільше один на роль, а на
 * довідник, чию форму задає роль (спека налаштувань інтерфейсу §5.7), посилань
 * інших метаданих, крім дозволених, немає.
 * Індекс посилань тримає лише імена об'єктів у файлах об'єктів і проєкту, тож
 * окремо судяться таблиця за фізичним іменем і перевірка декларації функції.
 */
function checkClosedCatalogs(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  byId: ReadonlyMap<string, ParsedObject>,
  byKey: ReadonlyMap<string, ParsedObject>,
  tables: readonly PhysicalTable[],
  project: Project,
  functionsFiles: readonly ParsedFunctionsFile[]
): Diagnostic[] {
  const found: Diagnostic[] = []
  const roleOf = (object: ParsedObject) =>
    String((object.data as { role?: string }).role)
  const firstByRole = new Map<string, ParsedObject>()
  const ordered = [...objects].sort((a, b) => compareStrings(a.file, b.file))
  for (const object of ordered) {
    if (KIND_REGISTRY[object.kind].roleOncePerProject?.(object.data) !== true) {
      continue
    }
    const role = roleOf(object)
    const first = firstByRole.get(role)
    if (first === undefined) {
      firstByRole.set(role, object)
      continue
    }
    found.push(
      diagnostic("catalog.role-duplicate", object.file, "/role", {
        name: object.name,
        role,
        firstFile: first.file,
      })
    )
  }
  const refuse = (
    target: ParsedObject | undefined,
    reference: string,
    file: string,
    pointer: string
  ) => {
    if (
      target === undefined ||
      KIND_REGISTRY[target.kind].allowedFileKeys?.(target.data) === undefined
    ) {
      return
    }
    found.push(
      diagnostic("catalog.role-reference", file, pointer, {
        name: target.name,
        role: roleOf(target),
        reference,
        pointer,
      })
    )
  }
  for (const { from, to, role } of references) {
    if (CLOSED_CATALOG_REFERENCES.has(role)) continue
    refuse(byId.get(to.id), role, from.file, from.pointer)
  }
  // Знімок уже підставив типову схему проєкту й має всі таблиці об'єкта.
  const owners = new Map(
    tables.flatMap(({ schema, name, origin }) =>
      isObjectOrigin(origin)
        ? [[qualifiedName(schema, name), byId.get(origin.objectId)] as const]
        : []
    )
  )
  for (const { file, data } of [
    { file: PROJECT_FILE, data: project as unknown },
    ...objects,
  ]) {
    for (const { pointer, schema, table } of physicalTableNames(data)) {
      refuse(
        owners.get(qualifiedName(schema, table)),
        "external",
        file,
        pointer
      )
    }
  }
  for (const { file, functions } of functionsFiles) {
    functions.forEach(({ check }, index) => {
      if (check === undefined) return
      refuse(
        byKey.get(objectKey(check.object.kind, check.object.name)),
        "function.check",
        file,
        `/functions/${index}/check/object`
      )
    })
  }
  return found
}

/**
 * Відомі місця, що називають таблицю фізично: зовнішня ціль FK і зовнішній
 * корінь виду скоупу. Перелік, а не обхід файлу за формою: обхід читає кожне
 * поле й осліплює ратчет «поле без споживача». Повноту переліку тримає тест
 * схем (`personal-variants.test.ts`): нове місце червоніє там.
 */
function physicalTableNames(
  data: unknown
): { pointer: string; schema: string; table: string }[] {
  type Named = { external?: { schema: string; table: string } }
  const { foreignKeys = [], scopeKinds = [] } = data as {
    foreignKeys?: readonly { references: Named }[]
    scopeKinds?: readonly { root: Named }[]
  }
  const places: (readonly [string, Named])[] = [
    ...foreignKeys.map(
      ({ references }, i) =>
        [`/foreignKeys/${i}/references/external`, references] as const
    ),
    ...scopeKinds.map(
      ({ root }, i) => [`/scopeKinds/${i}/root/external`, root] as const
    ),
  ]
  return places.flatMap(([pointer, { external }]) =>
    external === undefined
      ? []
      : [{ pointer, schema: external.schema, table: external.table }]
  )
}

/**
 * Авторство посилається на «Користувачі» за роллю, а не за іменем: без
 * довідника з роллю стадія 3 лишає колонки без FK, і помилка — тут. Чи має
 * об'єкт авторство, кажуть стандартні колонки реєстру: їх дає і `trackAuthor`
 * файлу, і роль довідника.
 */
function checkAuthorTracking(objects: readonly ParsedObject[]): Diagnostic[] {
  if (usersCatalogOf(objects) !== undefined) return []
  return objects
    .filter(
      (object) =>
        KIND_REGISTRY[object.kind].authorTracking === true &&
        KIND_REGISTRY[object.kind]
          .standardColumns(object.data, undefined)
          .some((column) => column.logicalName === "createdBy")
    )
    .map((object) => {
      const { trackAuthor, role } = object.data as {
        trackAuthor?: boolean
        role?: string
      }
      const own = trackAuthor === true
      return diagnostic(
        "users.catalog-missing",
        object.file,
        own ? "/trackAuthor" : "/role",
        {
          kind: object.kind,
          name: object.name,
          feature: own ? "trackAuthor" : `role ${role}`,
          ...(own || role === undefined ? {} : { role }),
        }
      )
    })
}

/**
 * Довідник зі `storage` не буває коренем виду скоупу: вставку кореня судить
 * `rootCreatePredicates`, а не безрядкова перевірка залишку (Р3, Р9 ПГ-5).
 * Вид скоупу — факт проєкту, тож схема T0 цього не бачить; код той самий, що
 * в схемних конфліктах `storage`.
 */
function checkStorageRoot(
  objects: readonly ParsedObject[],
  scopeKinds: readonly ScopeKind[]
): Diagnostic[] {
  const roots = new Set(
    scopeKinds.flatMap((kind) =>
      "object" in kind.root
        ? [objectKey(kind.root.object.kind, kind.root.object.name)]
        : []
    )
  )
  return objects
    .filter(
      (object) =>
        object.kind === "Catalog" &&
        (object.data as { storage?: unknown }).storage !== undefined &&
        roots.has(objectKey(object.kind, object.name))
    )
    .map((object) =>
      diagnostic("storage.incompatible", object.file, "/storage", {
        field: "a scope kind root",
      })
    )
}

/**
 * Членство (спека користувачів §8): довідник учасників — скоуплений
 * довідник із власною скоуп-колонкою (корінь її не має: його рядки і є
 * значеннями скоупу), один на вид скоупу, а `membership.user` — скалярний
 * `Ref` на «Користувачі». Перший довідник виду — раніший за шляхом файлу.
 */
function checkMembership(
  objects: readonly ParsedObject[],
  scopeKinds: readonly ScopeKind[]
): Diagnostic[] {
  const found: Diagnostic[] = []
  const users = usersCatalogOf(objects)
  const firstByKind = new Map<string, ParsedObject>()
  const ordered = [...objects].sort((a, b) => compareStrings(a.file, b.file))
  for (const object of ordered) {
    const { membership, scope } = object.data as {
      membership?: { user: string }
      scope?: string
    }
    if (membership === undefined) continue
    const { file, name } = object
    const kind = scopeKinds.find((k) => k.name === scope)
    const root =
      kind !== undefined &&
      "object" in kind.root &&
      objectKey(kind.root.object.kind, kind.root.object.name) ===
        objectKey(object.kind, object.name)
    if (kind === undefined || root) {
      found.push(
        diagnostic("membership.not-scoped", file, "/membership", { name })
      )
    } else {
      const first = firstByKind.get(kind.name)
      if (first === undefined) {
        firstByKind.set(kind.name, object)
      } else {
        found.push(
          diagnostic("membership.duplicate", file, "/membership", {
            name,
            scopeKind: kind.name,
            firstFile: first.file,
          })
        )
      }
    }
    if (users === undefined) {
      found.push(
        diagnostic("users.catalog-missing", file, "/membership", {
          kind: object.kind,
          name,
          feature: "membership",
        })
      )
      continue
    }
    const user = membershipUserOf(object)
    const usersRef =
      user !== undefined &&
      user.type === "Ref" &&
      user.array !== true &&
      user.allowedTypes === undefined &&
      user.ref !== undefined &&
      objectKey(user.ref.kind, user.ref.name) ===
        objectKey(users.kind, users.name)
    if (!usersRef) {
      found.push(
        diagnostic("membership.user-not-users-ref", file, "/membership/user", {
          name,
          attribute: membership.user,
        })
      )
    }
  }
  return found
}

/** Небезпека платформної вставки рядка: місце, елемент і причина. */
interface RowInsertHazard {
  file: string
  pointer: string
  element: string
  reason: string
}

/**
 * Власні реквізити й правила рядка модуля, чиї обмеження порушить платформна
 * вставка рядка лише з колонками виду й ролі (провізія «Користувачів», засів
 * «Мов»): одна перевірка для обох правил. Правило рядка статично не
 * доводиться, тож небезпечне будь-яке.
 */
function rowInsertHazards(
  object: ParsedObject,
  model: ModelStageResult
): RowInsertHazard[] {
  const found: RowInsertHazard[] = []
  for (const field of KIND_REGISTRY[object.kind].columnFields) {
    const attributes = (object.data as Record<string, unknown>)[field] as
      CatalogAttribute[] | undefined
    attributes?.forEach((attribute, index) => {
      const reason = provisionHazard(attribute)
      if (reason === undefined) return
      found.push({
        file: object.file,
        pointer: `/${field}/${index}`,
        element: attribute.name,
        reason,
      })
    })
  }
  for (const table of model.physical.tables) {
    if (!isObjectOrigin(table.origin) || table.origin.objectId !== object.id)
      continue
    for (const check of table.checks) {
      if (check.origin === undefined) continue
      found.push({
        file: check.origin.rowRule.file,
        pointer: "",
        element: check.name,
        reason: "rowRule",
      })
    }
  }
  return found
}

/** Перша причина, з якої платформна вставка порушила б обмеження реквізиту. */
function provisionHazard(attribute: CatalogAttribute): string | undefined {
  const { defaultValue } = attribute
  if (attribute.required && defaultValue === undefined)
    return "requiredWithoutDefault"
  // Значення, однакове для різних рядків, дало б дубль на другій реєстрації;
  // `newUuid` кожному рядку дає власне.
  if (
    attribute.unique !== false &&
    defaultValue !== undefined &&
    defaultMayRepeat(defaultValue)
  )
    return "uniqueWithDefault"
  if (defaultViolatesValueChecks(attribute)) return "defaultViolatesCheck"
  return undefined
}

/**
 * Одна причина на посилання: перша непридатність цілі поглинає наступні.
 * Відсутній uuid-ключ прийнятої таблиці звітує `reference.custom-table-key`
 * у будь-якій ролі, бо виправляють його в описі таблиці, а не в посиланні;
 * `reference.polymorphic-target-kind` лишається видам без ключа взагалі.
 */
function referenceTargetError(
  reference: ResolvedReference,
  target: ParsedObject,
  byId: ReadonlyMap<string, ParsedObject>
): CompilerRule | undefined {
  const def = KIND_REGISTRY[target.kind]
  const { role } = reference
  // Регістр і вид, що проводиться, — факти реєстру, а не перелік імен видів.
  if (REGISTER_TARGET_ROLES.has(role)) {
    return registerTargetError(target)
  }
  const interfaceTarget = INTERFACE_TARGET_ROLES[role]
  if (interfaceTarget !== undefined) {
    const fits =
      interfaceTarget === "storage"
        ? def.materializes === "table"
        : interfaceTarget === "related"
          ? def.presentation === true || def.registerKeys !== undefined
          : interfaceTarget === "menu"
            ? def.presentation === true ||
              def.report === true ||
              def.registerKeys !== undefined
            : target.kind === interfaceTarget
    return fits ? undefined : "interface.target-kind"
  }
  // Тригер підписки стоїть на таблиці, тож джерело без неї слухати нічого.
  if (role === "eventSubscription.source") {
    return def.materializes === "table"
      ? undefined
      : "subscription.source-not-table"
  }
  // Спільним нумератором може бути лише об'єкт виду `Numerator`.
  if (role === "object.numerator") {
    return def.numeratorSettings === undefined
      ? "numerator.target-kind"
      : undefined
  }
  // Включають лише набір прав: роль — вершина складання, а не група грантів.
  if (role === "rights.include") {
    return def.rightsDeclaration === "set" ? undefined : "rights.include-target"
  }
  if (role === "register.recorder") {
    return postsMovements(target.kind, target.data)
      ? undefined
      : "register.recorder-kind"
  }
  if (role === "catalog.owner") {
    const source = byId.get(reference.from.objectId)
    const allowed =
      source === undefined ? [] : (KIND_REGISTRY[source.kind].ownerKinds ?? [])
    return allowed.includes(target.kind) ? undefined : "catalog.owner-kind"
  }
  if (REF_ROLES.has(role)) {
    if (!def.referenceable) return "reference.not-referenceable"
    if (role === "customTable.foreignKey") {
      // FK прийнятої таблиці сам називає колонки цілі, тож одноколонковий
      // uuid-ключ йому не потрібен — лише таблиця.
      return def.materializes === "table"
        ? undefined
        : "reference.not-referenceable"
    }
  }
  // Поліморфне посилання (факт реєстру видів) зберігає id цілі в uuid — у
  // парі `_id` чи в колонці прийнятої таблиці, тож ціль мусить мати
  // одноколонковий uuid-ключ; перерахування з текстовою міткою (М15) сюди не
  // підходить. Реєстратор і власник теж поліморфні, але їхню ціль звужують
  // власні правила вище, а ключ у документа й довідника є завжди.
  const polymorphic = reference.polymorphic === true
  if (!polymorphic && !REF_ROLES.has(role)) return undefined
  if (keyColumnOf(target) !== undefined) {
    return singleRefBuildsForeignKey(reference, byId) &&
      isDeclaredTable(target) &&
      onlyDeferrableKey(target.data as CustomTable, [
        (target.data as CustomTable).primaryKey!.columns[0]!,
      ])
      ? "reference.custom-table-deferrable-key"
      : undefined
  }
  if (isDeclaredTable(target)) return "reference.custom-table-key"
  // Одиночний `Ref` на ціль без таблиці зберігає мітку (М15), ключ не потрібен.
  return polymorphic ? "reference.polymorphic-target-kind" : undefined
}

/** Ім'я тригера вставки підписки `<physicalName>_insert` — у межі довжини. */
function insertTriggerLength(
  file: string,
  physicalName: string | undefined
): Diagnostic[] {
  return physicalName !== undefined &&
    byteLength(`${physicalName}_insert`) > MAX_IDENT_BYTES
    ? [
        diagnostic("physical.name-too-long", file, "/physicalName", {
          name: `${physicalName}_insert`,
        }),
      ]
    : []
}

/** Події, обробник яких може змінити чи скасувати дію над рядком. */
const BEFORE_EVENTS: ReadonlySet<string> = new Set([
  "beforeWrite",
  "beforeDelete",
])

/**
 * Підписки на подію (спека промоції §9.3): таблиця провайдера — з пресету
 * провайдера проєкту; джерело й ім'я `whenChanged` — не більше разу;
 * регістр з реєстратором подій `before…` не має (ADR-0206);
 * `whenChanged` — лише з подіями запису, і кожне ім'я мусить бути в кожному
 * джерелі (фізичні колонки контракт несе окремо для кожного джерела).
 * `physicalName` — база імені тригера: дві однакові дали б однойменні тригери
 * на спільній таблиці, а простору імен таблиць підписка не займає. Джерело-
 * об'єкт без таблиці звітує перевірка цілей посилань, невідоме — стадія 2.
 *
 * `whenChanged` чи джерело з копіями носіїв дає другий тригер
 * `<physicalName>_insert`, тож довжину перевіряє й його ім'я. Колонка механіки в `whenChanged` — помилка: умову
 * `BEFORE`-тригера Postgres рахує з `NEW` після попередніх тригерів, тож
 * спрацювання залежало б від того, чи йде механіка раніше за ім'ям.
 */
function checkSubscriptions(
  objects: readonly ParsedObject[],
  model: ModelStageResult,
  style: AttributeCase
): Diagnostic[] {
  // Авторство — теж механіка (`docs/architecture/write-core.md` «Авторство й
  // порядок `BEFORE`-тригерів»): тригер авторства пише його раніше за підписку
  // чи пізніше залежно від імен, тож умова була б непевною.
  const mechanics = nonContentStandardNames(style)
  const tablesByName = new Map(
    model.physical.tables.map((t) => [`${t.schema}.${t.name}`, t])
  )
  const found: Diagnostic[] = []
  const triggerNames = new Map<string, string>()
  for (const object of objects) {
    const spec = KIND_REGISTRY[object.kind].subscription?.(object.data)
    if (spec === undefined) continue
    const { physicalName } = object.data as { physicalName?: string }
    if (physicalName !== undefined) {
      const firstFile = triggerNames.get(physicalName)
      if (firstFile === undefined) {
        triggerNames.set(physicalName, object.file)
      } else {
        found.push(
          diagnostic(
            "subscription.name-duplicate",
            object.file,
            "/physicalName",
            {
              name: physicalName,
              firstFile,
            }
          )
        )
      }
    }
    const tables = subscriptionSourceTables(object, objects, model.physical)
    const seenSources = new Set<string>()
    for (const source of spec.sources) {
      const key =
        "ref" in source
          ? objectKey(source.ref.kind, source.ref.name)
          : `${source.providerTable.schema}.${source.providerTable.table}`
      if (seenSources.has(key)) {
        found.push(
          diagnostic(
            "subscription.source-duplicate",
            object.file,
            source.pointer,
            {
              source: key,
            }
          )
        )
      }
      seenSources.add(key)
      // Рух обчислює лише запит рухів, а замки проведення рахують з його рядків
      // (ADR-0206): обробник до запису чи видалення розвів би рух
      // із запитом і замками.
      const target = objects.find((o) => objectKey(o.kind, o.name) === key)
      if (
        BEFORE_EVENTS.has(spec.event) &&
        "ref" in source &&
        target !== undefined &&
        registerTargetError(target) === undefined
      ) {
        found.push(
          diagnostic(
            "subscription.source-movements",
            object.file,
            source.pointer,
            {
              source: `${source.ref.kind}.${source.ref.name}`,
              event: spec.event,
            }
          )
        )
      }
      if (!("providerTable" in source) || tables.get(source.pointer)) continue
      const { schema, table } = source.providerTable
      found.push(
        diagnostic(
          "subscription.provider-table-unknown",
          object.file,
          source.pointer,
          {
            table: `${schema}.${table}`,
            known: PROVIDER_EVENT_SOURCES.map(
              (s) => `${s.schema}.${s.table}`
            ).join(", "),
          }
        )
      )
    }
    // Джерело з копіями носіїв дає пару `<physicalName>` і `<physicalName>_insert`
    // і без `whenChanged` (`docs/architecture/rights.md` «Копії носіїв»).
    const copies = spec.sources.some((source) => {
      const table = tables.get(source.pointer)
      const physical =
        table === undefined
          ? undefined
          : tablesByName.get(`${table.schema}.${table.table}`)
      return physical !== undefined && carrierCopies(physical).length > 0
    })
    if (spec.whenChanged === undefined) {
      if (copies && !DELETE_EVENTS.has(spec.event))
        found.push(...insertTriggerLength(object.file, physicalName))
      continue
    }
    if (DELETE_EVENTS.has(spec.event)) {
      found.push(
        diagnostic(
          "subscription.when-changed-on-delete",
          object.file,
          "/whenChanged",
          { event: spec.event }
        )
      )
      continue
    }
    // Лише подія запису дає тригер вставки.
    found.push(...insertTriggerLength(object.file, physicalName))
    const seenNames = new Set<string>()
    spec.whenChanged.forEach((name, index) => {
      const pointer = `/whenChanged/${index}`
      if (seenNames.has(name)) {
        found.push(
          diagnostic(
            "subscription.when-changed-duplicate",
            object.file,
            pointer,
            {
              name,
            }
          )
        )
        return
      }
      seenNames.add(name)
      // Колонку механіки впізнає `origin.standard` знімка, а не ім'я: власна
      // колонка `version` прийнятої таблиці механікою не є.
      const maintained = spec.sources.some((source) => {
        const table = tables.get(source.pointer)
        if (table === undefined) return false
        const physical = tablesByName.get(`${table.schema}.${table.table}`)
        return (table.columns.get(name) ?? []).some((column) =>
          mechanics.has(
            physical?.columns.find((c) => c.name === column)?.origin.standard ??
              ""
          )
        )
      })
      if (maintained) {
        found.push(
          diagnostic(
            "subscription.when-changed-mechanics",
            object.file,
            pointer,
            { column: name }
          )
        )
      }
      for (const source of spec.sources) {
        const table = tables.get(source.pointer)
        if (table === undefined || table.columns.has(name)) continue
        found.push(
          diagnostic(
            "subscription.when-changed-unknown",
            object.file,
            pointer,
            {
              name,
              source:
                "ref" in source
                  ? `${source.ref.kind} "${source.ref.name}"`
                  : `provider table ${table.schema}.${table.table}`,
            }
          )
        )
      }
    })
  }
  return found
}

/**
 * Одиночний скалярний `Ref` стає FK на ключ цілі; масив FK не має (спека §4),
 * поліморфна пара — теж, тож відкладеність ключа цілі їм байдужа.
 */
function singleRefBuildsForeignKey(
  reference: ResolvedReference,
  byId: ReadonlyMap<string, ParsedObject>
): boolean {
  if (reference.role !== "attribute.ref" && reference.role !== "constant.ref")
    return false
  const source = byId.get(reference.from.objectId)
  const { pointer } = reference.from
  const element = valueAt(
    source?.data,
    pointer.slice(0, pointer.lastIndexOf("/"))
  ) as { array?: boolean } | undefined
  return element?.array !== true
}

/**
 * Postgres відкидає FK, чиїм єдиним ключем цілі на цих колонках є DEFERRABLE
 * PK чи UNIQUE (`cannot use a deferrable unique constraint for referenced
 * table`). Ціль FK — будь-який невідкладений ключ на тій самій множині
 * колонок, зокрема унікальний індекс без умови й виразів, тож лише його
 * відсутність поруч із відкладеним ключем — помилка. Відсутність ключа взагалі
 * — не ця перевірка: її лишено тіні (спека §4).
 */
function onlyDeferrableKey(
  table: CustomTable,
  columns: readonly string[]
): boolean {
  // Postgres зіставляє ключ цілі з колонками FK як множини, без порядку.
  const asSet = (names: readonly string[]) =>
    JSON.stringify([...new Set(names)].sort(compareStrings))
  const wanted = asSet(columns)
  const same = (names: readonly string[]) => asSet(names) === wanted
  const keys: { columns: readonly string[]; deferred: boolean }[] = [
    ...(table.primaryKey !== undefined
      ? [
          {
            columns: table.primaryKey.columns,
            deferred: table.primaryKey.deferrable !== "no",
          },
        ]
      : []),
    ...table.uniques.map((unique) => ({
      columns: unique.columns,
      deferred: unique.deferrable !== "no",
    })),
    ...table.indexes
      .filter(
        (index) =>
          index.unique &&
          index.where === undefined &&
          index.keys.every((key) => "column" in key)
      )
      .map((index) => ({
        columns: index.keys.map((key) => ("column" in key ? key.column : "")),
        deferred: false,
      })),
  ].filter((key) => same(key.columns))
  return keys.length > 0 && keys.every((key) => key.deferred)
}

/**
 * Типове значення одиночного `Ref` (спека §5): типового посилання на рядок
 * даних немає, а для перерахування значення — логічне ім'я наявного значення.
 * Форму скаляра вже перевірила схема; ціль, на яку посилатися не можна, уже
 * звітує `referenceTargetError`.
 */
function checkDefaultValues(
  references: readonly ResolvedReference[],
  byId: ReadonlyMap<string, ParsedObject>
): Diagnostic[] {
  const found: Diagnostic[] = []
  // Значення перерахування резолвила стадія 2: заданий default без запису
  // індексу не назвав наявного значення, і другого прочитання імен немає.
  const enumDefaults = new Set(
    references
      .filter((r) => ENUM_DEFAULT_ROLES.has(r.role))
      .map((r) => `${r.from.file}\0${r.from.pointer}`)
  )
  for (const reference of references) {
    if (!DEFAULT_VALUE_ROLES.has(reference.role)) continue
    const source = byId.get(reference.from.objectId)
    const target = byId.get(reference.to.id)
    if (source === undefined || target === undefined) continue
    const element = reference.from.pointer.replace(/\/ref$/, "")
    const pointer = `${element}/defaultValue`
    const value = valueAt(source.data, pointer)
    if (typeof value !== "string") continue
    const def = KIND_REGISTRY[target.kind]
    if (!def.referenceable) continue
    const params = { kind: target.kind, name: target.name }
    if (def.materializes === "table") {
      found.push(
        diagnostic(
          "reference.default-to-table",
          reference.from.file,
          pointer,
          params
        )
      )
    } else if (def.valueElements) {
      if (!enumDefaults.has(`${reference.from.file}\0${pointer}`)) {
        found.push(
          diagnostic(
            "reference.default-unknown-value",
            reference.from.file,
            pointer,
            { ...params, value }
          )
        )
      }
    }
  }
  return found
}

/**
 * Ключі `standardAttributeOverrides` — лише стандартні реквізити цього виду
 * (спека §8.2): перелік дає реєстр за налаштуваннями об'єкта, для рядка ТЧ —
 * `tabularSectionColumns`. Ім'я приймається канонічним або в стилі проєкту.
 */
function checkStandardOverrides(
  objects: readonly ParsedObject[],
  style: AttributeCase,
  numberings: EffectiveNumberings
): Diagnostic[] {
  const found: Diagnostic[] = []
  for (const object of objects) {
    const def = KIND_REGISTRY[object.kind]
    const data = object.data as PresentationFields
    const report = (
      overrides: PresentationFields["standardAttributeOverrides"],
      columns: readonly StandardColumnDef[],
      prefix: readonly PropertyKey[],
      section?: string
    ) => {
      const names = standardOverrideNames(columns, style)
      for (const name of Object.keys(overrides ?? {})) {
        if (names.has(name)) continue
        found.push(
          diagnostic(
            "presentation.unknown-standard-attribute",
            object.file,
            toPointer([...prefix, "standardAttributeOverrides", name]),
            {
              name,
              kind: object.kind,
              ...(section === undefined ? {} : { section }),
            }
          )
        )
      }
    }
    report(
      data.standardAttributeOverrides,
      def.standardColumns(object.data, numberings.get(object.id ?? "")),
      []
    )
    if (def.tabularSectionColumns !== undefined) {
      const rowColumns = def.tabularSectionColumns(object.data)
      // Лише ТЧ з файлу: перевизначення задає ТЧ у файлі, а стандартної
      // ТЧ там немає.
      ;(data.tabularSections ?? []).forEach((section, index) => {
        report(
          section.standardAttributeOverrides,
          rowColumns,
          ["tabularSections", index],
          section.name
        )
      })
    }
  }
  return found
}

/**
 * `uniqueWithin` звужує унікальність до власника чи батька, тож діє лише на
 * власні реквізити об'єкта, чий вид з налаштуваннями має відповідний
 * стандартний реквізит (факт реєстру, а не ім'я виду). Де властивості місця
 * немає взагалі (ТЧ, документ, регістр), її не приймає схема.
 */
function checkUniqueWithinPlace(
  objects: readonly ParsedObject[],
  numberings: EffectiveNumberings
): Diagnostic[] {
  const found: Diagnostic[] = []
  type WithWithin = { uniqueWithin?: "owner" | "parent" }
  for (const object of objects) {
    const def = KIND_REGISTRY[object.kind]
    const data = object.data as Record<string, unknown>
    const standard = new Set(
      def
        .standardColumns(object.data, numberings.get(object.id ?? ""))
        .map((column) => column.logicalName)
    )
    for (const field of def.columnFields) {
      ;((data[field] ?? []) as WithWithin[]).forEach((attribute, index) => {
        const within = attribute.uniqueWithin
        if (within === undefined || standard.has(within)) return
        found.push(
          diagnostic(
            "attribute.unique-within-place",
            object.file,
            `/${field}/${index}/uniqueWithin`,
            { kind: object.kind, name: object.name, within }
          )
        )
      })
    }
  }
  return found
}

/**
 * `choice` порівнює ключі: обидва реквізити пари — одиночні посилання на той
 * самий об'єкт, а ціль самого реквізиту — об'єкт клієнтського каталогу (факт
 * `presentation`): іншого поле не вибирає. Імена вже розв'язала стадія 2,
 * помилка в них сюди не доходить.
 */
function checkChoice(
  objects: readonly ParsedObject[],
  byKey: ReadonlyMap<string, ParsedObject>,
  project: Project,
  numberings: EffectiveNumberings
): Diagnostic[] {
  const found: Diagnostic[] = []
  const style = project.naming.attributeCase
  const standardTargets = standardRefTargets(objects, project)
  const labelOf = (ref: MetadataRef) => `${ref.kind} ${ref.name}`
  const isTable = (ref: MetadataRef) =>
    KIND_REGISTRY[ref.kind].materializes === "table"
  /** Єдина ціль оголошеного реквізиту; масив, пара й перерахування її не мають. */
  const declaredTarget = ({ ref, array }: Attribute) =>
    ref !== undefined && array !== true && isTable(ref) ? ref : undefined
  const headerField = (
    object: ParsedObject,
    name: string
  ): { target: MetadataRef | undefined; lazy: boolean } => {
    const { attributes = [] } = object.data as { attributes?: Attribute[] }
    const own = attributes.find((a) => a.name === name)
    if (own !== undefined) {
      return { target: declaredTarget(own), lazy: own.load === "lazy" }
    }
    // Стандартне посилання реєстр описує типом ключа й фактом `ref`, тож ціль —
    // з нього, а не з типу.
    const column = KIND_REGISTRY[object.kind]
      .standardColumns(object.data, numberings.get(object.id ?? ""))
      .find((c) => standardLogicalName(c, style) === name)
    const targets =
      column === undefined
        ? []
        : column.ref === "self"
          ? [{ kind: object.kind, name: object.name }]
          : standardTargetRefs(column, object.data, standardTargets)
    return {
      target: targets.length === 1 ? targets[0] : undefined,
      lazy: false,
    }
  }
  const check = (
    object: ParsedObject,
    attributes: readonly Attribute[],
    base: string,
    row?: ReadonlySet<string>
  ) =>
    attributes.forEach(({ ref, choice }, index) => {
      if (choice === undefined || ref === undefined) return
      const pointer = `${base}/attributes/${index}/choice`
      const report = (
        code: RuleCode,
        at: string,
        params: Record<string, string>
      ) => found.push(diagnostic(code, object.file, at, params))
      const target = byKey.get(objectKey(ref.kind, ref.name))
      if (
        target === undefined ||
        KIND_REGISTRY[target.kind].presentation !== true
      ) {
        report("choice.attribute-type", pointer, { target: labelOf(ref) })
        return
      }
      for (const pair of choiceConditions(choice, row)) {
        const { attribute: name, from } = pair
        const at = `${pointer}/${name}`
        const theirs = headerField(target, name)
        const ofRow =
          row === undefined || pair.header === true
            ? undefined
            : attributes.find((a) => a.name === from)
        const own =
          ofRow === undefined
            ? headerField(object, from).target
            : declaredTarget(ofRow)
        if (theirs.target === undefined) {
          report("choice.attribute-type", at, { name, object: labelOf(ref) })
        }
        if (own === undefined) {
          report("choice.attribute-type", at, {
            name: from,
            object: labelOf(object),
          })
        }
        if (theirs.lazy) {
          report("choice.attribute-lazy", at, { name, object: labelOf(ref) })
        }
        if (
          theirs.target !== undefined &&
          own !== undefined &&
          labelOf(theirs.target) !== labelOf(own)
        ) {
          report("choice.target-mismatch", at, {
            name,
            object: labelOf(ref),
            target: labelOf(theirs.target),
            from,
            fromTarget: labelOf(own),
          })
        }
      }
    })
  for (const object of objects) {
    const { attributes = [], tabularSections = [] } = object.data as {
      attributes?: Attribute[]
      tabularSections?: { attributes: Attribute[] }[]
    }
    check(object, attributes, "")
    tabularSections.forEach((section, index) => {
      check(
        object,
        section.attributes,
        `/tabularSections/${index}`,
        new Set(section.attributes.map(({ name }) => name))
      )
    })
  }
  return found
}

/**
 * Імена в `indexes` — реквізити й стандартні реквізити власної таблиці:
 * об'єкта або рядка секції (для секції — за `tabularSectionColumns`). Ім'я
 * стандартного реквізиту приймається канонічним чи в стилі проєкту. Один
 * реквізит двічі в індексі не додає нічого до ключа.
 */
function checkCompositeIndexes(
  objects: readonly ParsedObject[],
  style: AttributeCase,
  numberings: EffectiveNumberings
): Diagnostic[] {
  const found: Diagnostic[] = []
  type Declared = {
    attributes: readonly (string | { name: string })[]
  }[]
  for (const object of objects) {
    const def = KIND_REGISTRY[object.kind]
    if (def.compositeIndexes !== true) continue
    const data = object.data as {
      attributes?: { name: string; type?: string }[]
      indexes?: Declared
      tabularSections?: {
        name: string
        attributes: { name: string; type?: string }[]
        indexes?: Declared
      }[]
    }
    const report = (
      declared: Declared | undefined,
      known: ReadonlyMap<string, string>,
      richTextNames: ReadonlySet<string>,
      prefix: string,
      section?: string
    ) => {
      ;(declared ?? []).forEach((index, i) => {
        const seen = new Set<string>()
        index.attributes.forEach((part, j) => {
          const name = typeof part === "string" ? part : part.name
          const pointer = `${prefix}/indexes/${i}/attributes/${j}`
          const params = {
            kind: object.kind,
            object: object.name,
            name,
            ...(section === undefined ? {} : { section }),
          }
          const canonical = known.get(name)
          if (canonical === undefined) {
            found.push(
              diagnostic(
                "index.attribute-unknown",
                object.file,
                pointer,
                params
              )
            )
          } else if (richTextNames.has(name)) {
            found.push(
              diagnostic(
                "index.attribute-rich-text",
                object.file,
                pointer,
                params
              )
            )
          } else if (seen.has(canonical)) {
            found.push(
              diagnostic(
                "index.attribute-duplicate",
                object.file,
                pointer,
                params
              )
            )
          }
          seen.add(canonical ?? name)
        })
      })
    }
    // Документ RichText не має порядку, тож у ключ індексу не йде.
    const richTextOf = (
      attributes: readonly { name: string; type?: string }[] | undefined
    ) =>
      new Set(
        (attributes ?? [])
          .filter((attribute) => attribute.type === "RichText")
          .map((attribute) => attribute.name)
      )
    // Стандартний реквізит — під канонічним ім'ям (обидва стилі ведуть до
    // однієї колонки), власний — під своїм.
    const known = (
      columns: readonly StandardColumnDef[],
      attributes: readonly { name: string }[] | undefined
    ) =>
      new Map([
        ...standardOverrideNames(columns, style),
        ...(attributes ?? []).map(
          (attribute) => [attribute.name, attribute.name] as const
        ),
      ])
    report(
      data.indexes,
      known(
        def.standardColumns(object.data, numberings.get(object.id ?? "")),
        data.attributes
      ),
      richTextOf(data.attributes),
      ""
    )
    if (def.tabularSectionColumns !== undefined) {
      const rowColumns = def.tabularSectionColumns(object.data)
      // Лише ТЧ з файлу: складені індекси оголошує ТЧ у файлі, а
      // стандартна ТЧ їх не має.
      ;(data.tabularSections ?? []).forEach((section, index) => {
        report(
          section.indexes,
          known(rowColumns, section.attributes),
          richTextOf(section.attributes),
          `/tabularSections/${index}`,
          section.name
        )
      })
    }
  }
  return found
}

const SEARCH_FIELD_CODES = {
  unknown: "search.field-unknown",
  duplicate: "search.field-duplicate",
  tabularSection: "search.field-tabular",
  ref: "search.field-ref",
  generated: "search.field-generated",
  richText: "search.field-rich-text",
} as const satisfies Record<SearchFieldProblem, RuleCode>

/**
 * Правила нумерації між об'єктами (`docs/architecture/numbering.md` «Нумератор
 * і призначення»). Форму поля, його взаємовиключність з `numbering` і довжину
 * числа судить схема T0.
 */
function checkNumbering(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  numberings: EffectiveNumberings
): Diagnostic[] {
  const found: Diagnostic[] = []
  // Об'єкти спільного нумератора за його id: за першим у порядку файлів
  // звіряється вид скоупу решти.
  const members = new Map<string, ParsedObject[]>()
  for (const object of [...objects].sort((a, b) =>
    compareStrings(a.file, b.file)
  )) {
    const def = KIND_REGISTRY[object.kind]
    const effective = numberings.get(object.id ?? "")
    const assignment = def.numbering?.(object.data)
    if (effective === undefined || assignment === undefined) continue
    const shared = assignment.form === "shared"
    const at = shared ? "/numerator" : "/numbering/numberPeriodicity"
    // Вид без колонки періоду (довідник) дати не має, тож періоду не буде.
    if (
      def.numberingDateColumn === undefined &&
      effective.periodicity !== "None"
    ) {
      found.push(
        diagnostic("numerator.catalog-periodicity", object.file, at, {
          name: object.name,
          periodicity: effective.periodicity,
        })
      )
    }
    if (shared) {
      if (def.systemRole?.(object.data) === true) {
        found.push(
          diagnostic("numerator.role-shared", object.file, "/numerator", {
            name: object.name,
          })
        )
      }
      members.set(effective.numeratorId, [
        ...(members.get(effective.numeratorId) ?? []),
        object,
      ])
    }
  }
  for (const group of members.values()) {
    const first = scopeKindOf(group[0]!, references)
    for (const object of group.slice(1)) {
      if (scopeKindOf(object, references) === first) continue
      found.push(
        diagnostic("numerator.scope-kind", object.file, "/numerator", {
          name: object.name,
          first: group[0]!.name,
        })
      )
    }
  }
  return found
}

/**
 * Оголошені поля пошуку (спека П2 §5, «Поля пошуку»): реквізити шапки, без
 * ТЧ, без `Ref` і без згенерованої колонки, кожен раз. Форму `search` судить
 * схема T0, зіставлення з реквізитами — `resolveSearch`, той самий, що будує
 * колонки.
 */
function checkSearchFields(
  objects: readonly ParsedObject[],
  style: AttributeCase,
  numberings: EffectiveNumberings
): Diagnostic[] {
  return objects.flatMap((object) =>
    resolveSearch(object, style, numberings.get(object.id ?? "")).problems.map(
      ({ problem, index, name }) =>
        diagnostic(
          SEARCH_FIELD_CODES[problem],
          object.file,
          `/search/fields/${index}`,
          { kind: object.kind, object: object.name, name }
        )
    )
  )
}

/**
 * Режим збереження (спека П2 §5): об'єкт з ефективним `autosave`, що
 * проводиться, перепроводив би проведений документ на кожне змінене поле:
 * `update` проводить знову сам. Предикат — той самий факт реєстру
 * (`postsMovements`), з якого виводиться `operations.unpost.reopen`; вид не
 * називаємо. Вказівник — на `/saveMode`, лише коли об'єкт сам його оголосив
 * (типовий режим виду вказівника не має).
 */
function checkSaveMode(objects: readonly ParsedObject[]): Diagnostic[] {
  return objects.flatMap((object) => {
    const data = object.data as { saveMode?: SaveMode }
    const mode = effectiveSaveMode(object.kind, data)
    if (mode !== "autosave" || !postsMovements(object.kind, data)) {
      return []
    }
    const declared = data.saveMode !== undefined
    return [
      diagnostic(
        "saveMode.reopen-autosave",
        object.file,
        declared ? "/saveMode" : "",
        { kind: object.kind, object: object.name }
      ),
    ]
  })
}

/**
 * Код форми (спека життєвого циклу §5.5): ключ і файл `<Name>.form.ts` мусять
 * бути разом, інакше застосунок або не завантажив би форму, або мовчки не
 * виконав би написаний код. З autosave кожне поле пишеться окремо, тож
 * залежне значення, пораховане в браузері, розійшлося б із записаним.
 */
function checkFormModule(
  objects: readonly ParsedObject[],
  formFiles: FilesStageResult["formFiles"]
): Diagnostic[] {
  const formOf = new Map(formFiles.map((f) => [f.ownerFile, f.file]))
  const pointer = "/presentation/changeHandler"
  return objects.flatMap((object) => {
    const data = object.data as {
      presentation?: Presentation
      saveMode?: SaveMode
    }
    const names = { kind: object.kind, object: object.name }
    const form = formOf.get(object.file)
    if (data.presentation?.changeHandler === undefined) {
      if (form === undefined) return []
      const hasForm = KIND_REGISTRY[object.kind].presentation === true
      return [
        diagnostic("form.module-undeclared", form, "", {
          ...names,
          hasForm: hasForm ? "yes" : "no",
        }),
      ]
    }
    const found: Diagnostic[] = []
    if (form === undefined) {
      found.push(
        diagnostic("form.module-missing", object.file, pointer, {
          ...names,
          expected: object.file.replace(/\.meta\.json$/, FORM_SUFFIX),
        })
      )
    }
    if (effectiveSaveMode(object.kind, data) === "autosave") {
      found.push(
        diagnostic("form.change-autosave", object.file, pointer, names)
      )
    }
    return found
  })
}

function byteLength(name: string): number {
  return new TextEncoder().encode(name).length
}

/**
 * Опис прийнятої таблиці: генерована колонка без `DEFAULT` та identity,
 * кількість колонок FK і явні імена там, де Postgres назвав би обмеження за
 * деревом виразу. Імена колонок резолвила стадія 2
 * (`customTable.column-unknown`); сумісність типів і наявність ключа цілі FK
 * перевіряє тінь, а не компілятор. Виняток — відкладений ключ цілі
 * (`customTable.foreign-key-deferrable-target`): він видний з опису цілі.
 */
function checkDeclaredTable(
  object: ParsedObject,
  byKey: ReadonlyMap<string, ParsedObject>,
  tables: readonly PhysicalTable[],
  defaultSchema: string
): Diagnostic[] {
  const table = object.data as CustomTable
  const found: Diagnostic[] = []
  const nameRequired = (pointer: string) =>
    found.push(
      diagnostic("physical.constraint-name-required", object.file, pointer)
    )

  // Файл описує фізику дослівно (спека §4): колонку ключа чи identity Postgres
  // робить NOT NULL сам, тож без явного `notNull` знімок розійшовся б із
  // каталогом. Не виводимо — вимагаємо від автора.
  const keyColumns = new Set(table.primaryKey?.columns ?? [])
  table.columns.forEach((column, i) => {
    if (column.notNull) return
    const role = keyColumns.has(column.name)
      ? "primary key"
      : column.identity !== undefined
        ? "identity"
        : undefined
    if (role === undefined) return
    found.push(
      diagnostic(
        "customTable.key-column-nullable",
        object.file,
        `/columns/${i}`,
        { column: column.name, role }
      )
    )
  })
  // Значення генерованої колонки дає вираз: Postgres відкидає поруч із ним
  // DEFAULT та identity, тож ловимо це тут, а не падінням DDL.
  table.columns.forEach((column, i) => {
    if (column.generated === undefined) return
    for (const field of ["default", "identity"] as const) {
      if (column[field] !== undefined) {
        found.push(
          diagnostic(
            "customTable.generated-conflict",
            object.file,
            `/columns/${i}/generated`,
            { field }
          )
        )
      }
    }
  })
  // Ім'я безіменного CHECK Postgres бере з першої колонки дерева виразу.
  table.checks.forEach((check, i) => {
    if (check.name === undefined) nameRequired(`/checks/${i}`)
  })
  table.foreignKeys.forEach((foreignKey, i) => {
    const { references } = foreignKey
    const referenced =
      "columns" in references
        ? references.columns
        : "external" in references
          ? references.external.columns
          : undefined
    if (
      referenced !== undefined &&
      referenced.length !== foreignKey.columns.length
    ) {
      found.push(
        diagnostic(
          "customTable.foreign-key-arity",
          object.file,
          `/foreignKeys/${i}`,
          {
            local: foreignKey.columns.length,
            referenced: referenced.length,
          }
        )
      )
    }
    // Зовнішню таблицю компілятор не бачить — її ключі перевіряє тінь.
    if ("object" in references) {
      const target = byKey.get(
        objectKey(references.object.kind, references.object.name)
      )
      // Каскад від таблиці виду (`docs/architecture/rights.md` «Обсяг:
      // власність, контейнер, вимір») виконував би посеред команди платформи
      // вирази й борговий код прийнятої таблиці: таблицю виду змінює лише
      // платформа. Між прийнятими таблицями каскад лишається.
      if (target !== undefined && !isDeclaredTable(target)) {
        for (const field of ["onDelete", "onUpdate"] as const) {
          const action = foreignKey[field]
          if (!CASCADING_FK_ACTIONS.has(action)) continue
          found.push(
            diagnostic(
              "customTable.fk-action-on-kind-table",
              object.file,
              `/foreignKeys/${i}/${field}`,
              {
                table: `${table.schema ?? defaultSchema}.${table.physicalName}`,
                foreignKey:
                  foreignKey.name ?? `(${foreignKey.columns.join(", ")})`,
                action,
              }
            )
          )
        }
      }
      const problem =
        target === undefined
          ? undefined
          : foreignKeyTargetProblem(
              target,
              references,
              foreignKey.columns.length,
              tables
            )
      if (target !== undefined && problem !== undefined) {
        found.push(
          diagnostic(
            "customTable.fk-target-not-key",
            object.file,
            `/foreignKeys/${i}${problem.pointer}`,
            { kind: target.kind, name: target.name, reason: problem.reason }
          )
        )
      }
      if (
        target !== undefined &&
        isDeclaredTable(target) &&
        "columns" in references &&
        onlyDeferrableKey(target.data as CustomTable, references.columns)
      ) {
        found.push(
          diagnostic(
            "customTable.foreign-key-deferrable-target",
            object.file,
            `/foreignKeys/${i}/references/columns`,
            { kind: target.kind, name: target.name }
          )
        )
      }
    }
  })
  table.indexes.forEach((index, i) => {
    // Колонку-вираз Postgres називає за деревом виразу (FigureIndexColname).
    if (
      index.name === undefined &&
      index.keys.some((key) => "expression" in key)
    ) {
      nameRequired(`/indexes/${i}`)
    }
  })
  return found
}

/**
 * FK прийнятої таблиці на таблицю виду веде лише на ключ
 * (`docs/architecture/rights.md` «Обсяг: власність, контейнер, вимір»): на
 * `ref` чи на складений `(<скоуп>, <ключ>)` таблиці зі скоупом. Роль команд
 * змінює будь-який унікальний реквізит довідника, і FK `NO ACTION` мовчки
 * блокував би команду дочірніми рядками; ключ незмінний. До того ж перевірка
 * FK іде повз RLS: FK на вгадуване значення (код, номер) — оракул наявності
 * рядка в чужому тенанті. Тож ціль-вид називає ключ (`key`), а не колонки;
 * ціль `CustomTable` — навпаки, колонки. Ціль без таблиці звітує
 * `reference.not-referenceable`.
 */
function foreignKeyTargetProblem(
  target: ParsedObject,
  references: Extract<
    CustomTable["foreignKeys"][number]["references"],
    { object: unknown }
  >,
  local: number,
  tables: readonly PhysicalTable[]
): { reason: string; pointer: string } | undefined {
  if (isDeclaredTable(target)) {
    return "key" in references
      ? { reason: "keyOnCustomTable", pointer: "/references/key" }
      : undefined
  }
  if (KIND_REGISTRY[target.kind].materializes !== "table") return undefined
  if (!("key" in references)) {
    return { reason: "columns", pointer: "/references/columns" }
  }
  const main = mainTableIn(tables, target.id)
  const columns =
    main === undefined
      ? undefined
      : kindKeyColumns(target, main, references.key)
  if (columns === undefined) {
    return {
      reason: references.key === "ref" ? "noKey" : "noScope",
      pointer: "/references/key",
    }
  }
  return columns.length === local
    ? undefined
    : { reason: "arity", pointer: "/columns" }
}

/**
 * Вирази метаданих прийнятих таблиць (`docs/architecture/application-sql.md`
 * «Виклики функцій платформи»): значення за замовчуванням, генеровані колонки,
 * CHECK, ключі-вирази й предикати індексів — довільний SQL, який Postgres
 * обчислює на кожному записі в таблицю, зокрема записі ролі API. Тож їхні
 * виклики — дозвільний перелік одиниць-виразів
 * (`sql.expression-call-not-allowed`): `set_config` і виконання тексту SQL у
 * нього не входять. Виклик функції платформи поза переліком, що читає, —
 * `sql.platform-function-call`. Єдиний виняток — `nextval` послідовності моделі
 * у `DEFAULT` (колонка `serial`). Вираз, що не розбирається чи містить не рівно
 * один вираз, уже відмовив `checkDeclaredForms`.
 */
export function checkDeclaredExpressions(
  objects: readonly ParsedObject[],
  project: Project,
  scope: ExpressionScope,
  parse: SqlParser
): Diagnostic[] {
  const allowed = new Set(
    PLATFORM_READ_FUNCTIONS.map((f) => `${f.schema}.${f.name}`)
  )
  const found: Diagnostic[] = []
  for (const object of objects) {
    if (!isDeclaredTable(object)) continue
    const table = object.data as CustomTable
    const name = `${table.schema ?? project.defaultSchema}.${table.physicalName}`
    for (const { pointer, text, column } of declaredExpressions(table)) {
      const sql = `SELECT (${text})`
      const parsed = parse(sql)
      if (!parsed.ok) continue
      const calls = textCalls(sql, parse)
      const sequence =
        column === true &&
        modelSequenceDefault(
          parsed.statements.map((s) => s.stmt),
          scope,
          parse
        )
      const problems = new Map(
        calls.flatMap((call) => {
          const problem = expressionCallProblem(call, scope)
          return problem === undefined ||
            (sequence &&
              call.name === "nextval" &&
              (call.schema === undefined || call.schema === "pg_catalog"))
            ? []
            : [[problem.call, problem] as const]
        })
      )
      for (const problem of expressionAttributeProblems(
        parsed.statements.map((s) => s.stmt),
        scope
      ))
        if (!problems.has(problem.call)) problems.set(problem.call, problem)
      for (const problem of problems.values()) {
        found.push(
          expressionCallDiagnostic(problem, object.file, pointer, name)
        )
      }
      const platform = new Set(
        calls.flatMap((call) =>
          call.schema === PLATFORM_SCHEMA &&
          !allowed.has(`${call.schema}.${call.name}`)
            ? [`${call.schema}.${call.name}`]
            : []
        )
      )
      for (const fn of platform) {
        found.push(
          diagnostic("sql.platform-function-call", object.file, pointer, {
            unit: name,
            function: fn,
          })
        )
      }
    }
  }
  return found
}

/**
 * Ролі посилань зі значенням скоупу: джерело — скоуплений об'єкт виду 1С,
 * тож ціль мусить бути з того самого виду скоупу. Колонки `CustomTable` правил
 * посилань не мають (FK явні, спека §4), рухи документа — не FK.
 */
const SCOPED_REFERENCE_ROLES: ReadonlySet<ReferenceRole> =
  new Set<ReferenceRole>([
    "attribute.ref",
    "attribute.allowedType",
    "constant.ref",
    "constant.allowedType",
    "catalog.owner",
  ])

/**
 * Правила скоупу стадії 4 (спека П2 §6): корінь виду й посилання між
 * скоупами. Рішення про заборону живе тут, а не в стадії 3: вона не будує
 * неможливого FK і нічого не звітує.
 */
function checkScope(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  scopeKinds: readonly ScopeKind[],
  byId: ReadonlyMap<string, ParsedObject>,
  byKey: ReadonlyMap<string, ParsedObject>
): Diagnostic[] {
  const found: Diagnostic[] = []
  // Скоуп-колонку резолвила стадія 2: id з індексу, а не другий пошук за
  // іменем, тож перейменування колонки має одну точку правди. Невідома
  // колонка запису не має — її вже звітувала стадія 2.
  const scopeColumnOf = new Map(
    references
      .filter((r) => r.role === "customTable.scopeColumn")
      .map((r) => [r.from.objectId, r.to.id])
  )
  // `scopeColumn` без скоупу — хибна ознака й в однотенантному проєкті, тож це
  // єдина перевірка, що не залежить від видів скоупу.
  for (const object of objects) {
    if (!isDeclaredTable(object)) continue
    const { scope, scopeColumn } = object.data as CustomTable
    const unscoped = scope === undefined || scope === NO_SCOPE
    if (
      unscoped &&
      scopeColumn !== undefined &&
      scopeColumnOf.has(object.id ?? "")
    ) {
      found.push(
        diagnostic("scope.custom-table-column", object.file, "/scopeColumn", {
          column: scopeColumn,
          unscoped: 1,
        })
      )
    }
  }
  // Однотенантний проєкт скоуп-правил не має, навіть `crossScope` нічого не значить.
  if (scopeKinds.length === 0) return found
  const kindsByName = new Map(scopeKinds.map((kind) => [kind.name, kind]))
  const scopeOf = (object: ParsedObject): ScopeKind | undefined => {
    const { scope } = object.data as { scope?: string }
    return scope === undefined || scope === NO_SCOPE
      ? undefined
      : kindsByName.get(scope)
  }
  const scopeName = (kind: ScopeKind | undefined) => kind?.name ?? NO_SCOPE

  // Корінь-об'єкт: вид, який на нього вказує. Два види на одному корені
  // стадія 2 відкидає (`scope.root-duplicate`), тож перезапису тут не буде.
  // Глобальний корінь сюди не входить: він без скоупу, і посилання на нього
  // (й від нього) — як на будь-який глобальний об'єкт.
  const rootKindOf = new Map<string, ScopeKind>()
  scopeKinds.forEach((kind, index) => {
    // Каскад від кореня (спека П2 §6) — лише коли корінь — об'єкт виду: корінь,
    // що лишається `CustomTable`, чи зовнішню таблицю видаляє SQL
    // застосунку, і каскад видаляв би рядки таблиць виду повз Правило 1.
    if (kind.onRootDelete === "cascade") {
      const rootObject =
        "object" in kind.root
          ? byKey.get(objectKey(kind.root.object.kind, kind.root.object.name))
          : undefined
      // Невідомий корінь звітує стадія 2; зовнішній — не об'єкт виду.
      const notKind =
        "object" in kind.root
          ? rootObject !== undefined && isDeclaredTable(rootObject)
          : true
      if (notKind) {
        found.push(
          diagnostic(
            "scope.root-cascade-not-kind",
            PROJECT_FILE,
            `/scopeKinds/${index}/onRootDelete`,
            {
              kind: kind.name,
              root:
                "object" in kind.root
                  ? kind.root.object.name
                  : `${kind.root.external.schema}.${kind.root.external.table}`,
            }
          )
        )
      }
    }
    if (!("object" in kind.root)) return
    const { root } = kind
    const key = objectKey(root.object.kind, root.object.name)
    const rootObject = byKey.get(key)
    if (rootObject === undefined) return
    const globalRoot =
      KIND_REGISTRY[rootObject.kind].globalRoot?.(rootObject.data) === true
    if (!globalRoot) rootKindOf.set(key, kind)
    const at = {
      kind: rootObject.kind,
      name: rootObject.name,
      scope: kind.name,
    }
    // Ієрархія видів скоупу відкладена спекою, а ієрархічний корінь її й дав би.
    const { hierarchyType } = rootObject.data as { hierarchyType?: string }
    if (hierarchyType !== undefined && hierarchyType !== "None") {
      found.push(
        diagnostic(
          "scope.root-hierarchy",
          rootObject.file,
          "/hierarchyType",
          at
        )
      )
    }
    if (
      KIND_REGISTRY[rootObject.kind].materializes !== "table" ||
      keyColumnOf(rootObject) === undefined
    ) {
      found.push(
        diagnostic(
          "scope.root-key",
          PROJECT_FILE,
          `/scopeKinds/${index}/root/object`,
          at
        )
      )
      return
    }
    // Глобальний корінь лишається `none`: інше оголошення звітує правило
    // його ролі, а не кореня.
    if (!globalRoot && scopeOf(rootObject) !== kind) {
      const { scope } = rootObject.data as { scope?: string }
      found.push(
        diagnostic(
          "scope.root-declaration",
          rootObject.file,
          scope === undefined ? "" : "/scope",
          at
        )
      )
    }
  })
  const isRoot = (object: ParsedObject, kind: ScopeKind | undefined) =>
    kind !== undefined &&
    rootKindOf.get(objectKey(object.kind, object.name)) === kind

  for (const object of objects) {
    if (!isDeclaredTable(object)) continue
    const kind = scopeOf(object)
    const table = object.data as CustomTable
    if (kind === undefined) continue
    // Корінь скоуп-колонки не має: його ключ і є значенням скоупу.
    if (isRoot(object, kind)) {
      if (table.scopeColumn !== undefined) {
        found.push(
          diagnostic("scope.custom-table-column", object.file, "/scopeColumn", {
            column: table.scopeColumn,
            root: 1,
          })
        )
      }
      continue
    }
    // Відмова називає всю форму носія й усе, чого бракує, а не по одному
    const expected = {
      scope: kind.name,
      references: rootReferences(kind, byKey),
    }
    if (table.scopeColumn === undefined) {
      const candidates = table.columns.filter(
        (c) => isUuidColumn(c) && hasRootForeignKey(table, c.name, kind, byKey)
      )
      found.push(
        diagnostic("scope.custom-table-column", object.file, "", {
          ...expected,
          candidates: candidates.map((c) => c.name).join(", "),
        })
      )
      continue
    }
    const columnId = scopeColumnOf.get(object.id ?? "")
    const column = table.columns.find((c) => c.id === columnId)
    // Невідому колонку вже звітувала стадія 2.
    if (columnId === undefined || column === undefined) continue
    const notUuid = !isUuidColumn(column)
    // Права джерела членства читають скоуп з `scopeColumn`: без FK на ключ
    // кореня колонка могла б нести довільний uuid, тобто чужий тенант.
    const noRootForeignKey = !hasRootForeignKey(
      table,
      table.scopeColumn,
      kind,
      byKey
    )
    if (notUuid || noRootForeignKey)
      found.push(
        diagnostic("scope.custom-table-column", object.file, "/scopeColumn", {
          ...expected,
          column: table.scopeColumn,
          ...(notUuid ? { notUuid: 1 } : {}),
          ...(noRootForeignKey ? { noRootForeignKey: 1 } : {}),
        })
      )
  }

  // Поліморфний `Ref` дає кілька посилань з одним елементом: `crossScope`
  // зайвий, лише якщо зайвий для кожної цілі.
  const crossScopeUse = new Map<
    string,
    { file: string; pointer: string; useful: boolean }
  >()
  for (const reference of references) {
    const source = byId.get(reference.from.objectId)
    const target = byId.get(reference.to.id)
    if (source === undefined || target === undefined) continue
    const { role, from } = reference
    // Корінь, що хибно оголосив скоуп, лишається коренем свого виду: інакше
    // до помилки оголошення додалися б каскадні помилки посилань.
    const sourceKind =
      rootKindOf.get(objectKey(source.kind, source.name)) ?? scopeOf(source)

    if (role === "register.recorder") {
      // Не-документ уже отримав register.recorder-kind; скоуп йому — зайвий шум.
      if (!postsMovements(target.kind, target.data)) continue
      const recorderKind = scopeOf(target)
      if (recorderKind !== sourceKind) {
        found.push(
          diagnostic("scope.recorder-mismatch", from.file, from.pointer, {
            scope: scopeName(sourceKind),
            recorderScope: scopeName(recorderKind),
            kind: target.kind,
            name: target.name,
          })
        )
      }
      continue
    }
    if (!SCOPED_REFERENCE_ROLES.has(role)) continue

    // Корінь — ціль свого виду, хоч би що він сам оголошував.
    const rootOfTarget = rootKindOf.get(objectKey(target.kind, target.name))
    const targetKind = rootOfTarget ?? scopeOf(target)
    const elementPointer = from.pointer.replace(
      /\/(ref|allowedTypes\/\d+)$/,
      ""
    )
    const element = valueAt(source.data, elementPointer) as
      { crossScope?: true; array?: boolean } | undefined
    const crossScope = element?.crossScope === true
    const params = {
      kind: target.kind,
      name: target.name,
      scope: scopeName(targetKind),
      from: scopeName(sourceKind),
      via: role === "catalog.owner" ? "owner" : "reference",
    }

    if (targetKind === undefined) {
      // Складеного FK немає за будь-якого `crossScope`.
    } else if (sourceKind === targetKind) {
      // Значення скоупу вже є скоуп-колонкою джерела (або самим ключем
      // кореня); посилання на корінь свого виду можливе лише свідомо між
      // тенантами — тоді це звичайний FK на ключ кореня.
      if (rootOfTarget !== undefined && !crossScope) {
        found.push(
          diagnostic(
            "scope.root-self-reference",
            from.file,
            from.pointer,
            params
          )
        )
      }
      // Складений FK на прийняту таблицю можливий лише з її `UNIQUE (scope,
      // key)`; без нього FK плоский: тенант звіряє ядро команди, а запис повз
      // ядро не спиняє ніхто.
      // Масив FK не має зовсім, а таблиця без одного uuid-ключа — цілі.
      if (
        isDeclaredTable(target) &&
        !crossScope &&
        element?.array !== true &&
        keyColumnOf(target) !== undefined &&
        !hasScopeKeyUnique(target.data as CustomTable)
      ) {
        found.push(
          diagnostic(
            "scope.custom-table-cross-tenant",
            from.file,
            elementPointer,
            {
              table: target.name,
            }
          )
        )
      }
    } else if (!crossScope) {
      found.push(
        diagnostic(
          sourceKind === undefined
            ? "scope.global-to-scoped"
            : "scope.cross-kind",
          from.file,
          from.pointer,
          params
        )
      )
    }

    if (crossScope) {
      // Прапорець зайвий, лише коли без нього посилання дозволене й фізично те
      // саме: глобальна ціль. На `CustomTable` того ж виду він змістовний:
      // знімає складений FK (чи попередження про його відсутність).
      const useful = targetKind !== undefined
      const at = `${elementPointer}/crossScope`
      const key = `${from.file}\0${at}`
      const known = crossScopeUse.get(key)
      crossScopeUse.set(key, {
        file: from.file,
        pointer: at,
        useful: useful || (known?.useful ?? false),
      })
    }
  }
  for (const { file, pointer, useful } of crossScopeUse.values()) {
    if (!useful) {
      found.push(diagnostic("scope.cross-scope-redundant", file, pointer))
    }
  }
  return found
}

const UNKNOWN: InferredType = { kind: "unknown" }

/** Поля регістра за роллю — у порядку `columnFields` реєстру видів. */
type RegisterFieldRole = "dimensions" | "resources" | "attributes"

/**
 * Семантика рухів конструктора (спека П2 §7, §8.2): регістр оголошено й
 * документ — його реєстратор, `fields` повні, `row.` і агрегати — за
 * джерелом, вид руху — лише в регістра з ним, а типи виразів підходять
 * полям. Ціль, що не регістр, уже звітувала перевірка посилань; рух у неї
 * тут пропускається, щоб не дати каскаду.
 */
function checkPosting(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  byKey: ReadonlyMap<string, ParsedObject>,
  numberings: EffectiveNumberings
): Diagnostic[] {
  const found: Diagnostic[] = []
  // Зв'язок документа й регістра — один факт в обидва боки: регістр, що має
  // документ у recorderTypes, а документ не називає регістра в
  // registerMovements, — помилка (зворотний бік posting.recorder-not-allowed).
  // Регістр без реєстраторів не має ні CHECK, ні FK пари реєстратора.
  for (const register of objects) {
    const { periodicity, writeMode } = register.data as {
      periodicity?: string
      writeMode?: string
    }
    if (periodicity === "Recorder" && writeMode === "Independent")
      found.push(
        diagnostic(
          "register.recorder-periodicity",
          register.file,
          "/periodicity",
          { name: register.name }
        )
      )
    // Факт реєстру: рухи ключує реєстратор (колонки recorder), а не назва виду.
    if (registerTargetError(register) !== undefined) continue
    const { recorderTypes } = register.data as { recorderTypes?: MetadataRef[] }
    if ((recorderTypes ?? []).length === 0) {
      found.push(
        diagnostic(
          "register.recorder-types-empty",
          register.file,
          "/recorderTypes",
          {
            kind: register.kind,
            name: register.name,
          }
        )
      )
      continue
    }
    recorderTypes!.forEach((recorder, index) => {
      const document = byKey.get(objectKey(recorder.kind, recorder.name))
      // Не документ чи відсутній — уже звітовано за ціллю посилання.
      if (
        document === undefined ||
        !postsMovements(document.kind, document.data)
      ) {
        return
      }
      const { registerMovements } = document.data as {
        registerMovements?: MetadataRef[]
      }
      const own = objectKey(register.kind, register.name)
      if (
        !(registerMovements ?? []).some(
          (r) => objectKey(r.kind, r.name) === own
        )
      ) {
        found.push(
          diagnostic(
            "posting.recorder-movements-undeclared",
            register.file,
            `/recorderTypes/${index}`,
            { name: register.name, document: document.name }
          )
        )
      }
    })
  }
  // Резолвлене ім'я виразу — за полем і початком токена імені: так стадія 2
  // уже зв'язала вузол AST з елементом, і повторно резолвити імена не треба.
  const resolved = new Map<string, string>()
  const spanKey = (file: string, pointer: string, start: number) =>
    `${file}\0${pointer}\0${start}`
  for (const { role, from, to, span } of references) {
    if (
      span !== undefined &&
      (role === "posting.docField" || role === "posting.rowField")
    ) {
      resolved.set(spanKey(from.file, from.pointer, span.start), to.id)
    }
  }
  const idOf = (ref: MetadataRef) =>
    byKey.get(objectKey(ref.kind, ref.name))?.id
  // Ціль авторства — «Користувачі» за роллю (стандартний `ref: "users"`).
  const usersId = usersCatalogOf(objects)?.id
  const typeOfField = (field: ValueType): InferredType => {
    const refs =
      field.ref !== undefined ? [field.ref] : (field.allowedTypes ?? [])
    const targets = refs.map(idOf)
    if (targets.some((id) => id === undefined)) return UNKNOWN
    return typeOfLogical(
      field.type,
      targets as string[],
      field.array === true,
      field.allowedTypes !== undefined
    )
  }

  for (const object of objects) {
    const data = object.data as {
      posting?: { movements: MovementDecl[] }
      registerMovements?: MetadataRef[]
      tabularSections?: { id?: string; attributes: Attribute[] }[]
    }
    const declared = new Set(
      (data.registerMovements ?? []).map((ref) => objectKey(ref.kind, ref.name))
    )
    // Реєстратор оголошує регістр; документ, що пише в регістр, мусить бути в
    // його переліку — хоч би звідки йшли рухи (конструктор чи блок запиту).
    ;(data.registerMovements ?? []).forEach((ref, index) => {
      const register = byKey.get(objectKey(ref.kind, ref.name))
      // Не регістр чи незалежний регістр уже звітовано за ціллю посилання.
      if (
        register === undefined ||
        registerTargetError(register) !== undefined
      ) {
        return
      }
      const { recorderTypes } = register.data as {
        recorderTypes?: MetadataRef[]
      }
      const own = objectKey(object.kind, object.name)
      if (
        !(recorderTypes ?? []).some((r) => objectKey(r.kind, r.name) === own)
      ) {
        found.push(
          diagnostic(
            "posting.recorder-not-allowed",
            object.file,
            `/registerMovements/${index}`,
            { name: register.name, document: object.name }
          )
        )
      }
    })

    const movements = data.posting?.movements
    if (movements === undefined || object.id === undefined) continue
    const def = KIND_REGISTRY[object.kind]
    const ownerId = object.id
    // Типи імен документа: власні елементи за UUID, стандартні реквізити — за
    // синтетичним id `<власник>#<канонічне ім'я>`, як їх записала стадія 2.
    const elementTypes = new Map<string, InferredType>()
    const standardType = (
      column: StandardColumnDef,
      self: string | undefined
    ): InferredType => {
      if ("raw" in column.type) return UNKNOWN
      if (column.ref === "self") {
        return self === undefined ? UNKNOWN : { kind: "ref", targets: [self] }
      }
      if (column.ref === "owningObject") {
        return { kind: "ref", targets: [ownerId] }
      }
      if (column.ref === "users") {
        return usersId === undefined
          ? UNKNOWN
          : { kind: "ref", targets: [usersId] }
      }
      // Власник і реєстратор — поліморфні пари без цілі у виразі.
      if (column.ref !== undefined) return UNKNOWN
      return typeOfLogical(column.type.type)
    }
    for (const column of def.standardColumns(data, numberings.get(ownerId))) {
      elementTypes.set(
        standardElementId(ownerId, column),
        standardType(column, ownerId)
      )
    }
    for (const field of def.columnFields) {
      for (const element of (data as Record<string, Attribute[]>)[field] ??
        []) {
        if (element.id !== undefined) {
          elementTypes.set(element.id, typeOfField(element))
        }
      }
    }
    const rowColumns = def.tabularSectionColumns?.(data) ?? []
    // Лише ТЧ з файлу: конструктор рухів називає ТЧ за іменем у файлі, а
    // стандартна ТЧ (дельта «Ролей») у документа не буває.
    for (const section of data.tabularSections ?? []) {
      if (section.id === undefined) continue
      // Рядок ТЧ — не об'єкт метаданих, тож на нього самого `Ref` не веде.
      for (const column of rowColumns) {
        elementTypes.set(
          standardElementId(section.id, column),
          standardType(column, undefined)
        )
      }
      for (const element of section.attributes) {
        if (element.id !== undefined) {
          elementTypes.set(element.id, typeOfField(element))
        }
      }
    }

    movements.forEach((movement, index) => {
      const register = byKey.get(
        objectKey(movement.register.kind, movement.register.name)
      )
      // Непридатну ціль уже звітовано; перевірки полів над нею — лише шум.
      if (
        register === undefined ||
        registerTargetError(register) !== undefined
      ) {
        return
      }
      const registerDef = KIND_REGISTRY[register.kind]
      const keys = registerDef.registerKeys?.(register.data)
      if (keys === undefined) return
      const at = (...path: (string | number)[]) =>
        toPointer(["posting", "movements", index, ...path])
      if (!declared.has(objectKey(register.kind, register.name))) {
        found.push(
          diagnostic(
            "posting.register-undeclared",
            object.file,
            at("register"),
            {
              name: register.name,
            }
          )
        )
      }

      const fromDocument = movement.source === "document"
      /**
       * Розібраний вираз, придатний до типізації. Зламаний розбір (його звітує
       * T0) і вираз із порушенням джерела типізувати нема сенсу: `row.` без
       * ТЧ не резолвлено, і тип дав би лише другу помилку на тому ж місці.
       */
      const expression = (
        text: string | undefined,
        pointer: string
      ): Expr | undefined => {
        if (text === undefined) return undefined
        const parsed = parseExpression(text)
        if (!parsed.ok) return undefined
        let valid = true
        walkExpr(parsed.expr, (node) => {
          if (node.type === "name") {
            throw new Error("internal: bare name in a movement expression")
          }
          const code =
            fromDocument && node.type === "field" && node.base === "row"
              ? "posting.row-in-document-source"
              : !fromDocument && (node.type === "sum" || node.type === "count")
                ? "posting.aggregate-in-section-source"
                : undefined
          if (code === undefined) return
          valid = false
          found.push(
            diagnostic(code, object.file, pointer, { offset: node.start })
          )
        })
        return valid ? parsed.expr : undefined
      }
      const typeAt = (expr: Expr, pointer: string): InferredType => {
        const ctx: PostingContext = {
          typeOf: (node) => {
            const id = resolved.get(
              spanKey(object.file, pointer, node.fieldSpan.start)
            )
            return id === undefined
              ? UNKNOWN
              : (elementTypes.get(id) ?? UNKNOWN)
          },
        }
        const errors: OperandError[] = []
        const type = inferType(expr, ctx, errors)
        // Операнд звітує сам; тип цілого тоді `unknown`, тож поле мовчить.
        for (const error of errors) {
          found.push(
            diagnostic("posting.type-mismatch", object.file, pointer, {
              expected: error.expected,
              actual: describeType(error.actual),
              offset: error.node.start,
            })
          )
        }
        return type
      }
      const mismatch = (
        pointer: string,
        expr: Expr,
        expected: string,
        actual: InferredType
      ) =>
        found.push(
          diagnostic("posting.type-mismatch", object.file, pointer, {
            expected,
            actual: describeType(actual),
            offset: expr.start,
          })
        )
      const expectKind = (
        text: string | undefined,
        pointer: string,
        expected: InferredType
      ) => {
        const expr = expression(text, pointer)
        if (expr === undefined) return
        const actual = typeAt(expr, pointer)
        if (actual.kind !== "unknown" && actual.kind !== expected.kind) {
          mismatch(pointer, expr, describeType(expected), actual)
        }
      }
      expectKind(movement.condition, at("condition"), { kind: "boolean" })
      // Період — стандартна колонка регістра: без неї (неперіодичний регістр
      // відомостей) значенню періоду нема куди лягти.
      const hasPeriod = registerDef
        .standardColumns(register.data, undefined)
        .some((column) => column.logicalName === "period")
      if (movement.period !== undefined && !hasPeriod) {
        found.push(
          diagnostic("posting.period-not-allowed", object.file, at("period"), {
            register: register.name,
          })
        )
      } else {
        expectKind(movement.period, at("period"), { kind: "date" })
      }

      // Вид руху — стандартна колонка регістра, тож її наявність і є фактом
      // реєстру про те, чи потрібен рух виду.
      const hasMovementType = registerDef
        .standardColumns(register.data, undefined)
        .some((column) => column.logicalName === "movementType")
      const { movementType } = movement
      if (movementType === undefined) {
        if (hasMovementType) {
          found.push(
            diagnostic("posting.movement-type", object.file, at(), {
              problem: "missing",
              register: register.name,
            })
          )
        }
      } else if (!hasMovementType) {
        found.push(
          diagnostic("posting.movement-type", object.file, at("movementType"), {
            problem: "forbidden",
            register: register.name,
          })
        )
      } else if (movementType !== "Receipt" && movementType !== "Expense") {
        const pointer = at("movementType")
        const expr = expression(movementType, pointer)
        const actual = expr === undefined ? UNKNOWN : typeAt(expr, pointer)
        // Рядковий літерал відомий статично: лише два значення стають видом руху.
        if (expr?.type === "string") {
          if (expr.value !== "Receipt" && expr.value !== "Expense") {
            found.push(
              diagnostic("posting.movement-type", object.file, pointer, {
                problem: "value",
                value: expr.value,
                offset: expr.start,
              })
            )
          }
        } else if (
          expr !== undefined &&
          actual.kind !== "unknown" &&
          actual.kind !== "text"
        ) {
          found.push(
            diagnostic("posting.movement-type", object.file, pointer, {
              problem: "type",
              actual: describeType(actual),
              offset: expr.start,
            })
          )
        }
      }

      const fields = register.data as Record<RegisterFieldRole, Attribute[]>
      // Порядок оголошення — виміри, ресурси, реквізити: так і `missing`.
      const required = [
        ...fields.dimensions.filter((dimension) => dimension.required),
        ...fields.resources.filter(
          (resource) => keys.additiveResources || resource.required
        ),
        ...fields.attributes.filter((attribute) => attribute.required),
      ].map((field) => field.name)
      const missing = required.filter((name) => !(name in movement.fields))
      if (missing.length > 0) {
        found.push(
          diagnostic("posting.fields-incomplete", object.file, at("fields"), {
            missing: missing.join(", "),
            register: register.name,
          })
        )
      }

      const roles: readonly RegisterFieldRole[] = [
        "dimensions",
        "resources",
        "attributes",
      ]
      for (const [key, text] of Object.entries(movement.fields)) {
        const role = roles.find((r) => fields[r].some((f) => f.name === key))
        // Невідомий ключ уже звітувала стадія 2.
        if (role === undefined) continue
        const field = fields[role].find((f) => f.name === key)!
        const pointer = at("fields", key)
        const expr = expression(text, pointer)
        if (expr === undefined) continue
        const expected = typeOfField(field)
        const actual = typeAt(expr, pointer)
        // Порожнє значення приймає лише колонка, що може бути порожньою: не
        // адитивний ресурс і не `required`; необов'язковий вимір може бути
        // `NULL` (ключ запису зіставляє порожні значення).
        const nullable =
          !(role === "resources" && keys.additiveResources) && !field.required
        if (actual.kind === "null" ? !nullable : !accepts(expected, actual)) {
          mismatch(
            pointer,
            expr,
            actual.kind === "null"
              ? `a non-empty ${describeType(expected)}`
              : describeType(expected),
            actual
          )
        }
      }
    })
  }
  return found
}

/**
 * Явні імена індексів, первинних ключів і UNIQUE займають `pg_class` схеми
 * поряд із таблицями (спека §8.3): збіг з таблицею чи з іншим явним іменем
 * інакше впав би на DDL («relation already exists»). Таблиці займають імена
 * першими — `physicalName` після створення не змінюється, тож помилку
 * отримує явне ім'я, далі — за файлом і порядком у файлі. Збіг двох таблиць
 * звітує `physical.table-duplicate`; похідні імена зайнятих не беруть
 * (`assignNames`).
 */
function relationNameCollisions(model: ModelStageResult): Diagnostic[] {
  // Ключі — за правилом ідентичності, як і в `physical.table-duplicate`.
  const tables = new Set(
    model.physical.tables.map((t) => qualifiedName(t.schema, t.name))
  )
  const taken = new Map<string, { file: string; other: string }>()
  for (const source of model.sources) {
    const key = qualifiedName(source.schema, source.name)
    if (tables.has(key) && !taken.has(key)) {
      taken.set(key, { file: source.file, other: "a table" })
    }
  }
  const diagnostics: Diagnostic[] = []
  for (const source of model.sources) {
    for (const { name, pointer, relation } of source.explicitNames) {
      if (!relation) continue
      const key = qualifiedName(source.schema, name)
      const first = taken.get(key)
      if (first === undefined) {
        taken.set(key, { file: source.file, other: "an index or key" })
        continue
      }
      diagnostics.push(
        diagnostic("physical.relation-duplicate", source.file, pointer, {
          name: key,
          other: first.other,
          firstFile: first.file,
        })
      )
    }
  }
  return diagnostics
}

/**
 * Похідні функції (контракти й обгортки) не збігаються між собою (спека §7),
 * а функції контрактів — ще й з іменами `pg_proc` дослівних `.sql`: інакше
 * `CREATE` П3 упаде чи мовчки перепише чуже. Порівнюється ім'я без
 * сигнатури: функції платформи RPC кличе за іменем, тож перевантаження їхніх
 * імен заборонені. Таблиць перевірка не торкається: `pg_proc` і `pg_class` —
 * різні простори, а PostgREST розводить `/table` і `/rpc/fn`. Обгортку з
 * дослівними одиницями звіряє за сигнатурою перевірка просторів імен
 * Postgres (`namespaceConflicts`). Першою вважається функція, раніша за
 * файлом і шляхом.
 */
function functionCollisions(
  functions: readonly DerivedFunction[],
  sqlUnits: readonly VerbatimUnit[]
): Diagnostic[] {
  const unitFiles = new Map<string, string>()
  for (const unit of sqlUnits) {
    for (const name of pgNamespaceKeys({ type: "unit", unit })) {
      const key = qualifiedName(name.schema, name.name)
      if (name.space === "proc" && !unitFiles.has(key)) {
        unitFiles.set(key, unit.file)
      }
    }
  }
  const seen = new Map<string, DerivedFunction>()
  const diagnostics: Diagnostic[] = []
  const ordered = [...functions].sort(
    (a, b) =>
      compareStrings(a.file, b.file) || compareStrings(a.pointer, b.pointer)
  )
  for (const fn of ordered) {
    // Ключ за правилом ідентичності: сирий `схема.ім'я` зливав би
    // `"public.x".y` і `public."x.y"` у хибну колізію.
    const key = qualifiedName(fn.schema, fn.name)
    const first = seen.get(key)
    const unitFile = fn.movementQuery === true ? undefined : unitFiles.get(key)
    const other =
      first !== undefined
        ? `function of ${first.description}`
        : unitFile !== undefined
          ? `a function in ${unitFile}`
          : undefined
    if (first === undefined) seen.set(key, fn)
    if (other === undefined) continue
    diagnostics.push(
      diagnostic("physical.function-duplicate", fn.file, fn.pointer, {
        schema: fn.schema,
        name: fn.name,
        description: fn.description,
        other,
      })
    )
  }
  return diagnostics
}
