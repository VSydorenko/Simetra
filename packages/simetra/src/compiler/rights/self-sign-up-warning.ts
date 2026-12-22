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
 * називає тільки його. Ціль прийняття — id з індексу посилань: `rename`
 * переписує запис, а `delete` прийнятої цілі блокується. Відома межа —
 * об'єкт-однойменник, створений після ручного видалення теки (повз
 * `delete`): він резолвиться з того самого запису (спека публічної частини
 * §5.5). Об'єкт приймається з формою відкритості, грант — з обсягом.
 *
 * Запис прийняття, що не покриває жодної наявної відкритості (знятий грант,
 * об'єкт без `publicRead`), — попередження `project.self-sign-up-stale`:
 * інакше він мовчки прийняв би майбутню відкритість, якої автор не бачив.
 * Його звітує й проєкт без `selfSignUp`: прийняття переживає вимкнення.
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
  const names = new Map(objects.map(({ id, name }) => [id, name]))
  const nameOf = (objectId: string) => names.get(objectId) ?? objectId
  // Кастомна дія в проєкції — UUID (`docs/architecture/rights.md`
  // «Словник дій і граф вимог»); людина бачить і приймає її ім'я.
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
  // Ключ об'єкта — id і форма відкритості: умовна (лише опубліковані рядки)
  // чи всі рядки. Прийняті всі рядки покривають і умовну форму, а прийнята
  // умовна — лише її: зняття умови — нова відкритість.
  const acceptedObjects = new Set(
    (accepted?.objects ?? []).map(
      (entry, i) =>
        `${target.get(`/selfSignUpAccepted/objects/${i}/object`) ?? ""}\0${entry.published === true ? "published" : "all"}`
    )
  )
  const objectAccepted = (objectId: string, published: boolean) =>
    acceptedObjects.has(`${objectId}\0all`) ||
    (published && acceptedObjects.has(`${objectId}\0published`))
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

  const open = contracts.access.filter(
    (a) => publicReadRoleOf(a.publicRead) === "authenticated"
  )
  const projection = expandedProjection(contracts)
  const everyUser = contracts.roles.filter(
    (role) => role.assignedOn.level === "everyUser"
  )
  const exposedGrants = new Set(
    projection
      .filter((row) => everyUser.some((role) => role.roleId === row.roleId))
      .map((row) => grantKey(row.roleId, row.objectId, row.action, row.extent))
  )
  const stale = staleEntries()
  if (project.selfSignUp !== true) return stale

  const exposed = [
    ...new Set(
      open
        .filter((a) => !objectAccepted(a.objectId, a.published !== undefined))
        .map(
          (a) =>
            `${nameOf(a.objectId)}${a.published === undefined ? "" : " (published)"}`
        )
    ),
  ].sort(compareStrings)
  const roles = everyUser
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
    return stale
  return [
    diagnostic("project.self-sign-up", PROJECT_FILE, "/selfSignUp", {
      objects: exposed.join(", "),
      roles: roles.join("; "),
    }),
    ...stale,
  ]

  /**
   * Записи без жодної відкритості, яку вони покривають. Непрорезолвлений
   * запис уже має помилку стадії 2, тож тут мовчить.
   */
  function staleEntries(): Diagnostic[] {
    const found: Diagnostic[] = []
    accepted?.objects.forEach((entry, i) => {
      const objectId = target.get(`/selfSignUpAccepted/objects/${i}/object`)
      if (objectId === undefined) return
      const forms = open.filter((a) => a.objectId === objectId)
      const covered =
        entry.published === true
          ? forms.some((a) => a.published !== undefined)
          : forms.length > 0
      if (covered) return
      found.push(
        diagnostic(
          "project.self-sign-up-stale",
          PROJECT_FILE,
          `/selfSignUpAccepted/objects/${i}`,
          {
            entry: `${entry.object.name}${entry.published === true ? " (published)" : ""}`,
          }
        )
      )
    })
    accepted?.grants.forEach((grant, i) => {
      const at = `/selfSignUpAccepted/grants/${i}`
      const roleId = target.get(`${at}/role`)
      const objectId = target.get(`${at}/object`)
      if (roleId === undefined || objectId === undefined) return
      if (
        typeof grant.extent === "object" &&
        !target.has(`${at}/extent/dimension`)
      )
        return
      const extent: ProjectionExtent =
        typeof grant.extent === "string"
          ? grant.extent
          : { dimensionId: target.get(`${at}/extent/dimension`)! }
      const unused = grant.actions.filter(
        (action, j) =>
          !exposedGrants.has(
            grantKey(
              roleId,
              objectId,
              target.get(`${at}/actions/${j}`) ?? action,
              extent
            )
          )
      )
      if (unused.length === 0) return
      found.push(
        diagnostic("project.self-sign-up-stale", PROJECT_FILE, at, {
          entry: `${grant.role.name}: ${unused.map((a) => `${grant.object.name}.${a}`).join(", ")} (${typeof grant.extent === "string" ? grant.extent : grant.extent.dimension})`,
        })
      )
    })
    return found
  }
}
