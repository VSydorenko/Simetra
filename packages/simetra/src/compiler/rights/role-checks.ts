import {
  KIND_REGISTRY,
  MEMBERSHIP_SET_FUNCTION,
  PLATFORM_ACTIONS,
  STANDARD_ACTIONS,
  standardElementId,
  type Catalog,
  type Role,
  type ScopeKind,
} from "simetra/model"
import type { Contracts } from "../contracts"
import { diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import { type ResolvedReference } from "../stages/identity"
import { usersCatalogOf } from "../stages/standard-targets"
import { membershipOfScopeKind, type RightsCheckContext } from "./checks"
import {
  customActionsOf,
  declarationsOf,
  grantRecords,
  includedSets,
  isRightsContainer,
  isRightsDeclaration,
  levelKey,
  ownershipOf,
  recordCustomAction,
  recordExtent,
  recordObjects,
  roleLevel,
  scopeKindOf,
  sourceLevel,
  supportedExtents,
  supportsExtent,
} from "./facts"
import { must } from "./references"
import { objectTarget } from "../reference-targets"

/**
 * Правила ролей і наборів прав стадії 4 (`docs/architecture/rights.md` «Набори,
 * ролі, дельта», «Рівні призначення», «Джерела членства й призначень»):
 * рівень ролі має ціль, придатну для призначень; повні права й творець кореня —
 * лише на своїх рівнях; ключ ролі в джерелі — того самого рівня й
 * однозначний; включення наборів не замикаються в цикл. Контракт ролей
 * будується лише після них, тож замикання включень там не зустріне циклу.
 */
export function checkRoles(ctx: RightsCheckContext): Diagnostic[] {
  const diagnostics: Diagnostic[] = []
  const known = new Set(ctx.scopeKinds.map((k) => k.name))
  const kindNames = new Map(ctx.scopeKinds.map((k) => [k.id, k.name]))
  const sourceLevels = new Map(
    ctx.project.assignmentSources.flatMap((source, index) => {
      const level = sourceLevel(ctx.project, index, ctx.references)
      return source.id === undefined || level === undefined
        ? []
        : [[source.id, levelKey(level)] as const]
    })
  )
  // Один творець кореня на вид скоупу: команда створення кореня призначає
  // творцю одну роль, і вибір між двома був би довільним.
  const rootCreators = new Map<string, string>()
  // Ключ у джерелі називає одну роль: інакше рядок призначення дав би дві.
  const keys = new Map<string, string>()
  for (const object of declarationsOf(ctx.objects, "role")) {
    const role = object.data as Role
    const report = (
      code: Parameters<typeof diagnostic>[0],
      pointer: string,
      params: Record<string, string>
    ) => diagnostics.push(diagnostic(code, object.file, pointer, params))
    const declared = role.assignedOn
    const level = roleLevel(object, ctx.references)
    const kind =
      typeof declared === "string"
        ? declared
        : "scopeKind" in declared
          ? "scope"
          : "container"
    const scopeKind =
      typeof declared === "object" && "scopeKind" in declared
        ? declared.scopeKind
        : undefined
    if (scopeKind !== undefined) {
      if (!known.has(scopeKind)) {
        report("rights.scope-kind-unknown", "/assignedOn/scopeKind", {
          scopeKind,
        })
      } else if (
        level?.level === "scope" &&
        membershipOfScopeKind(level.scopeKindId, ctx.objects, ctx) === undefined
      ) {
        // Роль рівня скоупу призначають учаснику: без членства учасників
        // виду немає, і роль нікому не дісталася б
        // (`docs/architecture/rights.md` «Рівні призначення»).
        report("rights.scope-without-membership", "/assignedOn/scopeKind", {
          scopeKind,
        })
      }
    }
    if (level?.level === "container") {
      const target = ctx.byId.get(level.containerId)
      if (target !== undefined && !isRightsContainer(target)) {
        report("rights.container-target", "/assignedOn/container", {
          role: object.name,
          name: target.name,
        })
      }
      // Контейнерне призначення лежить у довідниках виду скоупу контейнера й
      // дістається учаснику цього виду
      // (`docs/architecture/rights-administration.md` «Системні об'єкти прав»):
      // без членства — нікому.
      const containerKind =
        target === undefined ? undefined : scopeKindOf(target, ctx.references)
      if (
        target !== undefined &&
        containerKind !== undefined &&
        membershipOfScopeKind(containerKind, ctx.objects, ctx) === undefined
      ) {
        report("rights.scope-without-membership", "/assignedOn/container", {
          scopeKind: must(kindNames.get(containerKind)),
          container: target.name,
        })
      }
    }
    // Повні права обходять перевірки на об'єктах свого рівня
    // (`docs/architecture/rights.md` «Рівні призначення»): у контейнера й
    // «кожного користувача» такого рівня об'єктів немає.
    if (role.fullAccess && (kind === "container" || kind === "everyUser")) {
      report("rights.full-access-level", "/fullAccess", { level: kind })
    }
    // Повні права розгортаються після `deny` (`expandedProjection`), тож
    // заборона поруч із ними мовчки не діяла б (`docs/architecture/rights.md`
    // «Складання»).
    if (role.fullAccess) {
      for (const record of grantRecords(object)) {
        if (record.form !== "deny") continue
        report("rights.full-access-deny", record.pointer, { role: object.name })
      }
    }
    if (role.rootCreator) {
      if (kind !== "scope") {
        report("rights.root-creator-level", "/rootCreator", { level: kind })
      } else if (level?.level === "scope" && scopeKind !== undefined) {
        for (const { code, params } of rootCreatorKindProblems(
          level.scopeKindId,
          ctx
        )) {
          report(code, "/rootCreator", { scopeKind, ...params })
        }
        const firstFile = rootCreators.get(level.scopeKindId)
        if (firstFile === undefined) {
          rootCreators.set(level.scopeKindId, object.file)
        } else {
          report("rights.root-creator-duplicate", "/rootCreator", {
            scopeKind,
            firstFile,
          })
        }
      }
    }
    role.sourceKeys.forEach((entry, index) => {
      const at = `/sourceKeys/${index}`
      const sourceId = objectTarget(
        object,
        `${at}/source`,
        "role.sourceKey",
        ctx.references
      )
      if (sourceId === undefined) {
        report("rights.source-unknown", `${at}/source`, {
          source: entry.source,
        })
        return
      }
      // Рядок джерела дає роль на рівні джерела: роль іншого рівня з нього
      // не призначити, а «кожному користувачу» рядки не потрібні.
      const source = sourceLevels.get(sourceId)
      if (
        kind === "everyUser" ||
        (level !== undefined &&
          source !== undefined &&
          source !== levelKey(level))
      ) {
        report("rights.source-key-level", `${at}/source`, {
          source: entry.source,
        })
      }
      const key = `${sourceId}\u0000${entry.key}`
      const firstFile = keys.get(key)
      if (firstFile === undefined) {
        keys.set(key, object.file)
      } else {
        report("rights.source-key-duplicate", `${at}/key`, {
          source: entry.source,
          key: entry.key,
          firstFile,
        })
      }
    })
  }
  diagnostics.push(...includeCycles(ctx))
  diagnostics.push(...checkGrants(ctx))
  return diagnostics
}

/**
 * Чого бракує виду скоупу для творця кореня (`docs/architecture/rights.md`
 * «Рівні призначення»). Функція гранту вставляє рядок довідника членства й
 * рядок довідника призначень свого рівня, тож прийняте джерело замість них не
 * підходить: його платформа лише читає, а таблиць знімка й маркера без
 * довідника прав немає. Межу тенанта виду з дослівною функцією множини читає
 * знімок `scopeSets`, а вихід дослівної функції функція гранту дописати не може
 * — новий тенант лишився б невидимим творцю. Призначення творця функція гранту
 * вставляє лише з ключем, скоупом, суб'єктом і архетипом
 * (`root-creator-units.ts`): обов'язковий реквізит застосунку без значення за
 * замовчуванням зробив би кожне створення тенанта відмовою бази.
 */
function rootCreatorKindProblems(
  scopeKindId: string,
  ctx: RightsCheckContext
): {
  code:
    | "rights.root-creator-membership"
    | "rights.root-creator-set-function"
    | "rights.root-creator-assignments"
    | "rights.root-creator-assignment-required"
  params?: Record<string, string>
}[] {
  const problems: ReturnType<typeof rootCreatorKindProblems> = []
  // Вид зовсім без членства вже має `rights.scope-without-membership`.
  if (membershipOfScopeKind(scopeKindId, ctx.objects, ctx) === "source") {
    problems.push({ code: "rights.root-creator-membership" })
  }
  const kind = ctx.scopeKinds.find((k) => k.id === scopeKindId)
  if (kind !== undefined && kind.setFunction !== MEMBERSHIP_SET_FUNCTION) {
    problems.push({ code: "rights.root-creator-set-function" })
  }
  const assignments = ctx.objects.find(
    (object) =>
      KIND_REGISTRY[object.kind].rightsSystem?.(object.data) ===
        "roleAssignments" && scopeKindOf(object, ctx.references) === scopeKindId
  )
  if (assignments === undefined) {
    problems.push({ code: "rights.root-creator-assignments" })
  } else {
    for (const attribute of (assignments.data as Catalog).attributes) {
      if (attribute.required && attribute.defaultValue === undefined) {
        problems.push({
          code: "rights.root-creator-assignment-required",
          params: {
            catalog: (assignments.data as Catalog).name,
            attribute: attribute.name,
          },
        })
      }
    }
  }
  return problems
}

/**
 * Корінь скоупу має власника `createdBy` (стандартний реквізит авторства, сам
 * носій, не шлях): `create@own` кореня інакше не відкрив би жодного рядка —
 * іншого власника новий корінь ще не має (`docs/architecture/rights.md` «Рівні
 * призначення»).
 */
function rootOwnedByAuthor(
  object: ParsedObject,
  references: RightsCheckContext["references"]
): boolean {
  const author = standardElementId(must(object.id), {
    logicalName: "createdBy",
  })
  return ownershipOf(object).some(
    (carrier, index) =>
      typeof carrier === "string" &&
      references.some(
        (r) =>
          r.from.file === object.file &&
          r.from.pointer === `/ownership/${index}` &&
          r.role === "rights.carrier" &&
          r.to.id === author
      )
  )
}

/**
 * Грант, якого вимагає роль довідника (спека налаштувань інтерфейсу §5.7), а
 * ролі рівня «кожен користувач» разом не дають. Рахує проєкцію, а не записи
 * файлів: вона вже після `deny`, і дію може дати набір чи `grantAll`.
 */
export function missingRoleGrants(
  contracts: Pick<Contracts, "roles" | "rightsProjection">,
  objects: readonly ParsedObject[]
): Diagnostic[] {
  const everyUser = new Set(
    contracts.roles
      .filter((role) => role.assignedOn.level === "everyUser")
      .map((role) => role.roleId)
  )
  return objects.flatMap((object) => {
    const needed = KIND_REGISTRY[object.kind].roleEveryUserGrant?.(object.data)
    if (needed === undefined) return []
    const missing = needed.actions.filter(
      (action) =>
        !contracts.rightsProjection.some(
          (row) =>
            everyUser.has(row.roleId) &&
            row.objectId === object.id &&
            row.action === action &&
            row.extent === needed.extent
        )
    )
    if (missing.length === 0) return []
    const entry = {
      grant: {
        objects: [{ kind: object.kind, name: object.name }],
        actions: missing,
        extent: needed.extent,
      },
    }
    return [
      diagnostic("rights.role-grant-missing", object.file, "/role", {
        object: object.name,
        role: String((object.data as Catalog).role),
        actions: missing.join(", "),
        extent: needed.extent,
        entry: JSON.stringify(entry),
      }),
    ]
  })
}

/**
 * Попередження на творця кореня без `fullAccess` і без `administerRights` на
 * довідниках прав свого рівня (`docs/architecture/rights-administration.md`
 * «Модель виду: творець чи оператор»): творець не зможе призначити роль нікому
 * в новому тенанті. Видно лише на проєкції — набори ролі вже розгорнуто.
 */
export function rootCreatorAdminWarnings(
  contracts: Pick<Contracts, "rights" | "roles" | "rightsProjection">,
  objects: readonly ParsedObject[],
  scopeKinds: readonly Pick<ScopeKind, "id" | "name">[]
): Diagnostic[] {
  const rights = new Map(contracts.rights.map((c) => [c.objectId, c]))
  return contracts.roles.flatMap((role) => {
    const level = role.assignedOn
    if (!role.rootCreator || role.fullAccess || level.level !== "scope") {
      return []
    }
    const administers = contracts.rightsProjection.some((row) => {
      const contract = rights.get(row.objectId)
      return (
        row.roleId === role.roleId &&
        row.action === "administerRights" &&
        contract?.system !== undefined &&
        contract.scopeKindId === level.scopeKindId
      )
    })
    if (administers) return []
    const file = must(objects.find((o) => o.id === role.roleId)).file
    const scopeKind = must(scopeKinds.find((k) => k.id === level.scopeKindId))
    return [
      diagnostic("rights.root-creator-no-admin", file, "/rootCreator", {
        role: role.name,
        scopeKind: scopeKind.name,
      }),
    ]
  })
}

/**
 * Корінь виду скоупу створює команда `<корінь>_create_root`
 * (`docs/architecture/write-core.md` «Функції ядра») — будь-який корінь-об'єкт,
 * крім «Користувачів»: їхній рядок створює провізія (спека системної схеми),
 * тож ядра створення в них немає. Один факт і для попередження нижче, і для
 * `CompiledScopeKind.rootCreator`: інакше генератори ядра, маркера й каталогу
 * рантайму розійшлися б із діагностикою.
 */
export function rootCreatedByCommand(
  rootId: string,
  objects: readonly ParsedObject[]
): boolean {
  return rootId !== usersCatalogOf(objects)?.id
}

/**
 * Попередження на творця кореня, якого жодне створення тенанта не призначить
 * (`docs/architecture/rights-administration.md` «Модель виду: творець чи
 * оператор»): корінь виду не створює команда (`rootCreatedByCommand`). Модель
 * валідна — створення тенанта просто недоступне, а першу роль призначає
 * інструмент оператора, — тож це попередження, а функції гранту, маркера й
 * `operations.create.root.membership` немає.
 */
export function rootCreatorUnreachableWarnings(
  roles: Contracts["roles"],
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  scopeKinds: readonly Pick<ScopeKind, "id" | "name">[]
): Diagnostic[] {
  return roles.flatMap((role) => {
    const level = role.assignedOn
    if (!role.rootCreator || level.level !== "scope") return []
    const index = scopeKinds.findIndex((k) => k.id === level.scopeKindId)
    const root = references.find(
      (r) =>
        r.role === "scopeKind.root" &&
        r.from.pointer === `/scopeKinds/${index}/root/object`
    )?.to.id
    if (root === undefined || rootCreatedByCommand(root, objects)) return []
    const file = must(objects.find((o) => o.id === role.roleId)).file
    return [
      diagnostic("rights.root-creator-unreachable", file, "/rootCreator", {
        role: role.name,
        scopeKind: must(scopeKinds[index]).name,
        root: must(objects.find((o) => o.id === root)).name,
      }),
    ]
  })
}

const STANDARD_WORDS: ReadonlySet<string> = new Set(STANDARD_ACTIONS)

/**
 * Правила грантів, що не залежать від рівня ролі
 * (`docs/architecture/rights.md` «Набори, ролі, дельта»): ціль — об'єкт з
 * контрактом прав, дія — дія цілі, обсяг — той, що ціль підтримує, кастомна дія
 * — лише на одному явному об'єкті. Звітуються на файлі декларації один раз, хоч
 * скільки ролей включає набір; перевірки рівня й вимог робить розгортання на
 * контрактах прав.
 */
function checkGrants(ctx: RightsCheckContext): Diagnostic[] {
  const diagnostics: Diagnostic[] = []
  const roots = new Set(
    ctx.references
      .filter((r) => r.role === "scopeKind.root")
      .map((r) => r.to.id)
  )
  for (const object of ctx.objects.filter(isRightsDeclaration)) {
    for (const record of grantRecords(object)) {
      const at = record.pointer
      const report = (
        code: Parameters<typeof diagnostic>[0],
        pointer: string,
        params: Record<string, string>
      ) => diagnostics.push(diagnostic(code, object.file, pointer, params))
      const extent = record.extent
      const compiled = recordExtent(object, record, ctx.references)
      if (typeof extent === "object" && compiled === undefined) {
        report("rights.dimension-unknown", `${at}/extent/dimension`, {
          dimension: extent.dimension,
        })
      }
      const selector = record.objects
      if (selector === undefined) continue
      // Платформну дію не називає жоден запис (спека запрошень §8): судиться
      // раніше за ціль, інакше об'єкт без неї дав би `rights.action-unknown`.
      // Кастомної дії з цим словом немає: його резервує `checkRights`.
      const platform = new Set(
        record.actions.flatMap((action, index) =>
          PLATFORM_ACTIONS.has(action) ? [index] : []
        )
      )
      for (const index of platform) {
        report("rights.platform-action", `${at}/actions/${index}`, {
          action: must(record.actions[index]),
        })
      }
      if (
        !Array.isArray(selector) &&
        PLATFORM_ACTIONS.has(selector.withAction)
      ) {
        report("rights.platform-action", `${at}/objects/withAction`, {
          action: selector.withAction,
        })
      }
      if (!Array.isArray(selector)) {
        // Селектор за дією бере об'єкти з цим словом словника (його значення
        // обмежує схема); кастомна дія в різних об'єктах — різні UUID, тож без
        // одного об'єкта вона неоднозначна (`docs/architecture/rights.md`
        // «Набори, ролі, дельта»).
        record.actions.forEach((action, index) => {
          if (STANDARD_WORDS.has(action) || platform.has(index)) return
          report(
            "rights.custom-action-multi-object",
            `${at}/actions/${index}`,
            {
              action,
            }
          )
        })
        continue
      }
      const targets = recordObjects(object, record, ctx.references).flatMap(
        (id, index) => {
          const target = id === undefined ? undefined : ctx.byId.get(id)
          if (target === undefined) return []
          const def = KIND_REGISTRY[target.kind]
          if (def.rightsExtents.length > 0) return [target]
          // Дизайн прав прийнятих таблиць відкладено, тож у них свій код.
          if (def.declared) {
            report(
              "rights.custom-table-no-contract",
              `${at}/objects/${index}`,
              {
                object: target.name,
              }
            )
          } else {
            report("rights.object-without-rights", `${at}/objects/${index}`, {
              object: target.name,
              kind: target.kind,
            })
          }
          return []
        }
      )
      const single = selector.length === 1
      record.actions.forEach((action, index) => {
        if (platform.has(index)) return
        const actionAt = `${at}/actions/${index}`
        const standard = (target: (typeof targets)[number]) =>
          KIND_REGISTRY[target.kind]
            .actions(target.data)
            .some((a) => a.name === action)
        if (single) {
          const target = targets[0]
          if (target === undefined || standard(target)) return
          if (recordCustomAction(object, record, index, ctx.references)) return
          report("rights.action-unknown", actionAt, {
            action,
            object: target.name,
          })
          return
        }
        const custom =
          !STANDARD_WORDS.has(action) ||
          targets.some(
            (target) =>
              !standard(target) &&
              customActionsOf(target).some((a) => a.name === action)
          )
        if (custom) {
          report("rights.custom-action-multi-object", actionAt, { action })
          return
        }
        for (const target of targets) {
          if (standard(target)) continue
          report("rights.action-unknown", actionAt, {
            action,
            object: target.name,
          })
        }
      })
      if (extent === "own" && record.actions.includes("create")) {
        for (const target of targets) {
          if (!roots.has(must(target.id))) continue
          if (rootOwnedByAuthor(target, ctx.references)) continue
          report("rights.root-create-author", `${at}/extent`, {
            object: target.name,
          })
        }
      }
      if (extent === undefined || compiled === undefined) continue
      for (const target of targets) {
        const extents = supportedExtents(target, ctx.references)
        if (supportsExtent(extents, compiled)) continue
        const fixed = KIND_REGISTRY[target.kind].roleExtents?.(target.data)
        report("rights.extent-unsupported", `${at}/extent`, {
          object: target.name,
          extent: typeof extent === "string" ? extent : extent.dimension,
          ...(fixed === undefined ? {} : { roleExtents: fixed.join(", ") }),
        })
      }
    }
  }
  return diagnostics
}

/**
 * Цикл включень між наборами (роль включити не можна — `rights.include-target`,
 * тож роль у цикл не входить). Діагностика стоїть на ребрі, що виходить з
 * першого набору циклу на шляху обходу, і називає весь ланцюжок.
 */
function includeCycles(ctx: RightsCheckContext): Diagnostic[] {
  const diagnostics: Diagnostic[] = []
  const sets = declarationsOf(ctx.objects, "set")
  const byId = new Map(sets.map((set) => [set.id, set]))
  const state = new Map<ParsedObject, "open" | "done">()
  // `edges[k]` — позиція в `include`, якою обхід перейшов з `path[k]` у `path[k + 1]`.
  const path: ParsedObject[] = []
  const edges: number[] = []
  const visit = (node: ParsedObject) => {
    state.set(node, "open")
    path.push(node)
    includedSets(node, ctx.references).forEach((id, at) => {
      const next = id === undefined ? undefined : byId.get(id)
      if (next === undefined) return
      if (state.get(next) === "open") {
        const start = path.indexOf(next)
        const edge = start === path.length - 1 ? at : edges[start]!
        const chain = [...path.slice(start), next].map((s) => s.name)
        diagnostics.push(
          diagnostic("rights.include-cycle", next.file, `/include/${edge}`, {
            chain: chain.join(" → "),
          })
        )
        return
      }
      if (state.get(next) === "done") return
      edges.push(at)
      visit(next)
      edges.pop()
    })
    path.pop()
    state.set(node, "done")
  }
  for (const set of sets) {
    if (!state.has(set)) visit(set)
  }
  return diagnostics
}
