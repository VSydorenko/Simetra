import {
  KIND_REGISTRY,
  MEMBERSHIP_SET_FUNCTION,
  acceptInvitationAction,
  type KindAction,
  type Project,
} from "simetra/model"
import type { Contracts } from "../contracts"
import { diagnostic, type Diagnostic } from "../diagnostics"
import { PROJECT_FILE, type ParsedObject } from "../stages/files"
import type { ResolvedReference } from "../stages/identity"
import { isMembershipCatalog, scopeKindOf, sourceLevel } from "./facts"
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
  const byId = new Map(objects.map((o) => [o.id, o]))
  const ofKind = (match: (object: ParsedObject) => boolean, kindId: string) =>
    objects.filter((o) => match(o) && scopeKindOf(o, references) === kindId)
  // Контейнерні призначення лежать у довідниках виду контейнера (спека прав
  // §4.6), тож прийняте джерело контейнерного рівня теж належить виду.
  const adoptedAssignments = new Set(
    project.assignmentSources.flatMap((_, index) => {
      const level = sourceLevel(project, index, references)
      if (level === undefined) return []
      if (level.level === "scope") return [level.scopeKindId]
      if (level.level !== "container") return []
      const container = byId.get(level.containerId)
      const kindId =
        container === undefined ? undefined : scopeKindOf(container, references)
      return kindId === undefined ? [] : [kindId]
    })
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
 * Стандартні дії об'єкта: реєстр виду плюс платформна `acceptInvitation` на
 * довіднику членства виду з запрошеннями. Те саме рішення відкриває ядро й
 * грант видалення учасника (`CompiledScopeKind.invitations`), тож сам ключ
 * нічого не змінює: без нього немає ні `acceptInvitation`, ні `delete`
 * довідника членства. Правило вставки учасника (спека запрошень §3) — на
 * весь проєкт, поза цим рішенням.
 * Останньою й не природною: природна чи перехідна зняла б колонку
 * користувача з `update` і зі вставки учасника.
 */
export function standardActionsOf(
  object: { kind: ParsedObject["kind"]; data: unknown; id?: string },
  memberships: ReadonlySet<string>
): readonly KindAction[] {
  const standard = KIND_REGISTRY[object.kind].actions(object.data)
  return object.id !== undefined && memberships.has(object.id)
    ? [...standard, acceptInvitationAction]
    : standard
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
 * межа, що в функцій аналізу `_of` (спека прав §5.1). Помилка, а не тихе
 * виключення виду: інакше запрошення зникли б без пояснення.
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
 * користувача не обчислити (спека прав §5.1). Видавець, що має `update` лише
 * через такий вимір, отримав би відмову `issuer` на кожному прийнятті. Модель
 * валідна — видавати може інша роль чи `update@any`, — тож це попередження.
 * `update@any` проєкція розгортає й у кожен вимір, тому роль з ним — поза
 * попередженням; `fullAccess` обходить перевірки прав рядка.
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
