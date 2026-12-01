// Учасник в обхід запрошення (спека тестового входу §2, Р-Т1-3): дія `member`
// рушія обслуговування прав від мігратора, на порті, що перевіряє базу
// розробника на тій самій транзакції.
import { runRightsMaintenance } from "simetra/schema"
import { createApplyDatabase } from "../schema-engine"
import { developmentApplyDatabase } from "./development"
import { TestingError } from "./errors"
import { compileProject, type RunDatabase } from "./run-database"

/**
 * Adds `user` as a member of the scope `scope` of the scope kind `scopeKind`
 * past the invitation flow and assigns the named `roles` of that scope kind's
 * level to the member, in one maintenance-mode transaction as the migrator
 * `simetra_owner`. `project` is the metadata directory of the applied model
 * (as the CLI `--dir`); `values` are the attributes of the member row, checked
 * as the rights-maintenance tool checks `member`. Returns the member id.
 * Throws {@link TestingError}: `testing.not-local`,
 * `testing.not-development` (nothing written), `testing.apply-failed` when the
 * metadata does not compile, and the engine's refusal codes as they are
 * (`maintenance.member-exists`, `maintenance.role-level`,
 * `maintenance.invalid-member`, `maintenance.model-mismatch`, …).
 */
export async function addMember(
  db: Pick<RunDatabase, "urls">,
  o: {
    project: string
    scopeKind: string
    scope: string
    user: { id: string }
    values?: Record<string, unknown>
    roles: readonly string[]
  }
): Promise<string> {
  // Метадані — до бази: проєкт, що не компілюється, не відкриває з'єднання
  const model = await compileProject(o.project)
  const ran = await runRightsMaintenance(
    developmentApplyDatabase(createApplyDatabase({ readOnly: false })),
    { url: db.urls.owner },
    model,
    {
      action: "member",
      scopeKind: o.scopeKind,
      scope: o.scope,
      user: o.user.id.toLowerCase(),
      roles: o.roles,
      ...(o.values === undefined ? {} : { member: o.values }),
    }
  )
  if (!ran.ok)
    throw new TestingError(
      ran.diagnostic.code,
      `${ran.diagnostic.message}. Nothing changed.`
    )
  return ran.done.member!
}
