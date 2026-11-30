import type { Project } from "simetra/model"
import { publicReadRoleOf } from "../access-units"
import type { Contracts, ProjectionExtent } from "../contracts"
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
 * Прийняте в `selfSignUpAccepted` (спека публічної частини §5.5) попередження не називає; без
 * поля воно звучить завжди, з полем — лише коли відкрито щось неприйняте, і
 * називає тільки його. Ціль прийняття — id з індексу посилань, а не ім'я:
 * новий об'єкт з іменем колишнього прийнятим не стає. Грант приймається з
 * обсягом: ширший обсяг тієї самої дії — нова відкритість.
 */
export function selfSignUpWarnings(
  contracts: Pick<
    Contracts,
    "access" | "rights" | "roles" | "rightsProjection"
  >,
  objects: readonly Pick<ParsedObject, "id" | "name" | "data">[],
  project: Pick<
    Project,
    "selfSignUp" | "selfSignUpAccepted" | "accessDimensions"
  >,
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
  const dimensionNames = new Map(
    (project.accessDimensions ?? []).map((d) => [d.id, d.name])
  )
  const extentOf = (extent: ProjectionExtent) =>
    typeof extent === "string"
      ? extent
      : (dimensionNames.get(extent.dimensionId) ?? extent.dimensionId)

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
  // Ключ гранту — id ролі, об'єкта, дії (слово чи UUID кастомної) й обсягу
  // (слово чи UUID виміру): ті самі, що в рядку проєкції.
  const grantKey = (
    roleId: string,
    objectId: string,
    action: string,
    extent: ProjectionExtent
  ) =>
    JSON.stringify([
      roleId,
      objectId,
      action,
      typeof extent === "string" ? extent : extent.dimensionId,
    ])
  const acceptedGrants = new Set(
    (accepted?.grants ?? []).flatMap((grant, i) => {
      const at = `/selfSignUpAccepted/grants/${i}`
      const extent: ProjectionExtent =
        typeof grant.extent === "string"
          ? grant.extent
          : { dimensionId: target.get(`${at}/extent/dimension`) ?? "" }
      return grant.actions.map((action, j) =>
        grantKey(
          target.get(`${at}/role`) ?? "",
          target.get(`${at}/object`) ?? "",
          target.get(`${at}/actions/${j}`) ?? action,
          extent
        )
      )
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
              grantKey(role.roleId, row.objectId, row.action, row.extent)
            )
        )
        .map(
          (row) =>
            `${nameOf(row.objectId)}.${actionOf(row.action)} (${extentOf(row.extent)})`
        )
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
