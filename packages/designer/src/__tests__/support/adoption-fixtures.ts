import {
  INVITATIONS,
  adminRoles,
  catalog as rightsCatalog,
  commandCoreLayer,
  languagesLayer,
  policyDomain,
  writeRoles,
} from "../../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  metaFiles,
  profileLayer,
  project,
  uuid,
} from "../../../../simetra/test/support"

/**
 * Folders of a Simetra database for adoption tests (#661): the probe of
 * adoption fate and the `introspect` boundary deploy them by apply, so the
 * database has a marker.
 */

export const ADOPTION_PROVIDER = "postgres" as const

/** The `project.meta.json` of `files` on the `postgres` profile. */
export function onPostgres(files: Map<string, string>): Map<string, string> {
  const meta = JSON.parse(files.get("project.meta.json")!) as object
  files.set(
    "project.meta.json",
    JSON.stringify({ ...meta, database: { provider: ADOPTION_PROVIDER } })
  )
  return files
}

const STORAGE = { maxBytes: 1024, mediaTypes: ["image/png"] }
const ATTACHMENT_FILE = "catalogs/Attachment/Attachment.meta.json"

/** Rights, root creation and storage in one folder. */
export const rightsStorageFolder = () =>
  policyDomain(
    writeRoles(),
    adminRoles(),
    commandCoreLayer(),
    languagesLayer(),
    INVITATIONS,
    profileLayer(),
    {
      [ATTACHMENT_FILE]: rightsCatalog(uuid(9990), "Attachment", "attachment", {
        scope: "none",
        storage: STORAGE,
      }),
    }
  )

/** A model with only the Users catalog. */
export const usersOnlyFolder = () =>
  metaFiles({
    "project.meta.json": project({
      defaultSchema: "app",
      database: { provider: ADOPTION_PROVIDER },
    }),
    "catalogs/Users/Users.meta.json": rightsCatalog(
      uuid(6003),
      "Users",
      "users",
      { role: "users", scope: "none" }
    ),
  })
