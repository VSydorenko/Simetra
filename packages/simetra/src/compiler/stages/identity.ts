import {
  isStandardCommandOperation,
  KIND_REGISTRY,
  OBJECT_OPERATIONS,
  TWO_WAY_ACTIONS,
  NO_SCOPE,
  expectsKindLabel,
  matchesAttributeCase,
  parseExpression,
  walkExpr,
  SECTIONS_KEY,
  recorderMomentColumn,
  standardLogicalName,
  namedCollections,
  presentationDuplicateElements,
  projectSchema,
  standardElementId,
  type AccessDimension,
  type AttributeCase,
  type Expr,
  type MetadataKind,
  type MetadataRef,
  type MovementDecl,
  type Project,
  type ReferenceRole,
  type ScopeKind,
  type Span,
  type StandardColumnDef,
} from "simetra/model"
import type { z } from "zod"
import {
  compareStrings,
  diagnostic,
  toPointer,
  valueAt,
  type Diagnostic,
} from "../diagnostics"
import {
  customActionsOf,
  grantRecords,
  isRightsDeclaration,
} from "../rights/facts"
import { MEASURES, measureLogicalName } from "../measure-names"
import { isMovementColumn } from "../movement-columns"
import { derivedSearchColumn } from "../search-fields"
import {
  PROJECT_FILE,
  objectKey,
  type ParsedFunctionsFile,
  type ParsedObject,
} from "./files"
import {
  materializedStandardColumns,
  standardRefTargets,
  standardTargetRefs,
  usersCatalogOf,
  type StandardRefTargets,
} from "./standard-targets"

/**
 * Власник посилання з файлу проєкту, що не має власного id (запис прийняття
 * самореєстрації): жодного об'єкта, тож `delete` цілі блокується, а промоція
 * й `explain` не приймають посилання за самопосилання цілі.
 */
export const PROJECT_OWNER = ""

export interface ResolvedReference {
  from: { file: string; pointer: string; objectId: string }
  /**
   * `ScopeKind` і `Element` — цілі, що не є об'єктами метаданих (вид скоупу
   * проєкту, елемент усередині об'єкта: реквізит, ТЧ, колонка, поле); їхні id живуть в одному просторі UUID.
   */
  to: { kind: MetadataKind | "ScopeKind" | "Element"; id: string }
  role: ReferenceRole
  /**
   * Посилання — одне з кількох видів цілі (`FoundReference.polymorphic` з
   * реєстру видів): стадія 4 бере факт звідси, а не з переліку ролей.
   */
  polymorphic?: true
  /**
   * Токен імені у виразі поля, на яке вказує pointer: пів-інтервал
   * [start, end) рівно навколо імені, тож каскад заміняє лише його.
   */
  span?: { start: number; end: number }
  /** 1-базний рядок маркера в `.sql`: pointer на весь файл місця не вказує. */
  line?: number
}

/**
 * Ролі, де рядок файлу — логічне ім'я колонки прийнятої таблиці чи цілі її FK.
 * Одна множина для знімка (ім'я → id елемента) і для стадії 3 (id → фізичне
 * ім'я): розійдись вони, хеш і фізична модель читали б різні позиції.
 * Перейменування реквізиту цілі FK тоді не зсуває фрагмент прийнятої таблиці.
 */
export const COLUMN_NAME_ROLES: ReadonlySet<ReferenceRole> =
  new Set<ReferenceRole>(["customTable.column", "customTable.foreignKeyTarget"])

export interface IdentityStageResult {
  /** Відсортовано за (file, pointer). */
  references: ResolvedReference[]
  diagnostics: Diagnostic[]
}

type Element = Record<string, unknown>

/**
 * Простір імен: елементи, чиї логічні імена мусять бути унікальні. `styled` —
 * ім'я підлягає стилю проєкту; `reserved` — стандартні колонки таблиці, куди
 * елемент потрапить колонкою; `reservedSections` — стандартні ТЧ: їхні імена
 * зайняті в просторі, де живуть ТЧ з файлу.
 */
interface Namespace {
  scope: string
  styled: boolean
  reserved: StandardColumnDef[]
  reservedSections?: Pick<StandardColumnDef, "logicalName">[]
  /** Ключ ТЧ у рядку об'єкта; є, коли вид може мати ТЧ. */
  sectionsKey?: typeof SECTIONS_KEY
  elements: NamedElement[]
  /**
   * Мітки (`physicalName`) унікальні в межах простору: так у предвизначених
   * елементів, бо мітку несе один рядок на скоуп. Колонкам унікальність
   * фізичних імен перевіряє стадія 4 у межах таблиці.
   */
  uniqueLabels?: true
  /** Простір колонок рядка ТЧ з файлу: сама ТЧ. */
  section?: Element
}

interface NamedElement {
  pointer: string
  element: Element
  /** Стає колонкою таблиці, тож не може зайняти ім'я стандартної колонки. */
  column: boolean
  /** Елемент без `physicalName` (кастомна дія): мітки в нього немає. */
  unlabelled?: true
  /** Стиль імені, сталий незалежно від стилю проєкту. */
  style?: AttributeCase
}

/**
 * Стадія 2 (спека П2 §3, §8.2): id і physicalName присутні, id унікальні в
 * усій моделі, імена унікальні в межах власника й дотримуються стилю, а
 * посилання за іменем резолвляться в UUID. Першим вважається елемент, що
 * раніше за шляхом файлу, тож помилку отримує пізніший. Декларації функцій
 * мають id, як і елементи метаданих (спека декларацій функцій §5.4), тож
 * ідуть у ту саму перевірку унікальності — після об'єктів.
 */
export function checkIdentity(
  objects: readonly ParsedObject[],
  brokenNames: ReadonlySet<string>,
  project: Project | undefined,
  functionsFiles: readonly ParsedFunctionsFile[]
): IdentityStageResult {
  const diagnostics: Diagnostic[] = []
  // Без валідного проєкту стиль невідомий; про сам проєкт уже звітує стадія 1.
  const style = project?.naming.attributeCase
  // Цілі стандартних посилань — для таблиці імен елементів моделі: колонка
  // «лише коли є ціль» без цілі елементом не стає.
  const targets = standardRefTargets(
    objects,
    project ?? { membershipSources: [] }
  )
  const idOwners = new Map<string, string>()
  const objectsByName = new Map<string, ParsedObject>()
  // Мітка виду — літерал даних у колонці виду поліморфних пар і в контракті
  // прав, тож унікальна на весь проєкт, а не в межах схеми PG.
  const labelOwners = new Map<string, string>()

  const checkKindLabel = (object: ParsedObject, data: Element) => {
    const label = data.kindLabel
    const expected = expectsKindLabel(object.kind, data)
    if (label === undefined) {
      if (expected) {
        diagnostics.push(
          diagnostic("identity.kind-label-missing", object.file, "/kindLabel")
        )
      }
      return
    }
    // Мітку призначено раз: таблиця, що втратила uuid-ключ, її лишає як
    // зарезервоване значення (не дискримінатор), а не стирає.
    if (!expected) {
      diagnostics.push(
        diagnostic("identity.kind-label-retained", object.file, "/kindLabel")
      )
      return
    }
    if (typeof label !== "string") return
    const firstFile = labelOwners.get(label)
    if (firstFile === undefined) {
      labelOwners.set(label, object.file)
    } else {
      diagnostics.push(
        diagnostic("identity.kind-label-duplicate", object.file, "/kindLabel", {
          label,
          firstFile,
        })
      )
    }
  }

  const checkIdentified = (
    file: string,
    pointer: string,
    element: Element,
    labelled = true
  ) => {
    const id = element.id
    if (typeof id !== "string") {
      diagnostics.push(diagnostic("identity.id-missing", file, `${pointer}/id`))
    } else {
      const firstFile = idOwners.get(id)
      if (firstFile === undefined) {
        idOwners.set(id, file)
      } else {
        diagnostics.push(
          diagnostic("identity.id-duplicate", file, `${pointer}/id`, {
            id,
            firstFile,
          })
        )
      }
    }
    if (labelled && element.physicalName === undefined) {
      diagnostics.push(
        diagnostic(
          "identity.physical-name-missing",
          file,
          `${pointer}/physicalName`
        )
      )
    }
  }

  // Імена елементів проєкту унікальні в усіх його колекціях:
  // адресація `{ kind: "Project", element }` бере першу колекцію зі збігом,
  // а посилання з файлу об'єкта називає елемент лише іменем.
  const projectNames = new Set<string>()
  const checkProjectName = (at: string, name: string): boolean => {
    const fresh = !projectNames.has(name)
    if (fresh) {
      projectNames.add(name)
    } else {
      diagnostics.push(
        diagnostic("identity.name-duplicate", PROJECT_FILE, at, {
          name,
          scope: "project elements",
        })
      )
    }
    if (style !== undefined && !matchesAttributeCase(name, style)) {
      diagnostics.push(
        diagnostic("identity.name-case", PROJECT_FILE, at, { name, style })
      )
    }
    return fresh
  }

  // Елементи проєкту ідентифікуються раніше за об'єкти: за видами скоупу
  // розпізнаються корені й резолвиться `scope` об'єктів. Колекції — зі схеми
  // проєкту (`namedCollections`), тож нова колекція потрапляє в спільний
  // простір імен сама; фізичне ім'я перевіряється лише там, де схема його має.
  const projectElements = new Map<string, Map<string, { id?: string }>>()
  if (project !== undefined) {
    for (const [field, schema] of namedCollections(projectSchema)) {
      const labelled = Object.hasOwn(
        (schema as z.ZodObject).shape,
        "physicalName"
      )
      const byName = new Map<string, { id?: string }>()
      projectElements.set(field, byName)
      const elements = (project as unknown as Record<string, Element[]>)[field]
      elements?.forEach((element, index) => {
        const pointer = `/${field}/${index}`
        checkIdentified(PROJECT_FILE, pointer, element, labelled)
        const name = String(element.name)
        if (checkProjectName(`${pointer}/name`, name)) {
          byName.set(name, element as { id?: string })
        }
      })
    }
  }
  const scopeKinds = project?.scopeKinds ?? []
  const scopeKindsByName = new Map(
    scopeKinds
      .filter(
        (kind) => projectElements.get("scopeKinds")?.get(kind.name) === kind
      )
      .map((kind) => [kind.name, kind])
  )
  const dimensions = project?.accessDimensions ?? []
  // Один корінь на вид: два види на одному корені зробили б значення скоупу
  // двозначним, а скоуп-колонка цього об'єкта не мала б чийого імені.
  const rootsSeen = new Set<string>()
  scopeKinds.forEach((kind, index) => {
    const [at, key] =
      "object" in kind.root
        ? [
            `/scopeKinds/${index}/root/object`,
            `object ${objectKey(kind.root.object.kind, kind.root.object.name)}`,
          ]
        : [
            `/scopeKinds/${index}/root/external`,
            `external ${kind.root.external.schema}.${kind.root.external.table}(${kind.root.external.column})`,
          ]
    if (rootsSeen.has(key)) {
      diagnostics.push(diagnostic("scope.root-duplicate", PROJECT_FILE, at))
    }
    rootsSeen.add(key)
  })
  // Корінь не має скоуп-колонки, тож ім'я виду в ньому нічого не займає.
  const rootKeys = new Set(
    scopeKinds.flatMap((kind) =>
      "object" in kind.root
        ? [objectKey(kind.root.object.kind, kind.root.object.name)]
        : []
    )
  )

  // Без валідного проєкту види невідомі, а про сам проєкт звітує стадія 1.
  const checkDeclaration = (object: ParsedObject): ScopeKind | undefined => {
    if (project === undefined) return undefined
    const policy = KIND_REGISTRY[object.kind].scope
    if (policy === "absent") return undefined
    const { scope } = object.data as { scope?: string }
    if (scope === undefined) {
      if (policy === "required" && scopeKinds.length > 0) {
        diagnostics.push(
          diagnostic("scope.declaration-missing", object.file, "", {
            kind: object.kind,
            name: object.name,
            // Звіт скоупом обирає читачів, а не місце рядків.
            ...(KIND_REGISTRY[object.kind].report === true
              ? { choice: "readers" }
              : {}),
          })
        )
      }
      return undefined
    }
    if (scope === NO_SCOPE) return undefined
    const found = scopeKindsByName.get(scope)
    if (found === undefined) {
      diagnostics.push(
        diagnostic("scope.unknown-kind", object.file, "/scope", {
          name: scope,
        })
      )
    }
    return found
  }
  const scopeOf = new Map<ParsedObject, ScopeKind>()

  for (const object of objects) {
    const data = object.data as Element
    checkIdentified(
      object.file,
      "",
      data,
      KIND_REGISTRY[object.kind].physicalName !== false
    )
    checkKindLabel(object, data)
    const scopeKind = checkDeclaration(object)
    if (scopeKind !== undefined) scopeOf.set(object, scopeKind)
    // `declared` — фізичну форму файл описує сам і скоуп-колонку називає
    // `scopeColumn`, тож збігу з наміром платформи там немає.
    const collides =
      scopeKind !== undefined &&
      !KIND_REGISTRY[object.kind].declared &&
      !rootKeys.has(objectKey(object.kind, object.name))

    const key = objectKey(object.kind, object.name)
    const first = objectsByName.get(key)
    if (first === undefined) {
      objectsByName.set(key, object)
    } else {
      diagnostics.push(
        diagnostic("identity.name-duplicate", object.file, "/name", {
          name: object.name,
          scope: first.file,
        })
      )
    }

    // Скоуп-колонка займає логічне ім'я виду; стандартні реквізити об'єкта
    // пишуться в стилі проєкту, тож звіряємо саме з ними. Один раз на об'єкт.
    let standardCollision = false
    for (const namespace of namespacesOf(object, style)) {
      const seen = new Set<string>()
      const labels = new Set<string>()
      const reserved = new Set([
        ...(style === undefined
          ? []
          : namespace.reserved.map((column) =>
              standardLogicalName(column, style)
            )),
        ...(namespace.sectionsKey === undefined ? [] : [namespace.sectionsKey]),
      ])
      // Ім'я стандартної ТЧ — поле типу сутності й адреса елемента, як ім'я
      // ТЧ з файлу: реквізит, ТЧ чи дія з ним зіткнулися б так само, як два
      // елементи простору між собою.
      const reservedSections = new Set(
        style === undefined
          ? []
          : (namespace.reservedSections ?? []).map((section) =>
              standardLogicalName(section, style)
            )
      )
      if (collides && !standardCollision && reserved.has(scopeKind.name)) {
        standardCollision = true
        diagnostics.push(
          diagnostic("scope.attribute-name-collision", object.file, "/scope", {
            name: scopeKind.name,
            kind: object.kind,
          })
        )
      }
      for (const named of namespace.elements) {
        const { pointer, element, column } = named
        checkIdentified(object.file, pointer, element, !named.unlabelled)
        const name = String(element.name)
        const at = `${pointer}/name`
        if (seen.has(name)) {
          diagnostics.push(
            diagnostic("identity.name-duplicate", object.file, at, {
              name,
              scope: namespace.scope,
            })
          )
        }
        seen.add(name)
        const label = element.physicalName
        if (namespace.uniqueLabels && typeof label === "string") {
          if (labels.has(label)) {
            diagnostics.push(
              diagnostic(
                "identity.name-duplicate",
                object.file,
                `${pointer}/physicalName`,
                { name: label, scope: `${namespace.scope} labels` }
              )
            )
          }
          labels.add(label)
        }
        const expected = named.style ?? (namespace.styled ? style : undefined)
        if (expected !== undefined && !matchesAttributeCase(name, expected)) {
          diagnostics.push(
            diagnostic("identity.name-case", object.file, at, {
              name,
              style: expected,
            })
          )
        }
        if (collides && column && name === scopeKind.name) {
          diagnostics.push(
            diagnostic("scope.attribute-name-collision", object.file, at, {
              name,
              kind: object.kind,
            })
          )
        }
        if ((column && reserved.has(name)) || reservedSections.has(name)) {
          diagnostics.push(
            diagnostic("identity.name-reserved", object.file, at, {
              name,
              kind: object.kind,
              ...(name === namespace.sectionsKey ? { sectionsKey: name } : {}),
            })
          )
        }
      }
    }
    // Вкладені елементи з власним `id` (форма, команди, варіанти списку) — за
    // фактом реєстру, після елементів моделі: повтор звітується на пізнішому
    // в файлі, а `id` ділять той самий простір.
    for (const { pointer, element } of KIND_REGISTRY[
      object.kind
    ].identifiedElements?.(data) ?? []) {
      checkIdentified(object.file, pointer, element as Element, false)
    }
  }

  // Декларація не має `physicalName`: ім'я функції — ім'я з її `CREATE`.
  for (const functions of functionsFiles) {
    functions.functions.forEach((declaration, index) => {
      checkIdentified(
        functions.file,
        `/functions/${index}`,
        declaration as Element,
        false
      )
    })
  }

  const references: ResolvedReference[] = []
  const resolveObjectRef = (
    file: string,
    fromId: string | undefined,
    found: {
      pointer: string
      ref: { kind: string; name: string }
      polymorphic?: boolean
    },
    role: ReferenceRole
  ): ParsedObject | undefined => {
    const key = objectKey(found.ref.kind, found.ref.name)
    const target = objectsByName.get(key)
    if (target === undefined) {
      if (!brokenNames.has(key)) {
        diagnostics.push(
          diagnostic("reference.unresolved", file, found.pointer, {
            kind: found.ref.kind,
            name: found.ref.name,
          })
        )
      }
      return
    }
    // Без id з обох боків резолвити нема в що; id-missing уже звітовано.
    if (fromId === undefined || target.id === undefined) return
    references.push({
      from: { file, pointer: found.pointer, objectId: fromId },
      to: { kind: target.kind, id: target.id },
      role,
      ...(found.polymorphic === true ? { polymorphic: true as const } : {}),
    })
    return target
  }
  scopeKinds.forEach((kind, index) => {
    if (!("object" in kind.root)) return
    resolveObjectRef(
      PROJECT_FILE,
      kind.id,
      {
        pointer: `/scopeKinds/${index}/root/object`,
        ref: kind.root.object,
      },
      "scopeKind.root"
    )
  })
  // Записи прийняття самореєстрації id не мають, а файл проєкту — не об'єкт:
  // власника-об'єкта в посилання немає (`PROJECT_OWNER`), тож `rename` і
  // промоція його переписують, `delete` цілі блокує, а `explain` показує.
  // Кастомна дія й вимір обсягу — теж посилання, як у гранті ролі
  // (`grant.customAction`, `grant.dimension`): слово словника — ні.
  const accepted = project?.selfSignUpAccepted
  const acceptedTo = (pointer: string, to: ResolvedReference["to"]): void => {
    references.push({
      from: { file: PROJECT_FILE, pointer, objectId: PROJECT_OWNER },
      to,
      role: "selfSignUp.accepted",
    })
  }
  const resolveAccepted = (pointer: string, ref: MetadataRef) => {
    const key = objectKey(ref.kind, ref.name)
    const target = objectsByName.get(key)
    if (target === undefined) {
      if (!brokenNames.has(key)) {
        diagnostics.push(
          diagnostic("reference.unresolved", PROJECT_FILE, pointer, {
            kind: ref.kind,
            name: ref.name,
          })
        )
      }
      return undefined
    }
    if (target.id !== undefined)
      acceptedTo(pointer, { kind: target.kind, id: target.id })
    return target
  }
  accepted?.objects.forEach((entry, index) => {
    resolveAccepted(`/selfSignUpAccepted/objects/${index}/object`, entry.object)
  })
  accepted?.grants.forEach((grant, index) => {
    const at = `/selfSignUpAccepted/grants/${index}`
    const role = resolveAccepted(`${at}/role`, grant.role)
    // Попередження бачить лише ролі рівня «кожен користувач»: прийняття
    // гранту іншої ролі нічого б не приймало, тож це помилка, а не тиша.
    if (
      role !== undefined &&
      (role.kind !== "Role" ||
        (role.data as { assignedOn?: unknown }).assignedOn !== "everyUser")
    ) {
      diagnostics.push(
        diagnostic("project.self-sign-up-role", PROJECT_FILE, `${at}/role`, {
          kind: role.kind,
          name: role.name,
        })
      )
    }
    const object = resolveAccepted(`${at}/object`, grant.object)
    if (object !== undefined) {
      const standard = KIND_REGISTRY[object.kind].actions(object.data)
      const custom = customActionsOf(object)
      grant.actions.forEach((name, i) => {
        if (standard.some((a) => a.name === name)) return
        const id = custom.find((a) => a.name === name)?.id
        if (id !== undefined) {
          acceptedTo(`${at}/actions/${i}`, { kind: "Element", id })
          return
        }
        diagnostics.push(
          diagnostic(
            "rights.action-unknown",
            PROJECT_FILE,
            `${at}/actions/${i}`,
            {
              action: name,
              object: object.name,
            }
          )
        )
      })
    }
    if (typeof grant.extent === "object") {
      const id = projectElements
        .get("accessDimensions")
        ?.get(grant.extent.dimension)?.id
      if (id !== undefined) {
        acceptedTo(`${at}/extent/dimension`, { kind: "Element", id })
      } else {
        diagnostics.push(
          diagnostic(
            "rights.dimension-unknown",
            PROJECT_FILE,
            `${at}/extent/dimension`,
            { dimension: grant.extent.dimension }
          )
        )
      }
    }
  })
  dimensions.forEach((dimension, index) => {
    resolveDimension(
      dimension,
      `/accessDimensions/${index}`,
      resolveObjectRef,
      style,
      references
    )
  })
  resolveSources(
    project,
    scopeKindsByName,
    resolveObjectRef,
    style,
    references,
    diagnostics
  )
  for (const object of objects) {
    for (const found of KIND_REGISTRY[object.kind].projectReferences?.(
      object.data
    ) ?? []) {
      const element = projectElements.get(found.collection)?.get(found.name)
      // Невідоме ім'я звітує правило поля (`rights.dimension-unknown`).
      if (element?.id === undefined || object.id === undefined) continue
      references.push({
        from: {
          file: object.file,
          pointer: found.pointer,
          objectId: object.id,
        },
        to: {
          kind: found.collection === "scopeKinds" ? "ScopeKind" : "Element",
          id: element.id,
        },
        role: found.role,
      })
    }
    for (const found of KIND_REGISTRY[object.kind].references(object.data)) {
      const target = resolveObjectRef(object.file, object.id, found, found.role)
      if (target !== undefined) {
        resolveEnumDefault(
          object,
          found.pointer,
          found.role,
          target,
          references
        )
      }
    }
    const scopeKind = scopeOf.get(object)
    if (scopeKind?.id !== undefined && object.id !== undefined) {
      references.push({
        from: { file: object.file, pointer: "/scope", objectId: object.id },
        to: { kind: "ScopeKind", id: scopeKind.id },
        role: "object.scope",
      })
    }
    resolveElementReferences(
      object,
      objectsByName,
      scopeOf,
      style,
      targets,
      references,
      diagnostics
    )
    if (KIND_REGISTRY[object.kind].presentation === true) {
      for (const duplicate of presentationDuplicateElements(object.data)) {
        diagnostics.push(
          diagnostic("form.element-duplicate", object.file, duplicate.pointer, {
            element: duplicate.element,
            attribute: duplicate.attribute,
            first: duplicate.first,
            at: duplicate.pointer,
          })
        )
      }
    }
    checkDimensionTypes(object, diagnostics)
    checkResources(object, diagnostics)
    checkUniqueFields(object, diagnostics)
    checkDataColumns(
      object,
      project !== undefined && scopeKinds.length === 0,
      diagnostics
    )
    resolveMembershipUser(object, references)
    resolveCustomActionRequires(object, references)
    resolveCustomActionReferences(object, objectsByName, references)
    if (style !== undefined) {
      checkMeasureNames(object, style, diagnostics)
      resolveMovements(object, objectsByName, style, references, diagnostics)
      resolveIndexAttributes(object, style, references)
      resolveSearchFields(object, style, references)
      resolveWhenChanged(object, objectsByName, style, references)
    }
    resolveMovementBlocks(object, objects, brokenNames, references, diagnostics)
  }
  references.sort(
    (a, b) =>
      compareStrings(a.from.file, b.from.file) ||
      compareStrings(a.from.pointer, b.from.pointer) ||
      (a.line ?? 0) - (b.line ?? 0)
  )

  return { references, diagnostics }
}

type ObjectRefResolver = (
  file: string,
  fromId: string | undefined,
  found: { pointer: string; ref: { kind: string; name: string } },
  role: ReferenceRole
) => ParsedObject | undefined

/**
 * Посилання виміру доступу: довідник значень, об'єкт зв'язку й поля зв'язку.
 * Власник — сам вимір: перейменування цілі чи поля бачить індекс. Поле, якого
 * в об'єкта зв'язку немає, звітує правило виміру (`rights.dimension-relation`).
 */
function resolveDimension(
  dimension: AccessDimension,
  pointer: string,
  resolveObjectRef: ObjectRefResolver,
  style: AttributeCase | undefined,
  references: ResolvedReference[]
) {
  resolveObjectRef(
    PROJECT_FILE,
    dimension.id,
    { pointer: `${pointer}/target`, ref: dimension.target },
    "dimension.target"
  )
  if (!("relation" in dimension.values)) return
  const { relation } = dimension.values
  const at = `${pointer}/values/relation`
  const object = resolveObjectRef(
    PROJECT_FILE,
    dimension.id,
    { pointer: `${at}/object`, ref: relation.object },
    "dimension.relationObject"
  )
  if (object === undefined || dimension.id === undefined) return
  if (KIND_REGISTRY[object.kind].materializes !== "table") return
  const table = columnTable(object, style)
  for (const field of ["subject", "value"] as const) {
    const id = table?.get(relation[field])
    if (id === undefined) continue
    references.push({
      from: {
        file: PROJECT_FILE,
        pointer: `${at}/${field}`,
        objectId: dimension.id,
      },
      to: { kind: "Element", id },
      role: "dimension.relationField",
    })
  }
}

/**
 * Посилання прийнятих джерел (`docs/architecture/rights.md` «Джерела членства й
 * призначень»): таблиця, вид скоупу, контейнер рівня, колонки, колонки умов
 * `where` і таблиця ролей з її колонками. Власник — саме джерело, як у виміру:
 * перейменування таблиці, колонки чи виду бачить індекс і переписує мапінг.
 * Невідома колонка прийнятої таблиці — помилка опису джерела тут, як і будь-яке
 * ім'я колонки, що називає опис таблиці; ціль не `CustomTable` і невідомий вид
 * звітують правила джерела стадії 4.
 */
function resolveSources(
  project: Project | undefined,
  scopeKindsByName: ReadonlyMap<string, ScopeKind>,
  resolveObjectRef: ObjectRefResolver,
  style: AttributeCase | undefined,
  references: ResolvedReference[],
  diagnostics: Diagnostic[]
) {
  const scopeKind = (
    sourceId: string | undefined,
    pointer: string,
    name: string
  ) => {
    const kind = scopeKindsByName.get(name)
    if (sourceId === undefined || kind?.id === undefined) return
    references.push({
      from: { file: PROJECT_FILE, pointer, objectId: sourceId },
      to: { kind: "ScopeKind", id: kind.id },
      role: "source.scopeKind",
    })
  }
  // Таблиця за посиланням і колонки над нею: пари «вказівник → логічне ім'я
  // колонки». Той самий шлях резолвить таблицю-джерело й таблицю ролей
  // (`docs/architecture/rights.md` «Джерела членства й призначень»), колонки
  // `columns`, умов `where` і ключа ролі.
  const table = (
    sourceId: string | undefined,
    found: { pointer: string; ref: { kind: string; name: string } },
    role: "source.table" | "source.roleTable",
    columns: readonly (readonly [string, string | null | undefined])[]
  ) => {
    const target = resolveObjectRef(PROJECT_FILE, sourceId, found, role)
    if (target === undefined || !KIND_REGISTRY[target.kind].declared) return
    const byName = columnTable(target, style)
    if (byName === undefined) return
    for (const [pointer, name] of columns) {
      if (name === undefined || name === null) continue
      if (!byName.has(name)) {
        diagnostics.push(
          diagnostic("customTable.column-unknown", PROJECT_FILE, pointer, {
            column: name,
            table: target.name,
          })
        )
        continue
      }
      const id = byName.get(name)
      if (id === undefined || sourceId === undefined) continue
      references.push({
        from: { file: PROJECT_FILE, pointer, objectId: sourceId },
        to: { kind: "Element", id },
        role: "source.column",
      })
    }
  }
  // Колонки `columns` за полями та колонки кон'юнктів `where`.
  const fields = (
    at: string,
    columns: Record<string, string | null | undefined>
  ) =>
    Object.entries(columns).map(
      ([field, name]) => [`${at}/columns/${field}`, name] as const
    )
  const conditions = (at: string, where: readonly { column: string }[]) =>
    where.map(({ column }, j) => [`${at}/where/${j}/column`, column] as const)
  ;(project?.membershipSources ?? []).forEach((source, index) => {
    const at = `/membershipSources/${index}`
    scopeKind(source.id, `${at}/scopeKind`, source.scopeKind)
    const { scope, user, active } = source.columns
    table(
      source.id,
      { pointer: `${at}/table`, ref: source.table },
      "source.table",
      [...fields(at, { scope, user, active }), ...conditions(at, source.where)]
    )
  })
  ;(project?.assignmentSources ?? []).forEach((source, index) => {
    const at = `/assignmentSources/${index}`
    const level = source.assignedOn
    if (level !== "global" && "scopeKind" in level) {
      scopeKind(source.id, `${at}/assignedOn/scopeKind`, level.scopeKind)
    }
    if (level !== "global" && "container" in level) {
      resolveObjectRef(
        PROJECT_FILE,
        source.id,
        { pointer: `${at}/assignedOn/container`, ref: level.container },
        "source.container"
      )
    }
    const { member, role, scope, container, active } = source.columns
    table(
      source.id,
      { pointer: `${at}/table`, ref: source.table },
      "source.table",
      [
        ...fields(at, { member, scope, container, active }),
        typeof role === "string"
          ? [`${at}/columns/role`, role]
          : [`${at}/columns/role/column`, role.column],
        ...conditions(at, source.where),
      ]
    )
    if (typeof role === "string") return
    // Ключ і умова ролі — колонки таблиці ролей, не таблиці-джерела.
    const roleAt = `${at}/columns/role`
    table(
      source.id,
      { pointer: `${roleAt}/references`, ref: role.references },
      "source.roleTable",
      [[`${roleAt}/key`, role.key], ...conditions(roleAt, role.where)]
    )
  })
}

/** Роль типового значення за роллю одиночного `Ref`, що його несе. */
const ENUM_DEFAULT_ROLES: Partial<Record<ReferenceRole, ReferenceRole>> = {
  "attribute.ref": "attribute.enumDefault",
  "constant.ref": "constant.enumDefault",
  "component.parameterRef": "component.parameterEnumDefault",
}

/**
 * `defaultValue` одиночного `Ref` на перерахування — логічне ім'я значення
 * (спека §5), тобто посилання за іменем: воно йде в індекс, щоб каскад
 * перейменування значення його бачив, а стадія 4 не звіряла ім'я вдруге.
 * Невідоме значення тут не звітується: відсутність запису діагностує стадія 4
 * (`reference.default-unknown-value`) поряд з іншими правилами типового значення.
 */
function resolveEnumDefault(
  object: ParsedObject,
  refPointer: string,
  refRole: ReferenceRole,
  target: ParsedObject,
  references: ResolvedReference[]
) {
  const role = ENUM_DEFAULT_ROLES[refRole]
  if (role === undefined || !KIND_REGISTRY[target.kind].valueElements) return
  if (object.id === undefined) return
  const pointer = `${refPointer.replace(/\/ref$/, "")}/defaultValue`
  const value = valueAt(object.data, pointer)
  if (typeof value !== "string") return
  const { values } = target.data as { values: Element[] }
  const found = values.find((v) => v.name === value)
  if (typeof found?.id !== "string") return
  references.push({
    from: { file: object.file, pointer, objectId: object.id },
    to: { kind: "Element", id: found.id },
    role,
  })
}

/** Поле — з реєстру видів, тож схема виду гарантує масив (з типовим `[]`). */
function elementsAt(data: Element, field: string, base = ""): NamedElement[] {
  return (data[field] as Element[]).map((element, index) => ({
    pointer: `${base}/${field}/${index}`,
    element,
    column: true,
  }))
}

/**
 * Простори імен об'єкта. Які поля несуть елементи, каже реєстр видів:
 * елементи всіх колонкових полів виду однаково стають колонками, тож і
 * правила для них спільні, а спільний простір імен вони ділять із ТЧ
 * (спека П2 §8.2).
 */
function namespacesOf(
  object: ParsedObject,
  style: AttributeCase | undefined
): Namespace[] {
  const def = KIND_REGISTRY[object.kind]
  const data = object.data as Element
  const namespaces: Namespace[] = []

  const columns = def.columnFields.flatMap((field) => elementsAt(data, field))
  // Таблична частина — окрема таблиця, а не колонка основної. ТЧ з файлу
  // тут; стандартна ТЧ не є елементом файлу — її резолвить таблиця імен подання
  // з `reservedSections` (синтетичний id).
  const sections = (
    def.tabularSectionColumns === undefined
      ? []
      : elementsAt(data, "tabularSections")
  ).map((section) => ({ ...section, column: false }))
  // Кастомні дії ділять простір імен із реквізитами й ТЧ: адресація
  // елемента за іменем бере першу колекцію зі збігом. Ім'я — camelCase, як
  // слова словника дій, незалежно від стилю проєкту.
  const actions = (def.idElementFields ?? [])
    .flatMap((field) => elementsAt(data, field))
    .map((action) => ({
      ...action,
      column: false,
      unlabelled: true as const,
      style: "camelCase" as const,
    }))
  namespaces.push({
    scope: `${object.kind} ${object.name}`,
    styled: true,
    reserved: style === undefined ? [] : def.standardColumns(data, undefined),
    reservedSections: def.standardTabularSections?.(data) ?? [],
    // За видом, а не за наявністю ТЧ: інакше перша додана ТЧ зламала б
    // наявний реквізит.
    ...(def.tabularSectionColumns === undefined
      ? {}
      : { sectionsKey: SECTIONS_KEY }),
    elements: [...columns, ...sections, ...actions],
  })

  const sectionColumns =
    style === undefined ? [] : (def.tabularSectionColumns?.(data) ?? [])
  for (const section of sections) {
    namespaces.push({
      scope: `tabular section ${String(section.element.name)}`,
      styled: true,
      reserved: sectionColumns,
      elements: elementsAt(section.element, "attributes", section.pointer),
      section: section.element,
    })
  }

  // Іменовані елементи без колонок (предвизначені елементи довідника): ім'я —
  // PascalCase за схемою, як у значення перерахування, тож стиль до нього не
  // застосовний; `id` глобальний, мітка `physicalName` обов'язкова й
  // унікальна в межах довідника — вона ключ засіву й пошуку (спека П2 §5).
  for (const field of def.namedElementFields ?? []) {
    namespaces.push({
      scope: `${object.kind} ${object.name} predefined items`,
      styled: false,
      reserved: [],
      elements: elementsAt(data, field).map((named) => ({
        ...named,
        column: false,
      })),
      uniqueLabels: true,
    })
  }

  // Значення перерахування — PascalCase за схемою, тож стиль до них не застосовний.
  if (def.valueElements) {
    namespaces.push({
      scope: `${object.kind} ${object.name} values`,
      styled: false,
      reserved: [],
      elements: elementsAt(data, "values"),
      // Мітка — значення в `CHECK (… IN (…))` і в даних: дві однакові
      // зробили б значення нерозрізненними.
      uniqueLabels: true,
    })
  }
  return namespaces
}

/**
 * Колонки, які опис об'єкта називає логічним іменем (ключі, індекси й FK
 * прийнятої таблиці, `scopeColumn`), резолвляться тут в id елемента: стадії
 * 3–4 читають індекс, а не ім'я вдруге, а перейменування колонки чи реквізиту
 * цілі бачить каскад. Колонку чужого об'єкта шукаємо лише в таблиці: ціль без
 * таблиці звітує стадія 4 (`reference.not-referenceable`), а невідома ціль —
 * `reference.unresolved`. Посилання на елемент моделі (`model`: подання,
 * ключ запиту читання) читають таблицю імен моделі (`modelNames`), фізичні
 * ролі — таблицю колонок (`columnTable`) до #906. Елемент названих колекцій
 * (`among`) таблиці власника не потребує.
 */
function resolveElementReferences(
  object: ParsedObject,
  objectsByName: ReadonlyMap<string, ParsedObject>,
  scopeOf: ReadonlyMap<ParsedObject, ScopeKind>,
  style: AttributeCase | undefined,
  targets: StandardRefTargets,
  references: ResolvedReference[],
  diagnostics: Diagnostic[]
) {
  const found = KIND_REGISTRY[object.kind].elementReferences?.(object.data)
  if (found === undefined) return
  const tables = new Map<
    ParsedObject,
    Map<string, string | undefined> | undefined
  >()
  const tableOf = (target: ParsedObject) => {
    if (!tables.has(target)) tables.set(target, columnTable(target, style))
    return tables.get(target)
  }
  // Дії цілі — раз на ціль, як і таблиці: команд і дій схема не обмежує.
  const actions = new Map<ParsedObject, Map<string, string | undefined>>()
  const actionsOf = (target: ParsedObject) => {
    let cached = actions.get(target)
    if (cached === undefined) {
      cached = actionNames(target)
      actions.set(target, cached)
    }
    return cached
  }
  const models = new Map<ParsedObject, ModelNames | undefined>()
  const modelOf = (target: ParsedObject) => {
    if (!models.has(target)) {
      models.set(target, modelNames(target, style, targets))
    }
    return models.get(target)
  }
  for (const {
    pointer,
    name,
    owner,
    role,
    section,
    of,
    required,
    model,
    among,
    span,
    through,
  } of found) {
    const named =
      owner === undefined
        ? object
        : owner === "users"
          ? usersCatalogOf([...objectsByName.values()])
          : objectsByName.get(objectKey(owner.kind, owner.name))
    const target = (through ?? []).reduce<ParsedObject | undefined>(
      (from, step) => {
        const ref = from && modelOf(from)?.refs.get(step)
        return ref && objectsByName.get(objectKey(ref.kind, ref.name))
      },
      named
    )
    if (
      target === undefined ||
      (among === undefined &&
        KIND_REGISTRY[target.kind].materializes !== "table")
    ) {
      continue
    }
    const resolve = (to: ResolvedReference["to"]) => {
      if (object.id === undefined) return
      references.push({
        from: { file: object.file, pointer, objectId: object.id },
        to,
        role,
        ...(span === undefined
          ? {}
          : { span: { start: span.start, end: span.end } }),
      })
    }
    if (among !== undefined) {
      const elements = collectionNames(target, among.collections)
      if (elements === undefined) continue
      if (elements.has(name)) {
        const id = elements.get(name)
        if (id !== undefined) resolve({ kind: "Element", id })
        continue
      }
      const { scope } = target.data as { scope?: string }
      const carrier =
        among.scopeCarrier !== undefined && scope !== NO_SCOPE
          ? scope
          : undefined
      if (carrier === name && among.scopeCarrier === "refused") {
        diagnostics.push(
          diagnostic("report.path-length", object.file, pointer, {
            name,
            reason: "carrier",
          })
        )
        continue
      }
      if (carrier === name) {
        const id = scopeOf.get(target)?.id
        // Вид, якого немає в проєкті, звітує оголошення скоупу цілі.
        if (id !== undefined) resolve({ kind: "ScopeKind", id })
        continue
      }
      if (among.standard?.includes(name) === true) {
        const { id } = target
        if (id !== undefined) {
          resolve({
            kind: "Element",
            id: standardElementId(id, { logicalName: name }),
          })
        }
        continue
      }
      const declaredIn = elementCollections(target).find((collection) =>
        elementsAt(target.data as Element, collection).some(
          ({ element }) => element.name === name
        )
      )
      const known = [
        ...elements.keys(),
        ...(carrier === undefined || among.scopeCarrier === "refused"
          ? []
          : [carrier]),
        ...(among.standard ?? []),
      ]
      diagnostics.push(
        diagnostic(among.unknown, object.file, pointer, {
          name,
          owner: `${target.kind} ${target.name}`,
          expected: among.collections.join(", "),
          ...(known.length === 0 ? {} : { known: known.join(", ") }),
          ...(declaredIn === undefined ? {} : { declaredIn }),
          ...(among.scopeCarrier === "refused" ? { step: "dimension" } : {}),
          ...(span === undefined ? {} : { offset: span.start }),
        })
      )
      continue
    }
    // Ціль-вид FK називає ключем, а не колонками (`docs/architecture/rights.md`
    // «Обсяг: власність, контейнер, вимір»): колонки на ній — помилка форми
    // стадії 4 (`customTable.fk-target-not-key`), а не невідома колонка, тож
    // імена тут не резолвляться.
    if (
      role === "customTable.foreignKeyTarget" &&
      !KIND_REGISTRY[target.kind].declared
    ) {
      continue
    }
    const names = model === true ? modelOf(target) : undefined
    // Колонки стандартної ТЧ не адресуються (спека UI-1 §5.1): її id
    // синтетичний, а id колонки від нього мав би два роздільники.
    // Шлях `whenChanged` судить правило подій своїм кодом.
    if (
      role !== "events.whenChanged" &&
      section !== undefined &&
      names?.standardSections.has(section)
    ) {
      diagnostics.push(
        diagnostic("form.standard-section-column", object.file, pointer, {
          section,
          name,
        })
      )
      continue
    }
    const table =
      model === true
        ? of === "tabularSection"
          ? names?.sections
          : section === undefined
            ? names?.fields
            : names?.rows.get(section)
        : of === "customAction"
          ? actionsOf(target)
          : tableOf(target)
    if (table === undefined) continue
    if (!table.has(name)) {
      if (required === true && of === "customAction") {
        diagnostics.push(
          diagnostic("interface.command-action-unknown", object.file, pointer, {
            name,
            kind: target.kind,
            object: target.name,
            actions: [...table.keys()].join(", "),
            ...standardReplacement(target, name),
          })
        )
        continue
      }
      if (required === "report.field-unknown") {
        diagnostics.push(
          diagnostic(required, object.file, pointer, {
            name,
            owner: `${target.kind} ${target.name}`,
            step: "attribute",
            known: [...table.keys()].join(", "),
          })
        )
        continue
      }
      if (required === true) {
        diagnostics.push(
          diagnostic("reference.unresolved", object.file, pointer, {
            kind:
              of === "tabularSection"
                ? `Tabular section of ${target.kind} ${target.name}`
                : section === undefined
                  ? `Attribute of ${target.kind} ${target.name}`
                  : `Column of tabular section ${section} of ${target.kind} ${target.name}`,
            name,
          })
        )
        continue
      }
      // Решта імен дій (`requires`) — слово словника виду чи помилка імені:
      // звітує перевірка інтерфейсу (`interface/checks.ts`), а не колонка
      // прийнятої таблиці.
      if (of === "customAction") continue
      // Прийнята таблиця описує фізику сама, тож невідома колонка — її
      // помилка тут; в інших видів ім'я звітує правило поля (`rights.*`).
      if (!KIND_REGISTRY[object.kind].declared) continue
      const derived = derivedIndexKey(object, style, pointer, name)
      if (derived !== undefined) {
        diagnostics.push(derived)
        continue
      }
      diagnostics.push(
        diagnostic("customTable.column-unknown", object.file, pointer, {
          column: name,
          table: target.name,
        })
      )
      continue
    }
    const id = table.get(name)
    if (id !== undefined) resolve({ kind: "Element", id })
  }
}

/** Колекції іменованих елементів виду: колонкові й елементи з самим `id`. */
function elementCollections(object: ParsedObject): readonly string[] {
  const def = KIND_REGISTRY[object.kind]
  return [...def.columnFields, ...(def.idElementFields ?? [])]
}

/**
 * Імена елементів названих колекцій об'єкта → id; `undefined` — вид такої
 * колекції не має.
 */
function collectionNames(
  object: ParsedObject,
  collections: readonly string[]
): Map<string, string | undefined> | undefined {
  const own = elementCollections(object)
  if (!collections.every((collection) => own.includes(collection))) {
    return undefined
  }
  return new Map(
    collections.flatMap((collection) =>
      elementsAt(object.data as Element, collection).map(
        ({ element }) =>
          [
            String(element.name),
            typeof element.id === "string" ? element.id : undefined,
          ] as const
      )
    )
  )
}

/** Імена елементів моделі об'єкта за роллю в поданні → id елемента. */
interface ModelNames {
  /** Поля шапки: реквізити й стандартні колонки, поліморфні теж. */
  fields: Map<string, string | undefined>
  /** Єдина ціль поля шапки; поля без посилання чи з кількома видами цілі немає. */
  refs: Map<string, MetadataRef>
  /** ТЧ з файлу й стандартні ТЧ. */
  sections: Map<string, string | undefined>
  standardSections: Set<string>
  /** Колонки рядка ТЧ з файлу за іменем ТЧ. */
  rows: Map<string, Map<string, string | undefined>>
}

/**
 * Таблиця імен елементів моделі — над тими самими просторами імен, що й
 * перевірка імен (`namespacesOf`), а не над власним переліком: що є ім'ям
 * елемента, вирішує один власник. Id — як у моделі: оголошений
 * елемент — свій UUID; стандартний, поліморфна пара й стандартна ТЧ —
 * синтетичний id від об'єкта (`elementColumns`, `objectEntity`); стандартна
 * колонка рядка ТЧ з файлу — від id ТЧ. Дії імені поля чи ТЧ не дають, а
 * стандартна колонка без поля сутності (без цілі, ключ-одинак) — теж.
 * Без стилю проєкту логічні імена стандартних елементів невідомі — таблиці
 * немає, а про проєкт звітує стадія 1.
 */
function modelNames(
  object: ParsedObject,
  style: AttributeCase | undefined,
  targets: StandardRefTargets
): ModelNames | undefined {
  const def = KIND_REGISTRY[object.kind]
  const data = object.data as Element
  if (
    style === undefined &&
    (def.standardColumns(data, undefined).length > 0 ||
      (def.standardTabularSections?.(data) ?? []).length > 0 ||
      (def.tabularSectionColumns?.(data) ?? []).length > 0)
  ) {
    return undefined
  }
  const idOf = (element: Element) =>
    typeof element.id === "string" ? element.id : undefined
  const synthetic = (
    ownerId: string | undefined,
    element: { logicalName: string }
  ) => (ownerId === undefined ? undefined : standardElementId(ownerId, element))
  // Стандартна колонка — елемент моделі, лише коли стає полем сутності: як у
  // стадії 3 (`materializedStandardColumns`) і без службового ключа-одинака,
  // якого сутність не показує (`entityFields`).
  const elementsOf = (columns: readonly StandardColumnDef[]) =>
    materializedStandardColumns(columns, data, targets).filter(
      (column) => column.singleton !== true
    )
  const names: ModelNames = {
    fields: new Map(),
    refs: new Map(),
    sections: new Map(),
    standardSections: new Set(),
    rows: new Map(),
  }
  const [main, ...rest] = namespacesOf(object, style)
  if (main === undefined) return names
  if (style !== undefined) {
    for (const column of elementsOf(main.reserved)) {
      const name = standardLogicalName(column, style)
      names.fields.set(name, synthetic(object.id, column))
      const [ref, ...more] =
        column.ref === "self"
          ? [{ kind: object.kind, name: object.name }]
          : column.ref === undefined
            ? []
            : standardTargetRefs(column, data, targets)
      if (ref !== undefined && more.length === 0) names.refs.set(name, ref)
    }
    for (const section of main.reservedSections ?? []) {
      const name = standardLogicalName(section, style)
      names.sections.set(name, synthetic(object.id, section))
      names.standardSections.add(name)
    }
  }
  for (const named of main.elements) {
    if (named.unlabelled) continue
    const target = named.column ? names.fields : names.sections
    target.set(String(named.element.name), idOf(named.element))
    const { ref } = named.element as { ref?: MetadataRef }
    if (named.column && ref !== undefined)
      names.refs.set(String(named.element.name), ref)
  }
  for (const namespace of rest) {
    if (namespace.section === undefined) continue
    const sectionId = idOf(namespace.section)
    const row = new Map<string, string | undefined>()
    if (style !== undefined) {
      for (const column of elementsOf(namespace.reserved)) {
        row.set(
          standardLogicalName(column, style),
          synthetic(sectionId, column)
        )
      }
    }
    for (const named of namespace.elements) {
      row.set(String(named.element.name), idOf(named.element))
    }
    names.rows.set(String(namespace.section.name), row)
  }
  return names
}

/**
 * Що радити, коли `action` називає стандартну дію виду: заміну на `standard`,
 * а для дії без команди (`read`) — прибрати запис: `standard` такої команди не
 * знайшов би, а кастомну дію з цим іменем відхиляють права.
 */
function standardReplacement(
  object: ParsedObject,
  name: string
): { replacement?: "one-way" | "two-way" | "none" } {
  const standard = KIND_REGISTRY[object.kind]
    .actions(object.data)
    .some((action) => action.name === name)
  if (!standard) return {}
  const isCommand = OBJECT_OPERATIONS.filter(isStandardCommandOperation).some(
    (operation) => operation === name
  )
  if (!isCommand) return { replacement: "none" }
  return { replacement: TWO_WAY_ACTIONS.has(name) ? "two-way" : "one-way" }
}

/** Кастомні дії об'єкта за іменем — тим самим читачем, що й права. */
function actionNames(object: ParsedObject): Map<string, string | undefined> {
  return new Map(
    customActionsOf(object).map((action) => [
      action.name,
      typeof action.id === "string" ? action.id : undefined,
    ])
  )
}

/**
 * Колонка власного індексу (ключ чи `include`) або UNIQUE-обмеження
 * прийнятої таблиці на похідній колонці її поля пошуку (прийняте з бази):
 * колонку виводить платформа, тож опис її не має, але це не невідома
 * колонка, а стан прийнятої бази — помилка класу ремонту (спека декларацій
 * функцій §5.1). Ключ ремонту — схема й ім'я індексу чи обмеження: обидва
 * унікальні в схемі.
 */
function derivedIndexKey(
  object: ParsedObject,
  style: AttributeCase | undefined,
  pointer: string,
  name: string
): Diagnostic | undefined {
  const at =
    /^\/indexes\/(\d+)\/(?:keys\/\d+\/column|include\/\d+)$/.exec(pointer) ??
    /^\/uniques\/(\d+)\/columns\/\d+$/.exec(pointer)
  if (at === null || style === undefined) return undefined
  const list = pointer.startsWith("/indexes/") ? "indexes" : "uniques"
  const derived = derivedSearchColumn(object, style, name)
  if (derived === undefined) return undefined
  const data = object.data as {
    schema?: string
  } & Record<"indexes" | "uniques", { name?: string }[]>
  return diagnostic("customTable.index-derived-column", object.file, pointer, {
    schema: data.schema ?? "",
    name: data[list][Number(at[1])]?.name ?? `${object.name}#${list}/${at[1]}`,
    table: object.name,
    column: name,
    field: derived.field,
  })
}

/**
 * Колонки таблиці об'єкта за логічним іменем → id елемента: стандартні
 * колонки виду (синтетичний id, як у виразах конструктора) і елементи
 * колонкових полів. Поліморфна пара однієї колонки не має, тож її назвати не
 * можна. Елемент без id лишається в таблиці (`undefined`): відсутній id уже
 * звітовано, і ім'я не має ставати ще й невідомою колонкою. Без стилю проєкту
 * логічні імена стандартних колонок невідомі — таблиці немає, а про проєкт
 * звітує стадія 1.
 */
function columnTable(
  object: ParsedObject,
  style: AttributeCase | undefined
): Map<string, string | undefined> | undefined {
  const def = KIND_REGISTRY[object.kind]
  const data = object.data as Element
  const standard = def
    .standardColumns(data, undefined)
    .filter((column) => column.polymorphic === undefined)
  if (style === undefined && standard.length > 0) return undefined
  const table = new Map<string, string | undefined>(
    style === undefined ? [] : nameTable(object.id ?? "", [], standard, style)
  )
  for (const field of def.columnFields) {
    for (const element of (data[field] as Element[] | undefined) ?? []) {
      table.set(
        String(element.name),
        typeof element.id === "string" ? element.id : undefined
      )
    }
  }
  return table
}

/**
 * Вимір регістра з похідними таблицями не має типу `Json` (і масиву `Json`,
 * `docs/architecture/registers.md` «Таблиці й правила компілятора»): `jsonb`
 * під `UNIQUE` зливає `1.0` і `1.00`, а нормалізації `jsonb` для коду ключа
 * немає. Регістр — за реєстром видів.
 */
function checkDimensionTypes(object: ParsedObject, diagnostics: Diagnostic[]) {
  const keys = KIND_REGISTRY[object.kind].registerKeys?.(object.data)
  if (keys === undefined || keys.turnoversMonth === undefined) return
  const { dimensions } = object.data as {
    dimensions?: { name: string; type: string }[]
  }
  ;(dimensions ?? []).forEach((dimension, index) => {
    if (dimension.type !== "Json") return
    diagnostics.push(
      diagnostic(
        "register.dimension-json",
        object.file,
        `/dimensions/${index}/type`,
        { name: dimension.name }
      )
    )
  })
}

/**
 * Регістр накопичення без ресурсу не має сенсу (регістри «Таблиці й правила компілятора», як у
 * 1С): підсумовувати нічого, а генератор підсумків дав би порожні `SET`,
 * `HAVING` і `CASE`. Регістр накопичення — за реєстром видів (ресурси
 * додаються), не за ім'ям виду.
 */
function checkResources(object: ParsedObject, diagnostics: Diagnostic[]) {
  const keys = KIND_REGISTRY[object.kind].registerKeys?.(object.data)
  if (keys?.additiveResources !== true) return
  const { name, resources } = object.data as {
    name: string
    resources?: unknown[]
  }
  if ((resources ?? []).length > 0) return
  diagnostics.push(
    diagnostic("register.no-resources", object.file, "/resources", { name })
  )
}

/**
 * Поле незалежного регістра не буває `unique`: `append` пише `ON CONFLICT DO
 * NOTHING` без цілі конфлікту, бо ціль вимагала б права читання, тож Postgres
 * мовчки пропустив би запис і за чужою унікальністю. Ознака — форма ядра.
 */
function checkUniqueFields(object: ParsedObject, diagnostics: Diagnostic[]) {
  const def = KIND_REGISTRY[object.kind]
  if (def.commandKernel?.(object.data) !== "recordSet") return
  const data = object.data as Record<string, unknown>
  for (const field of def.columnFields) {
    const elements = (data[field] ?? []) as {
      name: string
      unique?: boolean | "ignoreCase"
    }[]
    elements.forEach((element, index) => {
      if (element.unique === undefined || element.unique === false) return
      diagnostics.push(
        diagnostic(
          "register.field-unique",
          object.file,
          toPointer([field, index, "unique"]),
          { name: element.name, register: object.name }
        )
      )
    })
  }
}

/**
 * Регістр без жодної колонки даних. Запис незалежного не має жодного поля, тож
 * читання його рядка порожнє й падає разом із сусідами пакета. Запис, який
 * переписує оболонка за реєстратором, дає рух: носія скоупу й колонок оболонки
 * він не повертає, тож обгортка рухів лишилась би без колонок
 * (`movementResultColumns`).
 *
 * Носія скоупу незалежного регістра немає лише тоді, коли скоуп вирішено:
 * пропущене чи невідоме оголошення вже звітує свою діагностику, і друга на той
 * самий регістр збивала б із причини.
 */
function checkDataColumns(
  object: ParsedObject,
  withoutScopeKinds: boolean,
  diagnostics: Diagnostic[]
) {
  const def = KIND_REGISTRY[object.kind]
  const keys = def.registerKeys?.(object.data)
  if (keys === undefined) return
  const data = object.data as Record<string, unknown>
  const unscoped =
    data.scope === NO_SCOPE || (data.scope === undefined && withoutScopeKinds)
  if (keys.movementsPrimaryKey === "none" && !unscoped) return
  if (def.standardColumns(object.data, undefined).some(isMovementColumn)) return
  if (def.columnFields.some((f) => ((data[f] ?? []) as unknown[]).length > 0))
    return
  diagnostics.push(
    diagnostic("register.no-fields", object.file, "", { name: object.name })
  )
}

/**
 * Похідне ім'я колонки віртуальної таблиці — міри `balanceAndTurnovers`
 * (`<ресурс><Міра>`, регістри «Каталог рантайму») чи моменту реєстратора
 * `turnoversByPeriod` — не збігається з іменем іншого поля регістра чи
 * стандартного реквізиту: два поля результату з одним іменем клієнт прочитав би
 * як одне, тож збіг — помилка, а не затінення. Момент має ще й стале фізичне
 * ім'я: такий вимір чи ресурс дав би функції дві колонки з одним іменем.
 * Віртуальна таблиця — за реєстром видів.
 */
function checkMeasureNames(
  object: ParsedObject,
  style: AttributeCase,
  diagnostics: Diagnostic[]
) {
  const def = KIND_REGISTRY[object.kind]
  const tables = def.registerKeys?.(object.data).virtualTables ?? []
  if (tables.includes("turnoversByPeriod"))
    checkRecorderMoment(object, style, diagnostics)
  if (!tables.includes("balanceAndTurnovers")) return
  const data = object.data as Record<string, unknown> & { scope?: unknown }
  // Поля результату: носій скоупу (ім'я виду), стандартні реквізити й
  // елементи колонок регістра.
  const taken = new Set<string>([
    ...def
      .standardColumns(object.data, undefined)
      .map((column) => standardLogicalName(column, style)),
    ...(typeof data.scope === "string" ? [data.scope] : []),
  ])
  for (const field of def.columnFields) {
    for (const element of (data[field] ?? []) as { name: string }[]) {
      taken.add(element.name)
    }
  }
  ;((data.resources ?? []) as { name: string }[]).forEach((resource, index) => {
    for (const measure of MEASURES) {
      const derived = measureLogicalName(resource.name, measure, style)
      if (!taken.has(derived)) continue
      diagnostics.push(
        diagnostic(
          "register.measure-name-clash",
          object.file,
          `/resources/${index}/name`,
          { name: resource.name, measure: derived }
        )
      )
    }
  })
}

/**
 * Див. {@link checkMeasureNames}: вимір чи ресурс з іменем моменту реєстратора.
 * Реквізит регістра в таблицю не входить, тож його ім'я вільне.
 */
function checkRecorderMoment(
  object: ParsedObject,
  style: AttributeCase,
  diagnostics: Diagnostic[]
) {
  const moment = recorderMomentColumn()
  const measure = standardLogicalName(moment, style)
  const data = object.data as Record<string, unknown>
  for (const field of ["dimensions", "resources"]) {
    const elements = (data[field] ?? []) as {
      name: string
      physicalName?: string
    }[]
    elements.forEach((element, index) => {
      const logical = element.name === measure
      if (!logical && element.physicalName !== moment.physicalName) return
      diagnostics.push(
        diagnostic(
          "register.measure-name-clash",
          object.file,
          `/${field}/${index}/${logical ? "name" : "physicalName"}`,
          {
            name: element.name,
            measure: logical ? measure : moment.physicalName,
          }
        )
      )
    })
  }
}

/** Елемент усередині об'єкта, на який можна послатися у виразі за іменем. */
type NameTable = Map<string, string>

/**
 * Імена, доступні у виразі: власні елементи (за їх UUID) і стандартні
 * реквізити (за логічним іменем у стилі проєкту; синтетичний id — канонічне
 * ім'я, щоб зміна стилю не міняла id).
 */
function nameTable(
  ownerId: string,
  elements: readonly Element[],
  standard: readonly StandardColumnDef[],
  style: AttributeCase
): NameTable {
  const table: NameTable = new Map()
  for (const column of standard) {
    table.set(
      standardLogicalName(column, style),
      standardElementId(ownerId, column)
    )
  }
  for (const element of elements) {
    if (typeof element.id === "string")
      table.set(String(element.name), element.id)
  }
  return table
}

/**
 * Регістр приймає рухи документа, лише коли рухи ключує реєстратор: оболонка
 * проведення переписує їх за реєстратором (спека §7), а незалежний регістр
 * пишуть за ключем запису, і реєстратора в нього немає.
 */
export function registerTargetError(
  target: ParsedObject
): "posting.register-kind" | "posting.register-independent" | undefined {
  const keys = KIND_REGISTRY[target.kind].registerKeys?.(target.data)
  if (keys === undefined) return "posting.register-kind"
  return keys.movementsPrimaryKey === "recorder"
    ? undefined
    : "posting.register-independent"
}

/**
 * Маркер блоку — `<Name>` або `<Kind>.<Name>`. Кваліфікована форма однозначна;
 * проста допустима, лише коли таке ім'я носить рівно один вид регістра.
 * Ціль не залежить від сусідніх оголошень документа: перейменування чи
 * додавання регістра в `registerMovements` не має тихо перемкнути блок.
 * Маркер мусить бути в індексі посилань, щоб каскад перейменування його
 * переписав.
 */
function resolveMovementBlocks(
  object: ParsedObject,
  objects: readonly ParsedObject[],
  brokenNames: ReadonlySet<string>,
  references: ResolvedReference[],
  diagnostics: Diagnostic[]
) {
  if (object.id === undefined) return
  for (const block of object.movementBlocks ?? []) {
    const at = (
      code:
        | "reference.unresolved"
        | "posting.register-kind"
        | "posting.register-independent",
      params: Record<string, string | number>
    ) =>
      diagnostics.push(
        diagnostic(code, block.file, "", { ...params, line: block.line })
      )
    const dot = block.register.indexOf(".")
    const kind = dot < 0 ? undefined : block.register.slice(0, dot)
    const name = dot < 0 ? block.register : block.register.slice(dot + 1)

    let target: ParsedObject | undefined
    if (kind !== undefined) {
      target = objects.find((o) => o.kind === kind && o.name === name)
      if (target === undefined) {
        if (!brokenNames.has(objectKey(kind, name))) {
          at("reference.unresolved", { kind, name })
        }
        continue
      }
    } else {
      const candidates = objects.filter(
        (o) =>
          o.name === name && KIND_REGISTRY[o.kind].registerKeys !== undefined
      )
      if (candidates.length === 0) {
        const broken = [...brokenNames].some((key) => key.endsWith(`/${name}`))
        if (!broken) at("reference.unresolved", { kind: "Register", name })
        continue
      }
      if (candidates.length > 1) {
        diagnostics.push(
          diagnostic("reference.ambiguous", block.file, "", {
            name,
            candidates: candidates.map((o) => `${o.kind}.${o.name}`).join(", "),
            line: block.line,
          })
        )
        continue
      }
      target = candidates[0]!
    }
    const error = registerTargetError(target)
    if (error !== undefined) {
      at(error, { kind: target.kind, name: target.name })
      continue
    }
    if (target.id === undefined) continue
    references.push({
      from: { file: block.file, pointer: "", objectId: object.id },
      to: { kind: target.kind, id: target.id },
      role: "posting.movementsBlock",
      line: block.line,
    })
  }
}

/**
 * Імена в `indexes` резолвляться в UUID реквізитів своєї таблиці (чи в
 * синтетичний id стандартного), щоб перейменування реквізиту переписало й
 * індекс. Невідоме ім'я тут мовчить: звітує стадія 4
 * (`index.attribute-unknown`), як і про повтор.
 */
function resolveIndexAttributes(
  object: ParsedObject,
  style: AttributeCase,
  references: ResolvedReference[]
) {
  const def = KIND_REGISTRY[object.kind]
  if (def.compositeIndexes !== true || object.id === undefined) return
  type Declared = { attributes: (string | { name: string })[] }[]
  const data = object.data as Record<string, unknown> & {
    tabularSections?: (Element & { indexes?: Declared })[]
  }
  const ownerId = object.id
  const resolve = (
    declared: Declared | undefined,
    table: NameTable,
    prefix: string
  ) => {
    ;(declared ?? []).forEach((index, i) => {
      index.attributes.forEach((part, j) => {
        const name = typeof part === "string" ? part : part.name
        const id = table.get(name)
        if (id === undefined) return
        const at = `${prefix}/indexes/${i}/attributes/${j}`
        references.push({
          from: {
            file: object.file,
            pointer: typeof part === "string" ? at : `${at}/name`,
            objectId: ownerId,
          },
          to: { kind: "Element", id },
          role: "index.attribute",
        })
      })
    })
  }
  resolve(
    data.indexes as Declared | undefined,
    nameTable(
      ownerId,
      def.columnFields.flatMap((field) => (data[field] as Element[]) ?? []),
      def.standardColumns(data, undefined),
      style
    ),
    ""
  )
  // Лише ТЧ з файлу: складені індекси оголошує ТЧ у файлі.
  ;(data.tabularSections ?? []).forEach((section, index) => {
    if (typeof section.id !== "string") return
    resolve(
      section.indexes,
      nameTable(
        section.id,
        (section.attributes as Element[]) ?? [],
        def.tabularSectionColumns?.(data) ?? [],
        style
      ),
      `/tabularSections/${index}`
    )
  })
}

/**
 * Імена в `search.fields` резолвляться в UUID реквізитів шапки (чи в
 * синтетичний id стандартного), щоб перейменування реквізиту переписало й поле
 * пошуку. Невідоме ім'я тут мовчить: звітує стадія 4 (`search.field-unknown`).
 */
function resolveSearchFields(
  object: ParsedObject,
  style: AttributeCase,
  references: ResolvedReference[]
) {
  const def = KIND_REGISTRY[object.kind]
  if (def.search === undefined || object.id === undefined) return
  const data = object.data as Record<string, unknown> & {
    search?: { fields?: string[] }
  }
  const table = nameTable(
    object.id,
    def.columnFields.flatMap((field) => (data[field] as Element[]) ?? []),
    def.standardColumns(data, undefined),
    style
  )
  const ownerId = object.id
  ;(data.search?.fields ?? []).forEach((name, i) => {
    const id = table.get(name)
    if (id === undefined) return
    references.push({
      from: {
        file: object.file,
        pointer: `/search/fields/${i}`,
        objectId: ownerId,
      },
      to: { kind: "Element", id },
      role: "search.field",
    })
  })
}

/**
 * `membership.user` називає власний реквізит довідника: посилання в індексі
 * дає перейменуванню переписати поле, а видаленню — побачити залежність.
 * Стандартні реквізити не кандидати — членство тримається на власному
 * посиланні на «Користувачі». Невідоме ім'я тут мовчить: звітує стадія 4
 * (`membership.user-not-users-ref`).
 */
function resolveMembershipUser(
  object: ParsedObject,
  references: ResolvedReference[]
) {
  const { membership } = object.data as { membership?: { user: string } }
  if (membership === undefined || object.id === undefined) return
  const data = object.data as Element
  const id = KIND_REGISTRY[object.kind].columnFields
    .flatMap((field) => (data[field] as Element[] | undefined) ?? [])
    .find((element) => element.name === membership.user)?.id
  if (typeof id !== "string") return
  references.push({
    from: {
      file: object.file,
      pointer: "/membership/user",
      objectId: object.id,
    },
    to: { kind: "Element", id },
    role: "catalog.membershipUser",
  })
}

/**
 * `requires` кастомної дії називає кастомні дії того самого об'єкта за
 * іменем: посилання в індексі дає перейменуванню переписати вимогу, а
 * видаленню — побачити залежність. Слова словника — не посилання, а
 * невідоме ім'я тут мовчить: звітує стадія 4 (`rights.action-unknown`).
 */
function resolveCustomActionRequires(
  object: ParsedObject,
  references: ResolvedReference[]
) {
  const data = object.data as Element
  const actions = (KIND_REGISTRY[object.kind].idElementFields ?? []).flatMap(
    (field) =>
      ((data[field] as Element[] | undefined) ?? []).map((element, index) => ({
        field,
        index,
        element,
      }))
  )
  const objectId = object.id
  if (actions.length === 0 || objectId === undefined) return
  for (const { field, index, element } of actions) {
    const { requires } = element as { requires?: string[] }
    ;(requires ?? []).forEach((name, at) => {
      const id = actions.find((a) => a.element.name === name)?.element.id
      if (typeof id !== "string") return
      references.push({
        from: {
          file: object.file,
          pointer: `/${field}/${index}/requires/${at}`,
          objectId,
        },
        to: { kind: "Element", id },
        role: "customAction.requires",
      })
    })
  }
}

/**
 * Ім'я кастомної дії в `actions` гранту чи `deny`
 * (`docs/architecture/rights.md` «Набори, ролі, дельта») — посилання на
 * дію єдиного явного об'єкта запису: одне ім'я в різних об'єктах — різні
 * UUID, тож без одного об'єкта ціль неоднозначна. Окремий резолвер чекає
 * переходу на `elementReferences()` з таблицею імен над `namespacesOf`
 * (#906, ADR-0174). Слова
 * словника — не посилання; невідоме ім'я й запис кількох об'єктів
 * тут мовчать: звітує стадія 4.
 */
function resolveCustomActionReferences(
  object: ParsedObject,
  objectsByName: ReadonlyMap<string, ParsedObject>,
  references: ResolvedReference[]
) {
  if (!isRightsDeclaration(object)) return
  const objectId = object.id
  if (objectId === undefined) return
  for (const record of grantRecords(object)) {
    const selector = record.objects
    if (!Array.isArray(selector) || selector.length !== 1) continue
    const [only] = selector
    const target = objectsByName.get(objectKey(only!.kind, only!.name))
    const actions = target === undefined ? [] : customActionsOf(target)
    record.actions.forEach((name, at) => {
      const id = actions.find((a) => a.name === name)?.id
      if (typeof id !== "string") return
      references.push({
        from: {
          file: object.file,
          pointer: `${record.pointer}/actions/${at}`,
          objectId,
        },
        to: { kind: "Element", id },
        role: "grant.customAction",
      })
    })
  }
}

/**
 * `whenChanged` підписки називає реквізити кожного джерела-об'єкта за
 * логічним іменем: посилання на елемент кожного джерела потрапляє в індекс,
 * тож перейменування реквізиту переписує й підписку, а видалення — блокується.
 * Невідоме ім'я чи джерело без таблиці тут мовчать: їх звітує стадія 4.
 */
function resolveWhenChanged(
  object: ParsedObject,
  objectsByName: ReadonlyMap<string, ParsedObject>,
  style: AttributeCase,
  references: ResolvedReference[]
) {
  const spec = KIND_REGISTRY[object.kind].subscription?.(object.data)
  if (spec?.whenChanged === undefined || object.id === undefined) return
  const fromId = object.id
  for (const source of spec.sources) {
    if (!("ref" in source)) continue
    const target = objectsByName.get(
      objectKey(source.ref.kind, source.ref.name)
    )
    if (target?.id === undefined) continue
    const def = KIND_REGISTRY[target.kind]
    if (def.materializes !== "table") continue
    const data = target.data as Element
    const table = nameTable(
      target.id,
      def.columnFields.flatMap((field) => (data[field] as Element[]) ?? []),
      def.standardColumns(data, undefined),
      style
    )
    spec.whenChanged.forEach((name, index) => {
      const id = table.get(name)
      if (id === undefined) return
      references.push({
        from: {
          file: object.file,
          pointer: `/whenChanged/${index}`,
          objectId: fromId,
        },
        to: { kind: "Element", id },
        role: "eventSubscription.whenChanged",
      })
    })
  }
}

/**
 * Імена у виразах конструктора рухів документа резолвляться в UUID, щоб
 * перейменування поля, ТЧ чи реєстру не ламало рухи мовчки. Цілісність
 * (типи, `row.` без ТЧ, вид регістра) — справа стадії 4; якщо ім'я чи ціль
 * не знайдені, звітується лише відсутність імені, а розбір виразу вже
 * перевірила T0 (`posting.parse`), тож зламаний вираз тут пропускається.
 */
function resolveMovements(
  object: ParsedObject,
  objectsByName: ReadonlyMap<string, ParsedObject>,
  style: AttributeCase,
  references: ResolvedReference[],
  diagnostics: Diagnostic[]
) {
  const data = object.data as {
    posting?: { movements: MovementDecl[] }
    tabularSections?: Element[]
  }
  const movements = data.posting?.movements
  if (movements === undefined || object.id === undefined) return
  const ownerId = object.id
  const def = KIND_REGISTRY[object.kind]
  // Лише ТЧ з файлу: конструктор рухів називає ТЧ за іменем у файлі.
  const sections = data.tabularSections ?? []
  const header = nameTable(
    ownerId,
    def.columnFields.flatMap(
      (field) => (data as Record<string, Element[]>)[field] ?? []
    ),
    def.standardColumns(data, undefined),
    style
  )
  const rowTables = new Map<string, NameTable>()
  const sectionNamed = (name: string) => sections.find((s) => s.name === name)
  const rowTable = (section: Element): NameTable | undefined => {
    if (typeof section.id !== "string") return undefined
    let table = rowTables.get(section.id)
    if (table === undefined) {
      table = nameTable(
        section.id,
        (section.attributes as Element[]) ?? [],
        def.tabularSectionColumns?.(data) ?? [],
        style
      )
      rowTables.set(section.id, table)
    }
    return table
  }
  const from = (pointer: string) => ({
    file: object.file,
    pointer,
    objectId: ownerId,
  })
  const toElement = (id: string) => ({ kind: "Element" as const, id })

  const resolveSection = (
    name: string,
    pointer: string
  ): Element | undefined => {
    const section = sectionNamed(name)
    if (section === undefined) {
      diagnostics.push(
        diagnostic("posting.tabular-section-unknown", object.file, pointer, {
          name,
        })
      )
    }
    return section
  }

  movements.forEach((movement, index) => {
    const base = `/posting/movements/${index}`
    const source =
      movement.source === "document"
        ? undefined
        : resolveSection(
            movement.source.tabularSection,
            `${base}/source/tabularSection`
          )
    if (source !== undefined && typeof source.id === "string") {
      references.push({
        from: from(`${base}/source/tabularSection`),
        to: toElement(source.id),
        role: "posting.tabularSection",
      })
    }

    const resolveField = (
      table: NameTable | undefined,
      scope: string,
      name: string,
      pointer: string,
      node: Expr,
      token: Span,
      role: "posting.docField" | "posting.rowField"
    ) => {
      // Без таблиці (документ-джерело з `row.`, ТЧ без id) звітувати нічого:
      // причину називає інша стадія.
      if (table === undefined) return
      const id = table.get(name)
      if (id === undefined) {
        diagnostics.push(
          diagnostic("posting.field-unknown", object.file, pointer, {
            name,
            scope,
            offset: node.start,
          })
        )
        return
      }
      references.push({
        from: from(pointer),
        to: toElement(id),
        role,
        span: { start: token.start, end: token.end },
      })
    }

    const resolveExpression = (text: string | undefined, path: string[]) => {
      if (text === undefined) return
      const parsed = parseExpression(text)
      if (!parsed.ok) return
      const pointer = toPointer([...base.split("/").slice(1), ...path])
      walkExpr(parsed.expr, (node) => {
        if (node.type === "name") {
          throw new Error("internal: bare name in a movement expression")
        } else if (node.type === "field") {
          const inRow = node.base === "row"
          resolveField(
            inRow
              ? source === undefined
                ? undefined
                : rowTable(source)
              : header,
            inRow
              ? `tabular section ${String(source?.name)}`
              : `${object.kind} ${object.name}`,
            node.name,
            pointer,
            node,
            node.fieldSpan,
            inRow ? "posting.rowField" : "posting.docField"
          )
        } else if (node.type === "sum" || node.type === "count") {
          const section = sectionNamed(node.section)
          if (section === undefined) {
            diagnostics.push(
              diagnostic(
                "posting.tabular-section-unknown",
                object.file,
                pointer,
                {
                  name: node.section,
                  offset: node.start,
                }
              )
            )
            return
          }
          if (typeof section.id === "string") {
            references.push({
              from: from(pointer),
              to: toElement(section.id),
              role: "posting.tabularSection",
              span: {
                start: node.sectionSpan.start,
                end: node.sectionSpan.end,
              },
            })
          }
          if (node.type === "sum") {
            resolveField(
              rowTable(section),
              `tabular section ${node.section}`,
              node.field,
              pointer,
              node,
              node.fieldSpan,
              "posting.rowField"
            )
          }
        }
      })
    }

    resolveExpression(movement.condition, ["condition"])
    if (
      movement.movementType !== "Receipt" &&
      movement.movementType !== "Expense"
    ) {
      resolveExpression(movement.movementType, ["movementType"])
    }
    resolveExpression(movement.period, ["period"])

    // Ключі `fields` — імена полів регістра; їх перейменування каскад має
    // переписувати в ключі, а не у значенні.
    const register = objectsByName.get(
      objectKey(movement.register.kind, movement.register.name)
    )
    const registerFields =
      register === undefined
        ? undefined
        : nameTable(
            register.id ?? "",
            KIND_REGISTRY[register.kind].columnFields.flatMap(
              (field) =>
                (register.data as Record<string, Element[]>)[field] ?? []
            ),
            [],
            style
          )
    for (const [key, text] of Object.entries(movement.fields)) {
      const fieldPointer = `${base}/fields/${toPointer([key]).slice(1)}`
      if (registerFields !== undefined) {
        const id = registerFields.get(key)
        if (id === undefined) {
          diagnostics.push(
            diagnostic(
              "posting.register-field-unknown",
              object.file,
              fieldPointer,
              {
                name: key,
              }
            )
          )
        } else {
          references.push({
            from: from(fieldPointer),
            to: toElement(id),
            role: "posting.registerField",
          })
        }
      }
      resolveExpression(text, ["fields", key])
    }
  })
}
