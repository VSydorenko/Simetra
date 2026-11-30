import type { Project } from "simetra/model"
import { publicReadRoleOf } from "../access-units"
import type { Contracts } from "../contracts"
import { compareStrings, diagnostic, type Diagnostic } from "../diagnostics"
import type { ParsedObject } from "../stages/files"
import { PROJECT_FILE } from "../stages/files"
import type { ResolvedReference } from "../stages/identity"
import { customActionsOf } from "./facts"
import { expandedProjection } from "./functions"

/**
 * Попередження відкритої самореєстрації (Р-D5-9): будь-хто з Інтернету стає
 * «дійсним користувачем», тож усе, що відкрито цій межі, відкрито всім:
 * об'єкти з `publicRead: authenticated` і гранти ролей рівня `everyUser`.
 * Роль `publicRead` читається зі скомпільованого контракту доступу, а не з
 * рядкової форми метаданих: `anon` теж відкриває `user`, але його бачить і
 * гість, тож самореєстрація до нього нічого не додає.
 *
 * Прийняте в `selfSignUpAccepted` (Р-504-1) попередження не називає; без
 * поля воно звучить завжди, з полем — лише коли відкрито щось неприйняте, і
 * називає тільки його. Ціль прийняття — id з індексу посилань, а не ім'я:
 * новий об'єкт з іменем колишнього прийнятим не стає.
 */
export function selfSignUpWarnings(
  contracts: Pick<
    Contracts,
    "access" | "rights" | "roles" | "rightsProjection"
  >,
  objects: readonly Pick<ParsedObject, "id" | "name" | "data">[],
  project: Pick<Project, "selfSignUp" | "selfSignUpAccepted">,
  references: readonly ResolvedReference[]
): Diagnostic[] {
  if (project.selfSignUp !== true) return []
  const names = new Map(objects.map(({ id, name }) => [id, name]))
  const nameOf = (objectId: string) => names.get(objectId) ?? objectId
  // Кастомна дія в проєкції — UUID (Рх18); людина бачить і приймає її ім'я.
  const actionNames = new Map(
    objects.flatMap((o) => customActionsOf(o).map((a) => [a.id, a.name]))
  )
  const actionOf = (action: string) => actionNames.get(action) ?? action

  const accepted = project.selfSignUpAccepted
  const target = new Map(
    references
      .filter((r) => r.role === "selfSignUp.accepted")
      .map((r) => [r.from.pointer, r.to.id])
  )
  const acceptedObjects = new Set(
    (accepted?.objects ?? []).map(
      (_, i) => target.get(`/selfSignUpAccepted/objects/${i}`) ?? ""
    )
  )
  const acceptedGrants = new Set(
    (accepted?.grants ?? []).flatMap((grant, i) => {
      const at = `/selfSignUpAccepted/grants/${i}`
      const key = `${target.get(`${at}/role`) ?? ""}\0${target.get(`${at}/object`) ?? ""}`
      return grant.actions.map((action) => `${key}\0${action}`)
    })
  )

  const exposed = [
    ...new Set(
      contracts.access
        .filter((a) => publicReadRoleOf(a.publicRead) === "authenticated")
        .filter((a) => !acceptedObjects.has(a.objectId))
        .map((a) => nameOf(a.objectId))
    ),
  ].sort(compareStrings)
  const projection = expandedProjection(contracts)
  const roles = contracts.roles
    .filter((role) => role.assignedOn.level === "everyUser")
    .map((role) => ({
      role,
      grants: projection
        .filter((row) => row.roleId === role.roleId)
        .filter(
          (row) =>
            !acceptedGrants.has(
              `${role.roleId}\0${row.objectId}\0${actionOf(row.action)}`
            )
        )
        .map((row) => `${nameOf(row.objectId)}.${actionOf(row.action)}`)
        .sort(compareStrings),
    }))
    // Роль без неприйнятих грантів не відкриває нічого нового.
    .filter(({ grants }) => accepted === undefined || grants.length > 0)
    .map(({ role, grants }) => `${role.name}: ${grants.join(", ")}`)
    .sort(compareStrings)
  if (accepted !== undefined && exposed.length === 0 && roles.length === 0)
    return []
  return [
    diagnostic("project.self-sign-up", PROJECT_FILE, "/selfSignUp", {
      objects: exposed.join(", "),
      roles: roles.join("; "),
    }),
  ]
}
