import type { CompiledModel } from "simetra/compiler"
import { isObjectTable } from "simetra/model"
import { readApplyState, type MarkerRecord } from "simetra/schema"
import { createApplyDatabase } from "../../schema-engine"
import { POLICY_SHELL } from "../../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import {
  INVITATIONS,
  adminRoles,
  catalog as rightsCatalog,
  commandCoreLayer,
  languagesLayer,
  policyDomain,
  rootCreationDomain,
  writeRoles,
} from "../../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  acceptDebt,
  customTable,
  metaFiles,
  profileLayer,
  project,
  uuid,
} from "../../../../simetra/test/support"
import { applyOn, ownerLoginOf, withIdentityTarget } from "./db"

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

/**
 * A declared definer function with a call guard (`check`) over the rights
 * folder's `Task` document: the guard functions `simetra.rights_require*`
 * (generator `rightsRequire`) exist only with such a declaration.
 */
export function withCallGuard(files: Map<string, string>): Map<string, string> {
  files.set(
    "sql/public/guarded.sql",
    "CREATE FUNCTION public.guarded_read(p_row uuid) RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$BEGIN PERFORM simetra.rights_require('read', 'task', p_row); END$$;\n"
  )
  files.set(
    "sql/public/guarded.functions.json",
    JSON.stringify({
      functions: [
        {
          id: uuid(9310),
          function: { name: "guarded_read" },
          callers: ["service"],
          check: {
            action: "read",
            object: { kind: "Document", name: "Task" },
            row: "p_row",
          },
        },
      ],
    })
  )
  return files
}

/** A kind with `rootCreator` (#593) on the `postgres` profile. */
export const rootCreatorFolder = () => onPostgres(rootCreationDomain())

const KINDLESS_FUNCTION = (name: string, shell: string) =>
  `CREATE FUNCTION app.${name}() RETURNS int LANGUAGE sql ${shell} AS $$ SELECT 1 $$;`

/**
 * A model without kinds in schema `app`: `CustomTable` `notes` and
 * `sqlFunctions` of the module `sql/app/fns.sql`.
 */
function kindlessFolder(
  sql: string,
  functions: readonly object[]
): Promise<Map<string, string>> {
  return acceptDebt(
    metaFiles({
      "project.meta.json": project({
        defaultSchema: "app",
        database: { provider: ADOPTION_PROVIDER },
      }),
      "custom-tables/Notes/Notes.meta.json": customTable("Notes", {
        id: uuid(9201),
        physicalName: "notes",
        columns: [
          {
            id: uuid(9202),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          {
            id: uuid(9203),
            name: "note",
            physicalName: "note",
            type: "String",
            length: 20,
          },
        ],
        primaryKey: { name: "notes_pkey", columns: ["id"] },
      }),
      "sql/app/fns.sql": sql,
      "sql/app/fns.functions.json": { functions },
    })
  )
}

/** Without kinds: a table and an invoker function the user role calls. */
export const kindlessInvokerFolder = () =>
  kindlessFolder(
    KINDLESS_FUNCTION("invoker_fn", "STABLE SET search_path = ''"),
    [{ id: uuid(9302), function: { name: "invoker_fn" }, callers: ["user"] }]
  )

/** Without kinds: a table and a definer function nobody may call. */
export const kindlessDefinerFolder = () =>
  kindlessFolder(KINDLESS_FUNCTION("definer_fn", POLICY_SHELL), [
    { id: uuid(9301), function: { name: "definer_fn" }, callers: [] },
  ])

/**
 * The exact `introspect.simetra-managed` parameters of a database deployed
 * from `model` and adopted without a folder: every table and object of a kind
 * outside the kinds reverse generation writes itself. Derived from the source
 * compile, never from reverse generation or the fate record.
 */
export function simetraManaged(model: CompiledModel): {
  tables: string
  objects: string
} {
  // Види, які прийом генерує сам; решта — види marker
  const generated = new Set(["CustomTable", "PgEnum"])
  const kinds = new Map(
    model.objects.filter((o) => !generated.has(o.kind)).map((o) => [o.id, o])
  )
  const listed = (list: string[]) =>
    list.length === 0 ? "none" : list.sort().join(", ")
  return {
    tables: listed(
      model.physical.tables
        .filter(isObjectTable)
        .filter((t) => kinds.has(t.origin.objectId))
        .map((t) => `${t.schema}.${t.name}`)
    ),
    objects: listed([...kinds.values()].map((o) => `${o.kind} ${o.name}`)),
  }
}

/**
 * Runs `fn` on a target where `model` is deployed by plan and apply, so the
 * database has its apply state (a marker), on the profile of the run.
 */
export function withAppliedTarget<T>(
  model: CompiledModel,
  fn: (url: string) => Promise<T>
): Promise<T> {
  return withIdentityTarget(async (url) => {
    const applied = await applyOn(url, model)
    if (applied.status !== "committed")
      throw new Error(`the model did not apply: ${applied.status}`)
    return fn(url)
  })
}

/** The marker of an applied target, read as the owner login. */
export async function appliedMarker(url: string): Promise<MarkerRecord> {
  const state = await createApplyDatabase({ readOnly: true }).transaction(
    { url: ownerLoginOf(url) },
    "rollback",
    readApplyState
  )
  if (state.status !== "applied")
    throw new Error(`the target has no applied state: ${state.status}`)
  return state.marker
}
