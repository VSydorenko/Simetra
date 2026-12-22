import {
  KIND_REGISTRY,
  MEMBERSHIP_SET_FUNCTION,
  acceptInvitationAction,
  provisionPrincipalMemberAction,
  provisionPrincipalUsersAction,
  type KindAction,
  type Project,
} from "simetra/model"
import type { Contracts } from "../contracts"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { PROJECT_FILE, type ParsedObject } from "../stages/files"
import type { ResolvedReference } from "../stages/identity"
import { isMembershipCatalog, isUsers, scopeKindOf, sourceLevel } from "./facts"
import { must, projectTarget } from "./references"

/** Вид скоупу, на якому діють запрошення: його довідник членства й призначень. */
export interface InvitationKind {
  scopeKindId: string
  /** Id довідника членства виду. */
  membership: string
  /** Id системних «Призначень ролей» рівня виду. */
  assignments: string
}

type InvitationProject = Pick<
  Project,
  "scopeKinds" | "membershipSources" | "assignmentSources"
>

/** Рівень зберігання глобальних «Призначень ролей» у множині прийнятих рівнів. */
const GLOBAL_LEVEL = Symbol("global")

/**
 * Рівні зберігання призначень, покриті прийнятими джерелами: id виду скоупу
 * чи глобальний. Контейнерні призначення лежать у довідниках виду контейнера,
 * а нескоупленого контейнера — у глобальних
 * (`docs/architecture/rights-administration.md` «Системні об'єкти прав»), тож
 * прийняте джерело контейнерного рівня належить тому ж рівню.
 */
function adoptedAssignmentLevels(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject
): ReadonlySet<string | typeof GLOBAL_LEVEL> {
  const byId = new Map(objects.map((o) => [o.id, o]))
  return new Set(
    project.assignmentSources.flatMap(
      (_, index): (string | typeof GLOBAL_LEVEL)[] => {
        const level = sourceLevel(project, index, references)
        if (level === undefined) return []
        if (level.level === "global") return [GLOBAL_LEVEL]
        if (level.level === "scope") return [level.scopeKindId]
        if (level.level !== "container") return []
        const container = byId.get(level.containerId)
        if (container === undefined) return []
        return [scopeKindOf(container, references) ?? GLOBAL_LEVEL]
      }
    )
  )
}

/**
 * Види скоупу, придатні для запрошень (спека запрошень §1), без огляду на
 * ключ `invitations`: довідник членства й системні «Призначення ролей» свого
 * рівня, без прийнятого джерела членства чи призначень. Прийняте джерело
 * платформа лише читає, тож ні видачі, ні прийняття в ньому немає. Одне
 * правило для попередження, ядра видалення, гранту й підписок.
 */
export function invitationCapableKinds(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject
): InvitationKind[] {
  const ofKind = (match: (object: ParsedObject) => boolean, kindId: string) =>
    objects.filter((o) => match(o) && scopeKindOf(o, references) === kindId)
  const adoptedAssignments = adoptedAssignmentLevels(
    objects,
    references,
    project
  )
  const adoptedMembership = new Set(
    project.membershipSources.flatMap((_, index) => {
      const kindId = projectTarget(
        `/membershipSources/${index}/scopeKind`,
        "source.scopeKind",
        { references }
      )
      return kindId === undefined ? [] : [kindId]
    })
  )
  return project.scopeKinds.flatMap((kind): InvitationKind[] => {
    const scopeKindId = kind.id
    if (
      scopeKindId === undefined ||
      adoptedMembership.has(scopeKindId) ||
      adoptedAssignments.has(scopeKindId)
    ) {
      return []
    }
    const [membership, ...moreMembership] = ofKind(
      isMembershipCatalog,
      scopeKindId
    )
    const [assignments, ...moreAssignments] = ofKind(
      (o) => KIND_REGISTRY[o.kind].rightsSystem?.(o.data) === "roleAssignments",
      scopeKindId
    )
    // Двох довідників одного виду не буває без помилки стадії 4; тут — не
    // вгадувати, котрий із них.
    if (
      membership?.id === undefined ||
      assignments?.id === undefined ||
      moreMembership.length > 0 ||
      moreAssignments.length > 0
    ) {
      return []
    }
    return [
      { scopeKindId, membership: membership.id, assignments: assignments.id },
    ]
  })
}

/** Види з запрошеннями: придатні, коли проєкт оголошує `invitations`. */
export function invitationKinds(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject & Pick<Project, "invitations">
): InvitationKind[] {
  return project.invitations === undefined
    ? []
    : invitationCapableKinds(objects, references, project)
}

/** Id довідників членства видів із запрошеннями. */
export function invitationMemberships(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject & Pick<Project, "invitations">
): ReadonlySet<string> {
  return new Set(
    invitationKinds(objects, references, project).map((k) => k.membership)
  )
}

/**
 * Цілі провізії службового користувача (спека М9 §5.2), лише з `principals`:
 * довідники членства видів, придатних для запрошень, — без вимоги оголосити
 * запрошення, бо ядро провізії судить ті самі довідник членства й системні
 * «Призначення ролей» рівня, — і «Користувачі», коли є глобальний рівень
 * призначень: системні глобальні «Призначення ролей» без прийнятого джерела
 * глобального рівня (те саме правило, що для виду скоупу). Одне рішення для
 * дії, контракту, факту виду й каталогу рантайму.
 */
export interface PrincipalTargets {
  /** Види скоупу з провізією на рівні скоупу. */
  kinds: InvitationKind[]
  /** Id «Користувачів», коли є провізія глобального рівня. */
  users?: string
}

export function principalTargets(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject & Pick<Project, "principals">
): PrincipalTargets {
  if (project.principals === undefined) return { kinds: [] }
  const kinds = invitationCapableKinds(objects, references, project)
  const users = objects.filter(isUsers)
  const globalAssignments = objects.filter(
    (o) =>
      KIND_REGISTRY[o.kind].rightsSystem?.(o.data) === "roleAssignments" &&
      scopeKindOf(o, references) === undefined
  )
  const [user, ...moreUsers] = users
  // Як у виду скоупу: двох довідників без помилки стадії 4 не буває, тож не
  // вгадувати, котрий із них.
  const global =
    user?.id !== undefined &&
    moreUsers.length === 0 &&
    globalAssignments.length === 1 &&
    !adoptedAssignmentLevels(objects, references, project).has(GLOBAL_LEVEL)
  return global ? { kinds, users: user.id } : { kinds }
}

/**
 * Об'єкти з платформними діями: довідники членства видів із запрошеннями й
 * цілі провізії. Одне значення для дій моделі й контрактів прав.
 */
export interface PlatformActionTargets {
  invitations: ReadonlySet<string>
  principals: PrincipalTargets
}

export function platformActionTargets(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject & Pick<Project, "invitations" | "principals">
): PlatformActionTargets {
  return {
    invitations: invitationMemberships(objects, references, project),
    principals: principalTargets(objects, references, project),
  }
}

/**
 * Стандартні дії об'єкта: реєстр виду плюс платформні — `acceptInvitation` на
 * довіднику членства виду з запрошеннями й `provisionPrincipal` на цілях
 * провізії. Те саме рішення відкриває ядро й
 * грант видалення учасника (`CompiledScopeKind.invitations`), тож сам ключ
 * нічого не змінює: без нього немає ні `acceptInvitation`, ні `delete`
 * довідника членства. Правило вставки учасника (спека запрошень §3) — на
 * весь проєкт, поза цим рішенням.
 * Останніми й не природними: природна чи перехідна зняла б колонку
 * користувача з `update` і зі вставки учасника.
 */
export function standardActionsOf(
  object: { kind: ParsedObject["kind"]; data: unknown; id?: string },
  targets: PlatformActionTargets
): readonly KindAction[] {
  const standard = KIND_REGISTRY[object.kind].actions(object.data)
  const id = object.id
  if (id === undefined) return standard
  const { invitations, principals } = targets
  return [
    ...standard,
    ...(invitations.has(id) ? [acceptInvitationAction] : []),
    ...(principals.kinds.some((k) => k.membership === id)
      ? [provisionPrincipalMemberAction]
      : []),
    ...(principals.users === id ? [provisionPrincipalUsersAction] : []),
  ]
}

/**
 * `invitations` без жодного придатного виду (спека запрошень §8): модель
 * валідна, але видавати запрошення нема на чому — попередження.
 */
export function invitationsUnused(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject & Pick<Project, "invitations">
): Diagnostic[] {
  if (project.invitations === undefined) return []
  if (invitationCapableKinds(objects, references, project).length > 0) {
    return []
  }
  return [diagnostic("rights.invitations-unused", PROJECT_FILE, "/invitations")]
}

/**
 * Вид із запрошеннями й дослівною функцією множини (спека запрошень §1, §8):
 * прийняття заново судить видавця (§5), а межу тенанта іншого користувача
 * знає лише функція множини членства — дослівна функція застосунку обчислює
 * множину поточного користувача, тож суд видавця відмовляв би завжди. Та сама
 * межа, що в функцій аналізу `_of` (`docs/architecture/rights.md` «Відомі
 * обмеження»). Помилка, а не тихе виключення виду: інакше запрошення зникли б
 * без пояснення.
 */
export function invitationSetFunctions(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject & Pick<Project, "invitations">
): Diagnostic[] {
  const kinds = new Set(
    invitationKinds(objects, references, project).map((k) => k.scopeKindId)
  )
  return project.scopeKinds.flatMap((kind, index) =>
    kind.id !== undefined &&
    kinds.has(kind.id) &&
    kind.setFunction !== MEMBERSHIP_SET_FUNCTION
      ? [
          diagnostic(
            "rights.invitation-set-function",
            PROJECT_FILE,
            `/scopeKinds/${index}/setFunction`,
            { scopeKind: kind.name }
          ),
        ]
      : []
  )
}

/**
 * `update` довідника членства виду з запрошеннями через вимір, значення
 * якого дає дослівна функція (спека запрошень §5, §8): суд видавця на
 * прийнятті рахує носія виміру для видавця, а функцію застосунку для іншого
 * користувача не обчислити (`docs/architecture/rights.md` «Відомі обмеження»).
 * Видавець, що має `update` лише через такий вимір, отримав би відмову `issuer`
 * на кожному прийнятті. Модель валідна — видавати може інша роль чи
 * `update@any`, — тож це попередження. `update@any` проєкція розгортає й у
 * кожен вимір, тому роль з ним — поза попередженням; `fullAccess` обходить
 * перевірки прав рядка.
 */
export function invitationIssuerDimensionWarnings(
  contracts: Pick<Contracts, "roles" | "rightsProjection">,
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: InvitationProject & Pick<Project, "invitations" | "accessDimensions">
): Diagnostic[] {
  const memberships = invitationMemberships(objects, references, project)
  const functionDimensions = new Map(
    project.accessDimensions.flatMap((d) =>
      d.id !== undefined && "function" in d.values ? [[d.id, d.name]] : []
    )
  )
  if (memberships.size === 0 || functionDimensions.size === 0) return []
  return contracts.roles.flatMap((role) => {
    if (role.fullAccess) return []
    const updates = contracts.rightsProjection.filter(
      (row) =>
        row.roleId === role.roleId &&
        row.action === "update" &&
        memberships.has(row.objectId)
    )
    return updates.flatMap((row) => {
      const extent = row.extent
      if (typeof extent === "string") return []
      const dimension = functionDimensions.get(extent.dimensionId)
      const any = updates.some(
        (r) => r.objectId === row.objectId && r.extent === "any"
      )
      if (dimension === undefined || any) return []
      const file = must(objects.find((o) => o.id === role.roleId)).file
      const catalog = must(objects.find((o) => o.id === row.objectId)).name
      return [
        diagnostic("rights.invitation-issuer-dimension", file, "", {
          role: role.name,
          catalog,
          dimension,
        }),
      ]
    })
  })
}
