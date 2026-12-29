import { platformTriggers, type CompiledModel } from "simetra/compiler"
import { isObjectTable } from "simetra/model"
import { POLICY_SHELL } from "../../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import {
  VARIANTS,
  VARIANTS_FILE,
  personalVariants,
} from "../../../../simetra/src/compiler/__tests__/fixtures/personal-variants"
import {
  INVITATIONS,
  ROLE_FILE,
  adminRoles,
  adoptedReaderHandler,
  catalog as rightsCatalog,
  commandCoreLayer,
  grant,
  languagesLayer,
  policyDomain,
  refAttribute,
  role,
  rootCreationDomain,
  withSql,
  writeRoles,
  type Layer,
} from "../../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  acceptDebt,
  customTable,
  metaFiles,
  profileLayer,
  project,
  uuid,
} from "../../../../simetra/test/support"

/**
 * Folders of a Simetra database for adoption tests: the probe of
 * adoption fate and the `introspect` boundary deploy them by apply, so the
 * database has a marker.
 */

const STORAGE = { maxBytes: 1024, mediaTypes: ["image/png"] }
const ATTACHMENT_FILE = "catalogs/Attachment/Attachment.meta.json"

/** The personal documents catalog with its mandatory `everyUser` grant. */
const personalVariantsLayer = () => ({
  [VARIANTS_FILE]: personalVariants(),
  [ROLE_FILE("VariantOwner")]: role(uuid(9991), "VariantOwner", "everyUser", {
    grants: [
      grant([VARIANTS], ["read", "create", "update", "markDeletion"], "own"),
    ],
  }),
})

/** Rights, root creation and storage in one folder. */
export const rightsStorageFolder = (...layers: Layer[]) =>
  policyDomain(
    writeRoles(),
    adminRoles(),
    commandCoreLayer(),
    languagesLayer(),
    personalVariantsLayer(),
    INVITATIONS,
    profileLayer(),
    {
      [ATTACHMENT_FILE]: rightsCatalog(uuid(9990), "Attachment", "attachment", {
        scope: "none",
        storage: STORAGE,
      }),
    },
    ...layers
  )

/**
 * A kind with a reference to an adopted table: the platform grants the command
 * role SELECT on its key.
 */
const adoptedReferenceLayer = (): Layer => ({
  "custom-tables/Archive/Archive.meta.json": customTable("Archive", {
    id: uuid(9993),
    physicalName: "archive",
    scope: "none",
    rowLevelSecurity: "enabled",
    columns: [
      {
        id: uuid(9994),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
    ],
    primaryKey: { name: "archive_pkey", columns: ["id"] },
  }),
  [ATTACHMENT_FILE]: {
    attributes: [
      refAttribute(9995, "archive", "archive_id", {
        kind: "CustomTable",
        name: "Archive",
      }),
    ],
  },
})

/**
 * The rights folder with a subscription handler that reads an adopted table:
 * its source catalog carries the agent guard trigger. A catalog of the folder
 * references another adopted table.
 */
function agentGuardFolder(): Map<string, string> {
  const reader = adoptedReaderHandler()
  return withSql(
    rightsStorageFolder(reader.layer, adoptedReferenceLayer()),
    reader
  )
}

/** A model with only the Users catalog. */
export const usersOnlyFolder = () =>
  metaFiles({
    "project.meta.json": project({
      defaultSchema: "app",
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
          callers: [],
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

/** A kind with `rootCreator` (#593). */
export const rootCreatorFolder = () => rootCreationDomain()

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
 * Folders of a Simetra database with kinds for the adoption corpus:
 * rights, storage, a call guard and an agent guard; a kind with a root creator (#593); the
 * Users catalog only.
 */
export const SIMETRA_FOLDERS: [string, () => Map<string, string>][] = [
  [
    "rights, storage, a call guard and an agent guard",
    () => withCallGuard(agentGuardFolder()),
  ],
  ["a kind with a root creator (#593)", rootCreatorFolder],
  ["the Users catalog only", usersOnlyFolder],
]

/**
 * Members of the adoption fate record (`generator:…`, `family:…`) among the
 * source units of `model`: generators of its generated units and trigger
 * families of the platform triggers it has.
 */
export function fateMembers(model: CompiledModel): Set<string> {
  const identities = new Set(model.sqlUnits.map((u) => u.identity))
  return new Set([
    ...model.sqlUnits.flatMap((u) =>
      u.file === undefined && u.generator !== undefined
        ? [`generator:${u.generator}`]
        : []
    ),
    ...model.physical.tables.flatMap((t) =>
      platformTriggers(t)
        .filter((e) =>
          identities.has(`trigger:${t.schema}.${t.name}.${e.trigger}`)
        )
        .map((e) => `family:${e.family}`)
    ),
  ])
}
